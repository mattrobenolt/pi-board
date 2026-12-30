// Integration tests for pi-board, driven by SPEC.md against a real local
// `wrangler dev` worker (see test/helpers.mjs).

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";

import {
  boardClient,
  http,
  mint,
  openStream,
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
  assert.equal(res.status, 200, `register ${fields.alias} failed (${res.status}): ${res.text}`);
  return { ...minted, client, alias: res.json.agent.alias, registration: res.json };
}

function assertJsonError(res, status, label = "") {
  assert.equal(res.status, status, `${label} expected ${status}, got ${res.status}: ${res.text}`);
  assert.equal(typeof res.json?.error, "string", `${label} expected JSON error body, got: ${res.text}`);
  assert.ok(res.json.error.length > 0, `${label} expected non-empty error message`);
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

test("tokens: admin mints agent and publisher tokens", async () => {
  const board = freshBoard("mint");

  const agent = await mint(worker, board, { kind: "agent" });
  assert.match(agent.token, /^pb_[A-Za-z0-9_-]{40,}$/);
  assert.match(agent.id, /^a_[0-9a-f]{12}$/);
  assert.equal(agent.kind, "agent");
  assert.deepEqual(agent.topics, []);

  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "ci-bot",
    topics: ["builds", "release/*"],
  });
  assert.match(publisher.token, /^pb_[A-Za-z0-9_-]{40,}$/);
  assert.match(publisher.id, /^p_[0-9a-f]{12}$/);
  assert.equal(publisher.kind, "publisher");
  assert.equal(publisher.name, "ci-bot");
  assert.deepEqual(publisher.topics, ["builds", "release/*"]);
  assert.notEqual(publisher.token, agent.token);
  assert.notEqual(publisher.id, agent.id);
});

test("tokens: admin mint requires admin bearer and validates input", async () => {
  const board = freshBoard("mint-auth");
  const url = `${worker.origin}/b/${board}/admin/tokens`;

  const noAuth = await http(url, { method: "POST", body: { kind: "agent" } });
  assertJsonError(noAuth, 401, "no auth");

  const wrongAuth = await http(url, {
    method: "POST",
    token: "not-the-admin-token",
    body: { kind: "agent" },
  });
  assertJsonError(wrongAuth, 401, "wrong auth");

  const missingPublisherName = await http(url, {
    method: "POST",
    token: worker.adminToken,
    body: { kind: "publisher" },
  });
  assertJsonError(missingPublisherName, 400, "publisher without name");

  const badKind = await http(url, {
    method: "POST",
    token: worker.adminToken,
    body: { kind: "robot" },
  });
  assertJsonError(badKind, 400, "invalid kind");
});

// ---------------------------------------------------------------------------
// Agent registration
// ---------------------------------------------------------------------------

test("agents: register returns agent, topics, cursor and GET /agents lists live agents", async () => {
  const board = freshBoard("register");

  const alphaMint = await mint(worker, board, { kind: "agent" });
  const alphaClient = boardClient(worker, board, alphaMint.token);
  const reg = await alphaClient.post("/agents/register", {
    alias: "alpha",
    host: "host-a",
    cwd: "/work/alpha",
    model: "provider/model-a",
    topics: ["team"],
  });
  assert.equal(reg.status, 200, reg.text);
  const body = reg.json;
  assert.equal(body.agent.alias, "alpha");
  assert.equal(body.agent.host, "host-a");
  assert.equal(body.agent.cwd, "/work/alpha");
  assert.equal(body.agent.model, "provider/model-a");
  assert.equal(body.agent.status, "idle");
  assert.equal(typeof body.agent.last_seen, "number");
  assert.deepEqual(body.topics, [{ topic: "team", since_seq: 0 }]);
  assert.equal(body.joined_seq, 0);
  assert.equal(body.cursor, 0);

  const betaMint = await mint(worker, board, { kind: "agent" });
  const betaClient = boardClient(worker, board, betaMint.token);
  const betaReg = await betaClient.post("/agents/register", { alias: "beta" });
  assert.equal(betaReg.status, 200, betaReg.text);
  assert.equal(betaReg.json.agent.alias, "beta");
  assert.deepEqual(betaReg.json.topics, []);
  assert.equal(betaReg.json.cursor, betaReg.json.joined_seq);

  const list = await betaClient.get("/agents");
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.agents.map((agent) => agent.alias), ["alpha", "beta"]);
  const alpha = list.json.agents[0];
  assert.equal(alpha.host, "host-a");
  assert.equal(alpha.cwd, "/work/alpha");
  assert.equal(alpha.model, "provider/model-a");
  assert.equal(alpha.status, "idle");
  assert.deepEqual([...alpha.topics].sort(), ["team"]);
  assert.equal(typeof alpha.last_seen, "number");
});

test("agents: duplicate live alias returns 409 and re-register renews the same identity", async () => {
  const board = freshBoard("register-conflict");
  const first = await registerAgent(board, { alias: "alpha", topics: ["team"] });

  const rivalMint = await mint(worker, board, { kind: "agent" });
  const rivalClient = boardClient(worker, board, rivalMint.token);
  const conflict = await rivalClient.post("/agents/register", { alias: "alpha" });
  assertJsonError(conflict, 409, "alias conflict");
  assert.equal(conflict.json.error, "alias in use");

  const renewed = await first.client.post("/agents/register", {
    alias: "alpha",
    status: "working",
    activity: "coding",
  });
  assert.equal(renewed.status, 200, renewed.text);
  assert.equal(renewed.json.agent.alias, "alpha");
  assert.equal(renewed.json.agent.status, "working");
  assert.equal(renewed.json.agent.activity, "coding");
  assert.equal(renewed.json.joined_seq, 0);
  assert.equal(renewed.json.cursor, 0);
  assert.deepEqual(renewed.json.topics, [{ topic: "team", since_seq: 0 }]);
});

