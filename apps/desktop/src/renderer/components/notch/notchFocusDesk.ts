import type { TerminalSessionSummary } from "../../../shared/types";
import { isHiddenFromWork } from "../../../shared/types/sessions";
import type { NotchEventKind } from "../../../shared/notch";
import {
  buildWorkNesting,
  indexNestedSubagents,
  parentsWithAnyBusySubagents,
  type WorkNesting,
} from "../../../shared/sessionSpawnNesting";
import {
  canonicalInputFromSummary,
  effectiveSessionFilingBuckets,
  filesAsSettled,
  sessionCanonicalUiState,
  sessionFilingBucket,
  type SessionFilingBucket,
} from "../../lib/terminalAttention";
import { resolveEffectiveLead } from "../leads/leadApi";
import {
  appendFocusQueueSlices,
  collectNestedOwnedByRoots,
  collectOwnedOutsideLaneIds,
  collectWorkGroupFocus,
  isVisibleEffectiveLead,
  mergeNestedChildToRootParentMaps,
  resolveNestedRootParentId,
  selectFocusQueueSlices,
  summarizeLaneFocus,
  workFocusQueueBuckets,
  type WorkGroupFocusResult,
} from "../terminals/workLaneFocus";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function unionSets(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  if (a.size === 0) return b;
  if (b.size === 0) return a;
  const merged = new Set<string>(a);
  for (const id of b) merged.add(id);
  return merged;
}

/**
 * Focus's top area for one machine, by Focus's own rules (`workLaneFocus`),
 * over the same rows Work lists. `atRest` is the same area with no lane or
 * Workstream Group folded (and always a superset of `desk`): a chat that rests
 * in a busy lane or group is not on the desk yet, but it has not started
 * anything new either.
 *
 * The Notch desk always applies Focus folding rules regardless of the sidebar's
 * `workFoldBusyLanes` toggle so background peeks never fire for work Focus
 * would keep folded.
 *
 * Mirrors the sidebar's 3-slice Focus queue derivation (`SessionListPane`):
 * 1. Ungrouped non-owned sessions gated by `foldedLaneIds` (computed with
 *    `collectOwnedOutsideLaneIds` so active Leads and Workstream Group members
 *    do not fold their ungrouped lanes).
 * 2. Unfolded Workstream Group members (plus nested subagents/attached shells)
 *    with lane folding bypassed, while busy Workstream Groups without hold-outs
 *    or pinned lanes fold cleanly via `collectWorkGroupFocus` / `workGroupFolds`
 *    (optionally precomputed across all online machines via `groupFocus`).
 * 3. Active Leads (plus nested subagents/attached shells) with lane folding
 *    bypassed so unrelated busy work in a Lead's origin lane never swallows
 *    the Lead's or its children's notifications.
 */
