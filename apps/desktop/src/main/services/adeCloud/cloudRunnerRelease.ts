/**
 * Machine-wide release of borrowed DAEX Cloud computers ("runners") when their
 * owning chat or lane is deleted or archived.
 *
 * - Delete: deletes every cloud computer on the signed-in account with
 *   `runnerChatId === sessionId` (no approval card: deleting the chat or lane
 *   was the decision). Durable across restarts and offline periods via a small
 *   per-account JSON file in the brain's home, and stays active until a clean
 *   list read after the last possible in-flight launch finishes sees no runner.
 * - Archive: puts awake/starting borrowed computers to sleep (best-effort;
 *   idle auto-sleep is the backstop).
 * - Reopen / unarchive: cancels any waiting delete and clears `isChatEnded`.
 * - A chat that goes on under a new id takes what it borrowed along (`chatMoved`).
 * - Signed out: nothing is asked. No DAEX Cloud access (a blocked account can
 *   come back): waiting deletes stay and are tried again hours later.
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

/** Enough for an in-flight Mac runner launch (`MAC_READY_TIMEOUT_MS` 12 min + server create margin). */
const LAUNCH_SETTLE_MS = 15 * 60_000;
/** How long `isChatEnded(sessionId)` remembers a local delete after its queue entry clears. */
const RECENTLY_DELETED_TTL_MS = 30 * 60_000;
const RETRY_INITIAL_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
const NO_ACCESS_RETRY_MS = 6 * 60 * 60_000;
const MAX_PENDING_ENTRIES = 2_000;
const MAX_RECENTLY_DELETED = 500;
/** A delete DAEX Cloud itself still refuses after this long and this many tries is given up. */
const MAX_ENTRY_AGE_MS = 7 * 24 * 60 * 60_000;
const GIVE_UP_ATTEMPTS = 10;

