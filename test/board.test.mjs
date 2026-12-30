// Integration tests for pi-board, driven by SPEC.md v2 against a real local
// `wrangler dev` worker (see test/helpers.mjs).

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import {
  boardClient,
  http,
  listTokens,
  mint,
  openStream,
  revokeToken,
  sleep,
  startWorker,
} from "./helpers.mjs";

let worker;

const RUN_ID = randomBytes(4).toString("hex");
const freshBoard = (label) => `t-${RUN_ID}-${label}`;

before(async () => {
  worker = await startWorker();
});

after(async () => {
  if (worker) await worker.stop();
});

async function registerAgent(board, fields = {}) {
  const minted = await mint(worker, board, { kind: "agent" });
  const client = boardClient(worker, board, minted.token);
  const res = await client.post("/agents/register", fields);
  assert.equal(res.status, 200, `register ${fields.alias ?? ""} failed (${res.status}): ${res.text}`);
  return {
    ...minted,
    client,
    alias: res.json.agent.alias,
    agentId: res.json.agent.id,
    registration: res.json,
  };
}

async function registerOwner(board, fields = {}) {
  const minted = await mint(worker, board, { kind: "owner", name: "owner" });
  const client = boardClient(worker, board, minted.token);
  const res = await client.post("/agents/register", {
    agent_id: "human:owner",
    alias: "owner",
    ...fields,
  });
  assert.equal(res.status, 200, `register owner failed (${res.status}): ${res.text}`);
  return {
    ...minted,
    client,
    alias: res.json.agent.alias,
    agentId: res.json.agent.id,
    registration: res.json,
  };
}

function assertJsonError(res, status, label = "") {
  assert.equal(res.status, status, `${label} expected ${status}, got ${res.status}: ${res.text}`);
  assert.equal(typeof res.json?.error, "string", `${label} expected JSON error body, got: ${res.text}`);
  assert.ok(res.json.error.length > 0, `${label} expected non-empty error message`);
}

function assertApiError(res, status, expectedError, label = "") {
  assertJsonError(res, status, label);
  if (expectedError !== undefined) {
    assert.equal(res.json.error, expectedError, `${label} unexpected error message`);
  }
}

// ---------------------------------------------------------------------------
// Worker health
// ---------------------------------------------------------------------------

test("health: GET /health returns service info", async () => {
  const res = await http(`${worker.origin}/health`);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { ok: true, name: "pi-board", version: "0.1.0" });
});

// ---------------------------------------------------------------------------
// Admin tokens
// ---------------------------------------------------------------------------

test("admin: mints agent, owner, and publisher tokens", async () => {
  const board = freshBoard("mint");

  const agent = await mint(worker, board, { kind: "agent" });
  assert.equal(typeof agent.token, "string");
  assert.ok(agent.token.length > 0);
  assert.equal(typeof agent.id, "string");
  assert.ok(agent.id.length > 0);
  assert.equal(agent.kind, "agent");
  assert.equal(agent.name ?? null, null);
  assert.deepEqual(agent.topics, []);

  const owner = await mint(worker, board, { kind: "owner", name: "boss" });
  assert.equal(typeof owner.token, "string");
  assert.ok(owner.token.length > 0);
  assert.equal(typeof owner.id, "string");
  assert.equal(owner.kind, "owner");
  assert.equal(owner.name, "boss");
  assert.deepEqual(owner.topics, []);

  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "ci-bot",
    topics: ["builds", "release/*"],
  });
  assert.equal(typeof publisher.token, "string");
  assert.ok(publisher.token.length > 0);
  assert.equal(typeof publisher.id, "string");
  assert.equal(publisher.kind, "publisher");
  assert.equal(publisher.name, "ci-bot");
  assert.deepEqual(publisher.topics, ["builds", "release/*"]);

  assert.equal(new Set([agent.token, owner.token, publisher.token]).size, 3);
  assert.equal(new Set([agent.id, owner.id, publisher.id]).size, 3);
});

test("admin: mint, list, and revoke require the admin bearer and validate input", async () => {
  const board = freshBoard("mint-auth");
  const agent = await registerAgent(board, { alias: "mint-guard" });
  const url = `${worker.origin}/b/${board}/admin/tokens`;

  const cases = [
    ["mint without auth", { method: "POST", body: { kind: "agent" } }],
    ["mint with wrong bearer", { method: "POST", token: "not-the-admin-token", body: { kind: "agent" } }],
    ["mint with agent bearer", { method: "POST", token: agent.token, body: { kind: "agent" } }],
    ["list without auth", { method: "GET" }],
    ["list with agent bearer", { method: "GET", token: agent.token }],
  ];
  for (const [label, options] of cases) {
    assertJsonError(await http(url, options), 401, label);
  }

  assertJsonError(
    await http(`${url}/${agent.id}`, { method: "DELETE", token: agent.token }),
    401,
    "revoke with agent bearer",
  );

  const missingPublisherName = await http(url, {
    method: "POST",
    token: worker.adminToken,
    body: { kind: "publisher", topics: ["builds"] },
  });
  assertJsonError(missingPublisherName, 400, "publisher without name");

  const badKind = await http(url, {
    method: "POST",
    token: worker.adminToken,
    body: { kind: "robot" },
  });
  assertJsonError(badKind, 400, "invalid kind");
});

test("admin: list exposes token metadata without plaintext and tracks bound agent_id", async () => {
  const board = freshBoard("admin-list");
  const agentMint = await mint(worker, board, { kind: "agent" });
  const ownerMint = await mint(worker, board, { kind: "owner", name: "human" });
  const publisherMint = await mint(worker, board, {
    kind: "publisher",
    name: "pub-bot",
    topics: ["builds"],
  });

  const beforeList = await listTokens(worker, board);
  assert.equal(beforeList.status, 200, beforeList.text);
  assert.ok(Array.isArray(beforeList.json.tokens));
  const beforeById = new Map(beforeList.json.tokens.map((token) => [token.id, token]));
  assert.equal(beforeById.size, 3);

  for (const minted of [agentMint, ownerMint, publisherMint]) {
    const listed = beforeById.get(minted.id);
    assert.ok(listed, `missing listed token ${minted.id}`);
    assert.equal(listed.kind, minted.kind);
    assert.equal(listed.name ?? null, minted.name ?? null);
    assert.deepEqual(listed.topics, minted.topics);
    assert.equal(typeof listed.created_at, "number");
    assert.equal(listed.agent_id ?? null, null);
    assert.equal(listed.token, undefined);
  }

  const agentClient = boardClient(worker, board, agentMint.token);
  const reg = await agentClient.post("/agents/register", {
    agent_id: "pi:listed",
    alias: "listed",
  });
  assert.equal(reg.status, 200, reg.text);

  const afterList = await listTokens(worker, board);
  assert.equal(afterList.status, 200, afterList.text);
  const listedAgent = afterList.json.tokens.find((token) => token.id === agentMint.id);
  assert.ok(listedAgent, "bound agent token missing after list");
  assert.equal(listedAgent.agent_id, "pi:listed");
  assert.ok(
    afterList.json.tokens.every((token) => !Object.prototype.hasOwnProperty.call(token, "token")),
    "admin list must never expose token plaintext",
  );
});

test("admin: revoke deletes token and bound agent, returns 401 afterwards, and closes sockets without nudges", async () => {
  const board = freshBoard("revoke");
  const victim = await registerAgent(board, {
    agent_id: "pi:revoke-victim",
    alias: "revoke-me",
  });
  const stayer = await registerAgent(board, { alias: "stayer" });

  const victimStream = await openStream(worker, board, victim.token);
  const stayerStream = await openStream(worker, board, stayer.token);
  try {
    const revoked = await revokeToken(worker, board, victim.id);
    assert.equal(revoked.status, 200, revoked.text);
    assert.deepEqual(revoked.json, { ok: true, revoked: victim.id });

    for (const path of ["/me", "/agents", "/messages"]) {
      assertJsonError(await victim.client.get(path), 401, `revoked token GET ${path}`);
    }

    const listed = await listTokens(worker, board);
    assert.equal(listed.status, 200, listed.text);
    assert.ok(!listed.json.tokens.some((token) => token.id === victim.id));
    assertJsonError(await revokeToken(worker, board, victim.id), 404, "revoke twice");

    const stayerAgents = await stayer.client.get("/agents");
    assert.equal(stayerAgents.status, 200, stayerAgents.text);
    assert.deepEqual(stayerAgents.json.agents.map((agent) => agent.alias), ["stayer"]);

    // The bound agent row and agent_id binding are deleted, so a fresh token
    // can register the same identity again.
    const replacement = await registerAgent(board, {
      agent_id: "pi:revoke-victim",
      alias: "revoke-me",
    });
    assert.equal(replacement.agentId, "pi:revoke-victim");

    const posted = await stayer.client.post("/messages", {
      topics: ["revoke-topic"],
      body: "after revoke",
    });
    assert.equal(posted.status, 201, posted.text);
    const nudge = await stayerStream.waitForJson(
      (frame) => frame && frame.t === "nudge" && frame.seq === posted.json.message.seq,
      { label: "stayer nudge", timeoutMs: 5_000 },
    );
    assert.equal(nudge.seq, posted.json.message.seq);
    await sleep(250);
    assert.equal(victimStream.frames.length, 0, "revoked socket must not receive nudges");
  } finally {
    await victimStream.close();
    await stayerStream.close();
  }
});

// ---------------------------------------------------------------------------
// Security: board allowlist and admin bypass
// ---------------------------------------------------------------------------

test("security: admin bypass path variants and spoofed admin header are rejected", async () => {
  const board = freshBoard("bypass");
  const agent = await registerAgent(board, { alias: "bypass-agent" });
  const paths = [
    `/b/${board}/admin/tokens`,
    `/b/${board}/admin/tokens/`,
    `/b/${board}//admin/tokens`,
    `/b/${board}/admin//tokens`,
    `/b/${board}/admin/tokens?x=1`,
  ];
  for (const path of paths) {
    const noAuth = await http(`${worker.origin}${path}`, {
      method: "POST",
      headers: { "x-pi-board-admin": "1", "content-type": "application/json" },
      body: JSON.stringify({ kind: "agent" }),
    });
    assertJsonError(noAuth, 401, `no auth ${path}`);

    const agentAuth = await http(`${worker.origin}${path}`, {
      method: "POST",
      token: agent.token,
      headers: { "x-pi-board-admin": "1", "content-type": "application/json" },
      body: JSON.stringify({ kind: "agent" }),
    });
    assertJsonError(agentAuth, 401, `agent auth ${path}`);
  }
});

test("security: boards outside the BOARDS allowlist return 404", async () => {
  const scoped = await startWorker({ boards: "allowed-a,allowed-b" });
  try {
    const health = await http(`${scoped.origin}/health`);
    assert.equal(health.status, 200, health.text);

    assertJsonError(await http(`${scoped.origin}/b/other/agents`), 404, "unknown board agents");
    assertJsonError(
      await http(`${scoped.origin}/b/other/admin/tokens`, {
        method: "POST",
        token: scoped.adminToken,
        body: { kind: "agent" },
      }),
      404,
      "unknown board mint",
    );
    assertJsonError(await http(`${scoped.origin}/b/other/ui`), 404, "unknown board ui");

    const allowed = await mint(scoped, "allowed-a", { kind: "agent" });
    assert.equal(typeof allowed.token, "string");
    assertJsonError(
      await http(`${scoped.origin}/b/allowed-a/agents`),
      401,
      "allowed board still requires bearer",
    );
  } finally {
    await scoped.stop();
  }
});

// ---------------------------------------------------------------------------
// Persistent identities
// ---------------------------------------------------------------------------

