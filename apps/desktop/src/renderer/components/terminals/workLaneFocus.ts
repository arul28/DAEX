/**
 * Lane focus for the Work sidebar: one status per lane, and the "fold busy
 * lanes" rule that moves a lane into the Working shelf while nothing in it is
 * waiting on the user.
 *
 * A lane's status is rolled up from its rows in the Work board's column
 * vocabulary — Needs you > Working > Waiting > Done — so the lane header and
 * the board can never name different states for the same work. Snoozed and
 * settled rows do not take part: they already have their own shelves.
 *
 * Folding is a different question from the badge. A lane folds when it has live
 * work and no row that actually needs the user. A raised hand, a stale run, a
 * missed wake, or a failure nobody has acknowledged keeps the whole lane out,
 * with every row still visible, so the user sees the context of the thing
 * asking for them. A clean finish does not block a busy lane from folding: an
 * older unsettled Done row must not pin live work out of the Working shelf.
 * Once a lane is unfolded, however, every unsettled, unsnoozed non-working
 * agent chat in it (including Done) is on the user's desk and joins the Focus
 * count and Focus grid, with urgent rows ranked ahead of Done.
 *
 * A finished helper that an agent launched (its nesting parent, or the
 * `launchedBySessionId` of a `--no-parent` chat) is the launcher's business while
 * the launcher is busy in the same lane: it takes no part in the fold, just like a
 * finished nested row. A clean finish never blocks a busy lane from folding; the
 * one finish that still holds a busy lane out is a failure, and while the launcher
 * works that failure is deferred too. Once the launcher finishes, an unacknowledged
 * failure holds the lane out again until the user looks.
 *
 * A finished chat with a scheduled wake still to come is Waiting, not Done: it
 * will start again on its own (a subagent polling CI, a /loop). A parent whose
 * subagent is still busy is Waiting too, because that subagent reports back and
 * wakes it. A wake that came due and never started is Done again and holds its
 * lane out, so a dead scheduler cannot leave a lane folded forever.
 *
 * A finished chat whose last reply said it waits on its own work
 * (`awaitingOwnWorkAt`, read by Jev at turn end) is Waiting too, but only
 * while a chat it launched is still busy in the same lane. The verdict alone
 * never folds a lane: when that work ends, the chat is Done again. (Live
 * background work needs no verdict: it already reads as running.)
 *
 * Pure on purpose: the sidebar hands over plain data and the rules stay
 * testable without mounting a list.
 */
import type { TerminalSessionSummary } from "../../../shared/types";
import { isLeadSession } from "../../../shared/lead";
import { isChatToolType, isHiddenFromWork } from "../../../shared/types/sessions";
import {
  attachedShellNestParentId,
  isWorkAgentSession,
  sessionParentOrLauncherId,
  unwrapParentSessionId,
} from "../../../shared/sessionSpawnNesting";
import { scheduledWakeState, sessionTurnStallMs } from "../../../shared/sessionStatusPresentation";
import { workGroupFolds, workGroupKey, type WorkGroupMemberFocusInput } from "../../../shared/workGroups";
import {
  canonicalInputFromSummary,
  filesAsSettled,
  sessionCanonicalUiState,
  type SessionFilingBucket,
} from "../../lib/terminalAttention";
import type { WorkBoardColumn } from "../../../shared/types/chat";
import { parseIsoTimestampCached } from "../../lib/isoTimestampCache";

/** The board's columns, used as a lane's rolled-up status. */
export type WorkLaneFocusStatus = WorkBoardColumn;

export type WorkRowFocus = {
  status: WorkLaneFocusStatus;
  /** The row's last turn failed (it files under Done, but the lane dot turns red). */
  failed?: boolean;
  /** True when this row alone keeps its lane out of the Working shelf. */
  holdsOut: boolean;
  /**
   * A scheduled wake came due and never started a turn. Unlike an ordinary
   * finished row it holds the lane out even when nested or already seen: the
   * work it promised is not coming on its own.
   */
  missedWake?: boolean;
  /**
   * A chat between turns (ready/idle) with nothing scheduled. Only such a row
   * may be lifted to Waiting by a busy subagent: a failed parent still needs the
   * user, whatever its subagents are doing; a stopped one is plain Done.
   */
  resting?: boolean;
};

const STATUS_RANK: Record<WorkLaneFocusStatus, number> = {
  needs_you: 0,
  working: 1,
  waiting: 2,
  done: 3,
};

/**
 * When a finished row last changed, which is the moment a later view has to
 * beat for the row to count as seen. Falls back to `startedAt` so a row with no
 * recorded activity still compares against something real.
 */
function finishedAtMs(session: TerminalSessionSummary): number {
  let latest = parseIsoTimestampCached(session.startedAt);
  for (const value of [session.lastActivityAt, session.endedAt, session.activityStatusChangedAt]) {
    if (!value) continue;
    const parsed = parseIsoTimestampCached(value);
    if (Number.isFinite(parsed) && (!Number.isFinite(latest) || parsed > latest)) latest = parsed;
  }
  return Number.isFinite(latest) ? latest : 0;
}

/**
 * Has the user left this row since it last failed? Seen comes only from the
 * leave stamp (`useWorkSessions`), never from the row being open: a failure
 * clicked in the inbox must not fold its lane out from under the cursor. Its
 * lane folds once the user moves on.
 *
 * Only an unacknowledged failure asks this. A clean finish does not consult the
 * stamp at all: Done is not a request, so its lane folds whether or not the
 * user ever opened it.
 */
export function isWorkRowSeen(session: TerminalSessionSummary, seenAt: string | null | undefined): boolean {
  if (!seenAt) return false;
  const seenMs = parseIsoTimestampCached(seenAt);
  return Number.isFinite(seenMs) && seenMs >= finishedAtMs(session);
}

/**
 * One row's place in its lane's focus, or null for a snoozed/settled row.
 */
