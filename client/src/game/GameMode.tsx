/**
 * @file GameMode.tsx
 * @description Game mode route: a full-screen hex-map view of every session.
 * This component owns the data (CCAM sessions, agents and live events, or the
 * demo source), turns it into a GameWorldState, hands that to the canvas
 * engine, and renders the HUD (score, search, queue, card, toasts).
 * It adds no data collection; it is only another view.
 * @author Alex Krause
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import "@fontsource/fredoka/latin-500.css";
import "@fontsource/fredoka/latin-600.css";
import "@fontsource/nunito/latin-500.css";
import "@fontsource/nunito/latin-700.css";
import "@fontsource/nunito/latin-800.css";
import "./game.css";
import { api } from "../lib/api";
import { eventBus } from "../lib/eventBus";
import { getSoundPrefs } from "../lib/sound";
import type { Agent, DashboardEvent, WSMessage } from "../lib/types";
import { GameAudio, OVERVIEW_MUSIC } from "./audio";
import { DemoSource } from "./demo";
import { GameEngine, STATE_COLOR, type SkyMode } from "./engine";
import {
  FULL_BURN_EVENTS,
  VISIBLE_WINDOW_MS,
  findUnblocks,
  lastActivityMs,
  needsYou,
  needyQueue,
  scoreUnblock,
  toGameState,
  type GameLayout,
  type GameSession,
  type GameStateName,
  type GameWorldState,
  type LiveSession,
  type RepoInfo,
  type Score,
} from "./mapState";
import { STYLES } from "./styles";
import { gameApi, jumpToSession, replyState, replyToSession } from "./warp";

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** A command that reopens a Claude Code session in any terminal, or null. */
function resumeCommand(session: LiveSession): string | null {
  if (session.provider && session.provider !== "claude") return null;
  // The quoting is for POSIX shells, and an id that could read as an option is refused.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(session.id)) return null;
  if (/^win/i.test(navigator.platform)) return null;
  const resume = `claude --resume ${shellQuote(session.id)}`;
  return session.cwd ? `cd -- ${shellQuote(session.cwd)} && ${resume}` : resume;
}

const STATE_LABEL: Record<GameStateName, string> = {
  wait: "waiting for your reply",
  perm: "needs permission",
  error: "stopped on an error",
  done: "finished, flag is up",
  work: "working",
  stale: "cold for days",
  hidden: "archived",
};
const REASON_TEXT: Record<string, string> = {
  notification: "It needs your permission or has a notice for you.",
  stop: "It finished its turn and is waiting for your reply.",
  session_start: "It just started and is waiting for your first message.",
  interrupted: "It was interrupted and is waiting for you.",
};

const SCORE_KEY = "ccam.game.points";
const PREFS_KEY = "ccam.game.prefs";
const ACTIVITY_WINDOW_MS = 60_000;
const REFRESH_MS = 60_000;
const LEVEL_POINTS = 300;

interface Prefs {
  quiet: boolean;
  sky: SkyMode;
}

function readPrefs(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") as Partial<Prefs>;
    return { quiet: !!raw.quiet, sky: raw.sky === 1 || raw.sky === 2 ? raw.sky : 0 };
  } catch {
    return { quiet: false, sky: 0 };
  }
}

function writePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* private mode: preferences just don't persist */
  }
}

function readPoints(): number {
  try {
    return Math.max(0, Math.floor(Number(localStorage.getItem(SCORE_KEY)) || 0));
  } catch {
    return 0;
  }
}

export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const lastLine = (text: string | null | undefined): string => {
  // Harness messages (task notifications, command wrappers) arrive as tagged
  // lines; they are not something the person said.
  const lines = (text || "").split("\n").filter((l) => l.trim() && !l.trim().startsWith("<"));
  const line = lines[lines.length - 1] || "";
  return line.length > 260 ? `${line.slice(0, 259)}…` : line;
};

interface Toast {
  id: number;
  text: string;
}

function Row({ s, detail, onPick }: { s: GameSession; detail: string; onPick: () => void }) {
  return (
    <button type="button" onClick={onPick}>
      <span className="gm-dot" style={{ background: STATE_COLOR[s.state] }} />
      <span className="gm-row-text">
        <span className="gm-row-name">{s.name}</span>
        <span className="gm-sub">
          {s.repoName} · {detail}
        </span>
      </span>
    </button>
  );
}