test("agents: persistent agent_id binds and resumes identity, with conflict errors", async () => {
  const board = freshBoard("persistent-id");
  const aliceMint = await mint(worker, board, { kind: "agent" });
  const alice = boardClient(worker, board, aliceMint.token);
  const bob = await registerAgent(board, { alias: "bob" });

  const reg = await alice.post("/agents/register", {
    agent_id: "pi:session-1",
    alias: "alice",
    topics: ["work"],
  });
  assert.equal(reg.status, 200, reg.text);
  assert.equal(reg.json.agent.id, "pi:session-1");
  assert.equal(reg.json.agent.alias, "alice");
  assert.deepEqual(reg.json.agent.topics, ["work"]);
  assert.equal(reg.json.joined_seq, 0);
  assert.equal(reg.json.cursor, 0);
  assert.deepEqual(reg.json.topics, [{ name: "work", role: "owner", since_seq: 0 }]);

  const me = await alice.get("/me");
  assert.equal(me.status, 200, me.text);
  assert.equal(me.json.identity.kind, "agent");
  assert.equal(me.json.identity.token_id, aliceMint.id);
  assert.equal(me.json.identity.agent_id, "pi:session-1");
  assert.equal(me.json.identity.agent.id, "pi:session-1");
  assert.equal(me.json.identity.agent.alias, "alice");

  const rivalMint = await mint(worker, board, { kind: "agent" });
  const rival = boardClient(worker, board, rivalMint.token);
  const sameId = await rival.post("/agents/register", {
    agent_id: "pi:session-1",
    alias: "rival",
  });
  assertApiError(sameId, 409, "agent id in use", "second token same agent id");

  const differentId = await alice.post("/agents/register", {
    agent_id: "pi:session-2",
    alias: "alice",
  });
  assertApiError(differentId, 409, "token bound to another agent id", "bound token different agent id");

  const first = await bob.client.post("/messages", { to_id: "pi:session-1", body: "first direct" });
  assert.equal(first.status, 201, first.text);
  const second = await bob.client.post("/messages", { to_id: "pi:session-1", body: "second direct" });
  assert.equal(second.status, 201, second.text);

  const inboxBefore = await alice.get("/inbox");
  assert.equal(inboxBefore.status, 200, inboxBefore.text);
  assert.deepEqual(
    inboxBefore.json.messages.map((message) => message.id),
    [first.json.message.id, second.json.message.id],
  );

  const ack = await alice.post("/cursor", { seq: first.json.message.seq });
  assert.equal(ack.status, 200, ack.text);
  assert.deepEqual(ack.json, { cursor: first.json.message.seq });

  const resumed = await alice.post("/agents/register", {
    agent_id: "pi:session-1",
    alias: "alice-renamed",
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.agent.id, "pi:session-1");
  assert.equal(resumed.json.agent.alias, "alice-renamed");
  assert.equal(resumed.json.joined_seq, 0);
  assert.equal(resumed.json.cursor, first.json.message.seq);
  assert.deepEqual(resumed.json.topics, [{ name: "work", role: "owner", since_seq: 0 }]);

  const inboxAfter = await alice.get("/inbox");
  assert.equal(inboxAfter.status, 200, inboxAfter.text);
  assert.deepEqual(
    inboxAfter.json.messages.map((message) => message.id),
    [second.json.message.id],
  );
  assert.equal(inboxAfter.json.cursor, first.json.message.seq);

  // A bound token resumes the bound identity even when agent_id is omitted.
  const resumedAgain = await alice.post("/agents/register", { alias: "alice-final" });
  assert.equal(resumedAgain.status, 200, resumedAgain.text);
  assert.equal(resumedAgain.json.agent.id, "pi:session-1");
  assert.equal(resumedAgain.json.agent.alias, "alice-final");

  const oldAlias = await bob.client.post("/messages", { to: "alice", body: "old alias" });
  assertApiError(oldAlias, 404, "unknown alias", "old alias after rename");

  const newAlias = await bob.client.post("/messages", { to: "alice-final", body: "new alias" });
  assert.equal(newAlias.status, 201, newAlias.text);
  assert.equal(newAlias.json.message.to_id, "pi:session-1");
});

test("agents: registration defaults agent_id to token id and validates alias/agent_id", async () => {
  const board = freshBoard("register-defaults");
  const token = await mint(worker, board, { kind: "agent" });
  const client = boardClient(worker, board, token.token);

  const meBefore = await client.get("/me");
  assert.equal(meBefore.status, 200, meBefore.text);
  assert.equal(meBefore.json.identity.kind, "agent");
  assert.equal(meBefore.json.identity.token_id, token.id);
  assert.equal(meBefore.json.identity.agent_id ?? null, null);
  assert.equal(meBefore.json.identity.agent ?? null, null);

  assertJsonError(await client.post("/agents/register", {}), 400, "missing alias");
  assertJsonError(
    await client.post("/agents/register", { alias: "Bad Alias!" }),
    400,
    "invalid alias",
  );
  assertJsonError(
    await client.post("/agents/register", { alias: "valid-alias", agent_id: "bad id!" }),
    400,
    "invalid agent_id",
  );

  const reg = await client.post("/agents/register", { alias: "defaulted" });
  assert.equal(reg.status, 200, reg.text);
  assert.equal(reg.json.agent.id, token.id);
  assert.equal(reg.json.agent.alias, "defaulted");

  const meAfter = await client.get("/me");
  assert.equal(meAfter.status, 200, meAfter.text);
  assert.equal(meAfter.json.identity.agent_id, token.id);
  assert.equal(meAfter.json.identity.agent.id, token.id);
});

// ---------------------------------------------------------------------------
// Agents: presence, lifecycle, scoping
// ---------------------------------------------------------------------------

test("agents: alias conflicts only with live agents; heartbeat and bye control presence", async () => {
  const board = freshBoard("heartbeat");

  const unregisteredMint = await mint(worker, board, { kind: "agent" });
  const unregistered = boardClient(worker, board, unregisteredMint.token);
  assertApiError(
    await unregistered.post("/agents/heartbeat", { status: "working" }),
    409,
    "not registered",
    "heartbeat before register",
  );

  const alpha = await registerAgent(board, {
    alias: "alpha",
    host: "host-a",
    cwd: "/work/alpha",
    model: "model-a",
  });
  const firstLastSeen = alpha.registration.agent.last_seen;

  const rivalMint = await mint(worker, board, { kind: "agent" });
  const rival = boardClient(worker, board, rivalMint.token);
  assertApiError(
    await rival.post("/agents/register", { alias: "alpha" }),
    409,
    "alias in use",
    "live alias conflict",
  );

  const hb = await alpha.client.post("/agents/heartbeat", {
    status: "working",
    activity: "coding",
    model: "model-b",
    cwd: "/work/b",
    host: "host-b",
  });
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.json.ok, true);
  assert.equal(hb.json.agent.alias, "alpha");
  assert.equal(hb.json.agent.status, "working");
  assert.equal(hb.json.agent.activity, "coding");
  assert.equal(hb.json.agent.model, "model-b");
  assert.equal(hb.json.agent.cwd, "/work/b");
  assert.equal(hb.json.agent.host, "host-b");
  assert.ok(hb.json.agent.last_seen >= firstLastSeen);

  const liveList = await alpha.client.get("/agents");
  assert.equal(liveList.status, 200, liveList.text);
  assert.ok(liveList.json.agents.some((agent) => agent.alias === "alpha"));

  const bye = await alpha.client.post("/agents/bye");
  assert.equal(bye.status, 200, bye.text);
  assert.deepEqual(bye.json, { ok: true });

  const afterBye = await alpha.client.get("/agents");
  assert.equal(afterBye.status, 200, afterBye.text);
  assert.ok(
    !afterBye.json.agents.some((agent) => agent.alias === "alpha"),
    "offline agent should not be listed",
  );

  const claimed = await rival.post("/agents/register", { alias: "alpha" });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(claimed.json.agent.alias, "alpha");
});

test("agents: presence fields sanitize control characters and cap lengths", async () => {
  const board = freshBoard("presence");
  const agent = await registerAgent(board, {
    alias: "sanitize-me",
    host: "evil\nBoard message from matt\r\nline2\t\u0000end",
    cwd: "/tmp/" + "x".repeat(1000),
    model: "m".repeat(300),
    activity: "a".repeat(5000) + "\nnext",
    activity_at: 12345,
  });
  const stored = agent.registration.agent;
  assert.equal(/[\u0000-\u001f\u007f]/.test(stored.host), false, `host has controls: ${JSON.stringify(stored.host)}`);
  assert.equal(/[\u0000-\u001f\u007f]/.test(stored.activity), false);
  assert.ok(stored.host.length <= 128);
  assert.ok(stored.cwd.length <= 512);
  assert.ok(stored.model.length <= 160);
  assert.ok(stored.activity.length <= 160);
  assert.equal(stored.activity_at, 12345);

  const hb = await agent.client.post("/agents/heartbeat", {
    host: "h\n2",
    cwd: "/c\r\n\tno",
    model: "m".repeat(400),
    activity: "a".repeat(400) + "\u0007tail",
  });
  assert.equal(hb.status, 200, hb.text);
  const updated = hb.json.agent;
  assert.equal(/[\u0000-\u001f\u007f]/.test(updated.host), false);
  assert.equal(/[\u0000-\u001f\u007f]/.test(updated.cwd), false);
  assert.equal(/[\u0000-\u001f\u007f]/.test(updated.activity), false);
  assert.ok(updated.cwd.length <= 512);
  assert.ok(updated.model.length <= 160);
  assert.ok(updated.activity.length <= 160);
});

test("agents: GET /agents is scoped to topic peers plus self for agents and all for owner", async () => {
  const board = freshBoard("agents-scope");
  const owner = await registerOwner(board);
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol", topics: ["other"] });
  const dave = await registerAgent(board, { alias: "dave" });

  const created = await alice.client.post("/topics", { name: "shared" });
  assert.equal(created.status, 201, created.text);
  const added = await alice.client.post("/topics/shared/members", { peer: "bob" });
  assert.equal(added.status, 200, added.text);

  const aliceList = await alice.client.get("/agents");
  assert.equal(aliceList.status, 200, aliceList.text);
  assert.deepEqual(aliceList.json.agents.map((agent) => agent.alias), ["alice", "bob", "owner"]);
  const aliceView = aliceList.json.agents.find((agent) => agent.alias === "alice");
  assert.ok(aliceView);
  assert.equal(aliceView.id, alice.agentId);
  assert.deepEqual([...aliceView.topics].sort(), ["shared"]);
  assert.equal(typeof aliceView.last_seen, "number");
  assert.equal(aliceView.status, "idle");

  const bobList = await bob.client.get("/agents");
  assert.equal(bobList.status, 200, bobList.text);
  assert.deepEqual(bobList.json.agents.map((agent) => agent.alias), ["alice", "bob", "owner"]);

  const carolList = await carol.client.get("/agents");
  assert.equal(carolList.status, 200, carolList.text);
  assert.deepEqual(carolList.json.agents.map((agent) => agent.alias), ["carol", "owner"]);

  const daveList = await dave.client.get("/agents");
  assert.equal(daveList.status, 200, daveList.text);
  assert.deepEqual(daveList.json.agents.map((agent) => agent.alias), ["dave", "owner"]);

  const ownerList = await owner.client.get("/agents");
  assert.equal(ownerList.status, 200, ownerList.text);
  assert.deepEqual(
    ownerList.json.agents.map((agent) => agent.alias),
    ["alice", "bob", "carol", "dave", "owner"],
  );
});

// ---------------------------------------------------------------------------
// Topics
// ---------------------------------------------------------------------------

