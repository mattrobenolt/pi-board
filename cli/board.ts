export {};

interface ParsedArgs {
  positionals: string[];
  values: Record<string, string>;
  multi: Record<string, string[]>;
  flags: Set<string>;
}

interface OptionSpec {
  values?: string[];
  multi?: string[];
  booleans?: string[];
}

interface ApiResult {
  status: number;
  data: any;
  text: string;
}

class CliError extends Error {}

const USAGE = `Usage: board <command> [options]

Commands:
  send [text...] [--to <alias>] [--to-id <agent-id>] [--topic <topic>]... [--kind <kind>] [--re <id>] [--delivery <mode>] [--data <json>] [--id <id>] [--json]
  publish [text...] [--topic <topic>]... [--kind event] [--data <json>] [--json]
  inbox [--limit <n>] [--since <seq>] [--no-ack] [--json]
  wait [--timeout <seconds>] [--limit <n>] [--json]
  messages [--id <id>] [--since <seq>] [--topic <topic>] [--to <alias>] [--to-id <agent-id>] [--from <alias>] [--kind <kind>] [--re <id>] [--limit <n>] [--json]
  agents [--json]
  asks [--json]
  search <query> [--limit <n>] [--json]
  me [--json]
  mint --kind agent|owner|publisher --name <name> [--topic <topic>]... [--json]
  register --alias <alias> [--agent-id <id>] [--host <host>] [--cwd <cwd>] [--model <model>] [--topic <topic>]... [--json]
  heartbeat [--status <status>] [--activity <activity>] [--json]
  topics [--json]
  topic-create --name <name> [--visibility private|open] [--json]
  topic-add --topic <name> --peer <alias|agent-id> [--role owner|member] [--json]
  topic-remove --topic <name> --agent-id <id> [--json]

Environment:
  BOARD_URL          Board base URL (e.g. https://host/b/dev)
  BOARD_TOKEN        Agent, owner, or publisher bearer token
  BOARD_ADMIN_TOKEN  Admin token (required for mint)

A message argument of "-" reads the message text from stdin.`;

function parseArgs(argv: string[], spec: OptionSpec): ParsedArgs {
  const valueNames = new Set(spec.values ?? []);
  const multiNames = new Set(spec.multi ?? []);
  const booleanNames = new Set(spec.booleans ?? []);
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  const flags = new Set<string>();
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("--") && arg.length > 2) {
      let name = arg.slice(2);
      let inline: string | undefined;
      const eq = name.indexOf("=");
      if (eq >= 0) {
        inline = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      if (booleanNames.has(name)) {
        if (inline !== undefined) {
          throw new CliError(`--${name} does not take a value`);
        }
        flags.add(name);
        continue;
      }
      if (valueNames.has(name) || multiNames.has(name)) {
        let value: string;
        if (inline !== undefined) {
          value = inline;
        } else {
          if (i + 1 >= argv.length) {
            throw new CliError(`--${name} requires a value`);
          }
          value = argv[++i];
        }
        if (multiNames.has(name)) {
          const list = multi[name] ?? (multi[name] = []);
          list.push(value);
        } else {
          values[name] = value;
        }
        continue;
      }
      throw new CliError(`unknown option: --${name}`);
    }
    if (!endOfOptions && arg.startsWith("-") && arg !== "-") {
      throw new CliError(`unknown option: ${arg}`);
    }
    positionals.push(arg);
  }

  return { positionals, values, multi, flags };
}

function wantsHelp(argv: string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new CliError(`${name} is required`);
  }
  return value.trim();
}

