import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionLeadConfig } from "../../../shared/lead";
import type {
  LeadActivityBucket,
  LeadScheduledWorkInput,
} from "../../../shared/leadOperationalState";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import {
  projectStateKeyForBinding,
  useAppStore,
  useRootAppStore,
} from "../../state/appStore";
import { useTurnStallClock } from "../../lib/useTurnStallClock";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import { LeadAvatar, deriveLeadAvatarState } from "./LeadAvatar";
import { LeadCustomizePopover } from "./LeadCustomizePopover";
import { useLaunchingLeadChildren } from "./leadLaunches";
import {
  childIndexOfMachines,
  childIndexOfSessions,
  crewAsksOnGoneComputers,
  crewOf,
  summarizeLeadCrew,
  useActiveTabBinding,
  useEffectiveSessionLead,
  type LeadCrewSummary,
} from "./leadApi";

const NO_SESSIONS: readonly TerminalSessionSummary[] = [];

/**
 * Brief transition grace after the last active helper finishes so child
 * completion → host report → Lead wake does not flicker through idle.
 * Cancelled immediately when the Lead starts, fails, asks, or is stopped.
 */
const CHILD_TO_LEAD_HANDOFF_GRACE_MS = 1_200;

export type LeadHeaderStatus = LeadCrewSummary & {
  lead: SessionLeadConfig | null;
  sessionSummary: TerminalSessionSummary | null;
  /** True during the brief window between a helper completing and the Lead waking. */
  handingOff: boolean;
  /** Child chats outside this chat's own lane. */
  managedCount: number;
  /** Known machine binding for `waitingThread` when it lives on the Lead's or active tab's machine. */
  waitingThreadBinding: OpenProjectBinding | null;
  /** First unresolved failed child thread, if any. */
  failedThread: TerminalSessionSummary | null;
  /** Known machine binding for `failedThread` when it lives on the Lead's or active tab's machine. */
  failedThreadBinding: OpenProjectBinding | null;
};

/**
 * Derive Lead config + Lead vs. Crew live status for the open chat pane
 * using store reads only (zero polling, zero extra IPC).
 */
