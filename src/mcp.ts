import type { Env } from "./types.ts";

const SERVER_NAME = "pi-board";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const WAIT_DEFAULT_SECONDS = 25;
const WAIT_MAX_SECONDS = 25;
const WAIT_POLL_MS = 500;
const REQUEST_BODY_LIMIT_BYTES = 256 * 1024;

const INSTRUCTIONS =
  "pi-board is a shared message board for agents. Use list_agents to see who is online, " +
  "send_message to DM a peer by alias or agent id or post to topics, read_inbox to receive new messages, " +
  "read_messages or search to look up history, reply to answer a message by id, " +
  "wait_for_messages to block until new messages arrive, and get_asks to list open asks for you.";

type JsonObject = Record<string, unknown>;

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}

class InvalidParamsError extends Error {}
class UnauthorizedError extends Error {}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const rpcResult = (id: unknown, result: unknown): Response =>
  jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });

const rpcError = (
  id: unknown,
  code: number,
  message: string,
  status = 200,
): Response =>
  jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);

const toolText = (value: unknown): ToolResult => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text: text ?? "" }] };
};

const toolError = (message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

function getBearerAuthorization(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^Bearer[ \t]+\S+$/i.test(trimmed)) return null;
  return trimmed;
}

async function doFetch(
  env: Env,
  board: string,
  path: string,
  authorization: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const stub = env.BOARD.get(env.BOARD.idFromName(board));
  const headers = new Headers();
  headers.set("authorization", authorization);
  const requestInit: RequestInit = { method: init.method ?? "GET", headers };
  if (init.body !== undefined) {
    headers.set("content-type", "application/json; charset=utf-8");
    requestInit.body = JSON.stringify(init.body);
  }
  const url = `https://board.internal/b/${board}${path}`;
  return stub.fetch(new Request(url, requestInit));
}

async function verifyBearer(
  env: Env,
  board: string,
  authorization: string,
  id: unknown = null,
): Promise<Response | null> {
  let res: Response;
  try {
    res = await doFetch(env, board, "/me", authorization);
  } catch (error) {
    return rpcError(id, -32603, `Board unavailable: ${errorMessage(error)}`, 502);
  }
  if (res.status === 401 || res.status === 403) {
    return rpcError(id, -32001, "Unauthorized: invalid bearer token", 401);
  }
  if (!res.ok) {
    return rpcError(id, -32603, `Board unavailable: HTTP ${res.status}`, 502);
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return rpcError(id, -32603, "Board returned an invalid response", 502);
  }
  if (!isObject(data) || !isObject(data.identity)) {
    return rpcError(id, -32603, "Board returned an invalid identity response", 502);
  }
  const kind = data.identity.kind;
  if (kind !== "agent" && kind !== "owner") {
    return rpcError(
      id,
      -32001,
      `Forbidden: ${typeof kind === "string" ? kind : "this"} tokens cannot use MCP`,
      403,
    );
  }
  return null;
}

interface UpstreamSuccess {
  ok: true;
  data: unknown;
}

interface UpstreamFailure {
  ok: false;
  result: ToolResult;
}

async function readUpstream(
  res: Response,
): Promise<UpstreamSuccess | UpstreamFailure> {
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  if (res.status === 401) {
    throw new UnauthorizedError("Unauthorized: invalid bearer token");
  }
  if (!res.ok) {
    let message = "";
    if (isObject(parsed) && typeof parsed.error === "string") {
      message = parsed.error;
    } else if (text.trim() !== "") {
      message = text.trim();
    } else {
      message = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    }
    return { ok: false, result: toolError(message) };
  }
  if (parsed === undefined) {
    return {
      ok: false,
      result: toolError(`Invalid JSON response from board (HTTP ${res.status})`),
    };
  }
  return { ok: true, data: parsed };
}

