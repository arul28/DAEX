/**
 * The other machines' live quota, held in memory for this machine's views.
 *
 * Quota belongs to the login, not the machine, so every screen shows each
 * login's freshest reading from any machine on the ADE account
 * (`poolPeerQuota`). This module holds what the peers last said and pulls it
 * again while someone is looking.
 *
 * Deliberately in memory and never stored: a quota window moves every poll, so
 * a stored copy would churn the CRR clock and reopen the self-feeding refresh
 * loop the rollup store's no-op detection exists to prevent.
 *
 * Two feeds write here: the quota-only pull below (`usage.getLiveQuota`, while
 * limits are on screen) and the live side channel of a full rollup fetch.
 */
import type { UsageSnapshot } from "../../../shared/types";
import { poolPeerQuota, type PeerLiveQuota } from "../../../shared/usageLiveQuota";
import { getErrorMessage } from "../shared/utils";

/**
 * Asks each online machine on the ADE account for its live quota only — its
 * own windows and accounts, no history. The full rollup carries every day x
 * provider x model row the machine has; the limits view refreshes far more
 * often than the stats page and needs none of that. A peer too old to answer
 * is left out.
 */
export type AccountLiveQuotaFetcher = (options: { timeoutMs: number; signal: AbortSignal }) => Promise<PeerLiveQuota[]>;

/** Floor between quota-only pulls while limits are on screen. */
const MIN_REFRESH_INTERVAL_MS = 60_000;
/**
 * A peer reading held longer than this is dropped. A machine not heard from in
 * this long may be gone; its windows also carry their own reset times, so this
 * is a backstop, not the freshness rule.
 */
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
/**
 * A peer that answered `pending` started a read it could not finish inside the
 * call (Antigravity runs agy, about 2 s per command). One forced pull this long
 * after collects it.
 */
export const PENDING_FOLLOW_UP_MS = 8_000;

type HeldQuota = PeerLiveQuota & { fetchedAtMs: number };

