import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Alarm,
  CaretDown,
  CaretRight,
  Clock,
  Eye,
  GitPullRequest,
  XCircle,
} from "@phosphor-icons/react";
import {
  DEFAULT_LEAD_AVATAR_COLOR,
  normalizeLeadHexColor,
  type SessionLeadConfig,
} from "../../../shared/lead";
import {
  leadActivityBucketLabel,
  type LeadActiveHelper,
  type LeadActivityBucket,
  type LeadCrewActivityLine,
  type LeadPassiveWait,
} from "../../../shared/leadOperationalState";
import { SESSION_TONE_TEXT_CLASS } from "../../../shared/sessionStatusPresentation";
import type { OperatorNavigationSuggestion } from "../../../shared/types";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";
import { subscribeToTicker } from "../../lib/ticker";
import { useAppearanceStore } from "../../state/appearanceStore";
import { ChatCommandBackgroundAction, latestBackgroundableEntry } from "../chat/ChatCommandBackgroundAction";
import { ChatToolActivityDetails, runningToolProgress } from "../chat/ChatWorkLogBlock";
import type { ChatWorkLogEntry } from "../chat/chatTranscriptRows";
import { cn } from "../ui/cn";
import type { DaexActivityKind } from "../ui/daexActivityGlyph";
import { ThinkingIndicator } from "../ui/ThinkingIndicator";
import { LeadWorkingAvatar, leadContrastTone } from "./LeadWorkingAvatar";
import "./leadWorkingFooter.css";

/** What the chat pane knows about a Lead and its crew; the transcript adds live turn details. */
export type LeadWorkingInfo = {
  lead: SessionLeadConfig;
  seed: string;
  /** True while the Lead's own foreground turn or compaction is running. */
  leadAtWork: boolean;
  /** True while the Lead owns non-passive background work after its foreground turn ended. */
  leadBackgroundWorking: boolean;
  compacting: boolean;
  /** Structured host-detected activity bucket for the Lead's own live turn, when known. */
  leadActivityBucket: LeadActivityBucket | null;
  /** Active helper count (excluding waiting/needs-you/stale/stalled helpers). */
  activeCrewCount: number;
  /** Structured active helper list for hover tooltip details. */
  activeHelpers: readonly LeadActiveHelper[];
  /** Steady aggregate or single-helper line when helpers are actively working. */
  crewActivityLine: LeadCrewActivityLine | null;
  /** Brief grace right after a helper completes while waiting for the Lead's wake turn. */
  handingOff: boolean;
  /** First child chat awaiting user input/approval without an inline card in the Lead thread. */
  waitingThread: { title: string; asks: string; others: number; onOpen: () => void } | null;
  /** Genuine unresolved failure on the Lead or one of its helpers. */
  failure: {
    ownFailed: boolean;
    failedCount: number;
    firstThreadTitle: string | null;
    onOpenFirst?: () => void;
  } | null;
  /** Pure passive waiting (scheduled check, PR watch, running monitor, or child wait). */
  passiveWait: LeadPassiveWait | null;
  onOpenManaging: () => void;
};

/**
 * Same steady hold as the normal thread `WorkingIndicator`: a new label/glyph
 * shows once it has held for 300ms, capped at 1000ms behind a changing stream.
 */
const WORKING_LABEL_STEADY_MS = 300;
const WORKING_LABEL_MAX_HOLD_MS = 1_000;

function useSteadyWorkingStatus(
  label: string,
  kind: DaexActivityKind,
  active: boolean,
): { label: string; kind: DaexActivityKind } {
  const [shown, setShown] = useState<{ label: string; kind: DaexActivityKind }>({ label, kind });
  const behindSinceRef = useRef<number | null>(null);
  const wasActiveRef = useRef(active);

  useEffect(() => {
    const justEntered = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active || justEntered || kind === "compacting" || kind === "retrying") {
      behindSinceRef.current = null;
      if (shown.label !== label || shown.kind !== kind) setShown({ label, kind });
      return undefined;
    }
    if (label === shown.label && kind === shown.kind) {
      behindSinceRef.current = null;
      return undefined;
    }
    const now = performance.now();
    behindSinceRef.current ??= now;
    const untilMaxHold = Math.max(0, behindSinceRef.current + WORKING_LABEL_MAX_HOLD_MS - now);
    const timer = window.setTimeout(
      () => {
        behindSinceRef.current = null;
        setShown({ label, kind });
      },
      Math.min(WORKING_LABEL_STEADY_MS, untilMaxHold),
    );
    return () => window.clearTimeout(timer);
  }, [active, kind, label, shown.kind, shown.label]);

  return active ? shown : { label, kind };
}