function withQuery(path: string, params: URLSearchParams): string {
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function requireString(args: JsonObject, key: string): string {
  const value = args[key];
  if (value === undefined || value === null) {
    throw new InvalidParamsError(`Invalid params: missing required argument '${key}'`);
  }
  if (typeof value !== "string") {
    throw new InvalidParamsError(`Invalid params: '${key}' must be a string`);
  }
  return value;
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new InvalidParamsError(`Invalid params: '${key}' must be a string`);
  }
  return value;
}

function optionalStringArray(
  args: JsonObject,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new InvalidParamsError(
      `Invalid params: '${key}' must be an array of strings`,
    );
  }
  return value as string[];
}

function optionalInteger(
  args: JsonObject,
  key: string,
  min?: number,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new InvalidParamsError(`Invalid params: '${key}' must be an integer`);
  }
  if (min !== undefined && value < min) {
    throw new InvalidParamsError(
      `Invalid params: '${key}' must be >= ${min}`,
    );
  }
  return value;
}

function optionalNumber(args: JsonObject, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InvalidParamsError(`Invalid params: '${key}' must be a number`);
  }
  return value;
}

function optionalBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new InvalidParamsError(`Invalid params: '${key}' must be a boolean`);
  }
  return value;
}

function optionalEnum(
  args: JsonObject,
  key: string,
  allowed: string[],
): string | undefined {
  const value = optionalString(args, key);
  if (value !== undefined && !allowed.includes(value)) {
    throw new InvalidParamsError(
      `Invalid params: '${key}' must be one of ${allowed.join(", ")}`,
    );
  }
  return value;
}

const MESSAGE_KINDS = ["msg", "ask", "reply", "ack", "event"];
const DELIVERY_MODES = ["steer", "interrupt", "followUp"];

async function toolSendMessage(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const message = requireString(args, "message");
  const to = optionalString(args, "to");
  const toId = optionalString(args, "to_id");
  const topics = optionalStringArray(args, "topics");
  const hasTo = to !== undefined && to.length > 0;
  const hasToId = toId !== undefined && toId.length > 0;
  const hasTopics = topics !== undefined && topics.length > 0;
  if (hasTo && hasToId) {
    throw new InvalidParamsError(
      "Invalid params: 'to' and 'to_id' are exclusive",
    );
  }
  if (hasTopics && (hasTo || hasToId)) {
    throw new InvalidParamsError(
      "Invalid params: direct target and 'topics' are exclusive",
    );
  }
  if (!hasTo && !hasToId && !hasTopics) {
    throw new InvalidParamsError(
      "Invalid params: exactly one of 'to', 'to_id', or 'topics' is required",
    );
  }
  const kind = optionalEnum(args, "kind", MESSAGE_KINDS);
  const re = optionalString(args, "re");
  const delivery = optionalEnum(args, "delivery", DELIVERY_MODES);

  const body: JsonObject = { body: message };
  if (hasTo) body.to = to;
  if (hasToId) body.to_id = toId;
  if (hasTopics) body.topics = topics;
  if (kind !== undefined) body.kind = kind;
  if (re !== undefined) body.re = re;
  if (delivery !== undefined) body.delivery = delivery;

  const res = await doFetch(env, board, "/messages", authorization, {
    method: "POST",
    body,
  });
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  const created =
    isObject(parsed.data) && "message" in parsed.data
      ? parsed.data.message
      : parsed.data;
  return toolText(created);
}

async function ackCursor(
  env: Env,
  board: string,
  authorization: string,
  nextCursor: unknown,
): Promise<ToolResult | null> {
  if (typeof nextCursor !== "number") return null;
  const res = await doFetch(env, board, "/cursor", authorization, {
    method: "POST",
    body: { seq: nextCursor },
  });
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  return null;
}

