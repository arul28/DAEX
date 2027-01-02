import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { DotsThreeVertical, Power, Target, Terminal } from "@phosphor-icons/react";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { shouldShowClaudeCacheTtl } from "../../lib/claudeCacheTtl";
import { primarySessionLabel, sessionGoalTitle, truncateSessionLabel } from "../../lib/sessions";
import { SessionCloudLaneButton } from "../cloudLane/CloudLaneHeaderButton";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import {
  WORK_SURFACE_HEADER_ACTION_BASE,
  WORK_SURFACE_HEADER_ACTION_IDLE,
  CenteredWorkSurfaceHeader,
} from "../work/WorkSurfaceHeader";
import { ClaudeLoginPromptButton } from "../work/ClaudeLoginPromptButton";
import { shouldShowClaudeCliLoginPrompt } from "../../lib/claudeAuthPrompt";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { SessionToolUseMarks } from "./SessionToolUseMarks";
import { sessionToolUseOf } from "../../../shared/chatRemoteWork";

import { CHAT_SHELL_HEADER_CLASS } from "../chat/ChatSurfaceShell";
import { LaneShareHeaderButton } from "../laneShare/LaneShareHeaderButton";
import { WORK_HEADER_ICON_BUTTON_CLASS } from "../work/WorkHeaderPaneToggles";
import { useWorkSidebarTool } from "./useWorkSidebarTool";
import { hasAttachedTerminalShell, useAttachedTerminalShells } from "./useAttachedTerminalShells";
import { CliActionsToggle, CliReportingMenu, useCliPromptBlocked } from "./CliAgentPane";
import { CliInputModeToggle } from "./WorkCliInputBox";
import { isTrackedAgentCliToolType } from "../../../shared/types";

type SessionMouseHandler = (
  session: TerminalSessionSummary,
  event: ReactMouseEvent<HTMLElement>,
) => void;

/**
 * Maps a TerminalSessionSummary's toolType onto the "provider" enum
 * `shouldShowClaudeCacheTtl` understands. Used so Claude Code CLI and
 * orchestrated Claude variants get the cache TTL badge alongside Claude SDK
 * chats.
 */
function providerForCacheBadgeGate(toolType: TerminalSessionSummary["toolType"]): "claude" | null {
  if (toolType === "claude" || toolType === "claude-orchestrated" || toolType === "claude-chat") {
    return "claude";
  }
  return null;
}

function statusForCacheBadgeGate(
  session: TerminalSessionSummary,
): { status: "idle" | "active"; awaitingInput: boolean } {
  return {
    status: session.runtimeState === "idle" ? "idle" : "active",
    awaitingInput: session.runtimeState === "waiting-input",
  };
}

/** End the PTY. The red square in the composer interrupts just one turn. */
function StopSessionButton({
  session,
  stopping = false,
  onStopRunningSession,
}: {
  session: TerminalSessionSummary;
  stopping?: boolean;
  onStopRunningSession?: (session: TerminalSessionSummary) => void;
}) {
  const canStop = session.status === "running" && Boolean(session.ptyId) && Boolean(onStopRunningSession);
  if (!canStop) return null;
  const label = session.toolType === "shell" ? "End shell process" : "End CLI process";
  return (
    <SmartTooltip forceEnabled content={{ label: stopping ? "Ending…" : label, description: "Terminate the process running in this terminal." }}>
      <button
        type="button"
        className={cn(
          WORK_SURFACE_HEADER_ACTION_BASE,
          "w-6 justify-center border-transparent px-0 text-fg/60 enabled:hover:border-red-500/25 enabled:hover:bg-red-500/[0.08] enabled:hover:text-red-400 disabled:opacity-50",
        )}
        onClick={() => onStopRunningSession?.(session)}
        aria-label={label}
        disabled={stopping}
      >
        <Power size={15} weight="bold" />
      </button>
    </SmartTooltip>
  );
}

function SessionActionsButton({
  session,
  onContextMenu,
}: {
  session: TerminalSessionSummary;
  onContextMenu?: SessionMouseHandler;
}) {
  return (
    <SmartTooltip
      content={{
        label: "Session actions",
        description: "Rename, pin, copy links, archive, or delete this session.",
      }}
    >
      <button
        type="button"
        className={cn(WORK_SURFACE_HEADER_ACTION_BASE, WORK_SURFACE_HEADER_ACTION_IDLE, "px-1.5")}
        onClick={(event) => onContextMenu?.(session, event)}
        aria-label="Session actions"
        disabled={!onContextMenu}
      >
        <DotsThreeVertical size={14} weight="bold" />
      </button>
    </SmartTooltip>
  );
}

/**
 * The terminal's goal beside its title (a Claude terminal's, from its hooks):
 * display only, the same words as its Work row.
 */
function CliGoalChip({ goal, compact }: { goal: NonNullable<TerminalSessionSummary["activeGoal"]>; compact: boolean }) {
  const title = sessionGoalTitle(goal);
  const reached = goal.status === "reached";
  return (
    <span
      data-testid="cli-session-goal"
      title={title}
      className={cn(
        "ml-1.5 inline-flex min-w-0 shrink items-center gap-1 text-[11px]",
        reached ? "text-emerald-300/80" : "text-amber-300/80",
      )}
    >
      <Target size={11} weight="duotone" className="shrink-0" />
      <span className="truncate">{reached ? "Goal reached" : truncateSessionLabel(title, compact ? 28 : 56)}</span>
    </span>
  );
}

