import { APPLE_PLAN_CLOSED_ANSWER_KEY } from "./applePlan";
import { readRecord } from "./guards";
import { ownQuestionValue } from "./pendingInputAnswers";
import type { PendingInputRequest } from "./types";

/**
 * How long the agent itself waits for an answer, on a card whose agent gives
 * up (an Antigravity subagent: 60 s). It lives in `providerMetadata`, so every
 * client and an older host's reader keep it. `askedAtMs` is the host's clock:
 * a client reads it against the host's time (`hostClock.ts`), never its own.
 *
 * It only draws the time. The agent's own word closes the card
 * (`AcpDialect.childQuestions`), never a timer in DAEX. Only a card whose
 * runtime was replaced cannot hear it: there, an answer after the limit is refused.
 */
export const PENDING_INPUT_TIME_LIMIT_KEY = "timeLimit" as const;
/** `answers.__closed` of a receipt whose agent stopped waiting. An older client reads "Cancelled". */
export const PENDING_INPUT_TIMED_OUT = "timed_out" as const;
/** What a late answer is told, on every device. */
export const PENDING_INPUT_TIMED_OUT_REFUSAL = "This request timed out before it was answered. Ask the agent to request permission again.";
/** The last part of the wait, which the card shows in the warning color. */
export const TIME_LIMIT_ENDING_MS = 15_000;

export type PendingInputTimeLimit = { askedAtMs: number; waitsMs: number };

export function readPendingInputTimeLimit(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): PendingInputTimeLimit | null {
  const limit = readRecord(request?.providerMetadata?.[PENDING_INPUT_TIME_LIMIT_KEY]);
  const { askedAtMs, waitsMs } = limit ?? {};
  return typeof askedAtMs === "number" && Number.isFinite(askedAtMs) && typeof waitsMs === "number" && waitsMs > 0
    ? { askedAtMs, waitsMs }
    : null;
}

/** Whether a card's receipt says that the agent stopped waiting. */
export function closedAsTimedOut(answers: Record<string, string | string[]> | null | undefined): boolean {
  return ownQuestionValue(answers, APPLE_PLAN_CLOSED_ANSWER_KEY) === PENDING_INPUT_TIMED_OUT;
}
