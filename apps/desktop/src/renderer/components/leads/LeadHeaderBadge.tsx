import React, { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import {
  localProjectBindingForRoot,
  projectStateKeyForBinding,
  useAppStore,
  useRootAppStore,
} from "../../state/appStore";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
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
  const tabBound = useAppStore(useShallow((state) => {
    const key = projectStateKeyForBinding(state.projectBinding, state.project?.rootPath ?? rootPath ?? null);
    return {
      binding: state.projectBinding,
      projectRoot: state.project?.rootPath ?? null,
      projectName: state.project?.displayName ?? null,
      stateKey: key || null,
      sessions: key ? state.sessionsCacheByProject[key] ?? null : null,
    };
  }));
  const localSessions = pinnedSessions ?? tabBound.sessions;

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
    const isLeadOnBoundMachine = !binding
      || (tabBound.binding != null && binding.key === tabBound.binding.key)
      || (tabBound.stateKey != null && projectStateKeyForBinding(binding) === tabBound.stateKey);
    const boundForeign = !isLeadOnBoundMachine && sessionId && tabBound.sessions?.length
      ? managedChildrenByParent(tabBound.sessions).get(sessionId) ?? []
      : [];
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
    const crew = summarizeLeadCrew(sessionSummary, [...local, ...foreign], Date.now(), {
      isTurnRunning: isLeadTurnRunning,
      needsInput: leadNeedsInput,
      nativeSubagentCount,
    });
    const tabEffectiveBinding = tabBound.binding
      ?? (tabBound.projectRoot
        ? localProjectBindingForRoot(tabBound.projectRoot, tabBound.projectName || tabBound.projectRoot)
        : null);
    const waitingId = crew.waitingThread?.id ?? null;
    const waitingThreadBinding = waitingId
      ? localIds.has(waitingId)
        ? (binding ?? tabEffectiveBinding)
        : boundForeignIds.has(waitingId)
          ? tabEffectiveBinding
          : null
      : null;
    return {
      ...crew,
      lead,
      sessionSummary,
      activeManagedTitles: crew.activeThreads.map(primarySessionLabel),
      managedCount: foreign.length
        + local.filter((child) => sessionSummary?.laneId && child.laneId !== sessionSummary.laneId).length,
      waitingThreadBinding,
    };
  }, [
    binding,
    foreignChildren,
    isLeadTurnRunning,
    lead,
    leadNeedsInput,
    localSessions,
    nativeSubagentCount,
    sessionId,
    sessionSummary,
    tabBound.binding,
    tabBound.projectName,
    tabBound.projectRoot,
    tabBound.sessions,
    tabBound.stateKey,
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
