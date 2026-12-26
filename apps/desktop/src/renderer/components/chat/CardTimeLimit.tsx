import { useEffect, useState, useSyncExternalStore } from "react";
import { Clock } from "@phosphor-icons/react";
import { AGENT_CARD_LABELS } from "../../../shared/agentCard";
import { TIME_LIMIT_ENDING_MS, type PendingInputTimeLimit } from "../../../shared/pendingInputTimeLimit";
import { hostClockOffsetMs, subscribeHostClock } from "./hostClock";

/**
 * How long the agent still waits on this card (`providerMetadata.timeLimit`),
 * said twice and calmly: a thin line along the card's top edge that runs out,
 * and a short note beside the buttons. Both change color once, for the last
 * 15 seconds. Neither closes the card: the agent does (`timedOutCard.ts`).
 *
 * The time already gone is read against the host's clock when the card mounts,
 * so a reload or a second device joins at the right point, and again if that
 * clock becomes known later (a card from saved history). CSS moves the line
 * from there. Mount one per card (`key`).
 */
export function useCardTimeLimit(limit: PendingInputTimeLimit | null, sessionId: string | null | undefined): { goneMs: number; ending: boolean } {
  const [mountedAtMs] = useState(Date.now);
  const offsetMs = useSyncExternalStore(subscribeHostClock, () => (limit ? hostClockOffsetMs(sessionId) : 0));
  const goneMs = limit ? Math.min(limit.waitsMs, Math.max(0, mountedAtMs - offsetMs - limit.askedAtMs)) : 0;
  /** On this window's clock. */
  const endingAtMs = limit ? mountedAtMs + limit.waitsMs - goneMs - TIME_LIMIT_ENDING_MS : null;
  const [ending, setEnding] = useState(endingAtMs !== null && endingAtMs <= mountedAtMs);
  useEffect(() => {
    if (endingAtMs === null) return;
    const untilMs = endingAtMs - Date.now();
    setEnding(untilMs <= 0);
    if (untilMs <= 0) return;
    const timer = setTimeout(() => setEnding(true), untilMs);
    return () => clearTimeout(timer);
  }, [endingAtMs]);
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