test("agents: register validates alias and requires one for a new token", async () => {
  const board = freshBoard("register-validation");
  const minted = await mint(worker, board, { kind: "agent" });
  const client = boardClient(worker, board, minted.token);

  const missing = await client.post("/agents/register", {});
  assertJsonError(missing, 400, "missing alias");

  const invalid = await client.post("/agents/register", { alias: "Bad Alias!" });
  assertJsonError(invalid, 400, "invalid alias");
});

// ---------------------------------------------------------------------------
// Messages: send, idempotency, validation
// ---------------------------------------------------------------------------

test("messages: direct send is idempotent and accepts data and deduped topics", async () => {
  const board = freshBoard("send");
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const id = "3f2c1b0a-9d8e-4f7a-8b6c-5d4e3f2a1b0c";

  const sent = await alice.client.post("/messages", {
    id,
    to: "bob",
    body: "hello bob",
    data: { n: 1, nested: { ok: true } },
    topics: ["t1", "t1", "t2"],
  });
  assert.equal(sent.status, 201, sent.text);
  const msg = sent.json.message;
  assert.equal(msg.id, id);
  assert.equal(msg.from, "alice");
  assert.equal(msg.to, "bob");
  assert.equal(msg.kind, "msg");
  assert.equal(msg.re, null);
  assert.equal(msg.body, "hello bob");
  assert.deepEqual(msg.data, { n: 1, nested: { ok: true } });
  assert.equal(msg.delivery, "steer");
  assert.equal(typeof msg.seq, "number");
  assert.equal(typeof msg.ts, "number");
  assert.ok(Array.isArray(msg.topics));
  assert.equal(msg.topics.length, 2);
  assert.deepEqual([...msg.topics].sort(), ["t1", "t2"]);

  const retry = await alice.client.post("/messages", {
    id,
    to: "bob",
    body: "ignored on retry",
  });
  assert.equal(retry.status, 200, retry.text);
  assert.deepEqual(retry.json.message, msg);

  const auto = await alice.client.post("/messages", { to: "bob", data: { only: "data" } });
  assert.equal(auto.status, 201, auto.text);
  assert.match(auto.json.message.id, /^m_/);
  assert.equal(auto.json.message.body, null);
  assert.deepEqual(auto.json.message.data, { only: "data" });
  assert.equal(auto.json.message.kind, "msg");
  assert.equal(auto.json.message.delivery, "steer");
  assert.deepEqual(auto.json.message.topics, []);

  const bobInbox = await bob.client.get("/inbox");
  assert.equal(bobInbox.status, 200, bobInbox.text);
  assert.deepEqual(bobInbox.json.messages.map((m) => m.id), [id, auto.json.message.id]);
});

test("messages: send rejects unregistered agents and messages without body or data", async () => {
  const board = freshBoard("send-validation");
  const bob = await registerAgent(board, { alias: "bob" });

  const unregisteredMint = await mint(worker, board, { kind: "agent" });
  const unregistered = boardClient(worker, board, unregisteredMint.token);
  const notRegistered = await unregistered.post("/messages", { to: "bob", body: "hi" });
  assertJsonError(notRegistered, 409, "unregistered sender");
  assert.equal(notRegistered.json.error, "not registered");

  const empty = await bob.client.post("/messages", { to: "bob" });
  assertJsonError(empty, 400, "empty message");
});

// ---------------------------------------------------------------------------
// Inbox and cursor
// ---------------------------------------------------------------------------