export function workRowFocus(args: {
  session: TerminalSessionSummary;
  filingBucket: SessionFilingBucket | null | undefined;
  seen: boolean;
  nowMs?: number;
}): WorkRowFocus | null {
  if (args.filingBucket === "snoozed" || args.filingBucket === "settled") return null;
  const state = sessionCanonicalUiState(canonicalInputFromSummary(args.session, args.nowMs));
  const phase = state.phase;
  switch (phase) {
    case "needs_you":
      return { status: "needs_you", holdsOut: true };
    case "starting":
    case "running":
      // A PR watch must not hide a wake that came due and never ran: the rest
      // state it replaced would have held the lane out for exactly this.
      if (state.liveness === "pr_watch" && scheduledWakeState(args.session.nextWakeAt, args.nowMs) === "overdue") {
        return { status: "working", holdsOut: true, missedWake: true };
      }
      // A live turn that went silent with no open work may be stuck. It stays
      // filed as running, but like a stale run it holds its lane out of the
      // fold, so the user sees it instead of trusting a dead "Working".
      if (sessionTurnStallMs(args.session, args.nowMs) !== null) return { status: "working", holdsOut: true };
      // Working, as the row's own status says; a lane PR wait does not
      // override a live turn (same rule as the board).
      return { status: "working", holdsOut: false };
    case "stale":
      // Still filed as running, but a run that stopped producing output may be
      // stuck. Hiding it is the one way this mode could make things worse.
      return { status: "working", holdsOut: true };
    case "settled":
      return null;
    case "ready":
    case "idle": {
      const wake = scheduledWakeState(args.session.nextWakeAt, args.nowMs);
      if (wake === "pending") return { status: "waiting", holdsOut: false };
      if (wake === "overdue") return { status: "done", holdsOut: true, missedWake: true };
      // A clean finish does not hold a busy lane out of the Working shelf.
      // Once its lane is unfolded, it joins the Focus queue's `done` bucket.
      return { status: "done", holdsOut: false, resting: true };
    }
    case "failed":
      // An unacknowledged failure holds its lane out and ranks as urgent until
      // the user has left it; once seen, it drops into `done` if its lane stays
      // unfolded.
      return { status: "done", holdsOut: !args.seen, failed: true };
    case "stopped":
    case "ended":
      // The turn is over by the user's own choice or the runtime's own exit.
      // Nothing is waiting on a person, so it rides along like a clean finish.
      return { status: "done", holdsOut: false };
    default: {
      // A phase added later must decide here: the compiler stops on the `never`
      // assignment until it does, instead of letting it go quietly unseen.
      const _exhaustive: never = phase;
      return { status: "done", holdsOut: false };
    }
  }
}

/**
 * The chat that launched a row: its nesting parent, else the agent that started
 * it with `--no-parent`. A peer carries only the parent id and is not nested, but
 * the agent still launched it.
 */
function launcherSessionId(session: TerminalSessionSummary): string | null {
  return session.orchestrationParentSessionId?.trim() || session.launchedBySessionId?.trim() || null;
}

type LaneFocusInputs = {
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  laneWaiting: boolean;
  nestedSessionIds: ReadonlySet<string>;
  busySubagentParentIds?: ReadonlySet<string>;
  nowMs?: number;
};

/**
 * One row's focus inside its lane, or null when it takes no part. A finished
 * nested row is null; a resting parent that a busy subagent keeps busy is Waiting.
 * A missed wake is never dropped.
 */
function laneRowFocus(session: TerminalSessionSummary, seen: boolean, inputs: LaneFocusInputs): WorkRowFocus | null {
  const row = workRowFocus({
    session,
    filingBucket: inputs.filingBuckets.get(session.id),
    seen,
    nowMs: inputs.nowMs,
  });
  if (!row || row.status !== "done" || row.missedWake) return row;
  if (inputs.nestedSessionIds.has(session.id)) return null;
  if (row.resting && inputs.busySubagentParentIds?.has(session.id)) return { status: "waiting", holdsOut: false };
  return row;
}

/** A busy agent row: Working or Waiting, not holding its lane out, and an agent chat or CLI. */
function isBusyAgentRow(session: TerminalSessionSummary, row: WorkRowFocus): boolean {
  return !row.holdsOut && (row.status === "working" || row.status === "waiting") && isWorkAgentSession(session);
}

export type LaneFocusRows = {
  rowBySessionId: ReadonlyMap<string, WorkRowFocus | null>;
  busyIds: ReadonlySet<string>;
};

export type LaneFocusRowsArgs = {
  sessions: readonly TerminalSessionSummary[];
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  laneWaiting: boolean;
  seenAtBySessionId: Readonly<Record<string, string>>;
  nestedSessionIds: ReadonlySet<string>;
  busySubagentParentIds?: ReadonlySet<string>;
  /** The clock for the stall and wake rules; the caller re-runs this when a deadline passes. */
  nowMs?: number;
};

/** Every row of one lane, computed once, and the ids of the lane's busy agent rows. */
export function buildLaneFocusRows(args: LaneFocusRowsArgs): LaneFocusRows {
  return laneFocusRows(
    args.sessions,
    (session) => isWorkRowSeen(session, args.seenAtBySessionId[session.id]),
    {
      filingBuckets: args.filingBuckets,
      laneWaiting: args.laneWaiting,
      nestedSessionIds: args.nestedSessionIds,
      busySubagentParentIds: args.busySubagentParentIds,
      nowMs: args.nowMs,
    },
  );
}

/** Every row of one lane, computed once, and the ids of the lane's busy agent rows. */
function laneFocusRows(
  sessions: readonly TerminalSessionSummary[],
  seenOf: (session: TerminalSessionSummary) => boolean,
  inputs: LaneFocusInputs,
): LaneFocusRows {
  const rowBySessionId = new Map<string, WorkRowFocus | null>();
  const busyIds = new Set<string>();
  for (const session of sessions) {
    const row = laneRowFocus(session, seenOf(session), inputs);
    rowBySessionId.set(session.id, row);
    if (row && isBusyAgentRow(session, row)) busyIds.add(session.id);
  }
  const busyLauncherIds = new Set<string>();
  for (const session of sessions) {
    const launcher = busyIds.has(session.id) ? launcherSessionId(session) : null;
    if (launcher && launcher !== session.id) busyLauncherIds.add(launcher);
  }
  for (const session of sessions) {
    if (!session.awaitingOwnWorkAt || !busyLauncherIds.has(session.id)) continue;
    if (!rowBySessionId.get(session.id)?.resting) continue;
    const waiting: WorkRowFocus = { status: "waiting", holdsOut: false };
    rowBySessionId.set(session.id, waiting);
    if (isBusyAgentRow(session, waiting)) busyIds.add(session.id);
  }
  return { rowBySessionId, busyIds };
}

/**
 * A finished row (not a missed wake) whose launcher is a different busy agent in
 * the same lane. Such a helper is skipped the way a finished nested row is: the
 * launcher still owns the lane's focus.
 */
function deferredToBusyLauncher(
  session: TerminalSessionSummary,
  row: WorkRowFocus,
  busyIds: ReadonlySet<string>,
): boolean {
  if (row.status !== "done" || row.missedWake) return false;
  const launcher = launcherSessionId(session);
  return launcher !== null && launcher !== session.id && busyIds.has(launcher);
}

export type WorkLaneFocus = {
  /** Highest-priority status among the lane's live rows; null when it has none. */
  status: WorkLaneFocusStatus | null;
  /** Whether the lane belongs in the Working shelf (pins aside). */
  folds: boolean;
  /** A live row in the lane failed; the collapsed lane's dot says so in red. */
  failed: boolean;
};

export const EMPTY_WORK_SEEN_AT: Readonly<Record<string, string>> = {};

