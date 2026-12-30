import { BoardDO } from "./board_do.ts";
import { handleMcp } from "./mcp.ts";
import { uiResponse } from "./ui.ts";
import type { Env } from "./types.ts";
import { errorResponse, json } from "./types.ts";

export { BoardDO };

function boardAllowed(name: string, value: string | undefined): boolean {
  if (!value) return false;
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.includes("*") || entries.includes(name);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health") {
      if (request.method !== "GET") return errorResponse("not found", 404);
      return json({ ok: true, name: "pi-board", version: "0.1.0" });
    }

    const match = /^\/b\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (!match) return errorResponse("not found", 404);
    const board = match[1];
    const rest = "/" + (match[2] ?? "");

    if (!boardAllowed(board, env.BOARDS)) return errorResponse("not found", 404);

    if (rest === "/ui") {
      if (request.method !== "GET") return errorResponse("method not allowed", 405);
      return uiResponse();
    }

    if (rest === "/" && request.method === "GET") {
      return new Response(null, {
        status: 302,
        headers: { location: `/b/${board}/ui` },
      });
    }

    if (rest === "/mcp") {
      if (request.method !== "POST") return errorResponse("method not allowed", 405);
      return handleMcp(request, env, board);
    }

    const headers = new Headers(request.headers);
    headers.delete("x-pi-board-admin");
    const stub = env.BOARD.get(env.BOARD.idFromName(board));
    return stub.fetch(new Request(request, { headers }));
  },
};