test("inbox: filters to me and subscribed topics with since_seq floor, excluding own messages", async () => {
  const board = freshBoard("inbox");
  const alice = await registerAgent(board, { alias: "alice" });
  const bob = await registerAgent(board, { alias: "bob" });
  const carol = await registerAgent(board, { alias: "carol" });

  const post = async (who, fields) => {
    const res = await who.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  await post(alice, { topics: ["news"], body: "news before bob subscribed" }); // 1
  await post(alice, { body: "filler without a topic" }); // 2

  const sub = await bob.client.post("/agents/register", { topics: ["news"] });
  assert.equal(sub.status, 200, sub.text);
  assert.deepEqual(sub.json.topics, [{ topic: "news", since_seq: 2 }]);

  const afterSubscribe = await post(alice, { topics: ["news"], body: "news after bob subscribed" }); // 3
  await post(bob, { to: "bob", body: "bob to self" }); // 4
  await post(bob, { topics: ["news"], body: "bob to own subscribed topic" }); // 5
  const carolDirect = await post(carol, { to: "bob", body: "carol direct to bob" }); // 6
  await post(alice, { to: "carol", body: "alice to carol" }); // 7
  await post(alice, { topics: ["other"], body: "unsubscribed topic" }); // 8

  const inbox = await bob.client.get("/inbox");
  assert.equal(inbox.status, 200, inbox.text);
  assert.deepEqual(
    inbox.json.messages.map((m) => m.seq),
    [afterSubscribe.seq, carolDirect.seq],
  );
  assert.equal(inbox.json.messages[0].body, "news after bob subscribed");
  assert.equal(inbox.json.messages[1].body, "carol direct to bob");
  assert.equal(inbox.json.cursor, 0);
  assert.equal(inbox.json.next_cursor, carolDirect.seq);
  assert.equal(inbox.json.has_more, false);

  const limited = await bob.client.get("/inbox", { limit: 1 });
  assert.equal(limited.status, 200, limited.text);
  assert.deepEqual(limited.json.messages.map((m) => m.seq), [afterSubscribe.seq]);
  assert.equal(limited.json.cursor, 0);
  assert.equal(limited.json.next_cursor, afterSubscribe.seq);
  assert.equal(limited.json.has_more, true);
});

test("cursor: ack advances inbox, is monotonic, clamps, and since overrides without persisting", async () => {
  const board = freshBoard("cursor");
  const sender = await registerAgent(board, { alias: "sender" });
  const reader = await registerAgent(board, { alias: "reader" });

  const sent = [];
  for (const body of ["one", "two", "three"]) {
    const res = await sender.client.post("/messages", { to: "reader", body });
    assert.equal(res.status, 201, res.text);
    sent.push(res.json.message);
  }

  const first = await reader.client.get("/inbox", { limit: 2 });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json.messages.map((m) => m.seq), [sent[0].seq, sent[1].seq]);
  assert.equal(first.json.cursor, 0);
  assert.equal(first.json.next_cursor, sent[1].seq);
  assert.equal(first.json.has_more, true);

  const ack = await reader.client.post("/cursor", { seq: first.json.next_cursor });
  assert.equal(ack.status, 200, ack.text);
  assert.deepEqual(ack.json, { cursor: sent[1].seq });

  const second = await reader.client.get("/inbox");
  assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.json.messages.map((m) => m.seq), [sent[2].seq]);
  assert.equal(second.json.cursor, sent[1].seq);
  assert.equal(second.json.next_cursor, sent[2].seq);
  assert.equal(second.json.has_more, false);

  const backwards = await reader.client.post("/cursor", { seq: 1 });
  assert.equal(backwards.status, 200, backwards.text);
  assert.deepEqual(backwards.json, { cursor: sent[1].seq });

  const clamped = await reader.client.post("/cursor", { seq: 999999 });
  assert.equal(clamped.status, 200, clamped.text);
  assert.deepEqual(clamped.json, { cursor: sent[2].seq });

  const empty = await reader.client.get("/inbox");
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.messages, []);
  assert.equal(empty.json.cursor, sent[2].seq);
  assert.equal(empty.json.next_cursor, sent[2].seq);
  assert.equal(empty.json.has_more, false);

  const overridden = await reader.client.get("/inbox", { since: 0 });
  assert.equal(overridden.status, 200, overridden.text);
  assert.deepEqual(
    overridden.json.messages.map((m) => m.seq),
    sent.map((m) => m.seq),
  );
  assert.equal(overridden.json.cursor, 0);
  assert.equal(overridden.json.next_cursor, sent[2].seq);

  const stillEmpty = await reader.client.get("/inbox");
  assert.equal(stillEmpty.status, 200, stillEmpty.text);
  assert.deepEqual(stillEmpty.json.messages, []);
  assert.equal(stillEmpty.json.cursor, sent[2].seq);
});

// ---------------------------------------------------------------------------
// Topic subscriptions
// ---------------------------------------------------------------------------