export type CloudRunnerReleaseMachines = {
  list(): Promise<CloudMachinesResult>;
  run(args: CloudMachineActionArgs): Promise<CloudMachineActionResult>;
  moveRunnerChat(ask: CloudRunnerChatMoveRequest): Promise<CloudRunnerChatMoveResponse>;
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

type PendingRunnerDelete = {
  sessionId: string;
  accountId: string;
  deletedAt: number;
  settleUntil: number;
  /** Every try: how long the next one waits. */
  attempts: number;
  /** The tries DAEX Cloud itself refused: only these can give it up. */
  refusals: number;
  nextRetryAt: number;
};

/** One read of the account's computers: `gone` when it is signed out, switched or the releaser stopped. */
type AccountMachinesRead =
  | { state: "ok"; startedAt: number; machines: CloudRunnerReleaseMachines; boxes: CloudMachine[] }
  | { state: "gone" | "no_access" | "failed" };

function entryKey(accountId: string, sessionId: string): string {
  return `${accountId}\u0000${sessionId}`;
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

  const pending = new Map<string, PendingRunnerDelete>();
  const recentlyDeleted = new Map<string, number>();
  let loaded = false;
  /** While the queue file can't be read: when to read it again, and the chats reopened since, whose deletes it may still hold. */
  let failedReads = 0;
  let readAgainAt = 0;
  const reopenedBeforeLoad = new Set<string>();
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimerAt: number | null = null;
  let activeFlush: Promise<void> | null = null;
  let flushAgain = false;
  const activeArchives = new Set<Promise<void>>();

  const currentAccountId = (): string | null => {
    try {
      return normalizeText(deps.accountId()) || null;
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
    if (pending.size <= MAX_PENDING_ENTRIES) return;
    const oldestFirst = [...pending.entries()].sort(([, a], [, b]) => a.deletedAt - b.deletedAt);
    for (const [key, entry] of oldestFirst.slice(0, pending.size - MAX_PENDING_ENTRIES)) {
      pending.delete(key);
      logger.warn?.("cloud.runner_delete_dropped_over_cap", { sessionId: entry.sessionId, attempts: entry.attempts });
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
    const reopened = new Set(reopenedBeforeLoad);
    reopenedBeforeLoad.clear();
    if (raw === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      logger.warn?.("cloud.runner_release_corrupt_file", { error: getErrorMessage(error) });
      return;
    }
    const items = (parsed as { pending?: unknown } | null)?.pending;
    if (!Array.isArray(items)) return;
    let skippedReopened = false;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const sessionId = normalizeText(rec.sessionId);
      const accountId = normalizeText(rec.accountId);
      if (!sessionId || !accountId || !isFiniteNumber(rec.deletedAt) || !isFiniteNumber(rec.settleUntil)) continue;
      const key = entryKey(accountId, sessionId);
      if (pending.has(key)) continue;
      if (reopened.has(sessionId)) {
        skippedReopened = true;
        continue;
      }
      pending.set(key, {
        sessionId,
        accountId,
        deletedAt: rec.deletedAt,
        settleUntil: rec.settleUntil,
        attempts: countOf(rec.attempts),
        refusals: countOf(rec.refusals),
        nextRetryAt: isFiniteNumber(rec.nextRetryAt) ? rec.nextRetryAt : rec.deletedAt,
      });
    }
    if (skippedReopened) persistToDisk();
  };

  const persistToDisk = (): void => {
    loadFromDisk();
    // Never written over deletes that could not be read.
    if (!loaded) return;
    capPending();
    if (pending.size === 0) {
      try {
        fs.rmSync(deps.filePath, { force: true });
      } catch (error) {
        logger.warn?.("cloud.runner_release_remove_failed", { error: getErrorMessage(error) });
      }
      return;
    }
    try {
      fs.mkdirSync(path.dirname(deps.filePath), { recursive: true });
      writeFileAtomic(deps.filePath, `${JSON.stringify({ v: 1, pending: [...pending.values()] })}\n`, { mode: 0o600 });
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
    }, Math.max(0, earliest - now()));
    (retryTimer as { unref?: () => void } | null)?.unref?.();
  };

  const readAccountMachines = async (accountId: string): Promise<AccountMachinesRead> => {
    try {
      const access = await deps.accessState();
      if (isGone(accountId) || access === "signed_out") return { state: "gone" };
      if (access === "no_access") return { state: "no_access" };
      if (access === "unreadable") return { state: "failed" };
      const machines = await deps.machines();
      if (isGone(accountId)) return { state: "gone" };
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
  const retryLater = (entry: PendingRunnerDelete, delayMs = retryDelayMs(entry.attempts + 1), errors: string[] = []): void => {
    entry.attempts += 1;
    if (errors.length > 0) entry.refusals += 1;
    const expired = errors.length > 0 && entry.refusals >= GIVE_UP_ATTEMPTS && now() - entry.deletedAt >= MAX_ENTRY_AGE_MS;
    if (expired) pending.delete(entryKey(entry.accountId, entry.sessionId));
    else entry.nextRetryAt = now() + delayMs;
    if (errors.length > 0) {
      logger.warn?.(expired ? "cloud.runner_delete_expired" : "cloud.runner_delete_retry", {
        sessionId: entry.sessionId,
        attempts: entry.attempts,
        errors,
      });
    }
  };

  /** Deletes what the list shows for one deleted chat; the entry goes once a list from after its last possible launch was clean. */
  const deleteRunnersOf = async (
    { sessionId, accountId }: PendingRunnerDelete,
    read: Extract<AccountMachinesRead, { state: "ok" }>,
  ): Promise<void> => {
    const key = entryKey(accountId, sessionId);
    const targets = read.boxes.filter((box) => box.runnerChatId === sessionId && box.status !== "deleted");
    const deletedIds: string[] = [];
    const errors: string[] = [];
    for (const box of targets) {
      if (isGone(accountId) || !pending.has(key)) break;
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
    if (!entry) return;
    if (deletedIds.length < targets.length) {
      retryLater(entry, undefined, errors);
    } else if (read.startedAt >= entry.settleUntil) {
      pending.delete(key);
    } else {
      entry.attempts += 1;
      entry.nextRetryAt = Math.min(now() + retryDelayMs(entry.attempts), entry.settleUntil);
    }
  };

  const runFlushOnce = async (): Promise<void> => {
    loadFromDisk();
    const accountId = disposed ? null : currentAccountId();
    const startMs = now();
    const due = [...pending.values()].filter((entry) => entry.accountId === accountId && entry.nextRetryAt <= startMs);
    if (accountId && due.length > 0) {
      const read = await readAccountMachines(accountId);
      // The next sign-in or access change starts it again (`kick`).
      if (read.state === "gone") return;
      for (const { sessionId } of due) {
        const entry = pending.get(entryKey(accountId, sessionId));
        if (!entry) continue;
        if (read.state === "ok") await deleteRunnersOf(entry, read);
        else retryLater(entry, read.state === "no_access" ? NO_ACCESS_RETRY_MS : undefined);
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

  const sleepRunnersForArchivedChat = async (sessionId: string, accountId: string): Promise<void> => {
    const read = await readAccountMachines(accountId);
    if (read.state !== "ok") return;
    const awake = read.boxes.filter(
      (box) => box.runnerChatId === sessionId && (box.state === "running" || box.state === "starting"),
    );
    for (const { instanceId } of awake) {
      if (isGone(accountId)) return;
      try {
        const result = await read.machines.run({ action: "sleep", instanceId });
        if (!result.ok) throw new Error(result.message);
        logger.info?.("cloud.runner_slept_on_chat_archive", { sessionId, instanceId });
      } catch (error) {
        logger.warn?.("cloud.runner_archive_sleep_failed", { sessionId, instanceId, error: getErrorMessage(error) });
      }
    }
  };

  return {
    /** Loads deletes left from an earlier brain run and schedules what waits: at start, after a sign-in and on a cloud access change. */
    kick(): void {
      if (disposed) return;
      loadFromDisk();
      scheduleNextFlush();
    },

    /** Records a deleted or archived chat and releases its borrowed computers in the background. Never throws or blocks. */
    chatEnded(event: { sessionId: string; ended: "deleted" | "archived" }): void {
      if (disposed) return;
      const sessionId = normalizeText(event?.sessionId);
      if (!sessionId) return;
      if (event.ended === "deleted") {
        const at = now();
        pruneRecentlyDeleted(at);
        recentlyDeleted.set(sessionId, at);
        reopenedBeforeLoad.delete(sessionId);
        const accountId = currentAccountId();
        if (!accountId) return;
        loadFromDisk();
        const key = entryKey(accountId, sessionId);
        const existing = pending.get(key);
        const settleUntil = at + launchSettleMs;
        pending.set(key, {
          sessionId,
          accountId,
          deletedAt: existing ? Math.min(existing.deletedAt, at) : at,
          settleUntil: existing ? Math.max(existing.settleUntil, settleUntil) : settleUntil,
          attempts: 0,
          refusals: 0,
          nextRetryAt: at,
        });
        persistToDisk();
        scheduleNextFlush();
        return;
      }
      const accountId = currentAccountId();
      if (!accountId) return;
      const job = sleepRunnersForArchivedChat(sessionId, accountId);
      activeArchives.add(job);
      void job.finally(() => activeArchives.delete(job));
    },

    /** Cancels any pending delete for a chat that was reopened from Recently deleted or unarchived. */
    chatReopened(sessionId: string): void {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return;
      recentlyDeleted.delete(trimmed);
      loadFromDisk();
      if (!loaded) reopenedBeforeLoad.add(trimmed);
      let removed = false;
      for (const [key, entry] of pending) {
        if (entry.sessionId === trimmed) {
          pending.delete(key);
          removed = true;
        }
      }
      if (removed) {
        persistToDisk();
        scheduleNextFlush();
      }
    },

    /**
     * A chat goes on under a new id (on another machine, or as a scout's chat):
     * what it borrowed is the new chat's from now. One try, and never throws:
     * when it fails, the computers stay with the old id and nothing is deleted.
     */
    async chatMoved(fromChatId: string, toChatId: string): Promise<void> {
      if (disposed) return;
      try {
        const access = currentAccountId() ? await deps.accessState() : "signed_out";
        if (access === "signed_out" || access === "no_access") {
          logger.info?.("cloud.runner_chat_move_skipped", { fromChatId, toChatId, access });
          return;
        }
        const { moved } = await (await deps.machines()).moveRunnerChat({ fromChatId, toChatId });
        if (moved > 0) logger.info?.("cloud.runner_chat_moved", { fromChatId, toChatId, moved });
      } catch (error) {
        logger.warn?.("cloud.runner_chat_move_failed", { fromChatId, toChatId, error: getErrorMessage(error) });
      }
    },

    /** True while a chat deleted on this machine recently is still within its cancel/settle window. */
    isChatEnded(sessionId: string): boolean {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return false;
      pruneRecentlyDeleted(now());
      if (recentlyDeleted.has(trimmed)) return true;
      loadFromDisk();
      const accountId = currentAccountId();
      if (!accountId) return false;
      return pending.has(entryKey(accountId, trimmed));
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
