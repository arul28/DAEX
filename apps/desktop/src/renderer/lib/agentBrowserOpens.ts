import { useEffect, useState } from "react";
import type { BuiltInBrowserEventPayload, BuiltInBrowserProjectScopeArgs } from "../../shared/types/builtInBrowser";
import { browserOpenRequestMatchesOwner } from "./pendingRemoteBrowserOpens";
import { useLatestCallback } from "./stableIdentity";
import { WORK_TOOL_SHOW_HOLD_TTL_MS } from "./workToolShowRequests";

type AgentOpen = Pick<Extract<BuiltInBrowserEventPayload, { type: "open-request" }>, "tabId" | "laneId" | "chatSessionId"> & {
  askedAtMs: number;
};

/**
 * Show this desktop's browser when the agent of the chat on screen asks for it
 * (`browser open --panel`, `browser handoff`).
 *
 * The main process never puts an agent's tab in front of the person's page, as
 * it cannot know which chat they are looking at. This pane does, so it brings
 * the tab forward itself, for its own chat or lane only. A request for another
 * chat waits until the person opens that chat, as `ade ui show` does.
 */
export function useAgentBrowserOpens({ enabled, sessionId, laneId, scope, onOpen }: {
  /** A pane can show the browser now. A request that arrives before then waits. */
  enabled: boolean;
  sessionId: string | null;
  laneId: string | null;
  scope: BuiltInBrowserProjectScopeArgs;
  onOpen?: () => void;
}): void {
  const [asked, setAsked] = useState<AgentOpen | null>(null);
  const open = useLatestCallback(() => onOpen?.());

  useEffect(() => window.ade?.builtInBrowser?.onEvent?.((event) => {
    if (event.type !== "open-request" || (!event.chatSessionId && !event.laneId)) return;
    if ((scope.projectRoot ?? null) !== (event.status.collectionProjectRoot ?? null)) return;
    setAsked({ tabId: event.tabId, laneId: event.laneId, chatSessionId: event.chatSessionId, askedAtMs: Date.now() });
  }), [scope]);

  useEffect(() => {
    if (!asked || !enabled || !browserOpenRequestMatchesOwner(asked, { sessionId, laneId })) return;
    setAsked(null);
    if (Date.now() - asked.askedAtMs > WORK_TOOL_SHOW_HOLD_TTL_MS) return;
    open();
    if (!asked.tabId) return;
    // The tab can close before the person gets here; the pane then shows what it has.
    void window.ade?.builtInBrowser?.switchTab?.({ ...scope, tabId: asked.tabId }).catch(() => undefined);
  }, [asked, enabled, laneId, open, scope, sessionId]);
}
