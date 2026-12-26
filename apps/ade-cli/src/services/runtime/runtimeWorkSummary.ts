import type {
  RuntimeActivityCounts,
  RuntimeUpdateImpact,
} from "../../../../desktop/src/shared/types";
import { isTrackedAgentCliToolType } from "../../../../desktop/src/shared/types";
import { isChatToolType } from "../../../../desktop/src/shared/sessionSpawnNesting";
import type { AdeRuntime } from "../../bootstrap";
import type { CloudBusyFacts } from "../power/cloudKeepAwake";
import type { PrWatchRestSnapshot } from "../../../../desktop/src/main/services/prs/prWatchService";
import { captureError } from "../../../../desktop/src/shared/sentry/capture";

// What one ADE runtime is doing right now, read from memory: the activity a
// keep-awake or idle check needs, and what a restart for an update would stop.

/** Every terminal and CLI session whose process is still alive. */
function listLiveSessions(runtime: AdeRuntime) {
  return runtime.ptyService.list({ status: "running", limit: 500 });
}

/** Terminals and CLI sessions with work in them right now, not ones idling at a prompt. */
function listRunningWorkSessions(runtime: AdeRuntime) {
  return listLiveSessions(runtime)
    .filter(
      (session) =>
        session.runtimeState === "running"
        || session.runtimeState === "waiting-input",
    );
}

function countRunningLaneSetups(runtime: AdeRuntime, logEvent: string): number {
  try {
    // A launch's fetch, checkout and setup run outside any turn or terminal.
    return runtime.chatLaunchService?.list().filter((launch) => launch.phase === "running").length ?? 0;
  } catch (error) {
    // Unknown is busy, as for every other busy fact: never treat a failing read as idle.
    runtime.logger?.warn(logEvent, { error: error instanceof Error ? error.message : String(error) });
    captureError(error, {
      level: "warning",
      tags: { area: "runtime_work_summary", step: logEvent },
      fingerprint: ["runtime_work_summary", logEvent],
    });
    return 1;
  }
}

function countWatchedTerminals(runtime: AdeRuntime, logEvent: string, fallbackOnError: number): number {
  try {
    // A chat waiting on a terminal's output (`daex terminal watch`), however quiet it is.
    return runtime.terminalWatchService?.listActiveWatchedTerminalIds?.().length ?? 0;
  } catch (error) {
    runtime.logger?.warn(logEvent, { error: error instanceof Error ? error.message : String(error) });
    captureError(error, {
      level: "warning",
      tags: { area: "runtime_work_summary", step: logEvent },
      fingerprint: ["runtime_work_summary", logEvent],
    });
    return fallbackOnError;
  }
}

function countActiveAppControlRecordings(runtime: AdeRuntime): number {
  try {
    return runtime.appControlService?.hasActiveRecording?.() ? 1 : 0;
  } catch (error) {
    // Unknown is busy: never kill a live App Control recording on a read error.
    runtime.logger?.warn("runtime.app_control_recording_read_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    captureError(error, {
      level: "warning",
      tags: { area: "runtime_work_summary", step: "runtime.app_control_recording_read_failed" },
      fingerprint: ["runtime_work_summary", "runtime.app_control_recording_read_failed"],
    });
    return 1;
  }
}

export function summarizeRuntimeActivity(runtime: AdeRuntime): RuntimeActivityCounts {
  const activeWorkSessions = listRunningWorkSessions(runtime);
  const activeAgentCliSessions = activeWorkSessions.filter(
    (session) => isTrackedAgentCliToolType(session.toolType) && session.runtimeState === "running",
  ).length;
  const laneSetups = countRunningLaneSetups(runtime, "runtime.lane_setups_read_failed");
  const watchedTerminals = countWatchedTerminals(runtime, "runtime.terminal_watches_read_failed", 1);
  const prWatchRead = readRuntimePrWatchSnapshots(runtime);
  const activePrWatches = prWatchRead.failed ? 1 : prWatchRead.watches.length;
  const activeRecordings = countActiveAppControlRecordings(runtime);
  const hasActive = Boolean(runtime.agentChatService?.hasActiveWorkloads());
  const hasKeepAwake = typeof runtime.agentChatService?.hasKeepAwakeWorkloads === "function"
    ? runtime.agentChatService.hasKeepAwakeWorkloads()
    : hasActive;
  const waitingOnPersonTurns = hasActive && !hasKeepAwake ? 1 : 0;
  const busyChats = hasActive ? Math.max(1, runtime.agentChatService?.listBusyFacts?.().length ?? 1) : 0;
  const runningAgents = busyChats + activeAgentCliSessions;
  return {
    activeAgentTurns: hasKeepAwake ? 1 : 0,
    ...(runningAgents > 0 ? { runningAgents } : {}),
    ...(waitingOnPersonTurns > 0 ? { waitingOnPersonTurns } : {}),
    activeWorkSessions: activeWorkSessions.length,
    ...(activeAgentCliSessions > 0 ? { activeAgentCliSessions } : {}),
    ...(laneSetups > 0 ? { laneSetups } : {}),
    ...(watchedTerminals > 0 ? { watchedTerminals } : {}),
    ...(activePrWatches > 0 ? { activePrWatches } : {}),
    ...(activeRecordings > 0 ? { activeRecordings } : {}),
  };
}

