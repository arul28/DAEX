import { AsyncLocalStorage } from "node:async_hooks";
import { BRAND } from "../../../shared/brand";
import type { AgentChatEvent } from "../../../shared/types";
import {
  isStorageNotAnsweringFailure,
  onUnansweringRootsChange,
  unansweringCause,
  unansweringRootOf,
  whenStorageAnswers,
} from "../state/unansweringRoots";

/**
 * What a chat does while its project's drive does not answer
 * (`unansweringRoots`): a new message waits, the end of a turn that needs the
 * drive is finished later, and a turn that did stop says why in plain words.
 */

/**
 * How long a message waits. Shorter than every client's own limit with its
 * checks (iPhone and CLI 120 s; desktop 30 s and web 65 s, and both then look
 * for the message for two more minutes): a client hears what became of its
 * message before it hands the text back, so a person never sends a second copy
 * of one that still waits here.
 */
export const HELD_SEND_LIMIT_MS = 110_000;

/** Why a waiting message was not sent. */
export type UnsentReason = "timeout" | "stopped";

type HeldLine = {
  /** Settles once every message before the next one has settled. */
  tail: Promise<void>;
  unsettled: number;
  /** One per message that still waits, in order; its abort is the Stop of that message. */
  waiting: AbortController[];
  /** Clients were told that a message waits. */
  announced: boolean;
  /** Waiting messages by client send id: a client's retry joins its first copy. */
  byId: Map<string, Promise<unknown>>;
};

export type StorageSendHold = {
  /**
   * Runs `send` now when the drive answers and no message of the chat waits.
   * Else the message waits its turn and then for the drive, before anything of
   * it is written: `send(true)` runs once, or `unsent` says what becomes of it.
   */
  run<T>(args: {
    sessionId: string;
    clientSendId?: unknown;
    /** The folders the send reads. */
    roots: readonly string[];
    /** The time at which this message gives up, for a caller whose own wait is already part of the limit. */
    until?: number;
    send: (held: boolean) => Promise<T>;
    unsent: (reason: UnsentReason) => Promise<T>;
  }): Promise<T>;
  /** Stop: no waiting message of the chat is sent any more, or only the first one is not. Answers how many it stopped. */
  stop(sessionId: string, which?: "all" | "first"): number;
  stopAll(): void;
};

export function createStorageSendHold(options: {
  /** A message starts to wait, or none waits any more: called before the first one is sent. */
  onHeldChange?: (sessionId: string, held: boolean) => void;
  /** What the chat must finish before a message once the drive answers; null when nothing. */
  before?: (sessionId: string) => Promise<void> | null;
  limitMs?: number;
} = {}): StorageSendHold {
  const limitMs = options.limitMs ?? HELD_SEND_LIMIT_MS;
  const lines = new Map<string, HeldLine>();
  // A public send calls the internal one: the inner call is the same message
  // and must not wait for itself. `active` ends with the send, so work that it
  // left behind (a provider's reader) is not taken for it later.
  const scopes = new AsyncLocalStorage<{ sessionId: string; active: boolean }>();

  const announce = (sessionId: string, line: HeldLine, held: boolean): void => {
    if (line.announced === held) return;
    line.announced = held;
    options.onHeldChange?.(sessionId, held);
  };

  /** Waits for the messages before this one, but never past its own limit or a Stop. */
  const waitForTurn = (before: Promise<void>, deadline: number, signal: AbortSignal): Promise<UnsentReason | null> =>
    new Promise((resolve) => {
      const finish = (reason: UnsentReason | null): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(reason);
      };
      const onAbort = (): void => finish("stopped");
      const timer = setTimeout(() => finish("timeout"), Math.max(0, deadline - Date.now()));
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      void before.then(() => finish(null));
    });

  const waitForDrive = async (sessionId: string, roots: readonly string[], deadline: number, signal: AbortSignal): Promise<UnsentReason | null> => {
    for (;;) {
      if (signal.aborted) return "stopped";
      // Also when the drive answers: past the limit the client may have sent it again.
      if (Date.now() >= deadline) return "timeout";
      const marked = roots.find((root) => unansweringRootOf(root) !== null);
      if (marked === undefined) {
        const first = options.before?.(sessionId);
        if (!first) return null;
        const reason = await waitForTurn(first, deadline, signal);
        if (reason) return reason;
        continue;
      }
      const outcome = await whenStorageAnswers(marked, { timeoutMs: deadline - Date.now(), signal });
      if (outcome === "timeout") return "timeout";
    }
  };

  const stop = (sessionId: string, which: "all" | "first" = "all"): number => {
    const line = lines.get(sessionId);
    if (!line) return 0;
    if (which === "all") {
      // A message sent after the Stop starts a line of its own.
      lines.delete(sessionId);
      announce(sessionId, line, false);
    }
    const stopped = line.waiting.splice(0, which === "all" ? line.waiting.length : 1);
    for (const message of stopped) message.abort();
    return stopped.length;
  };

  return {
    run({ sessionId, clientSendId, roots, until, send, unsent }) {
      const scope = scopes.getStore();
      if (scope?.active && scope.sessionId === sessionId) return send(false);
      let line = lines.get(sessionId);
      if (!line && roots.every((root) => unansweringRootOf(root) === null) && !options.before?.(sessionId)) return send(false);
      const id = typeof clientSendId === "string" && clientSendId.trim() ? clientSendId.trim() : null;
      const first = id ? line?.byId.get(id) : undefined;
      if (first) return first as ReturnType<typeof send>;
      if (!line) {
        line = { tail: Promise.resolve(), unsettled: 0, waiting: [], announced: false, byId: new Map() };
        lines.set(sessionId, line);
        announce(sessionId, line, true);
      }
      const held = line;
      const before = held.tail;
      const deadline = Math.min(Date.now() + limitMs, until ?? Infinity);
      const own = { sessionId, active: true };
      const message = new AbortController();
      const { signal } = message;
      held.waiting.push(message);
      held.unsettled += 1;
      const result = scopes.run(own, async () => {
        try {
          const ended = await waitForTurn(before, deadline, signal) ?? await waitForDrive(sessionId, roots, deadline, signal);
          // A Stop in the moment the wait ended still counted this message.
          const reason = signal.aborted ? "stopped" : ended;
          if (!signal.aborted) held.waiting.splice(held.waiting.indexOf(message), 1);
          announce(sessionId, held, false);
          if (!reason) return await send(true);
          try {
            return await unsent(reason);
          } finally {
            // The end of a refused turn cleared the sign, and the next ones still wait.
            if (held.waiting.length && lines.get(sessionId) === held) announce(sessionId, held, true);
          }
        } finally {
          own.active = false;
          if (id) held.byId.delete(id);
          held.unsettled -= 1;
          if (held.unsettled === 0 && lines.get(sessionId) === held) lines.delete(sessionId);
        }
      });
      if (id) held.byId.set(id, result);
      // One that gives up early does not let the next one pass those before it.
      held.tail = Promise.allSettled([before, result]).then(() => undefined);
      return result;
    },
    stop,
    stopAll() {
      for (const sessionId of [...lines.keys()]) stop(sessionId);
    },
  };
}