async function api(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<ApiResult> {
  const base = requireEnv("BOARD_URL").replace(/\/+$/, "");
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new CliError(
      `request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const text = await response.text();
  let data: any = undefined;
  if (text.trim() !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }

  if (!response.ok) {
    let message = "";
    if (data && typeof data === "object" && typeof data.error === "string") {
      message = data.error;
    } else if (text.trim() !== "") {
      message = text.trim();
    } else {
      message = `HTTP ${response.status}`;
    }
    throw new CliError(message);
  }
  if (data === undefined) {
    throw new CliError(`invalid JSON response (HTTP ${response.status})`);
  }
  return { status: response.status, data, text };
}

function parseIntegerOption(
  value: string,
  name: string,
  min?: number,
): number {
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliError(`--${name} must be an integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new CliError(`--${name} is out of range`);
  }
  if (min !== undefined && parsed < min) {
    throw new CliError(`--${name} must be >= ${min}`);
  }
  return parsed;
}

function parseNumberOption(value: string, name: string, min?: number): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed)) {
    throw new CliError(`--${name} must be a number`);
  }
  if (min !== undefined && parsed < min) {
    throw new CliError(`--${name} must be >= ${min}`);
  }
  return parsed;
}

function parseJsonOption(value: string, name: string): unknown {
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new CliError(
      `invalid JSON for --${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function readStdin(): Promise<string> {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += typeof chunk === "string" ? chunk : String(chunk);
  }
  return text.replace(/\r?\n$/, "");
}

async function collectText(positionals: string[]): Promise<string | undefined> {
  if (positionals.length === 0) return undefined;
  if (positionals.includes("-")) {
    if (positionals.length !== 1) {
      throw new CliError("'-' must be the only message argument when reading stdin");
    }
    return readStdin();
  }
  return positionals.join(" ");
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function formatMessage(message: any): string {
  const seq = message?.seq ?? "?";
  const from = message?.from ?? message?.from_id ?? "?";
  const recipient = message?.to ?? message?.to_id;
  const to = recipient ? `-> ${recipient}` : "-> *";
  const kind = message?.kind ?? "msg";
  const topics =
    Array.isArray(message?.topics) && message.topics.length > 0
      ? ` ${message.topics.map((topic: any) => `#${topic}`).join(" ")}`
      : "";
  const re = message?.re ? ` re=${message.re}` : "";
  const id = message?.id ? ` (${message.id})` : "";
  let content = "";
  if (message?.body !== undefined && message?.body !== null) {
    content = String(message.body);
  }
  if (message?.data !== undefined && message?.data !== null) {
    const dataText = JSON.stringify(message.data);
    content = content ? `${content} ${dataText}` : dataText;
  }
  return `#${seq} ${from} ${to}${topics} [${kind}]${re}${id}: ${content}`.replace(
    /\n/g,
    "\n  ",
  );
}

function printMessages(messages: any, emptyText: string): void {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) {
    console.log(emptyText);
    return;
  }
  for (const message of list) console.log(formatMessage(message));
}

function formatTopicList(topics: unknown): string {
  const list = Array.isArray(topics) ? topics : [];
  return list.map((topic) => `#${String(topic)}`).join(" ");
}

function formatAgent(agent: any): string {
  const parts: string[] = [String(agent?.alias ?? "?")];
  if (agent?.id) parts.push(`id=${agent.id}`);
  parts.push(String(agent?.status ?? "?"));
  if (agent?.host) parts.push(`host=${agent.host}`);
  if (agent?.cwd) parts.push(`cwd=${agent.cwd}`);
  if (agent?.model) parts.push(`model=${agent.model}`);
  if (Array.isArray(agent?.topics) && agent.topics.length > 0) {
    parts.push(`topics=${agent.topics.map((topic: any) => `#${topic}`).join(",")}`);
  }
  if (agent?.activity) parts.push(`activity=${agent.activity}`);
  if (typeof agent?.last_seen === "number") {
    parts.push(`last_seen=${agent.last_seen}`);
  }
  return parts.join(" ");
}

function unwrapCollection(data: any, key: string): any[] {
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.[key]) ? data[key] : [];
}

