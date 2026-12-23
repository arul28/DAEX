import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Recognizes a retried user send by the id its client gave it
 * (`clientSendId`), so a retry of a message the brain already took is a no-op
 * that answers with the first send's result instead of a second message.
 *
 * A send is "taken" once it wrote the user's message into the transcript
 * (`noteMessageWritten`, called for every `user_message` event). That is the
 * point after which a retry would duplicate it: a provider that times out
 * *after* the message was written (Codex `turn/start` on a slow cloud
 * computer) used to fail the call, and the caller's retry then sent the same
 * words again. A send that failed before writing anything is forgotten, so its
 * retry runs. A retry that arrives while the first copy is still running waits
 * for it and then follows the same rule.
 *
 * In memory, per brain: a brain restart forgets the ids (the window it guards
 * is a few seconds to minutes of client retries).
 */
/** The longest client send id ADE keeps; a longer one is cut to this. */
export const CLIENT_SEND_ID_MAX_LENGTH = 128;

/**
 * A client send id as ADE keys it: a string, trimmed, at most
 * `CLIENT_SEND_ID_MAX_LENGTH` long. Anything else (absent, empty, not a
 * string) is no id, and the send runs as an older client's would.
 */
export function normalizeClientSendId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().slice(0, CLIENT_SEND_ID_MAX_LENGTH);
  return id.length ? id : null;
}

/**
 * A send that reached the host this much after the person pressed Enter was
 * held on the way (its computer woke, its ADE started). Below it the host's
 * own time is as good, and two computers' clocks can differ by a few seconds.
 */
const HELD_SEND_MIN_MS = 5_000;
/** Longer than any wake or start wait: a send time older than this is a client clock that is off. */
const HELD_SEND_MAX_MS = 60 * 60_000;

/**
 * The person's send time to write on the message (`user_message.sentAt`), or
 * null when the send was not held: no client time, a time in the future, one
 * within a few seconds of `receivedAtMs`, or one too old to be a wait.
 */
export function heldSendSentAt(clientSubmittedAtMs: unknown, receivedAtMs: number): string | null {
  if (typeof clientSubmittedAtMs !== "number" || !Number.isFinite(clientSubmittedAtMs)) return null;
  const heldMs = receivedAtMs - clientSubmittedAtMs;
  if (heldMs < HELD_SEND_MIN_MS || heldMs > HELD_SEND_MAX_MS) return null;
  return new Date(Math.round(clientSubmittedAtMs)).toISOString();
}

export type ClientSendLedger = {
  /**
   * Run `send` once per `(sessionId, clientSendId)`. The id is normalized
   * here (`normalizeClientSendId`); without one, `send` always runs (older
   * clients keep today's behavior). `whenTakenWithoutResult`
   * answers a retry of a send that wrote its message and then threw.
   */
  run<T>(
    sessionId: string,
    clientSendId: unknown,
    send: () => Promise<T>,
    whenTakenWithoutResult: () => T,
    extras?: ClientSendExtras<T>,
  ): Promise<T>;
  /** The running send for this chat wrote the user's message. */
  noteMessageWritten(sessionId: string): void;
  /** When the running send for this chat wrote the user's message (ms since epoch); null while it has not. */
  messageWrittenAt(sessionId: string): number | null;
  /**
   * The running send's id for this chat, once: the first person's message it
   * writes carries the id (`user_message.clientSendId`). Null outside a send
   * with an id, for another chat, or after the first claim.
   */
  claimSendId(sessionId: string): string | null;
  /**
   * The running send's `sentAt` for this chat (the `extras` of `run`), read
   * with the claim of its id so it lands on the same message. Null outside a
   * send, for another chat, or for a send that was not held.
   */
  sentAtOf(sessionId: string): string | null;
  /**
   * The running send for this chat goes out as the steer `steerId` (the first
   * steer it makes; another client's queued steer it may deliver is not it).
   * Does nothing for a send that does not name its steer (`namesSteer`).
   */
  noteSteer(sessionId: string, steerId: string): void;
  /**
   * The id and `sentAt` of the send behind a steer, once: the first row the
   * steer writes carries them. Its later rows (queued, then delivered) name
   * the steer, and a chat copied to another computer keeps one row per send id.
   * Read by steer, not by the running send: Codex can take a queued message
   * into a turn before the send returns.
   */
  claimSteerSend(sessionId: string, steerId: string): { clientSendId: string; sentAt: string | null } | null;
  /** Runs `work` outside any send, so a message it writes (a `/compact` before the send) is not the send's. */
  outsideSend<T>(work: () => T): T;
};

export type ClientSendExtras<T> = {
  /** When the person sent it, for a send held on the way (`user_message.sentAt`). */
  sentAt?: string | null;
  /** Whether this result took the message. A dropped one (a full queue) is forgotten, so the same id can go again. */
  taken?: (value: T) => boolean;
  /** A person's own send: when it goes out as a steer, the steer's first row carries its id (`noteSteer`). */
  namesSteer?: boolean;
};

