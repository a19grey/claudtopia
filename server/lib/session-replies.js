/**
 * @file Replies typed in the dashboard for a live terminal session.
 * scripts/reply-wait.js runs as a background Stop hook in each Claude Code
 * session and long-polls here while the session sits idle. A reply posted from
 * the dashboard is handed to that poll; the hook then wakes the session with
 * it. Nothing is stored: a reply nobody collects within a few seconds is
 * dropped and the sender is told, so an old reply can never land on a later
 * turn.
 * @author Alex Krause
 */

const POLL_MS = 25000; // one long-poll; the hook reconnects straight after
const LISTENING_GRACE_MS = 8000; // gap allowed between two polls
const COLLECT_MS = 8000; // how long a posted reply waits to be collected
const MAX_REPLY_LENGTH = 20000;

/**
 * sessionId -> {
 *   owner, started   the newest waiting hook (a session can leave an old one behind)
 *   seen             epoch ms of its last poll
 *   finish           ends the poll that is open now, if any
 *   pending          { text, collected(ok) } a reply waiting for the next poll
 * }
 */
const sessions = new Map();

// What each session said when it last stopped, so the card can show what a
// reply answers. Kept in memory only: it is never written to the database.
const MAX_SAID_LENGTH = 6000;
const MAX_SAID_SESSIONS = 500;
const said = new Map();

function setSaid(sessionId, text) {
  said.delete(sessionId);
  const trimmed = text.trim();
  if (!trimmed) return;
  // Keep the end: that is where the question usually is.
  said.set(sessionId, trimmed.length > MAX_SAID_LENGTH ? trimmed.slice(-MAX_SAID_LENGTH) : trimmed);
  if (said.size > MAX_SAID_SESSIONS) said.delete(said.keys().next().value);
}

const getSaid = (sessionId) => said.get(sessionId) ?? null;

function entryFor(sessionId) {
  let entry = sessions.get(sessionId);
  if (!entry) {
    entry = { owner: null, started: 0, seen: 0, finish: null, pending: null };
    sessions.set(sessionId, entry);
  }
  return entry;
}

function isListening(sessionId, now = Date.now()) {
  const entry = sessions.get(sessionId);
  return Boolean(entry && entry.owner && now - entry.seen < POLL_MS + LISTENING_GRACE_MS);
}

/**
 * One long-poll from a waiting hook. Resolves with { reply }, { cancel: true }
 * or {} (nothing yet, poll again).
 */
function wait(sessionId, owner, started, pollMs = POLL_MS) {
  const entry = entryFor(sessionId);
  if (entry.owner && entry.owner !== owner) {
    // An older hook than the one already waiting has been replaced.
    if (started < entry.started) return Promise.resolve({ cancel: true });
    if (entry.finish) entry.finish({ cancel: true });
  }
  entry.owner = owner;
  entry.started = started;
  entry.seen = Date.now();

  if (entry.pending) {
    const { text, collected } = entry.pending;
    entry.pending = null;
    sessions.delete(sessionId);
    collected(true);
    return Promise.resolve({ reply: text });
  }

  return new Promise((resolve) => {
    if (entry.finish) entry.finish({});
    const timer = setTimeout(() => finish({}), pollMs);
    function finish(result) {
      clearTimeout(timer);
      if (entry.finish === finish) entry.finish = null;
      entry.seen = Date.now();
      resolve(result);
    }
    entry.finish = finish;
  });
}

/** Hand a reply to the session's waiting hook. Resolves true once collected. */
function deliver(sessionId, text, collectMs = COLLECT_MS) {
  const entry = sessions.get(sessionId);
  if (!entry || !isListening(sessionId)) return Promise.resolve(false);
  if (entry.finish) {
    const finish = entry.finish;
    sessions.delete(sessionId);
    finish({ reply: text });
    return Promise.resolve(true);
  }
  if (entry.pending) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (entry.pending === pending) entry.pending = null;
      resolve(false);
    }, collectMs);
    const pending = {
      text,
      collected(ok) {
        clearTimeout(timer);
        resolve(ok);
      },
    };
    entry.pending = pending;
  });
}

/** A waiting hook's connection dropped: stop counting it as listening. */
function abandon(sessionId, owner) {
  const entry = sessions.get(sessionId);
  if (!entry || entry.owner !== owner) return;
  if (entry.finish) entry.finish({});
  entry.seen = 0;
}

/** The user carried on in the terminal, or the session ended: stop waiting. */
function cancel(sessionId) {
  said.delete(sessionId);
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  if (entry.pending) entry.pending.collected(false);
  if (entry.finish) entry.finish({ cancel: true });
}

function reset() {
  said.clear();
  for (const id of [...sessions.keys()]) cancel(id);
}

module.exports = {
  wait,
  deliver,
  cancel,
  abandon,
  isListening,
  setSaid,
  getSaid,
  reset,
  MAX_REPLY_LENGTH,
  POLL_MS,
};
