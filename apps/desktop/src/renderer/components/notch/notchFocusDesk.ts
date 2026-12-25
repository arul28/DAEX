import type { TerminalSessionSummary } from "../../../shared/types";
import type { NotchEventKind } from "../../../shared/notch";
import {
  attachedShellNestParentId,
  buildWorkNesting,
  parentsWithAnyBusySubagents,
  unwrapParentSessionId,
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
  collectOwnedOutsideLaneIds,
  collectWorkGroupFocus,
  selectFocusQueueSlices,
  summarizeLaneFocus,
  workFocusQueueBuckets,
  type WorkGroupFocusResult,
} from "../terminals/workLaneFocus";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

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
   * machines. Defaults to `args.sessions` only.
   */
  parentSessions?: ReadonlyMap<string, TerminalSessionSummary>;
  /**
   * Cross-machine busy-subagent parent set (`parentsWithAnyBusySubagents` over
   * all online machines' rosters). Defaults to computing from `args.sessions`.
   */
  busySubagentParentIds?: ReadonlySet<string>;
  /**
   * Cross-machine Workstream Group focus results (`collectWorkGroupFocus` over
   * all online machines' rosters). Preserving `unfoldedSessionIds` and
   * `foldedSessionIds` lets remote attached shells (`remote:<device>:<chat>`)
   * match their owning Workstream Group root on another machine. When omitted,
   * group folding is computed locally from `args.sessions`.
   */
  groupFocus?: Pick<WorkGroupFocusResult, "unfoldedSessionIds" | "foldedSessionIds">;
  /** Optional precomputed per-roster filing buckets (e.g. from `NotchDeskFeed`). */
  filingBuckets?: ReadonlyMap<string, SessionFilingBucket>;
  /** Optional precomputed per-roster nesting (e.g. from `NotchDeskFeed`). */
  nesting?: WorkNesting<TerminalSessionSummary>;
  /** Optional precomputed cross-machine active Lead ids (e.g. from `NotchDeskFeed`). */
  activeLeadIds?: ReadonlySet<string>;
}): { desk: ReadonlySet<string>; atRest: ReadonlySet<string> } {
  const { sessions, seenAtBySessionId, nowMs } = args;
  const filingBuckets = args.filingBuckets ?? effectiveSessionFilingBuckets(sessions, nowMs);
  const isLead = (session: TerminalSessionSummary): boolean => Boolean(resolveEffectiveLead(session.id, session.lead));
  const nesting = args.nesting ?? buildWorkNesting(sessions, {
    nowMs,
    parentSessions: args.parentSessions,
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
    if (session.archivedAt || bucket === "snoozed" || filesAsSettled(bucket, session)) continue;
    if (isLead(session)) computedActiveLeadIds.add(session.id);
  }
  if (computedActiveLeadIds && args.parentSessions && args.parentSessions.size > 0) {
    const considerRemoteLead = (rootParentId: string | null) => {
      if (!rootParentId || sessionById.has(rootParentId) || computedActiveLeadIds.has(rootParentId)) return;
      const remoteParent = args.parentSessions!.get(rootParentId);
      if (!remoteParent || remoteParent.archivedAt || !isLead(remoteParent)) return;
      const remoteBucket = sessionFilingBucket(remoteParent, nowMs);
      if (remoteBucket === "snoozed" || filesAsSettled(remoteBucket, remoteParent)) return;
      computedActiveLeadIds.add(remoteParent.id);
    };
    for (const rootParentId of nesting.nestedChildToRootParentId.values()) {
      considerRemoteLead(rootParentId);
    }
    if (nestedSessionIds.size > 0) {
      for (const session of sessions) {
        if (!nestedSessionIds.has(session.id)) continue;
        considerRemoteLead(
          unwrapParentSessionId(attachedShellNestParentId(session, nesting.nestedChildToRootParentId)),
        );
      }
    }
  }
  const activeLeadIds: ReadonlySet<string> = args.activeLeadIds ?? computedActiveLeadIds!;
  // Resolve cross-machine parents for `remote:<device>:<chat>` attached shells
  // while guaranteeing every local session in `args.sessions` stays present
  // even when a caller supplies only remote entries in `args.parentSessions`.
  let lookupSessionById: ReadonlyMap<string, TerminalSessionSummary> = sessionById;
  if (args.parentSessions && args.parentSessions.size > 0) {
    const allLocalPresent = sessions.every((session) => args.parentSessions!.get(session.id) === session);
    if (allLocalPresent) {
      lookupSessionById = args.parentSessions;
    } else {
      const merged = new Map<string, TerminalSessionSummary>(args.parentSessions);
      for (const [id, session] of sessionById) merged.set(id, session);
      lookupSessionById = merged;
    }
  }
  const ownedOutsideLaneIds = new Set<string>();
  collectOwnedOutsideLaneIds({
    sessions,
    nesting,
    activeLeadIds,
    sessionById: lookupSessionById,
    into: ownedOutsideLaneIds,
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

  const groupFocus = args.groupFocus ?? collectWorkGroupFocus({
    rosters: [{ sessions, filingBuckets, isLanePinned: args.isPinned, nesting }],
    activeLeadIds,
    seenAtBySessionId,
    busySubagentParentIds,
    nowMs,
  });
  const unfoldedGroupRootIds = groupFocus.unfoldedSessionIds;
  const hasFoldedWorkGroups = groupFocus.foldedSessionIds.size > 0;
  const allGroupRootIds = hasFoldedWorkGroups
    ? new Set([...groupFocus.unfoldedSessionIds, ...groupFocus.foldedSessionIds])
    : unfoldedGroupRootIds;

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
    : new Set([...evaluateArea(EMPTY_ID_SET, allGroupOwnedIds), ...desk]);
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
