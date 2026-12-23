import {
  STORAGE_ANSWER_LIMIT_MS,
  StorageNotAnsweringError,
  hasUnansweringRoots,
  unansweringRootOf,
  whenStorageAnswers,
} from "../state/unansweringRoots";

/**
 * Holds what a running agent sends while its project's drive does not answer
 * (`unansweringRoots`). Each event's handler reads and writes that drive, so
 * one that ran during the mark failed and its event was lost.
 *
 * With no mark and nothing held, a step runs in the same call: no promise, no
 * timer, no copy. Else it waits in one line for the chat. When the drive
 * answers, the line runs in order, one step per event-loop turn with a new look
 * at the drive before each, and what arrives meanwhile goes behind it. A step
 * runs once; one that throws is reported and never run again.
 *
 * The line ends at a time limit or a size limit: it is dropped whole, and
 * `onLimit` stops the turn. An agent that sends nothing, or that is at rest, is
 * never stopped by the time limit.
 */

/** About ten times what a fast agent streams in the time limit. */
const MAX_HELD_STEPS = 100_000;
const MAX_HELD_BYTES = 64 * 1024 * 1024;

type HeldStep = {
  run: () => void;
  /** Ends a `ready` wait that the limit cut off. */
  fail?: (error: Error) => void;
  isEvent: boolean;
};

export type StorageEventGate = {
  /** Runs `step` now, or in its place in the line. `event`: its loss is a gap in the chat. */
  run(step: () => void, options?: { event?: boolean; bytes?: () => number }): void;
  /**
   * For a reader that takes its next event only after this one: null when it
   * may go on now, else a promise for its place in the line, which rejects at
   * the limit. Use `const hold = gate.ready(); if (hold) await hold;`.
   */
  ready(): Promise<void> | null;
  /** Counts bytes that an agent's own library keeps for a waiting reader. */
  noteBytes(bytes: number): void;
  isHolding(): boolean;
  /** Whether a step would wait now. */
  isClosed(): boolean;
  /** Null when nothing is held, else a promise for the end of the line. */
  whenEmpty(): Promise<void> | null;
  /** Forgets the line: its agent is gone. Waiting readers go on and find that out. */
  clear(): void;
};

export function createStorageEventGate(options: {
  /** The folders this chat's handlers read. */
  roots: () => readonly string[];
  /** The line was dropped. `lostEvents`: how many events were in it. */
  onLimit: (error: StorageNotAnsweringError, info: { lostEvents: number; reason: "time" | "size" }) => void;
  onStepError: (error: unknown) => void;
  /** Whether the time limit has a turn to stop. An agent at rest waits on, up to the size limit. */
  turnRunning: () => boolean;
  limitMs?: number;
  maxSteps?: number;
  maxBytes?: number;
}): StorageEventGate {
  const limitMs = options.limitMs ?? STORAGE_ANSWER_LIMIT_MS;
  const maxSteps = options.maxSteps ?? MAX_HELD_STEPS;
  const maxBytes = options.maxBytes ?? MAX_HELD_BYTES;
  let line: HeldStep[] = [];
  let bytes = 0;
  let emptyWaiters: Array<() => void> = [];
  /** The pump of the current line; `clear` and the limit end it. */
  let pump: AbortController | null = null;

  const markedRoot = (): string | null => {
    if (!hasUnansweringRoots()) return null;
    return options.roots().find((root) => unansweringRootOf(root) !== null) ?? null;
  };

  const takeLine = (): HeldStep[] => {
    const taken = line;
    line = [];
    bytes = 0;
    pump?.abort();
    pump = null;
    return taken;
  };

  const announceEmpty = (): void => {
    const waiters = emptyWaiters;
    emptyWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const giveUp = (reason: "time" | "size"): void => {
    const root = markedRoot() ?? options.roots()[0] ?? "";
    const error = new StorageNotAnsweringError(root, unansweringRootOf(root) ?? root);
    const dropped = takeLine();
    try {
      options.onLimit(error, { lostEvents: dropped.filter((step) => step.isEvent).length, reason });
    } catch (failure) {
      options.onStepError(failure);
    }
    for (const step of dropped) step.fail?.(error);
    announceEmpty();
  };

  const startPump = async (): Promise<void> => {
    const own = new AbortController();
    pump = own;
    let deadline = Date.now() + limitMs;
    while (!own.signal.aborted) {
      const root = markedRoot();
      if (root !== null) {
        const outcome = await whenStorageAnswers(root, { timeoutMs: deadline - Date.now(), signal: own.signal });
        if (own.signal.aborted) return;
        if (outcome === "timeout") {
          if (options.turnRunning()) {
            giveUp("time");
            return;
          }
          deadline = Date.now() + limitMs;
          continue;
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (own.signal.aborted) return;
      if (markedRoot() !== null) continue;
      const step = line.shift();
      deadline = Date.now() + limitMs;
      try {
        step?.run();
      } catch (error) {
        options.onStepError(error);
      }
      // The step itself can have cleared the line, or started a new one.
      if (own.signal.aborted) return;
      if (line.length === 0) {
        takeLine();
        announceEmpty();
        return;
      }
    }
  };

  /** The pump itself failed: the line goes on as if there were no gate, and never stays closed. */
  const passLine = (error: unknown): void => {
    options.onStepError(error);
    for (const step of takeLine()) {
      try {
        step.run();
      } catch (failure) {
        options.onStepError(failure);
      }
    }
    announceEmpty();
  };

  const hold = (step: HeldStep, size: number): void => {
    line.push(step);
    bytes += size;
    if (!pump) void startPump().catch(passLine);
    if (line.length > maxSteps || bytes > maxBytes) giveUp("size");
  };

  const mustWait = (): boolean => pump !== null || markedRoot() !== null;

  return {
    run(step, { event = false, bytes: sizeOf } = {}) {
      if (!mustWait()) step();
      else hold({ run: step, isEvent: event }, sizeOf?.() ?? 0);
    },
    ready() {
      if (!mustWait()) return null;
      return new Promise<void>((resolve, reject) => hold({ run: resolve, fail: reject, isEvent: true }, 0));
    },
    noteBytes(size) {
      if (!pump) return;
      bytes += size;
      if (bytes > maxBytes) giveUp("size");
    },
    isHolding: () => pump !== null,
    isClosed: mustWait,
    whenEmpty: () => (pump === null ? null : new Promise<void>((resolve) => emptyWaiters.push(resolve))),
    clear() {
      if (!pump) return;
      for (const step of takeLine()) if (step.fail) step.run();
      announceEmpty();
    },
  };
}