function formatElapsedCompact(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  if (safe < 60) return `${safe}s`;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Three stepped opacity dots after the helpers-working line. Zero layout shift. */
function WorkingDots({ still }: { still: boolean }) {
  return (
    <span aria-hidden className="ade-lead-dots" data-still={still || undefined} data-testid="lead-working-dots">
      <span>.</span><span>.</span><span>.</span>
    </span>
  );
}

function PassiveWaitIcon({ kind }: { kind: LeadPassiveWait["kind"] }) {
  switch (kind) {
    case "scheduled_wake":
      return <Alarm size={13} weight="regular" className="shrink-0 text-fg/45" aria-hidden />;
    case "pr_watch":
      return <GitPullRequest size={13} weight="regular" className="shrink-0 text-fg/45" aria-hidden />;
    case "monitoring":
      return <Eye size={13} weight="regular" className="shrink-0 text-fg/45" aria-hidden />;
    case "child_wait":
    default:
      return <Clock size={13} weight="regular" className="shrink-0 text-fg/45" aria-hidden />;
  }
}

function formatHelpersTooltip(
  helpers: readonly LeadActiveHelper[],
  line: LeadCrewActivityLine | null,
  failure: LeadWorkingInfo["failure"],
): string {
  const lines: string[] = [];
  if (line) lines.push(line.full);
  for (const helper of helpers.slice(0, 8)) {
    lines.push(helper.activity ? `• ${helper.name} (${helper.activity})` : `• ${helper.name}`);
  }
  if (helpers.length > 8) lines.push(`• and ${helpers.length - 8} more`);
  if (failure?.ownFailed) {
    lines.push("Lead's last turn failed");
  }
  if (failure && failure.failedCount > 0) {
    lines.push(
      failure.failedCount === 1 && failure.firstThreadTitle
        ? `Failed: ${failure.firstThreadTitle}`
        : `${failure.failedCount} helpers failed`,
    );
  }
  lines.push("Click to open Managing");
  return lines.join("\n");
}

type WaitingThread = NonNullable<LeadWorkingInfo["waitingThread"]>;

function attentionWords({ title, asks, others }: WaitingThread): { spoken: string; action: string } {
  return {
    spoken: `${title} ${others > 0 ? `needs you, and ${others} more` : "needs you"}: ${asks}`,
    action: others > 0 ? "Show managed threads" : "Open the chat",
  };
}

function NeedsYouWords({ others }: { others: number }) {
  return (
    <span className={cn("shrink-0 whitespace-nowrap font-medium", SESSION_TONE_TEXT_CLASS.amber)}>
      <span className="underline decoration-current/50 decoration-1 underline-offset-[3px] transition-colors group-hover:decoration-current">needs you</span>
      {others > 0 ? `, and ${others} more` : null}
    </span>
  );
}

/** What a child chat asks, under what the Lead itself does: one quiet row that opens it. */
function LeadAttentionRow({ waiting, onOpenManaging, underAvatar }: {
  waiting: WaitingThread;
  onOpenManaging: () => void;
  /** The line above starts with the 28px avatar, not the small activity glyph. */
  underAvatar: boolean;
}) {
  const { spoken, action } = attentionWords(waiting);
  return (
    <button
      type="button"
      onClick={waiting.others === 0 ? waiting.onOpen : onOpenManaging}
      title={`${spoken}\n${action}`}
      aria-label={`${spoken}. ${action}`}
      data-testid="lead-attention-row"
      className={cn(
        "group flex min-h-6 min-w-0 max-w-full items-center rounded-md py-0.5 pr-2 text-left font-sans text-[length:calc(var(--chat-font-size)*12/14)] leading-tight outline-none transition-colors hover:bg-fg/[0.04] focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
        underAvatar ? "gap-2.5 pl-1" : "gap-1.5",
      )}
    >
      <span aria-hidden className={cn("inline-flex shrink-0 justify-center", underAvatar ? "w-7" : "w-[1.6em]", SESSION_TONE_TEXT_CLASS.amber)}>
        <span className="h-1.5 w-1.5 rounded-full bg-current" />
      </span>
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="min-w-[6em] truncate text-fg/70 transition-colors group-hover:text-fg">{waiting.title}</span>
        <NeedsYouWords others={waiting.others} />
        {/* In a narrow pane the ask gives way before the name does. */}
        <span className="min-w-0 shrink-[999] truncate text-fg/50" data-testid="lead-waiting-asks">· {waiting.asks}</span>
      </span>
      <CaretRight size={10} weight="bold" className={cn("shrink-0 text-fg/45 transition-colors group-hover:text-fg/80", underAvatar && "-ml-1")} aria-hidden />
    </button>
  );
}

/**
 * The request of an idle Lead's child, with nothing else to show. Two lines, so
 * neither the thread's name nor what it asks loses its room to the other.
 */
function LeadAttentionAlone({ lead, seed, waiting, onOpenManaging }: {
  lead: SessionLeadConfig;
  seed: string;
  waiting: WaitingThread;
  onOpenManaging: () => void;
}) {
  const { spoken, action } = attentionWords(waiting);
  return (
    <button
      type="button"
      onClick={waiting.others === 0 ? waiting.onOpen : onOpenManaging}
      title={`${spoken}\n${action}`}
      aria-label={`${spoken}. ${action}`}
      data-testid="lead-working-footer"
      data-lead-footer-mode="needs_you"
      className="group flex min-w-0 max-w-full items-center gap-2.5 rounded-lg p-1 pr-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
    >
      <LeadWorkingAvatar lead={lead} seed={seed} mode="blocked" />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-1.5 text-[length:calc(var(--chat-font-size)*13/14)] leading-tight">
          <span className="min-w-[4em] truncate font-medium text-fg/80 transition-colors group-hover:text-fg">{waiting.title}</span>
          <NeedsYouWords others={waiting.others} />
        </span>
        <span className="min-w-0 truncate text-[length:calc(var(--chat-font-size)*12/14)] leading-tight text-fg/55" data-testid="lead-waiting-asks">
          {waiting.asks}
        </span>
      </span>
    </button>
  );
}

/**
 * The Lead thread's status line, and under it what a child chat asks:
 * - During a Lead turn: DAEX's shared activity glyph and gliding label
 *   (ThinkingIndicator, tinted in the Lead's contrast-safe color), same steady
 *   hold and elapsed timer as a normal thread, optional running tool progress,
 *   expandable tool details on click, plus quiet helper/failure badges.
 * - While the Lead is idle and helpers work: familiar calm Lead avatar pose
 *   and a single steady aggregate/single-helper line.
 * - When a child chat needs the person: its own row under the line above, never
 *   in place of it. Only a Lead with nothing else to say shows the request alone.
 * - On a genuine unresolved failure: actionable status kept visible.
 * - On pure passive waiting (PR watch / scheduled check / running monitor):
 *   quiet, static icon + purpose/time with zero busy animation.
 * - When truly idle: renders nothing.
 */
export const LeadWorkingFooter = React.memo(function LeadWorkingFooter({
  lead,
  seed,
  leadAtWork,
  leadBackgroundWorking,
  compacting,
  leadActivityBucket,
  activeCrewCount,
  activeHelpers,
  crewActivityLine,
  handingOff,
  waitingThread,
  failure,
  passiveWait,
  onOpenManaging,
  toolEntries,
  activity = null,
  activityKind = "working",
  startedAt = null,
  onNavigateSuggestion,
  onInsertDraft,
  onRevealChatTerminal,
  sessionId,
}: LeadWorkingInfo & {
  toolEntries: ChatWorkLogEntry[];
  activity?: string | null;
  activityKind?: DaexActivityKind;
  startedAt?: number | null;
  onNavigateSuggestion?: (suggestion: OperatorNavigationSuggestion) => void;
  onInsertDraft?: (text: string) => void;
  onRevealChatTerminal?: (terminal: { terminalId: string; ptyId: string; label: string }) => void;
  sessionId?: string | null;
}) {
  const systemReduced = usePrefersReducedMotion();
  const reduced = useAppearanceStore((s) => s.interfacePreferences.reduceMotion) || systemReduced;
  const [activityOpen, setActivityOpen] = useState(false);
  const timerRef = useRef<HTMLSpanElement | null>(null);
  const startMsRef = useRef<number | null>(null);

  const ownTurnActive = compacting || leadAtWork;
  const isCompacting = compacting || activityKind === "compacting" || leadActivityBucket === "compacting";
  const liveActivityLabel = isCompacting
    ? "Compacting"
    : activity?.trim() || (leadActivityBucket ? leadActivityBucketLabel(leadActivityBucket) : "Working");
  const liveActivityKind: DaexActivityKind = isCompacting ? "compacting" : activityKind;
  const steadyStatus = useSteadyWorkingStatus(liveActivityLabel, liveActivityKind, ownTurnActive);
  const leadColor = normalizeLeadHexColor(lead.avatar?.color, DEFAULT_LEAD_AVATAR_COLOR);
  const leadTone = leadContrastTone(leadColor);
  const hasToolActivity = ownTurnActive && toolEntries.length > 0;
  const backgroundableEntry = useMemo(
    () => (hasToolActivity ? latestBackgroundableEntry(toolEntries) : null),
    [hasToolActivity, toolEntries],
  );

  // Close tool drawer when the Lead's own turn finishes.
  useEffect(() => {
    if (!ownTurnActive && activityOpen) setActivityOpen(false);
  }, [activityOpen, ownTurnActive]);

  const attachTimer = useCallback((el: HTMLSpanElement | null) => {
    timerRef.current = el;
    if (!el) return;
    const startMs = startMsRef.current ?? startedAt ?? Date.now();
    el.textContent = formatElapsedCompact((Date.now() - startMs) / 1000);
  }, [startedAt]);

  useEffect(() => {
    if (!ownTurnActive) return undefined;
    const startMs = startedAt ?? Date.now();
    startMsRef.current = startMs;
    const tick = () => {
      const el = timerRef.current;
      if (el) el.textContent = formatElapsedCompact((Date.now() - startMs) / 1000);
    };
    tick();
    return subscribeToTicker(1_000, tick);
  }, [ownTurnActive, startedAt]);

  const helpersWorking = Boolean(crewActivityLine || leadBackgroundWorking || handingOff);
  const hasFailure = Boolean(failure && (failure.ownFailed || failure.failedCount > 0));

  let activityLine: React.ReactNode = null;

  // 1. Lead's own active turn: shared DAEX activity glyph tinted in the Lead's color,
  //    matching the normal thread's steady label, progress, timer and tool details.
  if (ownTurnActive) {
    const helperBadge = activeCrewCount > 0
      ? `${activeCrewCount} ${activeCrewCount === 1 ? "helper" : "helpers"}`
      : null;
    const failedBadge = failure && failure.failedCount > 0
      ? `${failure.failedCount} failed`
      : null;
    const progress = runningToolProgress(toolEntries.findLast((entry) => entry.status === "running"));

    const statusLine = (
      <span className="inline-flex min-w-0 items-center gap-2 font-sans text-[length:calc(var(--chat-font-size)*12/14)]">
        <span
          className="ade-lead-activity-tint inline-flex min-w-0 items-center"
          data-lead-contrast={leadTone}
          data-reduced-motion={reduced ? "true" : undefined}
          style={{ "--ade-lead-color": leadColor } as React.CSSProperties}
        >
          <ThinkingIndicator
            label={steadyStatus.label}
            activity={steadyStatus.kind}
          />
        </span>
        {progress ? (
          <>
            <span className="shrink-0 text-fg/28" aria-hidden>·</span>
            <span className="min-w-0 truncate text-fg/55">{progress}</span>
          </>
        ) : null}
        <span className="shrink-0 text-fg/28" aria-hidden>·</span>
        <span className="shrink-0 text-fg/38">
          working for <span ref={attachTimer} className="tabular-nums">0s</span>
        </span>
        {hasToolActivity ? (
          activityOpen
            ? <CaretDown size={10} weight="bold" className="shrink-0 text-fg/45" aria-hidden />
            : <CaretRight size={10} weight="bold" className="shrink-0 text-fg/45" aria-hidden />
        ) : null}
      </span>
    );

    activityLine = (
      <div className="min-w-0 max-w-full" data-testid="lead-working-footer" data-lead-footer-mode="lead_turn">
        <div className="flex max-w-full items-center gap-2">
          {hasToolActivity ? (
            <button
              type="button"
              aria-expanded={activityOpen}
              aria-label={`${activityOpen ? "Hide" : "Show"} activity from the active turn`}
              onClick={() => setActivityOpen((open) => !open)}
              className="flex min-w-0 max-w-full items-center rounded-lg py-0.5 pr-1 text-left outline-none transition-colors hover:text-fg focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
            >
              {statusLine}
            </button>
          ) : (
            <div className="flex min-w-0 max-w-full items-center py-0.5">{statusLine}</div>
          )}
          {helperBadge ? (
            <button
              type="button"
              onClick={onOpenManaging}
              title={formatHelpersTooltip(activeHelpers, crewActivityLine, failure)}
              className="shrink-0 rounded-md px-1.5 py-0.5 font-sans text-[length:calc(var(--chat-font-size)*11.5/14)] text-fg/50 outline-none transition-colors hover:bg-fg/[0.06] hover:text-fg/80 focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
            >
              · {helperBadge}
            </button>
          ) : null}
          {failedBadge ? (
            <button
              type="button"
              onClick={failure?.failedCount === 1 && failure.onOpenFirst ? failure.onOpenFirst : onOpenManaging}
              title="Open failed helper"
              className={cn(
                "shrink-0 rounded-md px-1.5 py-0.5 font-sans text-[length:calc(var(--chat-font-size)*11.5/14)] outline-none transition-colors hover:bg-fg/[0.06] focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
                SESSION_TONE_TEXT_CLASS.red,
              )}
            >
              · {failedBadge}
            </button>
          ) : null}
          {!activityOpen && backgroundableEntry ? (
            <ChatCommandBackgroundAction key={backgroundableEntry.itemId} entry={backgroundableEntry} />
          ) : null}
        </div>
        <AnimatePresence initial={false}>
          {hasToolActivity && activityOpen ? (
            <motion.div
              initial={{ opacity: 0, height: 0, y: -4 }}
              animate={{ opacity: 1, height: "auto", y: 0 }}
              exit={{ opacity: 0, height: 0, y: -4 }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              className="mt-2 min-w-0 overflow-hidden border-l border-fg/[0.10] pl-4"
            >
              <ChatToolActivityDetails
                entries={toolEntries}
                live
                onNavigateSuggestion={onNavigateSuggestion}
                onInsertDraft={onInsertDraft}
                onRevealChatTerminal={onRevealChatTerminal}
                sessionId={sessionId}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    );
  } else if (helpersWorking) {
    // 2. Lead is idle while helpers (or a non-passive Lead background task, or brief handoff) are working.
    const head = crewActivityLine?.head ?? (leadBackgroundWorking ? "Running background task" : "Wrapping up");
    const detail = crewActivityLine?.detail ?? null;
    const waitingSuffix = crewActivityLine?.waitingSuffix ?? null;
    const failedCount = failure?.failedCount ?? 0;
    const hasOwnFailure = failure?.ownFailed === true;
    const showFailureChip = hasOwnFailure || failedCount > 0;
    const failureChipLabel = failedCount > 0 ? `${failedCount} failed` : "Last turn failed";
    const failureChipTitle = hasOwnFailure && failedCount === 0
      ? "Lead's last turn failed — click to open Managing"
      : failedCount === 1 && failure?.firstThreadTitle
        ? `${failure.firstThreadTitle} failed — click to open`
        : `${failedCount} helpers failed — click to open Managing`;
    const tooltip = crewActivityLine
      ? formatHelpersTooltip(activeHelpers, crewActivityLine, failure)
      : `${head}\nClick to open Managing`;

    activityLine = (
      <div
        className="flex min-w-0 max-w-full items-center gap-1"
        data-testid="lead-working-footer"
        data-lead-footer-mode="helpers_working"
      >
        <button
          type="button"
          onClick={onOpenManaging}
          title={tooltip}
          className="group inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-lg p-1 pr-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
        >
          <LeadWorkingAvatar lead={lead} seed={seed} mode="helpers" />
          <span className="flex min-w-0 items-baseline gap-1.5 text-[length:calc(var(--chat-font-size)*13/14)] text-fg/80 transition-colors group-hover:text-fg">
            <span className="inline-flex shrink-0 items-baseline font-medium">
              {head}
              {!detail && !waitingSuffix ? <WorkingDots still={reduced} /> : null}
            </span>
            {detail ? (
              <>
                <span className="shrink-0 text-fg/35" aria-hidden>·</span>
                <span className="inline-flex min-w-0 items-baseline text-fg/60">
                  <span className="min-w-0 truncate">{detail}</span>
                  {!waitingSuffix ? <WorkingDots still={reduced} /> : null}
                </span>
              </>
            ) : null}
            {waitingSuffix ? (
              <>
                <span className="shrink-0 text-fg/35" aria-hidden>·</span>
                <span className="inline-flex shrink-0 items-baseline whitespace-pre text-fg/50">
                  {waitingSuffix}
                  <WorkingDots still={reduced} />
                </span>
              </>
            ) : null}
          </span>
        </button>
        {showFailureChip ? (
          <button
            type="button"
            onClick={!hasOwnFailure && failedCount === 1 && failure?.onOpenFirst ? failure.onOpenFirst : onOpenManaging}
            title={failureChipTitle}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[length:calc(var(--chat-font-size)*12/14)] font-medium outline-none transition-colors hover:bg-fg/[0.06] focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]",
              SESSION_TONE_TEXT_CLASS.red,
            )}
          >
            <XCircle size={13} weight="fill" aria-hidden />
            <span>{failureChipLabel}</span>
          </button>
        ) : null}
      </div>
    );
  } else if (failure && hasFailure) {
    // 3. Genuine unresolved failure when idle (matches sidebar badge & tooltip — never masked as passive wait).
    const label = failure.ownFailed
      ? "Last turn failed"
      : failure.failedCount === 1 && failure.firstThreadTitle
        ? `${failure.firstThreadTitle} failed`
        : `${failure.failedCount} helpers failed`;
    const onClick = !failure.ownFailed && failure.failedCount === 1 && failure.onOpenFirst
      ? failure.onOpenFirst
      : onOpenManaging;
    activityLine = (
      <>
        <button
          type="button"
          onClick={onClick}
          title={`${label}\nClick to inspect`}
          data-testid="lead-working-footer"
          data-lead-footer-mode="failed"
          className="group inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg p-1 pr-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
        >
          <LeadWorkingAvatar lead={lead} seed={seed} mode="blocked" />
          <XCircle size={14} weight="fill" className={cn("shrink-0", SESSION_TONE_TEXT_CLASS.red)} aria-hidden />
          <span className={cn("min-w-0 truncate text-[length:calc(var(--chat-font-size)*13/14)] font-medium", SESSION_TONE_TEXT_CLASS.red)}>
            {label}
          </span>
        </button>
        <span role="status" className="sr-only">{label}</span>
      </>
    );
  } else if (passiveWait) {
    // 4. Pure passive waiting (ordinary quiet/static PR watch or scheduled-work treatment; no busy animation).
    const tooltip = passiveWait.detail
      ? `${passiveWait.label}\n${passiveWait.detail}\nClick to view details`
      : `${passiveWait.label}\nClick to view details`;
    activityLine = (
      <button
        type="button"
        onClick={onOpenManaging}
        title={tooltip}
        data-testid="lead-working-footer"
        data-lead-footer-mode="passive_wait"
        data-passive-wait-kind={passiveWait.kind}
        className="group inline-flex min-w-0 max-w-full items-center gap-2 rounded-md py-1 pr-2 text-left font-sans text-[length:calc(var(--chat-font-size)*12.5/14)] text-fg/55 outline-none transition-colors hover:text-fg/80 focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
      >
        <PassiveWaitIcon kind={passiveWait.kind} />
        <span className="min-w-0 truncate">{passiveWait.label}</span>
      </button>
    );
  }

  // 5. Truly idle with nothing asked: render nothing (ordinary thread behavior after final message).
  if (!activityLine && !waitingThread) return null;

  return (
    <div className="flex min-w-0 max-w-full flex-col items-start gap-0.5" data-testid="lead-footer">
      {activityLine}
      {waitingThread ? (
        activityLine ? (
          <LeadAttentionRow
            waiting={waitingThread}
            onOpenManaging={onOpenManaging}
            underAvatar={!ownTurnActive && (helpersWorking || hasFailure)}
          />
        ) : (
          <LeadAttentionAlone lead={lead} seed={seed} waiting={waitingThread} onOpenManaging={onOpenManaging} />
        )
      ) : null}
      {/* Mounted before a request arrives, so a screen reader hears it arrive, and once. */}
      <span role="status" className="sr-only">{waitingThread ? attentionWords(waitingThread).spoken : ""}</span>
    </div>
  );
});
