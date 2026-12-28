import {
  decideOrphanBackgroundTerminal,
  decideOrphanSubagentTerminal,
  orphanRowChildSessionCandidate,
  type OrphanChildChatState,
  type OrphanStopAttribution,
} from "../../../shared/chatOrphanRunReconcile";
import { CHAT_STOP_REASON_RUNTIME_EXITED, type AgentChatSessionStatus } from "../../../shared/types";
import type { ChatScheduledWorkSnapshot, ChatSubagentSnapshot } from "./chatExecutionSummary";

/**
 * Renderer-side truth check for "running" rows in the chat-actions pane.
 *
 * The pane is derived entirely from the event stream, and the Claude Agent SDK
 * emits nothing when a parent process exits — so a subagent or background row
 * that was running at that moment renders "running" until something writes a
 * terminal event. The main-process sweep writes those events, but it is a
 * sweep: it lands late, it can be behind a backlog, and a client reading a
 * synced transcript may see the stale rows before the owning host has run it at
 * all. So the pane also heals what it can see for itself.
 *
 * The verdicts and the copy come from `shared/chatOrphanRunReconcile`, the same
 * module the host sweep decides with, so a row does not change its wording the
 * moment the host catches up with the renderer.
 *
 * Both signals are POSITIVE statements, never guesses:
 *  - `runtimeAlive === false` — the host says it holds no provider runtime for
 *    this chat. `undefined` means an older host that cannot say, and nothing is
 *    healed on an unknown.
 *  - `childChatStatuses` — the session status of a spawned ADE subagent chat.
 *    An `ended` chat is not running whatever the parent is doing; an `idle` one
 *    only counts once the parent runtime is gone too, because a just-spawned
 *    delegate reads `idle` for the seconds its own runtime takes to launch.
 */
export type ChatPaneLivenessContext = {
  /** `false` = the host holds no runtime for this chat. `undefined` = unknown. */
  runtimeAlive?: boolean;
  /** True ONLY when the chat's cloud computer is confirmed asleep/stopped. */
  machineRests?: boolean;
  /** True when the chat's computer only lost its connection (execution state unknown). */
  machineDisconnected?: boolean;
  /** True when the chat's cloud computer is gone/deleted. */
  computerGone?: boolean;
  /** Session status by spawned-chat session id, for rows that map to ADE chats. */
  childChatStatuses?: ReadonlyMap<string, AgentChatSessionStatus>;
};

/**
 * Display status shared by inline transcript cards, the Subagents rail, and the
 * toolbar badge so all three agree on what is actually running vs standing by,
 * paused on a sleeping computer, last seen running while disconnected, or settled.
 */
export type SubagentDisplayStatus = "running" | "standby" | "paused" | "last_seen_running" | "completed" | "failed" | "stopped";

export function resolveSubagentDisplayStatus(args: {
  status: "running" | "completed" | "failed" | "stopped";
  standby?: boolean;
  childSessionId?: string | null;
  childStatus?: "running" | "completed" | "failed" | "stopped" | null;
  /** Set for a helper on another machine: what happens to this chat's machine does not touch it. */
  childMachineName?: string | null;
  /** Whether a cross-machine helper's own computer is confirmed asleep/stopped. */
  childMachineRests?: boolean;
  /** Whether a cross-machine helper's own computer is disconnected (state unknown). */
  childMachineDisconnected?: boolean;
  /** Whether a cross-machine helper's own computer was deleted. */
  childComputerGone?: boolean;
  runtimeAlive?: boolean;
  machineRests?: boolean;
  machineDisconnected?: boolean;
  computerGone?: boolean;
}): SubagentDisplayStatus {
  const base = args.childStatus ?? args.status;
  if (base !== "running") return base;
  if (args.childMachineName) {
    if (args.childComputerGone === true) return args.standby ? "completed" : "stopped";
    if (args.standby) return "standby";
    if (args.childMachineRests === true) return "paused";
    if (args.childMachineDisconnected === true) return "last_seen_running";
    return "running";
  }
  const hasChildChat = Boolean(args.childSessionId?.trim());
  const cannotVerify = args.machineRests === true || args.machineDisconnected === true;
  if (
    (!hasChildChat && args.runtimeAlive === false && !cannotVerify)
    || (args.computerGone === true && (!hasChildChat || args.childStatus == null))
  ) {
    return args.standby ? "completed" : "stopped";
  }
  if (args.standby) return "standby";
  if (args.machineRests) return "paused";
  if (args.machineDisconnected) return "last_seen_running";
  return "running";
}

/**
 * Nobody pressed Stop: the pane heals because a process is gone. Same shape the
 * host sweep passes, so the rendered sentence is the same sentence.
 */
