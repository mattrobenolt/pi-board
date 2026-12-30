// Test harness for pi-board integration tests (SPEC v2).
//
// Spawns one local `wrangler dev` worker per test process, backed by a throwaway
// persist directory, and provides small HTTP / WebSocket / admin / minting
// helpers. Board API requests use `Authorization: Bearer <token>`; the
// WebSocket stream uses the same Authorization header (never a query token).

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const ADMIN_TOKEN = "test-admin";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function findFreePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate a free port"));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

// ---------------------------------------------------------------------------
// Process-tree management
// ---------------------------------------------------------------------------

function signalTree(child, signal) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
    return;
  }
  // The child is spawned detached, so it leads its own process group. Signal
  // the whole group so workerd/esbuild children die with wrangler.
  try {
    process.kill(-child.pid, signal);
  } catch {
    // group already gone
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

const activeWorkers = new Set();
let cleanupRegistered = false;

function registerProcessCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on("exit", () => {
    for (const worker of activeWorkers) signalTree(worker.child, "SIGKILL");
  });
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ]) {
    process.once(signal, () => {
      for (const worker of activeWorkers) signalTree(worker.child, "SIGKILL");
      process.exit(code);
    });
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      cleanup();
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      cleanup();
      resolveExit(true);
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
    };
    child.once("exit", onExit);
  });
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