/**
 * One lane's focus from its full roster.
 *
 * It folds when it has at least one busy agent row and no row that needs the
 * user. A lane holding only finished rows is not working, it is waiting to be
 * settled, so it never folds and stays in the inbox with its rows visible. Only
 * agent rows count as busy: a plain shell (a dev server, an App Control shell)
 * can run forever, so it must not keep a lane folded once its chat is done.
 * `launching` counts launches with no session row yet, which are busy by
 * definition.
 *
 * What holds a lane out: a raised hand, a stale or stalled run, a scheduled wake
 * that came due and never ran, or a failure the user has not left since. A
 * clean finish, a stopped chat, and an ended one do not: Done is not a request,
 * and counting it as one let an unopened chat block a lane that had live work.
 *
 * Nested rows (attached shells, subagents) can raise a hand and so hold their
 * lane out, but a finished nested row cannot: nobody opens a helper to mark it
 * seen, so an unacknowledged failure there would pin the lane open forever. A
 * missed wake is the exception.
 *
 * A finished helper the agent launched (`launcherSessionId`) is skipped the same
 * way while that launcher is a busy agent in this lane. A raised hand, a stale
 * run, or a missed wake from a helper still holds the lane out; a chat the user
 * started has no launcher and is unaffected; a launcher in another lane does not
 * count. Only the direct launcher counts, not its own launcher.
 *
 * `busySubagentParentIds` names the chats a nested subagent still keeps busy
 * (`parentsWithAnyBusySubagents`, the same set the row label reads). Such a
 * finished parent is Waiting rather than Done: the subagent wakes it when its
 * turn ends, so its real Done is still to come.
 */
export function summarizeLaneFocus(args: LaneFocusRowsArgs & {
  launching?: number;
  /** Optional precomputed `buildLaneFocusRows` result (e.g. from `laneFocusRowsCached`). */
  laneRows?: LaneFocusRows;
}): WorkLaneFocus {
  const launching = args.launching ?? 0;
  let status: WorkLaneFocusStatus | null = launching > 0 ? "working" : null;
  let busy = launching;
  let heldOut = false;
  let failed = false;
  const lane = args.laneRows ?? buildLaneFocusRows(args);
  for (const session of args.sessions) {
    const row = lane.rowBySessionId.get(session.id);
    if (!row) continue;
    if (deferredToBusyLauncher(session, row, lane.busyIds)) continue;
    if (status === null || STATUS_RANK[row.status] < STATUS_RANK[status]) status = row.status;
    if (row.failed) failed = true;
    if (row.holdsOut) heldOut = true;
    else if (isBusyAgentRow(session, row)) busy += 1;
  }
  return { status, folds: !heldOut && busy > 0, failed };
}

/**
 * Count top-level finished/done agent chats (clean finishes, stopped, ended)
 * in `visibleSessions`, using `rosterSessions` to recognize resting
 * `awaitingOwnWorkAt` coordinators that are Waiting on a busy launched chat
 * and helpers deferred to a busy launcher in the same lane.
 * Excludes running, waiting, needs_you, failed, stale/stalled, snoozed,
 * settled, deferred busy-launcher helpers, nested rows, and plain shells.
 */
export function countDoneAgentSessions(args: {
  visibleSessions: readonly TerminalSessionSummary[];
  rosterSessions: readonly TerminalSessionSummary[];
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  laneWaiting: boolean;
  seenAtBySessionId: Readonly<Record<string, string>>;
  nestedSessionIds: ReadonlySet<string>;
  busySubagentParentIds?: ReadonlySet<string>;
  nowMs?: number;
  /** Optional precomputed `buildLaneFocusRows` result for `rosterSessions` (e.g. from `laneFocusRowsCached`). */
  laneRows?: LaneFocusRows;
}): number {
  if (args.visibleSessions.length === 0) return 0;
  const lane = args.laneRows ?? buildLaneFocusRows({
    sessions: args.rosterSessions,
    filingBuckets: args.filingBuckets,
    laneWaiting: args.laneWaiting,
    seenAtBySessionId: args.seenAtBySessionId,
    nestedSessionIds: args.nestedSessionIds,
    busySubagentParentIds: args.busySubagentParentIds,
    nowMs: args.nowMs,
  });
  let count = 0;
  for (const session of args.visibleSessions) {
    if (!isWorkAgentSession(session) || args.nestedSessionIds.has(session.id)) continue;
    const row = lane.rowBySessionId.get(session.id)
      ?? laneRowFocus(session, isWorkRowSeen(session, args.seenAtBySessionId[session.id]), {
        filingBuckets: args.filingBuckets,
        laneWaiting: args.laneWaiting,
        nestedSessionIds: args.nestedSessionIds,
        busySubagentParentIds: args.busySubagentParentIds,
        nowMs: args.nowMs,
      });
    if (!row) continue;
    if (deferredToBusyLauncher(session, row, lane.busyIds)) continue;
    if (row.status === "done" && !row.failed && !row.missedWake) count += 1;
  }
  return count;
}

/**
 * Lanes that came back out of the Working shelf, newest return first.
 *
 * The first observation only records which lanes are folded, so opening the
 * sidebar never reshuffles it. After that, a lane that leaves the fold gets a
 * return time, and a lane that folds again loses it.
 */
export type WorkLaneReturnState = {
  folded: ReadonlySet<string>;
  returnedAtMs: ReadonlyMap<string, number>;
  initialized: boolean;
};

export const EMPTY_WORK_LANE_RETURN_STATE: WorkLaneReturnState = {
  folded: new Set(),
  returnedAtMs: new Map(),
  initialized: false,
};

export function nextWorkLaneReturnState(
  previous: WorkLaneReturnState,
  foldedNow: ReadonlySet<string>,
  presentLaneIds: ReadonlySet<string>,
  nowMs: number,
): WorkLaneReturnState {
  if (!previous.initialized) {
    return { folded: new Set(foldedNow), returnedAtMs: new Map(), initialized: true };
  }
  let changed = false;
  const returnedAtMs = new Map(previous.returnedAtMs);
  for (const laneId of previous.folded) {
    if (!foldedNow.has(laneId) && presentLaneIds.has(laneId)) {
      returnedAtMs.set(laneId, nowMs);
      changed = true;
    }
  }
  for (const laneId of foldedNow) {
    if (returnedAtMs.delete(laneId)) changed = true;
  }
  for (const laneId of returnedAtMs.keys()) {
    if (!presentLaneIds.has(laneId)) {
      returnedAtMs.delete(laneId);
      changed = true;
    }
  }
  const foldedChanged = foldedNow.size !== previous.folded.size
    || [...foldedNow].some((laneId) => !previous.folded.has(laneId));
  if (!changed && !foldedChanged) return previous;
  return { folded: new Set(foldedNow), returnedAtMs, initialized: true };
}

/**
 * Float returned lanes to the front of their own run, newest return first,
 * leaving every other lane in the order it already had. `canFloat` names the
 * lanes allowed to move (the active tier): the primary lane and pins keep
 * their fixed places above.
 */