type SendScope = {
  sessionId: string;
  id: string;
  writtenAt: number | null;
  claimed: boolean;
  sentAt: string | null;
  namesSteer: boolean;
  /** The steer this send went out as, once it is one (`noteSteer`). */
  steerId: string | null;
  /** Its message is that steer's row, not one of its own. */
  wroteSteerRow: boolean;
};

/** Steers whose first row has not been written yet; far more than any chat holds at once. */
const MAX_UNCLAIMED_STEERS = 256;

type LedgerEntry =
  | { state: "running"; settled: Promise<void> }
  | { state: "taken"; at: number; result: { value: unknown } | null };

export function createClientSendLedger(options: {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
  onDuplicate?: (info: { sessionId: string; clientSendId: string }) => void;
}): ClientSendLedger {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 4096;
  const entries = new Map<string, LedgerEntry>();
  const scopes = new AsyncLocalStorage<SendScope>();
  const steers = new Map<string, SendScope>();

  const expired = (entry: LedgerEntry): boolean => entry.state === "taken" && entry.at < now() - options.ttlMs;

  /**
   * Record an entry as the newest, then drop from the oldest end what has
   * expired or is over `maxEntries`. A taken entry is re-inserted when it
   * settles, so the map runs oldest-first and the walk stops at the first
   * live taken entry once the ledger is within its cap. Running sends are
   * never dropped.
   */
  const put = (key: string, entry: LedgerEntry): void => {
    entries.delete(key);
    entries.set(key, entry);
    for (const [oldKey, oldEntry] of entries) {
      if (oldEntry.state === "running") continue;
      if (!expired(oldEntry) && entries.size <= maxEntries) break;
      entries.delete(oldKey);
    }
  };

  return {
    async run<T>(
      sessionId: string,
      clientSendId: unknown,
      send: () => Promise<T>,
      whenTakenWithoutResult: () => T,
      extras?: ClientSendExtras<T>,
    ): Promise<T> {
      const id = normalizeClientSendId(clientSendId);
      if (!id) return send();
      const key = `${sessionId}\u0000${id}`;
      for (;;) {
        const entry = entries.get(key);
        if (entry && expired(entry)) entries.delete(key);
        if (!entry || expired(entry)) break;
        if (entry.state === "running") {
          await entry.settled;
          continue;
        }
        options.onDuplicate?.({ sessionId, clientSendId: id });
        return entry.result ? entry.result.value as T : whenTakenWithoutResult();
      }
      let settle = (): void => {};
      put(key, { state: "running", settled: new Promise<void>((resolve) => { settle = resolve; }) });
      const scope: SendScope = { sessionId, id, writtenAt: null, claimed: false, sentAt: extras?.sentAt ?? null, namesSteer: extras?.namesSteer === true, steerId: null, wroteSteerRow: false };
      try {
        const value = await scopes.run(scope, send);
        if (extras?.taken?.(value) === false) entries.delete(key);
        else put(key, { state: "taken", at: now(), result: { value } });
        return value;
      } catch (error) {
        // A steer that failed after its row showed left that row as failed:
        // nothing took the message, so the same id can go again.
        if (scope.writtenAt != null && !scope.wroteSteerRow) put(key, { state: "taken", at: now(), result: null });
        else entries.delete(key);
        throw error;
      } finally {
        // What a steer started may keep running in this scope (a reader of the
        // provider's stream): a message it writes later is not this send's.
        if (scope.steerId) scope.claimed = true;
        settle();
      }
    },
    noteMessageWritten(sessionId) {
      const scope = scopes.getStore();
      if (scope && scope.sessionId === sessionId) scope.writtenAt ??= now();
    },
    messageWrittenAt(sessionId) {
      const scope = scopes.getStore();
      return scope && scope.sessionId === sessionId ? scope.writtenAt : null;
    },
    claimSendId(sessionId) {
      const scope = scopes.getStore();
      if (!scope || scope.sessionId !== sessionId || scope.claimed) return null;
      scope.claimed = true;
      return scope.id;
    },
    sentAtOf(sessionId) {
      const scope = scopes.getStore();
      return scope && scope.sessionId === sessionId ? scope.sentAt : null;
    },
    noteSteer(sessionId, steerId) {
      const scope = scopes.getStore();
      if (!scope?.namesSteer || scope.sessionId !== sessionId || scope.steerId || scope.claimed) return;
      scope.steerId = steerId;
      steers.set(steerId, scope);
      for (const oldest of steers.keys()) {
        if (steers.size <= MAX_UNCLAIMED_STEERS) break;
        steers.delete(oldest);
      }
    },
    claimSteerSend(sessionId, steerId) {
      const scope = steers.get(steerId);
      if (!scope || scope.sessionId !== sessionId) return null;
      steers.delete(steerId);
      scope.claimed = true;
      scope.wroteSteerRow = true;
      return { clientSendId: scope.id, sentAt: scope.sentAt };
    },
    outsideSend(work) {
      return scopes.exit(work);
    },
  };
}