test("topics: register replacement keeps retained subscriptions, resets new ones, and removes dropped ones", async () => {
  const board = freshBoard("topics");
  const frank = await registerAgent(board, { alias: "frank" });
  const grace = await registerAgent(board, { alias: "grace", topics: ["alpha", "beta"] });

  const initialTopics = Object.fromEntries(
    grace.registration.topics.map((t) => [t.topic, t.since_seq]),
  );
  assert.deepEqual(initialTopics, { alpha: 0, beta: 0 });

  const post = async (fields) => {
    const res = await frank.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  await post({ topics: ["alpha"], body: "alpha 1" }); // 1
  await post({ topics: ["beta"], body: "beta 1" }); // 2
  await post({ topics: ["gamma"], body: "gamma 1" }); // 3
  await post({ body: "filler" }); // 4

  const firstInbox = await grace.client.get("/inbox");
  assert.equal(firstInbox.status, 200, firstInbox.text);
  assert.deepEqual(firstInbox.json.messages.map((m) => m.body), ["alpha 1", "beta 1"]);
  assert.equal(firstInbox.json.next_cursor, 2);
  const ack = await grace.client.post("/cursor", { seq: firstInbox.json.next_cursor });
  assert.equal(ack.status, 200, ack.text);

  const replaced = await grace.client.post("/agents/register", { topics: ["beta", "gamma"] });
  assert.equal(replaced.status, 200, replaced.text);
  assert.equal(replaced.json.agent.alias, "grace");
  const replacedTopics = Object.fromEntries(
    replaced.json.topics.map((t) => [t.topic, t.since_seq]),
  );
  assert.deepEqual(Object.keys(replacedTopics).sort(), ["beta", "gamma"]);
  assert.equal(replacedTopics.beta, 0, "retained topic keeps its original since_seq");
  assert.equal(replacedTopics.gamma, 4, "new topic starts at current max seq");

  await post({ topics: ["alpha"], body: "alpha 2" }); // 5
  await post({ topics: ["beta"], body: "beta 2" }); // 6
  await post({ topics: ["gamma"], body: "gamma 2" }); // 7

  const secondInbox = await grace.client.get("/inbox");
  assert.equal(secondInbox.status, 200, secondInbox.text);
  assert.deepEqual(secondInbox.json.messages.map((m) => m.body), ["beta 2", "gamma 2"]);
  assert.equal(secondInbox.json.cursor, 2);
  assert.equal(secondInbox.json.next_cursor, 7);
  assert.equal(secondInbox.json.has_more, false);
  const ack2 = await grace.client.post("/cursor", { seq: secondInbox.json.next_cursor });
  assert.equal(ack2.status, 200, ack2.text);

  const cleared = await grace.client.post("/agents/register", { topics: [] });
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual(cleared.json.topics, []);

  await post({ topics: ["beta"], body: "beta 3" }); // 8
  const thirdInbox = await grace.client.get("/inbox");
  assert.equal(thirdInbox.status, 200, thirdInbox.text);
  assert.deepEqual(thirdInbox.json.messages, []);
  assert.equal(thirdInbox.json.cursor, 7);
});

// ---------------------------------------------------------------------------
// Publisher tokens
// ---------------------------------------------------------------------------

test("publisher: posts events to allowed topics and rejects disallowed topics or non-event kinds", async () => {
  const board = freshBoard("publisher");
  const watcher = await registerAgent(board, {
    alias: "watcher",
    topics: ["builds", "release/v1"],
  });
  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "ci-bot",
    topics: ["builds", "release/*"],
  });
  const pub = boardClient(worker, board, publisher.token);

  const build = await pub.post("/messages", { topics: ["builds"], body: "build started" });
  assert.equal(build.status, 201, build.text);
  assert.equal(build.json.message.from, "ci-bot");
  assert.equal(build.json.message.kind, "event");
  assert.equal(build.json.message.to, null);
  assert.deepEqual(build.json.message.topics, ["builds"]);
  assert.equal(build.json.message.delivery, "followUp");

  const release = await pub.post("/messages", { topics: ["release/v1"], body: "release cut" });
  assert.equal(release.status, 201, release.text);
  assert.equal(release.json.message.kind, "event");
  assert.deepEqual(release.json.message.topics, ["release/v1"]);

  const disallowed = await pub.post("/messages", { topics: ["other"], body: "nope" });
  assertJsonError(disallowed, 403, "disallowed topic");

  const wrongKind = await pub.post("/messages", {
    topics: ["builds"],
    kind: "msg",
    body: "nope",
  });
  assertJsonError(wrongKind, 403, "non-event kind");

  const withTo = await pub.post("/messages", {
    topics: ["builds"],
    to: "watcher",
    body: "nope",
  });
  assertJsonError(withTo, 403, "publisher with to");

  const mixed = await pub.post("/messages", { topics: ["builds", "secret"], body: "nope" });
  assertJsonError(mixed, 403, "partially allowed topics");

  const noTopics = await pub.post("/messages", { body: "nope" });
  assertJsonError(noTopics, 400, "publisher without topics");

  const interrupt = await pub.post("/messages", {
    topics: ["builds"],
    body: "interrupt attempt",
    delivery: "interrupt",
  });
  assert.equal(interrupt.status, 201, interrupt.text);
  assert.equal(interrupt.json.message.delivery, "followUp");

  const read = await pub.get("/messages");
  assertJsonError(read, 403, "publisher read");
  const agents = await pub.get("/agents");
  assertJsonError(agents, 403, "publisher list agents");

  const listed = await watcher.client.get("/messages?topic=builds");
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(
    listed.json.messages.map((m) => m.body),
    ["build started", "interrupt attempt"]
  );

  const inbox = await watcher.client.get("/inbox");
  assert.equal(inbox.status, 200, inbox.text);
  assert.deepEqual(
    inbox.json.messages.map((m) => m.body),
    ["build started", "release cut", "interrupt attempt"]
  );
  assert.ok(inbox.json.messages.every((m) => m.kind === "event" && m.from === "ci-bot"));
});

test("publisher: wildcard allowlist permits any valid topic", async () => {
  const board = freshBoard("publisher-wild");
  const publisher = await mint(worker, board, {
    kind: "publisher",
    name: "wild-bot",
    topics: ["*"],
  });
  const pub = boardClient(worker, board, publisher.token);
  const res = await pub.post("/messages", { topics: ["any/topic"], body: "wild event" });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.message.from, "wild-bot");
  assert.equal(res.json.message.kind, "event");
  assert.deepEqual(res.json.message.topics, ["any/topic"]);
});

// ---------------------------------------------------------------------------
// Asks and replies
// ---------------------------------------------------------------------------

