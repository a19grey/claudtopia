/**
 * @file Tests for dashboard replies to a live terminal session: the waiting
 * hook's long-poll, delivery, cancellation, and the reply endpoints.
 * @author Alex Krause
 */

const { it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccam-reply-")));
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.DASHBOARD_CODEX_HOME = path.join(root, "codex");
process.env.DASHBOARD_DATA_DIR = path.join(root, "data");
process.env.DASHBOARD_DB_PATH = path.join(root, "test.db");
process.env.DASHBOARD_REMOTE_SYNC_MS = "0";
process.env.CCAM_GAME_DIR = path.join(root, "ccam");

const { createApp, startServer } = require("../index");
const { db } = require("../db");
const gameRouter = require("../routes/game");
const replies = require("../lib/session-replies");

let server;
let base;
const json = async (response) => ({ status: response.status, body: await response.json() });
const post = (route, body, headers = {}) =>
  fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(json);
const hook = (type, data) => post("/api/hooks/event", { hook_type: type, data });
const poll = (sessionId, owner = "1-1", started = 1) =>
  fetch(
    `${base}/api/hooks/reply-wait?session_id=${sessionId}&owner=${owner}&started=${started}`
  ).then(json);
const tick = () => new Promise((resolve) => setTimeout(resolve, 60));

before(async () => {
  server = await startServer(createApp(), 0);
  base = `http://127.0.0.1:${server.address().port}`;
  await hook("SessionStart", { session_id: "reply-a", cwd: root });
});

beforeEach(() => {
  replies.reset();
  // Long enough that a busy event loop cannot expire a reply mid-test.
  gameRouter.replyCollectMs = 5000;
});

after(async () => {
  replies.reset();
  server.close();
  server.closeAllConnections();
  await once(server, "close");
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("hands a reply to the waiting hook and reports it delivered", async () => {
  const waiting = poll("reply-a");
  await tick();
  await hook("Stop", { session_id: "reply-a", last_assistant_message: " Ship it? " });
  const state = (id) => fetch(`${base}/api/game/reply/state?sessionId=${id}`).then(json);
  assert.deepEqual((await state("reply-a")).body, { listening: true, said: "Ship it?" });
  assert.deepEqual((await state("nope")).body, { listening: false, said: null });

  const sent = await post("/api/game/reply", { sessionId: "reply-a", text: "  ship it  " });
  assert.equal(sent.status, 200);
  assert.deepEqual((await waiting).body, { reply: "ship it" });
  // One reply per wait: the session is not listening again until its next Stop.
  assert.equal((await post("/api/game/reply", { sessionId: "reply-a", text: "x" })).status, 409);
});

it("refuses a reply when no hook is waiting, and never keeps it for later", async () => {
  const sent = await post("/api/game/reply", { sessionId: "reply-a", text: "hello" });
  assert.equal(sent.status, 409);
  assert.equal(sent.body.error.code, "NOT_LISTENING");
  const later = poll("reply-a");
  await tick();
  replies.cancel("reply-a");
  assert.deepEqual((await later).body, { cancel: true });
});

it("stops waiting when the user types in the terminal", async () => {
  await hook("Stop", { session_id: "reply-a", last_assistant_message: "Old question" });
  const waiting = poll("reply-a");
  await tick();
  await hook("UserPromptSubmit", { session_id: "reply-a", prompt: "typed here" });
  assert.deepEqual((await waiting).body, { cancel: true });
  assert.equal(replies.isListening("reply-a"), false);
  assert.equal(replies.getSaid("reply-a"), null);
});

it("lets the newest hook win and retires the older one", async () => {
  const older = poll("reply-a", "1-100", 100);
  await tick();
  const newer = poll("reply-a", "2-200", 200);
  assert.deepEqual((await older).body, { cancel: true });
  assert.deepEqual((await poll("reply-a", "1-100", 100)).body, { cancel: true });
  await post("/api/game/reply", { sessionId: "reply-a", text: "to the newer one" });
  assert.deepEqual((await newer).body, { reply: "to the newer one" });
});

it("holds a reply for the short gap between two polls", async () => {
  const first = replies.wait("reply-a", "1-1", 1, 20);
  assert.deepEqual(await first, {});
  const sent = post("/api/game/reply", { sessionId: "reply-a", text: "in the gap" });
  await tick();
  assert.deepEqual((await poll("reply-a")).body, { reply: "in the gap" });
  assert.equal((await sent).status, 200);
});

it("reports failure when the hook never comes back for the reply", async () => {
  gameRouter.replyCollectMs = 150;
  await replies.wait("reply-a", "1-1", 1, 20);
  const sent = await post("/api/game/reply", { sessionId: "reply-a", text: "lost" });
  assert.equal(sent.status, 409);
  const next = poll("reply-a");
  await tick();
  replies.cancel("reply-a");
  assert.deepEqual((await next).body, { cancel: true });
});

it("validates input and refuses other origins", async () => {
  assert.equal((await post("/api/game/reply", { sessionId: "reply-a" })).status, 400);
  assert.equal((await post("/api/game/reply", { sessionId: "ghost", text: "x" })).status, 404);
  const long = "x".repeat(replies.MAX_REPLY_LENGTH + 1);
  assert.equal((await post("/api/game/reply", { sessionId: "reply-a", text: long })).status, 413);
  const cross = await post(
    "/api/game/reply",
    { sessionId: "reply-a", text: "x" },
    { Origin: "http://localhost:9999" }
  );
  assert.equal(cross.status, 403);
  assert.equal((await fetch(`${base}/api/hooks/reply-wait?session_id=reply-a`)).status, 400);
  assert.deepEqual((await poll("unknown-session")).body, { cancel: true });
});
