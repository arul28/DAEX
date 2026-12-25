import type { TerminalSessionSummary } from "../../../shared/types";
import { parseIsoTimestampCached } from "../../lib/isoTimestampCache";
import type { SessionFilingBucket } from "../../lib/terminalAttention";
import {
  buildLaneFocusRows,
  summarizeLaneFocus,
  type LaneFocusRows,
  type LaneFocusRowsArgs,
  type WorkLaneFocus,
} from "./workLaneFocus";

export { parseIsoTimestampCached };

const lastActivityMsCache = new WeakMap<readonly TerminalSessionSummary[], number | null>();

/**
 * WeakMap-cached most recent activity timestamp for a lane's session array.
 * Unchanged lane arrays return in O(1) without iterating or parsing timestamps.
 */
export function lastActivityMsForSessions(
  sessions: readonly TerminalSessionSummary[] | undefined,
): number | null {
  if (!sessions || sessions.length === 0) return null;
  if (lastActivityMsCache.has(sessions)) {
    return lastActivityMsCache.get(sessions) ?? null;
  }
  let latest: number | null = null;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    const stamp = parseIsoTimestampCached(session.lastActivityAt ?? session.startedAt);
    if (Number.isNaN(stamp)) continue;
    if (latest === null || stamp > latest) latest = stamp;
  }
  lastActivityMsCache.set(sessions, latest);
  return latest;
}

type SummarizeLaneFocusArgs = Parameters<typeof summarizeLaneFocus>[0];

type CachedLaneFingerprint = {
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  laneWaiting: boolean;
  seenAtBySessionId: Readonly<Record<string, string>>;
  nestedSessionIds: ReadonlySet<string>;
  busySubagentParentIds: ReadonlySet<string> | undefined;
  nowMs: number;
  buckets: Array<SessionFilingBucket | undefined>;
  seenAt: Array<string | undefined>;
  nested: boolean[];
  busyParent: boolean[];
};

type CachedLaneFocusEntry = CachedLaneFingerprint & {
  launching: number;
  result: WorkLaneFocus;
};

type CachedLaneFocusRowsEntry = CachedLaneFingerprint & {
  result: LaneFocusRows;
};

function laneFingerprintMatches(
  cached: CachedLaneFingerprint,
  args: LaneFocusRowsArgs & { nowMs: number },
): boolean {
  if (cached.laneWaiting !== args.laneWaiting || cached.nowMs !== args.nowMs) return false;
  if (
    cached.filingBuckets === args.filingBuckets
    && cached.seenAtBySessionId === args.seenAtBySessionId
    && cached.nestedSessionIds === args.nestedSessionIds
    && cached.busySubagentParentIds === args.busySubagentParentIds
  ) {
    return true;
  }
  const sessions = args.sessions;
  for (let i = 0; i < sessions.length; i += 1) {
    const id = sessions[i]!.id;
    if (
      cached.buckets[i] !== args.filingBuckets.get(id)
      || cached.seenAt[i] !== args.seenAtBySessionId[id]
      || cached.nested[i] !== args.nestedSessionIds.has(id)
      || cached.busyParent[i] !== (args.busySubagentParentIds?.has(id) ?? false)
    ) {
      return false;
    }
  }
  cached.filingBuckets = args.filingBuckets;
  cached.seenAtBySessionId = args.seenAtBySessionId;
  cached.nestedSessionIds = args.nestedSessionIds;
  cached.busySubagentParentIds = args.busySubagentParentIds;
  return true;
}

function captureLaneFingerprint(args: LaneFocusRowsArgs & { nowMs: number }): CachedLaneFingerprint {
  const sessions = args.sessions;
  const len = sessions.length;
  const buckets = new Array<SessionFilingBucket | undefined>(len);
  const seenAt = new Array<string | undefined>(len);
  const nested = new Array<boolean>(len);
  const busyParent = new Array<boolean>(len);
  for (let i = 0; i < len; i += 1) {
    const id = sessions[i]!.id;
    buckets[i] = args.filingBuckets.get(id);
    seenAt[i] = args.seenAtBySessionId[id];
    nested[i] = args.nestedSessionIds.has(id);
    busyParent[i] = args.busySubagentParentIds?.has(id) ?? false;
  }
  return {
    filingBuckets: args.filingBuckets,
    laneWaiting: args.laneWaiting,
    seenAtBySessionId: args.seenAtBySessionId,
    nestedSessionIds: args.nestedSessionIds,
    busySubagentParentIds: args.busySubagentParentIds,
    nowMs: args.nowMs,
    buckets,
    seenAt,
    nested,
    busyParent,
  };
}