function ClaudeLoginHeaderAction({
  session,
  runtimePin,
}: {
  session: TerminalSessionSummary;
  runtimePin: OpenProjectBinding | null;
}) {
  return (
    <ClaudeLoginPromptButton
      visible={shouldShowClaudeCliLoginPrompt(session)}
      storageKey={`cli:${session.id}`}
      instanceId={session.resumeMetadata?.launch?.instanceId?.trim() || session.resumeMetadata?.instanceId?.trim() || null}
      runtimePin={runtimePin}
    />
  );
}

export function CliSessionWorkSurfaceHeader({
  session,
  lanes,
  compact = false,
  stopping = false,
  onContextMenu,
  onStopRunningSession,
  onToggleToolsPane,
  onOpenFullView,
  toolsPaneOpen,
  runtimePin = null,
  savedActions,
  settingUp = false,
}: {
  session: TerminalSessionSummary;
  lanes: LaneSummary[];
  compact?: boolean;
  stopping?: boolean;
  onContextMenu?: SessionMouseHandler;
  onStopRunningSession?: (session: TerminalSessionSummary) => void;
  onToggleToolsPane?: () => void;
  /** Focus grid: replaces the Tools toggle with "open in full view". */
  onOpenFullView?: () => void;
  toolsPaneOpen?: boolean;
  runtimePin?: OpenProjectBinding | null;
  /** A resting copy permits only its explicit Cloud wake controls. */
  savedActions?: ReactNode;
  /** Its launch is still setting up: there is no lane or terminal to act on yet. */
  settingUp?: boolean;
}) {
  const saved = savedActions !== undefined;
  const live = !saved && !settingUp;
  const promptBlocked = useCliPromptBlocked();
  const cliToolUse = sessionToolUseOf(session, "row");
  const sidebar = useWorkSidebarTool(session.laneId, runtimePin);
  const attached = useAttachedTerminalShells(session.id, runtimePin, { enabled: live });
  const lane = lanes.find((entry) => entry.id === session.laneId);
  const title = primarySessionLabel(session);
  const tracked = live && session.tracked && isTrackedAgentCliToolType(session.toolType);
  const running = live && session.status === "running" && Boolean(session.ptyId);
  const cacheGate = statusForCacheBadgeGate(session);
  const cacheProvider = providerForCacheBadgeGate(session.toolType);
  const showCache = cacheProvider
    ? shouldShowClaudeCacheTtl({
        provider: cacheProvider,
        status: cacheGate.status,
        idleSinceAt: session.chatIdleSinceAt,
        cache: session.chatPromptCache,
        awaitingInput: cacheGate.awaitingInput,
      })
    : false;

  return (
    <div data-chat-shell-header="" className={cn("ade-chat-shell-header @container/cli-header relative z-10 w-full min-w-0 shrink-0", CHAT_SHELL_HEADER_CLASS)}>
      <CenteredWorkSurfaceHeader
        className="h-8 space-y-0 p-0"
        title={title}
        lifecycleSessionId={live ? session.id : null}
        laneId={live ? session.laneId : null}
        leadingAction={tracked ? <CliReportingMenu /> : null}
        actionsToggle={tracked ? <CliActionsToggle /> : null}
        titleAccessory={session.activeGoal ? <CliGoalChip goal={session.activeGoal} compact={compact} /> : undefined}
        showCacheBadge={showCache}
        cacheIdleSinceAt={session.chatIdleSinceAt}
        promptCache={session.chatPromptCache}
        showGitToolbar={live}
        prSessionId={session.id}
        onTogglePrPane={live && session.laneId ? () => sidebar.setTool("pr") : undefined}
        prPaneOpen={sidebar.tool === "pr"}
        runtimePin={runtimePin}
        prBadgeOnly
        onContextMenu={
          !saved && onContextMenu
            ? (event) => {
                event.preventDefault();
                onContextMenu(session, event);
              }
            : undefined
        }
        onToggleToolsPane={saved ? undefined : onToggleToolsPane}
        onOpenFullView={onOpenFullView}
        toolsPaneOpen={toolsPaneOpen}
        trailingActions={saved ? savedActions : settingUp ? (
          onContextMenu ? <SessionActionsButton session={session} onContextMenu={onContextMenu} /> : null
        ) : (
          <>
            <LaneShareHeaderButton pin={runtimePin} laneId={session.laneId} laneName={lane ? laneDisplayName(lane) : sessionLaneDisplayName(session)} sessionId={session.id} />
            <SessionToolUseMarks
              session={cliToolUse?.length ? { ...session, toolUse: [...cliToolUse], title: primarySessionLabel(session) } : null}
              variant="header"
              machineName={runtimePin?.kind === "remote" ? runtimePin.runtimeName : THIS_MACHINE_NAME}
              onOpenTool={sidebar.setTool}
            />
            <SessionCloudLaneButton session={session} runtimePin={runtimePin} pulseWhenWaking={tracked} />
            {hasAttachedTerminalShell(attached) ? (
              <button type="button" className={WORK_HEADER_ICON_BUTTON_CLASS} aria-label="Open terminal" title="Open terminal" onClick={() => sidebar.setTool("terminal")}>
                <Terminal size={16} weight="bold" />
              </button>
            ) : null}
            {running && tracked && !promptBlocked ? <CliInputModeToggle sessionId={session.id} /> : null}
            <ClaudeLoginHeaderAction session={session} runtimePin={runtimePin} />
            {running ? <StopSessionButton session={session} stopping={stopping} onStopRunningSession={onStopRunningSession} /> : null}
            {!tracked && onContextMenu ? <SessionActionsButton session={session} onContextMenu={onContextMenu} /> : null}
          </>
        )}
        testId="work-cli-session-header"
      />
    </div>
  );
}
