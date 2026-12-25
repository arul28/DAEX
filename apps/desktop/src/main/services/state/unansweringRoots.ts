import path from "node:path";
import { markExpected } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";

/**
 * Folders that are not answering right now, and the error a file call under
 * one gets instead of waiting.
 *
 * macOS holds an `open()` in the kernel while it asks, on that computer's
 * screen, whether ADE may use a drive or folder; a hung network drive does the
 * same anywhere. The brain's project-root monitor finds such a folder off the
 * main thread and lists it here. Everything that would open a file under it
 * synchronously on the main thread checks first and fails fast: the brain's
 * `fs` wrapper (`syncFsCallTracker`) and the native SQLite openers, which no
 * `fs` wrapper sees. Empty in every process but a brain with a waiting folder.
 */

let roots: string[] = [];

/**
 * What is slow while a root is listed: only this drive, or the whole computer
 * (its own disk did not answer in time either). It picks the words a person
 * reads, never whether a call fails.
 */
export type UnansweringCause = "drive" | "computer";
let cause: UnansweringCause = "drive";
const changeListeners = new Set<() => void>();

/** macOS and Windows match paths without case, and Windows either separator. */
function comparablePath(value: string): string {
  if (process.platform === "win32") return value.replace(/\\/g, "/").toLowerCase();
  return process.platform === "darwin" ? value.toLowerCase() : value;
}

/** Replaces the list; empty clears it. The cause stays readable after a clear: a turn's card can follow it. */
export function setUnansweringRoots(next: readonly string[], nextCause?: UnansweringCause): void {
  roots = next.map((root) => root.replace(/[\\/]+$/, ""));
  if (nextCause) cause = nextCause;
  for (const listener of [...changeListeners]) listener();
}

/** Hears every new list, in the order of registration and before any {@link whenStorageAnswers} promise goes on. */
export function onUnansweringRootsChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export function unansweringCause(): UnansweringCause {
  return cause;
}

/** How long a caller waits for a drive that does not answer. */
export const STORAGE_ANSWER_LIMIT_MS = 120_000;

/**
 * Tells the caller when `target` answers again: null when no listed folder
 * holds it (nothing to await, no cost), else a promise that ends when the
 * folder leaves the list, at the limit, or on the signal. It reads no file and
 * never polls: the monitor's next verdict ends it. Waiters end in the order in
 * which they came.
 */
export function whenStorageAnswers(
  target: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<"answered" | "timeout" | "aborted"> | null {
  if (unansweringRootOf(target) === null) return null;
  const { signal } = options;
  return new Promise((resolve) => {
    const finish = (outcome: "answered" | "timeout" | "aborted"): void => {
      clearTimeout(timer);
      changeListeners.delete(onChange);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onChange = (): void => {
      if (unansweringRootOf(target) === null) finish("answered");
    };
    const onAbort = (): void => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), Math.max(0, options.timeoutMs ?? STORAGE_ANSWER_LIMIT_MS));
    timer.unref?.();
    changeListeners.add(onChange);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Whether any folder is listed: false on a normal day, before a caller builds a path to ask about. */
export function hasUnansweringRoots(): boolean {
  return roots.length > 0;
}

/** The listed folder that contains `target`, or null. Cheap when the list is empty. */
export function unansweringRootOf(target: string): string | null {
  if (roots.length === 0) return null;
  // A relative path is relative to this process's folder, which may itself be
  // inside a marked root; only resolved while a root is marked.
  const candidate = comparablePath(path.isAbsolute(target) ? target : path.resolve(target));
  for (const root of roots) {
    const comparableRoot = comparablePath(root);
    if (candidate === comparableRoot) return root;
    if (candidate.startsWith(comparableRoot)) {
      const next = candidate.charAt(comparableRoot.length);
      if (next === "/" || next === "\\") return root;
    }
  }
  return null;
}

const NOT_ANSWERING_MARK = "right now: it is not answering.";

/**
 * The fast failure that stands in for a wait. Coded `storage_read_failed`,
 * ADE's "unreadable, not corrupt" verdict, so callers and devices show the
 * reason; deliberately no errno or syscall, which would read as an internal
 * fault and be hidden behind a reference.
 */
export class StorageNotAnsweringError extends Error {
  readonly code = "storage_read_failed";
  readonly path: string;
  constructor(target: string, root: string) {
    super(`${BRAND.NAME} can't read ${root} on this computer ${NOT_ANSWERING_MARK} ${notAnsweringHint()}`);
    this.path = target;
    // The machine's drive, not a defect in ADE: never a Sentry issue.
    markExpected(this, "environment");
  }
}

/** Whether an error is this fast failure, or a text that repeats it (a provider keeps only the words). */
export function isStorageNotAnsweringFailure(error: unknown): boolean {
  if (error instanceof StorageNotAnsweringError) return true;
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return text.includes(NOT_ANSWERING_MARK) && text.includes(`${BRAND.NAME} can't read `);
}

/** What to check, based on whether the computer itself is overloaded or a drive stopped answering. */
function notAnsweringHint(): string {
  if (cause === "computer") {
    return "This computer is under heavy load and disk reads are stalling; wait a moment or free up memory/CPU, then try again.";
  }
  if (process.platform === "darwin") {
    return `If macOS is asking on this computer's screen whether ${BRAND.NAME} may use this drive or folder, allow it; if the drive is not responding, reconnect it.`;
  }
  if (process.platform === "win32") {
    return "If it is on a network, USB or cloud drive, open it in File Explorer to check that it is connected and signed in; if the drive is not responding, reconnect it.";
  }
  return "If it is on a network or removable drive, check that it is still mounted; if the drive is not responding, reconnect it.";
}

/** Throws {@link StorageNotAnsweringError} when `target` is under a listed folder. */
export function assertStorageAnswering(target: string): void {
  const root = unansweringRootOf(target);
  if (root !== null) throw new StorageNotAnsweringError(target, root);
}
