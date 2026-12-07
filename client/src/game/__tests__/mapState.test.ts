/**
 * @file mapState.test.ts
 * @description Unit tests for Game mode's pure mapping, layout and scoring.
 * @author Alex Krause
 */
import { describe, expect, it } from "vitest";
import type { Agent } from "../../lib/types";
import { DemoSource } from "../demo";
import {
  findUnblocks,
  gameStateOf,
  needyQueue,
  scoreUnblock,
  toGameState,
  type GameInput,
  type GameLayout,
  type LiveSession,
} from "../mapState";
import { styleForRepo } from "../styles";
import { buildWorld, districtSlotHex, hexDistance, SESSION_SLOTS, SHED_DIRS } from "../world";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function session(id: string, over: Partial<LiveSession> = {}): LiveSession {
  return {
    id,
    name: id,
    status: "active",
    cwd: "/code/alpha",
    model: null,
    started_at: ago(2 * HOUR),
    ended_at: null,
    metadata: null,
    last_activity: ago(MIN),
    awaiting_input_since: null,
    awaiting_reason: null,
    ...over,
  };
}

function input(sessions: LiveSession[], over: Partial<GameInput> = {}): GameInput {
  return {
    sessions,
    agents: [],
    activity: {},
    repos: {},
    styleOverrides: {},
    layout: { districts: {}, sessions: {} },
    now: NOW,
    ...over,
  };
}

const helper = (id: string, sessionId: string, over: Partial<Agent> = {}): Agent => ({
  id,
  session_id: sessionId,
  name: id,
  type: "subagent",
  subagent_type: null,
  status: "working",
  task: null,
  current_tool: null,
  started_at: ago(MIN),
  ended_at: null,
  updated_at: ago(MIN),
  parent_agent_id: null,
  metadata: null,
  ...over,
});

describe("gameStateOf", () => {
  it("follows the spec's rule table", () => {
    const waiting = { awaiting_input_since: ago(MIN) };
    expect(gameStateOf(session("a", { ...waiting, awaiting_reason: "notification" }), NOW)).toBe(
      "perm"
    );
    for (const reason of ["stop", "session_start", "interrupted", "something-new", null]) {
      expect(gameStateOf(session("a", { ...waiting, awaiting_reason: reason }), NOW)).toBe("wait");
    }
    expect(gameStateOf(session("a", { status: "error" }), NOW)).toBe("error");
    expect(gameStateOf(session("a"), NOW)).toBe("work");
    expect(gameStateOf(session("a", { status: "completed", last_activity: ago(HOUR) }), NOW)).toBe(
      "done"
    );
    expect(
      gameStateOf(
        session("a", {
          status: "completed",
          last_activity: ago(2 * DAY),
          started_at: ago(3 * DAY),
        }),
        NOW
      )
    ).toBe("stale");
    expect(gameStateOf(session("a", { status: "abandoned", last_activity: ago(HOUR) }), NOW)).toBe(
      "stale"
    );
    expect(
      gameStateOf(
        session("a", {
          status: "completed",
          last_activity: ago(8 * DAY),
          started_at: ago(9 * DAY),
        }),
        NOW
      )
    ).toBe("hidden");
  });

  it("ignores an awaiting flag on a session that has ended", () => {
    const ended = session("a", {
      status: "completed",
      awaiting_input_since: ago(MIN),
      last_activity: ago(HOUR),
    });
    expect(gameStateOf(ended, NOW)).toBe("done");
  });

  it("uses updated_at when a WebSocket row carries no last_activity", () => {
    const row = session("a", {
      status: "completed",
      last_activity: undefined,
      started_at: ago(9 * DAY),
      updated_at: ago(HOUR),
    });
    expect(gameStateOf(row, NOW)).toBe("done");
  });
});

