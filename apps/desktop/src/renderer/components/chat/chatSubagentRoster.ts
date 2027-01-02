import { useEffect, useMemo, useState } from "react";
import type { CanonicalSessionPhase } from "../../../shared/sessionCanonicalState";
import { isLeadSession } from "../../../shared/lead";
import {
  childChatPaneStatus,
  chatToolProvider,
  filedSubagentsOf,
  spawnNestingPhase,
  unwrapParentSessionId,
} from "../../../shared/sessionSpawnNesting";
import {
  ORPHAN_SUBAGENT_CHAT_ENDED_SUMMARY,
  ORPHAN_SUBAGENT_NO_REPORT_SUMMARY,
} from "../../../shared/chatOrphanRunReconcile";
import type { AgentChatSessionStatus, LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { listSessionsCached } from "../../lib/sessionListCache";
import { useStableIdentity } from "../../lib/stableIdentity";
import { projectStateKeyForBinding, useAppStore, useRootAppStore } from "../../state/appStore";
import { isSavedChatsMachineId, savedChatLocationForSession } from "../../state/cloudSavedChats";
import { adeCloudLaneComputersNow, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { resolveMachineReachState } from "./chatActionsCloudState";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import type { ChatSubagentSnapshot } from "./chatExecutionSummary";
import { isBackgroundShellCommand } from "../../../shared/chatSubagents";
import { paneRowChildSessionId, resolveSubagentDisplayStatus, selfHealSubagentSnapshots } from "./chatPaneSelfHeal";
import { useChatMachineLanes, useChatRuntimeScope } from "./ChatRuntimeScope";
import {
  childIndexOfSessions,
  crewOf,
  resolveEffectiveLead,
  useActiveTabBoundMachineSlice,
  useOptimisticLeadVersion,
  type LeadCrossMachineSlice,
} from "../leads/leadApi";
import { useLaunchingLeadSlices } from "../leads/leadLaunches";

/**
 * What the actions pane reads about a chat's child chats from the sessions of
 * the machine the chat runs on. The Work list files a chat's subagents under it
 * (`sessionSpawnNesting`), so this pane is where they are reached:
 *
 * - a filed subagent the transcript has no row for (a peer promoted to
 *   subagent, a grandchild, a transcript that predates or windowed away the
 *   spawn) gets a row, appended after the transcript's rows;
 * - any child-chat row whose chat is waiting on the user says so;
 * - the pane's self-heal learns the state of children this chat's runtime has
 *   not loaded, so it does not close a row whose child is still working;
 * - a chat in another lane that reports back to this one is a "managed" chat:
 *   the pane lists all of them under Managing, whether or not the transcript
 *   still names them. The Work list keeps them as their own rows.
 *
 * Titles and liveness are not read here: the pane's own props carry them.
 */

export type ChildChat = {
  session: TerminalSessionSummary;
  phase: CanonicalSessionPhase;
  lane?: LaneSummary | null;
  binding?: OpenProjectBinding | null;
  machineId?: string | null;
  machineName?: string | null;
  /** True ONLY when this child's own computer is confirmed asleep/stopped. */
  machineRests?: boolean;
  /** True when this child's own computer is disconnected (execution state unknown). */
  machineDisconnected?: boolean;
  /** True when this child's own computer was deleted. */
  computerGone?: boolean;
  /** True when the saved copy last saw this child at work before its computer slept or disconnected. */
  pausedByComputerSleep?: boolean;
};

type ChatChildRoster = {
  /** Filed subagents of this chat, in filing order. */
  filed: readonly ChildChat[];
  /** Chats in another lane that report back to this chat, oldest first. */
  managed: readonly ChildChat[];
  /** Every child chat the pane can name: filed, managed, or named by a transcript row. */
  byId: ReadonlyMap<string, ChildChat>;
  /** The children in `byId` whose lane is not this chat's lane. */
  managedIds: ReadonlySet<string>;
};

const EMPTY_ROSTER: ChatChildRoster = { filed: [], managed: [], byId: new Map(), managedIds: new Set() };

/**
 * The sessions of the machine this chat runs on: that machine's slice of the
 * cross-machine union when pinned, else the tab's own session cache. Store
 * reads only; nothing is fetched or polled for this.
 */
export function useChatMachineSessions(): TerminalSessionSummary[] | null {
  const scope = useChatRuntimeScope();
  const pinned = useSessionsForPin(scope.binding);
  const bound = useAppStore((state) => {
    if (scope.binding) return null;
    const key = projectStateKeyForBinding(null, scope.rootPath);
    return key ? state.sessionsCacheByProject[key] ?? null : null;
  });
  return pinned ?? bound;
}

function sameChildChat(left: ChildChat | undefined, right: ChildChat): boolean {
  return left != null
    && left.phase === right.phase
    && left.session.id === right.session.id
    && left.session.laneId === right.session.laneId
    && primarySessionLabel(left.session) === primarySessionLabel(right.session)
    && left.session.toolType === right.session.toolType
    && left.session.spawnKind === right.session.spawnKind
    && left.session.startedAt === right.session.startedAt
    && left.session.endedAt === right.session.endedAt
    && left.session.lastActivityAt === right.session.lastActivityAt
    && (left.session.statusNote ?? null) === (right.session.statusNote ?? null)
    && (left.machineId ?? null) === (right.machineId ?? null)
    && (left.machineName ?? null) === (right.machineName ?? null)
    && (left.binding?.key ?? null) === (right.binding?.key ?? null)
    && Boolean(left.machineRests) === Boolean(right.machineRests)
    && Boolean(left.machineDisconnected) === Boolean(right.machineDisconnected)
    && Boolean(left.computerGone) === Boolean(right.computerGone)
    && Boolean(left.pausedByComputerSleep) === Boolean(right.pausedByComputerSleep);
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** Churn elsewhere on the machine must not rebuild this pane's rows. */
function sameRoster(left: ChatChildRoster, right: ChatChildRoster): boolean {
  if (
    left.filed.length !== right.filed.length
    || left.managed.length !== right.managed.length
    || left.byId.size !== right.byId.size
    || left.managedIds.size !== right.managedIds.size
  ) return false;
  for (const [id, child] of right.byId) {
    if (!sameChildChat(left.byId.get(id), child)) return false;
  }
  for (const id of right.managedIds) {
    if (!left.managedIds.has(id)) return false;
  }
  return right.filed.every((child, index) => left.filed[index]?.session.id === child.session.id)
    && right.managed.every((child, index) => left.managed[index]?.session.id === child.session.id);
}

function compareStartedAt(left: TerminalSessionSummary, right: TerminalSessionSummary): number {
  if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function buildChatChildRoster(
  sessions: readonly TerminalSessionSummary[] | null,
  parentId: string | null | undefined,
  namedChildIds: readonly string[],
  parentLaneIdHint: string | null | undefined,
  options?: {
    isLead?: boolean;
    localLanes?: readonly LaneSummary[];
    localBinding?: OpenProjectBinding | null;
    localMachineRests?: boolean;
    localMachineDisconnected?: boolean;
    localComputerGone?: boolean;
    cloudComputers?: readonly AdeCloudLaneComputer[];
    savedChatStatusById?: (sessionId: string) => string | null;
    crossMachineSlices?: Readonly<Record<string, LeadCrossMachineSlice>> | null;
  },
): ChatChildRoster {
  const id = parentId?.trim();
  const hasCrossMachine = Boolean(options?.isLead && options.crossMachineSlices);
  if ((!sessions?.length && !hasCrossMachine) || !id) return EMPTY_ROSTER;
  const nowMs = Date.now();
  const byId = new Map<string, ChildChat>();
  const localLaneById = new Map<string, LaneSummary>();
  if (options?.localLanes) {
    for (const lane of options.localLanes) localLaneById.set(lane.id, lane);
  }
  const safeSessions = sessions ?? [];
  const parentLaneId = parentLaneIdHint?.trim()
    || safeSessions.find((session) => session.id === id)?.laneId?.trim()
    || null;
  const inOtherLane = (session: TerminalSessionSummary, machineId?: string | null): boolean => {
    if (machineId) return true;
    const laneId = session.laneId?.trim();
    return Boolean(parentLaneId && laneId && laneId !== parentLaneId);
  };
  const savedStatusOf = options?.savedChatStatusById ?? ((childId: string) => savedChatLocationForSession(childId)?.row.status ?? null);
  const cloudComputers = options?.cloudComputers ?? adeCloudLaneComputersNow();
  /** `slice`: the other machine the child runs on; left out, the chat's own. */
  const toChild = (
    session: TerminalSessionSummary,
    slice?: LeadCrossMachineSlice,
    lanes: ReadonlyMap<string, LaneSummary> = localLaneById,
  ): ChildChat => {
    const phase = spawnNestingPhase(session, nowMs);
    const computerGone = slice ? slice.computerGone === true : options?.localComputerGone === true;
    const reachState = slice
      ? resolveMachineReachState({
          online: slice.online !== false && !isSavedChatsMachineId(slice.machineId),
          computerGone,
          binding: slice.binding,
          machineId: slice.machineId,
          cloudComputers,
        })
      : computerGone
        ? "deleted"
        : options?.localMachineRests === true
          ? "asleep"
          : options?.localMachineDisconnected === true
            ? "disconnected"
            : "awake";
    const machineRests = reachState === "asleep";
    const machineDisconnected = reachState === "disconnected";
    const cannotVerify = machineRests || machineDisconnected;
    const rawId = savedTerminalAddress(session.id)?.sessionId ?? session.id;
    const savedRowStatus = cannotVerify ? savedStatusOf(rawId) : null;
    const pausedByComputerSleep = cannotVerify
      && (phase === "running"
        || phase === "starting"
        || phase === "stale"
        || (session.cloudSavedCopy === true && savedRowStatus === "active"));
    return {
      session,
      phase,
      lane: lanes.get(session.laneId) ?? null,
      binding: (slice ? slice.binding : options?.localBinding) ?? null,
      machineId: slice?.machineId ?? null,
      machineName: slice?.machineName ?? null,
      machineRests,
      machineDisconnected,
      computerGone,
      pausedByComputerSleep,
    };
  };
  const localBindingKey = options?.localBinding?.key ?? null;
  // Never the Lead's own machine again: a pulled-up same-lane child would be
  // misclassified as cross-machine.
  const allOtherSlices = Object.values(options?.crossMachineSlices || {}).filter((slice) =>
    !(localBindingKey && slice.binding?.key === localBindingKey)
    && !slice.sessions.some((session) => session.id === id || savedTerminalAddress(session.id)?.sessionId === id));
  const otherSlices = options?.isLead ? allOtherSlices : [];
  // A Lead lists its whole crew, at any depth; any other chat what reports straight to it.
  const crewIds = options?.isLead
    ? new Set(crewOf(id, [
        childIndexOfSessions(safeSessions),
        ...otherSlices.map((slice) => childIndexOfSessions(slice.sessions)),
      ]).map((session) => session.id))
    : null;
  const listsChild = (session: TerminalSessionSummary): boolean => (crewIds
    ? crewIds.has(session.id)
    : !session.archivedAt
      && session.spawnKind === "subagent"
      && unwrapParentSessionId(session.orchestrationParentSessionId) === id);
  const filedRaw = filedSubagentsOf(safeSessions, id, nowMs);
  const filed: ChildChat[] = [];
  const managed: ChildChat[] = [];
  for (const session of filedRaw) {
    const child = toChild(session);
    byId.set(session.id, child);
    // A Lead's cross-lane children file under it in Work, and belong under Managing here.
    if (inOtherLane(session, null)) {
      managed.push(child);
    } else {
      filed.push(child);
    }
  }
  // Every chat in another lane (or an active same-lane Lead that stays on the
  // top Leads shelf) that reports back here. The Work list does not file these
  // under ordinary parents, so without this list the pane would show only the
  // ones the transcript still names. Uses persisted `isLeadSession` to match
  // `filedSubagentsOf` so a Lead never vanishes transiently mid-demotion.
  if (parentLaneId) {
    const reporting = safeSessions.filter((session) => session.id !== id
      && listsChild(session)
      && (crewIds != null || inOtherLane(session, null) || isLeadSession(session))
      && !byId.has(session.id));
    for (const session of reporting.sort(compareStartedAt)) {
      const child = toChild(session);
      byId.set(session.id, child);
      if (inOtherLane(session, null)) {
        managed.push(child);
      } else {
        filed.push(child);
      }
    }
  }
  // For DAEX Leads, also scan `crossMachineLanesByMachineId` (store read only,
  // zero polling) so cross-machine and DAEX Cloud managed lanes appear right
  // inside Chat Actions -> Managing.
  if (otherSlices.length > 0) {
    const localSessionIds = new Set<string>();
    for (const session of safeSessions) {
      localSessionIds.add(session.id);
      const rawId = savedTerminalAddress(session.id)?.sessionId;
      if (rawId) localSessionIds.add(rawId);
    }
    const crossMatches: ChildChat[] = [];
    for (const slice of otherSlices) {
      const sliceLaneById = new Map<string, LaneSummary>();
      for (const lane of slice.lanes) sliceLaneById.set(lane.id, lane);
      for (const session of slice.sessions) {
        if (!listsChild(session) || byId.has(session.id) || localSessionIds.has(session.id)) continue;
        const rawId = savedTerminalAddress(session.id)?.sessionId;
        if (rawId && (byId.has(rawId) || localSessionIds.has(rawId))) continue;
        const child = toChild(session, slice, sliceLaneById);
        byId.set(session.id, child);
        if (rawId && !byId.has(rawId)) byId.set(rawId, child);
        crossMatches.push(child);
      }
    }
    crossMatches.sort((left, right) => compareStartedAt(left.session, right.session));
    managed.push(...crossMatches);
  }
  // A `chat:<id>` row is only ever written into the chat that spawned that
  // child, so looking the id up among all the machine's sessions finds the same
  // chat the iOS mirror finds among this chat's children. Saved CLI copies use
  // a prefixed id while the parent transcript names the raw session id, so
  // index by the raw id as well when no live session holds it.
  if (namedChildIds.length > 0) {
    const sessionById = new Map<string, TerminalSessionSummary>();
    for (const session of safeSessions) sessionById.set(session.id, session);
    for (const session of safeSessions) {
      const rawId = savedTerminalAddress(session.id)?.sessionId;
      if (rawId && !sessionById.has(rawId)) sessionById.set(rawId, session);
    }
    const missingNamedIds: string[] = [];
    for (const namedId of namedChildIds) {
      const session = sessionById.get(namedId);
      if (!session) {
        if (!byId.has(namedId)) missingNamedIds.push(namedId);
        continue;
      }
      const child = byId.get(session.id) ?? byId.get(namedId) ?? toChild(session);
      if (!byId.has(namedId)) byId.set(namedId, child);
      if (!byId.has(session.id)) byId.set(session.id, child);
    }
    if (missingNamedIds.length > 0 && allOtherSlices.length > 0) {
      const missingSet = new Set(missingNamedIds);
      for (const slice of allOtherSlices) {
        let sliceLaneById: Map<string, LaneSummary> | null = null;
        for (const session of slice.sessions) {
          const rawId = savedTerminalAddress(session.id)?.sessionId;
          const matchedId = missingSet.has(session.id)
            ? session.id
            : rawId && missingSet.has(rawId)
              ? rawId
              : null;
          if (!matchedId || byId.has(matchedId)) continue;
          if (!sliceLaneById) {
            sliceLaneById = new Map<string, LaneSummary>();
            for (const lane of slice.lanes) sliceLaneById.set(lane.id, lane);
          }
          const child = byId.get(session.id) ?? toChild(session, slice, sliceLaneById);
          byId.set(matchedId, child);
          if (!byId.has(session.id)) byId.set(session.id, child);
        }
      }
    }
  }
  if (byId.size === 0) return EMPTY_ROSTER;
  const managedIds = new Set<string>();
  for (const [childId, child] of byId) {
    if (inOtherLane(child.session, child.machineId)) managedIds.add(childId);
  }
  return { filed, managed, byId, managedIds };
}

/** The chat status a child in this phase has, in the self-heal's terms. */
function phaseChatStatus(phase: CanonicalSessionPhase): AgentChatSessionStatus {
  switch (phase) {
    case "starting":
    case "running":
    case "stale":
    case "needs_you":
      return "active";
    case "ready":
    case "idle":
      return "idle";
    case "failed":
    case "stopped":
    case "ended":
    case "settled":
      return "ended";
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

function filedSubagentRow(child: ChildChat): ChatSubagentSnapshot {
  const { session, phase } = child;
  return {
    taskId: `chat:${session.id}`,
    childSessionId: session.id,
    agentId: session.id,
    agentType: chatToolProvider(session.toolType) ?? session.toolType ?? undefined,
    parentToolUseId: null,
    description: primarySessionLabel(session),
    status: child.pausedByComputerSleep ? "running" : childChatPaneStatus(phase),
    startedAt: session.startedAt,
    elapsedStartAt: null,
    updatedAt: session.lastActivityAt ?? session.endedAt ?? session.startedAt,
    summary: null,
    background: false,
    taskType: "subagent",
    spawnKind: "subagent",
    ...(child.machineName ? { childMachineName: child.machineName } : {}),
  };
}

/**
 * The pane's rows with the chat's filed subagents added, a lookup for the
 * child chats it names, and the child statuses the self-heal reads: the chat
 * runtime's own (`runtimeChildStatuses`) where it has one, else the child's
 * state on its machine. Returns the inputs themselves when nothing is added.
 */
function scopeReachState(scope: ReturnType<typeof useChatRuntimeScope>) {
  return resolveMachineReachState({
    online: scope.online,
    computerGone: scope.computerGone,
    binding: scope.pin ?? scope.binding,
    laneId: scope.laneId,
    cloudComputers: scope.online ? undefined : adeCloudLaneComputersNow(),
    scoutRests: scope.scoutRests,
  });
}

export function useChatChildRoster(
  parentId: string | null | undefined,
  snapshots: ChatSubagentSnapshot[],
  runtimeChildStatuses: ReadonlyMap<string, AgentChatSessionStatus> | undefined,
  parentLaneId?: string | null,
): {
  snapshots: ChatSubagentSnapshot[];
  childById: ReadonlyMap<string, ChildChat>;
  managedChildIds: ReadonlySet<string>;
  childStatuses: ReadonlyMap<string, AgentChatSessionStatus> | undefined;
} {
  const scope = useChatRuntimeScope();
  const machineSessions = useChatMachineSessions();
  const localLanes = useChatMachineLanes(scope.binding);
  useOptimisticLeadVersion();
  const trimmedParentId = parentId?.trim() || "";
  const parentRow = useMemo(
    () => (trimmedParentId && machineSessions?.length
      ? machineSessions.find((session) => session.id === trimmedParentId) ?? null
      : null),
    [machineSessions, trimmedParentId],
  );
  const parentReach = scopeReachState(scope);
  const localComputerResting = parentReach === "asleep";
  const localComputerDisconnected = parentReach === "disconnected";
  const localComputerAway = parentReach !== "awake";
  const hostOmittedSubagentCount = (parentRow?.compactSettledSubagentCount ?? parentRow?.settledSubagentCount ?? 0) + (parentRow?.rolledUpSubagentCount ?? 0);
  const resolvedLaneId = parentLaneId?.trim() || parentRow?.laneId?.trim() || null;
  const targetPin: OpenProjectBinding | null = scope.binding;
  // Hydrate the lane when the host reports omitted settled subagents OR when
  // the open chat itself is off-page in the compact Work roster (e.g. an
  // unpinned settled nested Lead whose settled children now stop at the Lead).
  // Never fetch from a sleeping, offline, or deleted computer — reading the
  // drawer must never wake it.
  const offPageInCompactList = Boolean(trimmedParentId && machineSessions?.length && !parentRow);
  const laneFetchKey = !localComputerAway && (hostOmittedSubagentCount > 0 || offPageInCompactList) && resolvedLaneId && targetPin
    ? `${targetPin.key}|${resolvedLaneId}|${parentRow ? hostOmittedSubagentCount : "off-page"}`
    : null;
  const [laneSessionsState, setLaneSessionsState] = useState<{
    key: string;
    rows: TerminalSessionSummary[];
  } | null>(null);
  const effectiveParentRow = useMemo(
    () => parentRow
      ?? (laneFetchKey && laneSessionsState?.key === laneFetchKey
        ? laneSessionsState.rows.find((session) => session.id === trimmedParentId) ?? null
        : null),
    [laneFetchKey, laneSessionsState, parentRow, trimmedParentId],
  );
  const savedParentLead = localComputerAway && trimmedParentId && effectiveParentRow?.lead == null
    ? savedChatLocationForSession(trimmedParentId)?.row.lead ?? null
    : null;
  const parentIsLead = Boolean(resolveEffectiveLead(trimmedParentId, effectiveParentRow?.lead ?? savedParentLead));
  // Subscribe to cross-machine slices ONLY when this chat is a Lead so ordinary
  // chats pay zero subscription cost.
  const crossMachineSlices = useRootAppStore((state) => (parentIsLead ? state.crossMachineLanesByMachineId : null));
  // `crossMachineLanesByMachineId` excludes the active tab's bound machine.
  // When viewing a remote/Cloud Lead (`!scope.isActiveBinding`), include the
  // active tab's bound machine as a foreign slice so children running there
  // stay visible in Managing.
  const boundSlice = useActiveTabBoundMachineSlice(parentIsLead && !scope.isActiveBinding);
  // Lanes it started that are still in setup: listed by no machine yet.
  const launchingSlices = useLaunchingLeadSlices(parentIsLead ? trimmedParentId : null, true);
  const effectiveCrossMachineSlices = useMemo<Readonly<Record<string, LeadCrossMachineSlice>> | null>(() => {
    if (!parentIsLead) return null;
    const boundKey = boundSlice?.binding?.key ?? null;
    const addsBound = boundSlice != null
      && !(boundKey && crossMachineSlices && Object.values(crossMachineSlices).some((slice) => slice.binding?.key === boundKey));
    if (!addsBound && Object.keys(launchingSlices).length === 0) return crossMachineSlices;
    return {
      ...(crossMachineSlices ?? {}),
      ...(addsBound ? { [`__bound__:${boundSlice.machineId}`]: boundSlice } : {}),
      // Last: a machine that lists the chat wins over its stand-in.
      ...launchingSlices,
    };
  }, [boundSlice, crossMachineSlices, launchingSlices, parentIsLead]);

  useEffect(() => {
    if (!laneFetchKey || !resolvedLaneId || !targetPin) {
      setLaneSessionsState((prev) => (prev === null ? prev : null));
      return;
    }
    let cancelled = false;
    let latestRequestId = 0;
    const refreshLaneSessions = (force: boolean) => {
      const requestId = ++latestRequestId;
      void listSessionsCached(
        { laneId: resolvedLaneId, includeArchived: false, limit: null },
        force ? { force: true } : undefined,
        targetPin,
      )
        .then((rows) => {
          if (cancelled || requestId !== latestRequestId) return;
          setLaneSessionsState({
            key: laneFetchKey,
            rows: rows.filter((row) => !row.archivedAt),
          });
        })
        .catch(() => {
          // Best-effort hydration for omitted settled subagents; keep whatever is in memory.
        });
    };
    refreshLaneSessions(false);
    let refreshTimer: number | null = null;
    const onChanged = window.ade?.sessions?.onChanged;
    const unsubscribe = typeof onChanged === "function"
      ? onChanged(() => {
          if (refreshTimer !== null) window.clearTimeout(refreshTimer);
          refreshTimer = window.setTimeout(() => {
            refreshTimer = null;
            if (!cancelled) refreshLaneSessions(true);
          }, 300);
        }, targetPin)
      : undefined;
    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unsubscribe?.();
    };
  }, [laneFetchKey, resolvedLaneId, targetPin]);

  const sessions = useMemo(() => {
    if (!laneFetchKey || laneSessionsState?.key !== laneFetchKey || laneSessionsState.rows.length === 0) {
      return machineSessions;
    }
    if (!machineSessions?.length) return laneSessionsState.rows;
    const seen = new Set(machineSessions.map((session) => session.id));
    const extras = laneSessionsState.rows.filter((session) => !seen.has(session.id));
    return extras.length > 0 ? [...machineSessions, ...extras] : machineSessions;
  }, [laneFetchKey, laneSessionsState, machineSessions]);
  // The child ids the rows name, kept stable while the rows only stream.
  const namedChildIds = useStableIdentity(
    useMemo(() => {
      const ids = new Set<string>();
      for (const snapshot of snapshots) {
        const id = paneRowChildSessionId(snapshot);
        if (id) ids.add(id);
      }
      return [...ids].sort();
    }, [snapshots]),
    sameIds,
  );
  const roster = useStableIdentity(
    useMemo(
      () => buildChatChildRoster(sessions, parentId, namedChildIds, parentLaneId, {
        isLead: parentIsLead,
        localLanes,
        localBinding: targetPin,
        localMachineRests: localComputerResting,
        localMachineDisconnected: localComputerDisconnected,
        localComputerGone: scope.computerGone,
        crossMachineSlices: effectiveCrossMachineSlices,
      }),
      [effectiveCrossMachineSlices, localComputerDisconnected, localComputerResting, localLanes, namedChildIds, parentId, parentIsLead, parentLaneId, scope.computerGone, sessions, targetPin],
    ),
    sameRoster,
  );
  const withFiled = useMemo(() => {
    const covered = new Set(namedChildIds);
    const remappedSnapshots = snapshots.map((snapshot) => {
      const namedId = paneRowChildSessionId(snapshot);
      if (!namedId) return snapshot;
      const matched = roster.byId.get(namedId);
      if (!matched) return snapshot;
      const needsIdRemap = matched.session.id !== namedId;
      const needsMachineName = Boolean(matched.machineName && !snapshot.childMachineName);
      if (!needsIdRemap && !needsMachineName) return snapshot;
      // Transcript names the raw CLI id while the sleeping computer only has
      // its saved copy id: point the row at the saved copy so clicking opens it.
      // Cross-machine rows also carry `childMachineName` so a resting Cloud Lead
      // does not mark live children on other machines as paused.
      return {
        ...snapshot,
        ...(needsIdRemap
          ? {
              taskId: `chat:${matched.session.id}`,
              childSessionId: matched.session.id,
              agentId: matched.session.id,
            }
          : {}),
        ...(needsMachineName ? { childMachineName: matched.machineName! } : {}),
      };
    });
    const missing = [...roster.filed, ...roster.managed].filter((child) => {
      if (covered.has(child.session.id)) return false;
      const rawId = savedTerminalAddress(child.session.id)?.sessionId;
      return !(rawId && covered.has(rawId));
    });
    const rows = missing.length === 0 ? remappedSnapshots : [...remappedSnapshots, ...missing.map(filedSubagentRow)];
    // Only children that report back are this chat's subagents. A chat that
    // does not report back is a normal chat, listed in Work, not here, unless
    // it belongs to this Lead's crew.
    const listed = new Set([...roster.filed, ...roster.managed]);
    const reporting = rows.filter((row) => {
      const child = roster.byId.get(paneRowChildSessionId(row) ?? "");
      return (child != null && listed.has(child)) || !childDoesNotReport(row, roster.byId);
    });
    const remapped = remappedSnapshots.some((row, index) => row !== snapshots[index]);
    return !remapped && reporting.length === snapshots.length && missing.length === 0 ? snapshots : reporting;
  }, [namedChildIds, roster, snapshots]);
  const childStatuses = useMemo(() => {
    let merged: Map<string, AgentChatSessionStatus> | null = null;
    for (const [id, child] of roster.byId) {
      if (runtimeChildStatuses?.has(id)) continue;
      merged ??= new Map(runtimeChildStatuses ?? []);
      // A child last seen at work when its computer slept stays "active" here
      // so self-heal never invents a terminal "stopped" / "done" status;
      // display status renders it as paused with its computer.
      merged.set(id, child.pausedByComputerSleep ? "active" : phaseChatStatus(child.phase));
    }
    return merged ?? runtimeChildStatuses;
  }, [roster, runtimeChildStatuses]);
  return { snapshots: withFiled, childById: roster.byId, managedChildIds: roster.managedIds, childStatuses };
}

/**
 * The chat's subagent rows as the actions pane shows them: the children that
 * report back (filed ones added), "running" healed against what the machine
 * says, and a settled spawned chat worded like its transcript card. The pane
 * and the toolbar badge both read this, so they cannot disagree.
 */
export function useChatSubagentRows(
  parentId: string | null | undefined,
  snapshots: ChatSubagentSnapshot[],
  runtimeChildStatuses: ReadonlyMap<string, AgentChatSessionStatus> | undefined,
  runtimeAlive: boolean | undefined,
  parentLaneId?: string | null,
): {
  rows: ChatSubagentSnapshot[];
  childById: ReadonlyMap<string, ChildChat>;
  /** Rows of these child chats belong under Managing, not Subagents. */
  managedChildIds: ReadonlySet<string>;
} {
  const { snapshots: withRoster, childById, managedChildIds, childStatuses } = useChatChildRoster(
    parentId,
    snapshots,
    runtimeChildStatuses,
    parentLaneId,
  );
  const scope = useChatRuntimeScope();
  const parentReach = scopeReachState(scope);
  const machineRests = parentReach === "asleep";
  const machineDisconnected = parentReach === "disconnected";
  const rows = useMemo(
    () => settleChildRowsLikeCards(
      selfHealSubagentSnapshots(withRoster, {
        runtimeAlive,
        machineRests,
        machineDisconnected,
        computerGone: scope.computerGone,
        childChatStatuses: childStatuses,
      }),
      childById,
      childStatuses,
    ),
    [withRoster, runtimeAlive, machineRests, machineDisconnected, scope.computerGone, childStatuses, childById],
  );
  return { rows, childById, managedChildIds };
}

/** How many of those rows are actively running now: the toolbar badge's number. */
export function runningSubagentRowCount(
  rows: readonly ChatSubagentSnapshot[],
  options?: { machineRests?: boolean; machineDisconnected?: boolean; computerGone?: boolean; childById?: ReadonlyMap<string, ChildChat> },
): number {
  let count = 0;
  for (const row of rows) {
    if (isBackgroundShellCommand({ taskType: row.taskType, agentType: row.agentType, description: row.description })) continue;
    const childId = paneRowChildSessionId(row);
    const child = childId ? options?.childById?.get(childId) : undefined;
    const displayStatus = resolveSubagentDisplayStatus({
      status: row.status,
      standby: row.standby,
      childSessionId: childId,
      childMachineName: child?.machineName ?? row.childMachineName,
      childMachineRests: child?.machineRests,
      childMachineDisconnected: child?.machineDisconnected,
      childComputerGone: child?.computerGone,
      machineRests: options?.machineRests,
      machineDisconnected: options?.machineDisconnected,
      computerGone: options?.computerGone,
    });
    if (displayStatus === "running") count += 1;
  }
  return count;
}

/**
 * The self-heal's "Stopped: … went idle without a report" is written for a
 * delegate cut short. A spawned chat whose turn simply ended is done: its card
 * and its Work row say so, and its row here uses the same word.
 */
const HEALED_STOP_SUMMARIES: ReadonlySet<string> = new Set([
  ORPHAN_SUBAGENT_NO_REPORT_SUMMARY,
  ORPHAN_SUBAGENT_CHAT_ENDED_SUMMARY,
]);

/**
 * A spawned chat's row says what its card and its Work row say: the child
 * chat's own state on its machine. That also holds for a row the transcript
 * left "running": a child that never got a prompt, or whose turn ended without
 * a report, is idle there, and its row, the toolbar badge, the card strip and
 * `ade chat status` all call it done. Only a child that is working (by its
 * runtime's word or its machine's) keeps a row running.
 */
function settleChildRowsLikeCards(
  rows: ChatSubagentSnapshot[],
  childById: ReadonlyMap<string, ChildChat>,
  childStatuses: ReadonlyMap<string, AgentChatSessionStatus> | undefined,
): ChatSubagentSnapshot[] {
  if (childById.size === 0) return rows;
  let changed = false;
  const next = rows.map((row) => {
    const id = paneRowChildSessionId(row);
    const child = id != null ? childById.get(id) : undefined;
    if (!child) return row;
    if (child.pausedByComputerSleep) {
      if (row.status === "running") return row;
      changed = true;
      return { ...row, status: "running" as const };
    }
    if (row.status === "running" && childStatuses?.get(child.session.id) === "active") return row;
    const status = childChatPaneStatus(child.phase);
    if (status === "running" || status === row.status) return row;
    changed = true;
    const healedText = (text: string | null | undefined) => text != null && HEALED_STOP_SUMMARIES.has(text);
    return {
      ...row,
      status,
      summary: healedText(row.summary) ? null : row.summary,
      finalSummary: healedText(row.finalSummary) ? null : row.finalSummary,
    };
  });
  return changed ? next : rows;
}

/**
 * The child chat's own kind decides: "Report back" and "Stop reports" change
 * it after the row was written. The row's kind counts only for a child this
 * machine does not list.
 */
function childDoesNotReport(row: ChatSubagentSnapshot, childById: ReadonlyMap<string, ChildChat>): boolean {
  const id = paneRowChildSessionId(row);
  const current = id != null ? childById.get(id)?.session.spawnKind : undefined;
  return (current ?? row.spawnKind) === "peer";
}

/**
 * The pane status of one spawned child chat, read from its machine's sessions:
 * running, completed, failed or stopped. Null when the chat is not known here.
 */
export function useSpawnedChildPaneStatus(
  childSessionId: string | null | undefined,
): "running" | "completed" | "failed" | "stopped" | null {
  const sessions = useChatMachineSessions();
  const id = childSessionId?.trim() || null;
  return useMemo(() => {
    if (!id || !sessions?.length) return null;
    const session = sessions.find((candidate) => candidate.id === id)
      ?? sessions.find((candidate) => savedTerminalAddress(candidate.id)?.sessionId === id);
    return session ? childChatPaneStatus(spawnNestingPhase(session, Date.now())) : null;
  }, [id, sessions]);
}

type SpawnedChildPaneStatus = "running" | "completed" | "failed" | "stopped";

/**
 * The pane status of several spawned child chats at once, keyed by chat id:
 * what each card's `useSpawnedChildPaneStatus` reads, for a header that counts
 * the cards. A chat this machine does not list has no entry.
 */
export function useSpawnedChildPaneStatuses(
  childSessionIds: readonly string[],
): ReadonlyMap<string, SpawnedChildPaneStatus> {
  const sessions = useChatMachineSessions();
  const ids = useStableIdentity(childSessionIds, sameIds);
  return useMemo(() => {
    const statuses = new Map<string, SpawnedChildPaneStatus>();
    if (ids.length === 0 || !sessions?.length) return statuses;
    const wanted = new Set(ids);
    const nowMs = Date.now();
    for (const session of sessions) {
      if (wanted.has(session.id)) statuses.set(session.id, childChatPaneStatus(spawnNestingPhase(session, nowMs)));
    }
    for (const session of sessions) {
      const rawId = savedTerminalAddress(session.id)?.sessionId;
      if (rawId && wanted.has(rawId) && !statuses.has(rawId)) {
        statuses.set(rawId, childChatPaneStatus(spawnNestingPhase(session, nowMs)));
      }
    }
    return statuses;
  }, [ids, sessions]);
}

function sameChildRows(left: readonly ChatSubagentSnapshot[], right: readonly ChatSubagentSnapshot[]): boolean {
  return left.length === right.length && left.every((row, index) => {
    const other = right[index];
    return other != null
      && row.childSessionId === other.childSessionId
      && row.status === other.status
      && row.description === other.description
      && row.updatedAt === other.updatedAt
      && row.spawnKind === other.spawnKind;
  });
}

const EMPTY_CHILD_ROWS: ChatSubagentSnapshot[] = [];

/**
 * The actions-pane rows of a tracked agent CLI's children: every session on
 * the CLI's machine that names it as its parent, chats and CLIs alike, oldest
 * first. A CLI has no transcript to name them, and the Work list keeps them as
 * top-level rows (only a chat files its subagents), so this is the list the
 * CLI's own pane shows. Store reads only, under the surrounding
 * `ChatRuntimeScopeProvider`; nothing is fetched or polled.
 */
export function useCliParentChildRows(parentId: string | null | undefined): ChatSubagentSnapshot[] {
  const sessions = useChatMachineSessions();
  const rows = useMemo(() => {
    const id = parentId?.trim();
    if (!id || !sessions?.length) return EMPTY_CHILD_ROWS;
    const nowMs = Date.now();
    const rawParentId = savedTerminalAddress(id)?.sessionId ?? id;
    const children = sessions
      .filter((session) => {
        if (session.id === id) return false;
        const parent = session.orchestrationParentSessionId?.trim();
        return (parent === id || parent === rawParentId)
          // Only children that report back; one that does not is a normal chat.
          && session.spawnKind === "subagent"
          && !session.archivedAt;
      })
      .sort((left, right) => (left.startedAt < right.startedAt ? -1 : left.startedAt > right.startedAt ? 1 : 0));
    if (children.length === 0) return EMPTY_CHILD_ROWS;
    return children.map((session) => ({
      ...filedSubagentRow({ session, phase: spawnNestingPhase(session, nowMs) }),
      agentType: chatToolProvider(session.toolType) ?? session.toolType ?? undefined,
      spawnKind: session.spawnKind ?? "subagent",
    }));
  }, [parentId, sessions]);
  return useStableIdentity(rows, sameChildRows);
}