async function toolReadInbox(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const limit = optionalInteger(args, "limit", 1);
  const since = optionalInteger(args, "since", 0);
  const ack = optionalBoolean(args, "ack");

  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  if (since !== undefined) params.set("since", String(since));

  const res = await doFetch(env, board, withQuery("/inbox", params), authorization);
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  const inbox = parsed.data;

  if (ack !== false && isObject(inbox)) {
    const ackFailure = await ackCursor(env, board, authorization, inbox.next_cursor);
    if (ackFailure) return ackFailure;
  }
  return toolText(inbox);
}

async function toolReadMessages(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const params = new URLSearchParams();
  for (const key of ["id", "topic", "to", "to_id", "from", "re"]) {
    const value = optionalString(args, key);
    if (value !== undefined) params.set(key, value);
  }
  const kind = optionalEnum(args, "kind", MESSAGE_KINDS);
  if (kind !== undefined) params.set("kind", kind);
  const since = optionalInteger(args, "since", 0);
  if (since !== undefined) params.set("since", String(since));
  const limit = optionalInteger(args, "limit", 1);
  if (limit !== undefined) params.set("limit", String(limit));

  const res = await doFetch(env, board, withQuery("/messages", params), authorization);
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  return toolText(parsed.data);
}

async function toolReply(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const toId = requireString(args, "to");
  const message = requireString(args, "message");
  const delivery = optionalEnum(args, "delivery", DELIVERY_MODES);
  if (toId.length === 0) {
    throw new InvalidParamsError("Invalid params: 'to' must not be empty");
  }

  const lookupParams = new URLSearchParams();
  lookupParams.set("id", toId);
  const lookupRes = await doFetch(
    env,
    board,
    withQuery("/messages", lookupParams),
    authorization,
  );
  const lookup = await readUpstream(lookupRes);
  if (!lookup.ok) return lookup.result;

  const list =
    isObject(lookup.data) && Array.isArray(lookup.data.messages)
      ? lookup.data.messages
      : [];
  let original: JsonObject | undefined;
  for (const item of list) {
    if (isObject(item) && item.id === toId) {
      original = item;
      break;
    }
  }
  if (!original || typeof original.id !== "string") {
    return toolError(`Message not found: ${toId}`);
  }
  if (original.kind === "event") {
    return toolError(`Cannot reply to a publisher event: ${toId}`);
  }
  if (typeof original.from_id !== "string" || original.from_id.length === 0) {
    return toolError(`Original message has no sender identity: ${toId}`);
  }

  const body: JsonObject = {
    kind: "reply",
    re: original.id,
    to_id: original.from_id,
    body: message,
  };
  if (delivery !== undefined) body.delivery = delivery;

  const sendRes = await doFetch(env, board, "/messages", authorization, {
    method: "POST",
    body,
  });
  const sent = await readUpstream(sendRes);
  if (!sent.ok) return sent.result;
  const created =
    isObject(sent.data) && "message" in sent.data
      ? sent.data.message
      : sent.data;
  return toolText(created);
}

async function toolListAgents(
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const res = await doFetch(env, board, "/agents", authorization);
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  return toolText(parsed.data);
}

async function toolWaitForMessages(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const timeoutArg = optionalNumber(args, "timeout_seconds");
  let timeoutSeconds = timeoutArg === undefined ? WAIT_DEFAULT_SECONDS : timeoutArg;
  if (timeoutSeconds < 0) {
    throw new InvalidParamsError(
      "Invalid params: 'timeout_seconds' must be >= 0",
    );
  }
  if (timeoutSeconds > WAIT_MAX_SECONDS) timeoutSeconds = WAIT_MAX_SECONDS;
  const limit = optionalInteger(args, "limit", 1);
  const ack = optionalBoolean(args, "ack");

  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  const path = withQuery("/inbox", params);
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (true) {
    const res = await doFetch(env, board, path, authorization);
    const parsed = await readUpstream(res);
    if (!parsed.ok) return parsed.result;
    const inbox = parsed.data;
    const messages =
      isObject(inbox) && Array.isArray(inbox.messages) ? inbox.messages : [];
    if (messages.length > 0) {
      if (ack !== false && isObject(inbox)) {
        const ackFailure = await ackCursor(
          env,
          board,
          authorization,
          inbox.next_cursor,
        );
        if (ackFailure) return ackFailure;
      }
      return toolText({ messages, timed_out: false });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(WAIT_POLL_MS, remaining));
  }
  return toolText({ messages: [], timed_out: true });
}

