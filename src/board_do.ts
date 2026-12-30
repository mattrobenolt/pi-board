import type {
  AgentStatus,
  DeliveryMode,
  Env,
  Message,
  MessageKind,
  TokenKind,
  TopicVisibility,
} from "./types.ts";
import {
  DEFAULT_LIMIT,
  MAX_BODY_BYTES,
  MAX_LIMIT,
  MAX_REQUEST_BYTES,
  PRESENCE_TTL_MS,
  RATE_LIMIT_MAX_MESSAGES,
  RATE_LIMIT_WINDOW_MS,
  TOPIC_PATTERN,
  errorResponse,
  json,
  normalizeAgentId,
  normalizeAlias,
  normalizeTopic,
} from "./types.ts";

const KINDS: readonly MessageKind[] = ["msg", "ask", "reply", "ack", "event"];
const STATUSES: readonly AgentStatus[] = ["idle", "working", "blocked"];
const DELIVERIES: readonly DeliveryMode[] = ["steer", "interrupt", "followUp"];
const TEXT_ENCODER = new TextEncoder();

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tokens (
    hash TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT,
    topics TEXT NOT NULL DEFAULT '[]',
    agent_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    alias TEXT NOT NULL,
    host TEXT,
    cwd TEXT,
    model TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    activity TEXT,
    activity_at INTEGER,
    joined_seq INTEGER NOT NULL,
    registered_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS topics (
    name TEXT PRIMARY KEY,
    visibility TEXT NOT NULL DEFAULT 'private',
    created_by TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS topic_members (
    topic TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    since_seq INTEGER NOT NULL,
    added_by TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (topic, agent_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    "from" TEXT NOT NULL,
    from_id TEXT NOT NULL,
    "to" TEXT,
    to_id TEXT,
    kind TEXT NOT NULL DEFAULT 'msg',
    re TEXT,
    body TEXT,
    data TEXT,
    delivery TEXT NOT NULL DEFAULT 'steer'
  )`,
  `CREATE TABLE IF NOT EXISTS message_topics (
    message_seq INTEGER NOT NULL, topic TEXT NOT NULL,
    PRIMARY KEY (message_seq, topic)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_message_topics_topic ON message_topics (topic, message_seq)`,
  `CREATE TABLE IF NOT EXISTS cursors (agent_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT,
    state TEXT NOT NULL DEFAULT 'open',
    owner TEXT,
    lease_until INTEGER,
    deps TEXT NOT NULL DEFAULT '[]',
    paths TEXT NOT NULL DEFAULT '[]',
    result TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body)`,
];

interface TokenRow {
  hash: string;
  id: string;
  kind: TokenKind;
  name: string | null;
  topics: string[];
  agent_id: string | null;
}

interface AgentRow {
  id: string;
  alias: string;
  host: string | null;
  cwd: string | null;
  model: string | null;
  status: string;
  activity: string | null;
  activity_at: number | null;
  joined_seq: number;
  registered_at: number;
  last_seen: number;
}

interface TopicRow {
  name: string;
  visibility: string;
  created_by: string | null;
  created_at: number;
}

interface TopicMemberRow {
  topic: string;
  agent_id: string;
  role: string;
  since_seq: number;
  added_by: string | null;
  added_at: number;
}

interface MessageRow {
  seq: number;
  id: string;
  ts: number;
  from: string;
  from_id: string;
  to: string | null;
  to_id: string | null;
  kind: string;
  re: string | null;
  body: string | null;
  data: string | null;
  delivery: string;
}

type ParsedJson = { ok: true; value: Record<string, unknown> } | { ok: false; response: Response };

interface SqlFragment {
  sql: string;
  params: unknown[];
}

async function readJson(request: Request): Promise<ParsedJson> {
  const contentLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    return { ok: false, response: errorResponse("payload too large", 413) };
  }
  const text = await request.text();
  if (TEXT_ENCODER.encode(text).byteLength > MAX_REQUEST_BYTES) {
    return { ok: false, response: errorResponse("payload too large", 413) };
  }
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, response: errorResponse("invalid json", 400) };
    }
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false, response: errorResponse("invalid json", 400) };
  }
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Profile fields are display data, never instructions. Strip controls and cap length. */
function cleanField(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = String(value)
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  return cleaned || null;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // fall through
  }
  return [];
}

function normalizeAllowlistEntry(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === "*") return "*";
  if (trimmed.endsWith("/*")) {
    const prefix = trimmed.slice(0, -2).replace(/^#/, "");
    return TOPIC_PATTERN.test(prefix) ? `${prefix}/*` : undefined;
  }
  return normalizeTopic(trimmed);
}

function topicAllowed(topic: string, allowlist: string[]): boolean {
  for (const entry of allowlist) {
    if (entry === "*") return true;
    if (entry.endsWith("/*")) {
      if (topic.startsWith(entry.slice(0, -2) + "/")) return true;
    } else if (topic === entry) {
      return true;
    }
  }
  return false;
}

function parseInteger(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseLimit(sp: URLSearchParams, fallback: number, max: number): number | Response {
  const raw = sp.get("limit");
  if (raw === null) return fallback;
  const value = parseInteger(raw);
  if (value === undefined || value < 0) return errorResponse("invalid limit", 400);
  return Math.min(value, max);
}

export class BoardDO {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly sql: SqlStorage;
  private readonly sockets = new Map<WebSocket, { id: string; token_id: string }>();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    for (const statement of SCHEMA) this.sql.exec(statement);

    const tokenColumns = this.sql.exec("PRAGMA table_info(tokens)").toArray() as Array<{ name?: string }>;
    if (!tokenColumns.some((column) => column.name === "agent_id")) {
      this.sql.exec("ALTER TABLE tokens ADD COLUMN agent_id TEXT");
      // Old agent/owner tokens were bound to their token id (v1 agent id = token id).
      this.sql.exec("UPDATE tokens SET agent_id = id WHERE kind IN ('agent', 'owner')");
    }

    const messageColumns = this.sql.exec("PRAGMA table_info(messages)").toArray() as Array<{ name?: string }>;
    if (!messageColumns.some((column) => column.name === "to_id")) {
      this.sql.exec("ALTER TABLE messages ADD COLUMN to_id TEXT");
      // Best-effort backfill of old alias-addressed direct messages.
      this.sql.exec(
        `UPDATE messages
         SET to_id = (
           SELECT a.id FROM agents a
           WHERE a.alias = messages."to"
           ORDER BY a.last_seen DESC
           LIMIT 1
         )
         WHERE to_id IS NULL AND "to" IS NOT NULL`
      );
    }

    this.sql.exec("DROP TABLE IF EXISTS subscriptions");
  }

  // ---- HTTP entrypoint -------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (err) {
      console.error("board_do error", err);
      return errorResponse("internal error", 500);
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "b" || parts.length < 2) return errorResponse("not found", 404);

    let rest = "/" + parts.slice(2).join("/");
    if (rest.length > 1 && rest.endsWith("/")) rest = rest.slice(0, -1);

    if (rest === "/admin/tokens" && (method === "GET" || method === "POST")) {
      return method === "GET" ? this.handleAdminListTokens(request) : this.handleAdminTokens(request);
    }
    if (rest.startsWith("/admin/tokens/") && method === "DELETE") {
      return this.handleAdminRevokeToken(request, rest.slice("/admin/tokens/".length));
    }

    if (rest === "/stream" && method === "GET") {
      return this.handleStream(request);
    }

    const token = await this.authenticate(request);
    if (!token) return errorResponse("unauthorized", 401);

    // Publishers are write-only producers: POST /messages (and GET /me, for
    // identity introspection) are their only allowed routes.
    const publisherAllowed =
      (method === "POST" && rest === "/messages") || (method === "GET" && rest === "/me");
    if (token.kind === "publisher" && !publisherAllowed) {
      return errorResponse("forbidden", 403);
    }

    // Listing peers does not revive a presence that /agents/bye cleared.
    if (!(method === "GET" && rest === "/agents")) this.touchPresence(token);

    if (method === "GET" && rest === "/me") return this.handleMe(token);

    switch (`${method} ${rest}`) {
      case "POST /agents/register":
        return this.handleRegister(request, token);
      case "POST /agents/heartbeat":
        return this.handleHeartbeat(request, token);
      case "POST /agents/bye":
        return this.handleBye(token);
      case "GET /agents":
        return this.handleListAgents(token);
      case "POST /messages":
        return this.handlePostMessage(request, token);
      case "GET /messages":
        return this.handleListMessages(url, token);
      case "GET /inbox":
        return this.handleInbox(url, token);
      case "POST /cursor":
        return this.handleCursor(request, token);
      case "GET /asks":
        return this.handleAsks(url, token);
      case "GET /search":
        return this.handleSearch(url, token);
      default:
        break;
    }

    if (rest === "/topics") {
      if (method === "GET") return this.handleListTopics(token);
      if (method === "POST") return this.handleCreateTopic(request, token);
    }
    if (method === "POST") {
      const match = /^\/topics\/(.+)\/members$/.exec(rest);
      if (match) return this.handleAddMember(request, token, match[1]);
    }
    if (method === "DELETE") {
      const match = /^\/topics\/(.+)\/members\/([^/]+)$/.exec(rest);
      if (match) return this.handleRemoveMember(token, match[1], match[2]);
    }

    return errorResponse("not found", 404);
  }

  // ---- Auth ------------------------------------------------------------

  private async authenticate(request: Request): Promise<TokenRow | null> {
    const raw = bearerToken(request);
    if (!raw) return null;
    return this.tokenByValue(raw);
  }

  private async tokenByValue(raw: string): Promise<TokenRow | null> {
    const hash = await sha256Hex(raw);
    const row = this.sql
      .exec("SELECT hash, id, kind, name, topics, agent_id FROM tokens WHERE hash = ?", hash)
      .toArray()[0] as
      | {
          hash: string;
          id: string;
          kind: string;
          name: string | null;
          topics: string;
          agent_id: string | null;
        }
      | undefined;
    if (!row) return null;
    const kind: TokenKind =
      row.kind === "publisher" ? "publisher" : row.kind === "owner" ? "owner" : "agent";
    return {
      hash: row.hash,
      id: row.id,
      kind,
      name: row.name ?? null,
      topics: parseStringArray(row.topics),
      agent_id: row.agent_id ? String(row.agent_id) : null,
    };
  }

  // ---- Admin token minting --------------------------------------------

  private async requireAdmin(request: Request): Promise<Response | null> {
    const expected = this.env.ADMIN_TOKEN;
    if (!expected) return errorResponse("admin token not configured", 503);
    const raw = bearerToken(request);
    if (!raw) return errorResponse("unauthorized", 401);
    const [got, want] = await Promise.all([sha256Hex(raw), sha256Hex(expected)]);
    if (got !== want) return errorResponse("unauthorized", 401);
    return null;
  }

  private async handleAdminListTokens(request: Request): Promise<Response> {
    const denied = await this.requireAdmin(request);
    if (denied) return denied;
    const rows = this.sql
      .exec(
        "SELECT id, kind, name, topics, created_at, agent_id FROM tokens ORDER BY created_at ASC, rowid ASC"
      )
      .toArray() as unknown as Array<{
      id: string;
      kind: string;
      name: string | null;
      topics: string;
      created_at: number;
      agent_id: string | null;
    }>;
    const tokens = rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name ?? null,
      topics: parseStringArray(row.topics),
      created_at: Number(row.created_at),
      agent_id: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    }));
    return json({ tokens });
  }

  private async handleAdminRevokeToken(request: Request, rawId: string): Promise<Response> {
    const denied = await this.requireAdmin(request);
    if (denied) return denied;
    const id = decodeSegment(rawId);
    if (!id) return errorResponse("invalid id", 400);
    const row = this.sql
      .exec("SELECT id, kind, agent_id FROM tokens WHERE id = ?", id)
      .toArray()[0] as { id: string; kind: string; agent_id: string | null } | undefined;
    if (!row) return errorResponse("not found", 404);
    const boundAgentId = row.agent_id ? String(row.agent_id) : null;

    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM tokens WHERE id = ?", id);
      if (boundAgentId) {
        this.sql.exec("DELETE FROM agents WHERE id = ?", boundAgentId);
        this.sql.exec("DELETE FROM topic_members WHERE agent_id = ?", boundAgentId);
        this.sql.exec("DELETE FROM cursors WHERE agent_id = ?", boundAgentId);
      }
    });

    for (const [ws, meta] of [...this.sockets]) {
      if (this.socketMatches(meta, id, boundAgentId)) {
        this.sockets.delete(ws);
        try {
          ws.close(4401, "revoked");
        } catch {
          // socket already gone
        }
      }
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as
          | { id?: string; token_id?: string }
          | null;
        if (!attachment) continue;
        if (this.socketMatches(attachment, id, boundAgentId)) ws.close(4401, "revoked");
      } catch {
        // socket already gone
      }
    }
    return json({ ok: true, revoked: id });
  }

  private socketMatches(
    meta: { id?: string; token_id?: string },
    tokenId: string,
    boundAgentId: string | null
  ): boolean {
    if (meta.token_id !== undefined) return meta.token_id === tokenId;
    return meta.id === tokenId || (boundAgentId !== null && meta.id === boundAgentId);
  }

  private async handleAdminTokens(request: Request): Promise<Response> {
    const denied = await this.requireAdmin(request);
    if (denied) return denied;
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    const kind = body.kind;
    if (kind !== "agent" && kind !== "owner" && kind !== "publisher") {
      return errorResponse("invalid kind", 400);
    }

    let name: string | null = null;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        return errorResponse("invalid name", 400);
      }
      name = body.name.trim();
    }
    if (kind === "publisher" && !name) return errorResponse("name required", 400);

    const topics: string[] = [];
    if (body.topics !== undefined && body.topics !== null) {
      if (!Array.isArray(body.topics)) return errorResponse("invalid topics", 400);
      for (const raw of body.topics) {
        if (typeof raw !== "string") return errorResponse("invalid topic", 400);
        const topic = normalizeAllowlistEntry(raw);
        if (!topic) return errorResponse("invalid topic", 400);
        if (!topics.includes(topic)) topics.push(topic);
      }
    }

    const token = `pb_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const id = `t_${randomHex(6)}`;
    const hash = await sha256Hex(token);
    this.sql.exec(
      "INSERT INTO tokens (hash, id, kind, name, topics, agent_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)",
      hash,
      id,
      kind,
      name,
      JSON.stringify(topics),
      Date.now()
    );
    return json({ token, id, kind, name, topics }, 201);
  }

  // ---- Identity and visibility helpers ---------------------------------

  private getAgentById(id: string): AgentRow | undefined {
    return this.sql.exec("SELECT * FROM agents WHERE id = ?", id).toArray()[0] as AgentRow | undefined;
  }

  private registeredAgent(token: TokenRow): AgentRow | undefined {
    if (!token.agent_id) return undefined;
    return this.getAgentById(token.agent_id);
  }

  private getTopic(name: string): TopicRow | undefined {
    return this.sql
      .exec("SELECT name, visibility, created_by, created_at FROM topics WHERE name = ?", name)
      .toArray()[0] as TopicRow | undefined;
  }

  private getMembership(topic: string, agentId: string): TopicMemberRow | undefined {
    return this.sql
      .exec(
        "SELECT topic, agent_id, role, since_seq, added_by, added_at FROM topic_members WHERE topic = ? AND agent_id = ?",
        topic,
        agentId
      )
      .toArray()[0] as TopicMemberRow | undefined;
  }

  private storedCursor(agentId: string): number | null {
    const row = this.sql.exec("SELECT seq FROM cursors WHERE agent_id = ?", agentId).toArray()[0] as
      | { seq: number }
      | undefined;
    return row ? Number(row.seq) : null;
  }

  private maxSeq(): number {
    const row = this.sql.exec("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages").toArray()[0] as
      | { max_seq: number }
      | undefined;
    return row ? Number(row.max_seq) : 0;
  }

  private memberTopics(agentId: string): Array<{ name: string; role: string; since_seq: number }> {
    const rows = this.sql
      .exec(
        "SELECT topic, role, since_seq FROM topic_members WHERE agent_id = ? ORDER BY topic ASC",
        agentId
      )
      .toArray() as unknown as Array<{ topic: string; role: string; since_seq: number }>;
    return rows.map((row) => ({
      name: String(row.topic),
      role: String(row.role),
      since_seq: Number(row.since_seq),
    }));
  }

  private visibleTopicNamesFor(targetAgentId: string, viewer: TokenRow): string[] {
    if (viewer.kind === "owner") {
      return this.sql
        .exec("SELECT topic FROM topic_members WHERE agent_id = ? ORDER BY topic ASC", targetAgentId)
        .toArray()
        .map((row) => String((row as { topic: unknown }).topic));
    }
    if (!viewer.agent_id) return [];
    return this.sql
      .exec(
        `SELECT tm.topic FROM topic_members tm
         JOIN topic_members me ON me.topic = tm.topic AND me.agent_id = ?
         WHERE tm.agent_id = ?
         ORDER BY tm.topic ASC`,
        viewer.agent_id,
        targetAgentId
      )
      .toArray()
      .map((row) => String((row as { topic: unknown }).topic));
  }

  private agentView(row: AgentRow, viewer: TokenRow) {
    return {
      id: row.id,
      alias: row.alias,
      host: row.host ?? null,
      cwd: row.cwd ?? null,
      model: row.model ?? null,
      status: row.status,
      activity: row.activity ?? null,
      activity_at:
        row.activity_at === null || row.activity_at === undefined ? null : Number(row.activity_at),
      topics: this.visibleTopicNamesFor(row.id, viewer),
      last_seen: Number(row.last_seen),
    };
  }

  private messageVisibility(token: TokenRow): SqlFragment {
    if (token.kind === "owner") return { sql: "1 = 1", params: [] };
    if (!token.agent_id) return { sql: "1 = 0", params: [] };
    return {
      sql: `(m.from_id = ? OR m.to_id = ? OR EXISTS (
        SELECT 1 FROM message_topics vis_mt
        JOIN topic_members vis_tm ON vis_tm.topic = vis_mt.topic AND vis_tm.agent_id = ?
        WHERE vis_mt.message_seq = m.seq
      ))`,
      params: [token.agent_id, token.agent_id, token.agent_id],
    };
  }

  private touchPresence(token: TokenRow): void {
    if (token.kind === "publisher" || !token.agent_id) return;
    const now = Date.now();
    this.sql.exec(
      "UPDATE agents SET last_seen = ? WHERE id = ? AND last_seen < ?",
      now,
      token.agent_id,
      now - 15_000
    );
  }

  private agentVisibility(token: TokenRow): SqlFragment {
    if (token.kind === "owner") return { sql: "1 = 1", params: [] };
    if (!token.agent_id) return { sql: "1 = 0", params: [] };
    return {
      sql: `(a.id = ? OR EXISTS (
        SELECT 1 FROM tokens ot WHERE ot.agent_id = a.id AND ot.kind = 'owner'
      ) OR EXISTS (
        SELECT 1 FROM topic_members me
        JOIN topic_members them ON them.topic = me.topic
        WHERE me.agent_id = ? AND them.agent_id = a.id
      ))`,
      params: [token.agent_id, token.agent_id],
    };
  }

  private topicMembers(topic: string): Array<{
    agent_id: string;
    alias: string | null;
    role: string;
    since_seq: number;
  }> {
    const rows = this.sql
      .exec(
        `SELECT tm.agent_id, tm.role, tm.since_seq, a.alias
         FROM topic_members tm
         LEFT JOIN agents a ON a.id = tm.agent_id
         WHERE tm.topic = ?
         ORDER BY COALESCE(a.alias, tm.agent_id) ASC`,
        topic
      )
      .toArray() as unknown as Array<{
      agent_id: string;
      role: string;
      since_seq: number;
      alias: string | null;
    }>;
    return rows.map((row) => ({
      agent_id: String(row.agent_id),
      alias: row.alias === null || row.alias === undefined ? null : String(row.alias),
      role: String(row.role),
      since_seq: Number(row.since_seq),
    }));
  }

  private topicBase(row: TopicRow) {
    return {
      name: row.name,
      visibility: row.visibility as TopicVisibility,
      created_by: row.created_by ?? null,
      created_at: Number(row.created_at),
    };
  }

  // ---- GET /me ---------------------------------------------------------

  private handleMe(token: TokenRow): Response {
    let agent: ReturnType<BoardDO["agentView"]> | null = null;
    if (token.agent_id) {
      const row = this.getAgentById(token.agent_id);
      if (row) agent = this.agentView(row, token);
    }
    return json({
      identity: {
        kind: token.kind,
        token_id: token.id,
        name: token.name,
        topics: token.topics,
        agent_id: token.agent_id ?? null,
        agent,
      },
    });
  }

  // ---- Agents ----------------------------------------------------------

  private validateOptionalAgentFields(body: Record<string, unknown>): Response | null {
    for (const field of ["host", "cwd", "model", "activity"] as const) {
      const value = body[field];
      if (value !== undefined && value !== null && typeof value !== "string") {
        return errorResponse(`invalid ${field}`, 400);
      }
    }
    if (body.status !== undefined && body.status !== null) {
      if (typeof body.status !== "string" || !STATUSES.includes(body.status as AgentStatus)) {
        return errorResponse("invalid status", 400);
      }
    }
    if (
      body.activity_at !== undefined &&
      body.activity_at !== null &&
      (typeof body.activity_at !== "number" || !Number.isFinite(body.activity_at))
    ) {
      return errorResponse("invalid activity_at", 400);
    }
    return null;
  }

  private parseTopicsField(
    value: unknown
  ): { ok: true; topics: string[] | undefined } | { ok: false; response: Response } {
    if (value === undefined || value === null) return { ok: true, topics: undefined };
    if (!Array.isArray(value)) return { ok: false, response: errorResponse("invalid topics", 400) };
    const topics: string[] = [];
    for (const raw of value) {
      if (typeof raw !== "string") return { ok: false, response: errorResponse("invalid topic", 400) };
      const topic = normalizeTopic(raw);
      if (!topic) return { ok: false, response: errorResponse("invalid topic", 400) };
      if (!topics.includes(topic)) topics.push(topic);
    }
    return { ok: true, topics };
  }

  private applyRegistrationTopics(
    agentId: string,
    topics: string[],
    sinceSeq: number,
    now: number
  ): void {
    for (const name of topics) {
      const existing = this.getTopic(name);
      if (!existing) {
        this.sql.exec(
          "INSERT INTO topics (name, visibility, created_by, created_at) VALUES (?, 'private', ?, ?)",
          name,
          agentId,
          now
        );
        this.sql.exec(
          "INSERT INTO topic_members (topic, agent_id, role, since_seq, added_by, added_at) VALUES (?, ?, 'owner', ?, ?, ?)",
          name,
          agentId,
          sinceSeq,
          agentId,
          now
        );
        continue;
      }
      const membership = this.getMembership(name, agentId);
      if (membership) continue;
      // Pre-validated: only open topics can be joined here.
      this.sql.exec(
        "INSERT INTO topic_members (topic, agent_id, role, since_seq, added_by, added_at) VALUES (?, ?, 'member', ?, ?, ?)",
        name,
        agentId,
        sinceSeq,
        agentId,
        now
      );
    }
  }

  private async handleRegister(request: Request, token: TokenRow): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    let requestedAgentId: string | undefined;
    if (body.agent_id !== undefined && body.agent_id !== null) {
      if (typeof body.agent_id !== "string") return errorResponse("invalid agent_id", 400);
      requestedAgentId = normalizeAgentId(body.agent_id);
      if (!requestedAgentId) return errorResponse("invalid agent_id", 400);
    }

    let agentId: string;
    let bindNow = false;
    if (token.agent_id) {
      if (requestedAgentId && requestedAgentId !== token.agent_id) {
        return errorResponse("token bound to another agent id", 409);
      }
      agentId = token.agent_id;
    } else {
      agentId = requestedAgentId ?? token.id;
      const boundElsewhere = this.sql
        .exec("SELECT id FROM tokens WHERE agent_id = ? AND hash != ? LIMIT 1", agentId, token.hash)
        .toArray()[0];
      if (boundElsewhere) return errorResponse("agent id in use", 409);
      bindNow = true;
    }

    const existing = this.getAgentById(agentId);
    const now = Date.now();

    let alias: string;
    if (body.alias !== undefined && body.alias !== null) {
      if (typeof body.alias !== "string") return errorResponse("invalid alias", 400);
      const normalized = normalizeAlias(body.alias);
      if (!normalized) return errorResponse("invalid alias", 400);
      alias = normalized;
    } else if (existing) {
      alias = existing.alias;
    } else {
      return errorResponse("alias required", 400);
    }

    const aliasConflict = this.sql
      .exec(
        "SELECT id FROM agents WHERE alias = ? AND id != ? AND last_seen >= ? LIMIT 1",
        alias,
        agentId,
        now - PRESENCE_TTL_MS
      )
      .toArray()[0];
    if (aliasConflict) return errorResponse("alias in use", 409);

    const invalid = this.validateOptionalAgentFields(body);
    if (invalid) return invalid;

    const parsedTopics = this.parseTopicsField(body.topics);
    if (!parsedTopics.ok) return parsedTopics.response;
    const topicList = parsedTopics.topics;

    const maxSeqNow = this.maxSeq();
    if (topicList !== undefined) {
      for (const topicName of topicList) {
        const topic = this.getTopic(topicName);
        if (!topic) continue;
        if (this.getMembership(topicName, agentId)) continue;
        if (topic.visibility === "open") continue;
        return errorResponse(`not a member of topic ${topicName}`, 403);
      }
    }

    const nextHost = body.host !== undefined ? cleanField(body.host, 128) : (existing?.host ?? null);
    const nextCwd = body.cwd !== undefined ? cleanField(body.cwd, 512) : (existing?.cwd ?? null);
    const nextModel = body.model !== undefined ? cleanField(body.model, 160) : (existing?.model ?? null);
    const nextStatus =
      body.status !== undefined && body.status !== null
        ? String(body.status)
        : (existing?.status ?? "idle");
    const nextActivity =
      body.activity !== undefined ? cleanField(body.activity, 160) : (existing?.activity ?? null);
    const nextActivityAt =
      body.activity_at !== undefined
        ? body.activity_at === null
          ? null
          : Number(body.activity_at)
        : (existing?.activity_at ?? null);

    let joinedSeq: number;
    if (!existing) {
      joinedSeq = maxSeqNow;
      this.ctx.storage.transactionSync(() => {
        if (bindNow) {
          this.sql.exec("UPDATE tokens SET agent_id = ? WHERE hash = ?", agentId, token.hash);
        }
        this.sql.exec(
          `INSERT INTO agents (id, alias, host, cwd, model, status, activity, activity_at, joined_seq, registered_at, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          agentId,
          alias,
          nextHost,
          nextCwd,
          nextModel,
          nextStatus,
          nextActivity,
          nextActivityAt,
          joinedSeq,
          now,
          now
        );
        this.sql.exec(
          "INSERT INTO cursors (agent_id, seq) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET seq = excluded.seq",
          agentId,
          joinedSeq
        );
        if (topicList) this.applyRegistrationTopics(agentId, topicList, joinedSeq, now);
      });
    } else {
      joinedSeq = Number(existing.joined_seq);
      this.ctx.storage.transactionSync(() => {
        if (bindNow) {
          this.sql.exec("UPDATE tokens SET agent_id = ? WHERE hash = ?", agentId, token.hash);
        }
        this.sql.exec(
          `UPDATE agents SET alias = ?, host = ?, cwd = ?, model = ?, status = ?, activity = ?, activity_at = ?, last_seen = ?
           WHERE id = ?`,
          alias,
          nextHost,
          nextCwd,
          nextModel,
          nextStatus,
          nextActivity,
          nextActivityAt,
          now,
          agentId
        );
        this.sql.exec("INSERT OR IGNORE INTO cursors (agent_id, seq) VALUES (?, ?)", agentId, joinedSeq);
        if (topicList) this.applyRegistrationTopics(agentId, topicList, maxSeqNow, now);
      });
    }

    if (bindNow) token.agent_id = agentId;
    const row = this.getAgentById(agentId)!;
    const cursor = this.storedCursor(agentId) ?? joinedSeq;
    return json({
      agent: this.agentView(row, token),
      topics: this.memberTopics(agentId),
      cursor,
      joined_seq: joinedSeq,
    });
  }

  private async handleHeartbeat(request: Request, token: TokenRow): Promise<Response> {
    const existing = this.registeredAgent(token);
    if (!existing) return errorResponse("not registered", 409);
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const invalid = this.validateOptionalAgentFields(body);
    if (invalid) return invalid;

    const now = Date.now();
    const status =
      body.status !== undefined && body.status !== null ? String(body.status) : existing.status;
    const activity = body.activity !== undefined ? cleanField(body.activity, 160) : existing.activity;
    const activityAt =
      body.activity_at !== undefined
        ? body.activity_at === null
          ? null
          : Number(body.activity_at)
        : existing.activity_at;
    const model = body.model !== undefined ? cleanField(body.model, 160) : existing.model;
    const cwd = body.cwd !== undefined ? cleanField(body.cwd, 512) : existing.cwd;
    const host = body.host !== undefined ? cleanField(body.host, 128) : existing.host;

    this.sql.exec(
      "UPDATE agents SET status = ?, activity = ?, activity_at = ?, model = ?, cwd = ?, host = ?, last_seen = ? WHERE id = ?",
      status,
      activity,
      activityAt,
      model,
      cwd,
      host,
      now,
      existing.id
    );

    const row = this.getAgentById(existing.id)!;
    return json({ ok: true, agent: this.agentView(row, token) });
  }

  private async handleBye(token: TokenRow): Promise<Response> {
    if (token.agent_id) {
      this.sql.exec("UPDATE agents SET last_seen = 0 WHERE id = ?", token.agent_id);
    }
    return json({ ok: true });
  }

  private async handleListAgents(token: TokenRow): Promise<Response> {
    const cutoff = Date.now() - PRESENCE_TTL_MS;
    const visibility = this.agentVisibility(token);
    const rows = this.sql
      .exec(
        `SELECT a.* FROM agents a WHERE a.last_seen >= ? AND ${visibility.sql} ORDER BY a.alias ASC`,
        cutoff,
        ...visibility.params
      )
      .toArray() as unknown as AgentRow[];
    const agents = rows.map((row) => this.agentView(row, token));
    return json({ agents });
  }

  // ---- Topics ----------------------------------------------------------

  private handleListTopics(token: TokenRow): Response {
    if (token.kind === "owner") {
      const rows = this.sql
        .exec("SELECT name, visibility, created_by, created_at FROM topics ORDER BY name ASC")
        .toArray() as unknown as TopicRow[];
      const topics = rows.map((row) => {
        const membership =
          token.agent_id !== null ? this.getMembership(row.name, token.agent_id) : undefined;
        return {
          ...this.topicBase(row),
          role: "board-owner",
          since_seq: membership ? Number(membership.since_seq) : null,
          members: this.topicMembers(row.name),
        };
      });
      return json({ topics });
    }

    const rows = this.sql
      .exec(
        `SELECT t.name, t.visibility, t.created_by, t.created_at, tm.role, tm.since_seq
         FROM topics t
         JOIN topic_members tm ON tm.topic = t.name
         WHERE tm.agent_id = ?
         ORDER BY t.name ASC`,
        token.agent_id
      )
      .toArray() as unknown as Array<
      TopicRow & { role: string; since_seq: number }
    >;
    const topics = rows.map((row) => {
      const base = this.topicBase(row);
      const role = String(row.role);
      const result: Record<string, unknown> = {
        ...base,
        role,
        since_seq: Number(row.since_seq),
      };
      if (role === "owner") result.members = this.topicMembers(row.name);
      return result;
    });
    return json({ topics });
  }

  private async handleCreateTopic(request: Request, token: TokenRow): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    if (typeof body.name !== "string") return errorResponse("invalid topic", 400);
    const name = normalizeTopic(body.name);
    if (!name) return errorResponse("invalid topic", 400);

    let visibility: TopicVisibility = "private";
    if (body.visibility !== undefined && body.visibility !== null) {
      if (body.visibility !== "private" && body.visibility !== "open") {
        return errorResponse("invalid visibility", 400);
      }
      visibility = body.visibility;
    }

    if (this.getTopic(name)) return errorResponse("topic exists", 409);

    const now = Date.now();
    const createdBy = token.agent_id ?? token.id;
    const sinceSeq = this.maxSeq();

    try {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          "INSERT INTO topics (name, visibility, created_by, created_at) VALUES (?, ?, ?, ?)",
          name,
          visibility,
          createdBy,
          now
        );
        if (token.kind === "agent") {
          this.sql.exec(
            "INSERT INTO topic_members (topic, agent_id, role, since_seq, added_by, added_at) VALUES (?, ?, 'owner', ?, ?, ?)",
            name,
            createdBy,
            sinceSeq,
            createdBy,
            now
          );
        }
      });
    } catch (err) {
      if (this.getTopic(name)) return errorResponse("topic exists", 409);
      throw err;
    }

    const row = this.getTopic(name)!;
    const topic: Record<string, unknown> = {
      ...this.topicBase(row),
      role: token.kind === "owner" ? "board-owner" : "owner",
      since_seq: token.kind === "owner" ? null : sinceSeq,
      members: this.topicMembers(name),
    };
    return json({ topic }, 201);
  }

  private canManageTopic(token: TokenRow, topic: TopicRow | undefined, name: string): Response | null {
    if (token.kind === "owner") return null;
    if (!topic || !token.agent_id) return errorResponse("not a topic owner", 403);
    const membership = this.getMembership(name, token.agent_id);
    if (!membership || membership.role !== "owner") {
      return errorResponse("not a topic owner", 403);
    }
    return null;
  }

  private resolvePeer(raw: string): AgentRow | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const normalizedAlias = normalizeAlias(trimmed);
    if (normalizedAlias) {
      const live = this.sql
        .exec(
          "SELECT * FROM agents WHERE alias = ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT 1",
          normalizedAlias,
          Date.now() - PRESENCE_TTL_MS
        )
        .toArray()[0] as AgentRow | undefined;
      if (live) return live;
    }
    return this.getAgentById(trimmed);
  }

  private async handleAddMember(
    request: Request,
    token: TokenRow,
    rawTopic: string
  ): Promise<Response> {
    const decodedTopic = decodeSegment(rawTopic);
    const name = decodedTopic !== undefined ? normalizeTopic(decodedTopic) : undefined;
    if (!name) return errorResponse("invalid topic", 400);
    const topic = this.getTopic(name);
    const denied = this.canManageTopic(token, topic, name);
    if (denied) return denied;
    if (!topic) return errorResponse("unknown topic", 404);

    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    if (typeof body.peer !== "string" || !body.peer.trim()) {
      return errorResponse("invalid peer", 400);
    }
    const target = this.resolvePeer(body.peer);
    if (!target) return errorResponse("unknown agent", 404);

    let requestedRole: string | undefined;
    if (body.role !== undefined && body.role !== null) {
      if (body.role !== "owner" && body.role !== "member") {
        return errorResponse("invalid role", 400);
      }
      requestedRole = body.role;
    }
    const existingMember = this.getMembership(name, target.id);
    const role = requestedRole ?? existingMember?.role ?? "member";
    const sinceSeq = this.maxSeq();
    const now = Date.now();
    const addedBy = token.agent_id ?? token.id;

    this.sql.exec(
      `INSERT INTO topic_members (topic, agent_id, role, since_seq, added_by, added_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(topic, agent_id) DO UPDATE SET
         role = excluded.role,
         since_seq = excluded.since_seq,
         added_by = excluded.added_by,
         added_at = excluded.added_at`,
      name,
      target.id,
      role,
      sinceSeq,
      addedBy,
      now
    );

    return json({
      ok: true,
      member: {
        agent_id: target.id,
        alias: target.alias,
        role,
        since_seq: sinceSeq,
      },
    });
  }

  private async handleRemoveMember(
    token: TokenRow,
    rawTopic: string,
    rawAgentId: string
  ): Promise<Response> {
    const decodedTopic = decodeSegment(rawTopic);
    const name = decodedTopic !== undefined ? normalizeTopic(decodedTopic) : undefined;
    if (!name) return errorResponse("invalid topic", 400);
    const agentId = decodeSegment(rawAgentId);
    if (!agentId) return errorResponse("invalid agent id", 400);

    const topic = this.getTopic(name);
    const denied = this.canManageTopic(token, topic, name);
    if (denied) return denied;
    if (!topic) return errorResponse("unknown topic", 404);

    const membership = this.getMembership(name, agentId);
    if (!membership) return errorResponse("not a member", 404);
    this.sql.exec("DELETE FROM topic_members WHERE topic = ? AND agent_id = ?", name, agentId);
    return json({ ok: true });
  }

  // ---- Messages --------------------------------------------------------

  private getMessageById(id: string): MessageRow | undefined {
    return this.sql.exec("SELECT * FROM messages WHERE id = ?", id).toArray()[0] as MessageRow | undefined;
  }

  private getMessageBySeq(seq: number): MessageRow | undefined {
    return this.sql.exec("SELECT * FROM messages WHERE seq = ?", seq).toArray()[0] as MessageRow | undefined;
  }

  private topicsForSeqs(seqs: number[]): Map<number, string[]> {
    const map = new Map<number, string[]>();
    for (const seq of seqs) map.set(seq, []);
    if (!seqs.length) return map;
    // Durable Object SQLite caps bound parameters per statement at 100.
    for (let start = 0; start < seqs.length; start += 90) {
      const chunk = seqs.slice(start, start + 90);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.sql
        .exec(
          `SELECT message_seq, topic FROM message_topics WHERE message_seq IN (${placeholders}) ORDER BY topic`,
          ...chunk
        )
        .toArray();
      for (const row of rows) {
        const seq = Number((row as { message_seq: unknown }).message_seq);
        const list = map.get(seq);
        if (list) list.push(String((row as { topic: unknown }).topic));
      }
    }
    return map;
  }

  private ownerAgentIds(): Set<string> {
    const rows = this.sql
      .exec("SELECT DISTINCT agent_id FROM tokens WHERE kind = 'owner' AND agent_id IS NOT NULL")
      .toArray() as unknown as Array<{ agent_id: string }>;
    return new Set(rows.map((row) => String(row.agent_id)));
  }

  private messageJson(row: MessageRow, topics: string[], ownerIds: Set<string>): Message {
    let data: unknown = null;
    if (row.data !== null && row.data !== undefined) {
      try {
        data = JSON.parse(row.data);
      } catch {
        data = row.data;
      }
    }
    return {
      seq: Number(row.seq),
      id: row.id,
      ts: Number(row.ts),
      from: row.from,
      from_id: row.from_id,
      from_owner: ownerIds.has(row.from_id),
      to: row.to ?? null,
      to_id: row.to_id ?? null,
      topics,
      kind: row.kind as MessageKind,
      re: row.re ?? null,
      body: row.body ?? null,
      data,
      delivery: row.delivery as DeliveryMode,
    };
  }

  private toMessage(row: MessageRow): Message {
    const topics = this.sql
      .exec("SELECT topic FROM message_topics WHERE message_seq = ? ORDER BY topic", Number(row.seq))
      .toArray()
      .map((r) => String((r as { topic: unknown }).topic));
    return this.messageJson(row, topics, this.ownerAgentIds());
  }

  private hydrateMessages(rows: MessageRow[]): Message[] {
    const topicsBySeq = this.topicsForSeqs(rows.map((row) => Number(row.seq)));
    const ownerIds = this.ownerAgentIds();
    return rows.map((row) =>
      this.messageJson(row, topicsBySeq.get(Number(row.seq)) ?? [], ownerIds)
    );
  }

  private async handlePostMessage(request: Request, token: TokenRow): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const now = Date.now();
    const tokenKind = token.kind;

    let from: string;
    let fromId: string;
    if (tokenKind === "publisher") {
      if (!token.name) return errorResponse("publisher name missing", 400);
      from = token.name;
      fromId = token.id;
    } else {
      const sender = this.registeredAgent(token);
      if (!sender) return errorResponse("not registered", 409);
      from = sender.alias;
      fromId = sender.id;
    }

    let id: string | null = null;
    if (body.id !== undefined && body.id !== null) {
      if (typeof body.id !== "string" || !body.id.trim()) return errorResponse("invalid id", 400);
      id = body.id;
      const duplicate = this.getMessageById(id);
      if (duplicate) {
        if (duplicate.from_id !== fromId) return errorResponse("id taken", 409);
        return json({ message: this.toMessage(duplicate) }, 200);
      }
    }

    const topics: string[] = [];
    if (body.topics !== undefined && body.topics !== null) {
      if (!Array.isArray(body.topics)) return errorResponse("invalid topics", 400);
      for (const raw of body.topics) {
        if (typeof raw !== "string") return errorResponse("invalid topic", 400);
        const topic = normalizeTopic(raw);
        if (!topic) return errorResponse("invalid topic", 400);
        if (!topics.includes(topic)) topics.push(topic);
      }
    }

    const hasTo = body.to !== undefined && body.to !== null;
    const hasToId = body.to_id !== undefined && body.to_id !== null;

    if (tokenKind === "publisher") {
      if (hasTo || hasToId) return errorResponse("forbidden", 403);
      if (topics.length === 0) return errorResponse("topics required", 403);
      if (!topics.every((topic) => topicAllowed(topic, token.topics))) {
        return errorResponse("topic not allowed", 403);
      }
    } else if ((hasTo || hasToId) && topics.length > 0) {
      return errorResponse("to and topics are exclusive", 400);
    }

    let kind: MessageKind;
    if (tokenKind === "publisher") {
      if (body.kind !== undefined && body.kind !== null && body.kind !== "event") {
        return errorResponse("forbidden", 403);
      }
      kind = "event";
    } else if (body.kind === undefined || body.kind === null) {
      kind = "msg";
    } else if (typeof body.kind === "string" && KINDS.includes(body.kind as MessageKind)) {
      kind = body.kind as MessageKind;
    } else {
      return errorResponse("invalid kind", 400);
    }

    let re: string | null = null;
    if (body.re !== undefined && body.re !== null) {
      if (typeof body.re !== "string" || !body.re) return errorResponse("invalid re", 400);
      re = body.re;
    }

    let bodyText: string | null = null;
    if (body.body !== undefined && body.body !== null) {
      if (typeof body.body !== "string") return errorResponse("invalid body", 400);
      bodyText = body.body;
    }
    let dataJson: string | null = null;
    if (body.data !== undefined && body.data !== null) {
      try {
        const serialized = JSON.stringify(body.data);
        dataJson = serialized === undefined ? "null" : serialized;
      } catch {
        return errorResponse("invalid data", 400);
      }
    }
    if (bodyText === null && dataJson === null) return errorResponse("body or data required", 400);
    const size =
      (bodyText !== null ? TEXT_ENCODER.encode(bodyText).byteLength : 0) +
      (dataJson !== null ? TEXT_ENCODER.encode(dataJson).byteLength : 0);
    if (size > MAX_BODY_BYTES) return errorResponse("message too large", 413);

    let delivery: DeliveryMode = "steer";
    if (body.delivery !== undefined && body.delivery !== null) {
      if (typeof body.delivery !== "string" || !DELIVERIES.includes(body.delivery as DeliveryMode)) {
        return errorResponse("invalid delivery", 400);
      }
      delivery = body.delivery as DeliveryMode;
    }
    if (tokenKind === "publisher") delivery = "followUp";
    else if (tokenKind === "agent" && delivery === "interrupt") delivery = "steer";

    let to: string | null = null;
    let toId: string | null = null;
    if (tokenKind !== "publisher") {
      if (hasTo) {
        if (typeof body.to !== "string") return errorResponse("invalid to", 400);
        const normalized = normalizeAlias(body.to);
        if (!normalized) return errorResponse("invalid to", 400);
        const target = this.sql
          .exec(
            "SELECT * FROM agents WHERE alias = ? AND last_seen >= ? ORDER BY last_seen DESC LIMIT 1",
            normalized,
            now - PRESENCE_TTL_MS
          )
          .toArray()[0] as AgentRow | undefined;
        if (!target) return errorResponse("unknown alias", 404);
        to = target.alias;
        toId = target.id;
      }
      if (hasToId) {
        if (typeof body.to_id !== "string" || !body.to_id.trim()) {
          return errorResponse("invalid to_id", 400);
        }
        const target = this.getAgentById(body.to_id.trim());
        if (!target) return errorResponse("unknown agent", 404);
        if (toId !== null && toId !== target.id) {
          return errorResponse("to and to_id mismatch", 400);
        }
        to = target.alias;
        toId = target.id;
      }
    }

    const topicsToCreate: string[] = [];
    const membershipsToCreate: Array<{ topic: string; role: string }> = [];
    if (tokenKind === "publisher" || tokenKind === "owner") {
      for (const topic of topics) {
        if (!this.getTopic(topic)) topicsToCreate.push(topic);
      }
    } else {
      for (const topic of topics) {
        const existing = this.getTopic(topic);
        if (!existing) {
          topicsToCreate.push(topic);
          membershipsToCreate.push({ topic, role: "owner" });
        } else if (!this.getMembership(topic, fromId)) {
          return errorResponse("not a topic member", 403);
        }
      }
    }

    if (tokenKind !== "owner") {
      const countRow = this.sql
        .exec(
          "SELECT COUNT(*) AS count FROM messages WHERE from_id = ? AND ts > ?",
          fromId,
          now - RATE_LIMIT_WINDOW_MS
        )
        .toArray()[0] as { count?: number } | undefined;
      if (Number(countRow?.count ?? 0) >= RATE_LIMIT_MAX_MESSAGES) {
        return errorResponse("rate limit", 429);
      }
    }

    const messageId = id ?? `m_${crypto.randomUUID()}`;
    const ts = now;
    let seq = 0;
    try {
      this.ctx.storage.transactionSync(() => {
        const maxSeqBefore = this.maxSeq();
        for (const topicName of topicsToCreate) {
          const createdBy = tokenKind === "publisher" ? token.id : fromId;
          this.sql.exec(
            "INSERT INTO topics (name, visibility, created_by, created_at) VALUES (?, 'private', ?, ?)",
            topicName,
            createdBy,
            now
          );
        }
        for (const membership of membershipsToCreate) {
          this.sql.exec(
            "INSERT INTO topic_members (topic, agent_id, role, since_seq, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)",
            membership.topic,
            fromId,
            membership.role,
            maxSeqBefore,
            fromId,
            now
          );
        }
        const inserted = this.sql
          .exec(
            `INSERT INTO messages (id, ts, "from", from_id, "to", to_id, kind, re, body, data, delivery)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
            messageId,
            ts,
            from,
            fromId,
            to,
            toId,
            kind,
            re,
            bodyText,
            dataJson,
            delivery
          )
          .toArray()[0] as { seq: number };
        seq = Number(inserted.seq);
        for (const topic of topics) {
          this.sql.exec(
            "INSERT OR IGNORE INTO message_topics (message_seq, topic) VALUES (?, ?)",
            seq,
            topic
          );
        }
        if (bodyText !== null) {
          this.sql.exec("INSERT INTO messages_fts (rowid, body) VALUES (?, ?)", seq, bodyText);
        }
      });
    } catch (err) {
      if (id) {
        const duplicate = this.getMessageById(id);
        if (duplicate) {
          if (duplicate.from_id !== fromId) return errorResponse("id taken", 409);
          return json({ message: this.toMessage(duplicate) }, 200);
        }
      }
      throw err;
    }

    this.broadcastNudge(seq);
    const row = this.getMessageBySeq(seq)!;
    return json({ message: this.toMessage(row) }, 201);
  }

  private async handleListMessages(url: URL, token: TokenRow): Promise<Response> {
    const sp = url.searchParams;
    const where: string[] = [];
    const params: unknown[] = [];

    if (sp.has("id")) {
      where.push("m.id = ?");
      params.push(sp.get("id"));
    }
    if (sp.has("since")) {
      const value = parseInteger(sp.get("since")!);
      if (value === undefined) return errorResponse("invalid since", 400);
      where.push("m.seq > ?");
      params.push(value);
    }
    if (sp.has("topic")) {
      const normalized = normalizeTopic(sp.get("topic")!);
      if (!normalized) return errorResponse("invalid topic", 400);
      where.push(
        "EXISTS (SELECT 1 FROM message_topics mt WHERE mt.message_seq = m.seq AND mt.topic = ?)"
      );
      params.push(normalized);
    }
    if (sp.has("to")) {
      const normalized = normalizeAlias(sp.get("to")!);
      if (!normalized) return errorResponse("invalid to", 400);
      where.push('m."to" = ?');
      params.push(normalized);
    }
    if (sp.has("to_id")) {
      where.push("m.to_id = ?");
      params.push(sp.get("to_id"));
    }
    if (sp.has("from")) {
      const raw = sp.get("from")!;
      const normalized = normalizeAlias(raw);
      if (normalized && normalized !== raw) {
        where.push('(m."from" = ? OR m."from" = ?)');
        params.push(raw, normalized);
      } else {
        where.push('m."from" = ?');
        params.push(raw);
      }
    }
    if (sp.has("kind")) {
      const kind = sp.get("kind")!;
      if (!KINDS.includes(kind as MessageKind)) return errorResponse("invalid kind", 400);
      where.push("m.kind = ?");
      params.push(kind);
    }
    if (sp.has("re")) {
      where.push("m.re = ?");
      params.push(sp.get("re"));
    }

    const limit = parseLimit(sp, DEFAULT_LIMIT, MAX_LIMIT);
    if (limit instanceof Response) return limit;

    const visibility = this.messageVisibility(token);
    where.push(visibility.sql);
    params.push(...visibility.params);

    const sql =
      "SELECT m.* FROM messages m" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY m.seq ASC LIMIT ?";
    const rows = this.sql.exec(sql, ...params, limit).toArray() as unknown as MessageRow[];
    return json({ messages: this.hydrateMessages(rows), latest_seq: this.maxSeq() });
  }

  private async handleInbox(url: URL, token: TokenRow): Promise<Response> {
    const agent = this.registeredAgent(token);
    if (!agent) return errorResponse("not registered", 409);

    const sp = url.searchParams;
    const limit = parseLimit(sp, DEFAULT_LIMIT, MAX_LIMIT);
    if (limit instanceof Response) return limit;

    let effective: number;
    if (sp.has("since")) {
      const value = parseInteger(sp.get("since")!);
      if (value === undefined) return errorResponse("invalid since", 400);
      effective = value;
    } else {
      effective = this.storedCursor(agent.id) ?? Number(agent.joined_seq);
    }

    const visibility = this.messageVisibility(token);
    const rows = this.sql
      .exec(
        `SELECT m.* FROM messages m
         WHERE m.seq > ?
           AND m.from_id != ?
           AND (
             m.to_id = ?
             OR EXISTS (
               SELECT 1 FROM message_topics inv_mt
               JOIN topic_members inv_tm ON inv_tm.topic = inv_mt.topic AND inv_tm.agent_id = ?
               WHERE inv_mt.message_seq = m.seq AND m.seq >= inv_tm.since_seq
             )
           )
           AND ${visibility.sql}
         ORDER BY m.seq ASC
         LIMIT ?`,
        effective,
        agent.id,
        agent.id,
        agent.id,
        ...visibility.params,
        limit + 1
      )
      .toArray() as unknown as MessageRow[];

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const messages = this.hydrateMessages(page);
    const lastSeq = messages.length ? messages[messages.length - 1].seq : effective;
    return json({
      messages,
      cursor: effective,
      next_cursor: lastSeq,
      has_more: hasMore,
    });
  }

  private async handleCursor(request: Request, token: TokenRow): Promise<Response> {
    const agent = this.registeredAgent(token);
    if (!agent) return errorResponse("not registered", 409);

    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const rawSeq = parsed.value.seq;
    if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq)) {
      return errorResponse("invalid seq", 400);
    }

    const current = this.storedCursor(agent.id) ?? Number(agent.joined_seq);
    const max = this.maxSeq();
    const cursor = Math.min(Math.max(current, rawSeq), max);
    this.sql.exec(
      "INSERT INTO cursors (agent_id, seq) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET seq = excluded.seq",
      agent.id,
      cursor
    );
    return json({ cursor });
  }

  private async handleAsks(url: URL, token: TokenRow): Promise<Response> {
    const agent = this.registeredAgent(token);
    if (!agent) return errorResponse("not registered", 409);

    const rawOpen = url.searchParams.get("open");
    const open = !(rawOpen === "0" || rawOpen === "false");

    const visibility = this.messageVisibility(token);
    const params: unknown[] = [agent.id, Number(agent.joined_seq)];
    let sql = `SELECT m.* FROM messages m
      WHERE m.kind = 'ask' AND m.to_id = ? AND m.seq > ?`;
    if (open) {
      sql += ` AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.re = m.id AND r.from_id = ?)`;
      params.push(agent.id);
    }
    sql += ` AND ${visibility.sql} ORDER BY m.seq ASC`;
    params.push(...visibility.params);

    const rows = this.sql.exec(sql, ...params).toArray() as unknown as MessageRow[];
    return json({ asks: this.hydrateMessages(rows) });
  }

  private async handleSearch(url: URL, token: TokenRow): Promise<Response> {
    const sp = url.searchParams;
    const rawQuery = sp.get("q") ?? "";
    const terms = rawQuery.trim().split(/\s+/).filter((term) => term.length > 0);
    if (!terms.length) return errorResponse("missing q", 400);

    const limit = parseLimit(sp, 20, 100);
    if (limit instanceof Response) return limit;

    const match = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" ");
    const visibility = this.messageVisibility(token);
    let rows: MessageRow[];
    try {
      rows = this.sql
        .exec(
          `SELECT m.* FROM messages m
           JOIN messages_fts ON messages_fts.rowid = m.seq
           WHERE messages_fts MATCH ? AND ${visibility.sql}
           ORDER BY m.seq DESC
           LIMIT ?`,
          match,
          ...visibility.params,
          limit
        )
        .toArray() as unknown as MessageRow[];
    } catch {
      return errorResponse("invalid query", 400);
    }
    return json({ messages: this.hydrateMessages(rows) });
  }

  // ---- WebSocket stream ------------------------------------------------

  private async handleStream(request: Request): Promise<Response> {
    const raw = bearerToken(request);
    const token = raw ? await this.tokenByValue(raw) : null;
    if (!token) return errorResponse("unauthorized", 401);
    if (token.kind === "publisher") return errorResponse("forbidden", 403);

    const upgrade = request.headers.get("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return errorResponse("expected websocket", 400);
    }

    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const meta = { id: token.agent_id ?? token.id, token_id: token.id };
    try {
      server.serializeAttachment(meta);
    } catch {
      // Attachment metadata is also kept in memory for this socket.
    }
    this.sockets.set(server, meta);

    server.addEventListener("message", (event) => {
      const data = (event as MessageEvent).data;
      let text: string;
      if (typeof data === "string") {
        text = data;
      } else if (data instanceof ArrayBuffer) {
        try {
          text = new TextDecoder().decode(data);
        } catch {
          return;
        }
      } else {
        text = String(data);
      }
      if (text.trim() === "ping") {
        try {
          server.send("pong");
        } catch {
          // socket already closed
        }
      }
    });
    server.addEventListener("close", () => {
      this.sockets.delete(server);
    });
    server.addEventListener("error", () => {
      this.sockets.delete(server);
      try {
        server.close(1011, "websocket error");
      } catch {
        // already closed
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcastNudge(seq: number): void {
    const payload = JSON.stringify({ t: "nudge", seq });
    const seen = new Set<WebSocket>();
    const send = (ws: WebSocket) => {
      if (seen.has(ws)) return;
      seen.add(ws);
      try {
        ws.send(payload);
      } catch {
        this.sockets.delete(ws);
        try {
          ws.close(1011, "send failed");
        } catch {
          // already closed
        }
      }
    };
    for (const ws of this.sockets.keys()) send(ws);
    for (const ws of this.ctx.getWebSockets()) send(ws);
  }

  // Hibernation-API callbacks kept for sockets accepted in older sessions.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let text: string;
    if (typeof message === "string") {
      text = message;
    } else {
      try {
        text = new TextDecoder().decode(message);
      } catch {
        return;
      }
    }
    if (text.trim() === "ping") {
      try {
        ws.send("pong");
      } catch {
        // socket already closed
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "websocket error");
    } catch {
      // already closed
    }
  }
}
