/**
 * @file Game mode endpoints. Game mode is only a view over existing session
 * data; these routes add the few host-side helpers the view needs: resolving a
 * working directory to its repository, the style override file, the persisted
 * map layout, and focusing a session's terminal pane.
 * @author Alex Krause
 */

const { Router } = require("express");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stmts } = require("../db");
const { focusSession } = require("../lib/terminal-focus");

const router = Router();

const STYLE_IDS = ["factory", "neon", "tudor", "desert", "alpine"];
const MAX_CWDS = 500;
const MAX_CWD_LENGTH = 4096;
const MAX_CACHED_REPOS = 2000;
const GIT_CONCURRENCY = 8;

function gameDir() {
  return process.env.CCAM_GAME_DIR || path.join(os.homedir(), ".ccam");
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(gameDir(), file), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function git(cwd, args) {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 3000 }, (error, stdout) =>
      resolve(error ? null : stdout.trim() || null)
    );
  });
}

// cwd -> repo root. A repo's identity does not change while the server runs,
// so answers (including "not a repo") are cached for the process lifetime.
const repoCache = new Map();

async function resolveRepo(cwd) {
  const fallback = { root: cwd, name: path.basename(cwd) || cwd };
  // Network (UNC) paths are never probed: touching one contacts another host.
  if (!path.isAbsolute(cwd) || cwd.startsWith("\\\\")) return fallback;
  // Different spellings of one folder share a cache entry.
  const dir = path.resolve(cwd);
  if (repoCache.has(dir)) return repoCache.get(dir);
  // Folders that do not exist are not cached, so made-up paths cannot fill it.
  if (!fs.existsSync(dir)) return fallback;
  // The common git dir is shared by a repo and all of its worktrees, so its
  // parent names the main checkout and worktrees land in the same district.
  const common = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root =
    common && path.basename(common) === ".git"
      ? path.dirname(common)
      : (await git(dir, ["rev-parse", "--show-toplevel"])) || cwd;
  const repo = { root, name: path.basename(root) || root };
  if (repoCache.size >= MAX_CACHED_REPOS) repoCache.delete(repoCache.keys().next().value);
  repoCache.set(dir, repo);
  return repo;
}

router.post("/repos", async (req, res) => {
  const cwds = Array.isArray(req.body?.cwds) ? req.body.cwds : null;
  if (
    !cwds ||
    cwds.length > MAX_CWDS ||
    cwds.some((cwd) => typeof cwd !== "string" || !cwd || cwd.length > MAX_CWD_LENGTH)
  ) {
    return res.status(400).json({
      error: { code: "INVALID_INPUT", message: `cwds must be up to ${MAX_CWDS} strings` },
    });
  }
  const repos = {};
  const queue = [...new Set(cwds)];
  // A few workers, so one request cannot start hundreds of git processes at once.
  await Promise.all(
    Array.from({ length: GIT_CONCURRENCY }, async () => {
      for (let cwd = queue.pop(); cwd !== undefined; cwd = queue.pop()) {
        repos[cwd] = await resolveRepo(cwd);
      }
    })
  );
  res.json({ repos });
});

// ~/.ccam/game-styles.json: { "<repo name>": "<style id>" }. Unknown styles are
// dropped here so the client can trust what it receives.
router.get("/styles", (_req, res) => {
  const styles = {};
  for (const [repo, style] of Object.entries(readJson("game-styles.json", {}))) {
    if (STYLE_IDS.includes(style)) styles[repo] = style;
  }
  res.json({ styles, available: STYLE_IDS });
});

function cleanLayout(value) {
  const layout = { districts: {}, sessions: {} };
  if (!value || typeof value !== "object") return layout;
  for (const [repo, slot] of Object.entries(value.districts || {})) {
    if (Number.isInteger(slot) && slot >= 0 && slot < 1000) layout.districts[repo] = slot;
  }
  for (const [repo, ids] of Object.entries(value.sessions || {})) {
    if (Array.isArray(ids)) {
      layout.sessions[repo] = ids
        .slice(0, 12)
        .map((id) => (typeof id === "string" && id.length <= 200 ? id : null));
    }
  }
  return layout;
}

router.get("/layout", (_req, res) => {
  res.json({ layout: cleanLayout(readJson("game-layout.json", {})) });
});

router.put("/layout", (req, res) => {
  const layout = cleanLayout(req.body?.layout);
  try {
    fs.mkdirSync(gameDir(), { recursive: true });
    const target = path.join(gameDir(), "game-layout.json");
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(layout, null, 2));
    fs.renameSync(`${target}.tmp`, target);
  } catch {
    return res
      .status(500)
      .json({ error: { code: "WRITE_FAILED", message: "Could not save the game layout" } });
  }
  res.json({ layout });
});

router.post("/focus", async (req, res) => {
  const sessionId = req.body?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    return res
      .status(400)
      .json({ error: { code: "INVALID_INPUT", message: "sessionId is required" } });
  }
  const session = stmts.getSession.get(sessionId);
  if (!session) {
    return res.status(404).json({ error: { code: "NOT_FOUND", message: "Session not found" } });
  }
  const result = await focusSession(session, router.focusRunner);
  if (!result.ok) {
    const message =
      result.reason === "no_terminal_link"
        ? "No terminal link is stored for this session"
        : "The terminal did not accept the focus request";
    return res.status(409).json({ error: { code: result.reason.toUpperCase(), message } });
  }
  res.json(result);
});

// Test seam: tests replace this so no real terminal is focused.
router.focusRunner = undefined;
router.resolveRepo = resolveRepo;

module.exports = router;
