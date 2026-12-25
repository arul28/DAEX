import React, { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { projectStateKeyForBinding, useAppStore, useRootAppStore } from "../../state/appStore";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";
import { LeadCustomizePopover } from "./LeadCustomizePopover";
import {
  managedChildrenByParent,
  managedChildrenOnOtherMachines,
  summarizeLeadCrew,
  useEffectiveSessionLead,
  type LeadCrewSummary,
} from "./leadApi";

export type LeadHeaderStatus = LeadCrewSummary & {
  lead: SessionLeadConfig | null;
  sessionSummary: TerminalSessionSummary | null;
  /** The titles of the child chats at work. */
  activeManagedTitles: readonly string[];
  /** Child chats outside this chat's own lane. */
  managedCount: number;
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
    const key = projectStateKeyForBinding(null, rootPath ?? null);
    return key ? state.sessionsCacheByProject[key] ?? null : null;
  });
  const localSessions = pinnedSessions ?? boundSessions;

  const sessionSummary = useMemo(() => {
    if (!sessionId || !localSessions?.length) return null;
    return localSessions.find((s) => s.id === sessionId) ?? null;
  }, [localSessions, sessionId]);
  const lead = useEffectiveSessionLead(sessionId, sessionSummary?.lead);
  // Before promotion too: a crew on other machines counts toward offering it.
  const foreignChildren = useRootAppStore(useShallow((state) =>
    managedChildrenOnOtherMachines(state.crossMachineLanesByMachineId, sessionId)));

  return useMemo<LeadHeaderStatus>(() => {
    const local = sessionId ? managedChildrenByParent(localSessions ?? []).get(sessionId) ?? [] : [];
    const localIds = new Set(local.map((child) => child.id));
    const foreign = foreignChildren.filter((child) => !localIds.has(child.id));
    const crew = summarizeLeadCrew(sessionSummary, [...local, ...foreign], Date.now(), {
      isTurnRunning: isLeadTurnRunning,
      needsInput: leadNeedsInput,
      nativeSubagentCount,
    });
    return {
      ...crew,
      lead,
      sessionSummary,
      activeManagedTitles: crew.activeThreads.map(primarySessionLabel),
      managedCount: foreign.length
        + local.filter((child) => sessionSummary?.laneId && child.laneId !== sessionSummary.laneId).length,
    };
  }, [
    foreignChildren,
    isLeadTurnRunning,
    lead,
    leadNeedsInput,
    localSessions,
    nativeSubagentCount,
    sessionId,
    sessionSummary,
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
}: {
  sessionId: string;
  title: string;
  status: LeadHeaderStatus;
  binding?: OpenProjectBinding | null;
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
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
        disabled={!session}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left, y: rect.bottom + 6 });
        }}
        title={session ? "Customize avatar" : undefined}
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
      {anchor && session ? (
        // A portal's clicks still bubble here in React, and the header acts on clicks.
        <span
          className="contents"
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        >
          <LeadCustomizePopover session={session} anchor={anchor} binding={binding} onClose={() => setAnchor(null)} />
        </span>
      ) : null}
    </span>
  );
});
