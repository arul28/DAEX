import { useEffect, useMemo } from "react";
import { ArrowLineDownLeft, ArrowUpRight } from "@phosphor-icons/react";
import { POPOUT_COPY, type PopoutTarget } from "../../../shared/popout";
import type { AgentChatSessionSummary, OpenProjectBinding } from "../../../shared/types";
import { useChatHost, usePopoutAction, usePopoutFrame, type ChatHostMenuItem, type PopoutAction } from "./popoutChats";

/**
 * What a chat pane offers about its own window: the action for its Chat
 * Actions row, and the last rows of its prompt box's `⋯` menu. `session`: a
 * project's chat. The page around any other chat (a Scout, a personal chat)
 * names it with `ChatHostContext`.
 */
export function useChatPopout({ session, pin, shownTitle }: {
  session: AgentChatSessionSummary | null;
  /** The title of the chat on screen, whoever owns it. */
  shownTitle: string | null;
  pin: OpenProjectBinding | null;
}): { popoutAction: PopoutAction | null; hostMenuItems: readonly ChatHostMenuItem[] } {
  const host = useChatHost();
  const frame = usePopoutFrame();
  const onTitle = host?.onTitle;
  useEffect(() => {
    const named = shownTitle?.trim();
    if (named) onTitle?.(named);
  }, [onTitle, shownTitle]);
  // A side chat lives beside its main chat, and opens only there.
  const own = session && !session.sideChatParentSessionId ? session : null;
  const sessionId = own?.sessionId ?? null;
  const laneId = own?.laneId || null;
  const provider = own?.provider ?? null;
  const title = own?.title?.trim() || "Chat";
  const ownTarget = useMemo<PopoutTarget | null>(
    () => (sessionId && laneId && pin ? { kind: "chat", sessionId, laneId, pin, provider, title } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the pin's key: a rebuilt pin is the same chat
    [laneId, pin?.key, provider, sessionId, title],
  );
  // Its own window has the header's buttons, so the pane offers the way back instead.
  const popoutAction = usePopoutAction(frame ? null : host ? host.target : ownTarget);
  const dock = frame?.dock;
  const fromHost = host?.menuItems;
  const hostMenuItems = useMemo<readonly ChatHostMenuItem[]>(() => [
    ...(fromHost ?? []),
    ...(popoutAction ? [{ id: "pop-out", label: popoutAction.label, icon: <ArrowUpRight size={14} />, onSelect: popoutAction.run }] : []),
    ...(dock ? [{ id: "dock", label: POPOUT_COPY.dock, icon: <ArrowLineDownLeft size={14} />, onSelect: dock }] : []),
  ], [dock, fromHost, popoutAction]);
  return { popoutAction, hostMenuItems };
}
