import { isTrackedAgentCliToolType, type TerminalSessionSummary } from "../../../shared/types";
import { isHiddenFromWork } from "../../../shared/types/sessions";
import type { NotchEventKind } from "../../../shared/notch";
import {
  attachedShellNestParentId,
  buildWorkNesting,
  isChatToolType,
  parentsWithAnyBusySubagents,
  sessionParentOrLauncherId,
  unwrapParentSessionId,
} from "../../../shared/sessionSpawnNesting";
import { workGroupFolds, workGroupKey, type WorkGroupMemberFocusInput } from "../../../shared/workGroups";
import { canonicalInputFromSummary, effectiveSessionFilingBuckets, sessionCanonicalUiState } from "../../lib/terminalAttention";
import { resolveEffectiveLead } from "../leads/leadApi";
import {
  appendFocusQueueSlices,
  collectOwnedOutsideLaneIds,
  isWorkRowSeen,
  selectFocusQueueSlices,
  summarizeLaneFocus,
  workFocusQueueBuckets,
  workRowFocus,
} from "../terminals/workLaneFocus";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

function isAgentSession(session: TerminalSessionSummary): boolean {
  return isChatToolType(session.toolType) || isTrackedAgentCliToolType(session.toolType);
}

function collectNestedOwnedByRoots(args: {
  sessions: readonly TerminalSessionSummary[];
  rootIds: ReadonlySet<string>;
  excludeIds?: ReadonlySet<string>;
  excludedTopLevelIds: ReadonlySet<string>;
  nestedChildToRootParentId: ReadonlyMap<string, string>;
}): ReadonlySet<string> {
  if (args.rootIds.size === 0) return EMPTY_ID_SET;
  const owned = new Set<string>(args.rootIds);
  if (args.excludedTopLevelIds.size === 0) return owned;
  for (const session of args.sessions) {
    if (!args.excludedTopLevelIds.has(session.id) || owned.has(session.id)) continue;
    if (args.excludeIds?.has(session.id)) continue;
    const rootParentId = unwrapParentSessionId(
      args.nestedChildToRootParentId.get(session.id)
        ?? attachedShellNestParentId(session, args.nestedChildToRootParentId),
    );
    if (rootParentId && args.rootIds.has(rootParentId)) owned.add(session.id);
  }
  return owned;
}