export async function startWorker(options = {}) {
  const startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
  const port = await findFreePort();
  const persistDir = await mkdtemp(join(tmpdir(), "pi-board-test-"));
  const boards = options.boards ?? "*";
  const origin = `http://127.0.0.1:${port}`;

  const args = [
    "dev",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--var",
    `ADMIN_TOKEN:${ADMIN_TOKEN}`,
    "--var",
    `BOARDS:${boards}`,
    "--log-level",
    "error",
  ];

  const child = spawn("wrangler", args, {
    cwd: PROJECT_DIR,
    env: {
      ...process.env,
      NO_COLOR: "1",
      WRANGLER_HIDE_BANNER: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  let logText = "";
  const MAX_LOG = 20_000;
  const appendLog = (chunk) => {
    logText += chunk;
    if (logText.length > MAX_LOG) logText = logText.slice(-MAX_LOG);
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", appendLog);
  child.stderr?.on("data", appendLog);

  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;
  child.on("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });
  child.on("error", (err) => {
    spawnError = err;
    exited = true;
  });

  let stopPromise = null;

  const worker = {
    origin,
    port,
    persistDir,
    adminToken: ADMIN_TOKEN,
    boardUrl: (board) => `${origin}/b/${board}`,
    child,
    get exited() {
      return exited;
    },
    get exitCode() {
      return exitCode;
    },
    get exitSignal() {
      return exitSignal;
    },
    get spawnError() {
      return spawnError;
    },
    logs: () => logText,
    stop,
  };

  async function stop() {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      activeWorkers.delete(worker);
      if (child.pid && !exited) {
        signalTree(child, "SIGTERM");
        const cleanExit = await waitForExit(child, 3_000);
        if (!cleanExit) {
          signalTree(child, "SIGKILL");
          await waitForExit(child, 2_000);
        }
      }
      // Even if the top-level wrangler process exited on its own, make sure no
      // workerd/esbuild stragglers remain in its detached process group.
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // group already gone
        }
      }
      await rm(persistDir, { recursive: true, force: true }).catch(() => {});
    })();
    return stopPromise;
  }

  const logSuffix = () => {
    const output = logText.trim();
    return output ? `\n--- wrangler output ---\n${output}` : "\n(no wrangler output captured)";
  };

  async function waitForHealth(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`failed to spawn wrangler dev: ${spawnError.message}${logSuffix()}`);
      }
      if (exited) {
        throw new Error(
          `wrangler dev exited before becoming ready (code=${exitCode}, signal=${exitSignal})${logSuffix()}`,
        );
      }
      try {
        const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1_500) });
        if (res.ok) return;
        lastError = new Error(`GET /health returned HTTP ${res.status}`);
      } catch (err) {
        lastError = err;
      }
      await sleep(250);
    }
    throw new Error(
      `wrangler dev did not become ready within ${timeoutMs}ms at ${origin}: ${lastError?.message ?? "unknown error"}${logSuffix()}`,
    );
  }

  registerProcessCleanup();
  activeWorkers.add(worker);

  try {
    await waitForHealth(startupTimeoutMs);
  } catch (err) {
    await stop();
    throw err;
  }

  return worker;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export function withQuery(path, params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

export async function http(url, options = {}) {
  const { method = "GET", token, body, headers = {}, timeoutMs = 15_000, redirect } = options;
  const init = {
    method,
    headers: { ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (redirect !== undefined) init.redirect = redirect;
  if (token !== undefined && token !== null) {
    init.headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    if (typeof body === "string" || body instanceof Uint8Array) {
      init.body = body;
    } else {
      init.body = JSON.stringify(body);
      if (!Object.keys(init.headers).some((name) => name.toLowerCase() === "content-type")) {
        init.headers["content-type"] = "application/json";
      }
    }
  }

  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, ok: res.ok, headers: res.headers, text, json };
}

export function boardClient(worker, board, token) {
  const base = `${worker.origin}/b/${board}`;
  const url = (path = "", query) => `${base}${withQuery(path, query ?? {})}`;
  return {
    board,
    base,
    url,
    get: (path, query) => http(url(path, query), { token }),
    post: (path, body, extra = {}) => http(`${base}${path}`, { method: "POST", token, body, ...extra }),
    request: (path, options = {}) => http(`${base}${path}`, { ...options, token: options.token ?? token }),
  };
}

// ---------------------------------------------------------------------------
// Admin token helpers (admin is a bearer token, verified inside the DO)
// ---------------------------------------------------------------------------

export function adminRequest(worker, board, path, options = {}) {
  const { method = "GET", body, headers = {}, query, redirect } = options;
  return http(`${worker.origin}/b/${board}${withQuery(path, query ?? {})}`, {
    method,
    token: worker.adminToken,
    body,
    headers,
    redirect,
  });
}

export async function mint(worker, board, spec) {
  const res = await adminRequest(worker, board, "/admin/tokens", {
    method: "POST",
    body: spec,
  });
  if (res.status !== 201) {
    throw new Error(`mint ${JSON.stringify(spec)} failed (${res.status}): ${res.text}`);
  }
  return res.json;
}

export function listTokens(worker, board) {
  return adminRequest(worker, board, "/admin/tokens");
}

export function revokeToken(worker, board, id) {
  return adminRequest(worker, board, `/admin/tokens/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// ---------------------------------------------------------------------------
// WebSocket helper (Node's global WebSocket; Authorization header only)
// ---------------------------------------------------------------------------

export async function openStream(worker, board, token, options = {}) {
  const { openTimeoutMs = 5_000 } = options;
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("global WebSocket is not available in this Node.js runtime");
  }

  const wsUrl = new URL(`/b/${board}/stream`, worker.origin);
  if (options.query && typeof options.query === "object") {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined && value !== null) wsUrl.searchParams.set(key, String(value));
    }
  }
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

  const hasToken = typeof token === "string" && token.length > 0;
  const socket = hasToken
    ? new WebSocket(wsUrl.toString(), { headers: { Authorization: `Bearer ${token}` } })
    : new WebSocket(wsUrl.toString());
  const frames = [];
  const waiters = new Set();
  let closed = false;
  let closeInfo = null;

  let openResolve;
  let openReject;
  const opened = new Promise((resolve, reject) => {
    openResolve = resolve;
    openReject = reject;
  });

  const failWaiters = (err) => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    waiters.clear();
  };

  socket.addEventListener("open", () => openResolve());
  socket.addEventListener("message", (event) => {
    const data = typeof event.data === "string" ? event.data : String(event.data);
    frames.push(data);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(data)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(data);
      }
    }
  });
  socket.addEventListener("error", () => {
    const err = new Error(`WebSocket error for ${wsUrl.origin}${wsUrl.pathname}`);
    openReject(err);
    failWaiters(err);
  });
  socket.addEventListener("close", (event) => {
    closed = true;
    closeInfo = { code: event.code, reason: event.reason };
    const err = new Error(`WebSocket closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`);
    openReject(err);
    failWaiters(err);
  });

  const openTimer = setTimeout(
    () =>
      openReject(
        new Error(
          `timed out after ${openTimeoutMs}ms opening WebSocket ${wsUrl.origin}${wsUrl.pathname}${wsUrl.search}`,
        ),
      ),
    openTimeoutMs,
  );
  try {
    await opened;
  } catch (err) {
    clearTimeout(openTimer);
    try {
      socket.close();
    } catch {
      // ignore
    }
    throw err;
  }
  clearTimeout(openTimer);

  const waitFor = (predicate, { timeoutMs = 5_000, label = "WebSocket frame" } = {}) => {
    const existing = frames.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    if (closed) return Promise.reject(new Error(`WebSocket already closed while waiting for ${label}`));
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}; frames=${JSON.stringify(frames)}`));
      }, timeoutMs);
      waiters.add(waiter);
    });
  };

  const waitForJson = async (predicate = () => true, opts = {}) => {
    const raw = await waitFor(
      (data) => {
        try {
          return predicate(JSON.parse(data));
        } catch {
          return false;
        }
      },
      opts,
    );
    return JSON.parse(raw);
  };

  const close = () =>
    new Promise((resolveClose) => {
      if (closed) {
        resolveClose(closeInfo);
        return;
      }
      const timer = setTimeout(() => resolveClose(closeInfo), 2_000);
      socket.addEventListener(
        "close",
        () => {
          clearTimeout(timer);
          resolveClose(closeInfo);
        },
        { once: true },
      );
      try {
        socket.close();
      } catch {
        clearTimeout(timer);
        resolveClose(closeInfo);
      }
    });

  return {
    socket,
    frames,
    send: (data) => socket.send(data),
    waitFor,
    waitForJson,
    close,
    get closed() {
      return closed;
    },
    get closeInfo() {
      return closeInfo;
    },
  };
}