export function useChatLeadStatus(args: {
  sessionId: string | null | undefined;
  binding: OpenProjectBinding | null | undefined;
  rootPath: string | null | undefined;
  isLeadTurnRunning: boolean;
  compacting?: boolean;
  leadNeedsInput: boolean;
  /** Provider-native subagents at work in this session; they can outlive the turn that started them. */
  nativeSubagents?: readonly { id: string; name: string; activity?: LeadActivityBucket | null }[];
  nativeSubagentCount?: number;
  /** The child chats whose card this thread shows. */
  shownCardIds?: ReadonlySet<string>;
  /** Live durable schedules for this open Lead (reflects creates/cancels/pauses immediately). */
  scheduledWork?: readonly LeadScheduledWorkInput[];
  scheduledWorkPaused?: boolean;
  /** Meaningful label of a running monitored background task on the Lead, when known. */
  runningMonitorLabel?: string | null;
}): LeadHeaderStatus {
  const {
    sessionId,
    binding,
    rootPath,
    isLeadTurnRunning,
    compacting,
    leadNeedsInput,
    nativeSubagents,
    nativeSubagentCount,
    shownCardIds,
    scheduledWork,
    scheduledWorkPaused,
    runningMonitorLabel,
  } = args;
  const pinnedSessions = useSessionsForPin(binding ?? null);
  const boundSessions = useAppStore((state) => {
    if (binding) return null;
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? rootPath ?? null);
    return key ? state.sessionsCacheByProject[key] ?? null : null;
  });
  const localSessions = pinnedSessions ?? boundSessions;

  const sessionSummary = useMemo(() => {
    if (!sessionId || !localSessions?.length) return null;
    return localSessions.find((s) => s.id === sessionId) ?? null;
  }, [localSessions, sessionId]);
  const lead = useEffectiveSessionLead(sessionId, sessionSummary?.lead);
  const tabBindingInfo = useActiveTabBinding(true, rootPath);
  const isLeadOnBoundMachine = !binding
    || (tabBindingInfo.binding != null && binding.key === tabBindingInfo.binding.key)
    || (tabBindingInfo.stateKey != null && projectStateKeyForBinding(binding) === tabBindingInfo.stateKey);
  const isLead = lead != null;
  // Of the active tab's machine, only the chats an agent started: unrelated
  // local updates never re-render remote/Cloud chat panes.
  const boundChildren = useAppStore(useShallow((state) => {
    if (isLeadOnBoundMachine || !sessionId) return NO_SESSIONS;
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? rootPath ?? null);
    const byParent = childIndexOfSessions(key ? state.sessionsCacheByProject[key] : null);
    return isLead ? [...byParent.values()].flat() : byParent.get(sessionId) ?? NO_SESSIONS;
  }));
  // Its lanes still in setup are in no list yet. Last, so a listed chat wins over its stand-in.
  const launching = useLaunchingLeadChildren(sessionId, isLead);
  // Before promotion too: a crew on other machines counts toward offering it.
  const crew = useRootAppStore(useShallow((state) => crewOf(sessionId, [
    childIndexOfSessions(localSessions),
    childIndexOfSessions(boundChildren),
    childIndexOfMachines(state.crossMachineLanesByMachineId),
    childIndexOfSessions(launching),
  ], isLead)));
  const goneAsks = useRootAppStore(useShallow((state) => crewAsksOnGoneComputers(crew, state.crossMachineLanesByMachineId)));
  const statusCrew = useMemo(() => (goneAsks.length ? crew.filter((child) => !goneAsks.includes(child)) : crew), [crew, goneAsks]);

  // A wake that comes due or a run that goes stale changes the status with no new data.
  const clockSessions = useMemo(
    () => (lead && sessionSummary ? [sessionSummary, ...crew] : NO_SESSIONS),
    [crew, lead, sessionSummary],
  );
  const nowMs = useTurnStallClock(clockSessions);
  const localIds = useMemo(() => new Set(localSessions?.map((session) => session.id)), [localSessions]);

  const summary = useMemo(() => summarizeLeadCrew(sessionSummary, statusCrew, nowMs, {
    isTurnRunning: isLeadTurnRunning,
    compacting,
    needsInput: leadNeedsInput,
    nativeSubagents,
    nativeSubagentCount,
    shownCardIds,
    scheduledWork,
    scheduledWorkPaused,
    runningMonitorLabel,
  }), [
    compacting,
    isLeadTurnRunning,
    leadNeedsInput,
    nativeSubagentCount,
    nativeSubagents,
    nowMs,
    runningMonitorLabel,
    scheduledWork,
    scheduledWorkPaused,
    sessionSummary,
    shownCardIds,
    statusCrew,
  ]);

  // Brief handoff grace when the last active helper completes so child-complete
  // → Lead-wake does not flash idle in between. Never holds after an explicit Stop.
  // Managed via a ref timer so unrelated re-renders while the grace is active
  // cannot cancel the timeout and leave `handingOff` stuck at true.
  const [handingOff, setHandingOff] = useState(false);
  const handoffTimerRef = useRef<number | null>(null);
  const prevActiveCrewRef = useRef<{ sessionId: string | null; count: number }>({
    sessionId: sessionId ?? null,
    count: 0,
  });
  const interrupted = sessionSummary?.lastTurnInterrupted === true || sessionSummary?.status === "disposed";
  useEffect(() => {
    const clearHandoffTimer = () => {
      if (handoffTimerRef.current != null) {
        window.clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = null;
      }
    };
    const currentId = sessionId ?? null;
    const prev = prevActiveCrewRef.current;
    const sameSession = prev.sessionId === currentId;
    const droppedToZero = sameSession && prev.count > 0 && summary.activeCrewCount === 0;
    prevActiveCrewRef.current = { sessionId: currentId, count: summary.activeCrewCount };

    if (!sameSession || !lead || summary.isLeadRunning || summary.activeCrewCount > 0 || summary.needsYou || summary.hasFailed || interrupted) {
      clearHandoffTimer();
      setHandingOff(false);
      return;
    }
    if (!droppedToZero) return;
    clearHandoffTimer();
    setHandingOff(true);
    handoffTimerRef.current = window.setTimeout(() => {
      handoffTimerRef.current = null;
      setHandingOff(false);
    }, CHILD_TO_LEAD_HANDOFF_GRACE_MS);
  }, [
    interrupted,
    lead,
    sessionId,
    summary.activeCrewCount,
    summary.hasFailed,
    summary.isLeadRunning,
    summary.needsYou,
  ]);
  useEffect(() => () => {
    if (handoffTimerRef.current != null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
  }, []);

  return useMemo<LeadHeaderStatus>(() => {
    const resolveBinding = (targetId: string | null): OpenProjectBinding | null => {
      if (!targetId) return null;
      if (localIds.has(targetId)) return binding ?? tabBindingInfo.binding;
      if (boundChildren.some((child) => child.id === targetId)) return tabBindingInfo.binding;
      return null;
    };
    const waitingId = summary.waitingThread?.id ?? null;
    const failedThread = summary.unresolvedFailedThreads[0] ?? null;
    return {
      ...summary,
      lead,
      sessionSummary,
      handingOff,
      managedCount: crew.filter((child) => !localIds.has(child.id)
        || (sessionSummary?.laneId && child.laneId !== sessionSummary.laneId)).length,
      waitingThreadBinding: resolveBinding(waitingId),
      failedThread,
      failedThreadBinding: resolveBinding(failedThread?.id ?? null),
    };
  }, [
    binding,
    boundChildren,
    crew,
    handingOff,
    lead,
    localIds,
    sessionSummary,
    summary,
    tabBindingInfo.binding,
  ]);
}