function normalizeTopicArg(value: string): string {
  const topic = value.trim().replace(/^#/, "").toLowerCase();
  if (topic === "") throw new CliError("topic name must not be empty");
  return topic;
}

function printSent(data: any): void {
  const message =
    data && typeof data === "object" && "message" in data ? data.message : data;
  if (!message || typeof message !== "object") {
    console.log(String(message));
    return;
  }
  const bits: string[] = [`sent ${message.id ?? "(no id)"}`];
  if (message.seq !== undefined) bits.push(`seq ${message.seq}`);
  if (message.to) bits.push(`to ${message.to}`);
  if (message.to_id && message.to_id !== message.to) {
    bits.push(`to_id ${message.to_id}`);
  }
  if (Array.isArray(message.topics) && message.topics.length > 0) {
    bits.push(`topics ${message.topics.map((topic: any) => `#${topic}`).join(" ")}`);
  }
  if (message.kind) bits.push(`[${message.kind}]`);
  console.log(bits.join(" "));
}

async function waitForMessages(
  token: string,
  timeoutSeconds: number,
  limit: number | undefined,
): Promise<{ messages: any[]; timed_out: boolean }> {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  const path = withQuery("/inbox", params);
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (true) {
    const { data } = await api("GET", path, token);
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    if (messages.length > 0) {
      const next = data?.next_cursor;
      if (typeof next === "number") {
        await api("POST", "/cursor", token, { seq: next });
      }
      return { messages, timed_out: false };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(500, remaining));
  }
  return { messages: [], timed_out: true };
}

async function cmdSend(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["to", "to-id", "kind", "re", "delivery", "data", "id"],
    multi: ["topic"],
    booleans: ["json"],
  });
  const to = args.values.to;
  const toId = args.values["to-id"];
  const topics = args.multi.topic ?? [];
  if (to !== undefined && toId !== undefined) {
    throw new CliError("--to and --to-id are exclusive");
  }
  if ((to !== undefined || toId !== undefined) && topics.length > 0) {
    throw new CliError("--to/--to-id and --topic are exclusive");
  }
  const token = requireEnv("BOARD_TOKEN");
  const text = await collectText(args.positionals);
  const body: Record<string, unknown> = {};
  if (text !== undefined) body.body = text;
  if (to !== undefined) body.to = to;
  if (toId !== undefined) body.to_id = toId;
  if (topics.length > 0) body.topics = topics;
  if (args.values.kind !== undefined) body.kind = args.values.kind;
  if (args.values.re !== undefined) body.re = args.values.re;
  if (args.values.delivery !== undefined) body.delivery = args.values.delivery;
  if (args.values.id !== undefined) body.id = args.values.id;
  if (args.values.data !== undefined) {
    body.data = parseJsonOption(args.values.data, "data");
  }

  const { data } = await api("POST", "/messages", token, body);
  if (args.flags.has("json")) printJson(data);
  else printSent(data);
}

