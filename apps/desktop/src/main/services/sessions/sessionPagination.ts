import type { ListSessionsArgs } from "../../../shared/types";

export type SettledRecencyRow = {
  id: string;
  settledAt?: string | null;
  lastActivityAt?: string | null;
  startedAt: string;
};

export type ResolvedSessionPageLimits = {
  effectiveLimit: number | null;
  effectiveSettledLimit: number | null;
};

export function resolveSessionPageLimits(
  args: Pick<ListSessionsArgs, "limit" | "settledLimit"> = {},
): ResolvedSessionPageLimits {
  const effectiveLimit = args.limit === null ? null : typeof args.limit === "number" ? args.limit : 200;
  const effectiveSettledLimit = typeof args.settledLimit === "number"
    && Number.isFinite(args.settledLimit)
    && args.settledLimit >= 0
    ? Math.trunc(args.settledLimit)
    : null;
  return { effectiveLimit, effectiveSettledLimit };
}

export function settledRoomFor(
  settledLimit: number,
  effectiveLimit: number | null,
  unsettledCount: number,
): number {
  return effectiveLimit === null
    ? settledLimit
    : Math.min(settledLimit, Math.max(0, effectiveLimit - unsettledCount));
}

function compareIsoDesc(a: string | null | undefined, b: string | null | undefined): number {
  const aMs = a ? Date.parse(a) : Number.NaN;
  const bMs = b ? Date.parse(b) : Number.NaN;
  const aFinite = Number.isFinite(aMs);
  const bFinite = Number.isFinite(bMs);
  if (aFinite && bFinite) {
    if (aMs !== bMs) return bMs - aMs;
  } else if (aFinite !== bFinite) {
    return bFinite ? 1 : -1;
  }
  const aStr = a ?? "";
  const bStr = b ?? "";
  if (aStr === bStr) return 0;
  return aStr < bStr ? 1 : -1;
}

/**
 * Most-recently-settled / most-recently-active rows first, with deterministic
 * `id` tie-breaking. Handles null and unparseable timestamps without `NaN`.
 */
export function compareSettledRecencyDesc(left: SettledRecencyRow, right: SettledRecencyRow): number {
  return compareIsoDesc(left.settledAt, right.settledAt)
    || compareIsoDesc(left.lastActivityAt ?? left.startedAt, right.lastActivityAt ?? right.startedAt)
    || compareIsoDesc(left.startedAt, right.startedAt)
    || (left.id === right.id ? 0 : left.id < right.id ? -1 : 1);
}

/** Oldest-settled / oldest-active rows first (exact inverse of {@link compareSettledRecencyDesc}). */
export function compareSettledRecencyAsc(left: SettledRecencyRow, right: SettledRecencyRow): number {
  return compareSettledRecencyDesc(right, left);
}