test("asks: ask, reply, and open asks query", async () => {
  const board = freshBoard("asks");
  const po = await registerAgent(board, { alias: "po" });
  const dev = await registerAgent(board, { alias: "dev" });
  const med = await registerAgent(board, { alias: "med" });

  const askRes = await po.client.post("/messages", {
    to: "dev",
    kind: "ask",
    body: "Can you deploy?",
  });
  assert.equal(askRes.status, 201, askRes.text);
  const ask = askRes.json.message;
  assert.equal(ask.kind, "ask");
  assert.equal(ask.from, "po");
  assert.equal(ask.to, "dev");

  const devAsks = await dev.client.get("/asks");
  assert.equal(devAsks.status, 200, devAsks.text);
  assert.deepEqual(devAsks.json.asks.map((m) => m.id), [ask.id]);
  assert.equal(devAsks.json.asks[0].kind, "ask");

  const poAsks = await po.client.get("/asks");
  assert.equal(poAsks.status, 200, poAsks.text);
  assert.deepEqual(poAsks.json.asks, []);

  const medReply = await med.client.post("/messages", {
    to: "po",
    kind: "reply",
    re: ask.id,
    body: "med answered",
  });
  assert.equal(medReply.status, 201, medReply.text);
  const stillOpen = await dev.client.get("/asks");
  assert.equal(stillOpen.status, 200, stillOpen.text);
  assert.deepEqual(stillOpen.json.asks.map((m) => m.id), [ask.id]);

  const devReply = await dev.client.post("/messages", {
    to: "po",
    kind: "reply",
    re: ask.id,
    body: "dev answered",
  });
  assert.equal(devReply.status, 201, devReply.text);
  assert.equal(devReply.json.message.kind, "reply");
  assert.equal(devReply.json.message.re, ask.id);
  assert.equal(devReply.json.message.to, "po");
  assert.equal(devReply.json.message.from, "dev");

  const closed = await dev.client.get("/asks");
  assert.equal(closed.status, 200, closed.text);
  assert.deepEqual(closed.json.asks, []);

  const openDisabled = await dev.client.get("/asks", { open: 0 });
  assert.equal(openDisabled.status, 200, openDisabled.text);
  assert.deepEqual(openDisabled.json.asks.map((m) => m.id), [ask.id]);
});

// ---------------------------------------------------------------------------
// Message queries and search
// ---------------------------------------------------------------------------

test("messages: GET /messages filters by topic, to, from, kind, re, id, since and limit", async () => {
  const board = freshBoard("messages-filters");
  const mia = await registerAgent(board, { alias: "mia" });
  const noah = await registerAgent(board, { alias: "noah" });

  const send = async (who, fields) => {
    const res = await who.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  const m1 = await send(mia, { to: "noah", topics: ["fx"], body: "alpha one" });
  const m2 = await send(noah, { to: "mia", topics: ["fy"], body: "beta two" });
  const m3 = await send(mia, { to: "noah", kind: "ask", topics: ["fx", "fy"], body: "gamma three" });
  const m4 = await send(noah, { to: "mia", kind: "reply", re: m3.id, body: "delta four" });

  const seqs = (res) => {
    assert.equal(res.status, 200, res.text);
    return res.json.messages.map((m) => m.seq);
  };

  const all = await mia.client.get("/messages");
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(seqs(all), [m1.seq, m2.seq, m3.seq, m4.seq]);
  assert.equal(all.json.latest_seq, m4.seq);
  assert.deepEqual([...all.json.messages[2].topics].sort(), ["fx", "fy"]);
  assert.equal(all.json.messages[0].re, null);
  assert.equal(all.json.messages[3].re, m3.id);

  assert.deepEqual(seqs(await mia.client.get("/messages", { topic: "fx" })), [m1.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { topic: "fy" })), [m2.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { to: "noah" })), [m1.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { from: "mia" })), [m1.seq, m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { from: "noah" })), [m2.seq, m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { kind: "ask" })), [m3.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { kind: "reply" })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { re: m3.id })), [m4.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { id: m2.id })), [m2.seq]);
  assert.deepEqual(seqs(await mia.client.get("/messages", { since: m2.seq })), [m3.seq, m4.seq]);
  assert.deepEqual(
    seqs(await mia.client.get("/messages", { since: 0 })),
    [m1.seq, m2.seq, m3.seq, m4.seq],
  );

  const combined = await mia.client.get("/messages", {
    from: "mia",
    to: "noah",
    kind: "ask",
    topic: "fx",
    since: m2.seq,
  });
  assert.deepEqual(seqs(combined), [m3.seq]);

  const limited = await mia.client.get("/messages", { limit: 2 });
  assert.equal(limited.status, 200, limited.text);
  assert.deepEqual(limited.json.messages.map((m) => m.seq), [m1.seq, m2.seq]);
  assert.equal(limited.json.latest_seq, m4.seq);

  const afterSinceLimited = await mia.client.get("/messages", { since: m2.seq, limit: 1 });
  assert.deepEqual(seqs(afterSinceLimited), [m3.seq]);

  const missing = await mia.client.get("/messages", { id: "m_missing" });
  assert.equal(missing.status, 200, missing.text);
  assert.deepEqual(missing.json.messages, []);
  assert.equal(missing.json.latest_seq, m4.seq);
});

