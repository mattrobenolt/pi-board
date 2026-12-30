import type {
  AgentStatus,
  DeliveryMode,
  Env,
  Message,
  MessageKind,
} from "./types.ts";
import {
  DEFAULT_LIMIT,
  MAX_BODY_BYTES,
  MAX_LIMIT,
  PRESENCE_TTL_MS,
  TOPIC_PATTERN,
  errorResponse,
  json,
  normalizeAlias,
  normalizeTopic,
} from "./types.ts";

const KINDS: readonly MessageKind[] = ["msg", "ask", "reply", "ack", "event"];
const STATUSES: readonly AgentStatus[] = ["idle", "working", "blocked"];
const DELIVERIES: readonly DeliveryMode[] = ["steer", "interrupt", "followUp"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tokens (
    hash TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT,
    topics TEXT NOT NULL DEFAULT '[]',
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
  `CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    "from" TEXT NOT NULL,
    from_id TEXT NOT NULL,
    "to" TEXT,
    kind TEXT NOT NULL DEFAULT 'msg',
    re TEXT,
    body TEXT,
    data TEXT,
    delivery TEXT NOT NULL DEFAULT 'steer'
  )`,
  `CREATE TABLE IF NOT EXISTS message_topics (
    message_seq INTEGER NOT NULL,
    topic TEXT NOT NULL,
    PRIMARY KEY (message_seq, topic)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_message_topics_topic_seq
    ON message_topics (topic, message_seq)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    agent_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    since_seq INTEGER NOT NULL,
    PRIMARY KEY (agent_id, topic)
  )`,
  `CREATE TABLE IF NOT EXISTS cursors (
    agent_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL
  )`,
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
  kind: "agent" | "publisher";
  name: string | null;
  topics: string[];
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

interface MessageRow {
  seq: number;
  id: string;
  ts: number;
  from: string;
  from_id: string;
  to: string | null;
  kind: string;
  re: string | null;
  body: string | null;
  data: string | null;
  delivery: string;
}

interface SubscriptionRow {
  topic: string;
  since_seq: number;
}

type ParsedJson = { ok: true; value: Record<string, unknown> } | { ok: false; response: Response };

async function readJson(request: Request): Promise<ParsedJson> {
  const text = await request.text();
  if (text.length > 262_144) return { ok: false, response: errorResponse("payload too large", 413) };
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
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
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
      return this.handleAdminRevokeToken(request, decodeURIComponent(rest.slice("/admin/tokens/".length)));
    }

    if (rest === "/stream" && method === "GET") {
      return this.handleStream(request, url);
    }

    const token = await this.authenticate(request);
    if (!token) return errorResponse("unauthorized", 401);

    // Publishers are write-only: they may post events and nothing else.
    if (token.kind !== "agent" && !(method === "POST" && rest === "/messages")) {
      return errorResponse("agent token required", 403);
    }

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
        return errorResponse("not found", 404);
    }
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
      .exec("SELECT hash, id, kind, name, topics FROM tokens WHERE hash = ?", hash)
      .toArray()[0] as
      | { hash: string; id: string; kind: string; name: string | null; topics: string }
      | undefined;
    if (!row) return null;
    let topics: string[] = [];
    try {
      const parsed = JSON.parse(row.topics);
      if (Array.isArray(parsed)) topics = parsed.filter((t): t is string => typeof t === "string");
    } catch {
      topics = [];
    }
    return {
      hash: row.hash,
      id: row.id,
      kind: row.kind === "publisher" ? "publisher" : "agent",
      name: row.name ?? null,
      topics,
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
      .exec("SELECT id, kind, name, topics, created_at FROM tokens ORDER BY created_at ASC")
      .toArray() as unknown as Array<{
      id: string;
      kind: string;
      name: string | null;
      topics: string;
      created_at: number;
    }>;
    const tokens = rows.map((row) => {
      let topics: string[] = [];
      try {
        const parsed = JSON.parse(row.topics);
        if (Array.isArray(parsed)) topics = parsed.filter((t): t is string => typeof t === "string");
      } catch {
        topics = [];
      }
      return {
        id: row.id,
        kind: row.kind,
        name: row.name ?? null,
        topics,
        created_at: Number(row.created_at),
      };
    });
    return json({ tokens });
  }

  private async handleAdminRevokeToken(request: Request, id: string): Promise<Response> {
    const denied = await this.requireAdmin(request);
    if (denied) return denied;
    if (!id) return errorResponse("missing id", 400);
    const existing = this.sql.exec("SELECT id FROM tokens WHERE id = ?", id).toArray();
    if (!existing.length) return errorResponse("not found", 404);
    this.sql.exec("DELETE FROM tokens WHERE id = ?", id);
    this.sql.exec("DELETE FROM agents WHERE id = ?", id);
    this.sql.exec("DELETE FROM subscriptions WHERE agent_id = ?", id);
    this.sql.exec("DELETE FROM cursors WHERE agent_id = ?", id);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const attachment = ws.deserializeAttachment() as { id?: string } | null;
        if (attachment && attachment.id === id) ws.close(4401, "revoked");
      } catch {
        // socket already gone
      }
    }
    return json({ ok: true, revoked: id });
  }

  private async handleAdminTokens(request: Request): Promise<Response> {
    const denied = await this.requireAdmin(request);
    if (denied) return denied;
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    const kind = body.kind;
    if (kind !== "agent" && kind !== "publisher") {
      return errorResponse("invalid kind", 400);
    }

    let name: string | null = null;
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== "string" || !body.name.trim()) return errorResponse("invalid name", 400);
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
    const id = `${kind === "agent" ? "a" : "p"}_${randomHex(6)}`;
    const hash = await sha256Hex(token);
    this.sql.exec(
      "INSERT INTO tokens (hash, id, kind, name, topics, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      hash,
      id,
      kind,
      name,
      JSON.stringify(topics),
      Date.now()
    );
    return json({ token, id, kind, name, topics }, 201);
  }

  // ---- Agents ----------------------------------------------------------

  private getAgentById(id: string): AgentRow | undefined {
    return this.sql.exec("SELECT * FROM agents WHERE id = ?", id).toArray()[0] as AgentRow | undefined;
  }

  private subscriptionsFor(agentId: string): SubscriptionRow[] {
    return this.sql
      .exec("SELECT topic, since_seq FROM subscriptions WHERE agent_id = ? ORDER BY topic", agentId)
      .toArray()
      .map((row) => ({ topic: String((row as { topic: unknown }).topic), since_seq: Number((row as { since_seq: unknown }).since_seq) }));
  }

  private storedCursor(agentId: string): number | null {
    const row = this.sql.exec("SELECT seq FROM cursors WHERE agent_id = ?", agentId).toArray()[0] as
      | { seq: number }
      | undefined;
    return row ? Number(row.seq) : null;
  }

  private agentView(row: AgentRow, topics: string[]) {
    return {
      alias: row.alias,
      host: row.host ?? null,
      cwd: row.cwd ?? null,
      model: row.model ?? null,
      status: row.status,
      activity: row.activity ?? null,
      activity_at: row.activity_at === null || row.activity_at === undefined ? null : Number(row.activity_at),
      topics,
      last_seen: Number(row.last_seen),
    };
  }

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

  private parseTopicsField(value: unknown): { ok: true; topics: string[] | undefined } | { ok: false; response: Response } {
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

  private async handleRegister(request: Request, token: TokenRow): Promise<Response> {
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const now = Date.now();
    const existing = this.getAgentById(token.id);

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

    const invalid = this.validateOptionalAgentFields(body);
    if (invalid) return invalid;

    const parsedTopics = this.parseTopicsField(body.topics);
    if (!parsedTopics.ok) return parsedTopics.response;
    const topicList = parsedTopics.topics;

    const conflict = this.sql
      .exec(
        "SELECT id FROM agents WHERE alias = ? AND id != ? AND last_seen >= ?",
        alias,
        token.id,
        now - PRESENCE_TTL_MS
      )
      .toArray()[0];
    if (conflict) return errorResponse("alias in use", 409);

    const nextHost = body.host !== undefined ? cleanField(body.host, 128) : (existing?.host ?? null);
    const nextCwd = body.cwd !== undefined ? cleanField(body.cwd, 512) : (existing?.cwd ?? null);
    const nextModel = body.model !== undefined ? cleanField(body.model, 160) : (existing?.model ?? null);
    const nextStatus =
      body.status !== undefined && body.status !== null ? String(body.status) : (existing?.status ?? "idle");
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
      joinedSeq = this.maxSeq();
      this.sql.exec(
        `INSERT INTO agents (id, alias, host, cwd, model, status, activity, activity_at, joined_seq, registered_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        token.id,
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
        token.id,
        joinedSeq
      );
    } else {
      joinedSeq = Number(existing.joined_seq);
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
        token.id
      );
      this.sql.exec("INSERT OR IGNORE INTO cursors (agent_id, seq) VALUES (?, ?)", token.id, joinedSeq);
    }

    if (topicList !== undefined) {
      const current = new Set(this.subscriptionsFor(token.id).map((s) => s.topic));
      const wanted = new Set(topicList);
      for (const oldTopic of current) {
        if (!wanted.has(oldTopic)) {
          this.sql.exec("DELETE FROM subscriptions WHERE agent_id = ? AND topic = ?", token.id, oldTopic);
        }
      }
      const sinceSeq = this.maxSeq();
      for (const topic of topicList) {
        if (!current.has(topic)) {
          this.sql.exec(
            "INSERT OR IGNORE INTO subscriptions (agent_id, topic, since_seq) VALUES (?, ?, ?)",
            token.id,
            topic,
            sinceSeq
          );
        }
      }
    }

    const row = this.getAgentById(token.id)!;
    const subs = this.subscriptionsFor(token.id);
    const cursor = this.storedCursor(token.id) ?? joinedSeq;
    return json({
      agent: this.agentView(row, subs.map((s) => s.topic)),
      topics: subs,
      cursor,
      joined_seq: joinedSeq,
    });
  }

  private async handleHeartbeat(request: Request, token: TokenRow): Promise<Response> {
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const existing = this.getAgentById(token.id);
    if (!existing) return errorResponse("not registered", 409);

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
      token.id
    );

    const row = this.getAgentById(token.id)!;
    return json({
      ok: true,
      agent: this.agentView(row, this.subscriptionsFor(token.id).map((s) => s.topic)),
    });
  }

  private async handleBye(token: TokenRow): Promise<Response> {
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    this.sql.exec("UPDATE agents SET last_seen = 0 WHERE id = ?", token.id);
    return json({ ok: true });
  }

  private async handleListAgents(_token: TokenRow): Promise<Response> {
    const cutoff = Date.now() - PRESENCE_TTL_MS;
    const rows = this.sql
      .exec("SELECT * FROM agents WHERE last_seen >= ? ORDER BY alias ASC", cutoff)
      .toArray() as unknown as AgentRow[];
    const agents = rows.map((row) =>
      this.agentView(row, this.subscriptionsFor(row.id).map((s) => s.topic))
    );
    return json({ agents });
  }

  // ---- Messages --------------------------------------------------------

  private maxSeq(): number {
    const row = this.sql.exec("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages").toArray()[0] as
      | { max_seq: number }
      | undefined;
    return row ? Number(row.max_seq) : 0;
  }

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

  private messageJson(row: MessageRow, topics: string[]): Message {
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
      to: row.to ?? null,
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
      .exec("SELECT topic FROM message_topics WHERE message_seq = ? ORDER BY topic", row.seq)
      .toArray()
      .map((r) => String((r as { topic: unknown }).topic));
    return this.messageJson(row, topics);
  }

  private hydrateMessages(rows: MessageRow[]): Message[] {
    const topicsBySeq = this.topicsForSeqs(rows.map((row) => Number(row.seq)));
    return rows.map((row) => this.messageJson(row, topicsBySeq.get(Number(row.seq)) ?? []));
  }

  private async handlePostMessage(request: Request, token: TokenRow): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;

    let id: string | null = null;
    if (body.id !== undefined && body.id !== null) {
      if (typeof body.id !== "string" || !body.id.trim()) return errorResponse("invalid id", 400);
      id = body.id;
      const duplicate = this.getMessageById(id);
      if (duplicate) {
        if (duplicate.from_id !== token.id) return errorResponse("id taken", 409);
        return json({ message: this.toMessage(duplicate) }, 200);
      }
    }

    let from: string;
    if (token.kind === "agent") {
      const agent = this.getAgentById(token.id);
      if (!agent) return errorResponse("not registered", 409);
      from = agent.alias;
    } else {
      if (!token.name) return errorResponse("publisher name missing", 400);
      from = token.name;
    }

    let to: string | null = null;
    if (body.to !== undefined && body.to !== null) {
      if (token.kind === "publisher") return errorResponse("forbidden", 403);
      if (typeof body.to !== "string") return errorResponse("invalid to", 400);
      const normalized = normalizeAlias(body.to);
      if (!normalized) return errorResponse("invalid to", 400);
      to = normalized;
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
    if (token.kind === "publisher") {
      if (topics.length === 0) return errorResponse("topics required", 400);
      if (!topics.every((topic) => topicAllowed(topic, token.topics))) {
        return errorResponse("topic not allowed", 403);
      }
    }

    let kind: MessageKind;
    if (token.kind === "publisher") {
      if (body.kind !== undefined && body.kind !== null && body.kind !== "event") {
        return errorResponse("forbidden", 403);
      }
      kind = "event";
    } else {
      if (body.kind === undefined || body.kind === null) {
        kind = "msg";
      } else if (typeof body.kind === "string" && KINDS.includes(body.kind as MessageKind)) {
        kind = body.kind as MessageKind;
      } else {
        return errorResponse("invalid kind", 400);
      }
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
        dataJson = JSON.stringify(body.data);
      } catch {
        return errorResponse("invalid data", 400);
      }
    }

    if (bodyText === null && dataJson === null) {
      return errorResponse("body or data required", 400);
    }

    const encoder = new TextEncoder();
    const size =
      (bodyText !== null ? encoder.encode(bodyText).length : 0) +
      (dataJson !== null ? encoder.encode(dataJson).length : 0);
    if (size > MAX_BODY_BYTES) return errorResponse("message too large", 413);

    let delivery: DeliveryMode = "steer";
    if (body.delivery !== undefined && body.delivery !== null) {
      if (typeof body.delivery !== "string" || !DELIVERIES.includes(body.delivery as DeliveryMode)) {
        return errorResponse("invalid delivery", 400);
      }
      delivery = body.delivery as DeliveryMode;
    }
    // A publisher cannot interrupt or steer an agent; events wait for a turn.
    if (token.kind === "publisher") delivery = "followUp";

    const messageId = id ?? `m_${crypto.randomUUID()}`;
    const ts = Date.now();
    let seq = 0;
    try {
      this.ctx.storage.transactionSync(() => {
        const inserted = this.sql
          .exec(
            `INSERT INTO messages (id, ts, "from", from_id, "to", kind, re, body, data, delivery)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
            messageId,
            ts,
            from,
            token.id,
            to,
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
          if (duplicate.from_id !== token.id) return errorResponse("id taken", 409);
          return json({ message: this.toMessage(duplicate) }, 200);
        }
      }
      throw err;
    }

    this.broadcastNudge(seq);
    const row = this.getMessageBySeq(seq)!;
    return json({ message: this.toMessage(row) }, 201);
  }

  private async handleListMessages(url: URL, _token: TokenRow): Promise<Response> {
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
    if (sp.has("from")) {
      where.push('m."from" = ?');
      params.push(sp.get("from"));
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

    const sql =
      "SELECT m.* FROM messages m" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY m.seq ASC LIMIT ?";
    const rows = this.sql.exec(sql, ...params, limit).toArray() as unknown as MessageRow[];
    return json({ messages: this.hydrateMessages(rows), latest_seq: this.maxSeq() });
  }

  private async handleInbox(url: URL, token: TokenRow): Promise<Response> {
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    const agent = this.getAgentById(token.id);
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
      effective = this.storedCursor(token.id) ?? Number(agent.joined_seq);
    }

    const rows = this.sql
      .exec(
        `SELECT m.* FROM messages m
         WHERE m.seq > ?
           AND m.from_id != ?
           AND (
             m."to" = ?
             OR EXISTS (
               SELECT 1 FROM subscriptions s
               JOIN message_topics mt ON mt.topic = s.topic
               WHERE s.agent_id = ? AND mt.message_seq = m.seq AND m.seq >= s.since_seq
             )
           )
         ORDER BY m.seq ASC
         LIMIT ?`,
        effective,
        token.id,
        agent.alias,
        token.id,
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
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    const agent = this.getAgentById(token.id);
    if (!agent) return errorResponse("not registered", 409);

    const parsed = await readJson(request);
    if (!parsed.ok) return parsed.response;
    const rawSeq = parsed.value.seq;
    if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq)) {
      return errorResponse("invalid seq", 400);
    }

    const current = this.storedCursor(token.id) ?? Number(agent.joined_seq);
    const max = this.maxSeq();
    const cursor = Math.min(Math.max(current, rawSeq), max);
    this.sql.exec(
      "INSERT INTO cursors (agent_id, seq) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET seq = excluded.seq",
      token.id,
      cursor
    );
    return json({ cursor });
  }

  private async handleAsks(url: URL, token: TokenRow): Promise<Response> {
    if (token.kind !== "agent") return errorResponse("agent token required", 403);
    const agent = this.getAgentById(token.id);
    if (!agent) return errorResponse("not registered", 409);

    const rawOpen = url.searchParams.get("open");
    const open = !(rawOpen === "0" || rawOpen === "false");

    const params: unknown[] = [agent.alias, Number(agent.joined_seq)];
    let sql = `SELECT m.* FROM messages m
      WHERE m.kind = 'ask' AND m."to" = ? AND m.seq > ?`;
    if (open) {
      sql += ` AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.re = m.id AND r.from_id = ?)`;
      params.push(token.id);
    }
    sql += " ORDER BY m.seq ASC";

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
    let rows: MessageRow[];
    try {
      rows = this.sql
        .exec(
          `SELECT m.* FROM messages m
           JOIN messages_fts ON messages_fts.rowid = m.seq
           WHERE messages_fts MATCH ?
           ORDER BY m.seq DESC
           LIMIT ?`,
          match,
          limit
        )
        .toArray() as unknown as MessageRow[];
    } catch {
      return errorResponse("invalid query", 400);
    }
    return json({ messages: this.hydrateMessages(rows) });
  }

  // ---- WebSocket stream ------------------------------------------------

  private async handleStream(request: Request, _url: URL): Promise<Response> {
    const raw = bearerToken(request);
    const token = raw ? await this.tokenByValue(raw) : null;
    if (!token) return errorResponse("unauthorized", 401);
    if (token.kind !== "agent") return errorResponse("agent token required", 403);

    const upgrade = request.headers.get("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return errorResponse("expected websocket", 400);
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: token.id, kind: token.kind });
    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcastNudge(seq: number): void {
    const payload = JSON.stringify({ t: "nudge", seq });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {
          // already closed
        }
      }
    }
  }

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
