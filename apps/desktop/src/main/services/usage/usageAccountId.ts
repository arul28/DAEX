import {
  LONG_USAGE_WINDOW_TYPES,
  WEEKLY_QUOTA_AUTO_RESUME_FLOOR_PERCENT,
  readProviderLongWindowQuota,
  type WeeklyQuotaAutoResumeGuard,
} from "../../../shared/chatAutoResume";
import type { UsageSnapshot } from "../../../shared/types/usage";
import { usageAccountId } from "../../../shared/usageAccountId";

export { localUsageAccountId, usageAccountId } from "../../../shared/usageAccountId";

/**
 * The snapshot account of one provider instance: matched by provider and
 * instance id, or by its `<provider>:<instanceId>` id (an account whose
 * `instanceId` the snapshot left out). Undefined when the snapshot has none.
 */
export function findUsageAccount<T extends { id: string; provider: string; instanceId?: string | null }>(
  accounts: readonly T[] | null | undefined,
  provider: string,
  instanceId: string,
): T | undefined {
  const id = usageAccountId({ provider, instanceId });
  return accounts?.find((candidate) =>
    candidate.provider === provider && (candidate.instanceId === instanceId || candidate.id === id));
}

/**
 * The account id for one provider instance: the snapshot's own id when the
 * account is present, else the `<provider>:<instanceId>` rule. One helper so
 * the picker and the balance service cannot join a window to the wrong login.
 */
export function usageAccountIdForInstance(args: {
  provider: string;
  instanceId: string;
  accounts?: readonly { id: string; provider: string; instanceId?: string | null }[];
}): string {
  return findUsageAccount(args.accounts, args.provider, args.instanceId)?.id
    ?? usageAccountId({ provider: args.provider, instanceId: args.instanceId });
}

export type LongWindowQuotaReading = {
  usedPercent: number;
  resetsAt: string | null;
  windowType: string;
};

/**
 * Canonical weekly/monthly quota lookup for unattended brakes across DAEX
 * (auto-resume, scheduled work, automations, CTO spawns, Codex goals, window
 * auto-start).
 *
 * - When `instanceId` is set (or `useBalanceNext` resolves a smart-balance
 *   pick), reads that account's tightest active (non-expired) long window.
 * - When no account is pinned and `pick` is `"emptiest"`, finds the account
 *   with the most headroom left (best case for multi-account setups).
 * - Otherwise reads the provider's tightest active long window.
 */
export function readAccountLongWindowQuota(
  snapshot: Pick<UsageSnapshot, "windows" | "accounts" | "balanceNext"> | null | undefined,
  args: {
    provider: string;
    /** Exact usage account id (e.g. `<provider>:<email>` for a proxy-signed-in login) when already resolved. */
    accountId?: string | null;
    instanceId?: string | null;
    /** Default account the launcher falls back to when smart balance is off or `instanceId` is stale. */
    defaultInstanceId?: string | null;
    /** Whether `instanceId` exists in the local provider-instance store; prevents valid accounts with no quota reading from falling back to the default. */
    instanceExists?: boolean | null;
    useBalanceNext?: boolean;
    pick?: "tightest" | "emptiest";
  },
  options: { nowMs?: number } = {},
): LongWindowQuotaReading | null {
  if (!snapshot?.windows?.length || !args.provider) return null;
  const nowMs = options.nowMs ?? Date.now();
  const explicitAccountId = args.accountId?.trim() || null;
  if (explicitAccountId) {
    return readProviderLongWindowQuota(snapshot, { provider: args.provider, accountId: explicitAccountId }, { nowMs });
  }
  const readForInstance = (instanceId: string): LongWindowQuotaReading | null => {
    const accountId = usageAccountIdForInstance({
      provider: args.provider,
      instanceId,
      accounts: snapshot.accounts,
    });
    return readProviderLongWindowQuota(snapshot, { provider: args.provider, accountId }, { nowMs });
  };
  const explicitInstance = args.instanceId?.trim() || null;
  const defaultInstance = args.defaultInstanceId?.trim() || null;
  if (explicitInstance) {
    const explicitReading = readForInstance(explicitInstance);
    if (explicitReading) return explicitReading;
    // A valid named account whose reading is unavailable, expired, or unlimited
    // must not inherit the default account's quota block. Only fall back when
    // the named login is confirmed absent/stale.
    const accountStillExists = args.instanceExists === true
      || (args.instanceExists !== false && Boolean(findUsageAccount(snapshot.accounts, args.provider, explicitInstance)));
    if (accountStillExists) return null;
    if (defaultInstance && defaultInstance !== explicitInstance) {
      const fallbackReading = readForInstance(defaultInstance);
      if (fallbackReading) return fallbackReading;
    }
    return null;
  }
  const balancedInstance = args.useBalanceNext
    ? snapshot.balanceNext?.find((next) => next.provider === args.provider)?.instanceId?.trim() || null
    : null;
  if (balancedInstance) {
    return readForInstance(balancedInstance);
  }
  if (defaultInstance) {
    return readForInstance(defaultInstance);
  }
  if (args.pick === "emptiest") {
    const byAccount = new Map<string, LongWindowQuotaReading>();
    for (const window of snapshot.windows) {
      if (window.provider !== args.provider || !LONG_USAGE_WINDOW_TYPES.has(window.windowType)) continue;
      if (window.unlimited || !Number.isFinite(window.percentUsed)) continue;
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
      const key = window.accountId ?? "";
      const prev = byAccount.get(key);
      if (!prev || window.percentUsed > prev.usedPercent) {
        byAccount.set(key, {
          usedPercent: window.percentUsed,
          resetsAt: window.resetsAt ?? null,
          windowType: window.windowType,
        });
      }
    }
    let emptiest: LongWindowQuotaReading | null = null;
    for (const worst of byAccount.values()) {
      if (!emptiest || worst.usedPercent < emptiest.usedPercent) emptiest = worst;
    }
    return emptiest;
  }
  return readProviderLongWindowQuota(snapshot, { provider: args.provider }, { nowMs });
}