export type StorageOwedWork = {
  /** Whether the drive does not answer now, so work on it has to be owed. */
  isMarked(): boolean;
  /** Whether work given to `run` now would wait. */
  isOwing(): boolean;
  /** Runs `work` now, or once when the drive answers. Owed work runs in order, before any waiting message. */
  run(work: () => void): void;
  dispose(): void;
};

/** Work that needs the drive and may be late, never lost or done twice: a turn's end, a chat's saved state. */
export function createStorageOwedWork(options: {
  root: string;
  onError: (error: unknown) => void;
}): StorageOwedWork {
  const owed: Array<() => void> = [];
  const isMarked = (): boolean => unansweringRootOf(options.root) !== null;
  const isOwing = (): boolean => isMarked() || owed.length > 0;
  const settle = (): void => {
    while (owed.length && !isMarked()) {
      const work = owed.shift()!;
      try {
        work();
      } catch (error) {
        options.onError(error);
      }
    }
  };
  const stopListening = onUnansweringRootsChange(settle);
  return {
    isMarked,
    isOwing,
    run(work) {
      if (isOwing()) owed.push(work);
      else work();
    },
    dispose() {
      stopListening();
      owed.length = 0;
    },
  };
}

/** The longest wait a timer can hold (24 days): work nobody waits for is retried whenever the drive answers. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Watches the drive while work that reads it runs, to tell a failure that the
 * drive caused from any other. `end` answers true for the drive's, and then
 * runs `retry` once the drive answers.
 */
export function watchStorageDuring(roots: () => readonly string[]): {
  end(outcome: { failed: boolean; error?: unknown; retry: (() => void) | null }): boolean;
} {
  let marked = false;
  const look = (): void => {
    marked ||= roots().some((root) => unansweringRootOf(root) !== null);
  };
  look();
  const stopListening = onUnansweringRootsChange(look);
  return {
    end({ failed, error, retry }) {
      look();
      stopListening();
      if (!failed || (!marked && !isStorageNotAnsweringFailure(error))) return false;
      if (retry) {
        const stillMarked = roots().find((root) => unansweringRootOf(root) !== null);
        void Promise.resolve(stillMarked === undefined ? null : whenStorageAnswers(stillMarked, { timeoutMs: LONGEST_TIMER_MS }))
          .then(retry);
      }
      return true;
    },
  };
}

/**
 * The failure of a turn that the drive stopped, in words a person can act on.
 * Every provider keeps only the error's text, so the text is what it is known
 * by. The long text stays behind Details; an older client that knows no
 * `presentation` shows `message`. Any other error is returned as it is.
 */
export function presentStorageFailure(
  event: Extract<AgentChatEvent, { type: "error" }>,
  session: { provider: string; model: string },
  /** Events of this turn were dropped. In the title, because the body can sit behind Details. */
  partMissing = false,
): Extract<AgentChatEvent, { type: "error" }> {
  if (!isStorageNotAnsweringFailure(event.message)) return event;
  const words = unansweringCause() === "computer"
    ? {
      title: "This computer is very busy",
      body: `${BRAND.NAME} couldn't read this project in time, so this turn stopped. Retry when the computer is less busy.`,
    }
    : {
      title: "The drive didn't answer",
      body: `${BRAND.NAME} couldn't read this project's drive, so this turn stopped. Retry when the drive answers.`,
    };
  if (partMissing) words.title = `${words.title}. Part of this turn is missing.`;
  const { detail, ...rest } = event;
  return {
    ...rest,
    message: words.body,
    errorInfo: {
      category: "busy",
      code: "storage_read_failed",
      provider: session.provider,
      model: session.model,
      presentation: { ...words, nextAction: "Retry the turn.", technicalDetail: [event.message, detail].filter(Boolean).join("\n") },
    },
  };
}
