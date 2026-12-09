import { createContext, useCallback, useContext, useMemo, useRef, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { readScoutAskReplies, type ScoutAskReply } from "../../../shared/chatHandoff";
import { isBotId } from "../../../shared/types/bots";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useStableIdentity } from "../../lib/stableIdentity";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/* ── The thread a transcript is ── */

/**
 * The replies the open transcript holds, by request id (`readScoutAskReplies`),
 * and the thread the transcript is (for the way back). Given by the message
 * list (`useScoutHandoffThread`); a row outside one reads no reply and its
 * opens go nowhere.
 *
 * The route is read through `here` and `go` when a row is clicked, never on
 * render, so a route change does not re-render every row.
 */
export type ScoutHandoffContextValue = {
  replies: ReadonlyMap<string, ScoutAskReply>;
  sessionId: string | null;
  laneId: string | null;
  /** The thread's name, for "Back to …". */
  title: string | null;
  /** The scout whose own page this is (`/bots/<id>`): no row links to it. */
  pageBotId: string | null;
  here: () => string;
  go: (path: string) => void;
};

const EMPTY_REPLIES: ReadonlyMap<string, ScoutAskReply> = new Map();
export const ScoutHandoffContext = createContext<ScoutHandoffContextValue>({
  replies: EMPTY_REPLIES,
  sessionId: null,
  laneId: null,
  title: null,
  pageBotId: null,
  here: () => "",
  go: () => undefined,
});

function sameScoutAskReplies(a: ReadonlyMap<string, ScoutAskReply>, b: ReadonlyMap<string, ScoutAskReply>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, reply] of a) {
    const other = b.get(key);
    if (!other || other.outcome !== reply.outcome || other.text !== reply.text || other.at !== reply.at) return false;
  }
  return true;
}

/**
 * The value a message list gives `ScoutHandoffContext`: scouts' answers to
 * this thread's asks keep one identity while they are unchanged, so a
 * streaming delta never re-renders a handoff row.
 */
export function useScoutHandoffThread(
  events: readonly AgentChatEventEnvelope[],
  sessionId: string | null,
  laneId: string | null,
  title: string | null,
): ScoutHandoffContextValue {
  const replies = useStableIdentity(useMemo(() => readScoutAskReplies(events), [events]), sameScoutAskReplies);
  const location = useLocation();
  const navigate = useNavigate();
  const route = useRef({ here: "", navigate });
  route.current = { here: `${location.pathname}${location.search}`, navigate };
  const here = useCallback(() => route.current.here, []);
  const go = useCallback((path: string) => route.current.navigate(path), []);
  const pageBotId = scoutPageBotId(location.pathname);
  return useMemo(
    () => ({ replies, sessionId, laneId, title, pageBotId, here, go }),
    [go, here, laneId, pageBotId, replies, sessionId, title],
  );
}

/** The scout a route is the page of (`/bots/<id>`), or null. */
function scoutPageBotId(pathname: string): string | null {
  const [tab, id, ...rest] = pathname.split("/").filter(Boolean);
  if (tab !== "bots" || !id || rest.length > 0) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return null;
  }
}

/* ── The way back ── */

/**
 * The way back after a handoff row or a sender's ↗ opened another thread:
 * the thread the person was reading, so one click returns to it
 * (`HandoffBackPill`). Memory only, one at a time (a newer open replaces it),
 * and the account's: a sign-out or a change of account forgets it.
 *
 * `path`: the route to go back to. `sessionId`: the chat there, opened again
 * through the app's chat link (`navigateToAppTarget`) so a Work chat comes
 * back selected, not just its tab.
 */
export type HandoffReturn = {
  label: string;
  path: string;
  sessionId: string | null;
  laneId: string | null;
  /**
   * The route it opened; the pill shows while the person stays on that tab.
   * Null until the app lands there, for an open whose route the app picks
   * (a chat link): the pill records where it landed (`settleHandoffReturn`).
   */
  openedPath: string | null;
  /** The chat a chat link opened, so only its landing settles `openedPath`. */
  openedSessionId: string | null;
  /** When it was opened (ms), so only the landing itself settles `openedPath`. */
  at: number;
};

/** How long after an open a route change still counts as where it landed. */
export const HANDOFF_LANDING_MS = 5_000;

let current: HandoffReturn | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

registerAccountOwnedCache("handoffReturn", () => {
  current = null;
  emit();
});

function rememberHandoffReturn(next: Omit<HandoffReturn, "at">): void {
  current = { ...next, at: Date.now() };
  emit();
}

export function forgetHandoffReturn(): void {
  if (!current) return;
  current = null;
  emit();
}

/** Records the route an open with no route of its own (`openedPath: null`) landed on. */
export function settleHandoffReturn(openedPath: string): void {
  if (!current || current.openedPath !== null) return;
  current = { ...current, openedPath };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHandoffReturn(): HandoffReturn | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The app tab a route belongs to (`/bots/x/chat/y` → `bots`). */
export function routeTab(pathname: string): string {
  return pathname.split("/").filter(Boolean)[0] ?? "";
}

/** Remembers the thread on screen as the way back, before an open leaves it. */
function useRememberReturn(): (openedPath: string | null, openedSessionId?: string) => void {
  const thread = useContext(ScoutHandoffContext);
  return useCallback((openedPath: string | null, openedSessionId?: string) => {
    const here = thread.here();
    if (!here || (openedPath !== null && here === openedPath)) return;
    rememberHandoffReturn({
      label: thread.title?.trim() || "the chat",
      path: here,
      // A scout's page is its own route; a Work chat comes back through its link.
      sessionId: routeTab(here.split("?", 1)[0] ?? "") === "bots" ? null : thread.sessionId,
      laneId: thread.laneId,
      openedPath,
      openedSessionId: openedSessionId ?? null,
    });
  }, [thread]);
}

/** Opens a scout's thread and keeps the way back to the one the person was reading. */
export function useOpenScoutThread(): (botId: string) => void {
  const { go } = useContext(ScoutHandoffContext);
  const remember = useRememberReturn();
  return useCallback((botId: string) => {
    if (!isBotId(botId)) return;
    // `botPath` (BotsPage), spelled here so a chat transcript never loads the Scouts page.
    const target = `/bots/${encodeURIComponent(botId)}`;
    remember(target);
    go(target);
  }, [go, remember]);
}

/** Opens a chat (the app picks its route) and keeps the way back. */
export function useOpenChatThread(): (sessionId: string) => void {
  const remember = useRememberReturn();
  return useCallback((sessionId: string) => {
    remember(null, sessionId);
    navigateToAppTarget({ kind: "chat", sessionId });
  }, [remember]);
}
