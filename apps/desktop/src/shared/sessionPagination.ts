import type { ListSessionsArgs, SettledSessionCursor } from "./types/sessions";

export type SettledRecencyRow = {
  id: string;
  settledAt?: string | null;
  lastActivityAt?: string | null;
  startedAt: string;
  rescuedSubagentParent?: boolean;
  orchestrationParentSessionId?: string | null;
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

/** What a cut page keeps before the rest: each parent kept for its listed subagents, and the newest of those, or the parent would be there for none. */
function keptFirst(rows: readonly SettledRecencyRow[]): Set<string> {
  const newestChild = new Map<string, SettledRecencyRow | null>();
  for (const row of rows) if (row.rescuedSubagentParent) newestChild.set(row.id, null);
  if (newestChild.size === 0) return new Set();
  for (const row of rows) {
    const parentId = row.orchestrationParentSessionId?.trim();
    if (!parentId || !newestChild.has(parentId)) continue;
    const newest = newestChild.get(parentId);
    if (!newest || compareSettledRecencyDesc(row, newest) < 0) newestChild.set(parentId, row);
  }
  return new Set([...newestChild].flatMap(([parentId, child]) => (child ? [parentId, child.id] : [parentId])));
}

/**
 * One page out of several reads merged newest first, each already a page of
 * its own: the page rule (`resolveSessionPageLimits`) applies again.
 */
export function pageOfMergedSessions<T extends SettledRecencyRow>(
  rows: T[],
  args: Pick<ListSessionsArgs, "limit" | "settledLimit" | "settledOnly">,
): T[] {
  const { effectiveLimit, effectiveSettledLimit } = resolveSessionPageLimits(args);
  const first = keptFirst(rows);
  const byPageRight = (left: T, right: T): number => (
    (Number(first.has(right.id)) - Number(first.has(left.id))) || compareSettledRecencyDesc(left, right)
  );
  if (args.settledOnly) {
    const sorted = [...rows].sort(compareSettledRecencyDesc);
    const room = effectiveSettledLimit === null ? effectiveLimit : settledRoomFor(effectiveSettledLimit, effectiveLimit, 0);
    return room === null ? sorted : sorted.slice(0, room);
  }
  if (effectiveSettledLimit === null) {
    if (effectiveLimit === null || rows.length <= effectiveLimit) return rows;
    const kept = new Set([...rows.filter((row) => first.has(row.id)), ...rows.filter((row) => !first.has(row.id))].slice(0, effectiveLimit));
    return rows.filter((row) => kept.has(row));
  }
  const unsettled = rows.filter((row) => !row.settledAt);
  // With settledAt null on both sides, this is the order of the last activity.
  const keptUnsettled = effectiveLimit !== null && unsettled.length > effectiveLimit
    ? unsettled.sort(byPageRight).slice(0, effectiveLimit)
    : unsettled;
  const settled = rows
    .filter((row) => row.settledAt)
    .sort(byPageRight)
    .slice(0, settledRoomFor(effectiveSettledLimit, effectiveLimit, keptUnsettled.length));
  const keptIds = new Set([...keptUnsettled, ...settled].map((row) => row.id));
  return rows.filter((row) => keptIds.has(row.id));
}

export function normalizeSettledCursor(
  raw: unknown,
): SettledSessionCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const settledAt = typeof record.settledAt === "string" ? record.settledAt.trim() : "";
  const startedAt = typeof record.startedAt === "string" ? record.startedAt.trim() : "";
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!settledAt || !startedAt || !id) return null;
  const lastActivityAt = typeof record.lastActivityAt === "string" && record.lastActivityAt.trim().length > 0
    ? record.lastActivityAt.trim()
    : null;
  return { settledAt, lastActivityAt, startedAt, id };
}

export function settledCursorOfRow(row: SettledRecencyRow): SettledSessionCursor | null {
  const settledAt = typeof row.settledAt === "string" ? row.settledAt.trim() : "";
  const startedAt = typeof row.startedAt === "string" ? row.startedAt.trim() : "";
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (!settledAt || !startedAt || !id) return null;
  const lastActivityAt = typeof row.lastActivityAt === "string" && row.lastActivityAt.trim().length > 0
    ? row.lastActivityAt.trim()
    : null;
  return { settledAt, lastActivityAt, startedAt, id };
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
 * `id` tie-breaking matching SQL `settled_at desc, coalesce(last_output_at, started_at) desc, started_at desc, id desc`.
 */
export function compareSettledRecencyDesc(left: SettledRecencyRow, right: SettledRecencyRow): number {
  return compareIsoDesc(left.settledAt, right.settledAt)
    || compareIsoDesc(left.lastActivityAt ?? left.startedAt, right.lastActivityAt ?? right.startedAt)
    || compareIsoDesc(left.startedAt, right.startedAt)
    || (left.id === right.id ? 0 : left.id < right.id ? 1 : -1);
}

/** Oldest-settled / oldest-active rows first (exact inverse of {@link compareSettledRecencyDesc}). */
export function compareSettledRecencyAsc(left: SettledRecencyRow, right: SettledRecencyRow): number {
  return compareSettledRecencyDesc(right, left);
}

/**
 * Cursor of the oldest settled row in `rows`, or null when none is settled.
 * Skips rows pulled in solely as rescued subagent parents so pagination
 * continues from the true page cutoff without skipping intermediate history.
 */
export function oldestSettledSessionCursor(
  rows: readonly SettledRecencyRow[],
): SettledSessionCursor | null {
  let oldestRegular: SettledRecencyRow | null = null;
  let oldestAny: SettledRecencyRow | null = null;
  for (const row of rows) {
    if (!row.settledAt?.trim()) continue;
    if (!oldestAny || compareSettledRecencyDesc(row, oldestAny) > 0) oldestAny = row;
    if (row.rescuedSubagentParent) continue;
    if (!oldestRegular || compareSettledRecencyDesc(row, oldestRegular) > 0) oldestRegular = row;
  }
  const chosen = oldestRegular ?? oldestAny;
  return chosen ? settledCursorOfRow(chosen) : null;
}

/** True when `candidate` is strictly older than `previous` in settled recency order. */
export function isSettledCursorStrictlyOlder(
  candidate: SettledSessionCursor | null | undefined,
  previous: SettledSessionCursor | null | undefined,
): boolean {
  if (!candidate || !previous) return false;
  return compareSettledRecencyDesc(candidate, previous) > 0;
}

/**
 * Batch-merge `incoming` into `existing` (incoming wins on id collision) in
 * `startedAt desc` order with a single O((N+K) log(N+K)) sort and one
 * `Date.parse` per unique row.
 */
export function mergeSessionsByStartedAtDesc<T extends { id: string; startedAt: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  if (incoming.length === 0) return existing as T[];
  const byId = new Map<string, T>();
  for (const row of existing) byId.set(row.id, row);
  for (const row of incoming) byId.set(row.id, row);
  const decorated = Array.from(byId.values(), (row) => {
    const ms = Date.parse(row.startedAt);
    return { row, ms: Number.isFinite(ms) ? ms : -Infinity };
  });
  decorated.sort((left, right) => (
    (right.ms - left.ms)
    || (left.row.id === right.row.id ? 0 : left.row.id < right.row.id ? -1 : 1)
  ));
  return decorated.map((entry) => entry.row);
}
