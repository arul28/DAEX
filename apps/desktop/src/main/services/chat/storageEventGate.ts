import {
  STORAGE_ANSWER_LIMIT_MS,
  StorageNotAnsweringError,
  hasUnansweringRoots,
  onUnansweringRootsChange,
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
 * The line ends at a time limit or a size limit. Answers to DAEX's own requests
 * still run, so that no request stays open; the events are dropped, and
 * `onLimit` stops the turn. An agent that sends nothing, or that is at rest, is
 * never stopped by the time limit.
 *
 * A Stop opens the gate: the line runs at once, against the silent drive, so
 * the Stop works as it does with no gate. Events in it can be lost.
 *
 * A held step that lets the agent act (`refuse`) runs only when the drive
 * answers. A Stop, a limit and a teardown refuse it, and so does an open gate.
 */

/** About ten times what a fast agent streams in the time limit. */
const MAX_HELD_STEPS = 100_000;
const MAX_HELD_BYTES = 64 * 1024 * 1024;
/** What a line that waits outside the gate costs at least, so that the size limit also bounds how many wait. */
export const MIN_HELD_LINE_BYTES = Math.ceil(MAX_HELD_BYTES / MAX_HELD_STEPS);

type HeldStep = {
  run: () => void;
  /** At the limit, in place of `run`. An event without it is dropped there. */
  atLimit?: (error: Error) => void;
  /** In place of `run` when a Stop, a limit or a teardown ends the line. */
  refuse?: () => void;
  isEvent: boolean;
  /** Its own size and what `noteBytes` added. All of it goes with the step. */
  bytes: number;
};

export type StorageEventGate = {
  /**
   * Runs `step` now, or in its place in the line. `event`: the limit drops it,
   * and its loss is a gap in the chat. Else it settles a request, at the limit too.
   * `refuse`: the agent waits for this step before it acts (an approval, a tool).
   */
  run(
    step: () => void,
    options?: { event?: boolean; bytes?: () => number; atLimit?: (error: Error) => void; refuse?: () => void },
  ): void;
  /**
   * For a reader that takes its next event only after this one: null when it
   * may go on now, else a promise for its place in the line, which rejects at
   * the limit. Use `const hold = gate.ready(); if (hold) await hold;`.
   */
  ready(): Promise<void> | null;
  /** Counts bytes that wait elsewhere for this line (an agent's own library, a shared process). They go with its last step. */
  noteBytes(bytes: number): void;
  isHolding(): boolean;
  /** Whether a step would wait now. */
  isClosed(): boolean;
  /** Null when nothing is held, else a promise for the end of the line. */
  whenEmpty(): Promise<void> | null;
  /** For a Stop: runs the line now, refuses what lets the agent act, and holds nothing until the drive answers or `close`. */
  open(): void;
  /** A new turn starts: its events wait again. */
  close(): void;
  /**
   * Drops the held events: their agent is gone. Waiting readers go on and find
   * that out. Requests settle after the caller's own teardown: one of a runtime
   * that still starts is not known to it. Answers how many events it dropped.
   */
  clear(): number;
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
  /** The pump of the current line; whoever takes the line ends it. */
  let pump: AbortController | null = null;
  let opened = false;
  let stopListening: (() => void) | null = null;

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

  const runCaught = (work: () => void): void => {
    try {
      work();
    } catch (error) {
      options.onStepError(error);
    }
  };

  const limitError = (): StorageNotAnsweringError => {
    const root = markedRoot() ?? options.roots()[0] ?? "";
    return new StorageNotAnsweringError(root, unansweringRootOf(root) ?? root);
  };

  /** Settles DAEX's own requests that wait in the line. The events stay. */
  const settleRequests = (error: Error): void => {
    const requests = line.filter((step) => !step.isEvent);
    line = line.filter((step) => step.isEvent);
    for (const step of requests) bytes -= step.bytes;
    for (const step of requests) runCaught(() => (step.atLimit ?? step.run)(error));
  };

  const giveUp = (reason: "time" | "size"): void => {
    const error = limitError();
    settleRequests(error);
    const dropped = takeLine();
    runCaught(() => options.onLimit(error, { lostEvents: dropped.length, reason }));
    for (const step of dropped) runCaught(() => (step.refuse ?? step.atLimit)?.(error));
    announceEmpty();
  };

  const runLine = (stopped = false): void => {
    for (const step of takeLine()) runCaught((stopped && step.refuse) || step.run);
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
          settleRequests(limitError());
          if (own.signal.aborted) return;
          if (line.length === 0) {
            // Only requests waited: with none left, nothing is held any more.
            takeLine();
            announceEmpty();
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
      if (step) {
        bytes -= step.bytes;
        runCaught(step.run);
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

  const hold = (step: HeldStep): void => {
    line.push(step);
    bytes += step.bytes;
    if (!pump) {
      // If the pump itself fails, the line goes on as if there were no gate: it never stays closed.
      void startPump().catch((error) => {
        options.onStepError(error);
        runLine();
      });
    }
    if (line.length > maxSteps || bytes > maxBytes) giveUp("size");
  };

  const endOpen = (): void => {
    opened = false;
    stopListening?.();
    stopListening = null;
  };

  /** An open gate ends with its silence, also when nothing comes before the next one. */
  const closeWhenAnswered = (): void => {
    if (markedRoot() === null) endOpen();
  };

  const mustWait = (): boolean => {
    if (pump !== null) return true;
    if (markedRoot() !== null) return !opened;
    opened = false;
    return false;
  };

  return {
    run(step, { event = false, bytes: sizeOf, atLimit, refuse } = {}) {
      // `opened` still counts after `mustWait` only while the drive is silent.
      if (!mustWait()) (opened && refuse ? refuse : step)();
      else hold({ run: step, atLimit, refuse, isEvent: event, bytes: sizeOf?.() ?? 0 });
    },
    ready() {
      if (!mustWait()) return null;
      return new Promise<void>((resolve, reject) => hold({ run: resolve, atLimit: reject, isEvent: true, bytes: 0 }));
    },
    noteBytes(size) {
      if (!pump) return;
      const last = line.at(-1);
      if (!last) {
        hold({ run: () => {}, isEvent: true, bytes: size });
        return;
      }
      last.bytes += size;
      bytes += size;
      if (bytes > maxBytes) giveUp("size");
    },
    isHolding: () => pump !== null,
    isClosed: mustWait,
    whenEmpty: () => (pump === null ? null : new Promise<void>((resolve) => emptyWaiters.push(resolve))),
    open() {
      opened = true;
      if (pump) runLine(true);
      stopListening ??= onUnansweringRootsChange(closeWhenAnswered);
      closeWhenAnswered();
    },
    close: endOpen,
    clear() {
      // A listener would keep a closed chat in memory until the drive answers.
      endOpen();
      if (!pump) return 0;
      const dropped = takeLine();
      for (const step of dropped) {
        if (step.refuse) runCaught(step.refuse);
        else if (!step.isEvent) setImmediate(() => runCaught(step.run));
        else if (step.atLimit) step.run();
      }
      announceEmpty();
      return dropped.filter((step) => step.isEvent).length;
    },
  };
}