describe("toGameState", () => {
  it("groups sessions into districts by repo, falling back to the folder", () => {
    const state = toGameState(
      input(
        [
          session("a", { cwd: "/code/alpha" }),
          session("b", { cwd: "/code/alpha/worktrees/x" }),
          session("c", { cwd: "/tmp/loose" }),
        ],
        {
          repos: {
            "/code/alpha": { root: "/code/alpha", name: "alpha" },
            "/code/alpha/worktrees/x": { root: "/code/alpha", name: "alpha" },
          },
        }
      )
    );
    expect(state.districts.map((d) => [d.key, d.name])).toEqual([
      ["/code/alpha", "alpha"],
      ["/tmp/loose", "loose"],
    ]);
    expect(state.sessions.filter((s) => s.district === "/code/alpha")).toHaveLength(2);
  });

  it("picks styles from the override file, else a stable hash of the repo name", () => {
    const sessions = [session("a", { cwd: "/code/alpha" }), session("b", { cwd: "/code/beta" })];
    const state = toGameState(
      input(sessions, { styleOverrides: { alpha: "neon", beta: "nonsense" } })
    );
    expect(state.districts.find((d) => d.name === "alpha")?.style).toBe("neon");
    expect(state.districts.find((d) => d.name === "beta")?.style).toBe(styleForRepo("beta"));
    expect(styleForRepo("beta")).toBe(styleForRepo("beta"));
  });

  it("counts working helpers, draws at most three and reports the rest", () => {
    const agents = [1, 2, 3, 4, 5].map((n) => helper(`h${n}`, "a"));
    agents.push(helper("done", "a", { status: "completed", ended_at: ago(MIN) }));
    agents.push({ ...helper("main", "a"), type: "main" });
    const [s] = toGameState(input([session("a")], { agents })).sessions;
    expect([s?.subs, s?.extraSubs]).toEqual([3, 2]);
  });

  it("turns the 60 s event count into a 0-1 activity rate", () => {
    const sessions = [session("quiet"), session("busy"), session("flat-out")];
    const state = toGameState(input(sessions, { activity: { busy: 20, "flat-out": 400 } }));
    const burn = Object.fromEntries(state.sessions.map((s) => [s.id, s.burn]));
    expect(burn).toEqual({ quiet: 0.15, busy: 0.5, "flat-out": 1 });
  });

  it("hides week-old sessions but keeps them searchable", () => {
    const old = session("old", {
      status: "completed",
      last_activity: ago(9 * DAY),
      started_at: ago(10 * DAY),
    });
    const state = toGameState(input([session("a"), old]));
    expect(state.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(state.hidden.map((s) => s.id)).toEqual(["old"]);
  });

  it("orders the queue by who has waited longest", () => {
    const state = toGameState(
      input([
        session("recent", { awaiting_input_since: ago(MIN), awaiting_reason: "stop" }),
        session("oldest", { awaiting_input_since: ago(30 * MIN), awaiting_reason: "notification" }),
        session("working"),
      ])
    );
    expect(needyQueue(state).map((s) => s.id)).toEqual(["oldest", "recent"]);
  });
});

describe("layout stability", () => {
  const five = ["a", "b", "c", "d", "e"].map((id, i) =>
    session(id, { cwd: `/code/${id}`, started_at: ago((10 - i) * HOUR) })
  );

  it("is deterministic and does not reshuffle when the same data returns", () => {
    const first = toGameState(input(five));
    expect(first.layoutChanged).toBe(true);
    const again = toGameState(input([...five].reverse(), { layout: first.layout }));
    expect(again.layoutChanged).toBe(false);
    expect(again.layout).toEqual(first.layout);
  });

  it("keeps every district and session in place when others come and go", () => {
    const first = toGameState(input(five));
    const slotOf = (state: typeof first, key: string) =>
      state.districts.find((d) => d.key === key)?.slot;
    const without = toGameState(
      input(
        five.filter((s) => s.id !== "b"),
        { layout: first.layout }
      )
    );
    for (const key of ["/code/a", "/code/c", "/code/d", "/code/e"]) {
      expect(slotOf(without, key)).toBe(slotOf(first, key));
    }
    const newcomer = session("z", { cwd: "/code/z" });
    const withNew = toGameState(
      input([...five.filter((s) => s.id !== "b"), newcomer], { layout: without.layout })
    );
    expect(slotOf(withNew, "/code/z")).toBe(slotOf(first, "/code/b"));
    expect(slotOf(withNew, "/code/a")).toBe(slotOf(first, "/code/a"));
  });

  it("seats sessions in first-seen order and keeps their seats", () => {
    const sessions = [3, 1, 2].map((n) => session(`s${n}`, { started_at: ago((10 - n) * HOUR) }));
    const first = toGameState(input(sessions));
    expect(first.layout.sessions["/code/alpha"]?.slice(0, 3)).toEqual(["s1", "s2", "s3"]);
    const later = toGameState(
      input([...sessions.filter((s) => s.id !== "s1"), session("s4")], { layout: first.layout })
    );
    const slot = (id: string) => later.sessions.find((s) => s.id === id)?.slot;
    expect([slot("s2"), slot("s3"), slot("s4")]).toEqual([1, 2, 0]);
  });

  it("gives a session that needs you a building even when the district is full", () => {
    const cold = [1, 2, 3, 4, 5, 6].map((n) =>
      session(`cold${n}`, {
        status: "completed",
        last_activity: ago((1 + n) * DAY),
        started_at: ago(6 * DAY),
      })
    );
    const full = toGameState(input(cold));
    expect(full.districts[0]?.overflow).toHaveLength(0);
    const needy = session("needy", { awaiting_input_since: ago(MIN), awaiting_reason: "stop" });
    const anotherCold = session("cold7", {
      status: "completed",
      last_activity: ago(2 * DAY),
      started_at: ago(3 * DAY),
    });
    const next = toGameState(input([...cold, needy, anotherCold], { layout: full.layout }));
    const seated = (id: string) => next.sessions.find((s) => s.id === id)?.slot ?? null;
    expect(seated("needy")).not.toBeNull();
    // The coldest occupant gave up its seat; an equally cold newcomer evicts nobody.
    expect(next.districts[0]?.overflow.map((s) => s.id).sort()).toEqual(["cold6", "cold7"]);
    expect(
      cold.slice(0, 5).every((s) => seated(s.id) === full.sessions.find((x) => x.id === s.id)?.slot)
    ).toBe(true);
  });
});

describe("scoring", () => {
  it("pays 50 plus a speed bonus that fades with the wait", () => {
    const zero = { points: 0, streak: 0, lastUnblock: 0 };
    expect(scoreUnblock(zero, 0, NOW).awarded).toBe(100);
    expect(scoreUnblock(zero, 25, NOW).awarded).toBe(80);
    expect(scoreUnblock(zero, 600, NOW).awarded).toBe(50);
  });

  it("multiplies consecutive unblocks within 40 s, up to x4", () => {
    let score = { points: 0, streak: 0, lastUnblock: 0 };
    const awards = [0, 10, 20, 30, 39].map((s) => {
      const result = scoreUnblock(score, 600, NOW + s * 1000);
      score = result.score;
      return result.awarded;
    });
    expect(awards).toEqual([50, 100, 150, 200, 200]);
    expect(scoreUnblock(score, 600, NOW + 39_000 + 41_000).awarded).toBe(50);
  });

  it("rewards only sessions that went from needing you back to work", () => {
    const before = new Map([
      ["answered", { state: "wait" as const, since: NOW - 5000 }],
      ["ended", { state: "perm" as const, since: NOW - 5000 }],
      ["busy", { state: "work" as const, since: NOW }],
    ]);
    const after = toGameState(
      input([
        session("answered"),
        session("ended", { status: "completed" }),
        session("busy"),
        session("new"),
      ])
    ).sessions;
    expect(findUnblocks(before, after).map((u) => [u.session.id, u.waitedSince])).toEqual([
      ["answered", NOW - 5000],
    ]);
  });
});

describe("world", () => {
  it("keeps district slots apart and stable", () => {
    const hexes = Array.from({ length: 30 }, (_, i) => districtSlotHex(i));
    expect(districtSlotHex(7)).toEqual(hexes[7]);
    for (let i = 0; i < hexes.length; i++) {
      for (let j = i + 1; j < hexes.length; j++) {
        const [a, b] = [hexes[i] as [number, number], hexes[j] as [number, number]];
        expect(hexDistance(a[0], a[1], b[0], b[1])).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it("gives every building and outbuilding its own hex", () => {
    const cells = SESSION_SLOTS.flatMap(([q, r]) => [
      [q, r],
      ...SHED_DIRS.map(([a, b]) => [q + a, r + b]),
    ]);
    expect(new Set(cells.map((c) => c.join(","))).size).toBe(cells.length);
  });

  it("builds the same terrain for the same layout and clears ground under buildings", () => {
    const districts = [{ key: "a", slot: 0, style: "tudor" as const, usedSlots: [0, 1] }];
    const world = buildWorld(districts);
    expect(buildWorld(districts).tiles).toEqual(world.tiles);
    expect(world.tiles.filter((t) => t.type === "base")).toHaveLength(2 * 4 + 2);
    expect(buildWorld([{ ...districts[0]!, usedSlots: [0] }]).key).not.toBe(world.key);
  });
});

describe("demo source", () => {
  it("feeds the same mapper and shows every state the prototype had", () => {
    const demo = new DemoSource(() => NOW);
    const snap = demo.snapshot();
    const state = toGameState(
      input(snap.sessions, {
        agents: snap.agents,
        activity: snap.activity,
        repos: demo.repos,
        styleOverrides: demo.styles,
        layout: demo.layout as GameLayout,
      })
    );
    expect(state.districts.map((d) => d.style)).toEqual([
      "factory",
      "neon",
      "tudor",
      "desert",
      "alpine",
    ]);
    expect(state.sessions).toHaveLength(15);
    expect(new Set(state.sessions.map((s) => s.state))).toEqual(
      new Set(["work", "wait", "perm", "done", "stale"])
    );
    expect(demo.resolve("demo-webhook-retries")).toBe(true);
    expect(demo.resolve("demo-webhook-retries")).toBe(false);
  });
});
