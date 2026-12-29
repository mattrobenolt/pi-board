import { BoardDO } from "./board_do.ts";
import { handleMcp } from "./mcp.ts";
import type { Env } from "./types.ts";
import { errorResponse, json } from "./types.ts";

export { BoardDO };

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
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

    if (rest === "/admin/tokens" && request.method === "POST") {
      const expected = env.ADMIN_TOKEN;
      if (!expected) return errorResponse("admin token not configured", 503);
      if (bearerToken(request) !== expected) return errorResponse("unauthorized", 401);

      const headers = new Headers(request.headers);
      headers.set("x-pi-board-admin", "1");
      headers.delete("content-length");
      const forwarded = new Request(request.url, {
        method: "POST",
        headers,
        body: await request.text(),
      });
      const stub = env.BOARD.get(env.BOARD.idFromName(board));
      return stub.fetch(forwarded);
    }

    if (rest === "/mcp") {
      if (request.method !== "POST") return errorResponse("method not allowed", 405);
      return handleMcp(request, env, board);
    }

    const stub = env.BOARD.get(env.BOARD.idFromName(board));
    return stub.fetch(request);
  },
};