export function floatReturnedLanes<T extends { id: string }>(
  ordered: readonly T[],
  returnedAtMs: ReadonlyMap<string, number>,
  canFloat: (lane: T) => boolean,
): T[] {
  if (returnedAtMs.size === 0) return [...ordered];
  const firstFloatable = ordered.findIndex(canFloat);
  if (firstFloatable === -1) return [...ordered];
  const returned = ordered
    .filter((lane) => canFloat(lane) && returnedAtMs.has(lane.id))
    .sort((a, b) => (returnedAtMs.get(b.id) ?? 0) - (returnedAtMs.get(a.id) ?? 0));
  if (returned.length === 0) return [...ordered];
  const returnedIds = new Set(returned.map((lane) => lane.id));
  const rest = ordered.filter((lane) => !returnedIds.has(lane.id));
  const insertAt = rest.findIndex(canFloat);
  const at = insertAt === -1 ? firstFloatable : insertAt;
  return [...rest.slice(0, at), ...returned, ...rest.slice(at)];
}

/** Keep the persisted seen map bounded: newest entries win. */
export const WORK_SEEN_AT_LIMIT = 400;

export function stampWorkSeenAt(
  previous: Readonly<Record<string, string>>,
  sessionIds: readonly string[],
  at: string,
): Record<string, string> {
  const next: Record<string, string> = { ...previous };
  for (const id of sessionIds) {
    if (!id) continue;
    delete next[id];
    next[id] = at;
  }
  const keys = Object.keys(next);
  if (keys.length <= WORK_SEEN_AT_LIMIT) return next;
  const trimmed: Record<string, string> = {};
  for (const key of keys.slice(keys.length - WORK_SEEN_AT_LIMIT)) trimmed[key] = next[key]!;
  return trimmed;
}

export type WorkFocusQueueBuckets = {
  /** Rows that actively ask for the user: Needs you, missed wakes, stale/stalled runs, unacknowledged failures. */
  urgent: string[];
  /** Unsettled, unsnoozed Done rows in unfolded lanes (clean finishes, stopped, ended, acknowledged failures). */
  done: string[];
};

export type WorkFocusQueueArgs = {
  sessions: readonly TerminalSessionSummary[];
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  foldedLaneIds: ReadonlySet<string>;
  laneWaiting: (laneId: string) => boolean;
  /** The leave stamps `summarizeLaneFocus` reads, so an acknowledged failure stops ranking as urgent. */
  seenAtBySessionId: Readonly<Record<string, string>>;
  nestedSessionIds: ReadonlySet<string>;
  /** Same set as `summarizeLaneFocus`: a parent kept busy by a subagent gets no tile. */
  busySubagentParentIds?: ReadonlySet<string>;
  nowMs?: number;
};

/**
 * The chats in Focus, split into urgent interrupts (`urgent`) and unsettled
 * finished chats (`done`), from every lane Focus left unfolded.
 *
 * Every agent chat that is not Working, Waiting, Snoozed, or Settled belongs
 * on the user's desk — matching the unfolded Focus sidebar 1:1. Urgent rows
 * (`Needs you`, overdue wakes, stale/stalled runs, unacknowledged failures)
 * come first so they land on page 1 of the Focus grid, followed by unsettled
 * Done rows.
 *
 * Busy-lane folding (`summarizeLaneFocus`) still uses `holdsOut` alone, so an
 * older unsettled Done row never stops a lane with live work from folding into
 * the Working shelf; once a lane folds, `foldedLaneIds` excludes it here too.
 * Plain shells are not agents and never get a tile. A nested row (subagent,
 * attached shell) gets a tile only while it asks for the user or a wake it
 * promised came due; a finished one is the parent's business. A finished helper
 * whose launcher is busy in its lane (`summarizeLaneFocus`) gets no tile
 * either.
 */
export function workFocusQueueBuckets(args: WorkFocusQueueArgs): WorkFocusQueueBuckets {
  const sessionsByLaneId = new Map<string, TerminalSessionSummary[]>();
  for (const session of args.sessions) {
    if (args.foldedLaneIds.has(session.laneId)) continue;
    const laneSessions = sessionsByLaneId.get(session.laneId);
    if (laneSessions) laneSessions.push(session);
    else sessionsByLaneId.set(session.laneId, [session]);
  }
  const laneBySessionId = new Map<string, LaneFocusRows>();
  for (const [laneId, laneSessions] of sessionsByLaneId) {
    const lane = laneFocusRows(
      laneSessions,
      (session) => isWorkRowSeen(session, args.seenAtBySessionId[session.id]),
      {
        filingBuckets: args.filingBuckets,
        laneWaiting: args.laneWaiting(laneId),
        nestedSessionIds: args.nestedSessionIds,
        busySubagentParentIds: args.busySubagentParentIds,
        nowMs: args.nowMs,
      },
    );
    for (const session of laneSessions) laneBySessionId.set(session.id, lane);
  }
  const urgent: string[] = [];
  const done: string[] = [];
  for (const session of args.sessions) {
    const lane = laneBySessionId.get(session.id);
    if (!lane || !isWorkAgentSession(session)) continue;
    const row = lane.rowBySessionId.get(session.id);
    if (!row) continue;
    if (row.status === "needs_you" || row.missedWake) {
      urgent.push(session.id);
      continue;
    }
    if (args.nestedSessionIds.has(session.id)) continue;
    if (deferredToBusyLauncher(session, row, lane.busyIds)) continue;
    // Urgent interrupts (stale/stalled runs, unacknowledged failures) lead;
    // remaining unsettled Done rows follow so the Focus count and grid match
    // everything on the user's desk.
    if (row.holdsOut) {
      urgent.push(session.id);
      continue;
    }
    if (row.status === "done") done.push(session.id);
  }
  return { urgent, done };
}

const EMPTY_FOCUS_SESSIONS: readonly TerminalSessionSummary[] = [];
const EMPTY_FOCUS_ID_SET: ReadonlySet<string> = new Set();

/**
 * Partition a roster into the Focus queue slices — ungrouped lane chats,
 * unfolded Workstream Group chats (plus nested children), active Leads (plus
 * nested children), and nested children/attached shells owned outside their
 * lane by a quiet or remote-nested parent — guarding each `.filter(...)` behind
 * a cheap `.some(...)` scan so the common case allocates nothing.
 */