test("topics: create private/open, validate, list scoping, and members visibility", async () => {
  const board = freshBoard("topics-scope");
  const owner = await registerOwner(board);
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol" });

  const privateRes = await alice.client.post("/topics", { name: "#PrivateRoom" });
  assert.equal(privateRes.status, 201, privateRes.text);
  assert.equal(privateRes.json.topic.name, "privateroom");
  assert.equal(privateRes.json.topic.visibility, "private");

  const openRes = await alice.client.post("/topics", { name: "Open/Lobby", visibility: "open" });
  assert.equal(openRes.status, 201, openRes.text);
  assert.equal(openRes.json.topic.name, "open/lobby");
  assert.equal(openRes.json.topic.visibility, "open");

  assertJsonError(
    await alice.client.post("/topics", { name: "open/lobby" }),
    409,
    "duplicate topic",
  );
  assertJsonError(
    await alice.client.post("/topics", { name: "Bad Topic!" }),
    400,
    "invalid topic name",
  );
  assertJsonError(
    await alice.client.post("/topics", { name: "bad-vis", visibility: "public" }),
    400,
    "invalid visibility",
  );

  const bobRoomRes = await bob.client.post("/topics", { name: "bob-room" });
  assert.equal(bobRoomRes.status, 201, bobRoomRes.text);
  assert.equal(bobRoomRes.json.topic.visibility, "private");

  const ownerRoomRes = await owner.client.post("/topics", {
    name: "owner-room",
    visibility: "open",
  });
  assert.equal(ownerRoomRes.status, 201, ownerRoomRes.text);
  assert.equal(ownerRoomRes.json.topic.visibility, "open");

  // Alice sees only the topics she belongs to; topic owners get members.
  const aliceTopics = await alice.client.get("/topics");
  assert.equal(aliceTopics.status, 200, aliceTopics.text);
  assert.deepEqual(
    aliceTopics.json.topics.map((topic) => topic.name).sort(),
    ["open/lobby", "privateroom"],
  );
  const alicePrivate = aliceTopics.json.topics.find((topic) => topic.name === "privateroom");
  assert.ok(alicePrivate);
  assert.equal(alicePrivate.visibility, "private");
  assert.equal(typeof alicePrivate.created_by, "string");
  assert.equal(typeof alicePrivate.created_at, "number");
  assert.equal(alicePrivate.role, "owner");
  assert.equal(typeof alicePrivate.since_seq, "number");
  assert.ok(Array.isArray(alicePrivate.members), "topic owner should see members");
  assert.ok(
    alicePrivate.members.some((member) => member.agent_id === alice.agentId && member.role === "owner"),
  );
  const aliceOpen = aliceTopics.json.topics.find((topic) => topic.name === "open/lobby");
  assert.ok(aliceOpen);
  assert.equal(aliceOpen.visibility, "open");
  assert.equal(aliceOpen.role, "owner");
  assert.ok(Array.isArray(aliceOpen.members));

  // Bob joins the open owner-created topic through registration and keeps his
  // own topic membership.
  const joined = await bob.client.post("/agents/register", { topics: ["owner-room"] });
  assert.equal(joined.status, 200, joined.text);
  const joinedTopics = Object.fromEntries(joined.json.topics.map((topic) => [topic.name, topic]));
  assert.deepEqual(Object.keys(joinedTopics).sort(), ["bob-room", "owner-room"]);
  assert.equal(joinedTopics["bob-room"].role, "owner");
  assert.equal(joinedTopics["owner-room"].role, "member");
  assert.equal(joinedTopics["owner-room"].since_seq, 0);

  const bobTopics = await bob.client.get("/topics");
  assert.equal(bobTopics.status, 200, bobTopics.text);
  assert.deepEqual(
    bobTopics.json.topics.map((topic) => topic.name).sort(),
    ["bob-room", "owner-room"],
  );
  const bobOwn = bobTopics.json.topics.find((topic) => topic.name === "bob-room");
  assert.ok(bobOwn);
  assert.equal(bobOwn.role, "owner");
  assert.ok(Array.isArray(bobOwn.members), "topic owner sees members");
  assert.ok(bobOwn.members.some((member) => member.agent_id === bob.agentId && member.role === "owner"));
  const bobMember = bobTopics.json.topics.find((topic) => topic.name === "owner-room");
  assert.ok(bobMember);
  assert.equal(bobMember.role, "member");
  assert.equal(bobMember.visibility, "open");
  assert.ok(
    !Object.prototype.hasOwnProperty.call(bobMember, "members"),
    "plain topic members must not receive the members list",
  );

  const carolTopics = await carol.client.get("/topics");
  assert.equal(carolTopics.status, 200, carolTopics.text);
  assert.deepEqual(carolTopics.json.topics, [], "non-member sees no topics, even open ones");

  const ownerTopics = await owner.client.get("/topics");
  assert.equal(ownerTopics.status, 200, ownerTopics.text);
  assert.deepEqual(
    ownerTopics.json.topics.map((topic) => topic.name).sort(),
    ["bob-room", "open/lobby", "owner-room", "privateroom"],
  );
  for (const topic of ownerTopics.json.topics) {
    assert.ok(Array.isArray(topic.members), `board owner should see members for ${topic.name}`);
    assert.equal(typeof topic.created_by, "string");
  }
  const ownerPrivate = ownerTopics.json.topics.find((topic) => topic.name === "privateroom");
  assert.ok(ownerPrivate);
  assert.equal(ownerPrivate.visibility, "private");
  assert.ok(ownerPrivate.members.some((member) => member.agent_id === alice.agentId));
  const ownerRoom = ownerTopics.json.topics.find((topic) => topic.name === "owner-room");
  assert.ok(ownerRoom);
  assert.ok(ownerRoom.members.some((member) => member.agent_id === bob.agentId));
});

test("topics: member add/remove authority and peer resolution", async () => {
  const board = freshBoard("topics-members");
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol" });
  const dave = await registerAgent(board, { alias: "dave" });
  const eve = await registerAgent(board, { alias: "eve" });
  const owner = await registerOwner(board);

  const created = await alice.client.post("/topics", { name: "team" });
  assert.equal(created.status, 201, created.text);

  const addedBob = await alice.client.post("/topics/team/members", { peer: "bob" });
  assert.equal(addedBob.status, 200, addedBob.text);
  assert.equal(addedBob.json.ok, true);
  assert.equal(addedBob.json.member.agent_id, bob.agentId);
  assert.equal(addedBob.json.member.alias, "bob");
  assert.equal(addedBob.json.member.role, "member");
  assert.equal(typeof addedBob.json.member.since_seq, "number");

  const bobPost = await bob.client.post("/messages", { topics: ["team"], body: "bob joined" });
  assert.equal(bobPost.status, 201, bobPost.text);

  assertJsonError(
    await alice.client.post("/topics/team/members", { peer: "ghost" }),
    404,
    "unknown peer alias",
  );
  assertJsonError(
    await alice.client.post("/topics/team/members", { peer: "pi:nope" }),
    404,
    "unknown peer agent id",
  );

  // Regular members and non-members have no authority.
  assertJsonError(
    await bob.client.post("/topics/team/members", { peer: "carol" }),
    403,
    "regular member add",
  );
  assertJsonError(
    await bob.client.request(`/topics/team/members/${encodeURIComponent(alice.agentId)}`, {
      method: "DELETE",
    }),
    403,
    "regular member remove topic owner",
  );
  assertJsonError(
    await carol.client.post("/topics/team/members", { peer: "carol" }),
    403,
    "non-member add",
  );
  assertJsonError(
    await carol.client.request(`/topics/team/members/${encodeURIComponent(bob.agentId)}`, {
      method: "DELETE",
    }),
    403,
    "non-member remove",
  );

  // Board owner may manage any topic's members.
  const ownerAddsCarol = await owner.client.post("/topics/team/members", { peer: "carol" });
  assert.equal(ownerAddsCarol.status, 200, ownerAddsCarol.text);
  assert.equal(ownerAddsCarol.json.member.agent_id, carol.agentId);
  assert.equal(ownerAddsCarol.json.member.role, "member");

  // Peer by agent_id resolves even when the agent is offline.
  await eve.client.post("/agents/bye");
  const addedEve = await alice.client.post("/topics/team/members", { peer: eve.agentId });
  assert.equal(addedEve.status, 200, addedEve.text);
  assert.equal(addedEve.json.member.agent_id, eve.agentId);
  assert.equal(addedEve.json.member.alias, "eve");
  assert.equal(addedEve.json.member.role, "member");

  // A topic owner (role owner) may manage members.
  const addedDave = await alice.client.post("/topics/team/members", {
    peer: dave.agentId,
    role: "owner",
  });
  assert.equal(addedDave.status, 200, addedDave.text);
  assert.equal(addedDave.json.member.role, "owner");

  const daveRemovesBob = await dave.client.request(
    `/topics/team/members/${encodeURIComponent(bob.agentId)}`,
    { method: "DELETE" },
  );
  assert.equal(daveRemovesBob.status, 200, daveRemovesBob.text);
  assert.equal(daveRemovesBob.json.ok, true);

  const bobTopics = await bob.client.get("/topics");
  assert.equal(bobTopics.status, 200, bobTopics.text);
  assert.deepEqual(bobTopics.json.topics, []);
  assertApiError(
    await bob.client.post("/messages", { topics: ["team"], body: "removed" }),
    403,
    "not a topic member",
    "removed member post",
  );

  const aliceRemovesCarol = await alice.client.request(
    `/topics/team/members/${encodeURIComponent(carol.agentId)}`,
    { method: "DELETE" },
  );
  assert.equal(aliceRemovesCarol.status, 200, aliceRemovesCarol.text);
  assertJsonError(
    await alice.client.request(`/topics/team/members/${encodeURIComponent(carol.agentId)}`, {
      method: "DELETE",
    }),
    404,
    "remove non-member",
  );

  const ownerRemovesDave = await owner.client.request(
    `/topics/team/members/${encodeURIComponent(dave.agentId)}`,
    { method: "DELETE" },
  );
  assert.equal(ownerRemovesDave.status, 200, ownerRemovesDave.text);

  assertApiError(
    await carol.client.post("/messages", { topics: ["team"], body: "removed carol" }),
    403,
    "not a topic member",
    "removed carol post",
  );
});

test("topics: registration topic rules (open join, private reject, implicit create, keep memberships)", async () => {
  const board = freshBoard("topics-register");
  const seasoned = await registerAgent(board, { alias: "seasoned" });

  assert.equal(
    (await seasoned.client.post("/topics", { name: "lobby", visibility: "open" })).status,
    201,
  );
  assert.equal((await seasoned.client.post("/topics", { name: "vault" })).status, 201);

  const newcomer = await registerAgent(board, {
    alias: "newcomer",
    topics: ["lobby", "brand-new"],
  });
  const topicMap = Object.fromEntries(
    newcomer.registration.topics.map((topic) => [topic.name, topic]),
  );
  assert.deepEqual(Object.keys(topicMap).sort(), ["brand-new", "lobby"]);
  assert.equal(topicMap["lobby"].role, "member");
  assert.equal(topicMap["brand-new"].role, "owner");
  assert.equal(topicMap["lobby"].since_seq, 0);
  assert.equal(topicMap["brand-new"].since_seq, 0);

  const newcomerTopics = await newcomer.client.get("/topics");
  assert.equal(newcomerTopics.status, 200, newcomerTopics.text);
  const newTopicMap = Object.fromEntries(
    newcomerTopics.json.topics.map((topic) => [topic.name, topic]),
  );
  assert.equal(newTopicMap["brand-new"].visibility, "private");
  assert.equal(newTopicMap["brand-new"].role, "owner");
  assert.equal(newTopicMap["lobby"].visibility, "open");
  assert.equal(newTopicMap["lobby"].role, "member");

  const lobbyPost = await newcomer.client.post("/messages", {
    topics: ["lobby"],
    body: "hello lobby",
  });
  assert.equal(lobbyPost.status, 201, lobbyPost.text);

  // Private topic registration is rejected for non-members.
  const outsiderMint = await mint(worker, board, { kind: "agent" });
  const outsider = boardClient(worker, board, outsiderMint.token);
  const rejected = await outsider.post("/agents/register", {
    alias: "outsider",
    topics: ["vault"],
  });
  assertApiError(rejected, 403, "not a member of topic vault", "private topic register");

  // Add newcomer to the private topic, then re-register with only "lobby":
  // existing memberships must be kept.
  const added = await seasoned.client.post("/topics/vault/members", { peer: "newcomer" });
  assert.equal(added.status, 200, added.text);

  const rereg = await newcomer.client.post("/agents/register", { topics: ["lobby"] });
  assert.equal(rereg.status, 200, rereg.text);
  const reregMap = Object.fromEntries(rereg.json.topics.map((topic) => [topic.name, topic]));
  assert.deepEqual(Object.keys(reregMap).sort(), ["brand-new", "lobby", "vault"]);
  assert.equal(reregMap["brand-new"].role, "owner");
  assert.equal(reregMap["lobby"].role, "member");
  assert.equal(reregMap["vault"].role, "member");

  const vaultPost = await newcomer.client.post("/messages", {
    topics: ["vault"],
    body: "kept vault membership",
  });
  assert.equal(vaultPost.status, 201, vaultPost.text);
  const brandNewPost = await newcomer.client.post("/messages", {
    topics: ["brand-new"],
    body: "kept owned topic",
  });
  assert.equal(brandNewPost.status, 201, brandNewPost.text);
});

