/**
 * Crash-safe rotation journal for the machine-shared account session.
 *
 * A rotating refresh grant is consumed by the identity provider the moment the
 * exchange is accepted, but the replacement only becomes durable once it is
 * written back. A crash, a kill, or a wedge inside that window burns the token
 * family with nothing on disk to say so, and the next refresh gets a perfectly
 * truthful `invalid_grant` that looks exactly like a stolen or revoked session.
 * The journal closes the gap: it records that an exchange was STARTED against a
 * specific token generation, and is cleared once the replacement is durable. An
 * entry that survives means "the stored token may already have been consumed" —
 * the one `invalid_grant` that follows is not definitive.
 *
 * The same entry is also a mutex. Clerk refresh tokens are single-use: two
 * live processes that both POST `/oauth/token` against one generation will
 * make the loser look signed out. `tryBegin` compare-and-swaps the journal so
 * a live peer's in-flight exchange is waited out, not raced.
 */

import { CredentialFileLockTimeoutError } from "../credentials/credentialFileIo";
import type { SyncCredentialStore } from "../credentials/credentialStore";
import { ownProcessStartId, writerProcessIsGone } from "../../../../desktop/src/main/services/shared/lockFile";
import {
  supportsAtomicCredentialUpdate,
  updateCredentialKeySync,
} from "../../../../desktop/src/shared/updateCredentialKey";
import type {
  AccountSessionMutationAction,
  AccountSessionMutationSource,
} from "./accountAuthService";

/**
 * Sibling key to the session record. It records that a token exchange was
 * STARTED against a specific stored refresh token, so a process that later sees
 * `invalid_grant` can tell "this grant is dead" from "a peer (or a previous run
 * of this process) may already have consumed it and died before it could
 * persist the replacement".
 */
export const ACCOUNT_SESSION_ROTATION_JOURNAL_KEY = "account.session.rotation.v1";

/**
 * A live foreign pid alone is not enough: OS pid reuse or a wedged owner can
 * leave a journal that blocks every peer forever. Entries older than this are
 * treated as interruptable takeovers instead of peer_in_flight. Sized above the
 * credential-store lock + rotation wait window so a healthy peer still wins.
 */
export const ROTATION_JOURNAL_PEER_MAX_AGE_MS = 120_000;

export type RotationJournalEntry = {
  oldRefreshTokenHash: string;
  startedAt: string;
  pid: number;
  /** See `processStartId`; null in an older build's entry and on Windows. */
  startId?: string | null;
  source: AccountSessionMutationSource | null;
  userId: string | null;
};

export type RotationJournalBeginResult =
  | { kind: "acquired"; takeover: boolean }
  | { kind: "peer_in_flight"; entry: RotationJournalEntry }
  /** Another process holds the store, so the new token could not be saved either. */
  | { kind: "store_busy" };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseRotationJournal(
  raw: string | null | undefined,
): RotationJournalEntry | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = asRecord(JSON.parse(raw));
    const oldRefreshTokenHash = readNonEmptyString(parsed.oldRefreshTokenHash);
    const startedAt = readNonEmptyString(parsed.startedAt);
    if (parsed.version !== 1 || !oldRefreshTokenHash || !startedAt) return null;
    const source = readNonEmptyString(parsed.source);
    return {
      oldRefreshTokenHash,
      startedAt,
      pid: typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) ? parsed.pid : 0,
      startId: readNonEmptyString(parsed.startId),
      source: source === "brain" || source === "cli" || source === "desktop" ? source : null,
      userId: readNonEmptyString(parsed.userId),
    };
  } catch {
    return null;
  }
}

function describeJournalPeer(entry: RotationJournalEntry): string {
  return `started_at:${entry.startedAt} pid:${entry.pid} source:${entry.source ?? "unknown"}`;
}

export type RotationJournalArgs = {
  credentialStore: SyncCredentialStore;
  /** Clock, so tests can pin `startedAt`. */
  now: () => number;
  /** Process that owns the entry, for attributed audit logging. */
  pid: number;
  source: AccountSessionMutationSource | null;
  /** One attributed audit line per journal mutation. */
  log: (entry: {
    action: AccountSessionMutationAction;
    reason: string;
    tokenGeneration?: string | null;
    level?: "info" | "warn";
    outcome?: string;
  }) => void;
  /**
   * Whether a journaled pid is still running. Tests inject this so a fixture
   * pid cannot be mistaken for a live peer on the host.
   */
  pidAlive?: (pid: number) => boolean;
};