const PANE_SELF_HEAL_ATTRIBUTION: OrphanStopAttribution = {
  stopSource: "system",
  stopReason: CHAT_STOP_REASON_RUNTIME_EXITED,
};

/**
 * The spawned chat a subagent row stands for, if any. Accepts the same forms as
 * the host's `orphanRowChildSessionCandidate`: `deriveChatSubagentSnapshots`
 * already resolves `childSessionId` for spawned rows, and older folded
 * snapshots carry only the `chat:<id>` (or bare) taskId. A candidate that is
 * not really a chat simply misses in `childChatStatuses`.
 */
export function paneRowChildSessionId(snapshot: ChatSubagentSnapshot): string | null {
  const explicit = snapshot.childSessionId?.trim();
  if (explicit) return explicit;
  return orphanRowChildSessionCandidate(snapshot.taskId ?? "");
}

/**
 * What the pane can positively say about the spawned chat behind a row.
 *
 * `undefined` means "say nothing, leave the row alone" — either there is no
 * contradicting evidence, or the only evidence is an `idle` child while the
 * parent runtime is still alive, which is what a delegate looks like for the
 * first seconds of its life.
 */
function paneChildState(
  childStatus: AgentChatSessionStatus | undefined,
  runtimeGone: boolean,
): OrphanChildChatState | null | undefined {
  if (childStatus === "active") return "active";
  if (childStatus === "ended") return "ended";
  if (childStatus === "idle") return runtimeGone ? "idle" : undefined;
  return runtimeGone ? null : undefined;
}

/**
 * Rewrite every subagent row that claims to be running but demonstrably is not,
 * and every settled spawned-chat row whose chat is demonstrably running again.
 *
 * Returns the same array identity when nothing changes, so the pane's memos do
 * not re-render on a healthy chat.
 */
export function selfHealSubagentSnapshots(
  snapshots: ChatSubagentSnapshot[],
  context: ChatPaneLivenessContext,
): ChatSubagentSnapshot[] {
  const cannotVerify = context.machineRests === true || context.machineDisconnected === true;
  const runtimeGone = (context.runtimeAlive === false && !cannotVerify) || context.computerGone === true;
  const statuses = context.childChatStatuses;
  if (!runtimeGone && !statuses?.size) return snapshots;

  let changed = false;
  const healed = snapshots.map((snapshot) => {
    if (snapshot.status !== "running") {
      // A spawned chat whose row settled but which is mid-turn again (a
      // transcript from before the brain reopened such rows) is running.
      const settledChildId = snapshot.childSessionId?.trim();
      if (!settledChildId || statuses?.get(settledChildId) !== "active") return snapshot;
      changed = true;
      return {
        ...snapshot,
        status: "running" as const,
        elapsedStartAt: null,
        summary: null,
        finalSummary: null,
        lastToolName: undefined,
        workflowName: undefined,
        workflowProgress: undefined,
        resourceLinks: undefined,
        usage: undefined,
      };
    }
    const childSessionId = paneRowChildSessionId(snapshot);
    const childState = paneChildState(
      childSessionId ? statuses?.get(childSessionId) : undefined,
      // A chat on another machine outlives this chat's runtime and computer.
      runtimeGone && !snapshot.childMachineName,
    );
    if (childState === undefined) return snapshot;
    const terminal = decideOrphanSubagentTerminal({
      row: { name: snapshot.description, summary: snapshot.summary, standby: snapshot.standby },
      childState,
      attribution: PANE_SELF_HEAL_ATTRIBUTION,
    });
    // A delegate chat that is still active outlives its parent's runtime and is
    // genuinely running. This is the one case that must keep saying "running".
    if (!terminal) return snapshot;
    changed = true;
    return {
      ...snapshot,
      status: terminal.status,
      standby: undefined,
      summary: terminal.summary,
      finalSummary: snapshot.finalSummary ?? terminal.finalSummary,
    };
  });
  return changed ? healed : snapshots;
}

/**
 * Background commands have no second source of truth — the shell died with the
 * runtime — so a dead runtime terminalizes every open row.
 */
export function selfHealBackgroundSnapshots(
  items: ChatScheduledWorkSnapshot[],
  context: ChatPaneLivenessContext,
): ChatScheduledWorkSnapshot[] {
  if ((context.runtimeAlive !== false || context.machineRests || context.machineDisconnected) && context.computerGone !== true) return items;
  let changed = false;
  const healed = items.map((item) => {
    if (item.status !== "running" && item.status !== "fired" && item.status !== "scheduled") return item;
    changed = true;
    const terminal = decideOrphanBackgroundTerminal({ row: item, attribution: PANE_SELF_HEAL_ATTRIBUTION });
    return { ...item, status: terminal.status, summary: terminal.summary };
  });
  return changed ? healed : items;
}