/**
 * A Lead's header is its avatar beside the chat title, held still: the shelf's
 * and the footer's copies move. The avatar shows
 * how the Lead is doing (`LeadWorkingFooter` says what it does), and a click
 * opens `LeadCustomizePopover`.
 */
export const LeadHeaderAccessory = React.memo(function LeadHeaderAccessory({
  sessionId,
  title,
  status,
  binding = null,
  computerAway = null,
}: {
  sessionId: string;
  title: string;
  status: LeadHeaderStatus;
  binding?: OpenProjectBinding | null;
  /** The chat's DAEX Cloud computer sleeps or is deleted: the role can't be changed there now. */
  computerAway?: "asleep" | "gone" | null;
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  // The picker goes with its computer, and doesn't come back by itself with it.
  if (anchor && computerAway) setAnchor(null);
  if (!status.lead) return null;

  const { state, mood } = deriveLeadAvatarState({ ...status, isDone: false });

  const session = status.sessionSummary;
  return (
    // The header draws accessories after the title; the Lead's face leads it.
    <span className="order-first inline-flex shrink-0">
      <button
        type="button"
        // Without its row there is nothing to edit yet.
        disabled={!session || computerAway !== null}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left, y: rect.bottom + 6 });
        }}
        title={computerAway === "asleep" ? "Wake to change" : session && !computerAway ? "Customize avatar" : undefined}
        aria-label="Customize Lead avatar"
        data-testid="lead-header-avatar-button"
        className="inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors enabled:hover:bg-fg/[0.07]"
      >
        <LeadAvatar
          lead={status.lead}
          seed={title || sessionId}
          size={28}
          state={state}
          mood={mood}
          still
        />
      </button>
      {anchor && session && !computerAway ? (
        // A portal's clicks still bubble here in React, and the header acts on clicks.
        <span
          className="contents"
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        >
          <LeadCustomizePopover
            key={session.id}
            session={session}
            anchor={anchor}
            binding={binding}
            onClose={() => setAnchor(null)}
          />
        </span>
      ) : null}
    </span>
  );
});
