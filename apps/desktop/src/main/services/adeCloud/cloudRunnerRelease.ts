/**
 * Machine-wide release of borrowed DAEX Cloud computers ("runners") when their
 * owning chat or lane is deleted or archived.
 *
 * - Delete: deletes every cloud computer on the signed-in account with
 *   `runnerChatId === sessionId` (no approval card: deleting the chat or lane
 *   was the decision). Durable across restarts and offline periods via a small
 *   per-account JSON file in the brain's home, and stays active until a clean
 *   list read after the last possible in-flight launch finishes sees no runner.
 * - Archive: puts awake/starting borrowed computers to sleep, which saves
 *   their work (best-effort; idle auto-sleep is the backstop), and tells the
 *   server, which deletes the ones with nothing to lose (`laneArchive.ts`).
 * - Reopen / unarchive: cancels any waiting delete, clears `isChatEnded` and
 *   takes the archive back.
 * - A chat that goes on under a new id takes what it borrowed along
 *   (`chatMoved`): a waiting move is in the same file, before any delete.
 * - Lane lifecycle (`laneEnded`, `laneRestored`): reports the local lane's own
 *   archive/delete/restore even with no chats, in a separate durable queue
 *   keyed by account and lane. Archive rests only its matching shared runners
 *   before telling the server (which applies the normal save gate); delete
 *   tells the server the lane is gone and retries through the launch settle
 *   window so a start in flight is caught; restore cancels that waiting work
 *   and tells the server to cancel cleanup. Legacy chat release stays as is.
 * - Signed out: nothing is asked; what waits is for the account that was
 *   signed in last. No DAEX Cloud access (a blocked account can come back):
 *   what waits stays and is tried again hours later.
 * - Never keeps a cloud computer awake: unref'd timer only, no busy hold.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  CloudRunnerChatMoveRequest,
  CloudRunnerChatMoveResponse,
} from "../../../../../account-directory/src/cloud/contract";
import type { CloudMachine, CloudMachineActionArgs, CloudMachineActionResult, CloudMachinesResult } from "../../../shared/adeCloud";
import type { CloudAccessState } from "../providerLogins/providerLoginSyncShared";
import { getErrorMessage } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";
import { CloudProviderError, type CloudRunnerLaneState } from "./cloudProvider";

/** Enough for an in-flight Mac runner launch (`MAC_READY_TIMEOUT_MS` 12 min + server create margin). */
const LAUNCH_SETTLE_MS = 15 * 60_000;
/** How long `isChatEnded(sessionId)` remembers a local delete after its queue entry clears. */
const RECENTLY_DELETED_TTL_MS = 30 * 60_000;
const RETRY_INITIAL_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
const NO_ACCESS_RETRY_MS = 6 * 60 * 60_000;
const MAX_PENDING_ENTRIES = 2_000;
const MAX_RECENTLY_DELETED = 500;
/** A delete or move DAEX Cloud itself still refuses after this long and this many tries is given up. */
const MAX_ENTRY_AGE_MS = 7 * 24 * 60 * 60_000;
const GIVE_UP_ATTEMPTS = 10;

export type CloudRunnerReleaseMachines = {
  list(): Promise<CloudMachinesResult>;
  run(args: CloudMachineActionArgs): Promise<CloudMachineActionResult>;
  moveRunnerChat(ask: CloudRunnerChatMoveRequest): Promise<CloudRunnerChatMoveResponse>;
  runnerChatsArchived(chatIds: readonly string[], archived: boolean): Promise<void>;
  runnerLane(laneId: string, state: CloudRunnerLaneState): Promise<void>;
};

type CloudRunnerReleaseDeps = {
  /** Small JSON file in the brain's home (e.g. `$ADE_HOME/cloud/runner-releases.json`). */
  filePath: string;
  /** Signed-in account scope key (null when signed out). Entries are isolated per account. */
  accountId: () => string | null;
  /** Same cloud machine handle the runner actions use (`createCloudMachines`). */
  machines: () => Promise<CloudRunnerReleaseMachines> | CloudRunnerReleaseMachines;
  /** Distinguishes "no DAEX Cloud" (wait for hours) from "offline/unreadable" (retry soon). */
  accessState: () => Promise<CloudAccessState>;
  logger?: {
    info?(event: string, meta?: Record<string, unknown>): void;
    warn?(event: string, meta?: Record<string, unknown>): void;
  };
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  launchSettleMs?: number;
  initialRetryMs?: number;
  maxRetryMs?: number;
};

/** What a chat borrowed is to be deleted or, with `movedTo`, given to the id the chat goes on under. */
type PendingRunnerRelease = {
  sessionId: string;
  accountId: string;
  movedTo?: string;
  queuedAt: number;
  /** A delete: the last moment a launch still in flight could add a computer. */
  settleUntil: number;
  /** Every try: how long the next one waits. */
  attempts: number;
  /** The tries DAEX Cloud itself refused: only these can give it up. */
  refusals: number;
  nextRetryAt: number;
};