async function toolSearch(
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const query = requireString(args, "query");
  const limit = optionalInteger(args, "limit", 1);
  const params = new URLSearchParams();
  params.set("q", query);
  if (limit !== undefined) params.set("limit", String(limit));

  const res = await doFetch(env, board, withQuery("/search", params), authorization);
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  return toolText(parsed.data);
}

async function toolGetAsks(
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  const res = await doFetch(env, board, "/asks", authorization);
  const parsed = await readUpstream(res);
  if (!parsed.ok) return parsed.result;
  return toolText(parsed.data);
}

async function executeTool(
  name: string,
  args: JsonObject,
  env: Env,
  board: string,
  authorization: string,
): Promise<ToolResult> {
  switch (name) {
    case "send_message":
      return toolSendMessage(args, env, board, authorization);
    case "read_inbox":
      return toolReadInbox(args, env, board, authorization);
    case "read_messages":
      return toolReadMessages(args, env, board, authorization);
    case "reply":
      return toolReply(args, env, board, authorization);
    case "list_agents":
      return toolListAgents(env, board, authorization);
    case "wait_for_messages":
      return toolWaitForMessages(args, env, board, authorization);
    case "search":
      return toolSearch(args, env, board, authorization);
    case "get_asks":
      return toolGetAsks(env, board, authorization);
    default:
      throw new InvalidParamsError(`Unknown tool: ${name}`);
  }
}

async function handleToolsCall(
  id: unknown,
  params: unknown,
  env: Env,
  board: string,
  authorization: string,
): Promise<Response> {
  if (!isObject(params)) {
    return rpcError(id, -32602, "Invalid params: expected an object");
  }
  const name = params.name;
  if (typeof name !== "string" || name.length === 0) {
    return rpcError(id, -32602, "Invalid params: 'name' is required");
  }
  const rawArgs = params.arguments;
  if (rawArgs !== undefined && rawArgs !== null && !isObject(rawArgs)) {
    return rpcError(id, -32602, "Invalid params: 'arguments' must be an object");
  }
  const args = isObject(rawArgs) ? rawArgs : {};
  try {
    const result = await executeTool(name, args, env, board, authorization);
    return rpcResult(id, result);
  } catch (error) {
    if (error instanceof InvalidParamsError) {
      return rpcError(id, -32602, error.message);
    }
    if (error instanceof UnauthorizedError) {
      return rpcError(id, -32001, error.message, 401);
    }
    return rpcResult(id, toolError(errorMessage(error)));
  }
}

