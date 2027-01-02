import { useSyncExternalStore } from "react";
import type { VerifyRun } from "../../shared/verify/verifyTypes";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { useAppStore } from "./appStore";

/**
 * The lanes that DAEX Verify made for its reviews, as far as this window knows
 * them. The computer that holds one leaves it out of its lists, and a row that
 * carries its own mark is hidden by that (`upstreamLanes.ts`). These ids cover
 * the rows that name only a lane: a file workspace, a launch.
 */
/** The review of each chat of theirs. A click on one that another computer holds asks here. */
let runOfChat: ReadonlyMap<string, string> = new Map();
export const verifyRunOfChat = (sessionId: string | null | undefined): string | null => (sessionId ? runOfChat.get(sessionId) ?? null : null);
const NO_LANE_IDS: ReadonlySet<string> = new Set();
let laneIds: ReadonlySet<string> = NO_LANE_IDS;
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
  laneIds = next;
  for (const listener of listeners) listener();
}

/** Called with every review the page reads. The same set while nothing is new. */
export function noteVerifyLanes(runs: readonly Pick<VerifyRun, "id" | "laneId" | "chats">[]): void {
  const chats = runs.flatMap(({ id, chats: own }) => own.flatMap(({ sessionId }) => (sessionId && !runOfChat.has(sessionId) ? [[sessionId, id] as const] : [])));
  if (chats.length) runOfChat = new Map([...runOfChat, ...chats]);
  const added = runs.flatMap(({ laneId }) => (laneId && !laneIds.has(laneId) ? [laneId] : []));
  if (added.length) publish(new Set([...laneIds, ...added]));
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const read = () => laneIds;

export function useVerifyLaneIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, read, read);
}

// Another account signed in: its reviews are not the last one's, and neither is the tab.
registerAccountOwnedCache("verify: tab and lanes", () => {
  useAppStore.getState().setVerifyTabOpen(false);
  runOfChat = new Map();
  if (laneIds.size) publish(NO_LANE_IDS);
});