export function focusDesk(args: {
  sessions: readonly TerminalSessionSummary[];
  isPinned: (laneId: string) => boolean;
  seenAtBySessionId: Readonly<Record<string, string>>;
  /** Launches with no chat row yet, per lane. */
  launching: ReadonlyMap<string, number>;
  nowMs: number;
  /**
   * Cross-machine session map (all online machines' rosters by id), forwarded
   * to `buildWorkNesting` and `collectOwnedOutsideLaneIds` so
   * `remote:<device>:<chat>` Lead and Workstream Group parents resolve across
   * machines. May be partial (remote entries only); local `sessions` are merged
   * in when absent. Defaults to `args.sessions` only.
   */
  parentSessions?: ReadonlyMap<string, TerminalSessionSummary>;
  /**
   * Cross-machine busy-subagent parent set (`parentsWithAnyBusySubagents` over
   * all online machines' rosters). Defaults to computing from `args.sessions`.
   */
  busySubagentParentIds?: ReadonlySet<string>;
  /**
   * Cross-machine Workstream Group focus results (`collectWorkGroupFocus` over
   * all online machines' rosters). Preserving `unfoldedSessionIds`,
   * `foldedSessionIds`, and `allSessionIds` lets remote attached shells
   * (`remote:<device>:<chat>`) match their owning Workstream Group root on
   * another machine without losing alerts when that parent is quiet or nested.
   * When omitted, group folding is computed locally from `args.sessions`.
   */
  groupFocus?: Pick<WorkGroupFocusResult, "unfoldedSessionIds" | "foldedSessionIds" | "allSessionIds">;
  /** Optional precomputed per-roster filing buckets (e.g. from `NotchDeskFeed`). */
  filingBuckets?: ReadonlyMap<string, SessionFilingBucket>;
  /** Optional precomputed per-roster nesting (e.g. from `NotchDeskFeed`). */
  nesting?: WorkNesting<TerminalSessionSummary>;
  /** Optional merged `nestedChildToRootParentId` across all online machines (e.g. from `NotchDeskFeed`). */
  crossRosterNestedToRoot?: ReadonlyMap<string, string>;
  /** Optional precomputed cross-machine active Lead ids (e.g. from `NotchDeskFeed`). */
  activeLeadIds?: ReadonlySet<string>;
}): { desk: ReadonlySet<string>; atRest: ReadonlySet<string> } {
  const { sessions, seenAtBySessionId, nowMs, parentSessions, crossRosterNestedToRoot } = args;
  const isLead = (session: TerminalSessionSummary): boolean => Boolean(resolveEffectiveLead(session.id, session.lead));
  const filingBuckets = args.filingBuckets ?? effectiveSessionFilingBuckets(sessions, nowMs, isLead);
  const nesting = args.nesting ?? buildWorkNesting(sessions, {
    nowMs,
    parentSessions,
    isLead,
  });
  const nestedSessionIds = nesting.excludedTopLevelIds;
  const busySubagentParentIds = args.busySubagentParentIds ?? parentsWithAnyBusySubagents(sessions, nowMs);
  const byLane = new Map<string, TerminalSessionSummary[]>();
  const sessionById = new Map<string, TerminalSessionSummary>();
  const computedActiveLeadIds = args.activeLeadIds ? null : new Set<string>();
  for (const session of sessions) {
    const lane = byLane.get(session.laneId);
    if (lane) lane.push(session);
    else byLane.set(session.laneId, [session]);
    sessionById.set(session.id, session);
    if (!computedActiveLeadIds) continue;
    const bucket = filingBuckets.get(session.id);
    if (session.archivedAt || isHiddenFromWork(session) || bucket === "snoozed" || filesAsSettled(bucket, session)) continue;
    if (isLead(session)) computedActiveLeadIds.add(session.id);
  }
  let lookupSessionById: ReadonlyMap<string, TerminalSessionSummary> = sessionById;
  if (parentSessions && parentSessions.size > 0) {
    const allLocalPresent = sessions.every((session) => parentSessions.get(session.id) === session);
    if (allLocalPresent) {
      lookupSessionById = parentSessions;
    } else {
      const merged = new Map<string, TerminalSessionSummary>(parentSessions);
      for (const [id, session] of sessionById) merged.set(id, session);
      lookupSessionById = merged;
    }
  }
  if (computedActiveLeadIds && parentSessions && parentSessions.size > 0) {
    for (const remoteParent of parentSessions.values()) {
      if (sessionById.has(remoteParent.id) || remoteParent.archivedAt || isHiddenFromWork(remoteParent) || !isLead(remoteParent)) continue;
      const remoteBucket = sessionFilingBucket(remoteParent, nowMs);
      if (remoteBucket === "snoozed" || filesAsSettled(remoteBucket, remoteParent)) continue;
      computedActiveLeadIds.add(remoteParent.id);
    }
  }
  const activeLeadIds: ReadonlySet<string> = args.activeLeadIds ?? computedActiveLeadIds ?? EMPTY_ID_SET;

  // Standalone callers that supply `parentSessions` without a precomputed
  // `crossRosterNestedToRoot` build the remote half once via the real
  // `indexNestedSubagents` so flattening never drifts from `buildWorkNesting`.
  let effectiveCrossRosterNestedToRoot = crossRosterNestedToRoot;
  if (!effectiveCrossRosterNestedToRoot && parentSessions && parentSessions.size > 0) {
    const remoteParents: TerminalSessionSummary[] = [];
    for (const remote of parentSessions.values()) {
      if (!sessionById.has(remote.id)) remoteParents.push(remote);
    }
    if (remoteParents.length > 0) {
      const remoteIndex = indexNestedSubagents(remoteParents, {
        nowMs,
        parentSessions: lookupSessionById,
        isLead,
      });
      effectiveCrossRosterNestedToRoot = mergeNestedChildToRootParentMaps([
        nesting,
        remoteIndex,
      ]);
    }
  }

  const stopAtAnyVisibleLead = (id: string): boolean =>
    isVisibleEffectiveLead(lookupSessionById.get(id), isLead);

  const groupFocus = args.groupFocus ?? collectWorkGroupFocus({
    rosters: [{ sessions, filingBuckets, isLanePinned: args.isPinned, nesting }],
    activeLeadIds,
    seenAtBySessionId,
    busySubagentParentIds,
    crossRosterNestedToRoot: effectiveCrossRosterNestedToRoot,
    sessionById: lookupSessionById,
    isLead,
    nowMs,
  });
  let unfoldedGroupRootIds = groupFocus.unfoldedSessionIds;
  let allGroupRootIds = groupFocus.allSessionIds;
  if (!args.groupFocus && parentSessions && parentSessions.size > 0 && nestedSessionIds.size > 0) {
    // Standalone callers that supply `parentSessions` without cross-machine
    // `groupFocus` still need live remote Workstream Group parents recognized;
    // without remote group fold state, optimistically treat those remote roots
    // as unfolded.
    let remoteUnfolded: Set<string> | null = null;
    let remoteAll: Set<string> | null = null;
    for (const session of sessions) {
      if (!nestedSessionIds.has(session.id) || nesting.nestedChildToRootParentId.has(session.id)) continue;
      const rootParentId = resolveNestedRootParentId({
        session,
        nestedToRoot: nesting.nestedChildToRootParentId,
        crossRosterNestedToRoot: effectiveCrossRosterNestedToRoot,
        stopAtIds: activeLeadIds,
        shouldStopAt: stopAtAnyVisibleLead,
      });
      if (!rootParentId || sessionById.has(rootParentId) || activeLeadIds.has(rootParentId)) continue;
      if (allGroupRootIds.has(rootParentId) || remoteAll?.has(rootParentId)) continue;
      const remoteParent = parentSessions.get(rootParentId);
      if (!remoteParent?.workGroup || remoteParent.archivedAt || isHiddenFromWork(remoteParent)) continue;
      const remoteBucket = sessionFilingBucket(remoteParent, nowMs);
      if (remoteBucket === "snoozed" || filesAsSettled(remoteBucket, remoteParent)) continue;
      remoteUnfolded ??= new Set(unfoldedGroupRootIds);
      remoteAll ??= new Set(allGroupRootIds);
      remoteUnfolded.add(remoteParent.id);
      remoteAll.add(remoteParent.id);
    }
    if (remoteUnfolded && remoteAll) {
      unfoldedGroupRootIds = remoteUnfolded;
      allGroupRootIds = remoteAll;
    }
  }

  const ownedOutsideLaneIds = new Set<string>();
  collectOwnedOutsideLaneIds({
    sessions,
    nesting,
    crossRosterNestedToRoot: effectiveCrossRosterNestedToRoot,
    activeLeadIds,
    sessionById: lookupSessionById,
    isLead,
    into: ownedOutsideLaneIds,
  });
  const focusOwnedOutsideLaneIds = new Set<string>();
  collectOwnedOutsideLaneIds({
    sessions,
    nesting,
    crossRosterNestedToRoot: effectiveCrossRosterNestedToRoot,
    activeLeadIds,
    sessionById: lookupSessionById,
    isLead,
    liveGroupRootIds: allGroupRootIds,
    into: focusOwnedOutsideLaneIds,
  });
  const shared = { filingBuckets, seenAtBySessionId, nestedSessionIds, busySubagentParentIds, nowMs };
  const foldedLaneIds = new Set<string>();
  for (const [laneId, lane] of byLane) {
    if (args.isPinned(laneId)) continue;
    // Active Leads and Workstream Group members (plus what is filed under them)
    // are drawn outside this ungrouped lane, so they do not decide its fold.
    const focusRoster = ownedOutsideLaneIds.size > 0
      ? lane.filter((session) => !ownedOutsideLaneIds.has(session.id))
      : lane;
    // A lane's PR wait only tells Working from Waiting, and both fold alike.
    if (summarizeLaneFocus({ ...shared, sessions: focusRoster, laneWaiting: false, launching: args.launching.get(laneId) ?? 0 }).folds) {
      foldedLaneIds.add(laneId);
    }
  }

  const singleRoster = [{ sessions, nesting }];
  const nestedRootOpts = {
    crossRosterNestedToRoot: effectiveCrossRosterNestedToRoot,
    stopAtIds: activeLeadIds,
    shouldStopAt: stopAtAnyVisibleLead,
  };
  const unfoldedGroupOwnedIds = new Set<string>();
  collectNestedOwnedByRoots({
    rosters: singleRoster,
    rootIds: unfoldedGroupRootIds,
    excludeIds: activeLeadIds,
    ...nestedRootOpts,
    into: unfoldedGroupOwnedIds,
  });
  let allGroupOwnedIds: ReadonlySet<string> = unfoldedGroupOwnedIds;
  if (groupFocus.foldedSessionIds.size > 0) {
    const allOwned = new Set<string>();
    collectNestedOwnedByRoots({
      rosters: singleRoster,
      rootIds: allGroupRootIds,
      excludeIds: activeLeadIds,
      ...nestedRootOpts,
      into: allOwned,
    });
    allGroupOwnedIds = allOwned;
  }
  const activeLeadOwnedIds = new Set<string>();
  collectNestedOwnedByRoots({
    rosters: singleRoster,
    rootIds: activeLeadIds,
    ...nestedRootOpts,
    into: activeLeadOwnedIds,
  });

  const laneWaiting = () => false;
  const evaluateArea = (
    foldedLanes: ReadonlySet<string>,
    groupOwnedIds: ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const { ungrouped, unfoldedGroup, leads, rescuedNested } = selectFocusQueueSlices({
      sessions,
      excludedFromUngroupedIds: focusOwnedOutsideLaneIds,
      laneOwnedOutsideIds: ownedOutsideLaneIds,
      unfoldedGroupIds: groupOwnedIds,
      activeLeadOwnedIds,
    });
    if (ungrouped.length + unfoldedGroup.length + leads.length + rescuedNested.length === 0) return EMPTY_ID_SET;
    const base = ungrouped.length > 0
      ? workFocusQueueBuckets({
          ...shared,
          sessions: ungrouped,
          foldedLaneIds: foldedLanes,
          laneWaiting,
        })
      : undefined;
    const buckets = appendFocusQueueSlices({
      ...shared,
      base,
      slices: [unfoldedGroup, leads, rescuedNested],
      laneWaiting,
    });
    if (buckets.urgent.length === 0 && buckets.done.length === 0) return EMPTY_ID_SET;
    const result = new Set<string>(buckets.urgent);
    for (const id of buckets.done) result.add(id);
    return result;
  };

  const desk = evaluateArea(foldedLaneIds, unfoldedGroupOwnedIds);
  const atRest = foldedLaneIds.size === 0 && allGroupOwnedIds.size === unfoldedGroupOwnedIds.size
    ? desk
    : unionSets(evaluateArea(EMPTY_ID_SET, allGroupOwnedIds), desk);
  return { desk, atRest };
}

