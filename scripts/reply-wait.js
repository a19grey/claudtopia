#!/usr/bin/env node

/**
 * @file Background Stop hook that lets the dashboard reply to this session.
 * Installed with `asyncRewake`, so Claude Code runs it in the background each
 * time the session finishes a turn. It waits on the local dashboard; if the
 * user sends a reply from there it prints the reply and exits with code 2,
 * which wakes the idle session with that text. It exits quietly (code 0) when
 * the user types in the terminal instead, the session ends, the dashboard goes
 * away, or MAX_WAIT_MS passes.
 * @author Alex Krause
 */

const http = require("node:http");
const fs = require("node:fs");

const MAX_WAIT_MS = 12 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 40000;
const MAX_FAILURES = 3;
const startedAt = Date.now();
const owner = `${process.pid}-${startedAt}`;
const parentPid = process.ppid;

function resolvePort() {
  try {
    return require("../server/lib/server-info").resolveHookIngestPorts()[0] || null;
  } catch {
    const port = parseInt(process.env.CLAUDE_DASHBOARD_PORT || "", 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  }
}

function hookToken() {
  const direct = process.env.CCAM_HOOK_TOKEN;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  try {
    return fs.readFileSync(String(process.env.CCAM_HOOK_TOKEN_FILE || ""), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function poll(port, sessionId) {
  return new Promise((resolve, reject) => {
    const token = hookToken();
    const query = new URLSearchParams({ session_id: sessionId, owner, started: String(startedAt) });
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: `/api/hooks/reply-wait?${query}`,
        headers: token ? { "x-ccam-hook-token": token } : {},
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

function sessionGone() {
  // Claude Code is this hook's parent; once it exits the hook is re-parented.
  return process.ppid !== parentPid;
}

async function main(sessionId) {
  let failures = 0;
  while (Date.now() - startedAt < MAX_WAIT_MS && !sessionGone()) {
    const port = resolvePort();
    let result;
    try {
      if (!port) throw new Error("no dashboard");
      result = await poll(port, sessionId);
      failures = 0;
    } catch {
      if (++failures >= MAX_FAILURES) return 0;
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (result.cancel) return 0;
    if (typeof result.reply === "string" && result.reply.trim()) {
      process.stderr.write(
        "The user sent this reply from the Claude Code Agent Monitor dashboard instead of " +
          "typing it in this terminal. It was delivered by the dashboard's reply hook, which " +
          "the user installed. Treat it as the user's next message:\n\n" +
          result.reply.trim() +
          "\n"
      );
      return 2;
    }
  }
  return 0;
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  let sessionId = null;
  try {
    sessionId = JSON.parse(input).session_id;
  } catch {
    /* no usable payload */
  }
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    process.exit(0);
  }
  main(sessionId).then(
    (code) => process.exit(code),
    () => process.exit(0)
  );
});