export function selectFocusQueueSlices(args: {
  sessions: readonly TerminalSessionSummary[];
  /** Skip the ungrouped slice altogether (e.g. when a single foreign lane is folded). */
  skipUngrouped?: boolean;
  /** Focus-slice ownership set (live group roots + active Leads). */
  excludedFromUngroupedIds?: ReadonlySet<string>;
  /**
   * Optional lane-shape ownership set (computed without `liveGroupRootIds`).
   * Sessions present here and absent from `excludedFromUngroupedIds` are
   * nested rows whose parent is quiet (settled/snoozed grouped chat or Lead)
   * or nested on another machine: they are excluded from `ungrouped` (matching
   * their lane's `focusRoster`) and returned in `rescuedNested` for evaluation
   * with lane folding bypassed so an asking (`needs_you`) or overdue-wake row
   * still reaches Focus and Notch even when unrelated work folds its host lane.
   */
  laneOwnedOutsideIds?: ReadonlySet<string>;
  unfoldedGroupIds?: ReadonlySet<string>;
  activeLeadOwnedIds?: ReadonlySet<string>;
}): {
  ungrouped: readonly TerminalSessionSummary[];
  unfoldedGroup: readonly TerminalSessionSummary[];
  leads: readonly TerminalSessionSummary[];
  rescuedNested: readonly TerminalSessionSummary[];
} {
  const {
    sessions,
    skipUngrouped,
    excludedFromUngroupedIds,
    laneOwnedOutsideIds,
    unfoldedGroupIds,
    activeLeadOwnedIds,
  } = args;
  const hasUngroupedExclusions = Boolean(
    (excludedFromUngroupedIds && excludedFromUngroupedIds.size > 0)
    || (laneOwnedOutsideIds && laneOwnedOutsideIds.size > 0),
  );
  const isExcludedFromUngrouped = (id: string): boolean => Boolean(
    excludedFromUngroupedIds?.has(id) || laneOwnedOutsideIds?.has(id),
  );
  const ungrouped = skipUngrouped
    ? EMPTY_FOCUS_SESSIONS
    : hasUngroupedExclusions && sessions.some((session) => isExcludedFromUngrouped(session.id))
      ? sessions.filter((session) => !isExcludedFromUngrouped(session.id))
      : sessions;
  const unfoldedGroup = unfoldedGroupIds && unfoldedGroupIds.size > 0
    && sessions.some((session) => unfoldedGroupIds.has(session.id))
    ? sessions.filter((session) => unfoldedGroupIds.has(session.id))
    : EMPTY_FOCUS_SESSIONS;
  const leads = activeLeadOwnedIds && activeLeadOwnedIds.size > 0
    && sessions.some((session) => activeLeadOwnedIds.has(session.id))
    ? sessions.filter((session) => activeLeadOwnedIds.has(session.id))
    : EMPTY_FOCUS_SESSIONS;
  const rescuedNested = laneOwnedOutsideIds && laneOwnedOutsideIds.size > 0
    && laneOwnedOutsideIds !== excludedFromUngroupedIds
    && sessions.some((session) => laneOwnedOutsideIds.has(session.id) && !excludedFromUngroupedIds?.has(session.id))
    ? sessions.filter((session) => laneOwnedOutsideIds.has(session.id) && !excludedFromUngroupedIds?.has(session.id))
    : EMPTY_FOCUS_SESSIONS;
  return { ungrouped, unfoldedGroup, leads, rescuedNested };
}

export type WorkFocusOwnershipNesting = {
  excludedTopLevelIds: ReadonlySet<string>;
  nestedChildToRootParentId: ReadonlyMap<string, string>;
};

const EMPTY_ROOT_MAP: ReadonlyMap<string, string> = new Map();

/**
 * Merge `nestedChildToRootParentId` maps across all rosters in scope so a
 * remote attached shell (`remote:<device>:<subagent>`) on one machine can
 * flatten through a subagent nested on another machine to its owning Lead or
 * Workstream Group root. Returns the single map by reference when at most one
 * roster has nested children.
 */
export function mergeNestedChildToRootParentMaps(
  nestings: Iterable<{ nestedChildToRootParentId?: ReadonlyMap<string, string> } | undefined>,
): ReadonlyMap<string, string> {
  let merged: Map<string, string> | null = null;
  let single: ReadonlyMap<string, string> | null = null;
  for (const nesting of nestings) {
    const map = nesting?.nestedChildToRootParentId;
    if (!map || map.size === 0) continue;
    if (!merged) {
      if (!single) {
        single = map;
        continue;
      }
      merged = new Map(single);
    }
    for (const [childId, rootId] of map) merged.set(childId, rootId);
  }
  return merged ?? single ?? EMPTY_ROOT_MAP;
}

/**
 * Whether `session` is a visible (unarchived, unhidden) effective Lead that
 * forms a flattening boundary for its nested children and attached shells —
 * even while quiet (settled or snoozed).
 */
export function isVisibleEffectiveLead(
  session: TerminalSessionSummary | undefined,
  isLead: (session: TerminalSessionSummary) => boolean = isLeadSession,
): boolean {
  return Boolean(session && !session.archivedAt && !isHiddenFromWork(session) && isLead(session));
}

/**
 * Resolve a nested subagent or attached shell's unwrapped top-level root
 * parent id across rosters. Consults this roster's `nestedToRoot`, then
 * `crossRosterNestedToRoot` (merged across all online rosters), stopping early
 * if an ancestor is in `stopAtIds` or matches `shouldStopAt` (e.g. any visible
 * effective Lead, active or quiet, still owns its nested children and attached
 * terminals).
 */
export function resolveNestedRootParentId(args: {
  session: TerminalSessionSummary;
  nestedToRoot?: ReadonlyMap<string, string>;
  crossRosterNestedToRoot?: ReadonlyMap<string, string>;
  /** Ancestor ids that own their subtree directly (typically `activeLeadIds`). */
  stopAtIds?: ReadonlySet<string>;
  /** Optional predicate to stop early at additional owning ancestors (e.g. any visible effective Lead, active or quiet). */
  shouldStopAt?: (id: string) => boolean;
}): string | null {
  const { session, nestedToRoot, crossRosterNestedToRoot, stopAtIds, shouldStopAt } = args;
  // Omit `nestedToRoot` so an attached shell inspects its direct parent chat
  // against `stopAtIds` / `shouldStopAt` before walking `nestedToRoot`.
  const rawImmediate = nestedToRoot?.get(session.id)
    ?? attachedShellNestParentId(session);
  let cur = unwrapParentSessionId(rawImmediate);
  if (!cur || cur === session.id) return null;

  const seen = new Set<string>([session.id]);
  while (true) {
    if (seen.has(cur)) return null;
    if (stopAtIds?.has(cur) || shouldStopAt?.(cur)) return cur;
    seen.add(cur);
    const mapped = nestedToRoot?.get(cur) ?? crossRosterNestedToRoot?.get(cur);
    if (!mapped) return cur;
    const next = unwrapParentSessionId(mapped);
    if (!next || next === cur) return cur;
    cur = next;
  }
}