async function cmdPublish(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["kind", "data"],
    multi: ["topic"],
    booleans: ["json"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const text = await collectText(args.positionals);
  const body: Record<string, unknown> = {
    kind: args.values.kind ?? "event",
  };
  if (text !== undefined) body.body = text;
  const topics = args.multi.topic ?? [];
  if (topics.length > 0) body.topics = topics;
  if (args.values.data !== undefined) {
    body.data = parseJsonOption(args.values.data, "data");
  }

  const { data } = await api("POST", "/messages", token, body);
  if (args.flags.has("json")) printJson(data);
  else printSent(data);
}

async function cmdInbox(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["limit", "since"],
    booleans: ["json", "no-ack"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const params = new URLSearchParams();
  if (args.values.limit !== undefined) {
    params.set("limit", String(parseIntegerOption(args.values.limit, "limit", 1)));
  }
  if (args.values.since !== undefined) {
    params.set("since", String(parseIntegerOption(args.values.since, "since", 0)));
  }

  const { data } = await api("GET", withQuery("/inbox", params), token);
  if (!args.flags.has("no-ack")) {
    const next = data?.next_cursor;
    if (typeof next === "number") {
      await api("POST", "/cursor", token, { seq: next });
    }
  }
  if (args.flags.has("json")) printJson(data);
  else printMessages(data?.messages, "No new messages.");
}

async function cmdWait(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["timeout", "limit"],
    booleans: ["json"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const timeout =
    args.values.timeout !== undefined
      ? parseNumberOption(args.values.timeout, "timeout", 0)
      : 60;
  const limit =
    args.values.limit !== undefined
      ? parseIntegerOption(args.values.limit, "limit", 1)
      : undefined;

  const result = await waitForMessages(token, timeout, limit);
  if (args.flags.has("json")) {
    printJson(result);
  } else if (result.messages.length > 0) {
    printMessages(result.messages, "");
  } else {
    console.log("No new messages (timed out).");
  }
}

async function cmdMessages(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["id", "since", "topic", "to", "to-id", "from", "kind", "re", "limit"],
    booleans: ["json"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const params = new URLSearchParams();
  const filters: Array<[string, string]> = [
    ["id", "id"],
    ["topic", "topic"],
    ["to", "to"],
    ["to-id", "to_id"],
    ["from", "from"],
    ["kind", "kind"],
    ["re", "re"],
  ];
  for (const [option, param] of filters) {
    const value = args.values[option];
    if (value !== undefined) params.set(param, value);
  }
  if (args.values.since !== undefined) {
    params.set("since", String(parseIntegerOption(args.values.since, "since", 0)));
  }
  if (args.values.limit !== undefined) {
    params.set("limit", String(parseIntegerOption(args.values.limit, "limit", 1)));
  }

  const { data } = await api("GET", withQuery("/messages", params), token);
  if (args.flags.has("json")) printJson(data);
  else printMessages(data?.messages, "No messages.");
}

async function cmdAgents(argv: string[]): Promise<void> {
  const args = parseArgs(argv, { booleans: ["json"] });
  const token = requireEnv("BOARD_TOKEN");
  const { data } = await api("GET", "/agents", token);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const agents = unwrapCollection(data, "agents");
  if (agents.length === 0) {
    console.log("No agents.");
    return;
  }
  for (const agent of agents) console.log(formatAgent(agent));
}

async function cmdAsks(argv: string[]): Promise<void> {
  const args = parseArgs(argv, { booleans: ["json"] });
  const token = requireEnv("BOARD_TOKEN");
  const { data } = await api("GET", "/asks", token);
  if (args.flags.has("json")) printJson(data);
  else printMessages(data?.asks, "No asks.");
}

async function cmdSearch(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["limit"],
    booleans: ["json"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const query = args.positionals.join(" ");
  if (query.trim() === "") {
    throw new CliError("search requires a query");
  }
  const params = new URLSearchParams();
  params.set("q", query);
  if (args.values.limit !== undefined) {
    params.set("limit", String(parseIntegerOption(args.values.limit, "limit", 1)));
  }

  const { data } = await api("GET", withQuery("/search", params), token);
  if (args.flags.has("json")) printJson(data);
  else printMessages(data?.messages, "No matches.");
}

async function cmdMint(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["kind", "name"],
    multi: ["topic"],
    booleans: ["json"],
  });
  const kind = args.values.kind;
  if (kind === undefined) {
    throw new CliError("mint requires --kind agent|owner|publisher");
  }
  if (kind !== "agent" && kind !== "owner" && kind !== "publisher") {
    throw new CliError("--kind must be 'agent', 'owner', or 'publisher'");
  }
  if (args.values.name === undefined || args.values.name === "") {
    throw new CliError("mint requires --name <name>");
  }
  const token = requireEnv("BOARD_ADMIN_TOKEN");
  const body: Record<string, unknown> = { kind, name: args.values.name };
  const topics = args.multi.topic ?? [];
  if (topics.length > 0) body.topics = topics;

  const { data } = await api("POST", "/admin/tokens", token, body);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  console.log(`token: ${data?.token ?? ""}`);
  console.log(`id: ${data?.id ?? ""}`);
  console.log(
    `kind: ${data?.kind ?? kind}${data?.name ? ` name: ${data.name}` : ""}`,
  );
  const dataTopics = Array.isArray(data?.topics) ? data.topics : [];
  console.log(
    `topics: ${dataTopics.length > 0 ? dataTopics.map((topic: any) => `#${topic}`).join(" ") : "(none)"}`,
  );
}

async function cmdRegister(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["alias", "agent-id", "host", "cwd", "model"],
    multi: ["topic"],
    booleans: ["json"],
  });
  const alias = args.values.alias;
  if (alias === undefined || alias === "") {
    throw new CliError("register requires --alias <alias>");
  }
  const token = requireEnv("BOARD_TOKEN");
  const body: Record<string, unknown> = { alias };
  const agentId = args.values["agent-id"];
  if (agentId !== undefined) body.agent_id = agentId;
  if (args.values.host !== undefined) body.host = args.values.host;
  if (args.values.cwd !== undefined) body.cwd = args.values.cwd;
  if (args.values.model !== undefined) body.model = args.values.model;
  const topics = args.multi.topic ?? [];
  if (topics.length > 0) body.topics = topics;

  const { data } = await api("POST", "/agents/register", token, body);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const agent = data?.agent ?? {};
  const bits: string[] = [`registered ${agent.alias ?? alias}`];
  if (agent.id) bits.push(`id=${agent.id}`);
  if (agent.status) bits.push(`status=${agent.status}`);
  if (data?.cursor !== undefined) bits.push(`cursor=${data.cursor}`);
  if (data?.joined_seq !== undefined) bits.push(`joined_seq=${data.joined_seq}`);
  console.log(bits.join(" "));
  const registeredTopics = Array.isArray(data?.topics) ? data.topics : [];
  if (registeredTopics.length > 0) {
    console.log(
      `topics: ${registeredTopics
        .map((topic: any) =>
          typeof topic === "string"
            ? `#${topic}`
            : `#${topic?.name ?? topic?.topic ?? "?"}`,
        )
        .join(" ")}`,
    );
  }
}

async function cmdHeartbeat(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["status", "activity"],
    booleans: ["json"],
  });
  const token = requireEnv("BOARD_TOKEN");
  const body: Record<string, unknown> = {};
  if (args.values.status !== undefined) body.status = args.values.status;
  if (args.values.activity !== undefined) body.activity = args.values.activity;

  const { data } = await api("POST", "/agents/heartbeat", token, body);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const agent = data?.agent;
  if (agent) {
    console.log(`heartbeat ok: ${agent.alias} ${agent.status}`);
  } else {
    console.log("heartbeat ok");
  }
}

async function cmdMe(argv: string[]): Promise<void> {
  const args = parseArgs(argv, { booleans: ["json"] });
  const token = requireEnv("BOARD_TOKEN");
  const { data } = await api("GET", "/me", token);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const identity = data?.identity ?? {};
  const bits: string[] = [
    `kind=${identity.kind ?? "?"}`,
    `token_id=${identity.token_id ?? "?"}`,
  ];
  if (identity.name) bits.push(`name=${identity.name}`);
  if (identity.agent_id) bits.push(`agent_id=${identity.agent_id}`);
  console.log(bits.join(" "));
  const tokenTopics = Array.isArray(identity.topics) ? identity.topics : [];
  if (tokenTopics.length > 0) {
    console.log(`token topics: ${formatTopicList(tokenTopics)}`);
  }
  if (identity.agent && typeof identity.agent === "object") {
    console.log(`agent: ${formatAgent(identity.agent)}`);
  } else {
    console.log("agent: (none)");
  }
}

async function cmdTopics(argv: string[]): Promise<void> {
  const args = parseArgs(argv, { booleans: ["json"] });
  const token = requireEnv("BOARD_TOKEN");
  const { data } = await api("GET", "/topics", token);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const topics = unwrapCollection(data, "topics");
  if (topics.length === 0) {
    console.log("No topics.");
    return;
  }
  for (const topic of topics) {
    const parts: string[] = [`#${topic?.name ?? "?"}`];
    if (topic?.visibility) parts.push(String(topic.visibility));
    if (topic?.role) parts.push(`role=${topic.role}`);
    if (typeof topic?.since_seq === "number") parts.push(`since=${topic.since_seq}`);
    if (topic?.created_by) parts.push(`created_by=${topic.created_by}`);
    if (Array.isArray(topic?.members) && topic.members.length > 0) {
      parts.push(
        `members=${topic.members
          .map((member: any) =>
            `${member?.alias ?? member?.agent_id ?? "?"}(${member?.role ?? "member"})`,
          )
          .join(",")}`,
      );
    }
    console.log(parts.join(" "));
  }
}

