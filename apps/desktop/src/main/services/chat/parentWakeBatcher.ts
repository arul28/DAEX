import type { AgentChatSpawnCompletion } from "../../../shared/types";

/** Error message used when a parent session is deleted while child wakes are held or in flight. */
export const PARENT_SESSION_DELETED_MESSAGE = "Parent session was deleted.";

/** Longest an idle parent waits for sibling subagents before its wake goes anyway. */
export const PARENT_WAKE_BATCH_HOLD_MS = 15_000;
/** The same for a DAEX Lead: long enough for a wave of children to land as one wake. */
export const LEAD_WAKE_BATCH_HOLD_MS = 12_000;
/**
 * How often a result held for a parent's running turn looks again. The turn's
 * end asks at once (`parentTurnEnded`); this covers a turn that ends without
 * saying so, or a runtime still busy at that moment.
 */
export const PARENT_BUSY_RECHECK_MS = 1_000;
/** The longest a batch waits for more of a wave (`gatherMsFor`), however many keep coming. */
const PARENT_WAKE_GATHER_MAX_MS = 60_000;

/** One child's report in a wake. */
export type ParentWakeReport = {
  childSessionId: string;
  wakeText: string;
  spawnCompletion: AgentChatSpawnCompletion;
};

type WakeWaiter = {
  resolve: (delivered: boolean) => void;
  reject: (error: unknown) => void;
};

type PendingEntry = ParentWakeReport & {
  waiters: WakeWaiter[];
};

type PendingBatch = {
  entries: PendingEntry[];
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  /** When the batch may go without the siblings still running. */
  dueAt: number;
  /** The batch stays open until then for more of the same wave. */
  gatherUntil: number;
};

const nonEmptyTurnId = (completion: AgentChatSpawnCompletion): string | null => {
  const turnId = completion.childTurnId?.trim();
  return turnId && turnId.length > 0 ? turnId : null;
};

/** Stable per-turn identity key when a child turn id is known; null otherwise. */
const turnIdentityKey = (childSessionId: string, spawnCompletion: AgentChatSpawnCompletion): string | null => {
  const turnId = nonEmptyTurnId(spawnCompletion);
  return turnId ? `${childSessionId}\u0000${turnId}` : null;
};

/** The same child turn already queued in a held batch (only when the turn id is known). */
const sameHeldTurn = (
  entry: ParentWakeReport,
  childSessionId: string,
  spawnCompletion: AgentChatSpawnCompletion,
): boolean => {
  const turnId = nonEmptyTurnId(spawnCompletion);
  return turnId !== null
    && entry.childSessionId === childSessionId
    && nonEmptyTurnId(entry.spawnCompletion) === turnId;
};

const MAX_REMEMBERED_TURN_KEYS = 512;

