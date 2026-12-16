import { useCallback, useSyncExternalStore } from "react";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * The last frame each lane's desktop painted, and nothing else.
 *
 * Three surfaces want to show a lane's screen without owning its stream: the
 * Work pane's own panel (which produces the frames), the floating mini view in
 * the thread, and the Lanes tab's hover peek. Only one of them can hold the
 * decoder — a second WebCodecs reader would cost a second encoder client on the
 * Mac — so the other two read the last picture from here.
 *
 * Deliberately NOT a poller and not React state at the top of the tree. The
 * panel writes at most a few frames a second; a store with per-lane subscriber
 * sets means a write for lane A cannot re-render a row for lane B, and a lane
 * nobody is watching costs one map entry. `useSyncExternalStore` gives the
 * readers a snapshot with a stable identity, so an unchanged frame is a bail-out
 * rather than a render.
 *
 * The frame is a data URL rather than an `ImageBitmap` because the readers put
 * it straight into an `<img>`, and an ImageBitmap handed to three consumers has
 * an ownership question none of them can answer.
 *
 * Every picture is filed under `laneOnMachineKey`: the lane and the machine it
 * came from. Two machines can have a lane with the same id, and one machine's
 * screen must never show as the other's. The producer takes the key when it
 * opens its stream, and a reader asks with the key of the machine it shows.
 */

export type MacDesktopFrame = {
  laneId: string;
  /** `laneOnMachineKey` of the machine that the stream was opened on. */
  key: string;
  /** A `data:image/...` URL. Whatever the producer could cheaply encode. */
  dataUrl: string;
  width: number;
  height: number;
  /** `Date.now()` when the frame was decoded. */
  at: number;
  /** The caption of the action that produced it, when one is known. */
  caption: string | null;
};

/** Whose picture a producer draws: the lane, and its `laneOnMachineKey`. */
export type MacDesktopFrameOwner = Pick<MacDesktopFrame, "laneId" | "key">;

const frames = new Map<string, MacDesktopFrame>();
const subscribers = new Map<string, Set<() => void>>();

function notify(key: string): void {
  const listeners = subscribers.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

export function setMacDesktopFrame(frame: MacDesktopFrame): void {
  frames.set(frame.key, frame);
  notify(frame.key);
}

/** Replaces only the caption, keeping the picture and its identity. */
export function captionMacDesktopFrame(key: string, caption: string | null): void {
  const current = frames.get(key);
  if (!current || current.caption === caption) return;
  frames.set(key, { ...current, caption });
  notify(key);
}

export function getMacDesktopFrame(key: string | null | undefined): MacDesktopFrame | null {
  if (!key) return null;
  return frames.get(key) ?? null;
}

export function clearMacDesktopFrame(key: string): void {
  if (!frames.delete(key)) return;
  notify(key);
}

/** Every picture goes: a change of account, and between tests. */
export function resetMacDesktopFrames(): void {
  const keys = [...frames.keys()];
  frames.clear();
  for (const key of keys) notify(key);
}

// A lane's picture may come from another machine or a cloud Mac of the account.
registerAccountOwnedCache("macDesktopFrames", resetMacDesktopFrames);

export function subscribeMacDesktopFrame(key: string, listener: () => void): () => void {
  let listeners = subscribers.get(key);
  if (!listeners) {
    listeners = new Set();
    subscribers.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) subscribers.delete(key);
  };
}

/**
 * The last frame under this `laneOnMachineKey`, or null.
 *
 * A null key subscribes to nothing at all rather than to a sentinel key,
 * so a row with no lane costs no subscription.
 */
export function useMacDesktopFrame(key: string | null | undefined): MacDesktopFrame | null {
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeMacDesktopFrame(key, listener) : () => undefined),
    [key],
  );
  const snapshot = useCallback(() => getMacDesktopFrame(key), [key]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
