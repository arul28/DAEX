import { reportQuietFailure } from "./quietFailure";

export type VisibleTurnFinishedEvent = {
  sessionId: string;
  turnId: string;
  completedAt: number;
};

const listeners = new Set<(event: VisibleTurnFinishedEvent) => void>();

/**
 * Emit once per user-initiated visible assistant reply that completes cleanly
 * in the active chat. Consumed by `OnboardingTourHost` (Track 2A) and
 * `SurveyHost` (Track 2B). Carries no prompt or reply text.
 */
export function emitVisibleTurnFinished(event: VisibleTurnFinishedEvent): void {
  if (!event.sessionId || !event.turnId) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (error) {
      // Never let one subscriber break others.
      reportQuietFailure("chat_turn", "visible_turn_finished_listener", error);
    }
  }
}

export function subscribeVisibleTurnFinished(
  listener: (event: VisibleTurnFinishedEvent) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
