import { useEffect, useMemo, useState } from "react";
import type { CanonicalSessionPhase } from "../../../shared/sessionCanonicalState";
import {
  childChatPaneStatus,
  chatToolProvider,
  filedSubagentsOf,
  spawnNestingPhase,
} from "../../../shared/sessionSpawnNesting";
import {
  ORPHAN_SUBAGENT_CHAT_ENDED_SUMMARY,
  ORPHAN_SUBAGENT_NO_REPORT_SUMMARY,
} from "../../../shared/chatOrphanRunReconcile";
import type { AgentChatSessionStatus, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { listSessionsCached } from "../../lib/sessionListCache";
import { useStableIdentity } from "../../lib/stableIdentity";
import { projectStateKeyForBinding, useAppStore } from "../../state/appStore";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import type { ChatSubagentSnapshot } from "./chatExecutionSummary";
import { isBackgroundShellCommand } from "../../../shared/chatSubagents";
import { paneRowChildSessionId, resolveSubagentDisplayStatus, selfHealSubagentSnapshots } from "./chatPaneSelfHeal";
import { useChatRuntimeScope } from "./ChatRuntimeScope";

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

type ChildChat = { session: TerminalSessionSummary; phase: CanonicalSessionPhase };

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
    && left.session.lastActivityAt === right.session.lastActivityAt;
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
): ChatChildRoster {
  const id = parentId?.trim();
  if (!sessions?.length || !id) return EMPTY_ROSTER;
  const nowMs = Date.now();
  const byId = new Map<string, ChildChat>();
  const filed = filedSubagentsOf(sessions, id, nowMs).map((session) => {
    const child = { session, phase: spawnNestingPhase(session, nowMs) };
    byId.set(session.id, child);
    return child;
  });
  // The host names the chat's lane. A CTO chat is in no session list, so the
  // list cannot be the only source.
  const parentLaneId = parentLaneIdHint?.trim()
    || sessions.find((session) => session.id === id)?.laneId?.trim()
    || null;
  const inOtherLane = (session: TerminalSessionSummary): boolean => {
    const laneId = session.laneId?.trim();
    return Boolean(parentLaneId && laneId && laneId !== parentLaneId);
  };
  // Every chat in another lane that reports back here. The Work list does not
  // file these under the parent, so without this list the pane would show only
  // the ones the transcript still names.
  const managed: ChildChat[] = [];
  if (parentLaneId) {
    const reporting = sessions.filter((session) => session.id !== id
      && !session.archivedAt
      && session.spawnKind === "subagent"
      && session.orchestrationParentSessionId?.trim() === id
      && inOtherLane(session)
      && !byId.has(session.id));
    for (const session of reporting.sort(compareStartedAt)) {
      const child = { session, phase: spawnNestingPhase(session, nowMs) };
      byId.set(session.id, child);
      managed.push(child);
    }
  }
  // A `chat:<id>` row is only ever written into the chat that spawned that
  // child, so looking the id up among all the machine's sessions finds the same
  // chat the iOS mirror finds among this chat's children. Saved CLI copies use
  // a prefixed id while the parent transcript names the raw session id, so
  // index by the raw id as well when no live session holds it.
  if (namedChildIds.length > 0) {
    const sessionById = new Map<string, TerminalSessionSummary>();
    for (const session of sessions) sessionById.set(session.id, session);
    for (const session of sessions) {
      const rawId = savedTerminalAddress(session.id)?.sessionId;
      if (rawId && !sessionById.has(rawId)) sessionById.set(rawId, session);
    }
    for (const namedId of namedChildIds) {
      const session = sessionById.get(namedId);
      if (!session) continue;
      const child = byId.get(session.id) ?? byId.get(namedId) ?? { session, phase: spawnNestingPhase(session, nowMs) };
      if (!byId.has(namedId)) byId.set(namedId, child);
      if (!byId.has(session.id)) byId.set(session.id, child);
    }
  }
  if (byId.size === 0) return EMPTY_ROSTER;
  const managedIds = new Set<string>();
  for (const [childId, child] of byId) {
    if (inOtherLane(child.session)) managedIds.add(childId);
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
    status: childChatPaneStatus(phase),
    startedAt: session.startedAt,
    elapsedStartAt: null,
    updatedAt: session.lastActivityAt ?? session.endedAt ?? session.startedAt,
    summary: null,
    background: false,
    taskType: "subagent",
    spawnKind: "subagent",
  };
}

