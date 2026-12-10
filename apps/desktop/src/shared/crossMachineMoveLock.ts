import { isCodedError } from "./codedError";
import type { ExpectedErrorKind } from "./expectedError";
import type { AgentChatCrossMachineHandoffRecord } from "./types/chat";

/** The code a moved-away refusal carries, in the RPC envelope and on the error. */
export const CHAT_MOVED_AWAY_CODE = "chat_moved_away";

export type CrossMachineMoveLock = {
  handoffId: string;
  targetMachineKey: string | null;
  targetMachineName: string;
  targetSessionId: string;
};

/** A source chat is locked only while its latest move is still continued away. */
export function crossMachineMoveLock(
  record: AgentChatCrossMachineHandoffRecord | null | undefined,
): CrossMachineMoveLock | null {
  if (!record || record.state !== "continued" || record.resumedHere) return null;
  const handoffId = record.handoffId?.trim() || record.continuedOn?.handoffId?.trim() || "unknown";
  const targetMachineKey = record.targetMachineKey?.trim() || record.continuedOn?.targetMachineKey?.trim() || null;
  const targetMachineName = record.targetMachineName?.trim() || record.continuedOn?.targetMachineName?.trim() || "another machine";
  const targetSessionId = record.targetSessionId?.trim() || record.continuedOn?.targetSessionId?.trim() || "unknown";
  return { handoffId, targetMachineKey, targetMachineName, targetSessionId };
}

/** The chat's move to another machine is being sent right now: no chat there yet, and it may still fail. */
export function crossMachineMoveSending(record: AgentChatCrossMachineHandoffRecord | null | undefined): boolean {
  return record?.state === "sending";
}

/**
 * What DAEX delivers to this chat must not land in this copy: the chat is
 * moving to another machine right now, or already continues there.
 */
export function crossMachineMoveHoldsDelivery(record: AgentChatCrossMachineHandoffRecord | null | undefined): boolean {
  return crossMachineMoveSending(record) || crossMachineMoveLock(record) != null;
}

/** Stable typed refusal shared by explicit turns and automatic delivery paths. */
export class MovedAwayChatError extends Error {
  readonly code = CHAT_MOVED_AWAY_CODE;
  readonly sessionId: string;
  readonly targetSessionId: string;
  readonly targetMachineName: string;

  constructor(sessionId: string, target: CrossMachineMoveLock) {
    super(
      `This chat continues on ${target.targetMachineName}. Send there instead (chat ${target.targetSessionId}), or choose "Work here instead" first.`,
    );
    this.name = "MovedAwayChatError";
    this.sessionId = sessionId;
    this.targetSessionId = target.targetSessionId;
    this.targetMachineName = target.targetMachineName;
  }
}

export function isMovedAwayChatError(error: unknown): error is MovedAwayChatError {
  return error instanceof MovedAwayChatError || isCodedError(error, CHAT_MOVED_AWAY_CODE);
}

/** The code a delivery refused while the chat's move is being sent carries. Older builds read it as a plain failure. */
export const CHAT_MOVE_IN_FLIGHT_CODE = "chat_move_in_flight";

/**
 * A delivery DAEX itself makes (a scheduled wake, a watch, a report, another
 * agent's message) refused while the chat's move to another machine is being
 * sent. Written into this copy, it could miss the copy that goes, or make the
 * move read the chat as changed. It is not a moved-away refusal: there is no
 * chat there yet, and the move may still fail. Hold it and try again: once
 * the move lands it gets the moved-away handling, and if it failed it is
 * delivered here. The person's own messages are never refused this way.
 */
export class ChatMoveInFlightError extends Error {
  readonly code = CHAT_MOVE_IN_FLIGHT_CODE;
  /** An answer to the caller, not a defect: Sentry keeps it out of issues (`expectedError.ts`). */
  readonly adeExpected: ExpectedErrorKind = "user";
  readonly sessionId: string;
  readonly targetMachineName: string;

  constructor(sessionId: string, targetMachineName: string) {
    super(`This chat is moving to ${targetMachineName} right now. Try again shortly.`);
    this.name = "ChatMoveInFlightError";
    this.sessionId = sessionId;
    this.targetMachineName = targetMachineName;
  }
}

export function isChatMoveInFlightError(error: unknown): error is ChatMoveInFlightError {
  return error instanceof ChatMoveInFlightError || isCodedError(error, CHAT_MOVE_IN_FLIGHT_CODE);
}

/** The chat continues on another machine, or is moving there right now: hold the delivery and try again later. */
export function isHeldForChatMove(error: unknown): boolean {
  return isMovedAwayChatError(error) || isChatMoveInFlightError(error);
}