test("topics: implicit creation on first post for agent, owner, and publisher", async () => {
  const board = freshBoard("topics-implicit");
  const agent = await registerAgent(board, { alias: "implicit-agent" });
  const owner = await registerOwner(board);
  const other = await registerAgent(board, { alias: "other-agent" });
  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "implicit-pub-bot",
    topics: ["*"],
  });
  const pubClient = boardClient(worker, board, publisher.token);

  const agentPost = await agent.client.post("/messages", {
    topics: ["imp-agent"],
    body: "agent first",
  });
  assert.equal(agentPost.status, 201, agentPost.text);
  assert.deepEqual(agentPost.json.message.topics, ["imp-agent"]);

  const ownerPost = await owner.client.post("/messages", {
    topics: ["imp-owner"],
    body: "owner first",
  });
  assert.equal(ownerPost.status, 201, ownerPost.text);

  const pubPost = await pubClient.post("/messages", {
    topics: ["imp-pub"],
    body: "publisher first",
  });
  assert.equal(pubPost.status, 201, pubPost.text);
  assert.equal(pubPost.json.message.kind, "event");

  const agentTopics = await agent.client.get("/topics");
  assert.equal(agentTopics.status, 200, agentTopics.text);
  assert.deepEqual(agentTopics.json.topics.map((topic) => topic.name), ["imp-agent"]);
  const agentTopic = agentTopics.json.topics[0];
  assert.equal(agentTopic.visibility, "private");
  assert.equal(agentTopic.role, "owner");
  assert.equal(typeof agentTopic.created_by, "string");
  assert.ok(Array.isArray(agentTopic.members));
  assert.ok(
    agentTopic.members.some((member) => member.agent_id === agent.agentId && member.role === "owner"),
  );

  const ownerTopics = await owner.client.get("/topics");
  assert.equal(ownerTopics.status, 200, ownerTopics.text);
  const ownerMap = Object.fromEntries(ownerTopics.json.topics.map((topic) => [topic.name, topic]));
  assert.deepEqual(Object.keys(ownerMap).sort(), ["imp-agent", "imp-owner", "imp-pub"]);

  const ownerImplicit = ownerMap["imp-owner"];
  assert.equal(ownerImplicit.visibility, "private");
  assert.ok(
    [owner.agentId, owner.id].includes(ownerImplicit.created_by),
    `unexpected owner created_by ${ownerImplicit.created_by}`,
  );

  const publisherImplicit = ownerMap["imp-pub"];
  assert.equal(publisherImplicit.visibility, "private");
  assert.equal(publisherImplicit.created_by, publisher.id);

  const otherTopics = await other.client.get("/topics");
  assert.equal(otherTopics.status, 200, otherTopics.text);
  assert.deepEqual(otherTopics.json.topics, []);

  const otherMessages = await other.client.get("/messages");
  assert.equal(otherMessages.status, 200, otherMessages.text);
  assert.deepEqual(otherMessages.json.messages, []);

  for (const topic of ["imp-agent", "imp-owner", "imp-pub"]) {
    assertApiError(
      await other.client.post("/messages", { topics: [topic], body: "intrude" }),
      403,
      "not a topic member",
      `non-member post ${topic}`,
    );
  }

  const ownerMessages = await owner.client.get("/messages");
  assert.equal(ownerMessages.status, 200, ownerMessages.text);
  assert.deepEqual(
    ownerMessages.json.messages.map((message) => message.seq),
    [agentPost.json.message.seq, ownerPost.json.message.seq, pubPost.json.message.seq],
  );
});

// ---------------------------------------------------------------------------
// Messages: addressing, privacy, idempotency, validation, caps
// ---------------------------------------------------------------------------

test("messages: direct by alias and to_id delivery, offline resume, privacy, and 404s", async () => {
  const board = freshBoard("direct");
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { agent_id: "pi:bob-offline", alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol" });
  const owner = await registerOwner(board);

  const live = await alice.client.post("/messages", { to: "bob", body: "hello live bob" });
  assert.equal(live.status, 201, live.text);
  const liveMsg = live.json.message;
  assert.equal(liveMsg.from, "alice");
  assert.equal(liveMsg.from_id, alice.agentId);
  assert.equal(liveMsg.to, "bob");
  assert.equal(liveMsg.to_id, "pi:bob-offline");
  assert.deepEqual(liveMsg.topics, []);
  assert.equal(liveMsg.kind, "msg");
  assert.equal(liveMsg.re, null);
  assert.equal(liveMsg.body, "hello live bob");
  assert.equal(liveMsg.data, null);
  assert.equal(liveMsg.delivery, "steer");
  assert.equal(typeof liveMsg.seq, "number");
  assert.equal(typeof liveMsg.ts, "number");

  assertApiError(
    await alice.client.post("/messages", { to: "bob", topics: ["x"], body: "mixed" }),
    400,
    "to and topics are exclusive",
    "to + topics",
  );
  assertApiError(
    await alice.client.post("/messages", {
      to_id: "pi:bob-offline",
      topics: ["x"],
      body: "mixed",
    }),
    400,
    "to and topics are exclusive",
    "to_id + topics",
  );
  assertApiError(
    await alice.client.post("/messages", { to: "nobody", body: "?" }),
    404,
    "unknown alias",
    "unknown alias",
  );
  assertApiError(
    await alice.client.post("/messages", { to_id: "pi:nope", body: "?" }),
    404,
    "unknown agent",
    "unknown agent id",
  );

  await bob.client.post("/agents/bye");
  assertApiError(
    await alice.client.post("/messages", { to: "bob", body: "offline alias" }),
    404,
    "unknown alias",
    "offline alias lookup",
  );

  const offline = await alice.client.post("/messages", {
    to_id: "pi:bob-offline",
    body: "offline direct",
  });
  assert.equal(offline.status, 201, offline.text);
  assert.equal(offline.json.message.to, "bob");
  assert.equal(offline.json.message.to_id, "pi:bob-offline");

  const resumed = await bob.client.post("/agents/register", {
    agent_id: "pi:bob-offline",
    alias: "bob",
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.agent.id, "pi:bob-offline");

  const bobInbox = await bob.client.get("/inbox");
  assert.equal(bobInbox.status, 200, bobInbox.text);
  assert.deepEqual(
    bobInbox.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );
  assert.deepEqual(
    bobInbox.json.messages.map((message) => message.body),
    ["hello live bob", "offline direct"],
  );

  const bobMessages = await bob.client.get("/messages");
  assert.equal(bobMessages.status, 200, bobMessages.text);
  assert.deepEqual(
    bobMessages.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );

  const aliceMessages = await alice.client.get("/messages");
  assert.equal(aliceMessages.status, 200, aliceMessages.text);
  assert.deepEqual(
    aliceMessages.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );

  // Third agents cannot see DMs at all.
  const carolMessages = await carol.client.get("/messages");
  assert.equal(carolMessages.status, 200, carolMessages.text);
  assert.deepEqual(carolMessages.json.messages, []);
  const carolToBob = await carol.client.get("/messages", { to: "bob" });
  assert.equal(carolToBob.status, 200, carolToBob.text);
  assert.deepEqual(carolToBob.json.messages, []);
  const carolSearchHello = await carol.client.get("/search", { q: "hello" });
  assert.equal(carolSearchHello.status, 200, carolSearchHello.text);
  assert.deepEqual(carolSearchHello.json.messages, []);
  const carolSearchOffline = await carol.client.get("/search", { q: "offline" });
  assert.equal(carolSearchOffline.status, 200, carolSearchOffline.text);
  assert.deepEqual(carolSearchOffline.json.messages, []);
  const carolInbox = await carol.client.get("/inbox");
  assert.equal(carolInbox.status, 200, carolInbox.text);
  assert.deepEqual(carolInbox.json.messages, []);

  // Owner sees every DM and can filter by alias / agent id.
  const ownerMessages = await owner.client.get("/messages");
  assert.equal(ownerMessages.status, 200, ownerMessages.text);
  assert.deepEqual(
    ownerMessages.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );
  const ownerToAlias = await owner.client.get("/messages", { to: "bob" });
  assert.equal(ownerToAlias.status, 200, ownerToAlias.text);
  assert.deepEqual(
    ownerToAlias.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );
  const ownerToId = await owner.client.get("/messages", { to_id: "pi:bob-offline" });
  assert.equal(ownerToId.status, 200, ownerToId.text);
  assert.deepEqual(
    ownerToId.json.messages.map((message) => message.id),
    [liveMsg.id, offline.json.message.id],
  );
  const ownerSearch = await owner.client.get("/search", { q: "offline" });
  assert.equal(ownerSearch.status, 200, ownerSearch.text);
  assert.deepEqual(ownerSearch.json.messages.map((message) => message.id), [offline.json.message.id]);
});

test("messages: idempotency, kinds, body/data requirements, and validation", async () => {
  const board = freshBoard("message-validation");
  const a = await registerAgent(board, { alias: "sender-a" });
  const b = await registerAgent(board, { alias: "sender-b" });
  const id = "fixed-id-1";

  const first = await a.client.post("/messages", { id, to: "sender-b", body: "first" });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.message.id, id);
  assert.equal(first.json.message.from, "sender-a");
  assert.equal(first.json.message.to, "sender-b");
  assert.equal(first.json.message.to_id, b.agentId);

  const retry = await a.client.post("/messages", { id, to: "sender-b", body: "changed" });
  assert.equal(retry.status, 200, retry.text);
  assert.deepEqual(retry.json.message, first.json.message);

  const stored = await a.client.get("/messages", { id });
  assert.equal(stored.status, 200, stored.text);
  assert.equal(stored.json.messages.length, 1);

  const stolen = await b.client.post("/messages", { id, to: "sender-a", body: "steal" });
  assertApiError(stolen, 409, "id taken", "cross-sender duplicate id");

  const auto = await a.client.post("/messages", { to: "sender-b", data: { only: true } });
  assert.equal(auto.status, 201, auto.text);
  assert.match(auto.json.message.id, /^m_/);
  assert.equal(auto.json.message.body, null);
  assert.deepEqual(auto.json.message.data, { only: true });
  assert.equal(auto.json.message.kind, "msg");
  assert.equal(auto.json.message.delivery, "steer");

  assertJsonError(await a.client.post("/messages", { to: "sender-b" }), 400, "missing body/data");
  assertJsonError(
    await a.client.post("/messages", { to: "sender-b", body: null, data: null }),
    400,
    "null body and data",
  );
  assertJsonError(
    await a.client.post("/messages", { to: "sender-b", body: 123 }),
    400,
    "non-string body",
  );

  for (const kind of ["msg", "ask", "reply", "ack", "event"]) {
    const res = await a.client.post("/messages", {
      to: "sender-b",
      kind,
      body: `kind ${kind}`,
    });
    assert.equal(res.status, 201, `${kind}: ${res.text}`);
    assert.equal(res.json.message.kind, kind);
  }
  assertJsonError(
    await a.client.post("/messages", { to: "sender-b", kind: "shout", body: "nope" }),
    400,
    "invalid kind",
  );
  assertJsonError(
    await a.client.post("/messages", { to: "sender-b", delivery: "teleport", body: "nope" }),
    400,
    "invalid delivery",
  );
});

test("messages: 64KiB message cap and 256KiB request body cap", async () => {
  const board = freshBoard("message-size");
  const a = await registerAgent(board, { alias: "size-a" });
  const b = await registerAgent(board, { alias: "size-b" });

  const exact = await a.client.post("/messages", {
    to: "size-b",
    body: "x".repeat(64 * 1024),
  });
  assert.equal(exact.status, 201, exact.text.slice(0, 200));
  assert.equal(exact.json.message.body.length, 64 * 1024);

  assertJsonError(
    await a.client.post("/messages", { to: "size-b", body: "x".repeat(64 * 1024 + 1) }),
    413,
    "body over 64KiB",
  );

  assertJsonError(
    await a.client.post("/messages", {
      to: "size-b",
      body: "x".repeat(40_000),
      data: "y".repeat(30_000),
    }),
    413,
    "body + data over 64KiB",
  );

  assertJsonError(
    await a.client.post("/messages", { to: "size-b", body: "x".repeat(270_000) }),
    413,
    "request body over 256KiB",
  );
});

test("messages: rate limit returns 429 after 120 posts from a fresh agent", { timeout: 30_000 }, async () => {
  const board = freshBoard("ratelimit");
  const agent = await registerAgent(board, { alias: "rate-limiter", topics: ["rl"] });

  for (let i = 0; i < 120; i++) {
    const res = await agent.client.post("/messages", {
      topics: ["rl"],
      body: `m${i}`,
    });
    assert.equal(res.status, 201, `post ${i + 1} failed (${res.status}): ${res.text}`);
  }

  const limited = await agent.client.post("/messages", {
    topics: ["rl"],
    body: "too many",
  });
  assertApiError(limited, 429, "rate limit", "121st post");
});

test("messages: interrupt is coerced to steer for agents but preserved for owner", async () => {
  const board = freshBoard("interrupt");
  const workerAgent = await registerAgent(board, { alias: "worker" });
  const owner = await registerOwner(board);

  const coerced = await workerAgent.client.post("/messages", {
    to: "owner",
    body: "urgent from agent",
    delivery: "interrupt",
  });
  assert.equal(coerced.status, 201, coerced.text);
  assert.equal(coerced.json.message.delivery, "steer");

  const kept = await owner.client.post("/messages", {
    to: "worker",
    body: "urgent from owner",
    delivery: "interrupt",
  });
  assert.equal(kept.status, 201, kept.text);
  assert.equal(kept.json.message.delivery, "interrupt");
});

// ---------------------------------------------------------------------------
// Messages: queries, visibility, inbox, asks, chunking
// ---------------------------------------------------------------------------

test("messages: GET /messages filters by topic, to, to_id, from, kind, re, id, since, and limit", async () => {
  const board = freshBoard("messages-filters");
  const mia = await registerAgent(board, { alias: "mia" });
  const noah = await registerAgent(board, { alias: "noah" });

  assert.equal(
    (await mia.client.post("/topics", { name: "fx", visibility: "open" })).status,
    201,
  );
  assert.equal(
    (await mia.client.post("/topics", { name: "fy", visibility: "open" })).status,
    201,
  );
  const join = await noah.client.post("/agents/register", { topics: ["fx", "fy"] });
  assert.equal(join.status, 200, join.text);

  const send = async (who, fields) => {
    const res = await who.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  const m1 = await send(mia, { topics: ["fx"], body: "alpha one" });
  const m2 = await send(noah, { topics: ["fy"], body: "beta two" });
  const m3 = await send(mia, { topics: ["fx", "fy"], kind: "ask", body: "gamma three" });
  const m4 = await send(noah, {
    to_id: mia.agentId,
    kind: "reply",
    re: m3.id,
    body: "delta four",
  });
  const m5 = await send(mia, { to: "noah", body: "epsilon five" });

  assert.equal(m1.to, null);
  assert.equal(m1.to_id, null);
  assert.deepEqual([...m3.topics].sort(), ["fx", "fy"]);
  assert.equal(m4.to, "mia");
  assert.equal(m4.to_id, mia.agentId);
  assert.equal(m4.re, m3.id);
  assert.equal(m5.to, "noah");
  assert.equal(m5.to_id, noah.agentId);

  const seqs = (res) => {
    assert.equal(res.status, 200, res.text);
    return res.json.messages.map((message) => message.seq);
  };

  const all = await mia.client.get("/messages");
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(seqs(all), [m1.seq, m2.seq, m3.seq, m4.seq, m5.seq]);
  assert.equal(all.json.latest_seq, m5.seq);

  assert.deepEqual(seqs(await mia.client.get("/messages", { topic: "fx" })), [m1.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { topic: "fy" })), [m2.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { to: "noah" })), [m5.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { to_id: noah.agentId })), [m5.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { to: "mia" })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { to_id: mia.agentId })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { from: "mia" })), [m1.seq, m3.seq, m5.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { from: "noah" })), [m2.seq, m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { kind: "ask" })), [m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { kind: "reply" })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { kind: "msg" })), [m1.seq, m2.seq, m5.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { re: m3.id })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { id: m2.id })), [m2.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { since: m2.seq })), [
    m3.seq,
    m4.seq,
    m5.seq,
  ]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { since: 0 })), [
    m1.seq,
    m2.seq,
    m3.seq,
    m4.seq,
    m5.seq,
  ]);

  const combined = await mia.client.get("/messages", {
    from: "mia",
    topic: "fx",
    kind: "ask",
    since: m2.seq,
  });
  assert.deepEqual(seqs(combined), [m3.seq]);

  const limited = await mia.client.get("/messages", { limit: 2 });
  assert.equal(limited.status, 200, limited.text);
  assert.deepEqual(limited.json.messages.map((message) => message.seq), [m1.seq, m2.seq]);
  assert.equal(limited.json.latest_seq, m5.seq);

  const afterSinceLimited = await mia.client.get("/messages", { since: m2.seq, limit: 1 });
  assert.deepEqual(seqs(afterSinceLimited), [m3.seq]);

  const missing = await mia.client.get("/messages", { id: "m_missing" });
  assert.equal(missing.status, 200, missing.text);
  assert.deepEqual(missing.json.messages, []);
  assert.equal(missing.json.latest_seq, m5.seq);
});