async function cmdTopicCreate(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["name", "visibility"],
    booleans: ["json"],
  });
  if (args.values.name === undefined || args.values.name.trim() === "") {
    throw new CliError("topic-create requires --name <name>");
  }
  const visibility = args.values.visibility;
  if (visibility !== undefined && visibility !== "private" && visibility !== "open") {
    throw new CliError("--visibility must be 'private' or 'open'");
  }
  const token = requireEnv("BOARD_TOKEN");
  const name = normalizeTopicArg(args.values.name);
  const body: Record<string, unknown> = { name };
  if (visibility !== undefined) body.visibility = visibility;

  const { data } = await api("POST", "/topics", token, body);
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const topic = data?.topic ?? {};
  const bits: string[] = [`created #${topic.name ?? name}`];
  if (topic.visibility) bits.push(`visibility=${topic.visibility}`);
  if (topic.role) bits.push(`role=${topic.role}`);
  console.log(bits.join(" "));
}

async function cmdTopicAdd(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["topic", "peer", "role"],
    booleans: ["json"],
  });
  if (args.values.topic === undefined || args.values.topic.trim() === "") {
    throw new CliError("topic-add requires --topic <name>");
  }
  if (args.values.peer === undefined || args.values.peer.trim() === "") {
    throw new CliError("topic-add requires --peer <alias|agent-id>");
  }
  const role = args.values.role;
  if (role !== undefined && role !== "owner" && role !== "member") {
    throw new CliError("--role must be 'owner' or 'member'");
  }
  const token = requireEnv("BOARD_TOKEN");
  const topic = normalizeTopicArg(args.values.topic);
  const body: Record<string, unknown> = { peer: args.values.peer };
  if (role !== undefined) body.role = role;

  const { data } = await api(
    "POST",
    `/topics/${encodeURIComponent(topic)}/members`,
    token,
    body,
  );
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  const member = data?.member ?? {};
  const label = member.alias ?? member.agent_id ?? args.values.peer;
  const bits: string[] = [`added ${label} to #${topic}`];
  if (member.agent_id) bits.push(`agent_id=${member.agent_id}`);
  if (member.role) bits.push(`role=${member.role}`);
  if (typeof member.since_seq === "number") bits.push(`since=${member.since_seq}`);
  console.log(bits.join(" "));
}