export type RotationJournal = {
  read: () => RotationJournalEntry | null;
  /**
   * Compare-and-swap begin. A live peer's journal for this (or any) generation
   * is left untouched and reported as `peer_in_flight` so the caller waits
   * instead of burning the rotating grant at Clerk. A dead peer's journal is
   * taken over and treated as an interrupted rotation. `store_busy` means the
   * caller must not spend the token now: the journal goes through the same
   * lock as the token that would replace it.
   */
  tryBegin: (entry: {
    oldRefreshTokenHash: string;
    userId: string | null;
  }) => RotationJournalBeginResult;
  /**
   * `tokenGenerations` scopes the clear to OUR entry for one of them. A peer may
   * have started its own rotation while ours was in flight, or taken an old
   * entry of ours over; erasing that entry would strip the crash protection
   * from an exchange still running elsewhere. Callers that replace the whole
   * session (sign-in, sign-out) omit it — every journal is moot at that point.
   */
  clear: (reason: string, tokenGenerations?: readonly string[]) => void;
};

type BeginDecision =
  | { kind: "write"; takeover: boolean }
  | { kind: "already_ours" }
  | { kind: "peer_in_flight"; entry: RotationJournalEntry };

export function createRotationJournal(args: RotationJournalArgs): RotationJournal {
  const ownerRuns = (entry: RotationJournalEntry): boolean => args.pidAlive
    ? args.pidAlive(entry.pid)
    : entry.pid > 0 && !writerProcessIsGone({ pid: entry.pid, startId: entry.startId, createdAtMs: Date.parse(entry.startedAt) });

  const read = (): RotationJournalEntry | null => {
    try {
      return parseRotationJournal(
        args.credentialStore.getSync(ACCOUNT_SESSION_ROTATION_JOURNAL_KEY),
      );
    } catch {
      // A journal is an optimization over correctness-by-deletion. Never let
      // reading it fail a refresh.
      return null;
    }
  };

  const serialize = (entry: { oldRefreshTokenHash: string; userId: string | null }): string => {
    const startId = args.pid === process.pid ? ownProcessStartId() : null;
    return JSON.stringify({
      version: 1,
      oldRefreshTokenHash: entry.oldRefreshTokenHash,
      startedAt: new Date(args.now()).toISOString(),
      pid: args.pid,
      ...(startId ? { startId } : {}),
      source: args.source,
      userId: entry.userId,
    });
  };

  const decide = (
    existing: RotationJournalEntry | null,
    entry: { oldRefreshTokenHash: string; userId: string | null },
  ): BeginDecision => {
    if (!existing) return { kind: "write", takeover: false };
    if (existing.pid === args.pid && existing.oldRefreshTokenHash === entry.oldRefreshTokenHash) {
      return { kind: "already_ours" };
    }
    const peerAgeMs = args.now() - Date.parse(existing.startedAt);
    // Negative after the clock was set back: the peer can still be at work.
    const peerFresh = Math.abs(peerAgeMs) < ROTATION_JOURNAL_PEER_MAX_AGE_MS;
    if (existing.pid !== args.pid && peerFresh && ownerRuns(existing)) {
      return { kind: "peer_in_flight", entry: existing };
    }
    return {
      kind: "write",
      takeover: existing.oldRefreshTokenHash === entry.oldRefreshTokenHash
        && existing.pid !== args.pid,
    };
  };

  const persistBegin = (entry: { oldRefreshTokenHash: string; userId: string | null }): void => {
    try {
      args.credentialStore.setSync(
        ACCOUNT_SESSION_ROTATION_JOURNAL_KEY,
        serialize(entry),
      );
    } catch {
      // Best effort: without a journal this refresh simply behaves the way it
      // did before, so a store write failure must not block the exchange.
    }
  };

  const finalizeBegin = (
    decision: BeginDecision,
    entry: { oldRefreshTokenHash: string; userId: string | null },
    options: { alreadyPersisted?: boolean } = {},
  ): RotationJournalBeginResult => {
    if (decision.kind === "peer_in_flight") {
      args.log({
        action: "rotation_journal_interrupted",
        reason: "peer_refresh_in_flight",
        tokenGeneration: entry.oldRefreshTokenHash,
        level: "warn",
        outcome: describeJournalPeer(decision.entry),
      });
      return decision;
    }
    const ourOwnEntry = decision.kind === "already_ours";
    if (ourOwnEntry) {
      // Our OWN entry for this same generation survived a previous exchange.
      // The only way that happens is an exchange that ran and never made its
      // replacement durable — a failed store write, most of all. That is an
      // interrupted rotation exactly like a dead peer's, so report it as one:
      // otherwise the `invalid_grant` on the grant we already spent reads as
      // definitive and signs the machine out.
      args.log({
        action: "rotation_journal_interrupted",
        reason: "own_journal_survived_previous_exchange",
        tokenGeneration: entry.oldRefreshTokenHash,
        level: "warn",
      });
    } else if (decision.takeover) {
      args.log({
        action: "rotation_journal_interrupted",
        reason: "dead_peer_journal_taken_over",
        tokenGeneration: entry.oldRefreshTokenHash,
        level: "warn",
      });
    }
    // Our surviving entry IS the journal for this exchange. Rewriting it would
    // restamp `startedAt`, which is what ages an abandoned entry out of
    // peer_in_flight — a process that keeps failing the same write would keep
    // its own journal young forever.
    if (!options.alreadyPersisted && !ourOwnEntry) {
      persistBegin(entry);
    }
    args.log({
      action: "rotation_journal_begin",
      reason: "refresh_exchange_started",
      tokenGeneration: entry.oldRefreshTokenHash,
    });
    return { kind: "acquired", takeover: ourOwnEntry || decision.takeover };
  };

  const tryBegin = (entry: {
    oldRefreshTokenHash: string;
    userId: string | null;
  }): RotationJournalBeginResult => {
    try {
      // A store with no atomic update cannot compare-and-swap the journal, so
      // it decides against a plain read instead.
      if (!supportsAtomicCredentialUpdate(args.credentialStore)) {
        return finalizeBegin(decide(read(), entry), entry);
      }

      const next = serialize(entry);
      let decision: BeginDecision | undefined;
      updateCredentialKeySync(
        args.credentialStore,
        ACCOUNT_SESSION_ROTATION_JOURNAL_KEY,
        (current) => {
          decision = decide(parseRotationJournal(current), entry);
          if (decision.kind === "peer_in_flight" || decision.kind === "already_ours") {
            return undefined;
          }
          return next;
        },
      );
      if (!decision) {
        // The store declined to run the updater. Proceed without a journal
        // rather than blocking the exchange.
        return { kind: "acquired", takeover: false };
      }
      return finalizeBegin(decision, entry, {
        alreadyPersisted: decision.kind === "write",
      });
    } catch (error) {
      if (error instanceof CredentialFileLockTimeoutError) return { kind: "store_busy" };
      return { kind: "acquired", takeover: false };
    }
  };

  const clear = (reason: string, tokenGenerations?: readonly string[]): void => {
    const isNamed = (entry: RotationJournalEntry | null): entry is RotationJournalEntry =>
      entry !== null
      && (!tokenGenerations || (entry.pid === args.pid && tokenGenerations.includes(entry.oldRefreshTokenHash)));
    try {
      // Often there is nothing to clear, and a read takes no lock.
      if (!isNamed(read())) return;
      let cleared: RotationJournalEntry | undefined;
      updateCredentialKeySync(args.credentialStore, ACCOUNT_SESSION_ROTATION_JOURNAL_KEY, (current) => {
        const entry = parseRotationJournal(current);
        if (!isNamed(entry)) return undefined;
        cleared = entry;
        return null;
      });
      if (!cleared) return;
      args.log({
        action: "rotation_journal_clear",
        reason,
        tokenGeneration: cleared.oldRefreshTokenHash,
      });
    } catch {
      // A stale journal only costs one extra rotation-wait cycle later.
    }
  };

  return { read, tryBegin, clear };
}