/**
 * Add to `into` every session of one roster that Work draws OUTSIDE its
 * ungrouped lane: an active Lead on the top Leads shelf, a top-level
 * Workstream Group member, and every nested subagent or attached shell filed
 * under either one.
 *
 * One rule, shared by the sidebar (`laneFocusByLaneId`) and the Notch desk
 * (`focusDesk`), so a running grouped chat or Lead cannot fold an ungrouped
 * lane on one surface while the other leaves it unfolded — which is how a Done
 * notification went missing for a chat Focus was already showing. Call it once
 * per roster (local, then each foreign machine's) with that roster's own
 * nesting.
 */
export function collectOwnedOutsideLaneIds(args: {
  sessions: readonly TerminalSessionSummary[];
  /** This roster's nesting; omitted when a foreign row has none. */
  nesting?: WorkFocusOwnershipNesting;
  /** Merged `nestedChildToRootParentId` across all rosters in scope for cross-machine root flattening. */
  crossRosterNestedToRoot?: ReadonlyMap<string, string>;
  /** Leads that sit on the top Leads shelf (unarchived, unsnoozed, unsettled). */
  activeLeadIds: ReadonlySet<string>;
  /** Every session in scope, by id, for resolving a nested row's root parent. */
  sessionById: ReadonlyMap<string, TerminalSessionSummary>;
  /** Effective Lead predicate (honoring optimistic promote/demote). Defaults to `isLeadSession`. */
  isLead?: (session: TerminalSessionSummary) => boolean;
  /**
   * Live Workstream Group root session ids across all rosters in scope
   * (`collectWorkGroupFocus(...).allSessionIds`).
   *
   * - **Omitted (lane-shape ownership — folding, quietness, shelving):** a
   *   nested subagent or attached shell is owned outside its lane whenever its
   *   resolved root parent is an unarchived, unhidden effective Lead (including
   *   quiet settled/snoozed Leads, even if nested under an outer chat) or a
   *   non-excluded Workstream Group member, so a running attached CLI under a
   *   quiet parent never folds an unrelated lane.
   * - **Provided (Focus-slice ownership):** stops flattening at any visible
   *   effective Lead (matching lane-shape ownership and `indexNestedSubagents`),
   *   then claims nested rows only when their root parent is in `activeLeadIds`
   *   or `liveGroupRootIds`, so rows under a quiet Lead or remote-nested parent
   *   stay distinguishable via `laneOwnedOutsideIds \ excludedFromUngroupedIds`
   *   (`rescuedNested`).
   */
  liveGroupRootIds?: ReadonlySet<string>;
  into: Set<string>;
}): void {
  const excluded = args.nesting?.excludedTopLevelIds ?? EMPTY_FOCUS_ID_SET;
  const nestedToRoot = args.nesting?.nestedChildToRootParentId;
  const checkLead = args.isLead ?? isLeadSession;
  // Stop at any visible effective Lead (active or quiet) in BOTH lane-shape
  // and Focus-slice ownership so a quiet nested Lead under a busy Workstream
  // Group never leaks its children/CLIs into that outer group's slice.
  const stopAtAnyVisibleLead = (id: string): boolean =>
    isVisibleEffectiveLead(args.sessionById.get(id), checkLead);
  for (const session of args.sessions) {
    if (args.activeLeadIds.has(session.id)) {
      args.into.add(session.id);
      continue;
    }
    if (!excluded.has(session.id)) {
      if (session.workGroup && !session.archivedAt && !isHiddenFromWork(session)) {
        args.into.add(session.id);
      }
      continue;
    }
    const rootParentId = resolveNestedRootParentId({
      session,
      nestedToRoot,
      crossRosterNestedToRoot: args.crossRosterNestedToRoot,
      stopAtIds: args.activeLeadIds,
      shouldStopAt: stopAtAnyVisibleLead,
    });
    if (!rootParentId) continue;
    if (args.activeLeadIds.has(rootParentId)) {
      args.into.add(session.id);
      continue;
    }
    if (args.liveGroupRootIds) {
      if (args.liveGroupRootIds.has(rootParentId)) args.into.add(session.id);
      continue;
    }
    const rootParent = args.sessionById.get(rootParentId);
    if (
      rootParent
      && !rootParent.archivedAt
      && !isHiddenFromWork(rootParent)
      && (checkLead(rootParent) || (Boolean(rootParent.workGroup) && !excluded.has(rootParentId)))
    ) {
      args.into.add(session.id);
    }
  }
}

/**
 * Add to `into` every session across `rosters` that is either a listed root id
 * itself or a nested subagent / attached shell whose unwrapped root parent is
 * in `rootIds`.
 *
 * Seeds `into` only with root ids actually present in `rosters` (never copying
 * unrelated cross-machine ids from `rootIds`), so single-roster callers such as
 * `focusDesk` can compare `unfoldedGroupOwnedIds.size` against
 * `allGroupOwnedIds.size` directly to detect whether that machine holds any
 * folded-group rows.
 */
export function collectNestedOwnedByRoots(args: {
  rosters: readonly {
    sessions: readonly TerminalSessionSummary[];
    nesting?: WorkFocusOwnershipNesting;
  }[];
  rootIds: ReadonlySet<string>;
  excludeIds?: ReadonlySet<string>;
  /** Ancestor ids that stop flattening (typically `activeLeadIds`). */
  stopAtIds?: ReadonlySet<string>;
  /** Optional predicate to stop flattening at additional owning ancestors (e.g. visible effective Leads). */
  shouldStopAt?: (id: string) => boolean;
  /** Precomputed cross-roster `nestedChildToRootParentId`; when omitted across multi-roster calls, merged from `rosters`. */
  crossRosterNestedToRoot?: ReadonlyMap<string, string>;
  into: Set<string>;
}): void {
  if (args.rootIds.size === 0) return;
  const crossRosterNestedToRoot = args.crossRosterNestedToRoot
    ?? (args.rosters.length > 1
      ? mergeNestedChildToRootParentMaps(args.rosters.map((roster) => roster.nesting))
      : undefined);
  for (const roster of args.rosters) {
    const excluded = roster.nesting?.excludedTopLevelIds;
    const nestedToRoot = roster.nesting?.nestedChildToRootParentId;
    for (const session of roster.sessions) {
      if (args.excludeIds?.has(session.id)) continue;
      if (args.rootIds.has(session.id)) {
        args.into.add(session.id);
        continue;
      }
      if (!excluded || excluded.size === 0 || !nestedToRoot || !excluded.has(session.id)) continue;
      const rootParentId = resolveNestedRootParentId({
        session,
        nestedToRoot,
        crossRosterNestedToRoot,
        stopAtIds: args.stopAtIds,
        shouldStopAt: args.shouldStopAt,
      });
      if (rootParentId && args.rootIds.has(rootParentId)) args.into.add(session.id);
    }
  }
}

export type AppendFocusQueueSlicesArgs = Omit<WorkFocusQueueArgs, "sessions" | "foldedLaneIds"> & {
  /** Optional base buckets (for example, from an ungrouped pass that respected `foldedLaneIds`). */
  base?: WorkFocusQueueBuckets;
  /** Slices evaluated with lane folding bypassed and deduplicated into the result in order. */
  slices: readonly (readonly TerminalSessionSummary[])[];
};

