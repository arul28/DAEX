import { useEffect, useMemo, useRef } from "react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import type { SessionFilingBucket } from "../../lib/terminalAttention";
import { parentsWithAnyBusySubagents } from "../../../shared/sessionSpawnNesting";
import { workFocusQueueBuckets, type WorkFocusQueueBuckets } from "./workLaneFocus";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

/** A chat the Focus grid shows, with the machine it lives on (null = this one). */
export type WorkFocusQueueItem = {
  session: TerminalSessionSummary;
  binding: OpenProjectBinding | null;
  /** True for Needs you, missed wakes, stalled runs, and unacknowledged failures. */
  urgent: boolean;
};

function pushQueueItems(
  ids: readonly string[],
  byId: ReadonlyMap<string, TerminalSessionSummary>,
  binding: OpenProjectBinding | null,
  urgent: boolean,
  into: WorkFocusQueueItem[],
): void {
  for (const id of ids) {
    const session = byId.get(id);
    if (session) into.push({ session, binding, urgent });
  }
}

/**
 * The sidebar's half of the Focus grid: every chat the grid shows, reported up
 * to `TerminalsPage`. Urgent chats (Needs you, missed wakes, stalled runs,
 * unacknowledged failures) from every machine come first, followed by
 * unsettled Done chats from every machine, so a remote Needs you lands ahead
 * of local Done chats on page 1. A row from another machine carries its
 * binding so the tile talks to that machine; one with no open binding cannot
 * render a chat and is left out. Reported only when what a tile shows can
 * change, not on every streamed status tick. Returns how many chats are in
 * Focus.
 */
