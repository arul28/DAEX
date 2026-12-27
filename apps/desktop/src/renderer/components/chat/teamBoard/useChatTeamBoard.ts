import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentChatPermissionMode, OpenProjectBinding } from "../../../../shared/types";
import type { TeamBoardArgs, TeamBoardMember, TeamBoardSnapshot } from "../../../../shared/types/teamBoard";
import { OPEN_TEAM_BOARD_EVENT } from "./teamBoardModel";
import { openTeamInAntigravityCli } from "./openTeamInAntigravityCli";
import { useTeamBoard, type TeamBoardState } from "./useTeamBoard";
import { captureTeamBoardOpened } from "./teamBoardAnalytics";

/** The subagent view a team member's transcript opens as (`AgentChatPane`'s drill-in). */
export type TeamMemberTranscriptView = {
  taskId: string;
  agentId: string;
  agentType: null;
  status: "running" | "completed" | "stopped";
  background: true;
  teamMember: { name: string };
};

export type ChatTeamBoard = {
  /** This chat can have a team board (its agent runs teams and its API reads one). */
  available: boolean;
  /** The board covers the transcript. */
  open: boolean;
  state: TeamBoardState;
  openBoard: () => void;
  closeBoard: () => void;
  openMember: (member: TeamBoardMember) => void;
  openInCli: (conversationId: string) => void;
};

/**
 * A chat's team board: whether it is open, its reads (`useTeamBoard`, only
 * while it or the chat actions pane is open), and its actions. Owns the open
 * event (`requestOpenTeamBoard`) for this chat only.
 */
export function useChatTeamBoard({
  sessionId,
  provider,
  fetchBoard,
  chatActionsOpen,
  away = false,
  cli,
  onShow,
  onShowMember,
  onLeaveChat,
  onError,
}: {
  sessionId: string | null;
  provider: string | null | undefined;
  /** Null when the chat's API has no team board. */
  fetchBoard: ((args: TeamBoardArgs) => Promise<TeamBoardSnapshot | null>) | null;
  chatActionsOpen: boolean;
  /** True while the chat's computer is asleep/unreachable: pauses polling without dropping last-known board. */
  away?: boolean;
  cli: {
    laneId: string | null;
    model: string | null;
    reasoningEffort: string | null;
    permissionMode: AgentChatPermissionMode | null;
    pin: () => OpenProjectBinding | null;
  };
  /** The board is about to show: close what covers it. */
  onShow: () => void;
  onShowMember: (view: TeamMemberTranscriptView) => void;
  /** Another chat is on screen: drop a member transcript left open. */
  onLeaveChat: () => void;
  onError: (error: unknown) => void;
}): ChatTeamBoard {
  const available = Boolean(sessionId && fetchBoard && (provider === "antigravity" || provider === "claude"));
  const [open, setOpen] = useState(false);
  const state = useTeamBoard({ sessionId: available ? sessionId : null, active: !away && (open || chatActionsOpen), fetchBoard });
  // Callbacks change identity every render; the effects read the newest.
  const callbacks = useRef({ onShow, onShowMember, onLeaveChat, onError, cli });
  callbacks.current = { onShow, onShowMember, onLeaveChat, onError, cli };

  useEffect(() => {
    setOpen(false);
    callbacks.current.onLeaveChat();
  }, [sessionId]);

  const openBoard = useCallback(() => {
    callbacks.current.onShow();
    setOpen(true);
    if (provider === "antigravity" || provider === "claude") captureTeamBoardOpened(provider);
  }, [provider]);
  const closeBoard = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!available || !sessionId) return;
    const onOpen = (event: Event) => {
      // Only a request that names this chat: a link with no chat behind it opens nothing.
      if ((event as CustomEvent<{ sessionId?: string | null }>).detail?.sessionId !== sessionId) return;
      openBoard();
    };
    window.addEventListener(OPEN_TEAM_BOARD_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TEAM_BOARD_EVENT, onOpen);
  }, [available, openBoard, sessionId]);

  const openMember = useCallback((member: TeamBoardMember) => {
    if (!member.transcriptId) return;
    callbacks.current.onShowMember({
      taskId: member.transcriptId,
      agentId: member.transcriptId,
      agentType: null,
      status: member.state === "working" ? "running" : member.state === "retired" ? "stopped" : "completed",
      background: true,
      teamMember: { name: member.name },
    });
  }, []);

  const openInCli = useCallback((conversationId: string) => {
    const { cli: launch, onError: report } = callbacks.current;
    if (!launch.laneId || !sessionId) return;
    void openTeamInAntigravityCli({
      laneId: launch.laneId,
      chatSessionId: sessionId,
      conversationId,
      model: launch.model,
      reasoningEffort: launch.reasoningEffort,
      permissionMode: launch.permissionMode,
      pin: launch.pin(),
    }).catch(report);
  }, [sessionId]);

  return { available, open: available && open, state, openBoard, closeBoard, openMember, openInCli };
}
