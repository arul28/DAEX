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
 * - Signed out or no DAEX Cloud access: no-op with no error and no log noise.
 * - Never keeps a cloud computer awake: unref'd timer only, no busy hold.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CloudMachineActionArgs, CloudMachineActionResult, CloudMachinesResult } from "../../../shared/adeCloud";
import { getErrorMessage } from "../shared/utils";

/** Enough for an in-flight Mac runner launch (`MAC_READY_TIMEOUT_MS` 12 min + server create margin). */
export const CLOUD_RUNNER_LAUNCH_SETTLE_MS = 15 * 60_000;
/** How long `isChatEnded(sessionId)` remembers a local delete after its queue entry clears. */
export const CLOUD_RUNNER_RECENTLY_DELETED_TTL_MS = 30 * 60_000;
export const CLOUD_RUNNER_RETRY_INITIAL_MS = 30_000;
export const CLOUD_RUNNER_RETRY_MAX_MS = 15 * 60_000;
const MAX_PENDING_ENTRIES = 200;
const MAX_RECENTLY_DELETED = 500;
const MAX_ENTRY_AGE_MS = 7 * 24 * 60 * 60_000;

export type CloudRunnerAccessState = "ready" | "no_access" | "signed_out" | "unreadable";

export type CloudRunnerChatEndedEvent = {
  sessionId: string;
  ended: "deleted" | "archived";
};

export type CloudRunnerReleaseMachines = {
  list(): Promise<CloudMachinesResult>;
  run(args: CloudMachineActionArgs): Promise<CloudMachineActionResult>;
};

export type CloudRunnerReleaseLogger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
};

export type CloudRunnerReleaseDeps = {
  /** Small JSON file in the brain's home (e.g. `$ADE_HOME/cloud/runner-releases.json`). */
  filePath: string;
  /** Signed-in account scope key (null when signed out). Entries are isolated per account. */
  accountId: () => string | null;
  /** Same cloud machine handle the runner actions use (`createCloudMachines`). */
  machines: () => Promise<CloudRunnerReleaseMachines | null> | CloudRunnerReleaseMachines | null;
  /** Distinguishes "no DAEX Cloud" (drop quietly) from "offline/unreadable" (keep and retry). */
  accessState?: () => Promise<CloudRunnerAccessState>;
  logger?: CloudRunnerReleaseLogger;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  launchSettleMs?: number;
  recentlyDeletedTtlMs?: number;
  initialRetryMs?: number;
  maxRetryMs?: number;
  maxEntryAgeMs?: number;
};

type PendingRunnerDelete = {
  sessionId: string;
  accountId: string;
  deletedAt: number;
  settleUntil: number;
  attempts: number;
  nextRetryAt: number;
};

