/**
 * @file mapState.ts
 * @description Pure mapping from CCAM data (sessions, agents, recent event
 * counts) to what Game mode draws: districts, buildings, their states and
 * their stable slots. No I/O and no clock: callers pass `now`.
 * @author Alex Krause
 */

import {
  isAgentAwaitingInput,
  isSessionAwaitingInput,
  sessionAwaitingReason,
  type Agent,
  type AwaitingReason,
  type Session,
} from "../lib/types";
import { isStyleId, styleForRepo, type StyleId } from "./styles";
import { SLOTS_PER_DISTRICT } from "./world";

export type GameStateName = "perm" | "wait" | "error" | "work" | "done" | "stale" | "hidden";

/** Fields the server sends that the shared Session type does not declare. */
export type LiveSession = Session & { updated_at?: string | null };

export interface RepoInfo {
  root: string;
  name: string;
}

/** Persisted map layout: which slot each repo and each session sits in. */
export interface GameLayout {
  districts: Record<string, number>;
  sessions: Record<string, (string | null)[]>;
}

export interface GameSession {
  id: string;
  name: string;
  /** District key (repo root). */
  district: string;
  repoName: string;
  state: GameStateName;
  /** Epoch ms the current state began (for need states: when the wait began). */
  since: number;
  lastActivity: number;
  /** Active helpers drawn as outbuildings (0-3). */
  subs: number;
  /** Active helpers beyond the three drawn. */
  extraSubs: number;
  /** Activity rate, 0-1. */
  burn: number;
  /** Index into SESSION_SLOTS, or null when the session has no building. */
  slot: number | null;
  /** Building height, 1-5, from how much work the session has done. */
  floors: number;
  /** Seed for the building's own colours and details within its town's style. */
  look: number;
  phase: number;
  reason: AwaitingReason | null;
  session: LiveSession;
}

export interface GameDistrict {
  key: string;
  name: string;
  style: StyleId;
  slot: number;
  /** Visible sessions that did not get a building, most urgent first. */
  overflow: GameSession[];
}

export interface GameWorldState {
  districts: GameDistrict[];
  /** Every non-hidden session, with or without a building. */
  sessions: GameSession[];
  /** Sessions older than a week: not drawn, still searchable. */
  hidden: GameSession[];
  layout: GameLayout;
  /** True when `layout` differs from the layout passed in (persist it). */
  layoutChanged: boolean;
}

export interface GameInput {
  sessions: LiveSession[];
  agents: Agent[];
  /** Events seen per session over the last 60 seconds. */
  activity: Record<string, number>;
  /** cwd -> repo, from the server. A missing cwd falls back to the cwd itself. */
  repos: Record<string, RepoInfo>;
  /** Repo name or repo root -> style id (the override file). */
  styleOverrides: Record<string, string>;
  layout: GameLayout;
  now: number;
}

const DAY = 24 * 60 * 60 * 1000;
export const DONE_WINDOW_MS = DAY;
export const VISIBLE_WINDOW_MS = 7 * DAY;
/** Events per minute that count as a session working flat out. */
export const FULL_BURN_EVENTS = 40;

export const NEEDS_YOU: readonly GameStateName[] = ["perm", "wait", "error"];
export const needsYou = (state: GameStateName): boolean => NEEDS_YOU.includes(state);

const time = (value: string | null | undefined): number => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

export function lastActivityMs(session: LiveSession): number {
  return Math.max(
    time(session.last_activity),
    time(session.updated_at),
    time(session.ended_at),
    time(session.started_at)
  );
}

/** The state rule from the handoff spec, first match wins. */
export function gameStateOf(session: LiveSession, now: number): GameStateName {
  const age = now - lastActivityMs(session);
  if (isSessionAwaitingInput(session)) {
    return sessionAwaitingReason(session) === "notification" ? "perm" : "wait";
  }
  if (session.status === "active") return "work";
  if (age > VISIBLE_WINDOW_MS) return "hidden";
  if (session.status === "error") return "error";
  if (session.status === "completed" && age < DONE_WINDOW_MS) return "done";
  return "stale";
}

/** Spend (USD) at which a building gains its 2nd, 3rd, 4th and 5th floor. */
const FLOOR_COSTS = [0.5, 3, 10, 30];

