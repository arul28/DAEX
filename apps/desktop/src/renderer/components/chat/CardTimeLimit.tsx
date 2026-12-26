import { useEffect, useState } from "react";
import { Clock } from "@phosphor-icons/react";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { TIME_LIMIT_ENDING_MS, type PendingInputTimeLimit } from "../../../shared/pendingInputTimeLimit";
import { hostNowMs } from "./hostClock";

/**
 * How long the agent still waits on this card (`providerMetadata.timeLimit`),
 * said twice and calmly: a thin line along the card's top edge that runs out,
 * and a short note beside the buttons. Both change color once, for the last
 * 15 seconds. Neither closes the card: the agent does (`timedOutCard.ts`).
 *
 * The time already gone is read once, against the host's clock, so a reload or
 * a second device joins at the right point; CSS moves the line from there.
 * Mount one per card (`key`).
 */
export function useCardTimeLimit(limit: PendingInputTimeLimit | null, sessionId: string | null | undefined): { goneMs: number; ending: boolean } {
  const [goneMs] = useState(() => (limit ? Math.min(limit.waitsMs, Math.max(0, hostNowMs(sessionId) - limit.askedAtMs)) : 0));
  const untilEndingMs = limit ? limit.waitsMs - goneMs - TIME_LIMIT_ENDING_MS : 0;
  const [ending, setEnding] = useState(limit !== null && untilEndingMs <= 0);
  const counts = limit !== null;
  useEffect(() => {
    if (!counts || ending) return;
    const timer = setTimeout(() => setEnding(true), untilEndingMs);
    return () => clearTimeout(timer);
    // The first reading holds for the card's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counts, ending]);
  return { goneMs, ending };
}

export function CardTimeLine({ limit, goneMs, ending }: { limit: PendingInputTimeLimit; goneMs: number; ending: boolean }) {
  return (
    <span className="ade-pc-time" data-ending={ending || undefined} aria-hidden>
      <i style={{ animationDuration: `${limit.waitsMs}ms`, animationDelay: `${-goneMs}ms` }} />
    </span>
  );
}

/** Both notes take their place from the start, so the change moves nothing. */
export function CardTimeNote({ limit, ending }: { limit: PendingInputTimeLimit; ending: boolean }) {
  return (
    <span className="ade-pc-time-note" data-ending={ending || undefined} data-testid="agent-card-time-note">
      <Clock size={13} aria-hidden />
      <span role="status">
        <span hidden={ending || undefined}>{AGENT_CARD_LABELS.timeWaits(limit.waitsMs)}</span>
        <span hidden={!ending || undefined}>{AGENT_CARD_LABELS.timeEnding}</span>
      </span>
    </span>
  );
}