export function useWorkFocusQueueReport({
  active,
  localSessions,
  localBuckets,
  localWorkingCount,
  foreignRows,
  foldedForeignLaneIds,
  filingBucketsFor,
  foreignNesting,
  seenAtBySessionId,
  busySubagentParentIds,
  excludedSessionIds,
  excludedFromUngroupedLaneIds,
  unfoldedGroupSessionIds,
  activeLeadSessionIds,
  nowMs,
  onChange,
}: {
  active: boolean;
  localSessions: readonly TerminalSessionSummary[];
  /** Local ids partitioned into urgent and done so cross-machine urgent items sort ahead of local done items. */
  localBuckets: WorkFocusQueueBuckets;
  localWorkingCount: number;
  foreignRows: readonly {
    machineId: string;
    lane: { id: string };
    binding?: OpenProjectBinding | null;
    sessions: readonly TerminalSessionSummary[];
  }[];
  foldedForeignLaneIds: ReadonlySet<string>;
  filingBucketsFor: (sessions: readonly TerminalSessionSummary[]) => ReadonlyMap<string, SessionFilingBucket>;
  /** Each foreign lane's nesting, keyed by `machineId:laneId`. */
  foreignNesting: ReadonlyMap<string, { excludedTopLevelIds: ReadonlySet<string> }>;
  /** The leave stamps that acknowledge a failure, shared by every machine's rows. */
  seenAtBySessionId: Readonly<Record<string, string>>;
  /** Pre-computed cross-machine busy-subagent parent set (unfiltered roster). */
  busySubagentParentIds?: ReadonlySet<string>;
  /** Sessions folded intact inside a Working Workstream Group (never shown in the Focus queue). */
  excludedSessionIds?: ReadonlySet<string>;
  /** Sessions owned by a Workstream Group or the Leads shelf (never evaluated in ungrouped lane Focus passes). */
  excludedFromUngroupedLaneIds?: ReadonlySet<string>;
  /** Sessions anchored upstairs inside an unfolded Workstream Group (keep in Focus even if their lane folded). */
  unfoldedGroupSessionIds?: ReadonlySet<string>;
  /** Active Leads anchored on the top Leads shelf (keep in Focus even if an unrelated chat in their origin lane folded). */
  activeLeadSessionIds?: ReadonlySet<string>;
  nowMs: number;
  onChange?: (items: readonly WorkFocusQueueItem[], workingCount: number) => void;
}): number {
  const items = useMemo<WorkFocusQueueItem[]>(() => {
    if (!active) return [];
    const urgent: WorkFocusQueueItem[] = [];
    const done: WorkFocusQueueItem[] = [];
    const localById = new Map(localSessions.map((session) => [session.id, session] as const));
    const busyParents = busySubagentParentIds ?? parentsWithAnyBusySubagents(
      [...localSessions, ...foreignRows.flatMap((row) => row.sessions)],
      nowMs,
    );
    pushQueueItems(localBuckets.urgent, localById, null, true, urgent);
    pushQueueItems(localBuckets.done, localById, null, false, done);
    for (const row of foreignRows) {
      if (!row.binding) continue;
      const compositeLaneId = `${row.machineId}:${row.lane.id}`;
      const laneFolded = foldedForeignLaneIds.has(compositeLaneId);
      const filingBuckets = filingBucketsFor(row.sessions);
      const nestedSessionIds = foreignNesting.get(compositeLaneId)?.excludedTopLevelIds ?? EMPTY_ID_SET;
      const byId = new Map(row.sessions.map((session) => [session.id, session] as const));
      const seenRowIds = new Set<string>();
      const evaluateSlice = (slice: readonly TerminalSessionSummary[]) => {
        if (slice.length === 0) return;
        const buckets = workFocusQueueBuckets({
          sessions: slice,
          filingBuckets,
          foldedLaneIds: EMPTY_ID_SET,
          laneWaiting: () => false,
          seenAtBySessionId,
          nestedSessionIds,
          busySubagentParentIds: busyParents,
          nowMs,
        });
        const freshUrgent = buckets.urgent.filter((id) => !seenRowIds.has(id));
        for (const id of freshUrgent) seenRowIds.add(id);
        const freshDone = buckets.done.filter((id) => !seenRowIds.has(id));
        for (const id of freshDone) seenRowIds.add(id);
        pushQueueItems(freshUrgent, byId, row.binding ?? null, true, urgent);
        pushQueueItems(freshDone, byId, row.binding ?? null, false, done);
      };
      if (!laneFolded) {
        const ungroupedSessions = excludedFromUngroupedLaneIds && excludedFromUngroupedLaneIds.size > 0
          ? row.sessions.filter((s) => !excludedFromUngroupedLaneIds.has(s.id))
          : row.sessions;
        evaluateSlice(ungroupedSessions);
      }
      if (unfoldedGroupSessionIds && unfoldedGroupSessionIds.size > 0) {
        const unfoldedGroupSessions = row.sessions.filter((s) => unfoldedGroupSessionIds.has(s.id));
        evaluateSlice(unfoldedGroupSessions);
      }
      if (activeLeadSessionIds && activeLeadSessionIds.size > 0) {
        const leadSessions = row.sessions.filter((s) => activeLeadSessionIds.has(s.id));
        evaluateSlice(leadSessions);
      }
    }
    const combined = [...urgent, ...done];
    if (!excludedSessionIds || excludedSessionIds.size === 0) return combined;
    return combined.filter((item) => !excludedSessionIds.has(item.session.id));
  }, [active, activeLeadSessionIds, busySubagentParentIds, excludedFromUngroupedLaneIds, excludedSessionIds, filingBucketsFor, foldedForeignLaneIds, foreignNesting, foreignRows, localBuckets, localSessions, nowMs, seenAtBySessionId, unfoldedGroupSessionIds]);
  // Every field a tile's header reads, plus the machine it routes to and its urgency tier.
  const key = items
    .map(({ session, binding, urgent }) => [
      session.id,
      session.status,
      session.runtimeState ?? "",
      session.lastActivityAt ?? "",
      session.pendingInputItemId ?? "",
      session.title ?? "",
      session.toolType ?? "",
      session.laneId,
      session.pinned ? "1" : "",
      binding?.key ?? "",
      urgent ? "1" : "",
    ].join("|"))
    .join("\n");
  // The empty grid reports work across the same filtered machines as its tiles.
  const workingCount = useMemo(() => {
    if (!active || items.length) return 0;
    let count = localWorkingCount;
    for (const row of foreignRows) {
      const buckets = filingBucketsFor(row.sessions);
      for (const session of row.sessions) if (buckets.get(session.id) === "running") count += 1;
    }
    return count;
  }, [active, filingBucketsFor, foreignRows, items.length, localWorkingCount]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    onChangeRef.current?.(itemsRef.current, workingCount);
  }, [key, workingCount]);
  return items.length;
}
