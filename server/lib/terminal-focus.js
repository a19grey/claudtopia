/**
 * @file Terminal focus adapters for Game mode's "Jump to terminal" action.
 * Each adapter decides whether it can focus the terminal pane a session runs
 * in and, if so, does it on the host machine. Add iTerm/tmux/Ghostty adapters
 * to ADAPTERS; nothing else needs to change.
 * @author Alex Krause
 */

const { execFile } = require("node:child_process");

// Warp exports WARP_FOCUS_URL into every pane; scripts/hook-handler.js forwards
// it and routes/hooks.js stores it on the session as terminal_focus_url.
const WARP_FOCUS_URL_RE = /^warp:\/\/session\/[A-Za-z0-9-]{8,64}$/;

function openUrl(url) {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000 }, (error) => (error ? reject(error) : resolve()));
  });
}

const ADAPTERS = [
  {
    id: "warp",
    canFocus: (session) =>
      typeof session.terminal_focus_url === "string" &&
      WARP_FOCUS_URL_RE.test(session.terminal_focus_url),
    focus: (session, run = openUrl) => run(session.terminal_focus_url),
  },
];

/**
 * Focus the terminal pane for a session row.
 * @returns {Promise<{ok: true, adapter: string} | {ok: false, reason: string}>}
 */
async function focusSession(session, run) {
  const adapter = ADAPTERS.find((entry) => entry.canFocus(session));
  if (!adapter) return { ok: false, reason: "no_terminal_link" };
  try {
    await adapter.focus(session, run);
    return { ok: true, adapter: adapter.id };
  } catch {
    return { ok: false, reason: "focus_failed" };
  }
}

module.exports = { ADAPTERS, focusSession, WARP_FOCUS_URL_RE };