/** What a chat on the desk asks for; null for one that says nothing new (stopped by the person, never started, a silent run). */
function deskKind(session: TerminalSessionSummary, nowMs?: number): Exclude<NotchEventKind, "settled"> | null {
  switch (sessionCanonicalUiState(canonicalInputFromSummary(session, nowMs)).phase) {
    case "needs_you": return "needs_you";
    case "failed": return "failed";
    case "ready":
    case "idle":
    case "ended": return session.awaitingFirstPrompt || session.lastTurnInterrupted ? null : "done";
    default: return null;
  }
}

export type DeskEntry = { session: TerminalSessionSummary; kind: Exclude<NotchEventKind, "settled">; entry: string };

function lastEventMs(session: TerminalSessionSummary): number {
  return Math.max(...[session.lastActivityAt, session.endedAt, session.lastTurnFailedAt, session.attentionRequestedAt, session.startedAt]
    .map((at) => (at ? Date.parse(at) : Number.NaN))
    .filter(Number.isFinite), 0);
}

/**
 * Remembers what was on the desk, so a chat is reported once, when it gets
 * there. A chat that starts working again, is snoozed or is settled is
 * forgotten; one whose lane only folds is not.
 */
export function createDeskMemory(sinceMs: number) {
  const markBySessionId = new Map<string, string>();
  /** The chats last read on each machine that is read without a gap: every change on one is news. */
  const followed = new Map<string, ReadonlySet<string>>();
  return {
    /** A machine that cannot be read now: when it is back, only what happened since `sinceMs` is news. */
    lost(machineKey: string): void {
      followed.delete(machineKey);
    },
    /**
     * `baseline`: what the person could see in DAEX a moment ago, so none of
     * it is news.
     */
    observe(
      machineKey: string,
      sessions: readonly TerminalSessionSummary[],
      area: { desk: ReadonlySet<string>; atRest: ReadonlySet<string> },
      baseline: boolean,
      nowMs?: number,
    ): { entered: DeskEntry[]; left: string[] } {
      const before = followed.get(machineKey);
      const gap = !before;
      const now = new Set(sessions.map((session) => session.id));
      followed.set(machineKey, now);
      const entered: DeskEntry[] = [];
      // Archived or deleted. Its mark stays: a chat missing from one read is not news when it is back.
      const left = [...before ?? []].filter((id) => !now.has(id) && markBySessionId.has(id));
      for (const session of sessions) {
        if (!area.atRest.has(session.id)) {
          if (markBySessionId.delete(session.id)) left.push(session.id);
          continue;
        }
        if (!baseline && !area.desk.has(session.id)) continue;
        const kind = deskKind(session, nowMs);
        const stamp = kind === "needs_you" ? session.pendingInputItemId ?? session.attentionRequestedAt : kind === "failed" ? session.lastTurnFailedAt : null;
        const mark = `${kind ?? "quiet"}:${stamp ?? ""}`;
        if (markBySessionId.get(session.id) === mark) continue;
        markBySessionId.set(session.id, mark);
        if (baseline || !kind || (gap && lastEventMs(session) < sinceMs)) continue;
        entered.push({ session, kind, entry: `${session.id}:${mark}` });
      }
      return { entered, left };
    },
  };
}