/** Building height for a session: bigger for sessions that have done more work. */
export function floorsForCost(cost: number | null | undefined): number {
  const spent = cost ?? 0;
  return 1 + FLOOR_COSTS.filter((c) => spent >= c).length;
}

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const PRIORITY: Record<GameStateName, number> = {
  perm: 3,
  wait: 3,
  error: 3,
  work: 2,
  done: 1,
  stale: 0,
  hidden: -1,
};

/** Most urgent first; within a tier, the one that has waited longest. */
function byUrgency(a: GameSession, b: GameSession): number {
  return (
    PRIORITY[b.state] - PRIORITY[a.state] ||
    (needsYou(a.state) ? a.since - b.since : b.lastActivity - a.lastActivity) ||
    a.id.localeCompare(b.id)
  );
}

function lowestFree(taken: Set<number>): number {
  let slot = 0;
  while (taken.has(slot)) slot++;
  return slot;
}

/**
 * Seat a district's sessions. Seated sessions keep their slot. A newcomer takes
 * a free slot; when the district is full it may take the slot of the least
 * urgent occupant, but only if the newcomer is more urgent, so a session that
 * needs you is never left without a building behind six cold ones.
 */
function seatSessions(
  previous: (string | null)[] | undefined,
  sessions: GameSession[]
): [slots: (string | null)[], overflow: string[]] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const slots: (string | null)[] = Array.from({ length: SLOTS_PER_DISTRICT }, (_, i) => {
    const id = previous?.[i] ?? null;
    return id && byId.has(id) ? id : null;
  });
  const seated = new Set(slots.filter((id): id is string => !!id));
  const firstSeen = (a: GameSession, b: GameSession) =>
    time(a.session.started_at) - time(b.session.started_at) || a.id.localeCompare(b.id);
  const waiting = sessions
    .filter((s) => !seated.has(s.id))
    .sort((a, b) => PRIORITY[b.state] - PRIORITY[a.state] || firstSeen(a, b));
  const overflow: string[] = [];
  for (const s of waiting) {
    const free = slots.indexOf(null);
    if (free >= 0) {
      slots[free] = s.id;
      continue;
    }
    let weakest = -1;
    for (let i = 0; i < slots.length; i++) {
      const occupant = byId.get(slots[i] as string) as GameSession;
      if (
        weakest < 0 ||
        byUrgency(occupant, byId.get(slots[weakest] as string) as GameSession) > 0
      ) {
        weakest = i;
      }
    }
    const loser = byId.get(slots[weakest] as string) as GameSession;
    if (PRIORITY[s.state] > PRIORITY[loser.state]) {
      overflow.push(loser.id);
      slots[weakest] = s.id;
    } else overflow.push(s.id);
  }
  return [slots, overflow];
}

const sameLayout = (a: GameLayout, b: GameLayout): boolean =>
  JSON.stringify([Object.entries(a.districts).sort(), Object.entries(a.sessions).sort()]) ===
  JSON.stringify([Object.entries(b.districts).sort(), Object.entries(b.sessions).sort()]);