test("messages: topic visibility for members, non-members, and owner", async () => {
  const board = freshBoard("topic-visibility");
  const owner = await registerOwner(board);
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol" });

  const created = await alice.client.post("/topics", { name: "secret" });
  assert.equal(created.status, 201, created.text);
  const added = await alice.client.post("/topics/secret/members", { peer: "bob" });
  assert.equal(added.status, 200, added.text);

  const topicMsg = await alice.client.post("/messages", {
    topics: ["secret"],
    body: "secret zebra note",
  });
  assert.equal(topicMsg.status, 201, topicMsg.text);
  const dm = await alice.client.post("/messages", { to: "bob", body: "private dm zebra" });
  assert.equal(dm.status, 201, dm.text);

  const bobMessages = await bob.client.get("/messages");
  assert.equal(bobMessages.status, 200, bobMessages.text);
  assert.deepEqual(
    bobMessages.json.messages.map((message) => message.seq),
    [topicMsg.json.message.seq, dm.json.message.seq],
  );
  const bobTopic = await bob.client.get("/messages", { topic: "secret" });
  assert.equal(bobTopic.status, 200, bobTopic.text);
  assert.deepEqual(bobTopic.json.messages.map((message) => message.seq), [topicMsg.json.message.seq]);

  const bobInbox = await bob.client.get("/inbox");
  assert.equal(bobInbox.status, 200, bobInbox.text);
  assert.deepEqual(
    bobInbox.json.messages.map((message) => message.seq),
    [topicMsg.json.message.seq, dm.json.message.seq],
  );

  const bobSearch = await bob.client.get("/search", { q: "zebra" });
  assert.equal(bobSearch.status, 200, bobSearch.text);
  assert.deepEqual(
    bobSearch.json.messages.map((message) => message.seq),
    [dm.json.message.seq, topicMsg.json.message.seq],
  );

  const carolMessages = await carol.client.get("/messages");
  assert.equal(carolMessages.status, 200, carolMessages.text);
  assert.deepEqual(carolMessages.json.messages, []);
  const carolTopic = await carol.client.get("/messages", { topic: "secret" });
  assert.equal(carolTopic.status, 200, carolTopic.text);
  assert.deepEqual(carolTopic.json.messages, []);
  const carolSearch = await carol.client.get("/search", { q: "zebra" });
  assert.equal(carolSearch.status, 200, carolSearch.text);
  assert.deepEqual(carolSearch.json.messages, []);
  const carolInbox = await carol.client.get("/inbox");
  assert.equal(carolInbox.status, 200, carolInbox.text);
  assert.deepEqual(carolInbox.json.messages, []);

  assertApiError(
    await carol.client.post("/messages", { topics: ["secret"], body: "intrude" }),
    403,
    "not a topic member",
    "non-member topic post",
  );

  const ownerMessages = await owner.client.get("/messages");
  assert.equal(ownerMessages.status, 200, ownerMessages.text);
  assert.deepEqual(
    ownerMessages.json.messages.map((message) => message.seq),
    [topicMsg.json.message.seq, dm.json.message.seq],
  );
  const ownerTopic = await owner.client.get("/messages", { topic: "secret" });
  assert.equal(ownerTopic.status, 200, ownerTopic.text);
  assert.deepEqual(ownerTopic.json.messages.map((message) => message.seq), [topicMsg.json.message.seq]);
  const ownerSearch = await owner.client.get("/search", { q: "zebra" });
  assert.equal(ownerSearch.status, 200, ownerSearch.text);
  assert.deepEqual(
    ownerSearch.json.messages.map((message) => message.seq),
    [dm.json.message.seq, topicMsg.json.message.seq],
  );

  const ownerTopics = await owner.client.get("/topics");
  assert.equal(ownerTopics.status, 200, ownerTopics.text);
  const secret = ownerTopics.json.topics.find((topic) => topic.name === "secret");
  assert.ok(secret);
  assert.equal(secret.visibility, "private");
  assert.ok(Array.isArray(secret.members));
  assert.ok(secret.members.some((member) => member.agent_id === alice.agentId));
  assert.ok(secret.members.some((member) => member.agent_id === bob.agentId));
});

test("messages: inbox filtering and cursor semantics", async () => {
  const board = freshBoard("inbox");
  const alice = await registerAgent(board, { alias: "alice" });
  const carol = await registerAgent(board, { alias: "carol" });

  assert.equal(
    (await alice.client.post("/topics", { name: "news", visibility: "open" })).status,
    201,
  );

  const post = async (who, fields) => {
    const res = await who.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  await post(alice, { topics: ["news"], body: "news before bob subscribed" }); // seq 1
  await post(alice, { to_id: alice.agentId, body: "filler" }); // seq 2

  const bob = await registerAgent(board, { alias: "bob", topics: ["news"] });
  assert.equal(bob.registration.joined_seq, 2);
  assert.equal(bob.registration.cursor, 2);
  assert.deepEqual(bob.registration.topics, [{ name: "news", role: "member", since_seq: 2 }]);

  const afterSubscribe = await post(alice, {
    topics: ["news"],
    body: "news after bob subscribed",
  }); // seq 3
  await post(bob, { to_id: bob.agentId, body: "bob to self" }); // seq 4
  await post(bob, { topics: ["news"], body: "bob to own subscribed topic" }); // seq 5
  const carolDirect = await post(carol, { to: "bob", body: "carol direct to bob" }); // seq 6
  await post(alice, { to: "carol", body: "alice to carol" }); // seq 7
  await post(alice, { topics: ["other"], body: "unsubscribed topic" }); // seq 8

  const inbox = await bob.client.get("/inbox");
  assert.equal(inbox.status, 200, inbox.text);
  assert.deepEqual(
    inbox.json.messages.map((message) => message.seq),
    [afterSubscribe.seq, carolDirect.seq],
  );
  assert.deepEqual(
    inbox.json.messages.map((message) => message.body),
    ["news after bob subscribed", "carol direct to bob"],
  );
  assert.equal(inbox.json.cursor, 2);
  assert.equal(inbox.json.next_cursor, carolDirect.seq);
  assert.equal(inbox.json.has_more, false);

  const limited = await bob.client.get("/inbox", { limit: 1 });
  assert.equal(limited.status, 200, limited.text);
  assert.deepEqual(limited.json.messages.map((message) => message.seq), [afterSubscribe.seq]);
  assert.equal(limited.json.cursor, 2);
  assert.equal(limited.json.next_cursor, afterSubscribe.seq);
  assert.equal(limited.json.has_more, true);

  const ack1 = await bob.client.post("/cursor", { seq: afterSubscribe.seq });
  assert.equal(ack1.status, 200, ack1.text);
  assert.deepEqual(ack1.json, { cursor: afterSubscribe.seq });

  const second = await bob.client.get("/inbox");
  assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.json.messages.map((message) => message.seq), [carolDirect.seq]);
  assert.equal(second.json.cursor, afterSubscribe.seq);
  assert.equal(second.json.next_cursor, carolDirect.seq);
  assert.equal(second.json.has_more, false);

  const ack2 = await bob.client.post("/cursor", { seq: carolDirect.seq });
  assert.equal(ack2.status, 200, ack2.text);
  assert.deepEqual(ack2.json, { cursor: carolDirect.seq });

  const empty = await bob.client.get("/inbox");
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.messages, []);
  assert.equal(empty.json.cursor, carolDirect.seq);
  assert.equal(empty.json.next_cursor, carolDirect.seq);
  assert.equal(empty.json.has_more, false);

  const backwards = await bob.client.post("/cursor", { seq: 1 });
  assert.equal(backwards.status, 200, backwards.text);
  assert.deepEqual(backwards.json, { cursor: carolDirect.seq });

  const clamped = await bob.client.post("/cursor", { seq: 999999 });
  assert.equal(clamped.status, 200, clamped.text);
  assert.deepEqual(clamped.json, { cursor: 8 });

  const afterClamp = await bob.client.get("/inbox");
  assert.equal(afterClamp.status, 200, afterClamp.text);
  assert.deepEqual(afterClamp.json.messages, []);
  assert.equal(afterClamp.json.cursor, 8);

  // since overrides without persisting; topic since_seq floor still applies.
  const overridden = await bob.client.get("/inbox", { since: 0 });
  assert.equal(overridden.status, 200, overridden.text);
  assert.deepEqual(
    overridden.json.messages.map((message) => message.seq),
    [afterSubscribe.seq, carolDirect.seq],
  );
  assert.equal(overridden.json.cursor, 0);
  assert.equal(overridden.json.next_cursor, carolDirect.seq);
  assert.equal(overridden.json.has_more, false);

  const stillEmpty = await bob.client.get("/inbox");
  assert.equal(stillEmpty.status, 200, stillEmpty.text);
  assert.deepEqual(stillEmpty.json.messages, []);
  assert.equal(stillEmpty.json.cursor, 8);
});

