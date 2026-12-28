import React, { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { sessionStatusPresentation } from "../../../shared/sessionStatusPresentation";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import {
  projectStateKeyForBinding,
  useAppStore,
  useRootAppStore,
} from "../../state/appStore";
import { useTurnStallClock } from "../../lib/useTurnStallClock";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";
import { LeadCustomizePopover } from "./LeadCustomizePopover";
import { useLaunchingLeadChildren } from "./leadLaunches";
import {
  childIndexOfMachines,
  childIndexOfSessions,
  crewOf,
  summarizeLeadCrew,
  useActiveTabBinding,
  useEffectiveSessionLead,
  type LeadCrewSummary,
} from "./leadApi";

const NO_SESSIONS: readonly TerminalSessionSummary[] = [];

export type LeadHeaderStatus = LeadCrewSummary & {
  lead: SessionLeadConfig | null;
  sessionSummary: TerminalSessionSummary | null;
  /** The titles of the child chats at work. */
  activeManagedTitles: readonly string[];
  /** A single child's own note, or the latest live phase among several. */
  crewProgress: string | null;
  /** Child chats outside this chat's own lane. */
  managedCount: number;
  /** Known machine binding for `waitingThread` when it lives on the Lead's or active tab's machine. */
  waitingThreadBinding: OpenProjectBinding | null;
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
  leadNeedsInput: boolean;
  /** Provider-native subagents at work in this session; they can outlive the turn that started them. */
  nativeSubagentCount: number;
  /** The child chats whose card this thread shows. */
  shownCardIds?: ReadonlySet<string>;
}): LeadHeaderStatus {
  const { sessionId, binding, rootPath, isLeadTurnRunning, leadNeedsInput, nativeSubagentCount, shownCardIds } = args;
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

  // A wake that comes due or a run that goes stale changes the status with no new data.
  const clockSessions = useMemo(
    () => (lead && sessionSummary ? [sessionSummary, ...crew] : NO_SESSIONS),
    [crew, lead, sessionSummary],
  );
  const nowMs = useTurnStallClock(clockSessions);
  const localIds = useMemo(() => new Set(localSessions?.map((session) => session.id)), [localSessions]);

  return useMemo<LeadHeaderStatus>(() => {
    const summary = summarizeLeadCrew(sessionSummary, crew, nowMs, {
      isTurnRunning: isLeadTurnRunning,
      needsInput: leadNeedsInput,
      nativeSubagentCount,
      shownCardIds,
    });
    // Use the same live reports as Work. A crew member on a watch or waiting
    // for input never enters activeThreads. Don't infer progress from age.
    let crewProgress: string | null = null;
    let newest = 0;
    for (const child of summary.activeThreads) {
      const report = child.activityStatus;
      if (!report || !child.currentTurnStartedAt || report.value === "compaction_failed") continue;
      const at = Date.parse(report.updatedAt);
      if (!(at >= Date.parse(child.currentTurnStartedAt) && at > newest)) continue;
      const phase = sessionStatusPresentation("running", {}, { activityStatus: report, currentTurnStartedAt: child.currentTurnStartedAt });
      if (!phase?.activityDetail) continue;
      crewProgress = phase.label.replace(/…$/, "") + " · " + primarySessionLabel(child);
      newest = at;
    }
    const waitingId = summary.waitingThread?.id ?? null;
    const waitingThreadBinding = waitingId
      ? localIds.has(waitingId)
        ? (binding ?? tabBindingInfo.binding)
        : boundChildren.some((child) => child.id === waitingId)
          ? tabBindingInfo.binding
          : null
      : null;
    return {
      ...summary,
      lead,
      sessionSummary,
      activeManagedTitles: summary.activeThreads.map(primarySessionLabel),
      crewProgress: summary.activeCrewCount === 1 ? summary.activeThreads[0]?.statusNote?.trim() || crewProgress : crewProgress,
      managedCount: crew.filter((child) => !localIds.has(child.id)
        || (sessionSummary?.laneId && child.laneId !== sessionSummary.laneId)).length,
      waitingThreadBinding,
    };
  }, [
    binding,
    boundChildren,
    crew,
    isLeadTurnRunning,
    lead,
    leadNeedsInput,
    localIds,
    nativeSubagentCount,
    nowMs,
    sessionSummary,
    shownCardIds,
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
  const freshlyDone = useFreshlyDone(status.isDone, status.sessionSummary?.lastActivityAt);
  if (!status.lead) return null;

  const { state, mood } = deriveLeadAvatarState({ ...status, isDone: freshlyDone });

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