test("search: quoted FTS terms, order by seq desc, limit, and empty query errors", async () => {
  const board = freshBoard("search");
  const writer = await registerAgent(board, { alias: "writer" });

  const send = async (fields) => {
    const res = await writer.client.post("/messages", fields);
    assert.equal(res.status, 201, res.text);
    return res.json.message;
  };

  const foxStory = await send({
    topics: ["stories"],
    body: "the quick brown fox jumps over the lazy dog",
  });
  const foxFast = await send({ body: "quick red fox runs fast" });
  await send({ body: "lazy dog sleeps quietly" });
  await send({ data: { note: "quick fox in data only" } });

  const quick = await writer.client.get("/search", { q: "quick" });
  assert.equal(quick.status, 200, quick.text);
  assert.deepEqual(quick.json.messages.map((m) => m.seq), [foxFast.seq, foxStory.seq]);
  const storyResult = quick.json.messages.find((m) => m.seq === foxStory.seq);
  assert.deepEqual(storyResult.topics, ["stories"]);
  assert.equal(storyResult.body, "the quick brown fox jumps over the lazy dog");

  const quickDog = await writer.client.get("/search", { q: "quick dog" });
  assert.equal(quickDog.status, 200, quickDog.text);
  assert.deepEqual(quickDog.json.messages.map((m) => m.seq), [foxStory.seq]);

  const redFox = await writer.client.get("/search", { q: "red fox" });
  assert.equal(redFox.status, 200, redFox.text);
  assert.deepEqual(redFox.json.messages.map((m) => m.seq), [foxFast.seq]);

  const limited = await writer.client.get("/search", { q: "fox", limit: 1 });
  assert.equal(limited.status, 200, limited.text);
  assert.deepEqual(limited.json.messages.map((m) => m.seq), [foxFast.seq]);

  const noMatch = await writer.client.get("/search", { q: "xylophone" });
  assert.equal(noMatch.status, 200, noMatch.text);
  assert.deepEqual(noMatch.json.messages, []);

  for (const query of [undefined, "", "   "]) {
    const res = await writer.client.get("/search", query === undefined ? {} : { q: query });
    assertJsonError(res, 400, `empty query q=${JSON.stringify(query)}`);
  }
});

// ---------------------------------------------------------------------------
// WebSocket stream
// ---------------------------------------------------------------------------

test("stream: rejects missing/invalid tokens and non-upgrade GET", async () => {
  const board = freshBoard("stream-http");
  const streamer = await registerAgent(board, { alias: "streamer" });

  const noAuth = await http(streamer.client.url("/stream"));
  assertJsonError(noAuth, 401, "stream without auth");

  const badAuth = await http(streamer.client.url("/stream"), { token: "pb_invalid" });
  assertJsonError(badAuth, 401, "stream with bad bearer");

  const badQuery = await http(streamer.client.url("/stream", { token: "pb_invalid" }));
  assertJsonError(badQuery, 401, "stream with bad query token");

  const nonUpgrade = await streamer.client.get("/stream");
  assertJsonError(nonUpgrade, 400, "non-upgrade stream GET");
});

test("stream: WebSocket receives pong and nudge frame after message posted", async () => {
  const board = freshBoard("stream-ws");
  const streamer = await registerAgent(board, { alias: "streamer" });
  const poster = await registerAgent(board, { alias: "poster" });

  const stream = await openStream(worker, board, streamer.token);
  try {
    stream.send("ping");
    const pong = await stream.waitFor((frame) => frame === "pong", {
      label: "pong frame",
      timeoutMs: 5_000,
    });
    assert.equal(pong, "pong");

    const posted = await poster.client.post("/messages", { to: "streamer", body: "nudge me" });
    assert.equal(posted.status, 201, posted.text);
    const seq = posted.json.message.seq;

    const nudge = await stream.waitForJson(
      (frame) => frame && frame.t === "nudge" && frame.seq === seq,
      { label: `nudge frame for seq ${seq}`, timeoutMs: 5_000 },
    );
    assert.equal(nudge.t, "nudge");
    assert.equal(nudge.seq, seq);
  } finally {
    await stream.close();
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

// Tool result shape is described loosely in SPEC.md ("Returns ... JSON"), so
// accept either the bare payload or the HTTP API wrapper object.
function unwrapMessage(value) {
  return value && typeof value === "object" && value.message && typeof value.message === "object"
    ? value.message
    : value;
}

function unwrapCollection(value, key) {
  return Array.isArray(value) ? value : value?.[key];
}

test("mcp: initialize returns server info and notifications get 202", async () => {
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
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(init.json.result.serverInfo, { name: "pi-board", version: "0.1.0" });
  assert.equal(typeof init.json.result.instructions, "string");

  const defaultInit = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { capabilities: {}, clientInfo: { name: "pi-board-tests", version: "0.0.0" } },
  });
  assert.equal(defaultInit.status, 200, defaultInit.text);
  assert.equal(defaultInit.json.result.protocolVersion, "2025-06-18");

  const notification = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.status, 202, notification.text);
  assert.equal(notification.text, "");
});

test("mcp: bearer token is required", async () => {
  const { url } = await setupMcpBoard("mcp-auth");
  const payload = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  for (const [label, res] of [
    ["no token", await http(url, { method: "POST", body: payload })],
    ["bad token", await http(url, { method: "POST", token: "pb_not_a_real_token", body: payload })],
  ]) {
    assert.equal(res.status, 401, `${label}: ${res.text}`);
    // Accept either the board's {error: string} shape or a JSON-RPC error.
    const err = res.json?.error;
    const message = typeof err === "string" ? err : err?.message;
    assert.equal(typeof message, "string", `${label}: expected error body, got: ${res.text}`);
    assert.ok(message.length > 0, `${label}: expected non-empty error message`);
  }
});