/**
 * Focus's top area for one machine, by Focus's own rules (`workLaneFocus`),
 * over the same rows Work lists. `atRest` is the same area with no lane or
 * Workstream Group folded: a chat that rests in a busy lane or group is not on
 * the desk yet, but it has not started anything new either.
 *
 * Mirrors the sidebar's 3-slice Focus queue derivation (`SessionListPane`):
 * 1. Ungrouped non-owned sessions gated by `foldedLaneIds` (computed with
 *    `collectOwnedOutsideLaneIds` so active Leads and Workstream Group members
 *    do not fold their ungrouped lanes).
 * 2. Unfolded Workstream Group members (plus nested subagents/attached shells)
 *    with lane folding bypassed, while busy Workstream Groups without hold-outs
 *    or pinned lanes fold cleanly via `workGroupFolds`.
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
}): { desk: ReadonlySet<string>; atRest: ReadonlySet<string> } {
  const { sessions, seenAtBySessionId, nowMs } = args;
  const filingBuckets = effectiveSessionFilingBuckets(sessions, nowMs);
  const nesting = buildWorkNesting(sessions, {
    nowMs,
    isLead: (session) => Boolean(resolveEffectiveLead(session.id, session.lead)),
  });
  const nestedSessionIds = nesting.excludedTopLevelIds;
  const busySubagentParentIds = parentsWithAnyBusySubagents(sessions, nowMs);
  const byLane = new Map<string, TerminalSessionSummary[]>();
  const sessionById = new Map<string, TerminalSessionSummary>();
  const activeLeadIds = new Set<string>();
  for (const session of sessions) {
    const lane = byLane.get(session.laneId);
    if (lane) lane.push(session);
    else byLane.set(session.laneId, [session]);
    sessionById.set(session.id, session);
    const bucket = filingBuckets.get(session.id);
    if (session.archivedAt || bucket === "snoozed" || bucket === "settled") continue;
    if (resolveEffectiveLead(session.id, session.lead)) activeLeadIds.add(session.id);
  }
  const ownedOutsideLaneIds = new Set<string>();
  collectOwnedOutsideLaneIds({ sessions, nesting, activeLeadIds, sessionById, into: ownedOutsideLaneIds });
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

  // Workstream Group folding per canonical `workGroupKey`, matching the
  // sidebar's `unfilteredWorkGroupFocus` rule.
  const nestedChildHoldsOut = (child: TerminalSessionSummary): boolean => {
    if (child.archivedAt || isHiddenFromWork(child)) return false;
    const childRow = workRowFocus({
      session: child,
      filingBucket: filingBuckets.get(child.id),
      seen: true,
      nowMs,
    });
    return Boolean(childRow?.holdsOut && !childRow.failed);
  };

  type EvaluatedGroupMember = WorkGroupMemberFocusInput & {
    id: string;
    launcherId: string | null;
    sessionHoldsOut: boolean;
    canLiftAwaitingOwnWork: boolean;
  };

  const membersByGroupKey = new Map<string, EvaluatedGroupMember[]>();
  const busyLauncherIds = new Set<string>();
  const awaitingCandidates: EvaluatedGroupMember[] = [];
  if (sessions.some((session) => Boolean(session.workGroup))) {
    for (const session of sessions) {
      if (session.archivedAt || isHiddenFromWork(session)) continue;
      const bucket = filingBuckets.get(session.id);
      if (bucket === "snoozed" || bucket === "settled") continue;
      const row = workRowFocus({
        session,
        filingBucket: bucket,
        seen: isWorkRowSeen(session, seenAtBySessionId[session.id]),
        nowMs,
      });
      const nestedSubagents = nesting.subagentsByParentId.get(session.id);
      const nestedShells = nesting.attachedShellsByParentId.get(session.id);
      const anyNestedHoldsOut =
        Boolean(nestedSubagents?.some(nestedChildHoldsOut))
        || Boolean(nestedShells?.some(nestedChildHoldsOut));
      const sessionHoldsOut = Boolean(row?.holdsOut) || anyNestedHoldsOut;
      const agent = isAgentSession(session);
      const isRunning = !sessionHoldsOut && agent && row?.status === "working";
      const isWaiting =
        !sessionHoldsOut
        && !isRunning
        && agent
        && (row?.status === "waiting" || (Boolean(row?.resting) && busySubagentParentIds.has(session.id)));
      const canLiftAwaitingOwnWork =
        !sessionHoldsOut
        && !isRunning
        && !isWaiting
        && agent
        && Boolean(row?.resting)
        && Boolean(session.awaitingOwnWorkAt);
      const evaluated: EvaluatedGroupMember = {
        id: session.id,
        launcherId: sessionParentOrLauncherId(session),
        isRunning,
        isWaiting,
        holdsOut: sessionHoldsOut || args.isPinned(session.laneId),
        sessionHoldsOut,
        canLiftAwaitingOwnWork,
      };
      if (!evaluated.sessionHoldsOut && (evaluated.isRunning || evaluated.isWaiting)) {
        if (evaluated.launcherId && evaluated.launcherId !== session.id) {
          busyLauncherIds.add(evaluated.launcherId);
        }
      } else if (evaluated.canLiftAwaitingOwnWork) {
        awaitingCandidates.push(evaluated);
      }
      if (!session.workGroup || nestedSessionIds.has(session.id) || activeLeadIds.has(session.id)) continue;
      const key = workGroupKey(session.workGroup);
      const list = membersByGroupKey.get(key);
      if (list) list.push(evaluated);
      else membersByGroupKey.set(key, [evaluated]);
    }

    if (awaitingCandidates.length > 0 && busyLauncherIds.size > 0) {
      let liftedAny = true;
      while (liftedAny) {
        liftedAny = false;
        for (const candidate of awaitingCandidates) {
          if (candidate.isWaiting) continue;
          if (!busyLauncherIds.has(candidate.id)) continue;
          candidate.isWaiting = true;
          if (candidate.launcherId && candidate.launcherId !== candidate.id) {
            busyLauncherIds.add(candidate.launcherId);
          }
          liftedAny = true;
        }
      }
    }
  }

  const unfoldedGroupRootIds = new Set<string>();
  const allGroupRootIds = new Set<string>();
  let hasFoldedWorkGroups = false;
  for (const list of membersByGroupKey.values()) {
    const folds = workGroupFolds(list);
    if (folds) hasFoldedWorkGroups = true;
    for (const member of list) {
      allGroupRootIds.add(member.id);
      if (!folds) unfoldedGroupRootIds.add(member.id);
    }
  }

  const unfoldedGroupOwnedIds = collectNestedOwnedByRoots({
    sessions,
    rootIds: unfoldedGroupRootIds,
    excludeIds: activeLeadIds,
    excludedTopLevelIds: nestedSessionIds,
    nestedChildToRootParentId: nesting.nestedChildToRootParentId,
  });
  const allGroupOwnedIds = hasFoldedWorkGroups
    ? collectNestedOwnedByRoots({
        sessions,
        rootIds: allGroupRootIds,
        excludeIds: activeLeadIds,
        excludedTopLevelIds: nestedSessionIds,
        nestedChildToRootParentId: nesting.nestedChildToRootParentId,
      })
    : unfoldedGroupOwnedIds;
  const activeLeadOwnedIds = collectNestedOwnedByRoots({
    sessions,
    rootIds: activeLeadIds,
    excludedTopLevelIds: nestedSessionIds,
    nestedChildToRootParentId: nesting.nestedChildToRootParentId,
  });

  const laneWaiting = () => false;
  const evaluateArea = (
    foldedLanes: ReadonlySet<string>,
    groupOwnedIds: ReadonlySet<string>,
  ): ReadonlySet<string> => {
    const { ungrouped, unfoldedGroup, leads } = selectFocusQueueSlices({
      sessions,
      excludedFromUngroupedIds: ownedOutsideLaneIds,
      unfoldedGroupIds: groupOwnedIds,
      activeLeadOwnedIds,
    });
    if (ungrouped.length + unfoldedGroup.length + leads.length === 0) return EMPTY_ID_SET;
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
      slices: [unfoldedGroup, leads],
      laneWaiting,
    });
    return new Set([...buckets.urgent, ...buckets.done]);
  };

  const desk = evaluateArea(foldedLaneIds, unfoldedGroupOwnedIds);
  const atRest = foldedLaneIds.size === 0 && !hasFoldedWorkGroups
    ? desk
    : evaluateArea(EMPTY_ID_SET, allGroupOwnedIds);
  return { desk, atRest };
}

/** What a chat on the desk asks for; null for one that says nothing new (stopped by the person, never started, a silent run). */
function deskKind(session: TerminalSessionSummary): Exclude<NotchEventKind, "settled"> | null {
  switch (sessionCanonicalUiState(canonicalInputFromSummary(session)).phase) {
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
        const kind = deskKind(session);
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