/**
 * Evaluates the canonical weekly/monthly quota floor for an account using
 * `readAccountLongWindowQuota`. Shared by auto-resume, scheduled-work, and
 * unattended agent spawn guards so every caller agrees on account matching,
 * window types, and stale-window skipping.
 */
export function evaluateAccountWeeklyQuotaGuard(
  snapshot: Pick<UsageSnapshot, "windows" | "accounts" | "balanceNext"> | null | undefined,
  args: {
    provider: string;
    accountId?: string | null;
    instanceId?: string | null;
    defaultInstanceId?: string | null;
    instanceExists?: boolean | null;
    useBalanceNext?: boolean;
    pick?: "tightest" | "emptiest";
  },
  options: { nowMs?: number; floorPercent?: number } = {},
): WeeklyQuotaAutoResumeGuard | null {
  const reading = readAccountLongWindowQuota(snapshot, args, options);
  if (!reading) return null;
  const floor = options.floorPercent ?? WEEKLY_QUOTA_AUTO_RESUME_FLOOR_PERCENT;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - reading.usedPercent)));
  const windowLabel = reading.windowType === "monthly" ? "monthly" : "weekly";
  const block = remainingPercent <= floor;
  return {
    block,
    remainingPercent,
    windowLabel,
    ...(block ? { reason: `${windowLabel} quota at ${remainingPercent}% left` } : {}),
  };
}

/** Shared weekly-quota reader closure for desktop main and headless brain automations. */
export function createWeeklyQuotaReader(
  getSnapshot: () => Pick<UsageSnapshot, "windows" | "accounts" | "balanceNext"> | null | undefined,
  options?: {
    resolveDefaultInstanceId?: (provider: string) => string | null | undefined;
    instanceExists?: (provider: string, instanceId: string) => boolean;
  },
): (args: { provider: string; instanceId?: string | null }) => { usedPercent: number; resetsAt?: string | null } | null {
  return ({ provider, instanceId }) => {
    const defaultInstanceId = options?.resolveDefaultInstanceId?.(provider)?.trim() || null;
    const trimmed = instanceId?.trim() || "";
    const reading = readAccountLongWindowQuota(getSnapshot(), {
      provider,
      ...(trimmed
        ? {
            instanceId: trimmed,
            defaultInstanceId,
            ...(options?.instanceExists ? { instanceExists: options.instanceExists(provider, trimmed) } : {}),
          }
        : {
            useBalanceNext: true,
            defaultInstanceId,
            ...(defaultInstanceId ? {} : { pick: "emptiest" }),
          }),
    });
    return reading ? { usedPercent: reading.usedPercent, resetsAt: reading.resetsAt } : null;
  };
}
