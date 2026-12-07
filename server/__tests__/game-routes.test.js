/**
 * @file Tests for the Game mode endpoints: repo resolution (including git
 * worktrees), the style override file, layout persistence and terminal focus.
 * @author Alex Krause
 */

const { it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccam-game-")));
process.env.CLAUDE_HOME = path.join(root, "claude");
process.env.DASHBOARD_CODEX_HOME = path.join(root, "codex");
process.env.DASHBOARD_DATA_DIR = path.join(root, "data");
process.env.DASHBOARD_DB_PATH = path.join(root, "test.db");
process.env.DASHBOARD_REMOTE_SYNC_MS = "0";
process.env.CCAM_GAME_DIR = path.join(root, "ccam");

const { createApp, startServer } = require("../index");
const { db, stmts } = require("../db");
const gameRouter = require("../routes/game");

let server;
let base;
const call = async (method, route, body) => {
  const response = await fetch(`${base}/api/game${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

before(async () => {
  server = await startServer(createApp(), 0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  server.closeAllConnections();
  await once(server, "close");
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it("resolves folders to their repo, and worktrees to the main checkout", async () => {
  const repo = path.join(root, "my-repo");
  const sub = path.join(repo, "src", "deep");
  const worktree = path.join(root, "my-repo-wt");
  const loose = path.join(root, "loose");
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(loose);
  const git = (...args) =>
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      {
        stdio: "ignore",
      }
    );
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("worktree", "add", "-q", worktree);

  const gone = path.join(root, "deleted-folder");
  const { status, body } = await call("POST", "/repos", { cwds: [sub, worktree, loose, gone] });
  assert.equal(status, 200);
  assert.deepEqual(body.repos[sub], { root: repo, name: "my-repo" });
  assert.deepEqual(body.repos[worktree], { root: repo, name: "my-repo" });
  assert.deepEqual(body.repos[loose], { root: loose, name: "loose" });
  assert.deepEqual(body.repos[gone], { root: gone, name: "deleted-folder" });

  assert.equal((await call("POST", "/repos", { cwds: "nope" })).status, 400);
  assert.equal((await call("POST", "/repos", { cwds: [42] })).status, 400);
});

it("serves the style override file and drops unknown styles", async () => {
  assert.deepEqual((await call("GET", "/styles")).body.styles, {});
  fs.mkdirSync(process.env.CCAM_GAME_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.CCAM_GAME_DIR, "game-styles.json"),
    JSON.stringify({ "my-api": "factory", rig: "neon", bad: "moon-base", worse: 7 })
  );
  assert.deepEqual((await call("GET", "/styles")).body.styles, {
    "my-api": "factory",
    rig: "neon",
  });
  fs.writeFileSync(path.join(process.env.CCAM_GAME_DIR, "game-styles.json"), "{ not json");
  assert.deepEqual((await call("GET", "/styles")).body.styles, {});
});

it("persists the layout and ignores malformed parts of it", async () => {
  assert.deepEqual((await call("GET", "/layout")).body.layout, { districts: {}, sessions: {} });
  const saved = await call("PUT", "/layout", {
    layout: {
      districts: { "/code/a": 0, "/code/b": 3, "/code/bad": -1, "/code/worse": "x" },
      sessions: { "/code/a": ["s1", null, 5], "/code/bad": "nope" },
    },
  });
  const expected = {
    districts: { "/code/a": 0, "/code/b": 3 },
    sessions: { "/code/a": ["s1", null, null] },
  };
  assert.deepEqual(saved.body.layout, expected);
  assert.deepEqual((await call("GET", "/layout")).body.layout, expected);
});

it("focuses a session's terminal through its stored link, and only then", async () => {
  const opened = [];
  gameRouter.focusRunner = async (url) => {
    opened.push(url);
  };
  stmts.insertSession.run("with-link", "With link", "active", "/code/a", null, null);
  stmts.insertSession.run("no-link", "No link", "active", "/code/a", null, null);
  stmts.insertSession.run("odd-link", "Odd link", "active", "/code/a", null, null);
  stmts.setSessionTerminalFocusUrl.run("warp://session/abc123def456", "with-link", "x");
  stmts.setSessionTerminalFocusUrl.run("file:///etc/passwd", "odd-link", "x");

  const ok = await call("POST", "/focus", { sessionId: "with-link" });
  assert.deepEqual([ok.status, ok.body], [200, { ok: true, adapter: "warp" }]);
  assert.deepEqual(opened, ["warp://session/abc123def456"]);

  for (const sessionId of ["no-link", "odd-link"]) {
    const refused = await call("POST", "/focus", { sessionId });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "NO_TERMINAL_LINK");
  }
  assert.equal((await call("POST", "/focus", { sessionId: "missing" })).status, 404);
  assert.equal((await call("POST", "/focus", {})).status, 400);
  assert.equal(opened.length, 1);

  gameRouter.focusRunner = async () => {
    throw new Error("terminal is not running");
  };
  const failed = await call("POST", "/focus", { sessionId: "with-link" });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.error.code, "FOCUS_FAILED");
});