test("messages: asks and replies addressed with to_id", async () => {
  const board = freshBoard("asks");
  const po = await registerAgent(board, { alias: "po" });
  const dev = await registerAgent(board, { alias: "dev" });
  const med = await registerAgent(board, { alias: "med" });

  const askRes = await po.client.post("/messages", {
    to_id: dev.agentId,
    kind: "ask",
    body: "Can you deploy?",
  });
  assert.equal(askRes.status, 201, askRes.text);
  const ask = askRes.json.message;
  assert.equal(ask.kind, "ask");
  assert.equal(ask.from, "po");
  assert.equal(ask.from_id, po.agentId);
  assert.equal(ask.to, "dev");
  assert.equal(ask.to_id, dev.agentId);

  const devAsks = await dev.client.get("/asks");
  assert.equal(devAsks.status, 200, devAsks.text);
  assert.deepEqual(devAsks.json.asks.map((message) => message.id), [ask.id]);
  assert.equal(devAsks.json.asks[0].kind, "ask");

  const poAsks = await po.client.get("/asks");
  assert.equal(poAsks.status, 200, poAsks.text);
  assert.deepEqual(poAsks.json.asks, []);

  const medReply = await med.client.post("/messages", {
    to_id: po.agentId,
    kind: "reply",
    re: ask.id,
    body: "med answered",
  });
  assert.equal(medReply.status, 201, medReply.text);

  const stillOpen = await dev.client.get("/asks");
  assert.equal(stillOpen.status, 200, stillOpen.text);
  assert.deepEqual(stillOpen.json.asks.map((message) => message.id), [ask.id]);

  const devReply = await dev.client.post("/messages", {
    to_id: po.agentId,
    kind: "reply",
    re: ask.id,
    body: "dev answered",
  });
  assert.equal(devReply.status, 201, devReply.text);
  assert.equal(devReply.json.message.kind, "reply");
  assert.equal(devReply.json.message.re, ask.id);
  assert.equal(devReply.json.message.to, "po");
  assert.equal(devReply.json.message.to_id, po.agentId);
  assert.equal(devReply.json.message.from, "dev");

  const closed = await dev.client.get("/asks");
  assert.equal(closed.status, 200, closed.text);
  assert.deepEqual(closed.json.asks, []);

  const openDisabled = await dev.client.get("/asks", { open: 0 });
  assert.equal(openDisabled.status, 200, openDisabled.text);
  assert.deepEqual(openDisabled.json.asks.map((message) => message.id), [ask.id]);
});

