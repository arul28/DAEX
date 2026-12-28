/**
 * What a chat wait waits for, read off a chat's session summary. Shared by the
 * `ade chat wait` CLI and the brain's event-driven waits, so both agree on
 * what "idle" or "terminal" means.
 */
import { crossMachineMoveHoldsDelivery } from "./crossMachineMoveLock";
import type { CliHumanOrigin } from "./sessionInputOrigin";
import type { AgentChatCrossMachineHandoffRecord } from "./types/chat";

export type ChatWaitTarget = "idle" | "active" | "awaiting-input" | "terminal";

export const CHAT_WAIT_TARGETS: readonly ChatWaitTarget[] = ["idle", "active", "awaiting-input", "terminal"];

export function parseChatWaitTarget(value: unknown): ChatWaitTarget | null {
  const normalized = String(value ?? "idle").trim().toLowerCase();
  if (normalized === "idle" || normalized === "done" || normalized === "complete") return "idle";
  if (normalized === "active" || normalized === "running") return "active";
  if (normalized === "awaiting-input" || normalized === "awaiting_input" || normalized === "input" || normalized === "blocked") {
    return "awaiting-input";
  }
  if (normalized === "terminal" || normalized === "ended" || normalized === "failed" || normalized === "interrupted") {
    return "terminal";
  }
  return null;
}

type SummaryLike = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The chat continues on another machine, or is being moved there: this copy's
 * status stopped at the move and says nothing about where the chat is now.
 */
function movingOrMovedAway(summary: { crossMachineHandoff?: unknown }): boolean {
  const record = summary.crossMachineHandoff;
  if (!record || typeof record !== "object") return false;
  return crossMachineMoveHoldsDelivery(record as AgentChatCrossMachineHandoffRecord);
}

/**
 * This brain cannot tell whether the chat is idle. Another live brain runs it
 * (`runtimeOwnedElsewhere` on a chat summary, `ownedElsewhere` on a turn
 * status), so a working chat reads "idle" here; or it moved to another machine
 * (or is moving now), so its copy here froze at the move. The one check for
 * what acts by itself on an idle chat: a wait, and the stall and settle nudges.
 */
export function chatIdleStateUnknownHere(
  summary: { runtimeOwnedElsewhere?: unknown; ownedElsewhere?: unknown; crossMachineHandoff?: unknown },
): boolean {
  return summary.runtimeOwnedElsewhere != null || summary.ownedElsewhere != null || movingOrMovedAway(summary);
}

export function chatWaitTargetMatches(summary: SummaryLike, waitFor: ChatWaitTarget): boolean {
  const status = str(summary.status);
  const phase = str(summary.phase);
  const awaitingInput = summary.awaitingInput === true || phase === "blocked";
  const cliSession = summary.cliSession && typeof summary.cliSession === "object"
    ? summary.cliSession as SummaryLike
    : null;
  const cliStatus = str(cliSession?.status);
  // Its "idle" would be a guess, and acting on it is how a caller sent into a
  // running chat. Only the shared row's end is a fact here.
  if (chatIdleStateUnknownHere(summary)) {
    return waitFor === "terminal" && summary.endedAt != null;
  }
  if (waitFor === "idle") return status === "idle" || phase === "idle";
  if (waitFor === "active") return (status === "active" || phase === "running") && !awaitingInput;
  if (waitFor === "awaiting-input") return awaitingInput;
  return status === "failed"
    || status === "interrupted"
    || status === "completed"
    || summary.endedAt != null
    || (cliStatus !== null && cliStatus !== "running");
}

/**
 * The chat waits on a card only the user can answer (a real-input lease, a
 * consent, a secret). No agent can move it, so a wait for "idle", "active" or
 * "terminal" would only run out its clock: the CLI wait stops and says so, and
 * a durable waiter tells its caller once while it stays armed.
 */
export function chatWaitsOnUser(summary: SummaryLike, waitFor: ChatWaitTarget): boolean {
  // A card on a moved chat's old copy is not the chat's card any more.
  return waitFor !== "awaiting-input" && summary.pendingInputUserOnly === true && !movingOrMovedAway(summary);
}

/** A durable wait one chat armed on others. */
export type ChatWaiter = {
  id: string;
  /** Only the host can add this when queuing a person's CLI prompt. */
  cliOrigin?: CliHumanOrigin;
  /** The chat that armed it; woken when it fires (`action.kind === "wake"`). */
  callerSessionId: string | null;
  targetSessionIds: string[];
  mode: "all" | "any";
  waitFor: ChatWaitTarget;
  action:
    | { kind: "wake" }
    /**
     * "Start B after A": send this prompt to `sessionId` once the targets match.
     * `metadata` is the provenance the host derived when the wait was armed
     * (never a caller's own), so B sees who it is from.
     */
    | { kind: "send"; sessionId: string; text: string; metadata?: Record<string, unknown> };
  createdAt: string;
  expiresAt: string;
  /**
   * `<target>:<card item id>` for each user-only card the caller was already
   * told about, so a restart or a re-check does not tell it twice.
   */
  userWaitsNoticed?: string[];
  /**
   * The targets matched while the session to wake could not take a wake yet
   * (a tracked agent CLI mid-turn). The wait fires as matched once it can,
   * even if a target has moved on since.
   */
  matchedWhileDeferred?: boolean;
};

export type ArmChatWaitArgs = {
  /** Required for a wake; the chat to wake. */
  callerSessionId?: string | null;
  targetSessionIds: string[];
  mode?: "all" | "any";
  waitFor?: ChatWaitTarget;
  /** Send this prompt to `sendToSessionId` instead of waking the caller. */
  sendToSessionId?: string | null;
  text?: string | null;
  /** Host-derived provenance for the sent prompt; the RPC edge sets it, never a caller. */
  sendMetadata?: Record<string, unknown> | null;
  /** Give up after this long (default 24 h). */
  timeoutMinutes?: number | null;
};

export type ChatWaitForArgs = {
  sessionId: string;
  waitFor?: ChatWaitTarget;
  /** One long-poll's budget; the CLI loops. Capped at 25 s. */
  timeoutMs?: number;
  /**
   * Answer at once with `waitingOnUser` when the chat waits on a card only
   * the user can answer. Opt-in: an older CLI calls again with no pause, as
   * each call used to block, so an early answer would make it spin.
   */
  stopWhenUserWaits?: boolean;
};

export type ChatWaitForResult = {
  matched: boolean;
  missing?: boolean;
  /** Not matched, and it will not match until the user answers a card (`chatWaitsOnUser`). */
  waitingOnUser?: boolean;
  summary: Record<string, unknown> | null;
};
