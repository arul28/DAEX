import { useEffect } from "react";
import type { BuiltInBrowserProjectScopeArgs } from "../../shared/types/builtInBrowser";
import { normalizePathForComparison } from "./pathUtils";
import { useLatestCallback } from "./stableIdentity";
import { WORK_TOOL_SHOW_HOLD_TTL_MS } from "./workToolShowRequests";

/**
 * An agent asks to show this desktop's browser (`browser open --panel`,
 * `browser handoff`).
 *
 * The main process never puts an agent's tab in front of the person's page, as
 * it cannot know which chat they are looking at. The pane does, so it brings
 * the tab forward itself, for its own chat or lane only. A request for another
 * chat waits here until the person opens that chat, as `daex ui show` does:
 * one per chat, for any project, whether or not a pane has been opened yet.
 */
type AgentOpen = {
  projectRoot: string | null;
  tabId: string | null;
  laneId: string | null;
  chatSessionId: string | null;
  askedAtMs: number;
};
type Owner = { sessionId: string | null; laneId: string | null };

/**
 * Whether this desktop's own browser was asked for by an agent the owner shows.
 * A chat is matched by its id alone; a caller with no chat (an agent in a plain
 * terminal) by its lane, exactly, so a chat with no lane never answers for one.
 */
export function browserOpenRequestMatchesOwner(
  request: { chatSessionId: string | null; laneId: string | null },
  owner: { sessionId: string | null; laneId: string | null },
): boolean {
  if (request.chatSessionId) return request.chatSessionId === owner.sessionId;
  return request.laneId != null && request.laneId === owner.laneId;
}

const rootKey = (root: string | null | undefined): string | null => (root?.trim() ? normalizePathForComparison(root) : null);

const HOLD_CAP = 16;
let holds: AgentOpen[] = [];
/** The panes that can show the browser now; each takes what is held for it. */
const panes = new Set<() => void>();

/** Listen for as long as the window is open. Mounted once, above every page. */
export function holdAgentBrowserOpens(): () => void {
  const stop = window.ade?.builtInBrowser?.onEvent?.((event) => {
    if (event.type !== "open-request" || (!event.chatSessionId && !event.laneId)) return;
    const next: AgentOpen = {
      projectRoot: rootKey(event.status.collectionProjectRoot),
      tabId: event.tabId,
      laneId: event.laneId,
      chatSessionId: event.chatSessionId,
      askedAtMs: Date.now(),
    };
    // One per chat, or per lane for an agent with no chat: the newest.
    const fromSameAgent = (held: AgentOpen): boolean => held.projectRoot === next.projectRoot
      && held.chatSessionId === next.chatSessionId && (next.chatSessionId != null || held.laneId === next.laneId);
    holds = [...holds.filter((held) => !fromSameAgent(held)), next].slice(-HOLD_CAP);
    for (const take of [...panes]) take();
  });
  return () => stop?.();
}

/** The newest request the owner may show. Anything else held for it is spent too. */
function takeAgentBrowserOpen(projectRoot: string | null, owner: Owner): AgentOpen | null {
  const oldest = Date.now() - WORK_TOOL_SHOW_HOLD_TTL_MS;
  holds = holds.filter((held) => held.askedAtMs >= oldest);
  const mine = holds.filter((held) => held.projectRoot === projectRoot && browserOpenRequestMatchesOwner(held, owner));
  holds = holds.filter((held) => !mine.includes(held));
  return mine.at(-1) ?? null;
}

export function useAgentBrowserOpens({ enabled, sessionId, laneId, scope, onOpen }: Owner & {
  /** A pane can show the browser now. */
  enabled: boolean;
  scope: BuiltInBrowserProjectScopeArgs;
  onOpen?: () => void;
}): void {
  const open = useLatestCallback(() => onOpen?.());

  useEffect(() => {
    if (!enabled) return undefined;
    const take = (): void => {
      const asked = takeAgentBrowserOpen(rootKey(scope.projectRoot), { sessionId, laneId });
      if (!asked) return;
      open();
      if (!asked.tabId) return;
      // The tab can close before the person gets here; the pane then shows what it has.
      void window.ade?.builtInBrowser?.switchTab?.({ ...scope, tabId: asked.tabId }).catch(() => undefined);
    };
    panes.add(take);
    take();
    return () => {
      panes.delete(take);
    };
  }, [enabled, laneId, open, scope, sessionId]);
}