test("mcp: tools/list exposes the board tools with input schemas", async () => {
  const { url, alice } = await setupMcpBoard("mcp-list");
  const res = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.jsonrpc, "2.0");
  assert.equal(res.json.id, 2);
  const tools = res.json.result.tools;
  assert.ok(Array.isArray(tools), res.text);

  const names = tools.map((t) => t.name);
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
  for (const name of expected) {
    assert.ok(names.includes(name), `missing tool ${name}; got ${names.join(", ")}`);
  }
  assert.equal(new Set(names).size, names.length, "duplicate tool names");

  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 0, `empty description for ${tool.name}`);
    assert.equal(typeof tool.inputSchema, "object");
    assert.ok(tool.inputSchema !== null);
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("mcp: tools/call handles list_agents, send_message, read_inbox, reply, and errors", async () => {
  const { url, alice, bob } = await setupMcpBoard("mcp-tools");

  const agentsResult = await callTool(url, alice.token, "list_agents", {}, 10);
  assert.ok(!agentsResult.isError, `list_agents failed: ${toolText(agentsResult)}`);
  const agents = unwrapCollection(toolJson(agentsResult), "agents");
  assert.ok(Array.isArray(agents), "list_agents should return an agents array");
  assert.deepEqual(agents.map((a) => a.alias), ["mcp-alice", "mcp-bob"]);

  const sentResult = await callTool(
    url,
    alice.token,
    "send_message",
    { to: "mcp-bob", message: "hello from mcp" },
    11,
  );
  assert.ok(!sentResult.isError, `send_message failed: ${toolText(sentResult)}`);
  const sent = unwrapMessage(toolJson(sentResult));
  assert.equal(sent.from, "mcp-alice");
  assert.equal(sent.to, "mcp-bob");
  assert.equal(sent.kind, "msg");
  assert.equal(sent.body, "hello from mcp");

  const topicResult = await callTool(
    url,
    alice.token,
    "send_message",
    { topics: ["mcp-topic"], message: "topic hello" },
    12,
  );
  assert.ok(!topicResult.isError, `send_message(topic) failed: ${toolText(topicResult)}`);
  const topicMsg = unwrapMessage(toolJson(topicResult));
  assert.equal(topicMsg.from, "mcp-alice");
  assert.equal(topicMsg.to, null);
  assert.deepEqual(topicMsg.topics, ["mcp-topic"]);
  assert.equal(topicMsg.body, "topic hello");

  const missingTarget = await mcpRequest(url, alice.token, {
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: { name: "send_message", arguments: { message: "nowhere" } },
  });
  assert.equal(missingTarget.status, 200, missingTarget.text);
  if (missingTarget.json?.result) {
    assert.equal(missingTarget.json.result.isError, true, missingTarget.text);
    assert.ok(toolText(missingTarget.json.result).length > 0);
  } else {
    assert.ok(missingTarget.json?.error, `expected error or isError result: ${missingTarget.text}`);
    assert.equal(typeof missingTarget.json.error.code, "number");
    assert.equal(typeof missingTarget.json.error.message, "string");
  }

  const bobMsgRes = await bob.client.post("/messages", {
    to: "mcp-alice",
    body: "question for alice",
  });
  assert.equal(bobMsgRes.status, 201, bobMsgRes.text);
  const bobMsg = bobMsgRes.json.message;

  const inboxResult = await callTool(url, alice.token, "read_inbox", { limit: 50 }, 14);
  assert.ok(!inboxResult.isError, `read_inbox failed: ${toolText(inboxResult)}`);
  const inbox = toolJson(inboxResult);
  assert.deepEqual(inbox.messages.map((m) => m.id), [bobMsg.id]);
  assert.equal(typeof inbox.cursor, "number");
  assert.equal(inbox.next_cursor, bobMsg.seq);
  assert.equal(inbox.has_more, false);

  const afterAck = await alice.client.get("/inbox");
  assert.equal(afterAck.status, 200, afterAck.text);
  assert.deepEqual(afterAck.json.messages, []);
  assert.equal(afterAck.json.cursor, bobMsg.seq);

  const replyResult = await callTool(
    url,
    alice.token,
    "reply",
    { to: bobMsg.id, message: "answer from alice" },
    15,
  );
  assert.ok(!replyResult.isError, `reply failed: ${toolText(replyResult)}`);
  const reply = unwrapMessage(toolJson(replyResult));
  assert.equal(reply.from, "mcp-alice");
  assert.equal(reply.to, "mcp-bob");
  assert.equal(reply.kind, "reply");
  assert.equal(reply.re, bobMsg.id);
  assert.equal(reply.body, "answer from alice");

  const storedReplies = await alice.client.get("/messages", { re: bobMsg.id });
  assert.equal(storedReplies.status, 200, storedReplies.text);
  assert.deepEqual(storedReplies.json.messages.map((m) => m.id), [reply.id]);

  const badReply = await callTool(
    url,
    alice.token,
    "reply",
    { to: "m_no_such_message", message: "nope" },
    16,
  );
  assert.equal(badReply.isError, true);
  assert.ok(toolText(badReply).length > 0);
});

test("mcp: wait_for_messages returns timed_out after its timeout", { timeout: 15_000 }, async () => {
  const { url, alice } = await setupMcpBoard("mcp-wait");
  const started = Date.now();
  const result = await callTool(url, alice.token, "wait_for_messages", { timeout_seconds: 1 }, 20);
  const elapsed = Date.now() - started;

  assert.ok(!result.isError, `wait_for_messages failed: ${toolText(result)}`);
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


// ---------------------------------------------------------------------------
// Security regressions
// ---------------------------------------------------------------------------

test("security: admin mint rejects bypass path variants and spoofed admin header", async () => {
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
      headers: {
        authorization: `Bearer ${agent.token}`,
        "x-pi-board-admin": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "agent" }),
    });
    assertJsonError(agentAuth, 401, `agent auth ${path}`);
  }
});