/**
 * The pane's rows with the chat's filed subagents added, a lookup for the
 * child chats it names, and the child statuses the self-heal reads: the chat
 * runtime's own (`runtimeChildStatuses`) where it has one, else the child's
 * state on its machine. Returns the inputs themselves when nothing is added.
 */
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
  const trimmedParentId = parentId?.trim() || "";
  const parentRow = useMemo(
    () => (trimmedParentId && machineSessions?.length
      ? machineSessions.find((session) => session.id === trimmedParentId) ?? null
      : null),
    [machineSessions, trimmedParentId],
  );
  const hostSettledSubagentCount = parentRow?.settledSubagentCount ?? 0;
  const resolvedLaneId = parentLaneId?.trim() || parentRow?.laneId?.trim() || null;
  const targetPin: OpenProjectBinding | null = scope.binding;
  const laneFetchKey = hostSettledSubagentCount > 0 && resolvedLaneId && targetPin
    ? `${targetPin.key}|${resolvedLaneId}|${hostSettledSubagentCount}`
    : null;
  const [laneSessionsState, setLaneSessionsState] = useState<{
    key: string;
    rows: TerminalSessionSummary[];
  } | null>(null);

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
    const onChanged = window.ade?.sessions?.onChanged;
    const unsubscribe = typeof onChanged === "function"
      ? onChanged(() => {
          refreshLaneSessions(true);
        }, targetPin)
      : undefined;
    return () => {
      cancelled = true;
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
      () => buildChatChildRoster(sessions, parentId, namedChildIds, parentLaneId),
      [sessions, parentId, namedChildIds, parentLaneId],
    ),
    sameRoster,
  );
  const withFiled = useMemo(() => {
    const covered = new Set(namedChildIds);
    const remappedSnapshots = snapshots.map((snapshot) => {
      const namedId = paneRowChildSessionId(snapshot);
      if (!namedId) return snapshot;
      const matched = roster.byId.get(namedId);
      if (!matched || matched.session.id === namedId) return snapshot;
      // Transcript names the raw CLI id while the sleeping computer only has
      // its saved copy id: point the row at the saved copy so clicking opens it.
      return {
        ...snapshot,
        taskId: `chat:${matched.session.id}`,
        childSessionId: matched.session.id,
        agentId: matched.session.id,
      };
    });
    const missing = [...roster.filed, ...roster.managed].filter((child) => {
      if (covered.has(child.session.id)) return false;
      const rawId = savedTerminalAddress(child.session.id)?.sessionId;
      return !(rawId && covered.has(rawId));
    });
    const rows = missing.length === 0 ? remappedSnapshots : [...remappedSnapshots, ...missing.map(filedSubagentRow)];
    // Only children that report back are this chat's subagents. A chat that
    // does not report back is a normal chat, listed in Work, not here.
    const reporting = rows.filter((row) => !childDoesNotReport(row, roster.byId));
    const remapped = remappedSnapshots.some((row, index) => row !== snapshots[index]);
    return !remapped && reporting.length === snapshots.length && missing.length === 0 ? snapshots : reporting;
  }, [namedChildIds, roster, snapshots]);
  const childStatuses = useMemo(() => {
    let merged: Map<string, AgentChatSessionStatus> | null = null;
    for (const [id, child] of roster.byId) {
      if (runtimeChildStatuses?.has(id)) continue;
      merged ??= new Map(runtimeChildStatuses ?? []);
      merged.set(id, phaseChatStatus(child.phase));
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
  const rows = useMemo(
    () => settleChildRowsLikeCards(
      selfHealSubagentSnapshots(withRoster, {
        runtimeAlive,
        computerGone: scope.computerGone,
        childChatStatuses: childStatuses,
      }),
      childById,
      childStatuses,
    ),
    [withRoster, runtimeAlive, scope.computerGone, childStatuses, childById],
  );
  return { rows, childById, managedChildIds };
}

/** How many of those rows are actively running now: the toolbar badge's number. */
export function runningSubagentRowCount(
  rows: readonly ChatSubagentSnapshot[],
  options?: { machineRests?: boolean },
): number {
  let count = 0;
  for (const row of rows) {
    if (isBackgroundShellCommand({ taskType: row.taskType, agentType: row.agentType, description: row.description })) continue;
    const displayStatus = resolveSubagentDisplayStatus({
      status: row.status,
      standby: row.standby,
      childSessionId: paneRowChildSessionId(row),
      childMachineName: row.childMachineName,
      machineRests: options?.machineRests,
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