/** What the cloud busy list reads from this runtime (`decideCloudBusy`). */
export function readRuntimeBusyFacts(runtime: AdeRuntime): Pick<CloudBusyFacts, "chats" | "terminals" | "laneSetups" | "watchedTerminals"> {
  const laneSetups = countRunningLaneSetups(runtime, "cloud.lane_setups_read_failed");
  // The watches are in memory; a failed read leaves the terminals' own facts to decide.
  const watchedTerminals = countWatchedTerminals(runtime, "cloud.terminal_watches_read_failed", 0);
  return {
    chats: runtime.agentChatService?.listBusyFacts?.() ?? [],
    terminals: runtime.ptyService.listBusyFacts?.() ?? [],
    ...(laneSetups > 0 ? { laneSetups } : {}),
    ...(watchedTerminals > 0 ? { watchedTerminals } : {}),
  };
}

/**
 * The live PR watches of one runtime, for a resting DAEX Cloud computer.
 * `failed` when the read threw: the list is then unknown, not empty.
 */
export function readRuntimePrWatchSnapshots(
  runtime: AdeRuntime,
  logger?: { warn: (event: string, meta?: Record<string, unknown>) => void } | null,
): { watches: PrWatchRestSnapshot[]; failed: boolean } {
  try {
    return { watches: runtime.prWatchService?.listActiveWatchSnapshots?.() ?? [], failed: false };
  } catch (error) {
    (logger ?? runtime.logger)?.warn("cloud.pr_watch_read_failed", {
      projectId: runtime.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { watches: [], failed: true };
  }
}

/** The label a personal chat carries where a project chat names its project. */
const PERSONAL_CHATS_IMPACT_LABEL = "Personal chats";

/**
 * What a restart stops in one runtime: the chats mid-turn, by name, and every
 * live CLI session and terminal, by count. A restart closes a terminal whether
 * or not it printed lately, and a quiet command reads as idle after a few
 * seconds, so liveness is the honest count here, not recent output. `project`
 * is null for the personal-chat runtime, whose chats cannot be queued to
 * continue.
 */
export async function summarizeRuntimeUpdateImpact(
  runtime: AdeRuntime,
  project: { displayName: string; rootPath: string } | null,
): Promise<RuntimeUpdateImpact> {
  const live = await runtime.agentChatService?.listInterruptedChats();
  const chats = (live?.chats ?? []).map((chat) => ({
    sessionId: chat.sessionId,
    title: chat.title,
    projectName: project?.displayName ?? PERSONAL_CHATS_IMPACT_LABEL,
    projectRoot: project?.rootPath ?? null,
    // Nor can a chat on a DAEX Free Model, which runs only for a message from the person.
    ...(project && chat.continueHold !== "free_model" ? {} : { resumable: false }),
    // What the restart does to it, by this machine's continue rule.
    ...(chat.continueHold !== undefined ? { continueHold: chat.continueHold } : {}),
  }));
  let cliSessions = 0;
  let terminals = 0;
  for (const session of listLiveSessions(runtime)) {
    // A chat row is already named above; counting it again would double it.
    if (isChatToolType(session.toolType)) continue;
    if (isTrackedAgentCliToolType(session.toolType)) cliSessions += 1;
    else terminals += 1;
  }
  return { chats, cliSessions, terminals };
}