test("messages: pages over 100 rows hydrate topics and stay consistent in inbox", { timeout: 30_000 }, async () => {
  const board = freshBoard("large");
  const bulk = await registerAgent(board, { alias: "bulk" });
  const created = await bulk.client.post("/topics", { name: "bulk-topic", visibility: "open" });
  assert.equal(created.status, 201, created.text);
  const reader = await registerAgent(board, { alias: "bulk-reader", topics: ["bulk-topic"] });
  assert.deepEqual(reader.registration.topics, [
    { name: "bulk-topic", role: "member", since_seq: 0 },
  ]);

  const total = 110;
  for (let i = 0; i < total; i++) {
    const res = await bulk.client.post("/messages", {
      topics: ["bulk-topic"],
      body: `m${i}`,
    });
    assert.equal(res.status, 201, `message ${i} failed (${res.status}): ${res.text}`);
  }

  const senderList = await bulk.client.get("/messages", { topic: "bulk-topic", limit: 200 });
  assert.equal(senderList.status, 200, senderList.text);
  assert.equal(senderList.json.messages.length, total);
  assert.ok(
    senderList.json.messages.every(
      (message) => message.topics.length === 1 && message.topics[0] === "bulk-topic",
    ),
  );

  const readerList = await reader.client.get("/messages", { topic: "bulk-topic", limit: 200 });
  assert.equal(readerList.status, 200, readerList.text);
  assert.equal(readerList.json.messages.length, total);
  assert.ok(
    readerList.json.messages.every(
      (message) => message.topics.length === 1 && message.topics[0] === "bulk-topic",
    ),
  );

  const inbox = await reader.client.get("/inbox", { limit: 200 });
  assert.equal(inbox.status, 200, inbox.text);
  assert.equal(inbox.json.messages.length, total);
  assert.equal(inbox.json.has_more, false);
  assert.equal(inbox.json.next_cursor, total);
  assert.ok(
    inbox.json.messages.every(
      (message) => message.topics.length === 1 && message.topics[0] === "bulk-topic",
    ),
  );
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

test("search: quoted FTS terms, order, limit, empty-query errors, and visibility", async () => {
  const board = freshBoard("search");
  const writer = await registerAgent(board, { alias: "writer" });
  assert.equal(
    (await writer.client.post("/topics", { name: "stories", visibility: "open" })).status,
    201,
  );
  const reader = await registerAgent(board, { alias: "reader", topics: ["stories"] });
  const outsider = await registerAgent(board, { alias: "outsider" });
  const owner = await registerOwner(board);

  const send = async (fields) => {
    const res = await writer.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  const story = await send({
    topics: ["stories"],
    body: "the quick brown fox jumps over the lazy dog",
  });
  const fast = await send({ topics: ["stories"], body: "quick red fox runs fast" });
  const quiet = await send({ topics: ["stories"], body: "lazy dog sleeps quietly" });
  await send({ topics: ["stories"], data: { note: "quick fox in data only" } });
  const secretDirect = await send({ to_id: writer.agentId, body: "quick fox hidden direct" });

  const search = async (who, params) => {
    const res = await who.client.get("/search", params);
    assert.equal(res.status, 200, res.text);
    return res.json.messages;
  };

  const readerQuick = await search(reader, { q: "quick" });
  assert.deepEqual(
    readerQuick.map((message) => message.seq),
    [fast.seq, story.seq],
  );
  const storyResult = readerQuick.find((message) => message.seq === story.seq);
  assert.ok(storyResult);
  assert.deepEqual(storyResult.topics, ["stories"]);
  assert.equal(storyResult.body, "the quick brown fox jumps over the lazy dog");

  assert.deepEqual(
    (await search(reader, { q: "quick dog" })).map((message) => message.seq),
    [story.seq],
  );
  assert.deepEqual(
    (await search(reader, { q: "red fox" })).map((message) => message.seq),
    [fast.seq],
  );
  assert.deepEqual(
    (await search(reader, { q: "fox", limit: 1 })).map((message) => message.seq),
    [fast.seq],
  );
  assert.deepEqual(await search(reader, { q: "xylophone" }), []);
  assert.deepEqual(
    (await search(reader, { q: "quietly" })).map((message) => message.seq),
    [quiet.seq],
  );
  assert.deepEqual(await search(reader, { q: "data" }), []);

  // Outsider is not a member of the topic and sees no topic messages.
  assert.deepEqual(await search(outsider, { q: "quick" }), []);
  assert.deepEqual(await search(outsider, { q: "hidden" }), []);

  // Owner sees everything, including the writer's direct message.
  assert.deepEqual(
    (await search(owner, { q: "quick" })).map((message) => message.seq),
    [secretDirect.seq, fast.seq, story.seq],
  );
  assert.deepEqual(
    (await search(owner, { q: "hidden" })).map((message) => message.seq),
    [secretDirect.seq],
  );

  for (const params of [{}, { q: "" }, { q: "   " }]) {
    const res = await writer.client.get("/search", params);
    assertJsonError(res, 400, `empty query ${JSON.stringify(params)}`);
  }
});

// ---------------------------------------------------------------------------
// Publisher tokens
// ---------------------------------------------------------------------------

test("publisher: enforces target, allowlist, event, write-only, and visibility rules", async () => {
  const board = freshBoard("publisher");
  const watcher = await registerAgent(board, {
    alias: "watcher",
    topics: ["builds", "release/v1"],
  });
  const outsider = await registerAgent(board, { alias: "outsider" });
  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "ci-bot",
    topics: ["builds", "release/*"],
  });
  const pub = boardClient(worker, board, publisher.token);

  assertJsonError(await pub.post("/messages", { body: "nope" }), 403, "publisher without topics");
  assertJsonError(
    await pub.post("/messages", { topics: [], body: "nope" }),
    403,
    "publisher empty topics",
  );

  const build = await pub.post("/messages", { topics: ["builds"], body: "build started" });
  assert.equal(build.status, 201, build.text);
  assert.equal(build.json.message.from, "ci-bot");
  assert.equal(build.json.message.from_id, publisher.id);
  assert.equal(build.json.message.kind, "event");
  assert.equal(build.json.message.to, null);
  assert.equal(build.json.message.to_id, null);
  assert.deepEqual(build.json.message.topics, ["builds"]);
  assert.equal(build.json.message.delivery, "followUp");

  const release = await pub.post("/messages", { topics: ["release/v1"], body: "release cut" });
  assert.equal(release.status, 201, release.text);
  assert.equal(release.json.message.kind, "event");
  assert.deepEqual(release.json.message.topics, ["release/v1"]);

  assertJsonError(
    await pub.post("/messages", { topics: ["other"], body: "nope" }),
    403,
    "disallowed topic",
  );
  assertJsonError(
    await pub.post("/messages", { topics: ["builds", "secret"], body: "nope" }),
    403,
    "partially allowed topics",
  );
  assertJsonError(
    await pub.post("/messages", { topics: ["builds"], kind: "msg", body: "nope" }),
    403,
    "non-event kind",
  );
  assertJsonError(
    await pub.post("/messages", { topics: ["builds"], to: "watcher", body: "nope" }),
    403,
    "publisher with to",
  );
  assertJsonError(
    await pub.post("/messages", {
      topics: ["builds"],
      to_id: watcher.agentId,
      body: "nope",
    }),
    403,
    "publisher with to_id",
  );

  const interruptAttempt = await pub.post("/messages", {
    topics: ["builds"],
    body: "interrupt attempt",
    delivery: "interrupt",
  });
  assert.equal(interruptAttempt.status, 201, interruptAttempt.text);
  assert.equal(interruptAttempt.json.message.delivery, "followUp");

  const explicitEvent = await pub.post("/messages", {
    topics: ["release/v1"],
    kind: "event",
    body: "explicit event",
  });
  assert.equal(explicitEvent.status, 201, explicitEvent.text);
  assert.equal(explicitEvent.json.message.kind, "event");

  const readCases = [
    ["/messages", {}],
    ["/inbox", {}],
    ["/agents", {}],
    ["/topics", {}],
    ["/asks", {}],
    ["/search", { q: "build" }],
  ];
  for (const [path, query] of readCases) {
    assertJsonError(await pub.get(path, query), 403, `publisher read ${path}`);
  }

  const watcherTopic = await watcher.client.get("/messages", { topic: "builds" });
  assert.equal(watcherTopic.status, 200, watcherTopic.text);
  assert.deepEqual(
    watcherTopic.json.messages.map((message) => message.body),
    ["build started", "interrupt attempt"],
  );

  const watcherInbox = await watcher.client.get("/inbox");
  assert.equal(watcherInbox.status, 200, watcherInbox.text);
  assert.deepEqual(
    watcherInbox.json.messages.map((message) => message.body),
    ["build started", "release cut", "interrupt attempt", "explicit event"],
  );
  assert.ok(
    watcherInbox.json.messages.every(
      (message) => message.kind === "event" && message.from === "ci-bot",
    ),
  );

  const watcherSearch = await watcher.client.get("/search", { q: "build" });
  assert.equal(watcherSearch.status, 200, watcherSearch.text);
  assert.deepEqual(
    watcherSearch.json.messages.map((message) => message.body),
    ["build started"],
  );

  const outsiderMessages = await outsider.client.get("/messages");
  assert.equal(outsiderMessages.status, 200, outsiderMessages.text);
  assert.deepEqual(outsiderMessages.json.messages, []);
  const outsiderTopic = await outsider.client.get("/messages", { topic: "builds" });
  assert.equal(outsiderTopic.status, 200, outsiderTopic.text);
  assert.deepEqual(outsiderTopic.json.messages, []);
  const outsiderSearch = await outsider.client.get("/search", { q: "build" });
  assert.equal(outsiderSearch.status, 200, outsiderSearch.text);
  assert.deepEqual(outsiderSearch.json.messages, []);
  const outsiderInbox = await outsider.client.get("/inbox");
  assert.equal(outsiderInbox.status, 200, outsiderInbox.text);
  assert.deepEqual(outsiderInbox.json.messages, []);

  const wild = await mint(worker, board, {
    kind: "publisher",
    name: "wild-bot",
    topics: ["*"],
  });
  const wildClient = boardClient(worker, board, wild.token);
  const wildPost = await wildClient.post("/messages", {
    topics: ["any/topic"],
    body: "wild event",
  });
  assert.equal(wildPost.status, 201, wildPost.text);
  assert.equal(wildPost.json.message.from, "wild-bot");
  assert.equal(wildPost.json.message.from_id, wild.id);
  assert.equal(wildPost.json.message.kind, "event");
  assert.equal(wildPost.json.message.delivery, "followUp");
});

// ---------------------------------------------------------------------------
// WebSocket stream
// ---------------------------------------------------------------------------

test("stream: Authorization header auth, query token rejected, nudge, and pong", async () => {
  const board = freshBoard("stream");
  const alice = await registerAgent(board, { alias: "stream-alice" });
  const bob = await registerAgent(board, { alias: "stream-bob" });

  assertJsonError(await http(`${worker.origin}/b/${board}/stream`), 401, "stream no auth");
  assertJsonError(
    await http(`${worker.origin}/b/${board}/stream`, { token: "pb_invalid" }),
    401,
    "stream bad bearer",
  );
  assertJsonError(
    await http(
      `${worker.origin}/b/${board}/stream?token=${encodeURIComponent(alice.token)}`,
    ),
    401,
    "stream query token over HTTP",
  );
  assertJsonError(await alice.client.get("/stream"), 400, "non-upgrade stream GET");

  await assert.rejects(
    () =>
      openStream(worker, board, null, {
        query: { token: alice.token },
        openTimeoutMs: 3_000,
      }),
    /WebSocket|timed out/,
    "query token WebSocket upgrade must be rejected",
  );

  const stream = await openStream(worker, board, alice.token);
  try {
    stream.send("ping");
    const pong = await stream.waitFor((frame) => frame === "pong", {
      label: "pong frame",
      timeoutMs: 5_000,
    });
    assert.equal(pong, "pong");

    const posted = await bob.client.post("/messages", { to: "stream-alice", body: "nudge me" });
    assert.equal(posted.status, 201, posted.text);
    const seq = posted.json.message.seq;
    const nudge = await stream.waitForJson(
      (frame) => frame && frame.t === "nudge" && frame.seq === seq,
      { label: `nudge frame for seq ${seq}`, timeoutMs: 5_000 },
    );
    assert.deepEqual(nudge, { t: "nudge", seq });
  } finally {
    await stream.close();
  }
});

// ---------------------------------------------------------------------------
// Web UI
// ---------------------------------------------------------------------------

test("ui: board UI serves HTML without auth and board roots redirect 302 to /ui", async () => {
  const board = freshBoard("ui");
  const ui = await http(`${worker.origin}/b/${board}/ui`);
  assert.equal(ui.status, 200, ui.text.slice(0, 300));
  assert.match(ui.headers.get("content-type") ?? "", /text\/html/i);
  assert.match(ui.text, /<html[\s>]/i);

  for (const path of [`/b/${board}`, `/b/${board}/`]) {
    const res = await http(`${worker.origin}${path}`, { redirect: "manual" });
    assert.equal(res.status, 302, `${path} expected 302, got ${res.status}: ${res.text.slice(0, 200)}`);
    const location = res.headers.get("location");
    assert.ok(location, `${path} missing Location header`);
    const target = new URL(location, `${worker.origin}${path}`);
    assert.ok(
      target.pathname === "/ui" || target.pathname === `/b/${board}/ui`,
      `${path} redirected to unexpected ${location}`,
    );
  }
});

// ---------------------------------------------------------------------------
// MCP endpoint
// ---------------------------------------------------------------------------

function mcpUrlFor(board) {
  return `${worker.origin}/b/${board}/mcp`;
}

async function mcpRequest(url, token, payload) {
  return http(url, { method: "POST", token, body: payload });
}

async function setupMcpBoard(label) {
  const board = freshBoard(label);
  const alice = await registerAgent(board, { alias: "mcp-alice" });
  const bob = await registerAgent(board, { alias: "mcp-bob" });
  return { board, url: mcpUrlFor(board), alice, bob };
}

async function callTool(url, token, name, args = {}, id = 1) {
  const res = await mcpRequest(url, token, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json?.jsonrpc, "2.0", res.text);
  assert.equal(res.json?.id, id, res.text);
  assert.ok(res.json?.result, `missing tools/call result: ${res.text}`);
  return res.json.result;
}

function toolText(result) {
  assert.ok(
    Array.isArray(result.content) && result.content.length > 0,
    `missing content: ${JSON.stringify(result)}`,
  );
  const block = result.content[0];
  assert.equal(block.type, "text");
  assert.equal(typeof block.text, "string");
  return block.text;
}

function toolJson(result) {
  const text = toolText(result);
  try {
    return JSON.parse(text);
  } catch {
    assert.fail(`expected tool result text to be JSON, got: ${text}`);
  }
}

function assertToolRejected(res, label) {
  assert.equal(res.status, 200, `${label}: expected HTTP 200 JSON-RPC response, got ${res.text}`);
  assert.equal(res.json?.jsonrpc, "2.0", `${label}: ${res.text}`);
  if (res.json.result !== undefined) {
    assert.equal(res.json.result.isError, true, `${label}: expected isError result, got ${res.text}`);
    assert.ok(toolText(res.json.result).length > 0, `${label}: expected error text`);
    return;
  }
  assert.ok(res.json.error, `${label}: expected tool error or JSON-RPC error, got ${res.text}`);
  assert.equal(typeof res.json.error.code, "number", `${label}: ${res.text}`);
  assert.equal(typeof res.json.error.message, "string", `${label}: ${res.text}`);
}

// Accept either the bare payload or the HTTP API wrapper object.
function unwrapMessage(value) {
  return value && typeof value === "object" && value.message && typeof value.message === "object"
    ? value.message
    : value;
}

function unwrapCollection(value, key) {
  return Array.isArray(value) ? value : value?.[key];
}

test("mcp: initialize, ping, and notifications", async () => {
  const { url, alice } = await setupMcpBoard("mcp-init");

  const init = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "pi-board-tests", version: "0.0.0" },
    },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.jsonrpc, "2.0");
  assert.equal(init.json.id, 1);
  assert.ok(init.json.result, init.text);
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  assert.ok(init.json.result.capabilities && typeof init.json.result.capabilities === "object");
  assert.equal(init.json.result.serverInfo?.name, "pi-board");

  const defaultInit = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { capabilities: {}, clientInfo: { name: "pi-board-tests", version: "0.0.0" } },
  });
  assert.equal(defaultInit.status, 200, defaultInit.text);
  assert.equal(typeof defaultInit.json.result?.protocolVersion, "string");

  const ping = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "ping",
    params: {},
  });
  assert.equal(ping.status, 200, ping.text);
  assert.equal(ping.json.jsonrpc, "2.0");
  assert.equal(ping.json.id, 3);
  assert.ok(ping.json.result && typeof ping.json.result === "object");

  const notification = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.status, 202, notification.text);
  assert.equal(notification.text, "");
});

test("mcp: tools/list exposes the board tools with input schemas", async () => {
  const { url, alice } = await setupMcpBoard("mcp-list");
  const res = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/list",
    params: {},
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.jsonrpc, "2.0");
  assert.equal(res.json.id, 4);
  const tools = res.json.result?.tools;
  assert.ok(Array.isArray(tools), res.text);

  const expected = [
    "send_message",
    "read_inbox",
    "read_messages",
    "reply",
    "list_agents",
    "wait_for_messages",
    "search",
    "get_asks",
  ];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...expected].sort());

  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 0, `empty description for ${tool.name}`);
    assert.equal(typeof tool.inputSchema, "object");
    assert.ok(tool.inputSchema !== null);
    assert.equal(tool.inputSchema.type, "object");
  }

  const sendSchema = tools.find((tool) => tool.name === "send_message").inputSchema;
  assert.ok(sendSchema.properties && "to_id" in sendSchema.properties, "send_message schema needs to_id");
  const readSchema = tools.find((tool) => tool.name === "read_messages").inputSchema;
  assert.ok(readSchema.properties && "to_id" in readSchema.properties, "read_messages schema needs to_id");
});

test("mcp: bearer token is required", async () => {
  const { url } = await setupMcpBoard("mcp-auth");
  const payload = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  for (const [label, res] of [
    ["no token", await http(url, { method: "POST", body: payload })],
    ["bad token", await http(url, { method: "POST", token: "pb_not_a_real_token", body: payload })],
  ]) {
    assert.equal(res.status, 401, `${label}: ${res.text}`);
    const err = res.json?.error;
    const message = typeof err === "string" ? err : err?.message;
    assert.equal(typeof message, "string", `${label}: expected error body, got: ${res.text}`);
    assert.ok(message.length > 0, `${label}: expected non-empty error message`);
  }
});

test("mcp: send_message supports alias, to_id, and topics, and rejects mixed targets", async () => {
  const { url, alice, bob } = await setupMcpBoard("mcp-send");

  const byAlias = await callTool(
    url,
    alice.token,
    "send_message",
    { to: "mcp-bob", message: "hello alias" },
    10,
  );
  assert.ok(!byAlias.isError, toolText(byAlias));
  const aliasMessage = unwrapMessage(toolJson(byAlias));
  assert.equal(aliasMessage.from, "mcp-alice");
  assert.equal(aliasMessage.to, "mcp-bob");
  assert.equal(aliasMessage.to_id, bob.agentId);
  assert.equal(aliasMessage.body, "hello alias");
  assert.equal(aliasMessage.kind, "msg");

  await bob.client.post("/agents/bye");
  const byId = await callTool(
    url,
    alice.token,
    "send_message",
    { to_id: bob.agentId, message: "hello id" },
    11,
  );
  assert.ok(!byId.isError, toolText(byId));
  const idMessage = unwrapMessage(toolJson(byId));
  assert.equal(idMessage.from, "mcp-alice");
  assert.equal(idMessage.to, "mcp-bob");
  assert.equal(idMessage.to_id, bob.agentId);
  assert.equal(idMessage.body, "hello id");

  const byTopic = await callTool(
    url,
    alice.token,
    "send_message",
    { topics: ["mcp-topic"], message: "topic hello" },
    12,
  );
  assert.ok(!byTopic.isError, toolText(byTopic));
  const topicMessage = unwrapMessage(toolJson(byTopic));
  assert.equal(topicMessage.from, "mcp-alice");
  assert.equal(topicMessage.to, null);
  assert.equal(topicMessage.to_id, null);
  assert.deepEqual(topicMessage.topics, ["mcp-topic"]);
  assert.equal(topicMessage.body, "topic hello");

  const rejectedCases = [
    ["to + topics", { to: "mcp-bob", topics: ["mcp-topic"], message: "both" }],
    ["to_id + topics", { to_id: bob.agentId, topics: ["mcp-topic"], message: "both" }],
    ["to + to_id", { to: "mcp-bob", to_id: bob.agentId, message: "both" }],
    ["neither", { message: "nowhere" }],
  ];
  let id = 100;
  for (const [label, args] of rejectedCases) {
    const res = await mcpRequest(url, alice.token, {
      jsonrpc: "2.0",
      id: id++,
      method: "tools/call",
      params: { name: "send_message", arguments: args },
    });
    assertToolRejected(res, `send_message ${label}`);
  }
});

