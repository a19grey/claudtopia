/**
 * @file OpenInTerminal.tsx
 * @description Jump from a session to the terminal pane it runs in, using the
 * deep link the hook captured (Warp). Renders nothing when no link is known.
 * @author Alex Krause
 */
import { SquareTerminal } from "lucide-react";
import type { Session } from "../lib/types";

const FOCUS_URL_RE = /^warp:\/\/session\/[A-Za-z0-9-]{8,64}$/;

export function OpenInTerminal({
  session,
  compact = false,
}: {
  session: Pick<Session, "terminal_focus_url">;
  compact?: boolean;
}) {
  const url = session.terminal_focus_url;
  if (!url || !FOCUS_URL_RE.test(url)) return null;
  const label = "Open in Warp";
  return (
    <a
      href={url}
      className="btn-ghost shrink-0"
      aria-label={label}
      title={label}
      onClick={(event) => event.stopPropagation()}
    >
      <SquareTerminal className="w-3.5 h-3.5" />
      {!compact && label}
    </a>
  );
}