export function toGameState(input: GameInput): GameWorldState {
  const { now } = input;
  const helpers = new Map<string, number>();
  for (const agent of input.agents) {
    if (agent.type !== "subagent" || agent.ended_at) continue;
    if (agent.status === "working" || isAgentAwaitingInput(agent)) {
      helpers.set(agent.session_id, (helpers.get(agent.session_id) ?? 0) + 1);
    }
  }

  const all: GameSession[] = input.sessions.map((session) => {
    const repo = (session.cwd && input.repos[session.cwd]) || {
      root: session.cwd || "(no folder)",
      name: (session.cwd || "(no folder)").split("/").filter(Boolean).pop() || "(no folder)",
    };
    const state = gameStateOf(session, now);
    const lastActivity = lastActivityMs(session);
    const active = helpers.get(session.id) ?? 0;
    const h = hashString(session.id);
    const events = input.activity[session.id] ?? 0;
    return {
      id: session.id,
      name: session.name?.trim() || session.id.slice(0, 8),
      district: repo.root,
      repoName: repo.name,
      state,
      since:
        state === "perm" || state === "wait"
          ? time(session.awaiting_input_since) || lastActivity
          : lastActivity,
      lastActivity,
      subs: state === "work" ? Math.min(3, active) : 0,
      extraSubs: state === "work" ? Math.max(0, active - 3) : 0,
      burn: state === "work" ? Math.max(0.15, Math.min(1, events / FULL_BURN_EVENTS)) : 0,
      slot: null,
      floors: floorsForCost(session.cost),
      look: h || 1,
      phase: (h % 1000) / 100,
      reason: sessionAwaitingReason(session),
      session,
    };
  });

  const visible = all.filter((s) => s.state !== "hidden");
  const byDistrict = new Map<string, GameSession[]>();
  for (const s of visible) {
    const list = byDistrict.get(s.district);
    if (list) list.push(s);
    else byDistrict.set(s.district, [s]);
  }

  // District slots: a district on the map keeps its slot. A new one takes the
  // lowest slot no visible district holds, which keeps the map compact.
  const layout: GameLayout = { districts: {}, sessions: {} };
  const taken = new Set<number>();
  const keys = [...byDistrict.keys()].sort((a, b) => {
    const first = (key: string) =>
      Math.min(...(byDistrict.get(key) as GameSession[]).map((s) => time(s.session.started_at)));
    return first(a) - first(b) || a.localeCompare(b);
  });
  for (const key of keys) {
    const slot = input.layout.districts[key];
    if (slot !== undefined && Number.isInteger(slot) && slot >= 0 && !taken.has(slot)) {
      layout.districts[key] = slot;
      taken.add(slot);
    }
  }
  for (const key of keys) {
    if (key in layout.districts) continue;
    const slot = lowestFree(taken);
    layout.districts[key] = slot;
    taken.add(slot);
  }

  const districts: GameDistrict[] = keys.map((key) => {
    const sessions = byDistrict.get(key) as GameSession[];
    const [slots, overflowIds] = seatSessions(input.layout.sessions[key], sessions);
    layout.sessions[key] = slots;
    slots.forEach((id, i) => {
      const s = id && sessions.find((x) => x.id === id);
      if (s) s.slot = i;
    });
    const repoName = sessions[0]?.repoName ?? key;
    const override = input.styleOverrides[repoName] ?? input.styleOverrides[key];
    return {
      key,
      name: repoName,
      style: isStyleId(override) ? override : styleForRepo(repoName),
      slot: layout.districts[key] ?? 0,
      overflow: sessions.filter((s) => overflowIds.includes(s.id)).sort(byUrgency),
    };
  });

  return {
    districts: districts.sort((a, b) => a.slot - b.slot),
    sessions: visible,
    hidden: all.filter((s) => s.state === "hidden"),
    layout,
    layoutChanged: !sameLayout(layout, input.layout),
  };
}

/** Sessions that need you, longest-waiting first. */
export function needyQueue(state: GameWorldState): GameSession[] {
  return state.sessions.filter((s) => needsYou(s.state)).sort((a, b) => a.since - b.since);
}

// ---------- scoring ----------

export const STREAK_WINDOW_S = 40;
export const MAX_STREAK_MULTIPLIER = 4;

export interface Score {
  points: number;
  streak: number;
  /** Epoch ms of the last unblock, 0 if none. */
  lastUnblock: number;
}

/**
 * Coins for unblocking a session: 50, plus a speed bonus that fades to zero
 * after about a minute of waiting, times a streak multiplier (up to x4) for
 * consecutive unblocks within 40 s. Rewards how fast *you* unblock agents.
 */
export function scoreUnblock(
  score: Score,
  secondsWaited: number,
  now: number
): { score: Score; awarded: number; bonus: number } {
  const bonus = Math.max(0, Math.round(50 - Math.max(0, secondsWaited) * 0.8));
  const streak =
    score.lastUnblock && now - score.lastUnblock < STREAK_WINDOW_S * 1000 ? score.streak + 1 : 1;
  const awarded = (50 + bonus) * Math.min(streak, MAX_STREAK_MULTIPLIER);
  return {
    score: { points: score.points + awarded, streak, lastUnblock: now },
    awarded,
    bonus,
  };
}

/**
 * Sessions that just stopped needing you because work resumed: the unblocks to
 * reward. A session that ended or went cold while waiting earns nothing.
 */
export function findUnblocks(
  before: Map<string, { state: GameStateName; since: number }>,
  after: GameSession[]
): { session: GameSession; waitedSince: number }[] {
  const out: { session: GameSession; waitedSince: number }[] = [];
  for (const s of after) {
    const prev = before.get(s.id);
    if (prev && needsYou(prev.state) && s.state === "work") {
      out.push({ session: s, waitedSince: prev.since });
    }
  }
  return out;
}