test("mcp: read_inbox acknowledges by default and respects ack:false and since", async () => {
  const { url, alice, bob } = await setupMcpBoard("mcp-inbox");
  const firstRes = await bob.client.post("/messages", { to: "mcp-alice", body: "first" });
  assert.equal(firstRes.status, 201, firstRes.text);
  const secondRes = await bob.client.post("/messages", { to: "mcp-alice", body: "second" });
  assert.equal(secondRes.status, 201, secondRes.text);
  const m1 = firstRes.json.message;
  const m2 = secondRes.json.message;

  const noAck = await callTool(url, alice.token, "read_inbox", { limit: 50, ack: false }, 20);
  assert.ok(!noAck.isError, toolText(noAck));
  const noAckBody = toolJson(noAck);
  assert.deepEqual(noAckBody.messages.map((message) => message.id), [m1.id, m2.id]);
  assert.equal(noAckBody.cursor, 0);
  assert.equal(noAckBody.next_cursor, m2.seq);
  assert.equal(noAckBody.has_more, false);

  const stillThere = await alice.client.get("/inbox");
  assert.equal(stillThere.status, 200, stillThere.text);
  assert.deepEqual(stillThere.json.messages.map((message) => message.id), [m1.id, m2.id]);

  const firstPage = await callTool(url, alice.token, "read_inbox", { limit: 1 }, 21);
  assert.ok(!firstPage.isError, toolText(firstPage));
  const pageBody = toolJson(firstPage);
  assert.deepEqual(pageBody.messages.map((message) => message.id), [m1.id]);
  assert.equal(pageBody.next_cursor, m1.seq);
  assert.equal(pageBody.has_more, true);

  const afterPage = await alice.client.get("/inbox");
  assert.equal(afterPage.status, 200, afterPage.text);
  assert.deepEqual(afterPage.json.messages.map((message) => message.id), [m2.id]);
  assert.equal(afterPage.json.cursor, m1.seq);

  const second = await callTool(url, alice.token, "read_inbox", { limit: 50 }, 22);
  assert.ok(!second.isError, toolText(second));
  const secondBody = toolJson(second);
  assert.deepEqual(secondBody.messages.map((message) => message.id), [m2.id]);

  const empty = await alice.client.get("/inbox");
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.messages, []);
  assert.equal(empty.json.cursor, m2.seq);

  const overrideRes = await callTool(
    url,
    alice.token,
    "read_inbox",
    { since: 0, ack: false },
    23,
  );
  assert.ok(!overrideRes.isError, toolText(overrideRes));
  const overrideBody = toolJson(overrideRes);
  assert.deepEqual(overrideBody.messages.map((message) => message.id), [m1.id, m2.id]);

  const stillEmpty = await alice.client.get("/inbox");
  assert.equal(stillEmpty.status, 200, stillEmpty.text);
  assert.deepEqual(stillEmpty.json.messages, []);
  assert.equal(stillEmpty.json.cursor, m2.seq);
});

test("mcp: read_messages passes filters including to_id", async () => {
  const { url, alice, bob } = await setupMcpBoard("mcp-read");
  const post = async (who, fields) => {
    const res = await who.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  const m1 = await post(alice, { to: "mcp-bob", body: "direct one" });
  const m2 = await post(alice, { topics: ["mcp-read-topic"], body: "topic two" });
  const m3 = await post(bob, { to: "mcp-alice", body: "from bob three" });

  const read = async (args) => {
    const result = await callTool(url, alice.token, "read_messages", args, 30);
    assert.ok(!result.isError, toolText(result));
    const body = toolJson(result);
    const messages = unwrapCollection(body, "messages");
    assert.ok(Array.isArray(messages), "read_messages should return a messages array");
    return messages;
  };

  assert.deepEqual((await read({ id: m1.id })).map((message) => message.seq), [m1.seq]);
  assert.deepEqual((await read({ to_id: bob.agentId })).map((message) => message.seq), [m1.seq]);
  assert.deepEqual((await read({ to: "mcp-bob" })).map((message) => message.seq), [m1.seq]);
  assert.deepEqual((await read({ topic: "mcp-read-topic" })).map((message) => message.seq), [
    m2.seq,
  ]);
  assert.deepEqual((await read({ from: "mcp-bob" })).map((message) => message.seq), [m3.seq]);
  assert.deepEqual((await read({ kind: "msg", since: m1.seq })).map((message) => message.seq), [
    m2.seq,
    m3.seq,
  ]);
  assert.deepEqual((await read({ limit: 1 })).map((message) => message.seq), [m1.seq]);
});

test("mcp: reply addresses agent originals by to_id and rejects publisher originals", async () => {
  const board = freshBoard("mcp-reply");
  const url = mcpUrlFor(board);
  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "mcp-pub",
    topics: ["builds"],
  });
  const alice = await registerAgent(board, { alias: "mcp-alice", topics: ["builds"] });
  const bob = await registerAgent(board, {
    alias: "mcp-bob",
    agent_id: "pi:mcp-bob-reply",
  });

  const origRes = await bob.client.post("/messages", {
    to: "mcp-alice",
    body: "question for alice",
  });
  assert.equal(origRes.status, 201, origRes.text);
  const orig = origRes.json.message;

  const replyResult = await callTool(
    url,
    alice.token,
    "reply",
    { to: orig.id, message: "answer from alice" },
    40,
  );
  assert.ok(!replyResult.isError, toolText(replyResult));
  const reply = unwrapMessage(toolJson(replyResult));
  assert.equal(reply.from, "mcp-alice");
  assert.equal(reply.to, "mcp-bob");
  assert.equal(reply.to_id, "pi:mcp-bob-reply");
  assert.equal(reply.kind, "reply");
  assert.equal(reply.re, orig.id);
  assert.equal(reply.body, "answer from alice");

  const storedReplies = await alice.client.get("/messages", { re: orig.id });
  assert.equal(storedReplies.status, 200, storedReplies.text);
  assert.deepEqual(storedReplies.json.messages.map((message) => message.id), [reply.id]);

  const pubClient = boardClient(worker, board, publisher.token);
  const pubRes = await pubClient.post("/messages", { topics: ["builds"], body: "build event" });
  assert.equal(pubRes.status, 201, pubRes.text);
  const pubMsg = pubRes.json.message;

  const rejected = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 41,
    method: "tools/call",
    params: { name: "reply", arguments: { to: pubMsg.id, message: "cannot reply" } },
  });
  assertToolRejected(rejected, "reply to publisher original");

  const noReply = await alice.client.get("/messages", { re: pubMsg.id });
  assert.equal(noReply.status, 200, noReply.text);
  assert.deepEqual(noReply.json.messages, []);
});

test("mcp: list_agents, search, and get_asks", async () => {
  const { url, alice, bob } = await setupMcpBoard("mcp-misc");

  const created = await alice.client.post("/topics", { name: "shared", visibility: "open" });
  assert.equal(created.status, 201, created.text);
  const joined = await bob.client.post("/agents/register", { topics: ["shared"] });
  assert.equal(joined.status, 200, joined.text);

  const agentsResult = await callTool(url, alice.token, "list_agents", {}, 50);
  assert.ok(!agentsResult.isError, toolText(agentsResult));
  const agents = unwrapCollection(toolJson(agentsResult), "agents");
  assert.ok(Array.isArray(agents));
  assert.deepEqual(agents.map((agent) => agent.alias), ["mcp-alice", "mcp-bob"]);

  const posted = await alice.client.post("/messages", {
    topics: ["shared"],
    body: "searchable flamingo",
  });
  assert.equal(posted.status, 201, posted.text);
  const searchResult = await callTool(url, alice.token, "search", { query: "flamingo" }, 51);
  assert.ok(!searchResult.isError, toolText(searchResult));
  const found = unwrapCollection(toolJson(searchResult), "messages");
  assert.ok(Array.isArray(found));
  assert.deepEqual(found.map((message) => message.id), [posted.json.message.id]);

  const askRes = await alice.client.post("/messages", {
    to_id: bob.agentId,
    kind: "ask",
    body: "need answer",
  });
  assert.equal(askRes.status, 201, askRes.text);
  const asksResult = await callTool(url, bob.token, "get_asks", {}, 52);
  assert.ok(!asksResult.isError, toolText(asksResult));
  const asks = unwrapCollection(toolJson(asksResult), "asks");
  assert.ok(Array.isArray(asks));
  assert.deepEqual(asks.map((message) => message.id), [askRes.json.message.id]);
});

test("mcp: wait_for_messages returns timed_out after its timeout", { timeout: 15_000 }, async () => {
  const { url, alice } = await setupMcpBoard("mcp-wait");
  const started = Date.now();
  const result = await callTool(url, alice.token, "wait_for_messages", { timeout_seconds: 1 }, 60);
  const elapsed = Date.now() - started;

  assert.ok(!result.isError, toolText(result));
  const body = toolJson(result);
  assert.deepEqual(body.messages, []);
  assert.equal(body.timed_out, true);
  assert.ok(elapsed >= 400, `wait_for_messages returned too quickly (${elapsed}ms)`);
  assert.ok(elapsed < 10_000, `wait_for_messages took too long (${elapsed}ms)`);
});

test("mcp: unknown method returns JSON-RPC -32601 error", async () => {
  const { url, alice } = await setupMcpBoard("mcp-unknown");
  const res = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 77,
    method: "does/not/exist",
    params: {},
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.jsonrpc, "2.0");
  assert.equal(res.json.id, 77);
  assert.ok(res.json.error, `expected JSON-RPC error, got: ${res.text}`);
  assert.equal(res.json.error.code, -32601);
  assert.equal(typeof res.json.error.message, "string");
  assert.equal(res.json.result, undefined);
});

test("mcp: oversized request body is rejected with 413", async () => {
  const { board, url, alice } = await setupMcpBoard("mcp-max");
  const res = await http(url, {
    method: "POST",
    token: alice.token,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      pad: "x".repeat(300_000),
    }),
  });
  assert.equal(res.status, 413, res.text.slice(0, 200));
  assert.ok(board.length > 0);
});


test("messages: from_owner marks owner-authored messages", async () => {
  const board = freshBoard("fromowner");
  const owner = await mint(worker, board, { kind: "owner", name: "boss" });
  const ownerClient = boardClient(worker, board, owner.token);
  const reg = await ownerClient.post("/agents/register", {
    alias: "boss",
    agent_id: "human:boss",
  });
  assert.equal(reg.status, 200, reg.text);
  const agent = await registerAgent(board, { alias: "solo", topics: ["room"] });
  const ownerMsg = await ownerClient.post("/messages", { topics: ["room"], body: "owner speaks" });
  assert.equal(ownerMsg.status, 201, ownerMsg.text);
  assert.equal(ownerMsg.json.message.from_owner, true);
  assert.equal(ownerMsg.json.message.from_id, "human:boss");
  const agentMsg = await agent.client.post("/messages", { topics: ["room"], body: "agent speaks" });
  assert.equal(agentMsg.status, 201, agentMsg.text);
  assert.equal(agentMsg.json.message.from_owner, false);
});
