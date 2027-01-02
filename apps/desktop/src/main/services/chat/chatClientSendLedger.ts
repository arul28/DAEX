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
 * The host can also recognize durable steer ids when the in-memory result
 * has expired or the brain restarted.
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
/** The account keeps a queued message a day (`CLOUD_CHAT_MESSAGE_TTL_MS`): a send time older than that is a client clock that is off. */
const HELD_SEND_MAX_MS = 25 * 60 * 60_000;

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
  /**
   * The running send for this chat wrote the user's message. `steerId`: it is
   * that steer's row, which for a send that is a steer itself may be another
   * one's (its interrupt fails the message that was on its way).
   */
  noteMessageWritten(sessionId: string, steerId?: string | null): void;
  /** When the running send for this chat wrote the user's message (ms since epoch); null while it has not. */
  messageWrittenAt(sessionId: string): number | null;
  /**
   * The running send's id for this chat, once: the first person's message it
   * writes carries the id (`user_message.clientSendId`), and `sentAt` for a
   * send that was held (the `extras` of `run`). Null outside a send with an
   * id, for another chat, or after the first claim.
   */
  claimSend(sessionId: string): { clientSendId: string; sentAt: string | null } | null;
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
  /** The steer `steerId` reached the agent: its send is taken, also when the call for it fails after this. */
  noteSteerDelivered(sessionId: string, steerId: string): void;
  /** The steer `steerId` failed or went unprocessed before delivery: drop any cached queued receipt so retries run. */
  noteSteerFailed(sessionId: string, steerId: string): void;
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
  /**
   * The shared lane's guest who sent it. A repeat is only ever the same person's: a chat's rows show their send
   * ids, and the first result names a queued message its sender may remove.
   */
  guestId?: string | null;
};

type SendScope = {
  key: string;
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
  /** The agent got that steer (`noteSteerDelivered`). */
  steerDelivered: boolean;
  /** That steer failed before the agent got it (`noteSteerFailed`): nothing took the message, whatever the send answers. */
  steerFailed: boolean;
};

/** The newest steers, whose rows can still come; far more than any chat holds at once. */
const MAX_STEERS = 256;

type LedgerEntry =
  | { state: "running"; settled: Promise<void>; scope: SendScope }
  | { state: "taken"; at: number; result: { value: unknown } | null; scope: SendScope };

export function createClientSendLedger(options: {
  ttlMs: number;
  maxEntries?: number;
  now?: () => number;
  wasSteerTaken?: (sessionId: string, clientSendId: string, guestId: string | null) => boolean;
  onDuplicate?: (info: { sessionId: string; clientSendId: string }) => void;
}): ClientSendLedger {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? 4096;
  const entries = new Map<string, LedgerEntry>();
  const scopes = new AsyncLocalStorage<SendScope>();
  const steers = new Map<string, SendScope>();
  /** Forgets the steer of a send whose own entry is gone; a later send may use the same id. */
  const forgetSteer = (scope: SendScope): void => {
    if (scope.steerId && steers.get(scope.steerId) === scope) steers.delete(scope.steerId);
  };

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
      forgetSteer(oldEntry.scope);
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
      const key = `${sessionId}\u0000${extras?.guestId ?? ""}\u0000${id}`;
      for (;;) {
        const entry = entries.get(key);
        if (!entry) break;
        if (entry.state === "taken" && expired(entry)) {
          entries.delete(key);
          forgetSteer(entry.scope);
          break;
        }
        if (entry.state === "running") {
          await entry.settled;
          continue;
        }
        options.onDuplicate?.({ sessionId, clientSendId: id });
        return entry.result ? entry.result.value as T : whenTakenWithoutResult();
      }
      if (extras?.namesSteer && options.wasSteerTaken?.(sessionId, id, extras.guestId ?? null)) {
        options.onDuplicate?.({ sessionId, clientSendId: id });
        return whenTakenWithoutResult();
      }
      let settle = (): void => {};
      const scope: SendScope = { key, sessionId, id, writtenAt: null, claimed: false, sentAt: extras?.sentAt ?? null, namesSteer: extras?.namesSteer === true, steerId: null, wroteSteerRow: false, steerDelivered: false, steerFailed: false };
      put(key, { state: "running", settled: new Promise<void>((resolve) => { settle = resolve; }), scope });
      try {
        const value = await scopes.run(scope, send);
        // A steer can fail while its send is still answering "queued".
        if (scope.steerFailed || extras?.taken?.(value) === false) {
          entries.delete(key);
          forgetSteer(scope);
        } else put(key, { state: "taken", at: now(), result: { value }, scope });
        return value;
      } catch (error) {
        // A steer that failed before the agent got it left its row as failed:
        // nothing took the message, so the same id can go again. One the agent
        // got first (Codex can start a queued message before it answers the
        // call that queued it) is taken, whatever the call said.
        if (scope.steerDelivered || (scope.writtenAt != null && !scope.wroteSteerRow)) put(key, { state: "taken", at: now(), result: null, scope });
        else entries.delete(key);
        throw error;
      } finally {
        // What a steer started may keep running in this scope (a reader of the
        // provider's stream): a message it writes later is not this send's.
        if (scope.steerId) scope.claimed = true;
        settle();
      }
    },
    noteMessageWritten(sessionId, steerId) {
      const scope = scopes.getStore();
      if (!scope || scope.sessionId !== sessionId) return;
      if (steerId && scope.steerId && steerId !== scope.steerId) return;
      scope.writtenAt ??= now();
    },
    messageWrittenAt(sessionId) {
      const scope = scopes.getStore();
      return scope && scope.sessionId === sessionId ? scope.writtenAt : null;
    },
    claimSend(sessionId) {
      const scope = scopes.getStore();
      if (!scope || scope.sessionId !== sessionId || scope.claimed) return null;
      scope.claimed = true;
      return { clientSendId: scope.id, sentAt: scope.sentAt };
    },
    noteSteer(sessionId, steerId) {
      const scope = scopes.getStore();
      if (!scope?.namesSteer || scope.sessionId !== sessionId || scope.steerId || scope.claimed) return;
      scope.steerId = steerId;
      steers.set(steerId, scope);
      for (const [oldId, oldScope] of steers) {
        if (steers.size <= MAX_STEERS) break;
        // Still behind a send this ledger answers for: its failure must find it.
        if (entries.get(oldScope.key)?.scope === oldScope) continue;
        steers.delete(oldId);
      }
    },
    claimSteerSend(sessionId, steerId) {
      const scope = steers.get(steerId);
      if (!scope || scope.sessionId !== sessionId || scope.wroteSteerRow) return null;
      scope.claimed = true;
      scope.wroteSteerRow = true;
      // Also for a row the provider's stream wrote, outside this send's own calls.
      scope.writtenAt ??= now();
      return { clientSendId: scope.id, sentAt: scope.sentAt };
    },
    noteSteerDelivered(sessionId, steerId) {
      const scope = steers.get(steerId);
      if (scope?.sessionId === sessionId) scope.steerDelivered = true;
    },
    noteSteerFailed(sessionId, steerId) {
      const scope = steers.get(steerId);
      if (!scope || scope.sessionId !== sessionId || scope.steerDelivered) return;
      scope.steerFailed = true;
      steers.delete(steerId);
      // Only its own receipt: a retry of the same id may already have been taken.
      const existing = entries.get(scope.key);
      if (existing?.state === "taken" && existing.scope === scope) entries.delete(scope.key);
    },
    outsideSend(work) {
      return scopes.exit(work);
    },
  };
}
