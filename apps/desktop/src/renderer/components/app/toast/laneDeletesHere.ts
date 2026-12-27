/** A delete's events can arrive this long after its answer. */
const LATE_EVENTS_MS = 60_000;

const here = new Map<string, number>();

/** The lane's delete runs in this window, whose own toast says how it goes. Call the answer when it ended. */
export function noteLaneDeleteHere(laneId: string): () => void {
  here.set(laneId, (here.get(laneId) ?? 0) + 1);
  return () => {
    window.setTimeout(() => {
      const left = (here.get(laneId) ?? 1) - 1;
      if (left > 0) here.set(laneId, left);
      else here.delete(laneId);
    }, LATE_EVENTS_MS);
  };
}

/** Whether this window reports the lane's delete itself: its events show no second notice. */
export function isLaneDeleteHere(laneId: string): boolean {
  return here.has(laneId);
}