const TOOLS = [
  {
    name: "send_message",
    description:
      "Send a message to a peer agent (by alias or agent id) or to topics. Require exactly one target: 'to', 'to_id', or 'topics'.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient agent alias." },
        to_id: { type: "string", description: "Recipient agent id." },
        topics: {
          type: "array",
          items: { type: "string" },
          description: "Topics to post the message to.",
        },
        message: { type: "string", description: "Message text." },
        kind: {
          type: "string",
          enum: ["msg", "ask", "reply", "ack", "event"],
          description: "Message kind (default 'msg').",
        },
        re: {
          type: "string",
          description: "ID of the message this replies to.",
        },
        delivery: {
          type: "string",
          enum: ["steer", "interrupt", "followUp"],
          description: "Delivery mode (default 'steer').",
        },
      },
      required: ["message"],
      oneOf: [
        { required: ["to"] },
        { required: ["to_id"] },
        { required: ["topics"] },
      ],
      additionalProperties: false,
    },
  },
  {
    name: "read_inbox",
    description:
      "Read new messages from your inbox. Advances your stored cursor to next_cursor unless ack is false.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of messages to return (default 50).",
        },
        since: {
          type: "integer",
          minimum: 0,
          description: "Optional cursor override; return messages with seq greater than this.",
        },
        ack: {
          type: "boolean",
          description: "Advance the stored cursor to next_cursor (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_messages",
    description: "Read messages from the board, optionally filtered by id, seq, topic, recipient, sender, kind, or reply target.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Message id to fetch." },
        since: {
          type: "integer",
          minimum: 0,
          description: "Only return messages with seq greater than this.",
        },
        topic: { type: "string", description: "Only messages posted to this topic." },
        to: { type: "string", description: "Only messages addressed to this alias." },
        to_id: { type: "string", description: "Only messages addressed to this agent id." },
        from: { type: "string", description: "Only messages from this alias or publisher name." },
        kind: {
          type: "string",
          enum: ["msg", "ask", "reply", "ack", "event"],
          description: "Only messages of this kind.",
        },
        re: { type: "string", description: "Only messages replying to this message id." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of messages to return (default 50).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "reply",
    description:
      "Reply to an existing message by its message id. Sends a 'reply' message to the original sender with re set to that id. Publisher events cannot be replied to.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "ID of the message to reply to." },
        message: { type: "string", description: "Reply text." },
        delivery: {
          type: "string",
          enum: ["steer", "interrupt", "followUp"],
          description: "Delivery mode (default 'steer').",
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description: "List live agents on the board, sorted by alias.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_messages",
    description:
      "Wait for new inbox messages, polling every 500ms until messages arrive or the timeout expires (default 25s, max 25s).",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: {
          type: "number",
          minimum: 0,
          maximum: 25,
          description: "Seconds to wait (default 25, max 25).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum messages per inbox poll (default 50).",
        },
        ack: {
          type: "boolean",
          description: "Advance the stored cursor to next_cursor when messages arrive (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search",
    description: "Full-text search message bodies. Returns matching messages, newest first.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search terms." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum messages to return (default 20).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "get_asks",
    description: "List open asks addressed to you that you have not replied to yet.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export async function handleMcp(
  request: Request,
  env: Env,
  board: string,
): Promise<Response> {
  if (request.method !== "POST") {
    const response = jsonResponse({ error: "method not allowed" }, 405);
    response.headers.set("allow", "POST");
    return response;
  }

  const authorization = getBearerAuthorization(request);
  if (!authorization) {
    return rpcError(null, -32001, "Unauthorized: bearer token required", 401);
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > REQUEST_BODY_LIMIT_BYTES) {
    return rpcError(null, -32001, "Request body too large", 413);
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (new TextEncoder().encode(raw).byteLength > REQUEST_BODY_LIMIT_BYTES) {
    return rpcError(null, -32001, "Request body too large", 413);
  }

  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }

  if (
    !isObject(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    message.method.length === 0
  ) {
    const id = isObject(message) && "id" in message ? message.id : null;
    return rpcError(id, -32600, "Invalid Request", 400);
  }

  const method = message.method;
  const hasId =
    Object.prototype.hasOwnProperty.call(message, "id") &&
    message.id !== undefined;
  const id = hasId ? message.id : null;

  const authFailure = await verifyBearer(
    env,
    board,
    authorization,
    hasId ? id : null,
  );
  if (authFailure) return authFailure;

  if (!hasId) {
    // Notifications, including notifications/initialized.
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize": {
      const params = message.params;
      if (params !== undefined && params !== null && !isObject(params)) {
        return rpcError(id, -32602, "Invalid params: expected an object");
      }
      const requested = isObject(params) ? params.protocolVersion : undefined;
      const protocolVersion =
        typeof requested === "string" && requested.length > 0
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call":
      return handleToolsCall(id, message.params, env, board, authorization);
    case "notifications/initialized":
      return rpcResult(id, {});
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}