/** A lane's lifecycle report waiting to reach the server, durable per account and lane. */
type PendingLaneRelease = {
  laneId: string;
  accountId: string;
  state: CloudRunnerLaneState;
  queuedAt: number;
  /** The last moment a launch still in flight could add or finish a shared runner for this lane. */
  settleUntil: number;
  attempts: number;
  refusals: number;
  nextRetryAt: number;
};

/** Why nothing can be asked now: `gone` when the account is signed out, switched or the releaser stopped. */
type AccountClosed = { state: "gone" | "no_access" | "failed" };
type AccountOpened = { state: "ok"; machines: CloudRunnerReleaseMachines } | AccountClosed;
/** One read of the account's computers. */
type AccountMachinesRead =
  | { state: "ok"; startedAt: number; machines: CloudRunnerReleaseMachines; boxes: CloudMachine[] }
  | AccountClosed;

function entryKey(accountId: string, sessionId: string): string {
  return `${accountId}\u0000${sessionId}`;
}

function laneKey(accountId: string, laneId: string): string {
  return `${accountId}\u0000lane:${laneId}`;
}

function isLaneState(value: unknown): value is CloudRunnerLaneState {
  return value === "archived" || value === "deleted" || value === "restored";
}

function isDelete(entry: PendingRunnerRelease | undefined): boolean {
  return entry != null && !entry.movedTo;
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A count kept in the file; 0 when it is missing (an older file) or no count. */
function countOf(value: unknown): number {
  return isFiniteNumber(value) && value >= 0 ? Math.floor(value) : 0;
}

export function createCloudRunnerReleaser(deps: CloudRunnerReleaseDeps) {
  const logger = deps.logger ?? {};
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  const launchSettleMs = Math.max(0, deps.launchSettleMs ?? LAUNCH_SETTLE_MS);
  const initialRetryMs = Math.max(100, deps.initialRetryMs ?? RETRY_INITIAL_MS);
  const maxRetryMs = Math.max(initialRetryMs, deps.maxRetryMs ?? RETRY_MAX_MS);

  const pending = new Map<string, PendingRunnerRelease>();
  const pendingLanes = new Map<string, PendingLaneRelease>();
  const recentlyDeleted = new Map<string, number>();
  let loaded = false;
  /**
   * While the queue file can't be read: when to read it again, and the chats reopened or moved since (with the id they
   * have now, if new), whose deletes and earlier moves it may still hold. Lanes restored since cancel any waiting
   * cleanup the unread file may hold.
   */
  let failedReads = 0;
  let readAgainAt = 0;
  const reopenedBeforeLoad = new Map<string, string | null>();
  const lanesRestoredBeforeLoad = new Set<string>();
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimerAt: number | null = null;
  let activeFlush: Promise<void> | null = null;
  let flushAgain = false;
  const activeArchives = new Set<Promise<void>>();
  let lastAccountId: string | null = null;

  const currentAccountId = (): string | null => {
    try {
      const accountId = normalizeText(deps.accountId()) || null;
      lastAccountId = accountId ?? lastAccountId;
      return accountId;
    } catch (error) {
      logger.warn?.("cloud.runner_release_account_failed", { error: getErrorMessage(error) });
      return null;
    }
  };

  /** The releaser stopped, or the account a read or delete was for is no longer signed in. */
  const isGone = (accountId: string): boolean => disposed || currentAccountId() !== accountId;

  const retryDelayMs = (attempts: number): number =>
    Math.min(maxRetryMs, initialRetryMs * 2 ** Math.max(0, attempts - 1));

  const clearRetryTimer = (): void => {
    if (retryTimer != null) {
      cancelTimer(retryTimer);
      retryTimer = null;
      retryTimerAt = null;
    }
  };

  const pruneRecentlyDeleted = (at: number): void => {
    for (const [id, deletedAt] of recentlyDeleted) {
      if (at - deletedAt >= RECENTLY_DELETED_TTL_MS) recentlyDeleted.delete(id);
    }
    while (recentlyDeleted.size > MAX_RECENTLY_DELETED) {
      const oldest = recentlyDeleted.keys().next().value;
      if (oldest === undefined) break;
      recentlyDeleted.delete(oldest);
    }
  };

  const capPending = (): void => {
    if (pending.size > MAX_PENDING_ENTRIES) {
      const oldestFirst = [...pending.entries()].sort(([, a], [, b]) => a.queuedAt - b.queuedAt);
      for (const [key, entry] of oldestFirst.slice(0, pending.size - MAX_PENDING_ENTRIES)) {
        pending.delete(key);
        logger.warn?.("cloud.runner_release_dropped_over_cap", { sessionId: entry.sessionId, movedTo: entry.movedTo, attempts: entry.attempts });
      }
    }
    if (pendingLanes.size > MAX_PENDING_ENTRIES) {
      const oldestFirst = [...pendingLanes.entries()].sort(([, a], [, b]) => a.queuedAt - b.queuedAt);
      for (const [key, entry] of oldestFirst.slice(0, pendingLanes.size - MAX_PENDING_ENTRIES)) {
        pendingLanes.delete(key);
        logger.warn?.("cloud.runner_release_dropped_over_cap", { laneId: entry.laneId, state: entry.state, attempts: entry.attempts });
      }
    }
  };

  const loadFromDisk = (): void => {
    if (loaded) return;
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(deps.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // Read again later: the file still holds deletes to do.
        failedReads += 1;
        readAgainAt = now() + retryDelayMs(failedReads);
        logger.warn?.("cloud.runner_release_read_failed", { error: getErrorMessage(error) });
        return;
      }
    }
    loaded = true;
    // What was queued while the file couldn't be read is saved now: a restart must not run an old delete it replaced.
    let changed = pending.size > 0 || pendingLanes.size > 0;
    const reopened = new Map(reopenedBeforeLoad);
    reopenedBeforeLoad.clear();
    const restoredLanes = new Set(lanesRestoredBeforeLoad);
    lanesRestoredBeforeLoad.clear();
    const idNow = (sessionId: string): string => {
      let id = sessionId;
      for (let next = reopened.get(id); next; next = reopened.get(id)) id = next;
      return id;
    };
    if (raw === null) {
      if (changed) persistToDisk();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      logger.warn?.("cloud.runner_release_corrupt_file", { error: getErrorMessage(error) });
      if (changed) persistToDisk();
      return;
    }
    const items = (parsed as { pending?: unknown } | null)?.pending;
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const sessionId = normalizeText(rec.sessionId);
        const accountId = normalizeText(rec.accountId);
        const savedMovedTo = normalizeText(rec.movedTo);
        const movedTo = savedMovedTo ? idNow(savedMovedTo) : undefined;
        if (!sessionId || !accountId || !isFiniteNumber(rec.queuedAt) || !isFiniteNumber(rec.settleUntil)) continue;
        const key = entryKey(accountId, sessionId);
        // The newer one counts, but a move is never lost to a delete of the old id.
        const known = pending.get(key);
        if (known && (known.movedTo || !movedTo)) continue;
        if (movedTo ? movedTo === sessionId : reopened.has(sessionId)) {
          changed = true;
          continue;
        }
        if (movedTo && movedTo !== savedMovedTo) changed = true;
        pending.set(key, {
          sessionId,
          accountId,
          movedTo,
          queuedAt: rec.queuedAt,
          settleUntil: rec.settleUntil,
          attempts: countOf(rec.attempts),
          refusals: countOf(rec.refusals),
          nextRetryAt: isFiniteNumber(rec.nextRetryAt) ? rec.nextRetryAt : rec.queuedAt,
        });
      }
    }
    const laneItems = (parsed as { lanes?: unknown } | null)?.lanes;
    if (Array.isArray(laneItems)) {
      const at = now();
      for (const item of laneItems) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const laneId = normalizeText(rec.laneId);
        const accountId = normalizeText(rec.accountId);
        if (!laneId || !accountId || !isLaneState(rec.state) || !isFiniteNumber(rec.queuedAt) || !isFiniteNumber(rec.settleUntil)) continue;
        const key = laneKey(accountId, laneId);
        // An event recorded while the file couldn't be read is newer than what it held.
        if (pendingLanes.has(key)) {
          changed = true;
          continue;
        }
        if (rec.state !== "restored" && restoredLanes.has(key)) {
          // The lane came back while its old cleanup was unreadable: cancel it and report restored for that account.
          pendingLanes.set(key, {
            laneId,
            accountId,
            state: "restored",
            queuedAt: at,
            settleUntil: at,
            attempts: 0,
            refusals: 0,
            nextRetryAt: at,
          });
          changed = true;
          continue;
        }
        pendingLanes.set(key, {
          laneId,
          accountId,
          state: rec.state,
          queuedAt: rec.queuedAt,
          settleUntil: rec.settleUntil,
          attempts: countOf(rec.attempts),
          refusals: countOf(rec.refusals),
          nextRetryAt: isFiniteNumber(rec.nextRetryAt) ? rec.nextRetryAt : rec.queuedAt,
        });
      }
    }
    if (changed) persistToDisk();
  };

  const persistToDisk = (): void => {
    loadFromDisk();
    // Never written over deletes that could not be read.
    if (!loaded) return;
    capPending();
    if (pending.size === 0 && pendingLanes.size === 0) {
      try {
        fs.rmSync(deps.filePath, { force: true });
      } catch (error) {
        logger.warn?.("cloud.runner_release_remove_failed", { error: getErrorMessage(error) });
      }
      return;
    }
    try {
      fs.mkdirSync(path.dirname(deps.filePath), { recursive: true });
      const data = {
        v: 1,
        pending: [...pending.values()],
        ...(pendingLanes.size > 0 ? { lanes: [...pendingLanes.values()] } : {}),
      };
      writeFileAtomic(deps.filePath, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    } catch (error) {
      logger.warn?.("cloud.runner_release_write_failed", { error: getErrorMessage(error) });
    }
  };

  const scheduleNextFlush = (): void => {
    const accountId = disposed ? null : currentAccountId();
    let earliest: number | null = accountId && !loaded ? readAgainAt : null;
    for (const entry of pending.values()) {
      if (entry.accountId !== accountId) continue;
      if (earliest == null || entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    for (const entry of pendingLanes.values()) {
      if (entry.accountId !== accountId) continue;
      if (earliest == null || entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    if (earliest == null) {
      clearRetryTimer();
      return;
    }
    if (retryTimer != null && retryTimerAt === earliest) return;
    clearRetryTimer();
    retryTimerAt = earliest;
    retryTimer = scheduleTimer(() => {
      retryTimer = null;
      retryTimerAt = null;
      void flush();
      // Capped: a clock set far back would ask for more than a timer can wait, and that fires at once.
    }, Math.min(Math.max(0, earliest - now()), NO_ACCESS_RETRY_MS));
    (retryTimer as { unref?: () => void } | null)?.unref?.();
  };

  const openAccount = async (accountId: string): Promise<AccountOpened> => {
    try {
      const access = await deps.accessState();
      if (isGone(accountId) || access === "signed_out") return { state: "gone" };
      if (access === "no_access") return { state: "no_access" };
      if (access === "unreadable") return { state: "failed" };
      const machines = await deps.machines();
      return isGone(accountId) ? { state: "gone" } : { state: "ok", machines };
    } catch (error) {
      logger.warn?.("cloud.runner_release_access_failed", { error: getErrorMessage(error) });
      return { state: "failed" };
    }
  };

  const readAccountMachines = async (accountId: string, opened: AccountOpened): Promise<AccountMachinesRead> => {
    if (opened.state !== "ok") return opened;
    const { machines } = opened;
    try {
      const startedAt = now();
      const listed = await machines.list();
      if (isGone(accountId)) return { state: "gone" };
      if (listed.state === "access_refused") return { state: "no_access" };
      if (listed.state !== "ok") throw new Error(listed.message ?? listed.state);
      return { state: "ok", startedAt, machines, boxes: listed.machines };
    } catch (error) {
      logger.warn?.("cloud.runner_release_list_failed", { error: getErrorMessage(error) });
      return { state: "failed" };
    }
  };

  /** Tries an entry again later. Only one that was refused (`errors`) can be given up: offline or without access, it waits. */
  const retryLater = (entry: PendingRunnerRelease, delayMs = retryDelayMs(entry.attempts + 1), errors: string[] = []): void => {
    entry.attempts += 1;
    if (errors.length > 0) entry.refusals += 1;
    const expired = errors.length > 0 && entry.refusals >= GIVE_UP_ATTEMPTS && now() - entry.queuedAt >= MAX_ENTRY_AGE_MS;
    if (expired) pending.delete(entryKey(entry.accountId, entry.sessionId));
    else entry.nextRetryAt = now() + delayMs;
    if (errors.length > 0) {
      logger.warn?.(expired ? "cloud.runner_release_expired" : "cloud.runner_release_retry", {
        sessionId: entry.sessionId,
        movedTo: entry.movedTo,
        attempts: entry.attempts,
        errors,
      });
    }
  };

  /** Same retry rules for a lane lifecycle report, keyed by account and lane. */
  const retryLaterLane = (entry: PendingLaneRelease, delayMs = retryDelayMs(entry.attempts + 1), errors: string[] = []): void => {
    const key = laneKey(entry.accountId, entry.laneId);
    if (pendingLanes.get(key) !== entry) return;
    entry.attempts += 1;
    if (errors.length > 0) entry.refusals += 1;
    const expired = errors.length > 0 && entry.refusals >= GIVE_UP_ATTEMPTS && now() - entry.queuedAt >= MAX_ENTRY_AGE_MS;
    if (expired) pendingLanes.delete(key);
    else entry.nextRetryAt = now() + delayMs;
    if (errors.length > 0) {
      logger.warn?.(expired ? "cloud.runner_release_expired" : "cloud.runner_release_retry", {
        laneId: entry.laneId,
        state: entry.state,
        attempts: entry.attempts,
        errors,
      });
    }
  };

  /** Gives what a chat borrowed to the id it goes on under. */
  const moveRunnersOf = async (asked: PendingRunnerRelease, machines: CloudRunnerReleaseMachines): Promise<void> => {
    const { sessionId, accountId, movedTo } = asked;
    const key = entryKey(accountId, sessionId);
    if (!movedTo || isGone(accountId) || pending.get(key) !== asked) return;
    let failure: { refused: string[] } | null = null;
    try {
      const { moved } = await machines.moveRunnerChat({ fromChatId: sessionId, toChatId: movedTo });
      if (moved > 0) logger.info?.("cloud.runner_chat_moved", { fromChatId: sessionId, toChatId: movedTo, moved });
    } catch (error) {
      const message = getErrorMessage(error);
      // Status 0: no answer came, so nobody refused it.
      const refused = error instanceof CloudProviderError && error.status > 0;
      failure = { refused: refused ? [message] : [] };
      if (!refused) logger.warn?.("cloud.runner_chat_move_failed", { fromChatId: sessionId, toChatId: movedTo, error: message });
    }
    const entry = pending.get(key);
    if (!entry) return;
    if (failure) retryLater(entry, undefined, failure.refused);
    // Another id by now: the chat moved once more while this ran, and that move is next.
    else if (entry.movedTo === movedTo) pending.delete(key);
  };

  /**
   * Deletes what the list shows for one deleted chat. The entry goes once a list from after its last possible launch
   * was clean and no move still brings the chat a computer (the file, when it can't be read, may hold one).
   */
  const deleteRunnersOf = async (
    { sessionId, accountId }: PendingRunnerRelease,
    read: Extract<AccountMachinesRead, { state: "ok" }>,
  ): Promise<void> => {
    const key = entryKey(accountId, sessionId);
    const targets = read.boxes.filter((box) => box.runnerChatId === sessionId && box.status !== "deleted");
    const deletedIds: string[] = [];
    const errors: string[] = [];
    for (const box of targets) {
      if (isGone(accountId) || !isDelete(pending.get(key))) break;
      try {
        const result = await read.machines.run({
          action: "delete",
          instanceId: box.instanceId,
          machineKey: box.machineKey,
          who: `chat ${sessionId}`,
        });
        if (result.ok) deletedIds.push(box.instanceId);
        else errors.push(`${box.instanceId}: ${result.message}`);
      } catch (error) {
        errors.push(`${box.instanceId}: ${getErrorMessage(error)}`);
      }
    }
    if (deletedIds.length > 0) {
      logger.info?.("cloud.runner_deleted_on_chat_end", { sessionId, instanceIds: deletedIds });
    }
    // Reopened, or deleted once more, while the calls above ran: the entry that counts is the one here now.
    const entry = pending.get(key);
    if (!entry || entry.movedTo) return;
    const moveWaits = [...pending.values()].some((other) => other.accountId === accountId && other.movedTo === sessionId);
    if (deletedIds.length < targets.length) {
      retryLater(entry, undefined, errors);
    } else if (moveWaits || !loaded) {
      retryLater(entry);
    } else if (read.startedAt >= entry.settleUntil) {
      pending.delete(key);
    } else {
      entry.attempts += 1;
      entry.nextRetryAt = Math.min(now() + retryDelayMs(entry.attempts), entry.settleUntil);
    }
  };

  /** Sleeps awake shared runners of one lane, then tells the server it is archived (normal save gate applies there). */
  const archiveLaneRunners = async (
    asked: PendingLaneRelease,
    read: Extract<AccountMachinesRead, { state: "ok" }>,
  ): Promise<void> => {
    const { laneId, accountId } = asked;
    const key = laneKey(accountId, laneId);
    if (isGone(accountId) || pendingLanes.get(key) !== asked) return;
    const matching = read.boxes.filter((box) => box.runnerLaneId === laneId && box.status !== "deleted");
    for (const box of matching) {
      if (isGone(accountId) || pendingLanes.get(key) !== asked) return;
      if (box.state !== "running" && box.state !== "starting") continue;
      try {
        const result = await read.machines.run({ action: "sleep", instanceId: box.instanceId });
        if (!result.ok) throw new Error(result.message);
        logger.info?.("cloud.runner_slept_on_lane_archive", { laneId, instanceId: box.instanceId });
      } catch (error) {
        logger.warn?.("cloud.runner_lane_archive_sleep_failed", { laneId, instanceId: box.instanceId, error: getErrorMessage(error) });
      }
    }
    if (isGone(accountId) || pendingLanes.get(key) !== asked) return;
    let failure: { refused: string[] } | null = null;
    try {
      await read.machines.runnerLane(laneId, "archived");
    } catch (error) {
      const refused = error instanceof CloudProviderError && error.status > 0;
      failure = { refused: refused ? [getErrorMessage(error)] : [] };
      if (!refused) logger.warn?.("cloud.runner_lane_report_failed", { laneId, state: "archived", error: getErrorMessage(error) });
    }
    // Restored or replaced while the calls ran: that newer state is handled next, never overwritten here.
    if (pendingLanes.get(key) !== asked) return;
    if (failure) {
      retryLaterLane(asked, undefined, failure.refused);
      return;
    }
    const at = now();
    if (Math.max(read.startedAt, at) >= asked.settleUntil) pendingLanes.delete(key);
    else asked.nextRetryAt = asked.settleUntil;
  };

  /** Tells the server a lane is gone; retried through the launch settle window so a late-finishing start is caught too. */
  const reportDeletedLane = async (asked: PendingLaneRelease, machines: CloudRunnerReleaseMachines): Promise<void> => {
    const { laneId, accountId } = asked;
    const key = laneKey(accountId, laneId);
    if (isGone(accountId) || pendingLanes.get(key) !== asked) return;
    let failure: { refused: string[] } | null = null;
    try {
      await machines.runnerLane(laneId, "deleted");
    } catch (error) {
      const refused = error instanceof CloudProviderError && error.status > 0;
      failure = { refused: refused ? [getErrorMessage(error)] : [] };
      if (!refused) logger.warn?.("cloud.runner_lane_report_failed", { laneId, state: "deleted", error: getErrorMessage(error) });
    }
    // Restored while the call ran: its cancel wins and the next pass reports restored.
    if (pendingLanes.get(key) !== asked) return;
    if (failure) {
      retryLaterLane(asked, undefined, failure.refused);
      return;
    }
    const at = now();
    if (at >= asked.settleUntil) pendingLanes.delete(key);
    else asked.nextRetryAt = asked.settleUntil;
  };

  /** Cancels server cleanup for a restored lane. */
  const reportRestoredLane = async (asked: PendingLaneRelease, machines: CloudRunnerReleaseMachines): Promise<void> => {
    const { laneId, accountId } = asked;
    const key = laneKey(accountId, laneId);
    if (isGone(accountId) || pendingLanes.get(key) !== asked) return;
    let failure: { refused: string[] } | null = null;
    try {
      await machines.runnerLane(laneId, "restored");
    } catch (error) {
      const refused = error instanceof CloudProviderError && error.status > 0;
      failure = { refused: refused ? [getErrorMessage(error)] : [] };
      if (!refused) logger.warn?.("cloud.runner_lane_report_failed", { laneId, state: "restored", error: getErrorMessage(error) });
    }
    if (pendingLanes.get(key) !== asked) return;
    if (failure) retryLaterLane(asked, undefined, failure.refused);
    else pendingLanes.delete(key);
  };

  const processLaneReleases = async (accountId: string, opened: AccountOpened): Promise<void> => {
    for (let step = 0; step < 100; step += 1) {
      if (isGone(accountId)) return;
      const at = now();
      const entry = [...pendingLanes.values()].find((item) => item.accountId === accountId && item.nextRetryAt <= at);
      if (!entry) return;
      const key = laneKey(accountId, entry.laneId);
      if (pendingLanes.get(key) !== entry) continue;
      if (opened.state !== "ok") {
        retryLaterLane(entry, opened.state === "no_access" ? NO_ACCESS_RETRY_MS : undefined);
        continue;
      }
      if (entry.state === "restored") {
        await reportRestoredLane(entry, opened.machines);
        continue;
      }
      if (entry.state === "deleted") {
        await reportDeletedLane(entry, opened.machines);
        continue;
      }
      const read = await readAccountMachines(accountId, opened);
      if (read.state === "gone") return;
      const current = pendingLanes.get(key);
      if (current !== entry) continue;
      if (read.state !== "ok") {
        retryLaterLane(entry, read.state === "no_access" ? NO_ACCESS_RETRY_MS : undefined);
        continue;
      }
      await archiveLaneRunners(entry, read);
    }
  };

  const runFlushOnce = async (): Promise<void> => {
    loadFromDisk();
    const accountId = disposed ? null : currentAccountId();
    const startMs = now();
    const due = [...pending.values()].filter((entry) => entry.accountId === accountId && entry.nextRetryAt <= startMs);
    const dueLanes = [...pendingLanes.values()].filter((entry) => entry.accountId === accountId && entry.nextRetryAt <= startMs);
    if (accountId && (due.length > 0 || dueLanes.length > 0)) {
      /** The due entries that still wait, as they are now: a chat can be reopened or moved while the calls run. */
      const waiting = (wants: (entry: PendingRunnerRelease) => boolean): PendingRunnerRelease[] => due
        .map(({ sessionId }) => pending.get(entryKey(accountId, sessionId)))
        .filter((entry): entry is PendingRunnerRelease => entry != null && wants(entry));
      const opened = await openAccount(accountId);
      // Moves first: a computer on its way to a deleted chat is then in the list below.
      for (const entry of waiting((item) => !isDelete(item))) {
        if (opened.state === "ok") await moveRunnersOf(entry, opened.machines);
        else if (opened.state !== "gone") retryLater(entry, opened.state === "no_access" ? NO_ACCESS_RETRY_MS : undefined);
      }
      // The next sign-in or access change starts it again (`kick`).
      if (opened.state === "gone" || isGone(accountId)) return;
      if (waiting(isDelete).length > 0) {
        const read = await readAccountMachines(accountId, opened);
        if (read.state === "gone") return;
        for (const entry of waiting(isDelete)) {
          if (read.state === "ok") await deleteRunnersOf(entry, read);
          else retryLater(entry, read.state === "no_access" ? NO_ACCESS_RETRY_MS : undefined);
        }
      }
      if (dueLanes.length > 0 || [...pendingLanes.values()].some((entry) => entry.accountId === accountId && entry.nextRetryAt <= now())) {
        await processLaneReleases(accountId, opened);
      }
      if (disposed) return;
      persistToDisk();
    }
    scheduleNextFlush();
  };

  const flush = async (): Promise<void> => {
    if (disposed) return;
    if (activeArchives.size > 0) {
      await Promise.all([...activeArchives]);
    }
    if (activeFlush) {
      flushAgain = true;
      return activeFlush;
    }
    activeFlush = (async () => {
      try {
        do {
          flushAgain = false;
          await runFlushOnce();
        } while (flushAgain && !disposed);
      } catch (error) {
        logger.warn?.("cloud.runner_release_flush_failed", { error: getErrorMessage(error) });
      } finally {
        activeFlush = null;
      }
    })();
    return activeFlush;
  };

  const sleepRunnersForArchivedChats = async (sessionIds: ReadonlySet<string>, accountId: string): Promise<void> => {
    const read = await readAccountMachines(accountId, await openAccount(accountId));
    if (read.state !== "ok") return;
    const borrowed = read.boxes.filter((box) => box.runnerChatId && sessionIds.has(box.runnerChatId));
    const awake = borrowed.filter((box) => box.state === "running" || box.state === "starting");
    for (const { instanceId, runnerChatId: sessionId } of awake) {
      if (isGone(accountId)) return;
      try {
        const result = await read.machines.run({ action: "sleep", instanceId });
        if (!result.ok) throw new Error(result.message);
        logger.info?.("cloud.runner_slept_on_chat_archive", { sessionId, instanceId });
      } catch (error) {
        logger.warn?.("cloud.runner_archive_sleep_failed", { sessionId, instanceId, error: getErrorMessage(error) });
      }
    }
    if (borrowed.length) await tellArchived(read.machines, [...new Set(borrowed.flatMap((box) => box.runnerChatId ?? []))], true);
  };

  /** Best-effort: untold, a borrowed computer stays asleep until the idle cleanup, or goes with nothing to lose. */
  const tellArchived = async (machines: CloudRunnerReleaseMachines, chatIds: string[], archived: boolean): Promise<void> => {
    try {
      await machines.runnerChatsArchived(chatIds, archived);
    } catch (error) {
      logger.warn?.("cloud.runner_archive_tell_failed", { archived, error: getErrorMessage(error) });
    }
  };

  /** The accounts a chat's computers can be on: the one signed in (or last signed in), and any it already waits for. */
  const accountsOf = (sessionId: string): Set<string> => {
    const accounts = new Set<string>();
    const accountId = currentAccountId() ?? lastAccountId;
    if (accountId) accounts.add(accountId);
    for (const entry of pending.values()) {
      if (entry.sessionId === sessionId || entry.movedTo === sessionId) accounts.add(entry.accountId);
    }
    return accounts;
  };

  /** A lane id alone cannot authorize changes to entries queued under another account. */
  const queueLane = (rawLaneId: string, state: CloudRunnerLaneState): void => {
    if (disposed) return;
    const laneId = normalizeText(rawLaneId);
    const accountId = currentAccountId() ?? lastAccountId;
    if (!accountId || !laneId) return;
    const key = laneKey(accountId, laneId);
    loadFromDisk();
    if (!loaded) {
      if (state === "restored") lanesRestoredBeforeLoad.add(key);
      else lanesRestoredBeforeLoad.delete(key);
    }
    // A duplicate must preserve the identity of the in-flight request.
    if (pendingLanes.get(key)?.state === state) return;
    const at = now();
    pendingLanes.set(key, {
      laneId, accountId, state,
      queuedAt: at,
      settleUntil: state === "restored" ? at : at + launchSettleMs,
      attempts: 0,
      refusals: 0,
      nextRetryAt: at,
    });
    persistToDisk();
    scheduleNextFlush();
  };

  /** Queues the delete of what these deleted chats borrowed, in one write. */
  const queueDeletes = (sessionIds: ReadonlySet<string>): void => {
    const at = now();
    pruneRecentlyDeleted(at);
    loadFromDisk();
    let queued = false;
    for (const sessionId of sessionIds) {
      recentlyDeleted.set(sessionId, at);
      reopenedBeforeLoad.delete(sessionId);
      for (const accountId of accountsOf(sessionId)) {
        const key = entryKey(accountId, sessionId);
        const existing = pending.get(key);
        // What it borrowed is another chat's by now.
        if (existing?.movedTo) continue;
        const settleUntil = at + launchSettleMs;
        pending.set(key, {
          sessionId,
          accountId,
          queuedAt: existing ? Math.min(existing.queuedAt, at) : at,
          settleUntil: existing ? Math.max(existing.settleUntil, settleUntil) : settleUntil,
          attempts: 0,
          refusals: 0,
          nextRetryAt: at,
        });
        queued = true;
      }
    }
    if (!queued) return;
    persistToDisk();
    scheduleNextFlush();
  };

  return {
    /** Loads deletes left from an earlier brain run and schedules what waits: at start, after a sign-in and on a cloud access change. */
    kick(): void {
      if (disposed) return;
      loadFromDisk();
      scheduleNextFlush();
    },

    /** Records deleted or archived chats (a lane's all at once) and releases their borrowed computers in the background. Never throws or blocks. */
    chatsEnded(event: { sessionIds: readonly string[]; ended: "deleted" | "archived" }): void {
      if (disposed) return;
      const sessionIds = new Set(event.sessionIds.map(normalizeText).filter(Boolean));
      if (sessionIds.size === 0) return;
      if (event.ended === "deleted") {
        queueDeletes(sessionIds);
        return;
      }
      const accountId = currentAccountId();
      if (!accountId) return;
      const job = sleepRunnersForArchivedChats(sessionIds, accountId);
      activeArchives.add(job);
      void job.finally(() => activeArchives.delete(job));
    },

    /** Cancels any pending delete for a chat that was reopened from Recently deleted or unarchived. */
    chatReopened(sessionId: string): void {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return;
      recentlyDeleted.delete(trimmed);
      loadFromDisk();
      if (!loaded) reopenedBeforeLoad.set(trimmed, null);
      let removed = false;
      for (const [key, entry] of pending) {
        if (entry.sessionId === trimmed && isDelete(entry)) {
          pending.delete(key);
          removed = true;
        }
      }
      if (removed) {
        persistToDisk();
        scheduleNextFlush();
      }
      const accountId = disposed ? null : currentAccountId();
      if (!accountId) return;
      // After an archive that still runs, so the last word is that the chat is back.
      const job = Promise.all([...activeArchives]).then(async () => {
        const opened = await openAccount(accountId);
        if (opened.state === "ok") await tellArchived(opened.machines, [trimmed], false);
      });
      activeArchives.add(job);
      void job.finally(() => activeArchives.delete(job));
    },

    /**
     * A chat goes on under a new id (on another machine, as a scout's chat, or
     * back from Recently deleted): what it borrowed is the new chat's from now,
     * and a waiting delete of the old id is off. Recorded first, then done in
     * the background. Never throws or blocks.
     */
    chatMoved(fromChatId: string, toChatId: string): void {
      const from = normalizeText(fromChatId);
      const to = normalizeText(toChatId);
      if (disposed || !from || !to || from === to) return;
      const at = now();
      recentlyDeleted.delete(from);
      loadFromDisk();
      if (!loaded) reopenedBeforeLoad.set(from, to).set(to, null);
      const accounts = accountsOf(from);
      for (const [key, entry] of pending) {
        if (entry.movedTo !== from) continue;
        // Still waiting from an earlier move: straight to the id the chat has now, or nothing to do when it is back.
        if (entry.sessionId === to) pending.delete(key);
        else entry.movedTo = to;
      }
      for (const accountId of accounts) {
        const key = entryKey(accountId, from);
        // Already another chat's: a Lead a scout took over, then reopened, comes back without them.
        if (pending.get(key)?.movedTo) continue;
        pending.set(key, {
          sessionId: from,
          accountId,
          movedTo: to,
          queuedAt: at,
          settleUntil: at,
          attempts: 0,
          refusals: 0,
          nextRetryAt: at,
        });
      }
      if (accounts.size === 0) return;
      persistToDisk();
      scheduleNextFlush();
    },

    /** A local lane was archived or deleted: reports its shared runners' lifecycle even when it has no chats. Never throws. */
    laneEnded(event: { laneId: string; ended: "archived" | "deleted" }): void {
      if (!event) return;
      queueLane(event.laneId, event.ended);
    },

    /** A local lane was archived. */
    laneArchived(laneId: string): void {
      queueLane(laneId, "archived");
    },

    /** A local lane was deleted. */
    laneDeleted(laneId: string): void {
      queueLane(laneId, "deleted");
    },

    /** A local lane was restored or unarchived: cancel waiting cleanup and tell the server to cancel it too. */
    laneRestored(laneId: string): void {
      queueLane(laneId, "restored");
    },

    /** True while a chat deleted on this machine recently is still within its cancel/settle window. */
    isChatEnded(sessionId: string): boolean {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return false;
      pruneRecentlyDeleted(now());
      if (recentlyDeleted.has(trimmed)) return true;
      loadFromDisk();
      const accountId = currentAccountId();
      return accountId != null && isDelete(pending.get(entryKey(accountId, trimmed)));
    },

    /** Drains due pending deletes now (also used by deterministic tests). */
    flush,

    dispose(): void {
      disposed = true;
      clearRetryTimer();
    },
  };
}

type CloudRunnerReleaser = ReturnType<typeof createCloudRunnerReleaser>;

let activeReleaser: CloudRunnerReleaser | null = null;

/** The brain registers its machine-wide releaser once (`brainCloudRunnerRelease.ts`); a later call replaces it. */
export function setCloudRunnerReleaser(releaser: CloudRunnerReleaser | null): void {
  activeReleaser = releaser;
}

/** This machine's borrowed-computer releaser, or null in embedded/unwired runtimes. */
export function cloudRunnerReleaser(): CloudRunnerReleaser | null {
  return activeReleaser;
}

/** True when `sessionId` was deleted on this machine recently (wired to `CloudAgentActionDeps.chatEnded`). */
export function isCloudRunnerChatEnded(sessionId: string): boolean {
  return activeReleaser?.isChatEnded(sessionId) ?? false;
}