/**
 * Evaluate one or more Focus queue slices (with lane folding bypassed) and
 * append their urgent/done ids onto optional `base` buckets without duplicates.
 *
 * Lazily builds the dedup set only when a second non-empty source appends ids,
 * keeping the common no-group/no-Lead case allocation-free.
 */
export function appendFocusQueueSlices(args: AppendFocusQueueSlicesArgs): WorkFocusQueueBuckets {
  const base = args.base;
  const baseNonEmpty = Boolean(base && (base.urgent.length > 0 || base.done.length > 0));
  let urgent: string[] | null = null;
  let done: string[] | null = null;
  let seenIds: Set<string> | null = null;

  for (const slice of args.slices) {
    if (slice.length === 0) continue;
    const extra = workFocusQueueBuckets({
      sessions: slice,
      filingBuckets: args.filingBuckets,
      foldedLaneIds: EMPTY_FOCUS_ID_SET,
      laneWaiting: args.laneWaiting,
      seenAtBySessionId: args.seenAtBySessionId,
      nestedSessionIds: args.nestedSessionIds,
      busySubagentParentIds: args.busySubagentParentIds,
      nowMs: args.nowMs,
    });
    if (extra.urgent.length === 0 && extra.done.length === 0) continue;
    if (!urgent || !done) {
      if (!baseNonEmpty) {
        urgent = extra.urgent;
        done = extra.done;
        continue;
      }
      urgent = [...base!.urgent];
      done = [...base!.done];
    }
    if (!seenIds) {
      seenIds = new Set<string>([...urgent, ...done]);
    }
    for (const id of extra.urgent) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      urgent.push(id);
    }
    for (const id of extra.done) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      done.push(id);
    }
  }

  if (!urgent || !done) return base ?? { urgent: [], done: [] };
  if (base && urgent.length === base.urgent.length && done.length === base.done.length) return base;
  return { urgent, done };
}

export type EvaluatedWorkGroupMember = WorkGroupMemberFocusInput & {
  id: string;
  launcherId: string | null;
  sessionHoldsOut: boolean;
  canLiftAwaitingOwnWork: boolean;
};

export type WorkGroupFocusNesting = {
  excludedTopLevelIds: ReadonlySet<string>;
  subagentsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>;
  attachedShellsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>;
  nestedChildToRootParentId?: ReadonlyMap<string, string>;
};

export type WorkGroupFocusRoster = {
  sessions: readonly TerminalSessionSummary[];
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  isLanePinned: (laneId: string) => boolean;
  nesting?: WorkGroupFocusNesting;
};

export type WorkGroupFocusResult = {
  foldsByGroupKey: ReadonlyMap<string, boolean>;
  foldedSessionIds: ReadonlySet<string>;
  unfoldedSessionIds: ReadonlySet<string>;
  /** Every live Workstream Group root (`foldedSessionIds` union `unfoldedSessionIds`). */
  allSessionIds: ReadonlySet<string>;
  waitingSessionIds: ReadonlySet<string>;
};

export const EMPTY_WORK_GROUP_FOCUS: WorkGroupFocusResult = {
  foldsByGroupKey: new Map(),
  foldedSessionIds: new Set(),
  unfoldedSessionIds: new Set(),
  allSessionIds: new Set(),
  waitingSessionIds: new Set(),
};

function nestedChildHoldsOutGroup(
  child: TerminalSessionSummary,
  filingBucket: SessionFilingBucket | undefined,
  nowMs?: number,
): boolean {
  if (child.archivedAt || isHiddenFromWork(child)) return false;
  const childRow = workRowFocus({
    session: child,
    filingBucket,
    seen: true,
    nowMs,
  });
  // Matches `laneRowFocus`: nested rows can raise a hand, stall, or miss a
  // scheduled wake, but a nested failure never holds out.
  return Boolean(childRow?.holdsOut && !childRow.failed);
}

/**
 * Evaluate one live (unarchived, visible, non-snoozed, non-settled) session's
 * Focus contribution to its Workstream Group and its busy-launcher signal for
 * `awaitingOwnWorkAt` coordinators across rosters.
 */
export function evaluateWorkGroupFocusMember(args: {
  session: TerminalSessionSummary;
  filingBuckets: ReadonlyMap<string, SessionFilingBucket>;
  lanePinned: boolean;
  seenAtBySessionId: Readonly<Record<string, string>>;
  busySubagentParentIds?: ReadonlySet<string>;
  subagentsByParentId?: ReadonlyMap<string, TerminalSessionSummary[]>;
  attachedShellsByParentId?: ReadonlyMap<string, TerminalSessionSummary[]>;
  /** True when a cross-roster attached shell owned by this member holds the group out. */
  extraHoldsOut?: boolean;
  nowMs?: number;
}): EvaluatedWorkGroupMember {
  const { session, filingBuckets, lanePinned, seenAtBySessionId, busySubagentParentIds, nowMs } = args;
  const row = workRowFocus({
    session,
    filingBucket: filingBuckets.get(session.id),
    seen: isWorkRowSeen(session, seenAtBySessionId[session.id]),
    nowMs,
  });
  const nestedSubagents = args.subagentsByParentId?.get(session.id);
  const nestedShells = args.attachedShellsByParentId?.get(session.id);
  const anyNestedHoldsOut =
    Boolean(args.extraHoldsOut)
    || Boolean(nestedSubagents?.some((child) => nestedChildHoldsOutGroup(child, filingBuckets.get(child.id), nowMs)))
    || Boolean(nestedShells?.some((child) => isWorkAgentSession(child) && nestedChildHoldsOutGroup(child, filingBuckets.get(child.id), nowMs)));
  const sessionHoldsOut = Boolean(row?.holdsOut) || anyNestedHoldsOut;
  const agent = isWorkAgentSession(session);
  const isRunning = !sessionHoldsOut && agent && row?.status === "working";
  const isWaiting =
    !sessionHoldsOut
    && !isRunning
    && agent
    && (row?.status === "waiting" || (Boolean(row?.resting) && Boolean(busySubagentParentIds?.has(session.id))));
  const canLiftAwaitingOwnWork =
    !sessionHoldsOut
    && !isRunning
    && !isWaiting
    && agent
    && Boolean(row?.resting)
    && Boolean(session.awaitingOwnWorkAt);
  return {
    id: session.id,
    launcherId: sessionParentOrLauncherId(session),
    isRunning,
    isWaiting,
    holdsOut: sessionHoldsOut || lanePinned,
    sessionHoldsOut,
    canLiftAwaitingOwnWork,
  };
}

/**
 * Lift resting `awaitingOwnWorkAt` coordinators whose launched agent is busy
 * (propagating across chained coordinators without cycles).
 */