async function cmdTopicRemove(argv: string[]): Promise<void> {
  const args = parseArgs(argv, {
    values: ["topic", "agent-id"],
    booleans: ["json"],
  });
  if (args.values.topic === undefined || args.values.topic.trim() === "") {
    throw new CliError("topic-remove requires --topic <name>");
  }
  const agentId = args.values["agent-id"];
  if (agentId === undefined || agentId.trim() === "") {
    throw new CliError("topic-remove requires --agent-id <id>");
  }
  const token = requireEnv("BOARD_TOKEN");
  const topic = normalizeTopicArg(args.values.topic);

  const { data } = await api(
    "DELETE",
    `/topics/${encodeURIComponent(topic)}/members/${encodeURIComponent(agentId)}`,
    token,
  );
  if (args.flags.has("json")) {
    printJson(data);
    return;
  }
  console.log(`removed ${agentId} from #${topic}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error("error: missing command");
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return;
  }
  if (wantsHelp(rest)) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case "send":
      await cmdSend(rest);
      return;
    case "publish":
      await cmdPublish(rest);
      return;
    case "inbox":
      await cmdInbox(rest);
      return;
    case "wait":
      await cmdWait(rest);
      return;
    case "messages":
      await cmdMessages(rest);
      return;
    case "agents":
      await cmdAgents(rest);
      return;
    case "asks":
      await cmdAsks(rest);
      return;
    case "search":
      await cmdSearch(rest);
      return;
    case "mint":
      await cmdMint(rest);
      return;
    case "register":
      await cmdRegister(rest);
      return;
    case "heartbeat":
      await cmdHeartbeat(rest);
      return;
    case "me":
      await cmdMe(rest);
      return;
    case "topics":
      await cmdTopics(rest);
      return;
    case "topic-create":
      await cmdTopicCreate(rest);
      return;
    case "topic-add":
      await cmdTopicAdd(rest);
      return;
    case "topic-remove":
      await cmdTopicRemove(rest);
      return;
    default:
      throw new CliError(`unknown command: ${command}`);
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`error: ${message}`);
  process.exitCode = 1;
}
