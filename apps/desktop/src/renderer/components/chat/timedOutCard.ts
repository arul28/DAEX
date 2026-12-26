import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { PendingInputRequest } from "../../../shared/types";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import type { DerivedPendingInput } from "./pendingInput";

/**
 * Cards whose agent stopped waiting, which the person closed here with Dismiss
 * or Ask to retry. Only this window's view: the host closed the card already,
 * and its receipt says "Timed out" on every device. A string is why the retry
 * message did not go out; the card is back with it.
 */
let closedHere: ReadonlyMap<string, true | string> = new Map();
const listeners = new Set<() => void>();

const cardKey = (sessionId: string, itemId: string): string => `${sessionId}\u0000${itemId}`;

function put(key: string, value: true | string): void {
  closedHere = new Map(closedHere).set(key, value);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const peek = (): ReadonlyMap<string, true | string> => closedHere;
const NONE: ReadonlyMap<string, true | string> = new Map();
const peekNone = (): ReadonlyMap<string, true | string> => NONE;

export type TimedOutCard = { itemId: string; request: PendingInputRequest; error: string | null };

/** The newest timed-out card this window still shows for a chat, and the two ways to close it. */
export function useTimedOutCard(sessionId: string | null, entries: readonly DerivedPendingInput[] | undefined): {
  card: TimedOutCard | null;
  dismiss: () => void;
  /** Closes the card at once and sends; a message that did not go out brings it back with the reason. */
  retry: (send: (request: PendingInputRequest) => Promise<string | null>) => void;
} {
  // A chat without such a card is not drawn again when another chat's card closes.
  const read = entries?.some((entry) => entry.timedOut) ? peek : peekNone;
  const closed = useSyncExternalStore(subscribe, read, read);
  const card = useMemo((): TimedOutCard | null => {
    if (!sessionId) return null;
    const entry = entries?.findLast((candidate) => candidate.timedOut && closed.get(cardKey(sessionId, candidate.itemId)) !== true);
    if (!entry) return null;
    const error = closed.get(cardKey(sessionId, entry.itemId));
    return { itemId: entry.itemId, request: entry.request, error: typeof error === "string" ? error : null };
  }, [closed, entries, sessionId]);
  const dismiss = useCallback(() => {
    if (sessionId && card) put(cardKey(sessionId, card.itemId), true);
  }, [card, sessionId]);
  const retry = useCallback((send: (request: PendingInputRequest) => Promise<string | null>) => {
    if (!sessionId || !card) return;
    const key = cardKey(sessionId, card.itemId);
    put(key, true);
    void send(card.request).then((failure) => { if (failure) put(key, failure); });
  }, [card, sessionId]);
  return { card, dismiss, retry };
}

registerAccountOwnedCache("timedOutCards", () => {
  closedHere = new Map();
  for (const listener of listeners) listener();
});
