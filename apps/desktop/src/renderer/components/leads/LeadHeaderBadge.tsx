import React, { useMemo } from "react";
import {
  LEAD_PROMOTION_MANAGED_THRESHOLD,
  type SessionLeadConfig,
} from "../../../shared/lead";
import {
  subagentKeepsParentBusy,
  unwrapParentSessionId,
} from "../../../shared/sessionSpawnNesting";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import {
  canonicalInputFromSummary,
  sessionCanonicalUiState,
  sessionNeedsYou,
  sessionStatusBucket,
} from "../../lib/terminalAttention";
import { projectStateKeyForBinding, useAppStore, useRootAppStore } from "../../state/appStore";
import { useSessionsForPin } from "../../state/crossMachineLanes";
import { LeadAvatar, deriveLeadAvatarState, useFreshlyDone } from "./LeadAvatar";
import { LeadPromotionCard } from "./LeadPromotionCard";
import {
  leadWorkOrWait,
  requestOpenLeadCustomize,
  resolveEffectiveLead,
  useOptimisticLeadVersion,
} from "./leadApi";

export type LeadHeaderStatus = {
  lead: SessionLeadConfig | null;
  sessionSummary: TerminalSessionSummary | null;
  isLeadRunning: boolean;
  /** Child chats at work, in any lane, and the subagents running inside the Lead's own session. */
  activeCrewCount: number;
  /** The titles of the child chats among them. */
  activeManagedTitles: readonly string[];
  managedCount: number;
  needsYou: boolean;
  hasFailed: boolean;
  /** At rest with nothing left to do. */
  isDone: boolean;
  /** Snoozed, or only watching a pull request or a monitor. */
  isWaiting: boolean;
};

/**
 * Derive Lead config + Lead vs. Crew live status for the open chat pane
 * using store reads only (zero polling, zero extra IPC).
 */
export function useChatLeadStatus(args: {
  sessionId: string | null | undefined;
  laneId: string | null | undefined;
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
  const optimisticVersion = useOptimisticLeadVersion();

  const sessionSummary = useMemo(() => {
    if (!sessionId || !localSessions?.length) return null;
    return localSessions.find((s) => s.id === sessionId) ?? null;
  }, [localSessions, sessionId]);

  const effectiveLead = useMemo(() => {
    void optimisticVersion;
    return resolveEffectiveLead(sessionId, sessionSummary?.lead);
  }, [optimisticVersion, sessionId, sessionSummary?.lead]);

  // Subscribe to cross-machine slices only when this session is a Lead.
  const crossMachineSlices = useRootAppStore((state) =>
    effectiveLead ? state.crossMachineLanesByMachineId : null,
  );

  return useMemo<LeadHeaderStatus>(() => {
    if (!sessionId) {
      return {
        lead: null,
        sessionSummary: null,
        isLeadRunning: false,
        activeCrewCount: 0,
        activeManagedTitles: [],
        managedCount: 0,
        needsYou: false,
        hasFailed: false,
        isDone: false,
        isWaiting: false,
      };
    }

    const nowMs = Date.now();
    const seen = new Set<string>();
    let activeCrewCount = nativeSubagentCount;
    const activeManagedTitles: string[] = [];
    let managedCount = 0;
    let needsYou = leadNeedsInput
      || (sessionSummary ? sessionNeedsYou(canonicalInputFromSummary(sessionSummary)) : false);
    const leadState = sessionSummary ? sessionCanonicalUiState(canonicalInputFromSummary(sessionSummary)) : null;
    let hasFailed = leadState?.phase === "failed";
    const isWaiting = !isLeadTurnRunning && sessionSummary != null && leadState != null
      && leadWorkOrWait(sessionSummary, leadState.phase, leadState.liveness, nowMs).isWaiting;

    const inspectChild = (candidate: TerminalSessionSummary, isForeign: boolean) => {
      if (candidate.id === sessionId || candidate.archivedAt || seen.has(candidate.id)) return;
      if (candidate.spawnKind !== "subagent") return;
      if (unwrapParentSessionId(candidate.orchestrationParentSessionId) !== sessionId) return;
      seen.add(candidate.id);
      if (isForeign || (sessionSummary?.laneId && candidate.laneId !== sessionSummary.laneId)) {
        managedCount += 1;
      }
      const phase = sessionCanonicalUiState(canonicalInputFromSummary(candidate)).phase;
      if (phase === "needs_you" || sessionNeedsYou(canonicalInputFromSummary(candidate))) {
        needsYou = true;
      }
      if (phase === "failed") hasFailed = true;
      if (
        subagentKeepsParentBusy(candidate, nowMs)
        || sessionStatusBucket(canonicalInputFromSummary(candidate)) === "running"
      ) {
        activeCrewCount += 1;
        activeManagedTitles.push(primarySessionLabel(candidate));
      }
    };

    if (localSessions?.length) {
      for (const s of localSessions) inspectChild(s, false);
    }
    if (crossMachineSlices) {
      for (const slice of Object.values(crossMachineSlices)) {
        for (const s of slice.sessions) inspectChild(s, true);
      }
    }

    const isDone =
      !isLeadTurnRunning
      && activeCrewCount === 0
      && !needsYou
      && !hasFailed
      && leadState != null
      && leadState.phase !== "running";

    return {
      lead: effectiveLead,
      sessionSummary,
      isLeadRunning: isLeadTurnRunning,
      activeCrewCount,
      activeManagedTitles,
      managedCount,
      needsYou,
      hasFailed,
      isDone,
      isWaiting,
    };
  }, [
    crossMachineSlices,
    effectiveLead,
    isLeadTurnRunning,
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
  const freshlyDone = useFreshlyDone(status.isDone, status.sessionSummary?.lastActivityAt);
  if (!status.lead) return null;

  const { state, mood } = deriveLeadAvatarState({ ...status, isDone: freshlyDone });

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        requestOpenLeadCustomize({
          sessionId,
          anchor: { x: rect.left, y: rect.bottom + 6 },
          binding,
        });
      }}
      title="Customize avatar"
      aria-label="Customize Lead avatar"
      data-testid="lead-header-avatar-button"
      // The header draws accessories after the title; the Lead's face leads it.
      className="order-first inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-fg/[0.07]"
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
  );
});

export function LeadPromotionSlot({
  sessionId,
  sessionTitle,
  status,
  binding,
}: {
  sessionId: string | null | undefined;
  sessionTitle: string;
  status: LeadHeaderStatus;
  binding?: OpenProjectBinding | null;
}) {
  if (!sessionId || status.lead || status.managedCount < LEAD_PROMOTION_MANAGED_THRESHOLD) {
    return null;
  }
  return (
    <LeadPromotionCard
      sessionId={sessionId}
      sessionTitle={sessionTitle}
      managedCount={status.managedCount}
      binding={binding}
    />
  );
}