const stableFilteredRosterCache = new WeakMap<
  readonly TerminalSessionSummary[],
  readonly TerminalSessionSummary[]
>();

/**
 * Filter a lane's session roster while keeping the previous filtered array
 * reference whenever membership is unchanged, so downstream WeakMap caches
 * (`laneFocusCache`) stay warm across unrelated lane or clock updates.
 */
export function filterRosterStable(
  roster: readonly TerminalSessionSummary[],
  keep: (session: TerminalSessionSummary) => boolean,
): readonly TerminalSessionSummary[] {
  const prev = stableFilteredRosterCache.get(roster);
  if (prev) {
    let matches = true;
    let prevIndex = 0;
    for (let i = 0; i < roster.length; i += 1) {
      const session = roster[i]!;
      if (!keep(session)) continue;
      if (prevIndex >= prev.length || prev[prevIndex] !== session) {
        matches = false;
        break;
      }
      prevIndex += 1;
    }
    if (matches && prevIndex === prev.length) return prev;
  }

  let kept: TerminalSessionSummary[] | null = null;
  for (let i = 0; i < roster.length; i += 1) {
    const session = roster[i]!;
    if (keep(session)) {
      if (kept) kept.push(session);
    } else if (!kept) {
      kept = roster.slice(0, i);
    }
  }
  const result: readonly TerminalSessionSummary[] = kept ?? roster;
  stableFilteredRosterCache.set(roster, result);
  return result;
}

const laneFocusCache = new WeakMap<readonly TerminalSessionSummary[], CachedLaneFocusEntry>();
const laneFocusRowsCache = new WeakMap<readonly TerminalSessionSummary[], CachedLaneFocusRowsEntry>();

/**
 * Per-lane WeakMap cache around `buildLaneFocusRows`, keyed by the lane's
 * session-array reference. Shared by `summarizeLaneFocusCached` and
 * `countDoneAgentSessions` so Working-shelf done counts reuse the already
 * derived per-row focus states without re-running canonical state or stall
 * checks on every tick.
 */
export function laneFocusRowsCached(args: LaneFocusRowsArgs): LaneFocusRows {
  // Without an explicit clock, `buildLaneFocusRows` reads `Date.now()`; skip
  // caching so wall-clock callers never see a stale deadline.
  if (args.nowMs === undefined) return buildLaneFocusRows(args);

  const argsWithNow = args as LaneFocusRowsArgs & { nowMs: number };
  const sessions = args.sessions;
  const cached = laneFocusRowsCache.get(sessions);
  if (cached && laneFingerprintMatches(cached, argsWithNow)) {
    return cached.result;
  }

  const result = buildLaneFocusRows(args);
  laneFocusRowsCache.set(sessions, {
    ...captureLaneFingerprint(argsWithNow),
    result,
  });
  return result;
}

/**
 * Per-lane WeakMap cache around `summarizeLaneFocus`, keyed by the lane's
 * session-array reference. When one lane updates a session (invalidating the
 * pane-wide maps/sets), the other 29 untouched lanes hit the per-session
 * fingerprint check without re-running canonical state, stall, or timestamp
 * derivations.
 */
export function summarizeLaneFocusCached(args: SummarizeLaneFocusArgs): WorkLaneFocus {
  // Without an explicit clock, `summarizeLaneFocus` reads `Date.now()`; skip
  // caching so wall-clock callers never see a stale deadline.
  if (args.nowMs === undefined) return summarizeLaneFocus(args);

  const argsWithNow = args as SummarizeLaneFocusArgs & { nowMs: number };
  const sessions = args.sessions;
  const launching = args.launching ?? 0;
  const cached = laneFocusCache.get(sessions);
  if (cached && cached.launching === launching && laneFingerprintMatches(cached, argsWithNow)) {
    return cached.result;
  }

  const laneRows = args.laneRows ?? laneFocusRowsCached(args);
  const result = summarizeLaneFocus({ ...args, laneRows });
  laneFocusCache.set(sessions, {
    ...captureLaneFingerprint(argsWithNow),
    launching,
    result,
  });
  return result;
}