function rememberKey(map: Map<string, Set<string>>, parentSessionId: string, key: string): void {
  let set = map.get(parentSessionId);
  if (!set) {
    set = new Set<string>();
    map.set(parentSessionId, set);
  }
  set.delete(key);
  set.add(key);
  if (set.size > MAX_REMEMBERED_TURN_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * Child completions waiting to wake an idle parent together. A parent that is
 * mid-turn takes each result inline as it lands, at no extra cost; an idle
 * parent would otherwise start one full turn per finished child, so results
 * from siblings that finish close together share one wake. A batch flushes as
 * soon as no sibling subagent of that parent is still running, or after
 * `holdMs`. Each `wake` promise settles with its batch's delivery, so the
 * caller's retry and failure paths stay per child.
 *
 * A parent that takes no result mid-turn (`holdsWhileBusy`, a DAEX Lead)
 * instead gets everything that landed during its turn as one wake after it, so
 * a report never cuts the reply it is writing.
 */
export function createParentWakeBatcher(deps: {
  /** True while the parent is mid-turn (it then takes the result inline). */
  isParentBusy: (parentSessionId: string) => boolean;
  /** True for a parent whose running turn must not be joined: its results wait for the turn's end. */
  holdsWhileBusy?: (parentSessionId: string) => boolean;
  /** True while another subagent of the parent is still running. */
  hasRunningSibling: (parentSessionId: string, exceptChildId: string) => boolean;
  /** Send one wake carrying `text`, anchored on the lead child's completion. `reports`: what it joins. */
  deliverWake: (
    parentSessionId: string,
    text: string,
    lead: AgentChatSpawnCompletion,
    reports: readonly ParentWakeReport[],
  ) => Promise<void>;
  /** Write a batched (non-lead) child's own completion row after its wake landed. */
  recordBatchedCompletion: (parentSessionId: string, completion: AgentChatSpawnCompletion) => void;
  onDelivered: (event: { parentSessionId: string; completions: number; heldMs: number; joinedLiveTurn: boolean }) => void;
  /** A batched child's row could not be written after its wake landed. */
  onRecordFailed?: (event: { parentSessionId: string; childSessionId: string; error: unknown }) => void;
  holdMs?: number;
  /** Optional per-parent/completion burst debounce override (0 flushes immediately). */
  holdMsForParent?: (parentSessionId: string, spawnCompletion: AgentChatSpawnCompletion) => number;
  /** How long an idle parent's batch stays open after this result, for results that come in a wave. */
  gatherMsFor?: (parentSessionId: string, spawnCompletion: AgentChatSpawnCompletion) => number;
}) {
  const holdMs = deps.holdMs ?? PARENT_WAKE_BATCH_HOLD_MS;
  const pending = new Map<string, PendingBatch>();
  /**
   * Parents the person stopped, mapped to the `(childSessionId, childTurnId)`
   * keys already seen before Stop. A present key means "stopped"; retries of
   * pre-Stop turns stay held instead of restarting the stopped parent, while
   * any genuinely new child turn clears Stop and flushes the batch.
   */
  const stoppedParents = new Map<string, Set<string>>();
  /** Bounded recent `(childSessionId, childTurnId)` keys seen per parent. */
  const recentTurnKeys = new Map<string, Set<string>>();
  /** Unresolved failed wake turn keys pinned until delivered or parent cleared, so old outbox retries are never evicted before Stop. */
  const failedTurnKeys = new Map<string, Set<string>>();
  /** Parents a wake is on its way to: its turn is about to start, though the parent does not read busy yet. */
  const delivering = new Set<string>();

  const clearFailedKeys = (parentSessionId: string, entries: readonly ParentWakeReport[]): void => {
    const failed = failedTurnKeys.get(parentSessionId);
    if (!failed) return;
    for (const entry of entries) {
      const key = turnIdentityKey(entry.childSessionId, entry.spawnCompletion);
      if (key) failed.delete(key);
    }
    if (failed.size === 0) failedTurnKeys.delete(parentSessionId);
  };

  const recordFailedKeys = (parentSessionId: string, entries: readonly ParentWakeReport[]): void => {
    let failed = failedTurnKeys.get(parentSessionId);
    for (const entry of entries) {
      const key = turnIdentityKey(entry.childSessionId, entry.spawnCompletion);
      if (!key) continue;
      if (!failed) {
        failed = new Set<string>();
        failedTurnKeys.set(parentSessionId, failed);
      }
      failed.add(key);
    }
  };

  async function flush(parentSessionId: string): Promise<void> {
    const batch = pending.get(parentSessionId);
    if (!batch) return;
    pending.delete(parentSessionId);
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = null;
    const [lead, ...rest] = batch.entries;
    if (!lead) return;
    delivering.add(parentSessionId);
    try {
      const text = rest.length
        ? [`${batch.entries.length} of your subagents finished:`, ...batch.entries.map((entry) => entry.wakeText)].join("\n\n")
        : lead.wakeText;
      await deps.deliverWake(parentSessionId, text, lead.spawnCompletion, batch.entries);
      clearFailedKeys(parentSessionId, batch.entries);
      // Written only once the wake landed: each row is also that child's
      // delivery dedupe anchor, so a failed wake must leave them undelivered.
      for (const entry of rest) {
        // The wake already landed; a failed row write must not reject the
        // batch, or every child's retry would wake the parent again.
        try {
          deps.recordBatchedCompletion(parentSessionId, entry.spawnCompletion);
        } catch (error) {
          deps.onRecordFailed?.({ parentSessionId, childSessionId: entry.childSessionId, error });
        }
      }
      try {
        deps.onDelivered({
          parentSessionId,
          completions: batch.entries.length,
          heldMs: Date.now() - batch.startedAt,
          joinedLiveTurn: false,
        });
      } catch {
        // Telemetry only; the wake already landed.
      }
      for (const entry of batch.entries) {
        for (const waiter of entry.waiters) waiter.resolve(true);
      }
    } catch (error) {
      recordFailedKeys(parentSessionId, batch.entries);
      for (const entry of batch.entries) {
        for (const waiter of entry.waiters) waiter.reject(error);
      }
    } finally {
      delivering.delete(parentSessionId);
    }
  }

  /** Sends the batch if it may go now, else arms the one timer that asks again. */
  function pump(parentSessionId: string): void {
    const batch = pending.get(parentSessionId);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = null;
    if (stoppedParents.has(parentSessionId)) return;
    const busy = deps.isParentBusy(parentSessionId);
    const held = (busy || delivering.has(parentSessionId)) && deps.holdsWhileBusy?.(parentSessionId) === true;
    const waitMs = held ? PARENT_BUSY_RECHECK_MS : busy ? 0 : Math.max(batch.dueAt, batch.gatherUntil) - Date.now();
    if (waitMs <= 0) {
      void flush(parentSessionId);
      return;
    }
    batch.timer = setTimeout(() => pump(parentSessionId), waitMs);
    batch.timer.unref?.();
  }

  return {
    /**
     * False when withdrawn before delivery. Errors still reject for retry.
     * `onHeld` is called at once when the result has to wait here, so a caller
     * that keeps its own durable copy need not wait out the parent's turn.
     */
    wake(
      parentSessionId: string,
      childSessionId: string,
      wakeText: string,
      spawnCompletion: AgentChatSpawnCompletion,
      options?: { onHeld?: () => void },
    ): Promise<boolean> {
      const existing = pending.get(parentSessionId);
      const stoppedKeys = stoppedParents.get(parentSessionId);
      const turnKey = turnIdentityKey(childSessionId, spawnCompletion);
      const isKnownPreStopTurn = Boolean(turnKey && stoppedKeys?.has(turnKey));
      if (turnKey) rememberKey(recentTurnKeys, parentSessionId, turnKey);
      if (!existing && !isKnownPreStopTurn
        && deps.isParentBusy(parentSessionId) && deps.holdsWhileBusy?.(parentSessionId) !== true) {
        stoppedParents.delete(parentSessionId);
        const singleReport: ParentWakeReport = { childSessionId, wakeText, spawnCompletion };
        return deps.deliverWake(parentSessionId, wakeText, spawnCompletion, [singleReport]).then(() => {
          clearFailedKeys(parentSessionId, [singleReport]);
          try {
            deps.onDelivered({ parentSessionId, completions: 1, heldMs: 0, joinedLiveTurn: true });
          } catch {
            // Telemetry only; rejecting here would make the caller wake the parent again.
          }
          return true;
        }, (error) => {
          recordFailedKeys(parentSessionId, [singleReport]);
          throw error;
        });
      }
      return new Promise<boolean>((resolve, reject) => {
        const waiter: WakeWaiter = { resolve, reject };
        const now = Date.now();
        const matchedEntry = existing
          ? existing.entries.find((entry) => sameHeldTurn(entry, childSessionId, spawnCompletion))
          : undefined;
        // A retry or duplicate of what was already held (or previously seen before
        // Stop) must never clear Stop and restart the Lead.
        const keepStopped = stoppedKeys !== undefined && (isKnownPreStopTurn || matchedEntry !== undefined);
        if (existing && matchedEntry) {
          matchedEntry.waiters.push(waiter);
          if (!keepStopped) stoppedParents.delete(parentSessionId);
          pump(parentSessionId);
          if (pending.get(parentSessionId) === existing) options?.onHeld?.();
          return;
        }
        const batch: PendingBatch = existing
          ?? { entries: [], timer: null, startedAt: now, dueAt: Number.POSITIVE_INFINITY, gatherUntil: 0 };
        if (!keepStopped) stoppedParents.delete(parentSessionId);
        batch.entries.push({ childSessionId, wakeText, spawnCompletion, waiters: [waiter] });
        pending.set(parentSessionId, batch);
        // A 0 ms hold (a failed, blocked or alerting child of a Lead) and the
        // last running sibling both mean there is nothing left to wait for.
        const entryHoldMs = deps.hasRunningSibling(parentSessionId, childSessionId)
          ? deps.holdMsForParent?.(parentSessionId, spawnCompletion) ?? holdMs
          : 0;
        batch.dueAt = Math.min(batch.dueAt, now + entryHoldMs);
        const gatherMs = deps.gatherMsFor?.(parentSessionId, spawnCompletion) ?? 0;
        if (gatherMs > 0) batch.gatherUntil = Math.min(now + gatherMs, batch.startedAt + PARENT_WAKE_GATHER_MAX_MS);
        pump(parentSessionId);
        if (pending.get(parentSessionId) === batch) options?.onHeld?.();
      });
    },
    /**
     * The parent's turn ended. Results held for it go now, or once their
     * siblings had their time. After a Stop they wait: a wake at once would
     * restart the work the person just stopped.
     */
    parentTurnEnded(parentSessionId: string, options?: { stopped?: boolean }): void {
      const stopped = options?.stopped === true;
      if (stopped) {
        const snapshot = new Set<string>(recentTurnKeys.get(parentSessionId));
        for (const key of failedTurnKeys.get(parentSessionId) ?? []) snapshot.add(key);
        const openBatch = pending.get(parentSessionId);
        if (openBatch) {
          for (const entry of openBatch.entries) {
            const key = turnIdentityKey(entry.childSessionId, entry.spawnCompletion);
            if (key) snapshot.add(key);
          }
        }
        stoppedParents.set(parentSessionId, snapshot);
      } else {
        stoppedParents.delete(parentSessionId);
      }
      const batch = pending.get(parentSessionId);
      if (!batch) return;
      if (!stopped && !deps.hasRunningSibling(parentSessionId, "")) batch.dueAt = Date.now();
      pump(parentSessionId);
    },
    /** The person started a new turn: Stop no longer holds reports back, and their turn's end lets them go. */
    parentHumanTurnStarted(parentSessionId: string): void {
      stoppedParents.delete(parentSessionId);
      const batch = pending.get(parentSessionId);
      if (!batch) return;
      // Do not splice into the running turn. For a Lead this only re-arms the
      // busy recheck (also recovering a turn end nobody reports); otherwise
      // the turn's end (`parentTurnEnded`) pumps.
      if (deps.isParentBusy(parentSessionId) && deps.holdsWhileBusy?.(parentSessionId) === true) {
        pump(parentSessionId);
      }
    },
    /** A takeover retires this child's pending wake without retrying it or losing siblings. */
    withdraw(parentSessionId: string, childSessionId: string): void {
      const batch = pending.get(parentSessionId);
      if (!batch) return;
      batch.entries = batch.entries.filter((entry) => {
        if (entry.childSessionId !== childSessionId) return true;
        for (const waiter of entry.waiters) waiter.resolve(false);
        return false;
      });
      if (!batch.entries.length) {
        if (batch.timer) clearTimeout(batch.timer);
        batch.timer = null;
        pending.delete(parentSessionId);
      }
    },
    /** The parent session is gone: cancel its pending timer and reject held wakes immediately. */
    forgetParent(parentSessionId: string): void {
      stoppedParents.delete(parentSessionId);
      recentTurnKeys.delete(parentSessionId);
      failedTurnKeys.delete(parentSessionId);
      const batch = pending.get(parentSessionId);
      if (!batch) return;
      pending.delete(parentSessionId);
      if (batch.timer) clearTimeout(batch.timer);
      const error = new Error(PARENT_SESSION_DELETED_MESSAGE);
      for (const entry of batch.entries) {
        for (const waiter of entry.waiters) waiter.reject(error);
      }
    },
    /** Drop every held batch; each child's delivery fails through its normal path. */
    dispose(): void {
      stoppedParents.clear();
      recentTurnKeys.clear();
      failedTurnKeys.clear();
      for (const [parentSessionId, batch] of pending) {
        if (batch.timer) clearTimeout(batch.timer);
        for (const entry of batch.entries) {
          for (const waiter of entry.waiters) waiter.reject(new Error("Chat service is shutting down."));
        }
        pending.delete(parentSessionId);
      }
    },
  };
}
