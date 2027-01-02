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
const NO_LANE_IDS: ReadonlySet<string> = new Set();
let laneIds: ReadonlySet<string> = NO_LANE_IDS;
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
  laneIds = next;
  for (const listener of listeners) listener();
}

/** Called with every review the page reads. The same set while nothing is new. */
export function noteVerifyLanes(runs: readonly Pick<VerifyRun, "laneId">[]): void {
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
  if (laneIds.size) publish(NO_LANE_IDS);
});