export default function GameMode() {
  const [params] = useSearchParams();
  const demoMode = params.get("demo") === "1";
  const navigate = useNavigate();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const audioRef = useRef<GameAudio | null>(null);
  const demoRef = useRef<DemoSource | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const replyRef = useRef<HTMLTextAreaElement | null>(null);
  const lastBeaconRef = useRef<string | null>(null);
  const [reply, setReply] = useState("");
  const [canReply, setCanReply] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // Raw data lives in refs: it changes many times a second and only the
  // derived GameWorldState should cause a render.
  const sessionsRef = useRef(new Map<string, LiveSession>());
  const agentsRef = useRef(new Map<string, Agent>());
  const eventsRef = useRef(new Map<string, number[]>());
  const reposRef = useRef<Record<string, RepoInfo>>({});
  const pendingReposRef = useRef(new Set<string>());
  const stylesRef = useRef<Record<string, string>>({});
  const layoutRef = useRef<GameLayout>({ districts: {}, sessions: {} });
  const readyRef = useRef(false);
  const dirtyRef = useRef(true);
  const seenRef = useRef<Map<string, { state: GameStateName; since: number }> | null>(null);
  const scoreRef = useRef<Score>({ points: readPoints(), streak: 0, lastUnblock: 0 });

  const [world, setWorld] = useState<GameWorldState | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [overflowKey, setOverflowKey] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [score, setScore] = useState<Score>(scoreRef.current);
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  const [entered, setEntered] = useState(() => readPrefs().quiet);
  const [muted, setMuted] = useState(() => readPrefs().quiet);
  const [query, setQuery] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [, setClock] = useState(0);

  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-3), { id, text }]);
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 2700);
  }, []);

  // ---------- derive the world ----------

  const recompute = useCallback(() => {
    if (!readyRef.current) return;
    const now = Date.now();
    const repos = reposRef.current;
    let sessions: LiveSession[];
    let agents: Agent[];
    const activity: Record<string, number> = {};

    const demo = demoRef.current;
    if (demo) {
      const snap = demo.snapshot();
      sessions = snap.sessions;
      agents = snap.agents;
      Object.assign(activity, snap.activity);
    } else {
      for (const [id, stamps] of eventsRef.current) {
        const recent = stamps.filter((t) => now - t < ACTIVITY_WINDOW_MS);
        if (recent.length) {
          eventsRef.current.set(id, recent);
          activity[id] = recent.length;
        } else eventsRef.current.delete(id);
      }
      agents = [...agentsRef.current.values()];
      // A session whose folder has not been resolved to a repo yet waits one
      // round, so a town never appears in one place and then moves.
      const unknown: string[] = [];
      sessions = [...sessionsRef.current.values()].filter((s) => {
        if (!s.cwd || repos[s.cwd]) return true;
        const recent = s.status === "active" || now - lastActivityMs(s) < VISIBLE_WINDOW_MS;
        if (recent && !pendingReposRef.current.has(s.cwd)) unknown.push(s.cwd);
        return !recent;
      });
      if (unknown.length) {
        const cwds = [...new Set(unknown)].slice(0, 500);
        cwds.forEach((cwd) => pendingReposRef.current.add(cwd));
        gameApi
          .repos(cwds)
          .then(({ repos: found }) => Object.assign(reposRef.current, found))
          .catch(() => {
            // Without the server helper, fall back to one town per folder.
            for (const cwd of cwds) {
              reposRef.current[cwd] = {
                root: cwd,
                name: cwd.split("/").filter(Boolean).pop() || cwd,
              };
            }
          })
          .finally(() => {
            cwds.forEach((cwd) => pendingReposRef.current.delete(cwd));
            dirtyRef.current = true;
          });
      }
    }

    const next = toGameState({
      sessions,
      agents,
      activity,
      repos,
      styleOverrides: stylesRef.current,
      layout: layoutRef.current,
      now,
    });
    layoutRef.current = next.layout;
    if (next.layoutChanged && !demo) void gameApi.saveLayout(next.layout).catch(() => {});

    // What changed since last time: new beacons to announce, unblocks to reward.
    const before = seenRef.current;
    if (before) {
      const districtName = new Map(next.districts.map((d) => [d.key, d.name]));
      let lit = false;
      for (const s of next.sessions) {
        const prev = before.get(s.id);
        if (!needsYou(s.state) || (prev && needsYou(prev.state))) continue;
        lit = true;
        toast(
          s.state === "perm"
            ? `${s.name} needs a stamp`
            : s.state === "error"
              ? `${s.name} stopped on an error`
              : `Beacon lit in ${districtName.get(s.district) ?? s.repoName}: ${s.name}`
        );
      }
      // CCAM's own sound cues already chime for these when they are enabled.
      if (lit && !getSoundPrefs().enabled) audioRef.current?.chime();
      let current = scoreRef.current;
      for (const { session, waitedSince } of findUnblocks(before, next.sessions)) {
        const result = scoreUnblock(current, (now - waitedSince) / 1000, now);
        current = result.score;
        toast(
          `+${result.awarded} ${result.bonus > 25 ? "quick reply!" : "unblocked"} · ${session.name}`
        );
        audioRef.current?.coin();
      }
      if (current !== scoreRef.current) {
        scoreRef.current = current;
        setScore(current);
        try {
          localStorage.setItem(SCORE_KEY, String(current.points));
        } catch {
          /* points just don't persist */
        }
      }
    }
    // Start announcing only once every folder has been resolved; until then
    // sessions are still arriving on the map and none of that is news.
    seenRef.current =
      before || pendingReposRef.current.size === 0
        ? new Map(
            [...next.sessions, ...next.hidden].map((s) => [
              s.id,
              { state: s.state, since: s.since },
            ])
          )
        : null;

    engineRef.current?.setState(next);
    setWorld(next);
  }, [toast]);

  // ---------- engine ----------

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const audio = new GameAudio();
    audio.muted = readPrefs().quiet;
    audioRef.current = audio;
    const engine = new GameEngine(canvas, {
      onSelect: (id) => {
        setOpenId(id);
        if (id) lastBeaconRef.current = id;
        if (!id) {
          setOverflowKey(null);
          engine.setGhost(null);
        }
      },
      onDistrict: (district) => {
        audio.setMusic(district ? STYLES[district.style].mus : OVERVIEW_MUSIC);
      },
      onOverflow: (key) => {
        setOpenId(null);
        setOverflowKey(key);
      },
    });
    engine.skyMode = readPrefs().sky;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    engine.reducedMotion = !!motion?.matches;
    const onMotion = () => {
      engine.reducedMotion = !!motion?.matches;
    };
    motion?.addEventListener?.("change", onMotion);
    engineRef.current = engine;
    engine.start();
    // Canvas text does not trigger a font download by itself.
    void document.fonts?.load("600 17px Fredoka");
    void document.fonts?.load("800 12px Nunito");
    void document.fonts?.load("700 12px Nunito");
    (window as unknown as { __ccamGame?: unknown }).__ccamGame = { engine, audio };
    return () => {
      motion?.removeEventListener?.("change", onMotion);
      engine.destroy();
      audio.destroy();
      engineRef.current = null;
      audioRef.current = null;
    };
  }, [toast]);

  // ---------- data ----------

  useEffect(() => {
    let cancelled = false;
    let stopDemo: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let refresh: ReturnType<typeof setInterval> | undefined;
    readyRef.current = false;
    seenRef.current = null;
    dirtyRef.current = true;

    if (demoMode) {
      const demo = new DemoSource();
      demoRef.current = demo;
      reposRef.current = { ...demo.repos };
      stylesRef.current = { ...demo.styles };
      layoutRef.current = demo.layout;
      readyRef.current = true;
      stopDemo = demo.run(() => {
        dirtyRef.current = true;
      });
    } else {
      demoRef.current = null;
      const merge = (session: LiveSession) => {
        const old = sessionsRef.current.get(session.id);
        // WebSocket rows lack the computed fields (cost, last_activity,
        // prompt_preview) that the list endpoint adds, so keep the old ones.
        sessionsRef.current.set(session.id, old ? { ...old, ...session } : session);
      };
      const loadLists = async () => {
        const [sessions, working] = await Promise.all([
          api.sessions.list({ limit: 2000 }),
          api.agents.list({ status: "working", limit: 1000 }),
        ]);
        if (cancelled) return;
        sessions.sessions.forEach((s) => merge(s as LiveSession));
        const fresh = new Map(working.agents.map((a) => [a.id, a]));
        for (const [id, agent] of agentsRef.current) {
          // An agent the server no longer reports as working has finished.
          if (agent.status === "working" && !fresh.has(id)) agentsRef.current.delete(id);
        }
        fresh.forEach((agent, id) => agentsRef.current.set(id, agent));
        dirtyRef.current = true;
      };
      Promise.all([
        loadLists(),
        gameApi.layout().then(
          ({ layout }) => {
            layoutRef.current = layout;
          },
          () => {}
        ),
        gameApi.styles().then(
          ({ styles }) => {
            stylesRef.current = styles;
          },
          () => {}
        ),
      ])
        .then(() => {
          if (cancelled) return;
          readyRef.current = true;
          dirtyRef.current = true;
        })
        .catch((error: unknown) => {
          if (!cancelled) setLoadError(error instanceof Error ? error.message : "Could not load");
        });
      refresh = setInterval(() => void loadLists().catch(() => {}), REFRESH_MS);
      unsubscribe = eventBus.subscribe((msg: WSMessage) => {
        if (msg.type === "session_created" || msg.type === "session_updated") {
          merge(msg.data as LiveSession);
        } else if (msg.type === "agent_created" || msg.type === "agent_updated") {
          const agent = msg.data as Agent;
          agentsRef.current.set(agent.id, agent);
        } else if (msg.type === "new_event") {
          const event = msg.data as DashboardEvent;
          const stamps = eventsRef.current.get(event.session_id) ?? [];
          if (stamps.length < FULL_BURN_EVENTS * 4) stamps.push(Date.now());
          eventsRef.current.set(event.session_id, stamps);
        } else return;
        dirtyRef.current = true;
      });
    }

    // One steady pulse: redraw state when something changed, and at least
    // once a second so smoke rates, timers and age-based states stay current.
    let lastRun = 0;
    const pulse = setInterval(() => {
      const now = Date.now();
      if (!dirtyRef.current && now - lastRun < 1000) return;
      dirtyRef.current = false;
      lastRun = now;
      recompute();
      setClock((n) => n + 1);
    }, 250);

    return () => {
      cancelled = true;
      clearInterval(pulse);
      clearInterval(refresh);
      stopDemo?.();
      unsubscribe?.();
    };
  }, [demoMode, recompute]);

  // ---------- actions ----------

  const find = useCallback(
    (id: string | null): GameSession | null =>
      (id &&
        (world?.sessions.find((s) => s.id === id) ?? world?.hidden.find((s) => s.id === id))) ||
      null,
    [world]
  );

  const pick = useCallback(
    (s: GameSession) => {
      const engine = engineRef.current;
      if (!engine) return;
      setOverflowKey(null);
      if (engine.hasBuilding(s.id)) {
        engine.setGhost(null);
        engine.flyTo(s.id, true);
        return;
      }
      // No building: a hidden session gets a ghost plot in its town, if the
      // town is on the map; either way the card opens.
      const ghost = s.state === "hidden" && engine.setGhost(s);
      if (ghost) engine.flyTo(s.id, true);
      else {
        engine.flyToDistrict(s.district);
        setOpenId(s.id);
        if (s.state === "hidden") toast("That town is off the map (quiet for over a week)");
      }
    },
    [toast]
  );

  const nextBeacon = useCallback(
    (skipId?: string) => {
      const all = world ? needyQueue(world) : [];
      // The card opens only when the camera lands, so step from the last stop
      // asked for (or the last building opened): pressing again mid-flight
      // still moves on. Wraps round after the last one.
      const from = skipId ?? lastBeaconRef.current ?? openId;
      const at = all.findIndex((s) => s.id === from);
      const queue = [...all.slice(at + 1), ...all.slice(0, at + 1)].filter((s) => s.id !== skipId);
      const next = queue[0];
      lastBeaconRef.current = next?.id ?? null;
      if (next) pick(next);
      else if (!skipId) toast("No beacons lit. Enjoy the view.");
      return Boolean(next);
    },
    [world, openId, pick, toast]
  );

  const jump = useCallback(
    async (s: GameSession) => {
      const demo = demoRef.current;
      if (demo) {
        toast("Demo: this would jump to the session's Warp tab");
        if (demo.resolve(s.id)) {
          dirtyRef.current = true;
          setOpenId(null);
        }
        return;
      }
      // Only Warp gives a session a link to its own pane. Any other terminal
      // (and a Warp pane that has gone away) falls back to the session's page.
      const page = `/sessions/${encodeURIComponent(s.id)}`;
      if (!s.session.terminal_focus_url) {
        navigate(page);
        return;
      }
      const result = await jumpToSession(s.id);
      if (!result.ok) {
        toast("Warp could not find that pane. Opening the session in CCAM.");
        navigate(page);
      }
    },
    [toast, navigate]
  );

  const copyResume = useCallback(
    async (s: GameSession) => {
      const command = resumeCommand(s.session);
      if (!command) return;
      try {
        await navigator.clipboard.writeText(command);
        toast("Resume command copied. Paste it in any terminal.");
      } catch {
        toast(command);
      }
    },
    [toast]
  );

  const enter = useCallback(
    (quiet: boolean) => {
      const next = { ...prefs, quiet };
      setPrefs(next);
      writePrefs(next);
      setMuted(quiet);
      audioRef.current?.setMuted(quiet);
      if (!quiet) audioRef.current?.start();
      setEntered(true);
    },
    [prefs]
  );

  const toggleMute = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const nextMuted = audio.started ? !muted : false;
    audio.start();
    audio.setMuted(nextMuted);
    setMuted(nextMuted);
    const next = { ...prefs, quiet: nextMuted };
    setPrefs(next);
    writePrefs(next);
  }, [muted, prefs]);

  const cycleSky = useCallback(() => {
    const sky = ((prefs.sky + 1) % 3) as SkyMode;
    if (engineRef.current) engineRef.current.skyMode = sky;
    const next = { ...prefs, sky };
    setPrefs(next);
    writePrefs(next);
    toast(["Day and night cycle", "Locked to afternoon", "Locked to night"][sky] ?? "");
  }, [prefs, toast]);

  const open = find(openId);
  const openNeedy = open && needsYou(open.state) ? open.id : null;

  // A reply box is offered only while the session's reply hook is waiting, so
  // what is typed here is sure to reach the terminal session.
  useEffect(() => {
    setReply("");
    setCanReply(false);
    setSaid(null);
    if (!openNeedy) return;
    if (demoRef.current) {
      setCanReply(true);
      return;
    }
    let live = true;
    const check = () =>
      void replyState(openNeedy).then((state) => {
        if (!live) return;
        setCanReply(state.listening);
        setSaid(state.said);
      });
    check();
    const timer = window.setInterval(check, 4000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [openNeedy]);

  const sendReply = useCallback(async () => {
    const text = reply.trim();
    if (!open || !text || sending) return;
    const demo = demoRef.current;
    if (demo) {
      if (demo.resolve(open.id)) dirtyRef.current = true;
    } else {
      setSending(true);
      const result = await replyToSession(open.id, text);
      setSending(false);
      if (!result.ok) {
        toast(`Not sent: ${result.message}`);
        return;
      }
    }
    setReply("");
    setCanReply(false);
    toast(`Reply sent to ${open.name}`);
    if (!nextBeacon(open.id)) setOpenId(null);
  }, [reply, open, sending, toast, nextBeacon]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) {
        if (e.key === "Escape") target.blur();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (e.key === "Escape") {
        setOpenId(null);
        setOverflowKey(null);
        engineRef.current?.setGhost(null);
      } else if (key === "h") nextBeacon();
      else if (key === "j" && open) void jump(open);
      else if (key === "r" && replyRef.current) {
        e.preventDefault();
        replyRef.current.focus();
      } else if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [nextBeacon, jump, open]);

  // ---------- HUD ----------

  const now = Date.now();
  const queue = useMemo(() => (world ? needyQueue(world) : []), [world]);
  const hits = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !world) return [];
    const styleOf = new Map(world.districts.map((d) => [d.key, STYLES[d.style].label]));
    return [...world.sessions, ...world.hidden]
      .filter((s) =>
        [s.name, s.repoName, s.session.cwd, styleOf.get(s.district), s.session.prompt_preview, s.id]
          .join(" ")
          .toLowerCase()
          .includes(q)
      )
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .slice(0, 12);
  }, [query, world]);
  const overflowDistrict = world?.districts.find((d) => d.key === overflowKey) ?? null;
  const openDistrict = open ? world?.districts.find((d) => d.key === open.district) : undefined;
  const level = 1 + Math.floor(score.points / LEVEL_POINTS);
  const streakLive = score.streak > 1 && now - score.lastUnblock < 40_000;

  return (
    <div className="game-mode">
      <canvas ref={canvasRef} aria-label="Map of your Claude Code sessions" />

      <div className="gm-hud">
        <div className="gm-brand gm-sticker">
          <h1>Agent Town</h1>
          <span className="gm-stat" title="Coins for unblocking agents quickly">
            <span className="gm-coin" />
            <span data-testid="gm-points">{score.points}</span>
          </span>
          <span className="gm-stat">
            Lv {level}{" "}
            <span className="gm-lvlbar">
              <i style={{ width: `${(score.points % LEVEL_POINTS) / (LEVEL_POINTS / 100)}%` }} />
            </span>
          </span>
          {streakLive && <span className="gm-stat gm-streak">×{score.streak} streak</span>}
          {demoMode && <span className="gm-demo">demo data</span>}
        </div>
        <div className="gm-tools">
          <div className="gm-search-wrap">
            <input
              ref={searchRef}
              className="gm-search"
              placeholder="Search sessions or repos…"
              autoComplete="off"
              aria-label="Search sessions"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.trim() && (
              <div className="gm-results gm-sticker gm-list">
                {hits.length ? (
                  hits.map((s) => (
                    <Row
                      key={s.id}
                      s={s}
                      detail={STATE_LABEL[s.state]}
                      onPick={() => {
                        pick(s);
                        setQuery("");
                      }}
                    />
                  ))
                ) : (
                  <p className="gm-sub" style={{ margin: "8px 10px" }}>
                    No sessions match.
                  </p>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="gm-sticker gm-ib"
            onClick={cycleSky}
            aria-label={`Time of day: ${["cycling", "day", "night"][prefs.sky]}`}
          >
            {["◐", "☀", "☾"][prefs.sky]}
          </button>
          <button
            type="button"
            className="gm-sticker gm-ib"
            onClick={toggleMute}
            aria-label={muted ? "Turn music on" : "Mute music"}
          >
            {muted ? "×" : "♪"}
          </button>
          <Link
            to="/"
            className="gm-sticker gm-ib"
            aria-label="Exit game mode"
            title="Exit game mode"
          >
            ⏏
          </Link>
        </div>
      </div>

      <div className="gm-queue gm-sticker gm-list">
        <h2>Beacons lit</h2>
        {queue.length ? (
          queue.map((s) => (
            <Row key={s.id} s={s} detail={formatAgo(now - s.since)} onPick={() => pick(s)} />
          ))
        ) : (
          <p className="gm-empty">
            {loadError
              ? `Couldn't load sessions: ${loadError}`
              : world
                ? "All quiet. Smoke is rising."
                : "Surveying the land…"}
          </p>
        )}
      </div>

      {overflowDistrict && overflowDistrict.overflow.length > 0 && (
        <div className="gm-overflow gm-sticker gm-list">
          <h2>More in {overflowDistrict.name}</h2>
          {overflowDistrict.overflow.map((s) => (
            <Row
              key={s.id}
              s={s}
              detail={`${STATE_LABEL[s.state]} · ${formatAgo(now - s.lastActivity)} ago`}
              onPick={() => pick(s)}
            />
          ))}
        </div>
      )}

      <button
        type="button"
        className="gm-honk"
        onClick={() => nextBeacon()}
        aria-label="Fly to the next session that needs you"
      >
        Next
        <br />
        beacon
        <b data-testid="gm-badge">{queue.length}</b>
      </button>

      <div
        className={`gm-card gm-sticker${open ? " gm-open" : ""}`}
        role="dialog"
        aria-live="polite"
        aria-hidden={!open}
      >
        <button
          type="button"
          className="gm-close"
          aria-label="Close"
          onClick={() => {
            setOpenId(null);
            engineRef.current?.setGhost(null);
          }}
        >
          ✕
        </button>
        {open && (
          <div>
            <h3>{open.name}</h3>
            <div className="gm-sub">
              {open.repoName}
              {openDistrict ? ` · ${STYLES[openDistrict.style].label}` : ""} ·{" "}
              <b style={{ color: STATE_COLOR[open.state] }}>{STATE_LABEL[open.state]}</b>
            </div>
            <div className="gm-meter">
              {needsYou(open.state) && (
                <span>
                  Waiting <b>{formatAgo(now - open.since)}</b>
                </span>
              )}
              {open.state === "work" && (
                <span>
                  Helpers <b>{open.subs + open.extraSubs}</b>
                </span>
              )}
              {open.state === "work" && (
                <span>
                  Activity <b>{Math.round(open.burn * 100)}%</b>
                </span>
              )}
              {!needsYou(open.state) && open.state !== "work" && (
                <span>
                  Last active <b>{formatAgo(now - open.lastActivity)} ago</b>
                </span>
              )}
              {open.session.model && (
                <span>
                  Model <b>{open.session.model.replace(/^claude-/, "")}</b>
                </span>
              )}
              {typeof open.session.cost === "number" && open.session.cost > 0 && (
                <span>
                  Cost <b>${open.session.cost.toFixed(2)}</b>
                </span>
              )}
            </div>
            <div className="gm-msg">
              {open.state === "error"
                ? "It stopped on an error."
                : open.reason
                  ? REASON_TEXT[open.reason]
                  : needsYou(open.state)
                    ? "It is waiting for you."
                    : open.state === "work"
                      ? open.subs + open.extraSubs > 0
                        ? "Running. Helper buildings are busy, carts are on the rails."
                        : "Running."
                      : open.state === "done"
                        ? "Done. The flag is up."
                        : open.slot === null && open.state !== "hidden"
                          ? "Quiet. Its town is full, so it has no building."
                          : "Quiet for a while."}
              {said && needsYou(open.state) && <div className="gm-said">{said}</div>}
              {lastLine(open.session.prompt_preview) && (
                <small>You last said: {lastLine(open.session.prompt_preview)}</small>
              )}
            </div>
            {canReply && needsYou(open.state) && (
              <div className="gm-reply">
                <textarea
                  ref={replyRef}
                  value={reply}
                  rows={2}
                  maxLength={20000}
                  placeholder="Reply here (R). Enter sends, Shift+Enter for a new line."
                  aria-label={`Reply to ${open.name}`}
                  onChange={(e) => setReply(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void sendReply();
                    }
                  }}
                />
                <button
                  type="button"
                  className="gm-btn gm-go"
                  disabled={!reply.trim() || sending}
                  onClick={() => void sendReply()}
                >
                  {sending ? "Sending" : "Send"}
                </button>
              </div>
            )}
            <div className="gm-row">
              {(demoMode || open.session.terminal_focus_url) && (
                <button
                  type="button"
                  className={`gm-btn${canReply ? "" : " gm-go"}`}
                  onClick={() => void jump(open)}
                >
                  Jump to Warp
                </button>
              )}
              {!demoMode && (
                <Link
                  className={`gm-btn${open.session.terminal_focus_url ? "" : " gm-go"}`}
                  to={`/sessions/${encodeURIComponent(open.id)}`}
                >
                  Open in CCAM
                </Link>
              )}
              {!demoMode && !open.session.terminal_focus_url && resumeCommand(open.session) && (
                <button type="button" className="gm-btn" onClick={() => void copyResume(open)}>
                  Copy resume command
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="gm-toasts">
        {toasts.map((t) => (
          <div key={t.id} className="gm-toast gm-sticker">
            {t.text}
          </div>
        ))}
      </div>

      <div className="gm-note">
        {demoMode ? "Demo sessions · " : ""}drag, zoom, tap a building · H next beacon · R reply · /
        search · J jump
      </div>

      {!entered && (
        <div className="gm-start">
          <div className="gm-sticker">
            <h2>Agent Town</h2>
            <p>
              Every repo is a town with its own style. Every session is a building in it. Beacons
              flare when one needs you.
            </p>
            <div className="gm-row">
              <button type="button" className="gm-btn gm-go" onClick={() => enter(false)}>
                Enter (music on)
              </button>
              <button type="button" className="gm-btn" onClick={() => enter(true)}>
                Enter quietly
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