export function liftAwaitingOwnWorkCoordinators(
  awaitingCandidates: readonly EvaluatedWorkGroupMember[],
  busyLauncherIds: Set<string>,
): void {
  if (awaitingCandidates.length === 0 || busyLauncherIds.size === 0) return;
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

/**
 * Evaluate Workstream Group Focus folding across one or more rosters (local +
 * foreign machines) by canonical `workGroupKey`.
 *
 * Shared by the Work sidebar (`unfilteredWorkGroupFocus`) and the Notch desk
 * (`NotchDeskFeed` / `focusDesk`) so group folding, pinned-lane hold-outs,
 * pinned+settled members, nested hold-outs, and chained `awaitingOwnWorkAt`
 * coordinator lifting always agree across machines and surfaces.
 */
export function collectWorkGroupFocus(args: {
  rosters: readonly WorkGroupFocusRoster[];
  activeLeadIds: ReadonlySet<string>;
  seenAtBySessionId: Readonly<Record<string, string>>;
  busySubagentParentIds?: ReadonlySet<string>;
  /** Optional precomputed merged `nestedChildToRootParentId` across `rosters` (avoids re-merging). */
  crossRosterNestedToRoot?: ReadonlyMap<string, string>;
  /** Optional session lookup across rosters for Lead-boundary checks (built lazily from `rosters` when omitted). */
  sessionById?: ReadonlyMap<string, TerminalSessionSummary>;
  /** Effective Lead predicate (honoring optimistic promote/demote). Defaults to `isLeadSession`. */
  isLead?: (session: TerminalSessionSummary) => boolean;
  nowMs?: number;
}): WorkGroupFocusResult {
  let hasAnyGroup = false;
  for (const roster of args.rosters) {
    if (roster.sessions.some((session) => Boolean(session.workGroup))) {
      hasAnyGroup = true;
      break;
    }
  }
  if (!hasAnyGroup) return EMPTY_WORK_GROUP_FOCUS;

  const crossRosterNestedToRoot = args.crossRosterNestedToRoot
    ?? mergeNestedChildToRootParentMaps(args.rosters.map((roster) => roster.nesting));
  const checkLead = args.isLead ?? isLeadSession;
  let fallbackSessionById: Map<string, TerminalSessionSummary> | null = null;
  const stopAtAnyVisibleLead = (id: string): boolean => {
    let parent = args.sessionById?.get(id);
    if (!parent && !args.sessionById) {
      if (!fallbackSessionById) {
        fallbackSessionById = new Map();
        for (const r of args.rosters) {
          for (const s of r.sessions) fallbackSessionById.set(s.id, s);
        }
      }
      parent = fallbackSessionById.get(id);
    }
    return isVisibleEffectiveLead(parent, checkLead);
  };
  // Scan tucked (`excludedTopLevelIds`) attached agent CLIs across all rosters
  // so cross-machine (`remote:<device>:<chat>`) and foreign cross-lane CLIs
  // that are absent from the parent roster's `attachedShellsByParentId` still
  // hold their owning Workstream Group unfolded when asking, overdue, stalled,
  // or stale. Plain shells (`!isWorkAgentSession`) never get a Focus tile so a
  // quiet 3h dev server does not pin a remote group open; pulled-up local rows
  // (absent from `excludedTopLevelIds`) already surface on their own.
  const crossRosterHoldsOutParentIds = new Set<string>();
  for (const roster of args.rosters) {
    const excluded = roster.nesting?.excludedTopLevelIds;
    for (const session of roster.sessions) {
      if (!session.chatSessionId || isChatToolType(session.toolType) || !isWorkAgentSession(session)) continue;
      if (excluded && !excluded.has(session.id)) continue;
      if (!nestedChildHoldsOutGroup(session, roster.filingBuckets.get(session.id), args.nowMs)) continue;
      const rootParentId = resolveNestedRootParentId({
        session,
        nestedToRoot: roster.nesting?.nestedChildToRootParentId,
        crossRosterNestedToRoot,
        stopAtIds: args.activeLeadIds,
        shouldStopAt: stopAtAnyVisibleLead,
      });
      if (rootParentId) crossRosterHoldsOutParentIds.add(rootParentId);
    }
  }

  const membersByKey = new Map<string, EvaluatedWorkGroupMember[]>();
  const busyLauncherIds = new Set<string>();
  const awaitingCandidates: EvaluatedWorkGroupMember[] = [];

  for (const roster of args.rosters) {
    const excludedIds = roster.nesting?.excludedTopLevelIds ?? EMPTY_FOCUS_ID_SET;
    const subagentsByParentId = roster.nesting?.subagentsByParentId;
    const attachedShellsByParentId = roster.nesting?.attachedShellsByParentId;
    for (const session of roster.sessions) {
      if (session.archivedAt || isHiddenFromWork(session)) continue;
      const bucket = roster.filingBuckets.get(session.id);
      if (bucket === "snoozed" || filesAsSettled(bucket, session)) continue;
      const evaluated = evaluateWorkGroupFocusMember({
        session,
        filingBuckets: roster.filingBuckets,
        lanePinned: roster.isLanePinned(session.laneId),
        seenAtBySessionId: args.seenAtBySessionId,
        busySubagentParentIds: args.busySubagentParentIds,
        subagentsByParentId,
        attachedShellsByParentId,
        extraHoldsOut: crossRosterHoldsOutParentIds.has(session.id),
        nowMs: args.nowMs,
      });
      if (!evaluated.sessionHoldsOut && (evaluated.isRunning || evaluated.isWaiting)) {
        if (evaluated.launcherId && evaluated.launcherId !== session.id) {
          busyLauncherIds.add(evaluated.launcherId);
        }
      } else if (evaluated.canLiftAwaitingOwnWork) {
        awaitingCandidates.push(evaluated);
      }
      if (!session.workGroup || excludedIds.has(session.id) || args.activeLeadIds.has(session.id)) continue;
      const key = workGroupKey(session.workGroup);
      let list = membersByKey.get(key);
      if (!list) {
        list = [];
        membersByKey.set(key, list);
      }
      list.push(evaluated);
    }
  }

  liftAwaitingOwnWorkCoordinators(awaitingCandidates, busyLauncherIds);

  const foldsByGroupKey = new Map<string, boolean>();
  const foldedSessionIds = new Set<string>();
  const unfoldedSessionIds = new Set<string>();
  const allSessionIds = new Set<string>();
  const waitingSessionIds = new Set<string>();
  for (const [key, list] of membersByKey) {
    const folds = workGroupFolds(list);
    foldsByGroupKey.set(key, folds);
    for (const member of list) {
      allSessionIds.add(member.id);
      if (folds) foldedSessionIds.add(member.id);
      else unfoldedSessionIds.add(member.id);
      if (member.isWaiting) waitingSessionIds.add(member.id);
    }
  }
  return { foldsByGroupKey, foldedSessionIds, unfoldedSessionIds, allSessionIds, waitingSessionIds };
}
