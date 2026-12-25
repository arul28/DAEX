import React, { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import {
  projectStateKeyForBinding,
  useAppStore,
  useRootAppStore,
} from "../../state/appStore";
import { useTurnStallClock } from "../../lib/useTurnStallClock";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";
import { LeadCustomizePopover } from "./LeadCustomizePopover";
import {
  managedChildrenInSessions,
  managedChildrenOnOtherMachines,
  summarizeLeadCrew,
  useActiveTabBinding,
  useEffectiveSessionLead,
  type LeadCrewSummary,
} from "./leadApi";

const NO_CLOCK_SESSIONS: readonly TerminalSessionSummary[] = [];

export type LeadHeaderStatus = LeadCrewSummary & {
  lead: SessionLeadConfig | null;
  sessionSummary: TerminalSessionSummary | null;
  /** The titles of the child chats at work. */
  activeManagedTitles: readonly string[];
  /** The status line of the one child chat at work; null when several work. */
  onlyThreadNote: string | null;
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
}): LeadHeaderStatus {
  const { sessionId, binding, rootPath, isLeadTurnRunning, leadNeedsInput, nativeSubagentCount } = args;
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
  // Only subscribe to this session's managed children on the active tab's machine
  // so unrelated local updates never re-render remote/Cloud chat panes.
  const boundForeign = useAppStore(useShallow((state) => {
    if (isLeadOnBoundMachine || !sessionId) return managedChildrenInSessions(null, null);
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? rootPath ?? null);
    return managedChildrenInSessions(key ? state.sessionsCacheByProject[key] : null, sessionId);
  }));
  // Before promotion too: a crew on other machines counts toward offering it.
  const foreignChildren = useRootAppStore(useShallow((state) =>
    managedChildrenOnOtherMachines(state.crossMachineLanesByMachineId, sessionId)));

  // A wake that comes due or a run that goes stale changes the status with no new data.
  const clockSessions = useMemo(() => (lead && sessionSummary
    ? [sessionSummary, ...managedChildrenInSessions(localSessions, sessionId), ...boundForeign, ...foreignChildren]
    : NO_CLOCK_SESSIONS), [boundForeign, foreignChildren, lead, localSessions, sessionId, sessionSummary]);
  const nowMs = useTurnStallClock(clockSessions);

  return useMemo<LeadHeaderStatus>(() => {
    const local = managedChildrenInSessions(localSessions, sessionId);
    const seenIds = new Set<string>();
    const localIds = new Set<string>();
    for (const child of local) {
      seenIds.add(child.id);
      localIds.add(child.id);
      const rawId = savedTerminalAddress(child.id)?.sessionId;
      if (rawId) {
        seenIds.add(rawId);
        localIds.add(rawId);
      }
    }
    const boundForeignIds = new Set<string>();
    const foreign: TerminalSessionSummary[] = [];
    for (const child of boundForeign) {
      const rawId = savedTerminalAddress(child.id)?.sessionId;
      if (seenIds.has(child.id) || (rawId && seenIds.has(rawId))) continue;
      seenIds.add(child.id);
      boundForeignIds.add(child.id);
      if (rawId) {
        seenIds.add(rawId);
        boundForeignIds.add(rawId);
      }
      foreign.push(child);
    }
    for (const child of foreignChildren) {
      const rawId = savedTerminalAddress(child.id)?.sessionId;
      if (seenIds.has(child.id) || (rawId && seenIds.has(rawId))) continue;
      seenIds.add(child.id);
      if (rawId) seenIds.add(rawId);
      foreign.push(child);
    }
    const crew = summarizeLeadCrew(sessionSummary, [...local, ...foreign], nowMs, {
      isTurnRunning: isLeadTurnRunning,
      needsInput: leadNeedsInput,
      nativeSubagentCount,
    });
    const waitingId = crew.waitingThread?.id ?? null;
    const waitingThreadBinding = waitingId
      ? localIds.has(waitingId)
        ? (binding ?? tabBindingInfo.binding)
        : boundForeignIds.has(waitingId)
          ? tabBindingInfo.binding
          : null
      : null;
    return {
      ...crew,
      lead,
      sessionSummary,
      activeManagedTitles: crew.activeThreads.map(primarySessionLabel),
      onlyThreadNote: crew.activeCrewCount === 1 ? crew.activeThreads[0]?.statusNote ?? null : null,
      managedCount: foreign.length
        + local.filter((child) => sessionSummary?.laneId && child.laneId !== sessionSummary.laneId).length,
      waitingThreadBinding,
    };
  }, [
    binding,
    boundForeign,
    foreignChildren,
    isLeadTurnRunning,
    lead,
    leadNeedsInput,
    localSessions,
    nativeSubagentCount,
    nowMs,
    sessionId,
    sessionSummary,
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
