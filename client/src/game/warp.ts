/**
 * @file warp.ts
 * @description Game mode's bridge to the server: the jump-to-terminal action,
 * replies to a live session, and the small /api/game helpers (repos, styles, layout). The focus mechanism
 * itself lives behind the server's terminal adapters, so nothing here is
 * specific to Warp beyond the button label.
 * @author Alex Krause
 */

import { dashboardToken } from "../lib/api";
import type { GameLayout, RepoInfo } from "./mapState";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = dashboardToken();
  const res = await fetch(`/api/game${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "x-dashboard-token": token } : {}),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const gameApi = {
  repos: (cwds: string[]) =>
    request<{ repos: Record<string, RepoInfo> }>("/repos", {
      method: "POST",
      body: JSON.stringify({ cwds }),
    }),
  styles: () => request<{ styles: Record<string, string> }>("/styles"),
  layout: () => request<{ layout: GameLayout }>("/layout"),
  saveLayout: (layout: GameLayout) =>
    request<{ layout: GameLayout }>("/layout", { method: "PUT", body: JSON.stringify({ layout }) }),
};

export type JumpResult = { ok: true } | { ok: false; message: string };

/** Focus the terminal pane a session runs in. Never throws. */
export async function jumpToSession(sessionId: string): Promise<JumpResult> {
  try {
    await request<{ ok: true }>("/focus", { method: "POST", body: JSON.stringify({ sessionId }) });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Jump failed" };
  }
}

export interface ReplyState {
  /** A reply typed here would reach the live terminal session. */
  listening: boolean;
  /** What the session said when it last stopped, if known. */
  said: string | null;
}

export async function replyState(sessionId: string): Promise<ReplyState> {
  try {
    return await request<ReplyState>(`/reply/state?sessionId=${encodeURIComponent(sessionId)}`);
  } catch {
    return { listening: false, said: null };
  }
}

/** Send a reply to a live terminal session. Never throws. */
export async function replyToSession(sessionId: string, text: string): Promise<JumpResult> {
  try {
    await request<{ ok: true }>("/reply", {
      method: "POST",
      body: JSON.stringify({ sessionId, text }),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Reply failed" };
  }
}
