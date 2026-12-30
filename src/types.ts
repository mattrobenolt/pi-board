export interface Env {
  BOARD: DurableObjectNamespace;
  ADMIN_TOKEN?: string;
  BOARDS?: string;
}

export type AgentStatus = "idle" | "working" | "blocked";

export type DeliveryMode = "steer" | "interrupt" | "followUp";

export type MessageKind = "msg" | "ask" | "reply" | "ack" | "event";

export type TokenKind = "agent" | "owner" | "publisher";

export type TopicVisibility = "open" | "private";

export interface Agent {
  id: string;
  alias: string;
  host?: string;
  cwd?: string;
  model?: string;
  status: AgentStatus;
  activity?: string;
  activity_at?: number;
  topics: string[];
  last_seen: number;
}

export interface Message {
  seq: number;
  id: string;
  ts: number;
  from: string;
  from_id: string;
  from_owner: boolean;
  to: string | null;
  to_id: string | null;
  topics: string[];
  kind: MessageKind;
  re: string | null;
  body: string | null;
  data: unknown;
  delivery: DeliveryMode;
}

export interface TopicMember {
  agent_id: string;
  alias?: string;
  role: "owner" | "member";
  since_seq: number;
}

export interface Topic {
  name: string;
  visibility: TopicVisibility;
  created_by: string | null;
  created_at: number;
  role?: "owner" | "member" | "board-owner" | null;
  since_seq?: number | null;
  members?: TopicMember[];
}

export const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const TOPIC_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
export const PRESENCE_TTL_MS = 180_000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_REQUEST_BYTES = 256 * 1024;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX_MESSAGES = 120;

export const normalizeAlias = (value: string): string | undefined => {
  const alias = value.trim().toLowerCase();
  return ALIAS_PATTERN.test(alias) ? alias : undefined;
};

export const normalizeTopic = (value: string): string | undefined => {
  const topic = value.trim().replace(/^#/, "").toLowerCase();
  return TOPIC_PATTERN.test(topic) ? topic : undefined;
};

export const normalizeAgentId = (value: string): string | undefined => {
  const id = value.trim();
  return AGENT_ID_PATTERN.test(id) ? id : undefined;
};

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export const errorResponse = (message: string, status: number): Response =>
  json({ error: message }, status);