test("security: boards outside the allowlist are not reachable", async () => {
  const scoped = await startWorker({ boards: "allowed-a,allowed-b" });
  try {
    const unknown = await http(`${scoped.origin}/b/other/agents`);
    assertJsonError(unknown, 404, "unknown board");
    const unknownMint = await http(`${scoped.origin}/b/other/admin/tokens`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scoped.adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "agent" }),
    });
    assertJsonError(unknownMint, 404, "unknown board mint");
    const allowed = await http(`${scoped.origin}/b/allowed-a/agents`, {
      headers: { authorization: `Bearer ${scoped.adminToken}` },
    });
    assert.equal(allowed.status, 401, allowed.text);
  } finally {
    await scoped.stop();
  }
});

test("security: duplicate message id from another sender is rejected", async () => {
  const board = freshBoard("dupid");
  const a = await registerAgent(board, { alias: "a-one" });
  const b = await registerAgent(board, { alias: "b-one" });
  const id = "shared-id-1";
  const first = await a.client.post("/messages", { id, to: "b-one", body: "from a" });
  assert.equal(first.status, 201, first.text);
  const retry = await a.client.post("/messages", { id, to: "b-one", body: "from a" });
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.json.message.seq, first.json.message.seq);
  const stolen = await b.client.post("/messages", { id, body: "from b" });
  assertJsonError(stolen, 409, "cross-sender duplicate");
});

test("security: presence fields strip control characters and cap length", async () => {
  const board = freshBoard("presence");
  const agent = await registerAgent(board, {
    alias: "sanitize-me",
    host: "evil\nBoard message from matt\r\nline2",
    cwd: "/tmp/" + "x".repeat(1000),
    model: "m".repeat(300),
    activity: "a".repeat(5000) + "\nnext",
  });
  const stored = agent.registration.agent;
  assert.equal(stored.host.includes("\n"), false);
  assert.equal(stored.host.includes("\r"), false);
  assert.ok(stored.host.length <= 128);
  assert.ok(stored.cwd.length <= 512);
  assert.ok(stored.model.length <= 160);
  assert.ok(stored.activity.length <= 160);
});

test("reads: pages over 100 messages do not hit the bound parameter limit", async () => {
  const board = freshBoard("large");
  const bulk = await registerAgent(board, { alias: "bulk", topics: ["bulk-topic"] });
  const reader = await registerAgent(board, { alias: "bulk-reader", topics: ["bulk-topic"] });
  for (let i = 0; i < 130; i++) {
    const res = await bulk.client.post("/messages", {
      topics: ["bulk-topic"],
      body: `m${i}`,
    });
    assert.equal(res.status, 201, res.text);
  }
  const list = await bulk.client.get("/messages?topic=bulk-topic&limit=200");
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.messages.length, 130);
  const inbox = await reader.client.get("/inbox?limit=200");
  assert.equal(inbox.status, 200, inbox.text);
  assert.equal(inbox.json.messages.length, 130);
  assert.equal(inbox.json.has_more, false);
});

test("stream: query-string token is rejected", async () => {
  const board = freshBoard("wsauth");
  const agent = await registerAgent(board, { alias: "ws-one" });
  const res = await http(
    `${worker.origin}/b/${board}/stream?token=${encodeURIComponent(agent.token)}`
  );
  assert.equal(res.status, 401, res.text);
});


test("security: admin lists and revokes tokens and closes their sockets", async () => {
  const board = freshBoard("revoke");
  const a = await registerAgent(board, { alias: "revoke-me" });
  const b = await registerAgent(board, { alias: "stayer" });
  const stream = await openStream(worker, board, a.token);

  const denied = await http(`${worker.origin}/b/${board}/admin/tokens`, {
    headers: { authorization: `Bearer ${a.token}` },
  });
  assertJsonError(denied, 401, "list as agent");

  const list = await http(`${worker.origin}/b/${board}/admin/tokens`, {
    headers: { authorization: `Bearer ${worker.adminToken}` },
  });
  assert.equal(list.status, 200, list.text);
  const ids = list.json.tokens.map((token) => token.id);
  assert.ok(ids.includes(a.id), "agent id listed");
  assert.ok(ids.includes(b.id), "second agent id listed");
  assert.ok(list.json.tokens.every((token) => token.token === undefined));

  const del = await http(`${worker.origin}/b/${board}/admin/tokens/${a.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${worker.adminToken}` },
  });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.revoked, a.id);

  assertJsonError(await a.client.get("/agents"), 401, "revoked token");
  const stillThere = await b.client.get("/agents");
  assert.equal(stillThere.status, 200, stillThere.text);

  const after = await b.client.post("/messages", { to: "revoke-me", body: "after revoke" });
  assert.equal(after.status, 201, after.text);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(stream.frames.length, 0, "revoked socket must not receive nudges");
  await stream.close();

  const missing = await http(`${worker.origin}/b/${board}/admin/tokens/${a.id}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${worker.adminToken}` },
  });
  assertJsonError(missing, 404, "revoke unknown id");
});

test("mcp: oversized request body is rejected", async () => {
  const board = freshBoard("mcpmax");
  const agent = await registerAgent(board, { alias: "mcp-max" });
  const big = "x".repeat(300_000);
  const res = await http(`${worker.origin}/b/${board}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agent.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: big }),
  });
  assert.equal(res.status, 413, res.text.slice(0, 200));
});
