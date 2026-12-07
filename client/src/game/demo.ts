/**
 * @file demo.ts
 * @description Fake data source for Game mode (`/game?demo=1`). It produces
 * ordinary CCAM sessions and agents and mutates them on a timer, so the demo
 * exercises the same mapping, layout and scoring code as live data.
 * @author Alex Krause
 */

import type { Agent } from "../lib/types";
import type { GameLayout, LiveSession, RepoInfo } from "./mapState";

const REPOS: [id: string, repo: string, style: string][] = [
  ["api", "payments-api", "factory"],
  ["ui", "design-system", "neon"],
  ["docs", "docs-site", "tudor"],
  ["data", "data-pipeline", "desert"],
  ["ml", "search-ranker", "alpine"],
];

const SESSIONS: [repo: string, name: string, prompt: string][] = [
  [
    "api",
    "flaky-tests",
    "Found 14 tests that depend on wall-clock time. Freeze the clock or rewrite them?",
  ],
  [
    "api",
    "webhook-retries",
    "Retries deliver twice when the receiver times out. Add an idempotency key?",
  ],
  ["api", "rate-limiter", "Token bucket is in. Run the one-hour load test now or after lunch?"],
  ["api", "db-migration", "Backfill is slow because of one missing index. Add it first?"],
  [
    "ui",
    "dark-mode-tokens",
    "Contrast fails on 6 of the grey tokens in dark mode. Darken the surface or lighten the text?",
  ],
  [
    "ui",
    "button-variants",
    "The ghost button has no visible focus ring on white. Use the brand outline?",
  ],
  ["ui", "icon-audit", "Replaced 97 of 100 icons. Ship it and track the last three?"],
  [
    "docs",
    "readme-rewrite",
    "README rewrite is done. Keep the long FAQ or cut it to five questions?",
  ],
  [
    "docs",
    "ccam-fork",
    "Rebased on upstream, 2 conflicts in the hooks module. Take theirs for the schema?",
  ],
  ["docs", "agent-town", "Night glow draws twice on beacons. Fix the glow pass, or keep it?"],
  [
    "data",
    "nightly-etl",
    "The nightly load now finishes in 40 minutes. Move the schedule to 02:00?",
  ],
  [
    "data",
    "dedupe-job",
    "Fuzzy match merges 3% of rows that are different customers. Raise the threshold?",
  ],
  ["data", "cost-report", "Storage cost draft sits finished. Resume or leave it?"],
  ["ml", "eval-harness", "Benchmarks from last week are still here. Resume or leave it?"],
  ["ml", "quant-export", "INT8 export drops recall by 1.8 points. Try per-channel quantization?"],
];

const INITIAL: Record<string, "wait" | "perm" | "done" | "stale"> = {
  "webhook-retries": "wait",
  "ccam-fork": "wait",
  "dark-mode-tokens": "perm",
  "icon-audit": "done",
  "cost-report": "stale",
  "eval-harness": "stale",
};

const iso = (ms: number): string => new Date(ms).toISOString();
const HOUR = 3600_000;

export interface DemoSnapshot {
  sessions: LiveSession[];
  agents: Agent[];
  activity: Record<string, number>;
}

export class DemoSource {
  readonly repos: Record<string, RepoInfo> = {};
  readonly styles: Record<string, string> = {};
  readonly layout: GameLayout = { districts: {}, sessions: {} };
  private sessions: LiveSession[] = [];
  private helpers = new Map<string, number>();
  private burn = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private now: () => number = Date.now) {
    REPOS.forEach(([id, repo, style], slot) => {
      const root = `/demo/${repo}`;
      this.repos[root] = { root, name: repo };
      this.styles[repo] = style;
      this.layout.districts[root] = slot;
      void id;
    });
    const t = now();
    this.sessions = SESSIONS.map(([repoId, name, prompt], i) => {
      const repo = REPOS.find((r) => r[0] === repoId) as (typeof REPOS)[number];
      const start = INITIAL[name];
      const session: LiveSession = {
        id: `demo-${name}`,
        name,
        status: start === "done" || start === "stale" ? "completed" : "active",
        cwd: `/demo/${repo[1]}`,
        model: ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"][i % 3] ?? null,
        started_at: iso(t - (40 - i) * HOUR),
        ended_at: null,
        metadata: null,
        prompt_preview: prompt,
        last_activity: iso(start === "stale" ? t - 60 * HOUR : start === "done" ? t - HOUR : t),
        cost: Math.round(0.3 * 1.4 ** i * 100) / 100,
        awaiting_input_since:
          start === "wait" || start === "perm" ? iso(t - (20 + i * 7) * 1000) : null,
        awaiting_reason: start === "wait" ? "stop" : start === "perm" ? "notification" : null,
        terminal_focus_url: null,
      };
      this.helpers.set(session.id, 1 + (i % 3));
      this.burn.set(session.id, 0.4 + ((i * 37) % 60) / 100);
      return session;
    });
    // One session shows the "+N" helper tag.
    this.helpers.set("demo-db-migration", 5);
  }

  snapshot(): DemoSnapshot {
    const agents: Agent[] = [];
    const activity: Record<string, number> = {};
    const t = iso(this.now());
    for (const s of this.sessions) {
      activity[s.id] = Math.round((this.burn.get(s.id) ?? 0) * 40);
      if (s.status !== "active" || s.awaiting_input_since) continue;
      for (let k = 0; k < (this.helpers.get(s.id) ?? 0); k++) {
        agents.push({
          id: `${s.id}-helper-${k}`,
          session_id: s.id,
          name: `helper ${k + 1}`,
          type: "subagent",
          subagent_type: "general-purpose",
          status: "working",
          task: null,
          current_tool: null,
          started_at: s.started_at,
          ended_at: null,
          updated_at: t,
          parent_agent_id: `${s.id}-main`,
          metadata: null,
        });
      }
    }
    return { sessions: this.sessions.map((s) => ({ ...s })), agents, activity };
  }

  /** Advance the simulation every second and report each change. */
  run(onChange: () => void): () => void {
    this.timer = setInterval(() => {
      this.tick();
      onChange();
    }, 1000);
    return () => clearInterval(this.timer);
  }

  /** Pretend the person answered in the terminal. Returns false if nothing was waiting. */
  resolve(id: string): boolean {
    const s = this.sessions.find((x) => x.id === id);
    if (!s || !s.awaiting_input_since) return false;
    s.awaiting_input_since = null;
    s.awaiting_reason = null;
    s.last_activity = iso(this.now());
    this.helpers.set(id, 1 + Math.floor(Math.random() * 3));
    return true;
  }

  tick(random: () => number = Math.random): void {
    const t = this.now();
    const working = (s: LiveSession) => s.status === "active" && !s.awaiting_input_since;
    for (const s of this.sessions) {
      if (!working(s)) continue;
      const needy = this.sessions.filter((x) => x.awaiting_input_since).length;
      const r = random();
      s.last_activity = iso(t);
      if (needy < 4 && r < 1 / 50) {
        s.awaiting_input_since = iso(t);
        s.awaiting_reason = "stop";
      } else if (needy < 4 && r < 1 / 50 + 1 / 75) {
        s.awaiting_input_since = iso(t);
        s.awaiting_reason = "notification";
      } else if (r < 1 / 50 + 1 / 75 + 1 / 95) {
        s.status = "completed";
        s.ended_at = iso(t);
      } else {
        const burn = (this.burn.get(s.id) ?? 0.5) + (random() - 0.5) * 0.15;
        this.burn.set(s.id, Math.max(0.2, Math.min(1, burn)));
      }
    }
  }
}