function entryKey(accountId: string, sessionId: string): string {
  return `${accountId}\u0000${sessionId}`;
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function createCloudRunnerReleaser(deps: CloudRunnerReleaseDeps) {
  const logger = deps.logger ?? {};
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  const launchSettleMs = Math.max(0, deps.launchSettleMs ?? CLOUD_RUNNER_LAUNCH_SETTLE_MS);
  const recentlyDeletedTtlMs = Math.max(launchSettleMs, deps.recentlyDeletedTtlMs ?? CLOUD_RUNNER_RECENTLY_DELETED_TTL_MS);
  const initialRetryMs = Math.max(100, deps.initialRetryMs ?? CLOUD_RUNNER_RETRY_INITIAL_MS);
  const maxRetryMs = Math.max(initialRetryMs, deps.maxRetryMs ?? CLOUD_RUNNER_RETRY_MAX_MS);
  const maxEntryAgeMs = Math.max(launchSettleMs, deps.maxEntryAgeMs ?? MAX_ENTRY_AGE_MS);

  const pending = new Map<string, PendingRunnerDelete>();
  const recentlyDeleted = new Map<string, number>();
  let loaded = false;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimerAt: number | null = null;
  let activeFlush: Promise<void> | null = null;
  let flushAgain = false;
  const activeArchives = new Set<Promise<void>>();

  const currentAccountId = (): string | null => {
    try {
      const raw = deps.accountId();
      return typeof raw === "string" && raw.trim() ? raw.trim() : null;
    } catch {
      return null;
    }
  };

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
      if (at - deletedAt >= recentlyDeletedTtlMs) recentlyDeleted.delete(id);
    }
    while (recentlyDeleted.size > MAX_RECENTLY_DELETED) {
      const oldest = recentlyDeleted.keys().next().value;
      if (oldest === undefined) break;
      recentlyDeleted.delete(oldest);
    }
  };

  const capPending = (): void => {
    if (pending.size <= MAX_PENDING_ENTRIES) return;
    const sorted = [...pending.entries()].sort(([, a], [, b]) => a.deletedAt - b.deletedAt);
    const excess = sorted.length - MAX_PENDING_ENTRIES;
    for (let i = 0; i < excess; i += 1) {
      pending.delete(sorted[i]![0]);
    }
  };

  const loadFromDisk = (): void => {
    if (loaded) return;
    if (!deps.filePath) {
      loaded = true;
      return;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(deps.filePath, "utf8");
    } catch (error) {
      // Any other failure is read again next time: the file still holds deletes to do.
      loaded = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      if (!loaded) logger.warn?.("cloud.runner_release_read_failed", { error: getErrorMessage(error) });
      return;
    }
    loaded = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      logger.warn?.("cloud.runner_release_corrupt_file", { error: getErrorMessage(error) });
      return;
    }
    const items = parsed && typeof parsed === "object" && Array.isArray((parsed as { pending?: unknown }).pending)
      ? (parsed as { pending: unknown[] }).pending
      : null;
    if (!items) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const sessionId = normalizeText(rec.sessionId);
      const accountId = normalizeText(rec.accountId);
      if (!sessionId || !accountId || !isFiniteNumber(rec.deletedAt) || !isFiniteNumber(rec.settleUntil)) continue;
      const attempts = isFiniteNumber(rec.attempts) && rec.attempts >= 0 ? Math.floor(rec.attempts) : 0;
      const nextRetryAt = isFiniteNumber(rec.nextRetryAt) ? rec.nextRetryAt : rec.deletedAt;
      const key = entryKey(accountId, sessionId);
      if (pending.has(key)) continue;
      pending.set(key, {
        sessionId,
        accountId,
        deletedAt: rec.deletedAt,
        settleUntil: rec.settleUntil,
        attempts,
        nextRetryAt,
      });
    }
    capPending();
  };

  const persistToDisk = (): void => {
    if (!deps.filePath) return;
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
    const tmp = `${deps.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(deps.filePath), { recursive: true });
      fs.writeFileSync(
        tmp,
        `${JSON.stringify({ v: 1, pending: [...pending.values()] })}\n`,
        { mode: 0o600 },
      );
      fs.renameSync(tmp, deps.filePath);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
      logger.warn?.("cloud.runner_release_write_failed", { error: getErrorMessage(error) });
    }
  };

  const scheduleNextFlush = (): void => {
    if (disposed) {
      clearRetryTimer();
      return;
    }
    const accountId = currentAccountId();
    if (!accountId) {
      clearRetryTimer();
      return;
    }
    let earliest: number | null = null;
    for (const entry of pending.values()) {
      if (entry.accountId !== accountId) continue;
      if (earliest == null || entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    if (earliest == null) {
      clearRetryTimer();
      return;
    }
    const at = now();
    const delayMs = Math.max(0, earliest - at);
    if (retryTimer != null && retryTimerAt === earliest) return;
    clearRetryTimer();
    retryTimerAt = earliest;
    retryTimer = scheduleTimer(() => {
      retryTimer = null;
      retryTimerAt = null;
      void flush();
    }, delayMs);
    (retryTimer as { unref?: () => void } | null)?.unref?.();
  };

  const dropAccountEntries = (accountId: string): boolean => {
    let removed = false;
    for (const [key, entry] of pending) {
      if (entry.accountId === accountId) {
        pending.delete(key);
        removed = true;
      }
    }
    return removed;
  };

  const backoffEntries = (entries: PendingRunnerDelete[], at: number): void => {
    for (const entry of entries) {
      const key = entryKey(entry.accountId, entry.sessionId);
      const current = pending.get(key);
      if (!current) continue;
      if (at - current.deletedAt >= maxEntryAgeMs) {
        pending.delete(key);
        logger.warn?.("cloud.runner_delete_expired", {
          sessionId: current.sessionId,
          attempts: current.attempts,
        });
        continue;
      }
      current.attempts += 1;
      current.nextRetryAt = at + retryDelayMs(current.attempts);
    }
  };

  const runFlushOnce = async (): Promise<void> => {
    loadFromDisk();
    if (disposed) return;
    const accountId = currentAccountId();
    if (!accountId) {
      clearRetryTimer();
      return;
    }
    const startMs = now();
    const due: PendingRunnerDelete[] = [];
    for (const entry of pending.values()) {
      if (entry.accountId === accountId && entry.nextRetryAt <= startMs) {
        due.push(entry);
      }
    }
    if (due.length === 0) {
      scheduleNextFlush();
      return;
    }

    if (deps.accessState) {
      let access: CloudRunnerAccessState;
      try {
        access = await deps.accessState();
      } catch {
        access = "unreadable";
      }
      if (disposed || currentAccountId() !== accountId) return;
      if (access === "signed_out") {
        clearRetryTimer();
        return;
      }
      if (access === "no_access") {
        if (dropAccountEntries(accountId)) persistToDisk();
        scheduleNextFlush();
        return;
      }
      if (access === "unreadable") {
        backoffEntries(due, now());
        persistToDisk();
        scheduleNextFlush();
        return;
      }
    }

    let machines: CloudRunnerReleaseMachines | null;
    try {
      machines = await deps.machines();
    } catch (error) {
      logger.warn?.("cloud.runner_delete_machines_failed", { error: getErrorMessage(error) });
      machines = null;
    }
    if (disposed || currentAccountId() !== accountId) return;
    if (!machines) {
      backoffEntries(due, now());
      persistToDisk();
      scheduleNextFlush();
      return;
    }

    const listStartedAt = now();
    let listed: CloudMachinesResult;
    try {
      listed = await machines.list();
    } catch (error) {
      logger.warn?.("cloud.runner_delete_list_failed", { error: getErrorMessage(error) });
      backoffEntries(due, now());
      persistToDisk();
      scheduleNextFlush();
      return;
    }
    if (disposed || currentAccountId() !== accountId) return;

    if (listed.state === "access_refused") {
      if (dropAccountEntries(accountId)) persistToDisk();
      scheduleNextFlush();
      return;
    }
    if (listed.state === "not_connected" && !deps.accessState) {
      // Without an explicit `accessState` reader, `not_connected` is the signed-out/no-access signal.
      if (dropAccountEntries(accountId)) persistToDisk();
      scheduleNextFlush();
      return;
    }
    if (listed.state !== "ok") {
      logger.warn?.("cloud.runner_delete_list_failed", {
        state: listed.state,
        error: listed.message ?? listed.state,
      });
      backoffEntries(due, now());
      persistToDisk();
      scheduleNextFlush();
      return;
    }

    let changed = false;
    for (const snapshot of due) {
      if (disposed || currentAccountId() !== accountId) return;
      const key = entryKey(accountId, snapshot.sessionId);
      const entry = pending.get(key);
      if (!entry) continue;

      const targets = listed.machines.filter(
        (box) => box.runnerChatId === entry.sessionId && box.status !== "deleted",
      );

      if (targets.length === 0) {
        if (listStartedAt >= entry.settleUntil) {
          pending.delete(key);
          changed = true;
        } else {
          entry.attempts += 1;
          entry.nextRetryAt = Math.min(now() + retryDelayMs(entry.attempts), entry.settleUntil);
          changed = true;
        }
        continue;
      }

      const deletedIds: string[] = [];
      const failedErrors: string[] = [];
      for (const box of targets) {
        if (disposed || currentAccountId() !== accountId || !pending.has(key)) break;
        try {
          const result = await machines.run({
            action: "delete",
            instanceId: box.instanceId,
            machineKey: box.machineKey,
            who: `chat ${entry.sessionId}`,
          });
          if (result.ok) {
            deletedIds.push(box.instanceId);
          } else {
            failedErrors.push(`${box.instanceId}: ${result.message}`);
          }
        } catch (error) {
          failedErrors.push(`${box.instanceId}: ${getErrorMessage(error)}`);
        }
      }

      if (!pending.has(key)) continue;
      if (deletedIds.length > 0) {
        logger.info?.("cloud.runner_deleted_on_chat_end", {
          sessionId: entry.sessionId,
          instanceIds: deletedIds,
        });
      }

      const doneAt = now();
      const allDeleted = deletedIds.length === targets.length && failedErrors.length === 0;
      if (allDeleted) {
        if (listStartedAt >= entry.settleUntil) {
          pending.delete(key);
        } else {
          entry.attempts += 1;
          entry.nextRetryAt = Math.min(doneAt + retryDelayMs(entry.attempts), entry.settleUntil);
        }
        changed = true;
      } else if (doneAt - entry.deletedAt >= maxEntryAgeMs) {
        pending.delete(key);
        changed = true;
        logger.warn?.("cloud.runner_delete_expired", {
          sessionId: entry.sessionId,
          attempts: entry.attempts,
          errors: failedErrors,
        });
      } else {
        entry.attempts += 1;
        entry.nextRetryAt = doneAt + retryDelayMs(entry.attempts);
        changed = true;
        logger.warn?.("cloud.runner_delete_retry", {
          sessionId: entry.sessionId,
          attempts: entry.attempts,
          errors: failedErrors,
        });
      }
    }

    if (changed) persistToDisk();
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
    if (disposed || currentAccountId() !== accountId) return;
    if (deps.accessState) {
      let access: CloudRunnerAccessState;
      try {
        access = await deps.accessState();
      } catch {
        return;
      }
      if (access !== "ready" || disposed || currentAccountId() !== accountId) return;
    }
    let machines: CloudRunnerReleaseMachines | null;
    try {
      machines = await deps.machines();
    } catch (error) {
      logger.warn?.("cloud.runner_archive_machines_failed", { sessionId, error: getErrorMessage(error) });
      return;
    }
    if (!machines || disposed || currentAccountId() !== accountId) return;
    let listed: CloudMachinesResult;
    try {
      listed = await machines.list();
    } catch (error) {
      logger.warn?.("cloud.runner_archive_list_failed", { sessionId, error: getErrorMessage(error) });
      return;
    }
    if (disposed || currentAccountId() !== accountId) return;
    if (listed.state === "not_connected" || listed.state === "access_refused") return;
    if (listed.state !== "ok") {
      logger.warn?.("cloud.runner_archive_list_failed", {
        sessionId,
        state: listed.state,
        error: listed.message ?? listed.state,
      });
      return;
    }
    const awakeTargets = listed.machines.filter(
      (box) => box.runnerChatId === sessionId && (box.state === "running" || box.state === "starting"),
    );
    for (const box of awakeTargets) {
      if (disposed || currentAccountId() !== accountId) return;
      try {
        const result = await machines.run({ action: "sleep", instanceId: box.instanceId });
        if (result.ok) {
          logger.info?.("cloud.runner_slept_on_chat_archive", { sessionId, instanceId: box.instanceId });
        } else {
          logger.warn?.("cloud.runner_archive_sleep_failed", {
            sessionId,
            instanceId: box.instanceId,
            error: result.message,
          });
        }
      } catch (error) {
        logger.warn?.("cloud.runner_archive_sleep_failed", {
          sessionId,
          instanceId: box.instanceId,
          error: getErrorMessage(error),
        });
      }
    }
  };

  return {
    /** Loads any pending deletes left from an earlier brain run and schedules a drain for the signed-in account. */
    start(): void {
      if (disposed) return;
      loadFromDisk();
      scheduleNextFlush();
    },

    /** Re-checks pending deletes after a sign-in or cloud access change. */
    kick(): void {
      if (disposed) return;
      loadFromDisk();
      scheduleNextFlush();
    },

    /** Records a deleted or archived chat and releases its borrowed computers in the background. Never throws or blocks. */
    chatEnded(event: CloudRunnerChatEndedEvent): void {
      if (disposed) return;
      const sessionId = normalizeText(event?.sessionId);
      if (!sessionId) return;
      if (event.ended === "deleted") {
        const at = now();
        pruneRecentlyDeleted(at);
        recentlyDeleted.set(sessionId, at);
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
          nextRetryAt: at,
        });
        persistToDisk();
        scheduleNextFlush();
        return;
      }
      if (event.ended === "archived") {
        const accountId = currentAccountId();
        if (!accountId) return;
        const job = sleepRunnersForArchivedChat(sessionId, accountId).catch((error) => {
          logger.warn?.("cloud.runner_archive_failed", { sessionId, error: getErrorMessage(error) });
        });
        activeArchives.add(job);
        void job.finally(() => activeArchives.delete(job));
      }
    },

    /** Cancels any pending delete for a chat that was reopened from Recently deleted or unarchived. */
    chatReopened(sessionId: string): void {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return;
      recentlyDeleted.delete(trimmed);
      loadFromDisk();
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

    /** True while a chat deleted on this machine recently is still within its cancel/settle window. */
    isChatEnded(sessionId: string): boolean {
      const trimmed = normalizeText(sessionId);
      if (!trimmed) return false;
      const at = now();
      const deletedAt = recentlyDeleted.get(trimmed);
      if (deletedAt != null) {
        if (at - deletedAt < recentlyDeletedTtlMs) return true;
        recentlyDeleted.delete(trimmed);
      }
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

export type CloudRunnerReleaser = ReturnType<typeof createCloudRunnerReleaser>;

let activeReleaser: CloudRunnerReleaser | null = null;

/** The brain registers its machine-wide releaser once (`cli.ts`); a later call replaces it. */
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