export function createPeerLiveQuota({
  logger,
  localMachineKey,
  timeoutMs,
  onChanged,
}: {
  logger: { warn: (message: string, meta?: Record<string, unknown>) => void };
  localMachineKey: () => string | null;
  timeoutMs: number;
  /** A peer's reading changed what this machine shows and picks. */
  onChanged: () => void;
}) {
  const byMachine = new Map<string, HeldQuota>();
  let fetcher: AccountLiveQuotaFetcher | null = null;
  let inFlight: Promise<void> | null = null;
  let lastStartedAtMs = 0;
  /** The one follow-up pull a `pending` answer scheduled; never stacked. */
  let followUpTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  // Bumped on every real change, so a cached view knows when to rebuild.
  let version = 0;
  let memo: {
    source: UsageSnapshot;
    version: number;
    /** The first moment the pooled answer could differ with nothing new arriving. */
    validUntilMs: number;
    forPicking: UsageSnapshot;
    forDisplay: UsageSnapshot;
  } | null = null;

  /**
   * Store what one machine said; true when it changes the readings. The label
   * is not part of the comparison: the rollup and the quota-only feed name a
   * renamed machine differently, and that alone must not republish.
   */
  function set(incoming: PeerLiveQuota, nowMs: number): boolean {
    if (incoming.machineKey === localMachineKey()) return false;
    const quota = withoutSpentCredits(incoming, nowMs);
    const previous = byMachine.get(quota.machineKey);
    // An older pull (e.g. a desktop push that started before the brain's own
    // pull finished) must never overwrite a fresher reading already stored.
    if (previous && nowMs < previous.fetchedAtMs) return false;
    const changed = !previous
      || JSON.stringify(previous.windows) !== JSON.stringify(quota.windows)
      || JSON.stringify(previous.accounts) !== JSON.stringify(quota.accounts);
    byMachine.set(quota.machineKey, { ...quota, fetchedAtMs: nowMs });
    if (changed) version += 1;
    return changed;
  }

  /**
   * When a spend dropped each `machineKey`/`accountId` count. A reading whose
   * pull started before then cannot bring the count back, even after a newer
   * pull answered: the rollup and the quota-only pulls run separately, so an
   * older one can finish last. An entry is kept as long as a reading is.
   */
  const spentAtMs = new Map<string, number>();
  const spentKey = (machineKey: string, accountId: string) => `${machineKey}\u0000${accountId}`;

  function withoutSpentCredits(quota: PeerLiveQuota, startedAtMs: number): PeerLiveQuota {
    const held = byMachine.get(quota.machineKey);
    let stripped = false;
    const accounts = quota.accounts.map((account) => {
      const key = spentKey(quota.machineKey, account.id);
      const spentAt = spentAtMs.get(key);
      if (spentAt === undefined || startedAtMs > spentAt || !account.resetCredits) return account;
      stripped = true;
      const { resetCredits: _spent, ...rest } = account;
      // Keep a count that a pull after the spend already brought.
      const current = held && held.fetchedAtMs > spentAt
        ? held.accounts.find((entry) => entry.id === account.id)?.resetCredits
        : undefined;
      return current ? { ...rest, resetCredits: current } : rest;
    });
    return stripped ? { ...quota, accounts } : quota;
  }

  /**
   * Drop the reset count one machine reported for one account, after a spend
   * there. The next pull brings the new count; until then the row offers
   * nothing, so a second click cannot claim a second credit.
   */
  function forgetResetCredits(machineKey: string, accountId: string): void {
    // A pull already in flight read the count before the spend.
    const nowMs = Date.now();
    for (const [key, atMs] of spentAtMs) if (nowMs - atMs > MAX_AGE_MS) spentAtMs.delete(key);
    spentAtMs.set(spentKey(machineKey, accountId), nowMs);
    const held = byMachine.get(machineKey);
    if (!held?.accounts.some((account) => account.id === accountId && account.resetCredits)) return;
    byMachine.set(machineKey, {
      ...held,
      accounts: held.accounts.map((account) => {
        if (account.id !== accountId) return account;
        const { resetCredits: _spent, ...rest } = account;
        return rest;
      }),
    });
    version += 1;
    onChanged();
  }

  function get(machineKey: string): PeerLiveQuota | undefined {
    return byMachine.get(machineKey);
  }

  /**
   * When the pooled answer next changes on its own: a window (local or a
   * peer's) passes its reset, which flips who has the usable reading, or a
   * held peer ages out.
   */
  function nextChangeAtMs(snapshot: UsageSnapshot, held: readonly HeldQuota[], nowMs: number): number {
    let next = Number.POSITIVE_INFINITY;
    const consider = (atMs: number): void => {
      if (Number.isFinite(atMs) && atMs > nowMs && atMs < next) next = atMs;
    };
    for (const window of snapshot.windows) consider(Date.parse(window.resetsAt));
    for (const quota of held) {
      consider(quota.fetchedAtMs + MAX_AGE_MS);
      for (const window of quota.windows) consider(Date.parse(window.resetsAt));
    }
    return next;
  }

  /**
   * `snapshot` pooled with the peers. Built once per (snapshot, peer readings)
   * pair and kept until the answer could change on its own, so every read of
   * one published snapshot returns the same view — a view rebuilt per read
   * would change under an unchanged revision — without serving a window past
   * its reset.
   */
  function views(snapshot: UsageSnapshot): { forPicking: UsageSnapshot; forDisplay: UsageSnapshot } {
    if (byMachine.size === 0) return { forPicking: snapshot, forDisplay: snapshot };
    const nowMs = Date.now();
    if (memo && memo.source === snapshot && memo.version === version && nowMs < memo.validUntilMs) return memo;
    const held = [...byMachine.values()].filter((quota) => nowMs - quota.fetchedAtMs < MAX_AGE_MS);
    const pooled = poolPeerQuota(snapshot, held, nowMs);
    memo = { source: snapshot, version, validUntilMs: nextChangeAtMs(snapshot, held, nowMs), ...pooled };
    return pooled;
  }

  const MAX_PENDING_FOLLOW_UPS = 3;

  /**
   * Pull every reachable machine's live quota in the background. Never awaited
   * by a read: the current view returns at once and a change lands through
   * `onChanged`.
   */
  function scheduleFollowUp(nextFollowUpCount: number): void {
    if (followUpTimer || disposed || nextFollowUpCount > MAX_PENDING_FOLLOW_UPS) return;
    followUpTimer = setTimeout(() => {
      followUpTimer = null;
      refresh({ force: true, followUpCount: nextFollowUpCount });
    }, PENDING_FOLLOW_UP_MS);
    followUpTimer.unref?.();
  }

  function refresh({ force = false, followUpCount = 0 }: { force?: boolean; followUpCount?: number } = {}): void {
    if (!fetcher || inFlight || disposed) return;
    const startedAtMs = Date.now();
    if (!force && startedAtMs - lastStartedAtMs < MIN_REFRESH_INTERVAL_MS) return;
    lastStartedAtMs = startedAtMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    inFlight = fetcher({ timeoutMs, signal: controller.signal })
      .then((results) => {
        let changed = false;
        let pending = false;
        for (const result of results) {
          if (set(result, startedAtMs)) changed = true;
          if (result.pending?.length) pending = true;
        }
        if (changed) onChanged();
        if (pending) scheduleFollowUp(followUpCount + 1);
      })
      .catch((error) => {
        logger.warn("usage.account.live_quota_refresh_failed", { error: getErrorMessage(error) });
      })
      .finally(() => {
        clearTimeout(timer);
        inFlight = null;
      });
  }

  /**
   * A pull whose answer the caller waits for, after any pull already in
   * flight: that one started before the change the caller needs to see.
   */
  async function refreshNow(): Promise<void> {
    if (inFlight) await inFlight;
    refresh({ force: true });
    if (inFlight) await inFlight;
  }

  return {
    set,
    get,
    views,
    refresh,
    refreshNow,
    forgetResetCredits,
    setFetcher: (next: AccountLiveQuotaFetcher | null): void => {
      fetcher = next;
    },
    dispose(): void {
      disposed = true;
      if (followUpTimer) clearTimeout(followUpTimer);
      followUpTimer = null;
    },
  };
}

export type PeerLiveQuotaStore = ReturnType<typeof createPeerLiveQuota>;
