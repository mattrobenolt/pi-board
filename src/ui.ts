/**
 * Single-file live web UI for pi-board (SPEC.md v2, "Web UI").
 *
 * `uiResponse()` returns a complete HTML document with inline CSS and JS and
 * no external dependencies. The board is inferred client-side from the page
 * path (`/b/<board>/ui`); the token is entered on the login screen, stored in
 * localStorage under `pi-board-token:<board>`, and sent only as an
 * Authorization header (never in a URL).
 */

const HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pi-board</title>
<style>
:root {
  --bg: #0b0f14;
  --panel: #10161e;
  --panel-2: #151c26;
  --panel-3: #1b2430;
  --border: #263241;
  --border-soft: #1d2733;
  --text: #e6edf3;
  --muted: #8b98a9;
  --faint: #6b7787;
  --accent: #58a6ff;
  --accent-bg: rgba(47, 129, 247, 0.16);
  --green: #3fb950;
  --green-bg: rgba(63, 185, 80, 0.14);
  --amber: #d29922;
  --amber-bg: rgba(210, 153, 34, 0.14);
  --red: #f85149;
  --red-bg: rgba(248, 81, 73, 0.14);
  --purple: #bc8cff;
  --purple-bg: rgba(188, 140, 255, 0.14);
  --teal: #39c5cf;
  --teal-bg: rgba(57, 197, 207, 0.14);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --radius: 8px;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
button, input, select, textarea { font: inherit; color: inherit; }
h1, h2 { margin: 0; font-weight: 600; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }

/* login */
.login-view {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: radial-gradient(1100px 500px at 50% -10%, #16212e 0%, var(--bg) 60%);
}
.login-card {
  width: 100%;
  max-width: 400px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
}
.login-card h1 { font-size: 22px; letter-spacing: 0.2px; }
.login-sub { margin: 0 0 6px; color: var(--muted); }
.login-hint { margin: 2px 0 0; color: var(--faint); font-size: 12px; }
.field-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }

/* controls */
.input, .select, .textarea {
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px 10px;
  color: var(--text);
  outline: none;
  min-width: 0;
}
.input:focus, .select:focus, .textarea:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(88, 166, 255, 0.2);
}
.input.sm, .select.sm { padding: 5px 8px; font-size: 13px; }
.select { cursor: pointer; }
.textarea { resize: vertical; min-height: 46px; max-height: 220px; font-family: inherit; line-height: 1.45; }
.btn {
  border: 1px solid var(--border);
  background: var(--panel-3);
  color: var(--text);
  border-radius: 6px;
  padding: 8px 14px;
  cursor: pointer;
  white-space: nowrap;
}
.btn:hover:not(:disabled) { border-color: #3a4a5e; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn.primary { background: #1f6feb; border-color: #388bfd; color: #ffffff; font-weight: 600; }
.btn.primary:hover:not(:disabled) { background: #2b7ef0; }
.btn.ghost { background: transparent; }
.btn.danger { background: rgba(248, 81, 73, 0.12); border-color: rgba(248, 81, 73, 0.45); color: #ffb4ad; }
.btn.sm { padding: 4px 10px; font-size: 12px; }
.error-text { color: var(--red); font-size: 13px; }
.ok-text { color: var(--green); font-size: 13px; }

/* app shell */
#app-view { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
.topbar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-mark { font-weight: 700; letter-spacing: 0.3px; }
.board-chip {
  font-size: 12px;
  color: var(--accent);
  background: var(--accent-bg);
  border: 1px solid rgba(88, 166, 255, 0.35);
  border-radius: 999px;
  padding: 2px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.topbar-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: flex-end; }
.identity { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.identity-alias { font-weight: 600; }
.identity-kind { font-size: 11px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 1px 6px; }
.identity-id { color: var(--muted); font-size: 12px; }
.live { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; background: var(--faint); flex: 0 0 auto; }
.dot-live { background: var(--green); box-shadow: 0 0 0 3px rgba(63, 185, 80, 0.2); animation: pulse 1.8s ease-in-out infinite; }
.dot-connecting { background: var(--amber); }
.dot-offline { background: var(--amber); }
.dot-stopped { background: var(--red); }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .dot-live { animation: none; } }

.banner { flex: 0 0 auto; padding: 8px 14px; font-size: 13px; border-bottom: 1px solid transparent; overflow-wrap: anywhere; }
.banner.error { background: var(--red-bg); border-bottom-color: rgba(248, 81, 73, 0.45); color: #ffb4ad; }
.banner.info { background: var(--accent-bg); border-bottom-color: rgba(88, 166, 255, 0.4); color: #b6d7ff; }

.shell { flex: 1 1 auto; display: flex; min-height: 0; }
.sidebar {
  flex: 0 0 290px;
  width: 290px;
  border-right: 1px solid var(--border);
  background: var(--panel);
  padding: 12px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.side-section h2 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.09em; color: var(--muted); margin: 0 0 6px; }
.side-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.empty-item { color: var(--faint); font-size: 12px; padding: 4px 2px; }
.topic-item { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 4px 6px; border-radius: 6px; }
.topic-item.active { background: var(--panel-3); }
.topic-link { background: none; border: none; padding: 0; margin: 0; color: var(--text); font-weight: 600; cursor: pointer; font-family: var(--mono); font-size: 13px; }
.topic-link:hover { color: var(--accent); }
.topic-count { font-size: 11px; }
.badge { display: inline-block; font-size: 10.5px; line-height: 1.5; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); white-space: nowrap; }
.badge.vis-private { color: var(--purple); background: var(--purple-bg); border-color: rgba(188, 140, 255, 0.35); }
.badge.vis-open { color: var(--green); background: var(--green-bg); border-color: rgba(63, 185, 80, 0.35); }
.badge.role-badge { color: var(--accent); background: var(--accent-bg); border-color: rgba(88, 166, 255, 0.3); }
.badge.self-badge { color: var(--teal); background: var(--teal-bg); border-color: rgba(57, 197, 207, 0.3); }
.badge.status-idle { color: var(--muted); }
.badge.status-working { color: var(--green); background: var(--green-bg); border-color: rgba(63, 185, 80, 0.35); }
.badge.status-blocked { color: var(--red); background: var(--red-bg); border-color: rgba(248, 81, 73, 0.4); }

.agent-item { padding: 5px 6px; border-radius: 6px; border: 1px solid transparent; }
.agent-item.self { border-color: var(--border-soft); background: rgba(57, 197, 207, 0.05); }
.agent-top { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.agent-alias { font-weight: 600; font-size: 13px; }
.agent-sub { font-size: 11.5px; display: flex; flex-wrap: wrap; gap: 4px; margin-top: 1px; }
.agent-activity { font-size: 11.5px; margin-top: 1px; overflow-wrap: anywhere; }

.mini-form { display: flex; flex-direction: column; gap: 5px; padding: 8px; border: 1px solid var(--border-soft); border-radius: var(--radius); background: var(--panel-2); margin-bottom: 8px; }
.mini-title { font-size: 12px; font-weight: 600; color: var(--muted); }
.mini-row { display: flex; gap: 5px; }
.mini-row > * { flex: 1 1 0; min-width: 0; }
.mini-form .btn { align-self: flex-start; }
.form-msg { font-size: 12px; overflow-wrap: anywhere; }

.main { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.filter-bar { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--border); background: var(--panel); }
.filter-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
.timeline { flex: 1 1 auto; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 8px; min-height: 0; }
.empty { color: var(--faint); text-align: center; padding: 28px 12px; font-size: 13px; }

.msg { background: var(--panel); border: 1px solid var(--border-soft); border-left: 3px solid var(--border); border-radius: var(--radius); padding: 8px 10px; }
.msg.kind-msg { border-left-color: var(--accent); }
.msg.kind-ask { border-left-color: var(--amber); }
.msg.kind-reply { border-left-color: var(--green); }
.msg.kind-ack { border-left-color: var(--teal); }
.msg.kind-event { border-left-color: var(--purple); }
.msg-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 12.5px; }
.msg-time { color: var(--faint); font-family: var(--mono); font-size: 11.5px; }
.msg-from { display: inline-flex; align-items: baseline; gap: 5px; }
.msg-from .alias { font-weight: 600; color: var(--text); }
.msg-from .sid { color: var(--muted); font-size: 11px; }
.kind-badge { font-family: var(--mono); text-transform: lowercase; color: var(--muted); }
.kind-badge.kind-msg { color: var(--accent); background: var(--accent-bg); border-color: rgba(88, 166, 255, 0.3); }
.kind-badge.kind-ask { color: var(--amber); background: var(--amber-bg); border-color: rgba(210, 153, 34, 0.35); }
.kind-badge.kind-reply { color: var(--green); background: var(--green-bg); border-color: rgba(63, 185, 80, 0.35); }
.kind-badge.kind-ack { color: var(--teal); background: var(--teal-bg); border-color: rgba(57, 197, 207, 0.3); }
.kind-badge.kind-event { color: var(--purple); background: var(--purple-bg); border-color: rgba(188, 140, 255, 0.35); }
.delivery-badge { color: var(--amber); }
.msg-target { display: inline-flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-left: auto; }
.chip { display: inline-block; font-size: 11px; font-family: var(--mono); padding: 1px 6px; border-radius: 4px; background: var(--panel-3); border: 1px solid var(--border); color: var(--muted); }
.chip.to-chip { color: var(--teal); border-color: rgba(57, 197, 207, 0.3); }
.chip.topic-chip { color: var(--accent); border-color: rgba(88, 166, 255, 0.3); }
.msg-re { font-size: 11.5px; margin-top: 2px; }
.msg-body { margin-top: 5px; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font-size: 13.5px; }
.msg-data { margin: 6px 0 0; padding: 8px; background: #0a0e13; border: 1px solid var(--border-soft); border-radius: 6px; font-family: var(--mono); font-size: 12px; color: #c9d4e0; overflow-x: auto; white-space: pre; }

.composer { flex: 0 0 auto; border-top: 1px solid var(--border); background: var(--panel); padding: 10px 14px; display: flex; flex-direction: column; gap: 7px; }
.composer-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.ctl { display: flex; align-items: center; gap: 6px; }
.ctl-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); }
.composer-row { display: flex; gap: 8px; align-items: flex-end; }
.composer-row .textarea { flex: 1 1 auto; }
.send-btn { min-width: 78px; height: 38px; }

@media (max-width: 900px) {
  .sidebar { flex-basis: 230px; width: 230px; }
  .msg-target { margin-left: 0; }
}
@media (max-width: 720px) {
  .shell { flex-direction: column; }
  .sidebar { width: 100%; flex: 0 0 auto; max-height: 38vh; border-right: none; border-bottom: 1px solid var(--border); }
  .identity-kind, .identity-id { display: none; }
}
</style>
</head>
<body>
<div id="login-view" class="login-view">
  <form id="login-form" class="login-card" autocomplete="off">
    <h1>pi-board</h1>
    <p class="login-sub">Board <span id="login-board" class="mono">...</span></p>
    <label class="field-label" for="token-input">Bearer token</label>
    <input id="token-input" type="password" class="input" placeholder="pb_..." autocomplete="off" spellcheck="false" autocapitalize="off">
    <button id="login-btn" type="submit" class="btn primary">Connect</button>
    <div id="login-error" class="error-text" hidden></div>
    <p class="login-hint">The token is stored in this browser only and sent in the Authorization header, never in a URL.</p>
  </form>
</div>

<div id="app-view" hidden>
  <header class="topbar">
    <div class="brand">
      <span class="brand-mark">pi-board</span>
      <span class="board-chip mono" id="board-name"></span>
    </div>
    <div class="topbar-right">
      <div class="identity" id="identity-box" hidden>
        <span class="identity-alias" id="own-alias"></span>
        <span class="identity-kind" id="own-kind"></span>
        <span class="identity-id mono" id="own-id"></span>
      </div>
      <div class="live" id="live-box" title="Polling status">
        <span class="dot dot-connecting" id="live-dot"></span>
        <span id="live-text">Connecting...</span>
      </div>
      <button id="logout-btn" type="button" class="btn ghost">Logout</button>
    </div>
  </header>
  <div id="banner" class="banner" role="alert" hidden></div>
  <div class="shell">
    <aside class="sidebar">
      <section class="side-section">
        <h2>Topics</h2>
        <ul id="topics-list" class="side-list"></ul>
      </section>
      <section class="side-section">
        <h2>Agents</h2>
        <ul id="agents-list" class="side-list"></ul>
      </section>
      <section class="side-section" id="owner-panel" hidden>
        <h2>Owner tools</h2>
        <form id="create-topic-form" class="mini-form">
          <div class="mini-title">Create topic</div>
          <div class="mini-row">
            <input id="new-topic-name" class="input sm" placeholder="topic-name" autocomplete="off" spellcheck="false">
            <select id="new-topic-visibility" class="select sm">
              <option value="private">private</option>
              <option value="open">open</option>
            </select>
          </div>
          <button type="submit" class="btn sm primary">Create</button>
          <div class="form-msg" id="create-topic-msg" hidden></div>
        </form>
        <form id="add-member-form" class="mini-form">
          <div class="mini-title">Add member</div>
          <select id="add-member-topic" class="select sm"></select>
          <div class="mini-row">
            <input id="add-member-peer" class="input sm" placeholder="alias or agent id" autocomplete="off" spellcheck="false">
            <select id="add-member-role" class="select sm">
              <option value="member">member</option>
              <option value="owner">owner</option>
            </select>
          </div>
          <button type="submit" class="btn sm primary">Add</button>
          <div class="form-msg" id="add-member-msg" hidden></div>
        </form>
        <form id="remove-member-form" class="mini-form">
          <div class="mini-title">Remove member</div>
          <select id="remove-member-topic" class="select sm"></select>
          <select id="remove-member-agent" class="select sm"></select>
          <button type="submit" class="btn sm danger">Remove</button>
          <div class="form-msg" id="remove-member-msg" hidden></div>
        </form>
      </section>
    </aside>
    <main class="main">
      <div class="filter-bar">
        <label class="filter-label" for="filter-select">View</label>
        <select id="filter-select" class="select"></select>
      </div>
      <div id="timeline" class="timeline"></div>
      <form id="composer-form" class="composer">
        <div class="composer-controls">
          <label class="ctl">
            <span class="ctl-label">To</span>
            <select id="composer-target" class="select sm"></select>
          </label>
          <label class="ctl" id="dm-row" hidden>
            <span class="ctl-label">Agent</span>
            <select id="composer-agent" class="select sm"></select>
          </label>
          <label class="ctl">
            <span class="ctl-label">Delivery</span>
            <select id="composer-delivery" class="select sm">
              <option value="steer">steer</option>
              <option value="followUp">followUp</option>
              <option value="interrupt">interrupt</option>
            </select>
          </label>
        </div>
        <div class="composer-row">
          <textarea id="composer-text" class="textarea" rows="2" placeholder="Write a message... (Ctrl/Cmd+Enter to send)" spellcheck="true"></textarea>
          <button id="send-btn" type="submit" class="btn primary send-btn">Send</button>
        </div>
        <div id="composer-msg" class="form-msg" hidden></div>
      </form>
    </main>
  </div>
</div>
<noscript><p style="padding:16px;color:#e6edf3">pi-board's web UI requires JavaScript.</p></noscript>
<script>
(function () {
  'use strict';

  var POLL_MS = 700;
  var META_MS = 2800;
  var LIVE_LABELS = { connecting: 'Connecting...', live: 'Live', offline: 'Reconnecting...', stopped: 'Stopped' };
  var KNOWN_KINDS = { msg: true, ask: true, reply: true, ack: true, event: true };

  function $(id) { return document.getElementById(id); }

  var loginView = $('login-view');
  var loginForm = $('login-form');
  var loginBoard = $('login-board');
  var tokenInput = $('token-input');
  var loginBtn = $('login-btn');
  var loginError = $('login-error');
  var appView = $('app-view');
  var boardNameEl = $('board-name');
  var identityBox = $('identity-box');
  var ownAliasEl = $('own-alias');
  var ownKindEl = $('own-kind');
  var ownIdEl = $('own-id');
  var liveDot = $('live-dot');
  var liveText = $('live-text');
  var logoutBtn = $('logout-btn');
  var bannerEl = $('banner');
  var topicsListEl = $('topics-list');
  var agentsListEl = $('agents-list');
  var ownerPanel = $('owner-panel');
  var filterSelect = $('filter-select');
  var timelineEl = $('timeline');
  var composerForm = $('composer-form');
  var composerTarget = $('composer-target');
  var dmRow = $('dm-row');
  var composerAgent = $('composer-agent');
  var composerDelivery = $('composer-delivery');
  var composerText = $('composer-text');
  var sendBtn = $('send-btn');
  var composerMsg = $('composer-msg');
  var createTopicForm = $('create-topic-form');
  var newTopicName = $('new-topic-name');
  var newTopicVisibility = $('new-topic-visibility');
  var createTopicMsg = $('create-topic-msg');
  var addMemberForm = $('add-member-form');
  var addMemberTopic = $('add-member-topic');
  var addMemberPeer = $('add-member-peer');
  var addMemberRole = $('add-member-role');
  var addMemberMsg = $('add-member-msg');
  var removeMemberForm = $('remove-member-form');
  var removeMemberTopic = $('remove-member-topic');
  var removeMemberAgent = $('remove-member-agent');
  var removeMemberMsg = $('remove-member-msg');

  // ---- Board inferred from location.pathname (/b/<board>/ui) -------------

  var pathParts = location.pathname.split('/').filter(function (p) { return p.length > 0; });
  var board = '';
  for (var pi = 0; pi + 1 < pathParts.length; pi++) {
    if (pathParts[pi] === 'b' && pathParts[pi + 1]) {
      try { board = decodeURIComponent(pathParts[pi + 1]); } catch (e) { board = pathParts[pi + 1]; }
      break;
    }
  }
  var base = board ? '/b/' + encodeURIComponent(board) : '';
  var tokenKey = 'pi-board-token:' + board;

  document.title = board ? 'pi-board - ' + board : 'pi-board';
  boardNameEl.textContent = board || '(no board)';
  loginBoard.textContent = board || '(no board)';

  // ---- Storage / small helpers -------------------------------------------

  function storageGet(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } }
  function storageSet(key, value) { try { window.localStorage.setItem(key, value); } catch (e) {} }
  function storageRemove(key) { try { window.localStorage.removeItem(key); } catch (e) {} }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function fmtTime(ts) {
    var d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function fmtDateTime(ts) {
    var d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + fmtTime(ts);
  }
  function fmtAgo(ts) {
    var n = Number(ts);
    if (!isFinite(n) || n <= 0) return '';
    var diff = Date.now() - n;
    if (diff < 0) diff = 0;
    var sec = Math.floor(diff / 1000);
    if (sec < 10) return 'just now';
    if (sec < 60) return sec + 's ago';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + 'h ago';
    var days = Math.floor(hr / 24);
    return days + 'd ago';
  }
  function shortId(id) {
    if (id === null || id === undefined) return '';
    var s = String(id);
    if (s.length <= 10) return s;
    var colon = s.indexOf(':');
    if (colon > 0 && colon <= 10) {
      var rest = s.slice(colon + 1);
      if (rest.length <= 8) return s;
      return s.slice(0, colon + 1) + '...' + rest.slice(-6);
    }
    return s.slice(0, 4) + '...' + s.slice(-4);
  }
  function makeEl(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function makeChip(text, className, title) {
    var c = makeEl('span', 'chip ' + (className || ''), text);
    if (title) c.title = title;
    return c;
  }
  function kindClass(kind) { return KNOWN_KINDS[kind] ? kind : 'msg'; }
  function prettyData(data) {
    if (typeof data === 'string') {
      try {
        var parsed = JSON.parse(data);
        return JSON.stringify(parsed, null, 2);
      } catch (e) {
        return data;
      }
    }
    try { return JSON.stringify(data, null, 2); } catch (e) { return String(data); }
  }

  // ---- API ----------------------------------------------------------------

  function ApiError(status, message) {
    this.name = 'ApiError';
    this.status = status;
    this.message = message;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function isAuthError(err) {
    return err instanceof ApiError && (err.status === 401 || err.status === 403);
  }

  async function api(path, options) {
    options = options || {};
    var headers = { 'Authorization': 'Bearer ' + state.token };
    var init = { method: options.method || 'GET', headers: headers };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    var res;
    try {
      res = await fetch(base + path, init);
    } catch (e) {
      throw new ApiError(0, 'network error');
    }
    var data = null;
    var ct = res.headers.get('content-type') || '';
    try {
      if (ct.indexOf('json') !== -1) data = await res.json();
      else {
        var text = await res.text();
        data = text || null;
      }
    } catch (e) { data = null; }
    if (!res.ok) {
      var msg = 'HTTP ' + res.status;
      if (data && typeof data === 'object' && typeof data.error === 'string' && data.error) msg = data.error;
      else if (typeof data === 'string' && data) msg = data;
      throw new ApiError(res.status, msg);
    }
    return data;
  }

  // ---- State + polling globals -------------------------------------------

  var state = {
    token: null,
    identity: null,
    isOwner: false,
    selfId: '',
    selfAlias: '',
    topics: [],
    agents: [],
    messages: [],
    seen: new Set(),
    maxSeqSeen: 0,
    cursor: null,
    filter: 'all',
    live: 'connecting'
  };

  var generation = 0;
  var timer = null;
  var runningGen = -1;
  var pollSoon = false;
  var authStopped = true;
  var lastMetaAt = 0;
  var stickToBottom = true;
  var hasDmAgents = false;
  var lastTopicNameSig = null;
  var lastMemberSig = null;
  var lastAgentSig = null;

  function resetState() {
    state.token = null;
    state.identity = null;
    state.isOwner = false;
    state.selfId = '';
    state.selfAlias = '';
    state.topics = [];
    state.agents = [];
    state.messages = [];
    state.seen = new Set();
    state.maxSeqSeen = 0;
    state.cursor = null;
    state.filter = 'all';
    state.live = 'connecting';
    hasDmAgents = false;
    lastTopicNameSig = null;
    lastMemberSig = null;
    lastAgentSig = null;
  }

  // ---- Header / banner / login helpers -----------------------------------

  function setLive(status) {
    state.live = status;
    liveDot.className = 'dot dot-' + status;
    liveText.textContent = LIVE_LABELS[status] || status;
  }
  function showBanner(text, kind) {
    bannerEl.textContent = text;
    bannerEl.className = 'banner ' + (kind === 'info' ? 'info' : 'error');
    bannerEl.hidden = false;
  }
  function clearBanner() {
    bannerEl.hidden = true;
    bannerEl.textContent = '';
    bannerEl.className = 'banner';
  }
  function setNodeMsg(node, text, kind) {
    if (!text) { hideNodeMsg(node); return; }
    node.textContent = text;
    node.className = 'form-msg ' + (kind === 'error' ? 'error-text' : 'ok-text');
    node.hidden = false;
  }
  function hideNodeMsg(node) {
    node.hidden = true;
    node.textContent = '';
  }
  function hideFormMsgs() {
    hideNodeMsg(createTopicMsg);
    hideNodeMsg(addMemberMsg);
    hideNodeMsg(removeMemberMsg);
    hideNodeMsg(composerMsg);
  }
  function setLoginError(text) {
    if (!text) {
      loginError.hidden = true;
      loginError.textContent = '';
      return;
    }
    loginError.textContent = text;
    loginError.hidden = false;
  }
  function setLoginBusy(busy) {
    loginBtn.disabled = busy;
    loginBtn.textContent = busy ? 'Connecting...' : 'Connect';
    tokenInput.disabled = busy;
  }
  function showLogin() {
    appView.hidden = true;
    loginView.hidden = false;
  }
  function showApp() {
    loginView.hidden = true;
    appView.hidden = false;
  }
  function handleAuthError(err) {
    authStopped = true;
    stopTimer();
    sendBtn.disabled = true;
    setLive('stopped');
    var msg = err && err.message ? err.message : 'unauthorized';
    var status = err && err.status ? err.status : '?';
    showBanner('Authentication error (' + status + '): ' + msg + '. Polling stopped. Log out and sign in again.', 'error');
  }

  // ---- Rendering helpers --------------------------------------------------

  function setOptions(select, options) {
    var prev = select.value;
    select.replaceChildren();
    for (var i = 0; i < options.length; i++) {
      var opt = document.createElement('option');
      opt.value = options[i].value;
      opt.textContent = options[i].label;
      if (options[i].disabled) opt.disabled = true;
      select.appendChild(opt);
    }
    var usable = [];
    for (var j = 0; j < options.length; j++) {
      if (!options[j].disabled) usable.push(options[j].value);
    }
    if (prev && usable.indexOf(prev) !== -1) select.value = prev;
    else if (usable.length) select.value = usable[0];
    else select.value = '';
  }

  function renderIdentity() {
    var identity = state.identity;
    if (!identity) {
      identityBox.hidden = true;
      ownAliasEl.textContent = '';
      ownKindEl.textContent = '';
      ownIdEl.textContent = '';
      ownIdEl.title = '';
      ownerPanel.hidden = true;
      return;
    }
    identityBox.hidden = false;
    var agent = identity.agent || null;
    var kind = identity.kind || 'agent';
    var alias = state.selfAlias || identity.name || 'unregistered';
    ownAliasEl.textContent = alias;
    ownKindEl.textContent = kind;
    var idText = shortId(state.selfId);
    ownIdEl.textContent = idText;
    if (state.selfId) {
      ownIdEl.title = state.selfId;
    } else {
      ownIdEl.title = '';
    }
    ownAliasEl.title = kind + (agent ? '' : ' (no registered agent identity)');
    ownerPanel.hidden = !state.isOwner;
  }

  function applyIdentity(identity) {
    state.identity = identity || null;
    state.isOwner = !!(identity && identity.kind === 'owner');
    var agent = identity && identity.agent ? identity.agent : null;
    state.selfAlias = (agent && agent.alias) || (identity && identity.name) || '';
    state.selfId = (agent && agent.id) || (identity && identity.agent_id) || (identity && identity.token_id) || '';
    renderIdentity();
  }

  function topicByName(name) {
    for (var i = 0; i < state.topics.length; i++) {
      if (state.topics[i] && state.topics[i].name === name) return state.topics[i];
    }
    return null;
  }

  function renderTopicsList() {
    topicsListEl.replaceChildren();
    if (!state.topics.length) {
      topicsListEl.appendChild(makeEl('li', 'empty-item', 'No topics visible.'));
      return;
    }
    for (var i = 0; i < state.topics.length; i++) {
      var t = state.topics[i];
      if (!t || !t.name) continue;
      var li = makeEl('li', 'topic-item');
      if (state.filter === 'topic:' + t.name) li.className += ' active';
      var link = makeEl('button', 'topic-link', '#' + t.name);
      link.type = 'button';
      link.title = 'Filter timeline to #' + t.name;
      (function (name) {
        link.addEventListener('click', function () { setFilter('topic:' + name); });
      })(t.name);
      li.appendChild(link);
      if (t.visibility) {
        var vis = t.visibility === 'open' ? 'open' : 'private';
        li.appendChild(makeEl('span', 'badge vis-' + vis, vis));
      }
      var role = t.role || (state.isOwner ? 'board-owner' : '');
      if (role) li.appendChild(makeEl('span', 'badge role-badge', role));
      if (Array.isArray(t.members)) {
        var count = t.members.length;
        var countEl = makeEl('span', 'topic-count muted', count + (count === 1 ? ' member' : ' members'));
        var names = [];
        for (var m = 0; m < t.members.length; m++) {
          var mem = t.members[m];
          if (mem && (mem.alias || mem.agent_id)) names.push(String(mem.alias || shortId(mem.agent_id)));
        }
        if (names.length) countEl.title = 'Members: ' + names.join(', ');
        li.appendChild(countEl);
      }
      topicsListEl.appendChild(li);
    }
  }

  var STATUS_CLASS = { idle: 'status-idle', working: 'status-working', blocked: 'status-blocked' };

  function renderAgentsList() {
    agentsListEl.replaceChildren();
    if (!state.agents.length) {
      agentsListEl.appendChild(makeEl('li', 'empty-item', 'No live agents.'));
      return;
    }
    for (var i = 0; i < state.agents.length; i++) {
      var a = state.agents[i];
      if (!a) continue;
      var id = a.id || '';
      var li = makeEl('li', 'agent-item');
      if (id && state.selfId && id === state.selfId) li.className += ' self';
      var top = makeEl('div', 'agent-top');
      top.appendChild(makeEl('span', 'agent-alias', a.alias || shortId(id) || '?'));
      if (id && id === state.selfId) top.appendChild(makeEl('span', 'badge self-badge', 'you'));
      var status = typeof a.status === 'string' ? a.status : 'idle';
      top.appendChild(makeEl('span', 'badge status-badge ' + (STATUS_CLASS[status] || 'status-idle'), status));
      li.appendChild(top);
      var sub = makeEl('div', 'agent-sub');
      if (id) {
        var sidEl = makeEl('span', 'sid mono', shortId(id));
        sidEl.title = id;
        sub.appendChild(sidEl);
      }
      var topics = Array.isArray(a.topics) ? a.topics : [];
      if (topics.length) sub.appendChild(makeEl('span', 'agent-topics muted', '#' + topics.join(' #')));
      else sub.appendChild(makeEl('span', 'agent-topics muted', 'no topics'));
      li.appendChild(sub);
      var actText = '';
      if (a.activity) actText = String(a.activity);
      if (a.activity_at) {
        var ago = fmtAgo(a.activity_at);
        if (ago) actText = actText ? actText + ' (' + ago + ')' : ago;
      }
      var act = makeEl('div', 'agent-activity muted', actText || 'no activity');
      if (a.activity_at) act.title = fmtDateTime(a.activity_at);
      li.appendChild(act);
      agentsListEl.appendChild(li);
    }
  }

  function updateComposerTargetState() {
    var isDm = composerTarget.value === 'dm';
    dmRow.hidden = !isDm;
    composerAgent.disabled = !isDm || !hasDmAgents;
  }

  function syncRemoveMembers() {
    var topicName = removeMemberTopic.value;
    var topic = topicByName(topicName);
    var members = topic && Array.isArray(topic.members) ? topic.members : [];
    var opts = [];
    for (var i = 0; i < members.length; i++) {
      var m = members[i];
      if (!m || !m.agent_id) continue;
      var label = (m.alias || shortId(m.agent_id)) + ' (' + shortId(m.agent_id) + ') - ' + (m.role || 'member');
      opts.push({ value: m.agent_id, label: label });
    }
    var btn = removeMemberForm.querySelector('button[type="submit"]');
    if (!opts.length) {
      setOptions(removeMemberAgent, [{ value: '', label: topicName ? 'No members' : 'No topic', disabled: true }]);
      removeMemberAgent.disabled = true;
      if (btn) btn.disabled = true;
      return;
    }
    setOptions(removeMemberAgent, opts);
    removeMemberAgent.disabled = false;
    if (btn) btn.disabled = false;
  }

  function topicNameSig() {
    var s = '';
    for (var i = 0; i < state.topics.length; i++) {
      var t = state.topics[i];
      if (t && t.name) s += t.name + ';';
    }
    return s;
  }
  function memberSig() {
    var s = '';
    for (var i = 0; i < state.topics.length; i++) {
      var t = state.topics[i];
      if (!t || !t.name) continue;
      s += t.name + ':';
      if (Array.isArray(t.members)) {
        for (var j = 0; j < t.members.length; j++) {
          var m = t.members[j];
          if (m) s += (m.agent_id || '') + '/' + (m.alias || '') + '/' + (m.role || '') + ',';
        }
      }
      s += ';';
    }
    return s;
  }

  function syncTopicSelects() {
    var nameSig = topicNameSig();
    var memSig = memberSig();
    if (nameSig === lastTopicNameSig && memSig === lastMemberSig) return;
    lastTopicNameSig = nameSig;
    lastMemberSig = memSig;

    var topics = [];
    for (var i = 0; i < state.topics.length; i++) {
      if (state.topics[i] && state.topics[i].name) topics.push(state.topics[i]);
    }
    var filterOpts = [
      { value: 'all', label: 'All activity' },
      { value: 'dms', label: 'DMs to me' }
    ];
    var topicOpts = [];
    var targetOpts = [];
    for (var j = 0; j < topics.length; j++) {
      filterOpts.push({ value: 'topic:' + topics[j].name, label: '#' + topics[j].name });
      topicOpts.push({ value: topics[j].name, label: '#' + topics[j].name });
      targetOpts.push({ value: 'topic:' + topics[j].name, label: '#' + topics[j].name });
    }
    targetOpts.push({ value: 'dm', label: 'DM (direct message)' });

    var filterValid = false;
    for (var k = 0; k < filterOpts.length; k++) {
      if (filterOpts[k].value === state.filter) filterValid = true;
    }
    var filterReset = false;
    if (!filterValid) {
      state.filter = 'all';
      filterReset = true;
    }
    setOptions(filterSelect, filterOpts);
    filterSelect.value = state.filter;
    setOptions(composerTarget, targetOpts);
    if (state.isOwner) {
      setOptions(addMemberTopic, topicOpts);
      setOptions(removeMemberTopic, topicOpts);
      syncRemoveMembers();
    } else {
      addMemberTopic.replaceChildren();
      removeMemberTopic.replaceChildren();
      removeMemberAgent.replaceChildren();
    }
    updateComposerTargetState();
    if (filterReset) renderTimeline(true);
  }

  function renderTopics() {
    syncTopicSelects();
    renderTopicsList();
  }

  function syncComposerAgents() {
    var opts = [];
    var sig = '';
    for (var i = 0; i < state.agents.length; i++) {
      var a = state.agents[i];
      if (!a || !a.id) continue;
      if (state.selfId && a.id === state.selfId) continue;
      opts.push({ value: a.id, label: (a.alias || shortId(a.id)) + ' (' + shortId(a.id) + ')' });
      sig += a.id + '=' + (a.alias || '') + ';';
    }
    hasDmAgents = opts.length > 0;
    if (sig === lastAgentSig) {
      updateComposerTargetState();
      return;
    }
    lastAgentSig = sig;
    if (!opts.length) {
      setOptions(composerAgent, [{ value: '', label: 'No other live agents', disabled: true }]);
    } else {
      setOptions(composerAgent, opts);
    }
    updateComposerTargetState();
  }

  function renderAgents() {
    renderAgentsList();
    syncComposerAgents();
  }

  function renderMeta() {
    renderTopics();
    renderAgents();
  }

  function setFilter(value) {
    state.filter = value;
    if (filterSelect.value !== value) filterSelect.value = value;
    renderTopicsList();
    renderTimeline(true);
  }

  // ---- Timeline -----------------------------------------------------------

  function messageMatches(m) {
    if (state.filter === 'all') return true;
    if (state.filter === 'dms') {
      if (m.to_id && state.selfId && String(m.to_id) === String(state.selfId)) return true;
      if (m.to && state.selfAlias && String(m.to) === String(state.selfAlias)) return true;
      return false;
    }
    if (state.filter.indexOf('topic:') === 0) {
      var name = state.filter.slice(6);
      return Array.isArray(m.topics) && m.topics.indexOf(name) !== -1;
    }
    return true;
  }

  function buildMessageEl(m) {
    var kind = typeof m.kind === 'string' && m.kind ? m.kind : 'msg';
    var kc = kindClass(kind);
    var card = makeEl('article', 'msg kind-' + kc);

    var head = makeEl('div', 'msg-head');
    var timeEl = makeEl('span', 'msg-time', fmtTime(m.ts));
    if (m.ts) timeEl.title = fmtDateTime(m.ts);
    head.appendChild(timeEl);

    var fromWrap = makeEl('span', 'msg-from');
    fromWrap.appendChild(makeEl('span', 'alias', m.from || (m.from_id ? shortId(m.from_id) : '?')));
    if (m.from_id) {
      var sid = makeEl('span', 'sid', shortId(m.from_id));
      sid.title = String(m.from_id);
      fromWrap.appendChild(sid);
    }
    head.appendChild(fromWrap);

    head.appendChild(makeEl('span', 'badge kind-badge kind-' + kc, kind));

    if (m.delivery && m.delivery !== 'steer') {
      head.appendChild(makeEl('span', 'badge delivery-badge', String(m.delivery)));
    }

    var hasTarget = false;
    var target = makeEl('span', 'msg-target');
    if (m.to) {
      target.appendChild(makeChip('-> ' + m.to, 'to-chip', m.to_id ? 'to ' + m.to_id : ''));
      hasTarget = true;
    } else if (m.to_id) {
      target.appendChild(makeChip('-> ' + shortId(m.to_id), 'to-chip', String(m.to_id)));
      hasTarget = true;
    }
    if (Array.isArray(m.topics)) {
      for (var i = 0; i < m.topics.length; i++) {
        if (!m.topics[i]) continue;
        target.appendChild(makeChip('#' + m.topics[i], 'topic-chip'));
        hasTarget = true;
      }
    }
    if (hasTarget) head.appendChild(target);
    card.appendChild(head);

    if (m.re) {
      var reEl = makeEl('div', 'msg-re muted', 're: ' + shortId(m.re));
      reEl.title = String(m.re);
      card.appendChild(reEl);
    }
    if (typeof m.body === 'string' && m.body.length > 0) {
      card.appendChild(makeEl('div', 'msg-body', m.body));
    }
    if (m.data !== null && m.data !== undefined) {
      card.appendChild(makeEl('pre', 'msg-data', prettyData(m.data)));
    }
    return card;
  }

  function renderTimeline(forceScroll) {
    var shouldStick = !!forceScroll || stickToBottom;
    var visible = [];
    for (var i = 0; i < state.messages.length; i++) {
      if (messageMatches(state.messages[i])) visible.push(state.messages[i]);
    }
    timelineEl.replaceChildren();
    if (!visible.length) {
      timelineEl.appendChild(makeEl('div', 'empty', state.messages.length ? 'No messages match this filter.' : 'No messages yet.'));
    } else {
      var frag = document.createDocumentFragment();
      for (var j = 0; j < visible.length; j++) frag.appendChild(buildMessageEl(visible[j]));
      timelineEl.appendChild(frag);
    }
    if (shouldStick) {
      timelineEl.scrollTop = timelineEl.scrollHeight;
      stickToBottom = true;
    }
  }

  timelineEl.addEventListener('scroll', function () {
    stickToBottom = timelineEl.scrollHeight - timelineEl.scrollTop - timelineEl.clientHeight < 80;
  });

  function addMessages(list) {
    if (!Array.isArray(list) || !list.length) return 0;
    var added = 0;
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m || typeof m !== 'object') continue;
      var seq = Number(m.seq);
      if (!isFinite(seq)) continue;
      if (state.seen.has(seq)) continue;
      state.seen.add(seq);
      state.messages.push(m);
      if (seq > state.maxSeqSeen) state.maxSeqSeen = seq;
      added++;
    }
    if (added) {
      state.messages.sort(function (a, b) { return Number(a.seq) - Number(b.seq); });
      if (state.maxSeqSeen > (state.cursor === null ? 0 : state.cursor)) state.cursor = state.maxSeqSeen;
    }
    return added;
  }

  // ---- Polling ------------------------------------------------------------

  function stopTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  function schedule(delay) {
    stopTimer();
    timer = setTimeout(function () {
      timer = null;
      runLoop(generation);
    }, delay);
  }

  async function refreshMeta(gen) {
    var results = await Promise.all([api('/topics'), api('/agents')]);
    if (gen !== generation) return;
    var topicsData = results[0];
    var agentsData = results[1];
    if (topicsData) {
      var topics = Array.isArray(topicsData.topics) ? topicsData.topics : (Array.isArray(topicsData) ? topicsData : []);
      state.topics = topics;
    }
    if (agentsData) {
      state.agents = Array.isArray(agentsData.agents) ? agentsData.agents : [];
    }
    renderMeta();
  }

  async function loadInitial(gen) {
    var historyOk = false;
    try {
      var data = await api('/messages?limit=200');
      if (gen !== generation) return;
      addMessages(data && data.messages);
      var latest = Number(data && data.latest_seq);
      if (isFinite(latest)) {
        state.cursor = Math.max(state.cursor === null ? 0 : state.cursor, latest);
      }
      if (state.cursor === null) state.cursor = 0;
      historyOk = true;
      renderTimeline(true);
    } catch (err) {
      if (gen !== generation) return;
      if (isAuthError(err)) { handleAuthError(err); return; }
      showBanner('Could not load message history: ' + err.message + '. Retrying...', 'error');
      setLive('offline');
      if (state.cursor === null) state.cursor = 0;
    }
    try {
      await refreshMeta(gen);
      if (gen !== generation) return;
      lastMetaAt = Date.now();
    } catch (err) {
      if (gen !== generation) return;
      if (isAuthError(err)) { handleAuthError(err); return; }
    }
    if (gen !== generation) return;
    if (historyOk && !authStopped) setLive('live');
  }

  async function runLoop(gen) {
    if (gen !== generation || authStopped) return;
    if (document.hidden) return;
    if (runningGen === gen) return;
    runningGen = gen;
    var ok = true;
    try {
      if (state.cursor !== null) {
        try {
          var data = await api('/messages?since=' + encodeURIComponent(String(state.cursor)) + '&limit=200');
          if (gen !== generation) return;
          var added = addMessages(data && data.messages);
          var latest = Number(data && data.latest_seq);
          if (isFinite(latest) && latest > state.cursor) state.cursor = latest;
          if (added > 0) renderTimeline(false);
        } catch (err) {
          if (gen !== generation) return;
          if (isAuthError(err)) { handleAuthError(err); return; }
          ok = false;
        }
      }
      if (gen !== generation || authStopped) return;
      if (Date.now() - lastMetaAt >= META_MS) {
        try {
          await refreshMeta(gen);
          if (gen !== generation) return;
          lastMetaAt = Date.now();
        } catch (err) {
          if (gen !== generation) return;
          if (isAuthError(err)) { handleAuthError(err); return; }
          ok = false;
        }
      }
      if (gen === generation && !authStopped) setLive(ok ? 'live' : 'offline');
    } finally {
      if (runningGen === gen) {
        runningGen = -1;
        if (gen === generation && !authStopped && !document.hidden) {
          var delay = pollSoon ? 0 : POLL_MS;
          pollSoon = false;
          schedule(delay);
        } else {
          pollSoon = false;
        }
      }
    }
  }

  function triggerPollNow() {
    if (!state.token || authStopped) return;
    if (document.hidden || runningGen === generation) {
      pollSoon = true;
      return;
    }
    stopTimer();
    pollSoon = false;
    runLoop(generation);
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      stopTimer();
    } else if (state.token && !authStopped && generation > 0) {
      if (runningGen !== generation && timer === null) {
        runLoop(generation);
      }
    }
  });

  // ---- Session: connect / logout ------------------------------------------

  function renderEmptyApp() {
    topicsListEl.replaceChildren();
    agentsListEl.replaceChildren();
    timelineEl.replaceChildren();
    filterSelect.replaceChildren();
    composerTarget.replaceChildren();
    composerAgent.replaceChildren();
    addMemberTopic.replaceChildren();
    removeMemberTopic.replaceChildren();
    removeMemberAgent.replaceChildren();
    dmRow.hidden = true;
    composerMsg.hidden = true;
    composerMsg.textContent = '';
  }

  async function connect(rawToken) {
    if (!board) {
      setLoginError('No board name in the URL. Open /b/<board>/ui.');
      return;
    }
    var token = String(rawToken || '').trim();
    if (!token) {
      setLoginError('Paste a board token to connect.');
      return;
    }
    generation++;
    var gen = generation;
    stopTimer();
    authStopped = false;
    runningGen = -1;
    pollSoon = false;
    lastMetaAt = 0;
    clearBanner();
    resetState();
    renderEmptyApp();
    state.token = token;
    setLoginError('');
    setLoginBusy(true);

    var me;
    try {
      me = await api('/me');
    } catch (err) {
      if (gen !== generation) return;
      setLoginBusy(false);
      state.token = null;
      if (isAuthError(err)) {
        storageRemove(tokenKey);
        setLoginError(err.status === 401 ? 'Token rejected (401 unauthorized).' : 'Token not allowed (403): ' + err.message);
      } else {
        setLoginError('Could not reach the board: ' + err.message);
      }
      return;
    }
    if (gen !== generation) { setLoginBusy(false); return; }

    var identity = me && me.identity ? me.identity : null;
    if (!identity) {
      setLoginBusy(false);
      state.token = null;
      setLoginError('Unexpected /me response from the board.');
      return;
    }

    storageSet(tokenKey, token);

    var registerError = '';
    if (identity.kind === 'owner' && !identity.agent) {
      var alias = identity.name || 'owner';
      try {
        await api('/agents/register', {
          method: 'POST',
          body: { alias: alias, agent_id: 'human:' + alias }
        });
        if (gen !== generation) { setLoginBusy(false); return; }
        try {
          var refreshed = await api('/me');
          if (gen !== generation) { setLoginBusy(false); return; }
          if (refreshed && refreshed.identity) identity = refreshed.identity;
        } catch (refreshErr) {
          if (gen !== generation) { setLoginBusy(false); return; }
          registerError = 'Refreshing /me after owner registration failed: ' + refreshErr.message;
        }
      } catch (err) {
        if (gen !== generation) { setLoginBusy(false); return; }
        var statusText = err instanceof ApiError && err.status ? ' (' + err.status + ')' : '';
        registerError = 'Owner registration failed' + statusText + ': ' + err.message;
      }
    }

    applyIdentity(identity);
    setLoginBusy(false);
    tokenInput.value = '';
    hideFormMsgs();
    composerText.value = '';
    composerDelivery.value = 'steer';
    sendBtn.disabled = false;
    composerText.disabled = false;
    showApp();
    if (registerError) showBanner(registerError, 'error');

    var kind = identity.kind;
    if (kind !== 'owner' && kind !== 'agent') {
      showBanner('This token is write-only (' + kind + '); sign in with an owner or agent token to view the board. Polling stopped.', 'error');
      authStopped = true;
      sendBtn.disabled = true;
      composerText.disabled = true;
      setLive('stopped');
      renderTopicsList();
      renderAgentsList();
      renderTimeline(true);
      return;
    }
    if (kind === 'agent' && !identity.agent && !registerError) {
      showBanner('This token has no registered agent identity yet; posting will fail until it is registered.', 'info');
    }

    setLive('connecting');
    await loadInitial(gen);
    if (gen !== generation) return;
    if (!authStopped && !document.hidden) schedule(POLL_MS);
  }

  function logout() {
    generation++;
    authStopped = true;
    stopTimer();
    runningGen = -1;
    pollSoon = false;
    storageRemove(tokenKey);
    resetState();
    clearBanner();
    hideFormMsgs();
    setLoginError('');
    setLoginBusy(false);
    sendBtn.disabled = false;
    composerText.disabled = false;
    setLive('connecting');
    renderEmptyApp();
    identityBox.hidden = true;
    ownAliasEl.textContent = '';
    ownKindEl.textContent = '';
    ownIdEl.textContent = '';
    ownerPanel.hidden = true;
    composerText.value = '';
    composerDelivery.value = 'steer';
    tokenInput.value = '';
    showLogin();
    try { tokenInput.focus(); } catch (e) {}
  }

  // ---- Composer -----------------------------------------------------------

  async function sendMessage() {
    if (!state.token || authStopped) return;
    hideNodeMsg(composerMsg);
    var body = composerText.value;
    if (!body.trim()) {
      setNodeMsg(composerMsg, 'Write a message first.', 'error');
      try { composerText.focus(); } catch (e) {}
      return;
    }
    var target = composerTarget.value;
    var payload = { body: body, delivery: composerDelivery.value || 'steer' };
    if (target === 'dm') {
      var agentId = composerAgent.value;
      if (!agentId) { setNodeMsg(composerMsg, 'Choose an agent to DM.', 'error'); return; }
      payload.to_id = agentId;
    } else if (target && target.indexOf('topic:') === 0) {
      var topic = target.slice(6);
      if (!topic) { setNodeMsg(composerMsg, 'Choose a topic or DM target.', 'error'); return; }
      payload.topics = [topic];
    } else {
      setNodeMsg(composerMsg, 'Choose a topic or DM target.', 'error');
      return;
    }

    var gen = generation;
    sendBtn.disabled = true;
    try {
      var res = await api('/messages', { method: 'POST', body: payload });
      if (gen !== generation) return;
      composerText.value = '';
      var seq = res && res.message ? res.message.seq : null;
      setNodeMsg(composerMsg, seq !== null && seq !== undefined ? 'Sent (seq ' + seq + ').' : 'Sent.', 'ok');
      triggerPollNow();
    } catch (err) {
      if (gen !== generation) return;
      if (err instanceof ApiError && err.status === 401) {
        handleAuthError(err);
      } else {
        setNodeMsg(composerMsg, 'Error: ' + (err && err.message ? err.message : 'send failed'), 'error');
      }
    } finally {
      if (gen === generation && state.token && !authStopped) sendBtn.disabled = false;
    }
  }

  // ---- Owner forms --------------------------------------------------------

  async function refreshAfterMutation(gen) {
    try {
      await refreshMeta(gen);
    } catch (err) {
      if (gen !== generation) return;
      if (isAuthError(err)) handleAuthError(err);
    }
  }

  function formButton(form) {
    return form.querySelector('button[type="submit"]');
  }

  async function createTopic() {
    hideNodeMsg(createTopicMsg);
    var name = newTopicName.value.trim();
    if (!name) { setNodeMsg(createTopicMsg, 'Enter a topic name.', 'error'); return; }
    var visibility = newTopicVisibility.value === 'open' ? 'open' : 'private';
    var btn = formButton(createTopicForm);
    var gen = generation;
    if (btn) btn.disabled = true;
    try {
      var res = await api('/topics', { method: 'POST', body: { name: name, visibility: visibility } });
      if (gen !== generation) return;
      newTopicName.value = '';
      var created = res && res.topic && res.topic.name ? res.topic.name : name;
      setNodeMsg(createTopicMsg, 'Created #' + created + '.', 'ok');
      await refreshAfterMutation(gen);
    } catch (err) {
      if (gen !== generation) return;
      if (err instanceof ApiError && err.status === 401) { handleAuthError(err); return; }
      setNodeMsg(createTopicMsg, 'Error: ' + (err && err.message ? err.message : 'request failed'), 'error');
    } finally {
      if (gen === generation && btn) btn.disabled = false;
    }
  }

  async function addMember() {
    hideNodeMsg(addMemberMsg);
    var topic = addMemberTopic.value;
    var peer = addMemberPeer.value.trim();
    var role = addMemberRole.value === 'owner' ? 'owner' : 'member';
    if (!topic) { setNodeMsg(addMemberMsg, 'No topic selected.', 'error'); return; }
    if (!peer) { setNodeMsg(addMemberMsg, 'Enter a peer alias or agent id.', 'error'); return; }
    var btn = formButton(addMemberForm);
    var gen = generation;
    if (btn) btn.disabled = true;
    try {
      var res = await api('/topics/' + encodeURIComponent(topic) + '/members', {
        method: 'POST',
        body: { peer: peer, role: role }
      });
      if (gen !== generation) return;
      addMemberPeer.value = '';
      var member = res && res.member ? res.member : null;
      var who = member && member.alias ? member.alias : (member && member.agent_id ? shortId(member.agent_id) : peer);
      var actualRole = member && member.role ? member.role : role;
      setNodeMsg(addMemberMsg, 'Added ' + who + ' to #' + topic + ' as ' + actualRole + '.', 'ok');
      await refreshAfterMutation(gen);
    } catch (err) {
      if (gen !== generation) return;
      if (err instanceof ApiError && err.status === 401) { handleAuthError(err); return; }
      setNodeMsg(addMemberMsg, 'Error: ' + (err && err.message ? err.message : 'request failed'), 'error');
    } finally {
      if (gen === generation && btn) btn.disabled = false;
    }
  }

  async function removeMember() {
    hideNodeMsg(removeMemberMsg);
    var topic = removeMemberTopic.value;
    var agentId = removeMemberAgent.value;
    if (!topic) { setNodeMsg(removeMemberMsg, 'No topic selected.', 'error'); return; }
    if (!agentId) { setNodeMsg(removeMemberMsg, 'Choose a member to remove.', 'error'); return; }
    var label = shortId(agentId);
    if (removeMemberAgent.selectedIndex >= 0 && removeMemberAgent.options[removeMemberAgent.selectedIndex]) {
      label = removeMemberAgent.options[removeMemberAgent.selectedIndex].textContent || label;
    }
    var btn = formButton(removeMemberForm);
    var gen = generation;
    if (btn) btn.disabled = true;
    try {
      await api('/topics/' + encodeURIComponent(topic) + '/members/' + encodeURIComponent(agentId), { method: 'DELETE' });
      if (gen !== generation) return;
      setNodeMsg(removeMemberMsg, 'Removed ' + label + ' from #' + topic + '.', 'ok');
      await refreshAfterMutation(gen);
    } catch (err) {
      if (gen !== generation) return;
      if (err instanceof ApiError && err.status === 401) { handleAuthError(err); return; }
      setNodeMsg(removeMemberMsg, 'Error: ' + (err && err.message ? err.message : 'request failed'), 'error');
    } finally {
      if (gen === generation) {
        if (btn) btn.disabled = false;
        syncRemoveMembers();
      }
    }
  }

  // ---- Wiring -------------------------------------------------------------

  loginForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    connect(tokenInput.value);
  });
  logoutBtn.addEventListener('click', function () { logout(); });
  filterSelect.addEventListener('change', function () { setFilter(filterSelect.value); });
  composerForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    sendMessage();
  });
  composerText.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      sendMessage();
    }
  });
  composerTarget.addEventListener('change', updateComposerTargetState);
  createTopicForm.addEventListener('submit', function (ev) { ev.preventDefault(); createTopic(); });
  addMemberForm.addEventListener('submit', function (ev) { ev.preventDefault(); addMember(); });
  removeMemberForm.addEventListener('submit', function (ev) { ev.preventDefault(); removeMember(); });
  removeMemberTopic.addEventListener('change', syncRemoveMembers);

  function boot() {
    showLogin();
    if (!board) {
      setLoginError('No board name in the URL. Open /b/<board>/ui.');
      loginBtn.disabled = true;
      tokenInput.disabled = true;
      return;
    }
    var saved = storageGet(tokenKey);
    if (saved) {
      connect(saved);
    } else {
      try { tokenInput.focus(); } catch (e) {}
    }
  }
  boot();
})();
</script>
</body>
</html>
`;

export function uiResponse(): Response {
  return new Response(HTML, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
