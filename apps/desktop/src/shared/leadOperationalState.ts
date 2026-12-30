/**
 * Single source of truth for a DAEX Lead's operational state, helper activity
 * rollup, passive waiting copy, and failure recovery rules.
 *
 * Pure module: zero DOM/React/Electron dependencies. Shared by the desktop
 * sidebar (`WorkLeadsShelf`), thread header (`LeadHeaderAccessory`), thread
 * status line (`LeadWorkingFooter`), tooltips, web client, and mirrored by iOS.
 */

import { prWatchHint, type SessionActivePrWatch } from "./prWatch";
import { isReportFromTurn } from "./sessionActivity";
import {
  backgroundWorkFromSummary,
  canonicalStateFromSummary,
  isSessionFiledAsSnoozed,
  isSessionSnoozed,
  type CanonicalSessionPhase,
  type SessionBackgroundWork,
} from "./sessionCanonicalState";
import { subagentKeepsParentBusy, unwrapParentSessionId } from "./sessionSpawnNesting";
import {
  scheduledWakeState,
  sessionStatusPresentation,
  sessionTurnStallMs,
} from "./sessionStatusPresentation";
import type { AgentChatScheduledWorkItem } from "./types/chat";
import type { SessionActivityReport, SessionActivityValue, TerminalSessionSummary } from "./types/sessions";
import { prWatchActivity } from "./workGroups";

export type LeadActivityBucket =
  | "testing"
  | "editing"
  | "reviewing"
  | "debugging"
  | "planning"
  | "searching"
  | "shipping"
  | "monitoring"
  | "recording"
  | "compacting";

/** Stable tie-break order for multi-helper aggregates so text never jumps or rotates. */
const ACTIVITY_BUCKET_ORDER: readonly LeadActivityBucket[] = [
  "testing",
  "editing",
  "reviewing",
  "debugging",
  "planning",
  "searching",
  "shipping",
  "monitoring",
  "recording",
  "compacting",
];

const ACTIVITY_BUCKET_RANK: Readonly<Record<LeadActivityBucket, number>> = Object.fromEntries(
  ACTIVITY_BUCKET_ORDER.map((bucket, index) => [bucket, index]),
) as Record<LeadActivityBucket, number>;

export type LeadActiveHelper = {
  id: string;
  name: string;
  activity: LeadActivityBucket | null;
  isNativeSubagent?: boolean;
};

export type LeadCrewActivityLine = {
  /** Always-visible lead clause, e.g. `"4 agents working"` or `"Auth migration"`. */
  head: string;
  /** Structured breakdown or single-helper activity, e.g. `"2 testing, 1 editing, 1 reviewing"` or `"testing"`. */
  detail: string | null;
  /** Separated passive-waiting count when other helpers are waiting alongside active ones, e.g. `"1 waiting"`. */
  waitingSuffix: string | null;
  /** Full single-line rendering for tooltips and accessibility. */
  full: string;
};

export type LeadPassiveWaitKind = "scheduled_wake" | "pr_watch" | "monitoring" | "child_wait";

export type LeadPassiveWait = {
  kind: LeadPassiveWaitKind;
  /** Quiet single-line status, e.g. `"Checking Apple review at 1:32 PM"` or `"Watching PR #4133"`. */
  label: string;
  purpose: string | null;
  atIso: string | null;
  detail: string | null;
};

export type LeadOperationalMode =
  | "needs_you"
  | "lead_turn"
  | "helpers_working"
  | "failed"
  | "passive_wait"
  | "idle";

export type LeadScheduledWorkInput = Pick<
  AgentChatScheduledWorkItem,
  "title" | "reason" | "nextRunAt" | "paused" | "source"
> & {
  status: string;
};

export type LeadOperationalLiveContext = {
  /** Authoritative open-pane foreground turn liveness when the chat pane is mounted. */
  isTurnRunning?: boolean;
  /** Authoritative open-pane compaction state. */
  compacting?: boolean;
  /** Authoritative open-pane pending-input flag on the Lead itself. */
  needsInput?: boolean;
  /** Running provider-native subagents inside the Lead's own session (deduped from child chats). */
  nativeSubagents?: readonly { id: string; name: string; activity?: LeadActivityBucket | null }[];
  /** Backward-compatible count-only form when names are unavailable. */
  nativeSubagentCount?: number;
  /** Child chats whose blocking card is already rendered inline in the Lead's thread. */
  shownCardIds?: ReadonlySet<string>;
  /** Live durable schedules for the open Lead (authoritative over summary `nextWakeAt` when provided). */
  scheduledWork?: readonly LeadScheduledWorkInput[];
  /** Whether the Lead's durable schedules are currently paused. */
  scheduledWorkPaused?: boolean;
  /** Meaningful label of a running monitored background task on the Lead, when known. */
  runningMonitorLabel?: string | null;
  /** Optional deterministic clock-time formatter for tests. */
  formatClockTime?: (ms: number, nowMs: number) => string;
  /** Optional helper label resolver (defaults to `title || "Agent"`). */
  labelForSession?: (session: TerminalSessionSummary) => string;
};

export type LeadOperationalState = {
  mode: LeadOperationalMode;
  /** True while the Lead itself is actively running a foreground turn, compacting, or running a non-passive background task. */
  isLeadRunning: boolean;
  /** True only while the Lead's own foreground turn or compaction is running. */
  isLeadTurnRunning: boolean;
  /** True while the Lead's own foreground turn ended but it owns live non-passive background tasks. */
  isLeadBackgroundWorking: boolean;
  /** True while the Lead owns live passive monitor task(s). */
  isLeadMonitoring: boolean;
  /** Active helpers currently doing real work (active child threads + live native subagents). Excludes waiting/needs-you/stale/stalled. */
  activeCrewCount: number;
  /** Helpers that are only passively waiting (PR watch, pending scheduled wake, or monitoring). Strictly separated from active count. */
  waitingCrewCount: number;
  totalCrewCount: number;
  activeThreads: readonly TerminalSessionSummary[];
  waitingThreads: readonly TerminalSessionSummary[];
  activeHelpers: readonly LeadActiveHelper[];
  /** First child chat awaiting user input/approval without an inline card in the Lead thread. */
  waitingThread: TerminalSessionSummary | null;
  waitingThreadCount: number;
  needsYou: boolean;
  /** True when the Lead's own latest state is a genuine, non-recovered red failure. */
  leadOwnFailed: boolean;
  /** Children whose red failure the Lead has not moved on from (`failuresSettledMs`). */
  unresolvedFailedThreads: readonly TerminalSessionSummary[];
  /** A helper failure before this instant is history: the Lead has moved on from it. Null when nothing says so. */
  failuresSettledMs: number | null;
  /** Genuine unresolved failure on the Lead or its crew. Never masked by passive waiting. */
  hasFailed: boolean;
  /** Pure passive wait (no Lead work, no active crew, no unresolved failure, no needs-you). */
  isWaiting: boolean;
  /** Structured passive wait description (purpose + next time when known), or null. */
  passiveWait: LeadPassiveWait | null;
  /** Human-readable passive wait line (`passiveWait?.label ?? null`). */
  waitsFor: string | null;
  /** Truly idle/done: no active Lead turn/background work, no active helpers, no needs-you, no unresolved failure, no passive wait. */
  isDone: boolean;
  /** Single steady aggregate or single-helper line when helpers are actively working. */
  crewActivityLine: LeadCrewActivityLine | null;
  /** Structured activity label for the Lead's own live turn when detected, or null. */
  leadActivityBucket: LeadActivityBucket | null;
};

const MAX_WAKE_PURPOSE_CHARS = 56;
const MAX_HELPER_NAME_CHARS = 36;

let cachedTimeFormatter: Intl.DateTimeFormat | null = null;
let cachedDayTimeFormatter: Intl.DateTimeFormat | null = null;

function defaultFormatClockTime(targetMs: number, nowMs: number): string {
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();
  if (sameDay) {
    cachedTimeFormatter ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    return cachedTimeFormatter.format(target);
  }
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear()
    && target.getMonth() === tomorrow.getMonth()
    && target.getDate() === tomorrow.getDate();
  cachedTimeFormatter ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  if (isTomorrow) return `tomorrow at ${cachedTimeFormatter.format(target)}`;
  cachedDayTimeFormatter ??= new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
  return cachedDayTimeFormatter.format(target);
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function clipText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Map DAEX's structured `SessionActivityValue` onto the human-facing activity bucket. */
export function activityBucketFromSessionValue(value: SessionActivityValue | null | undefined): LeadActivityBucket | null {
  switch (value) {
    case "testing":
      return "testing";
    case "implementing":
      return "editing";
    case "reviewing":
      return "reviewing";
    case "debugging":
      return "debugging";
    case "planning":
      return "planning";
    case "exploring":
      return "searching";
    case "shipping":
      return "shipping";
    case "monitoring":
      return "monitoring";
    case "recording":
      return "recording";
    case "compacting":
      return "compacting";
    default:
      return null;
  }
}

/**
 * Calm, high-level phases for a Lead's own live turn (6 commanding phases +
 * 2 system states). Deliberately steadier than a worker thread's granular tool
 * stream so the Lead feels composed and authoritative while still reflecting
 * real SDK/tool/detector activity with zero LLM calls.
 */
export type LeadTurnPhase =
  | "thinking"
  | "checking"
  | "editing"
  | "testing"
  | "reviewing"
  | "delegating"
  | "compacting"
  | "retrying";

/** Human-readable capitalized verb for a Lead's own calm turn phase (thread & sidebar). */
export function leadTurnPhaseLabel(phase: LeadTurnPhase): string {
  switch (phase) {
    case "thinking": return "Thinking";
    case "checking": return "Checking";
    case "editing": return "Editing";
    case "testing": return "Testing";
    case "reviewing": return "Reviewing";
    case "delegating": return "Delegating";
    case "compacting": return "Compacting";
    case "retrying": return "Retrying";
  }
}

/**
 * Collapse granular live thread indicator kinds and host-detected activity
 * buckets into the Lead's calmer 6-phase vocabulary (+ system Compacting/Retrying).
 */
export function resolveLeadTurnPhase(args: {
  indicatorKind?: string | null;
  detectedBucket?: LeadActivityBucket | null;
  compacting?: boolean;
}): LeadTurnPhase {
  if (args.compacting || args.indicatorKind === "compacting" || args.detectedBucket === "compacting") {
    return "compacting";
  }
  if (args.indicatorKind === "retrying") {
    return "retrying";
  }
  switch (args.indicatorKind) {
    case "subagent":
      return "delegating";
    case "editing":
      return "editing";
    case "reading":
    case "searching":
    case "web_searching":
      return args.detectedBucket === "reviewing" ? "reviewing" : "checking";
    case "command":
      if (args.detectedBucket === "reviewing" || args.detectedBucket === "monitoring") return "reviewing";
      return "testing";
    case "thinking":
      return "thinking";
    case "working":
    default:
      switch (args.detectedBucket) {
        case "editing":
          return "editing";
        case "testing":
        case "debugging":
        case "shipping":
          return "testing";
        case "reviewing":
        case "monitoring":
          return "reviewing";
        case "searching":
          return "checking";
        case "planning":
        case "recording":
        default:
          return "thinking";
      }
  }
}

/** Human-readable capitalized verb for a Lead's own activity bucket (sidebar/tooltip). */
export function leadActivityBucketLabel(bucket: LeadActivityBucket): string {
  return leadTurnPhaseLabel(resolveLeadTurnPhase({ detectedBucket: bucket }));
}

function currentStructuredActivity(
  report: SessionActivityReport | null | undefined,
  currentTurnStartedAt: string | null | undefined,
): SessionActivityReport | null {
  if (!report) return null;
  if (parseIsoMs(report.updatedAt) == null) return null;
  if (report.value === "compaction_failed") return null;
  if (report.source === "detected") return report;
  return isReportFromTurn(report, currentTurnStartedAt) ? report : null;
}

/** Real structured activity of a live session, or null when unknown. Zero log scraping or invented tasks. */
export function structuredActivityBucketOf(
  session: Pick<TerminalSessionSummary, "activityStatus" | "currentTurnStartedAt" | "chatActivityMode">,
): LeadActivityBucket | null {
  const report = currentStructuredActivity(session.activityStatus, session.currentTurnStartedAt);
  const fromReport = activityBucketFromSessionValue(report?.value);
  if (fromReport) {
    if (session.chatActivityMode === "planning" && report?.source === "detected" && report.value === "exploring") {
      return "planning";
    }
    return fromReport;
  }
  if (session.chatActivityMode === "planning") return "planning";
  return null;
}

/** Clean a schedule's reason/title into a short, readable purpose; null if blank or generic filler. */
export function normalizeWakePurpose(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").replace(/[.…]+$/, "").trim();
  if (!cleaned) return null;
  if (/^(?:scheduled?\s*(?:wake|check|work)|wake(?:-?up)?|check(?:\s+again)?|timer|cron|loop)$/i.test(cleaned)) {
    return null;
  }
  return clipText(cleaned, MAX_WAKE_PURPOSE_CHARS);
}

/**
 * Format a pending scheduled wake with its purpose and local time when known,
 * e.g. `"Checking Apple review at 1:32 PM"` or `"Next check at 1:32 PM"`.
 */
export function formatScheduledWakeLabel(
  args: {
    nextWakeAt?: string | null;
    purpose?: string | null;
    nowMs: number;
    formatClockTime?: (ms: number, nowMs: number) => string;
  },
): string | null {
  const wakeMs = parseIsoMs(args.nextWakeAt);
  if (wakeMs == null) return null;
  if (scheduledWakeState(args.nextWakeAt, args.nowMs) !== "pending") return null;
  const purpose = normalizeWakePurpose(args.purpose);
  const fmt = args.formatClockTime ?? defaultFormatClockTime;
  const when = wakeMs > args.nowMs ? fmt(wakeMs, args.nowMs) : null;
  const atClause = when ? (when.startsWith("tomorrow ") ? when : `at ${when}`) : null;
  if (purpose && atClause) return `${purpose} ${atClause}`;
  if (purpose) return purpose;
  if (atClause) return `Next check ${atClause}`;
  return "Waiting for next check";
}

function defaultSessionName(session: Pick<TerminalSessionSummary, "title" | "id">): string {
  const title = session.title?.replace(/\s+/g, " ").trim();
  return title || "Agent";
}

/**
 * Format the single steady line when the Lead is idle and 1+ helpers are working:
 * - 1 helper: `"<Name> · <activity>"` (or `"<Name> · working"` if activity unknown)
 * - N helpers: `"<N> agents working · 2 testing, 1 editing, 1 reviewing"` (stable ordering, graceful fallback)
 * - Passive waiting helpers are separated (`"· 1 waiting"`), never folded into active count.
 */
export function formatLeadCrewActivityLine(
  helpers: readonly LeadActiveHelper[],
  waitingCrewCount: number,
): LeadCrewActivityLine | null {
  const activeCount = helpers.length;
  if (activeCount === 0) return null;
  const waitingSuffix = waitingCrewCount > 0 ? `${waitingCrewCount} waiting` : null;

  if (activeCount === 1) {
    const only = helpers[0]!;
    const head = clipText(only.name || "Agent", MAX_HELPER_NAME_CHARS) || "Agent";
    const detail = only.activity ?? "working";
    const parts = [head, detail, ...(waitingSuffix ? [waitingSuffix] : [])];
    return { head, detail, waitingSuffix, full: parts.join(" · ") };
  }

  const counts = new Map<LeadActivityBucket, number>();
  for (const helper of helpers) {
    if (!helper.activity) continue;
    counts.set(helper.activity, (counts.get(helper.activity) ?? 0) + 1);
  }
  const ordered = [...counts.entries()].sort((left, right) =>
    (right[1] - left[1]) || (ACTIVITY_BUCKET_RANK[left[0]] - ACTIVITY_BUCKET_RANK[right[0]]),
  );
  const head = `${activeCount} agents working`;
  const detail = ordered.length > 0
    ? ordered.map(([bucket, count]) => `${count} ${bucket}`).join(", ")
    : null;
  const parts = [head, ...(detail ? [detail] : []), ...(waitingSuffix ? [waitingSuffix] : [])];
  return { head, detail, waitingSuffix, full: parts.join(" · ") };
}

/**
 * True when a session is genuinely in a red unresolved failure state (not
 * explicitly stopped, not remapped off red by a live usage-limit resume, and
 * not a stale/superseded failure marker).
 */
export function sessionHasGenuineRedFailure(
  session: TerminalSessionSummary,
  nowMs: number,
  phase?: CanonicalSessionPhase,
): boolean {
  const resolvedPhase = phase ?? canonicalStateFromSummary(session, nowMs).phase;
  if (resolvedPhase !== "failed") return false;
  if (session.lastTurnInterrupted === true) return false;
  const presentation = sessionStatusPresentation(resolvedPhase, {}, {
    nowMs,
    usageLimitResume: session.usageLimitResume ?? null,
    lastTurnInterrupted: session.lastTurnInterrupted,
  });
  return presentation?.tone === "red";
}

/** When a failed session's failure happened. */
export function sessionFailureInstantMs(
  session: Pick<TerminalSessionSummary, "lastTurnFailedAt" | "endedAt" | "lastActivityAt">,
): number | null {
  return parseIsoMs(session.lastTurnFailedAt)
    ?? parseIsoMs(session.endedAt)
    ?? parseIsoMs(session.lastActivityAt);
}

/** Helpers of one batch start this close together, so a sooner start says nothing about a failure in the batch. */
const HELPER_BATCH_WINDOW_MS = 2 * 60_000;

/**
 * The instant before which a helper's failure is history, because the Lead has
 * moved on: it began a later turn, finished one cleanly, or started another
 * helper of its own after the failure. Null when nothing says so.
 *
 * `chatIdleSinceAt` alone is not enough: the host clears it while a turn runs,
 * so every old failure came back red each time the Lead worked. Never use
 * `lastActivityAt`, which bookkeeping (schedules, metadata) also advances.
 * Mirrored by iOS `workLeadFailuresSettledAt`.
 */
function leadFailuresSettledMs(
  lead: TerminalSessionSummary | null,
  children: readonly TerminalSessionSummary[],
  state: { ownFailed: boolean; turnLive: boolean },
): number | null {
  if (!lead) return null;
  let settled = Number.NEGATIVE_INFINITY;
  if (state.turnLive) {
    settled = Math.max(settled, parseIsoMs(lead.currentTurnStartedAt) ?? settled);
  }
  if (!state.ownFailed && lead.lastTurnInterrupted !== true) {
    settled = Math.max(settled, parseIsoMs(lead.chatIdleSinceAt) ?? settled);
  }
  for (const child of children) {
    if (child.toolType === "shell" || unwrapParentSessionId(child.orchestrationParentSessionId) !== lead.id) continue;
    const startedMs = parseIsoMs(child.startedAt);
    if (startedMs != null) settled = Math.max(settled, startedMs - HELPER_BATCH_WINDOW_MS);
  }
  return Number.isFinite(settled) ? settled : null;
}

function pickEarliestLiveSchedule(
  items: readonly LeadScheduledWorkInput[],
  paused: boolean,
  nowMs: number,
): { nextRunAt: string; purpose: string | null } | null {
  if (paused) return null;
  let best: { ms: number; nextRunAt: string; purpose: string | null } | null = null;
  for (const item of items) {
    if (item.status !== "scheduled" || item.paused === true) continue;
    if (item.source === "update_restart") continue;
    if (!item.nextRunAt || scheduledWakeState(item.nextRunAt, nowMs) !== "pending") continue;
    const ms = parseIsoMs(item.nextRunAt);
    if (ms == null) continue;
    if (!best || ms < best.ms) {
      best = {
        ms,
        nextRunAt: item.nextRunAt,
        purpose: normalizeWakePurpose(item.reason) ?? normalizeWakePurpose(item.title),
      };
    }
  }
  return best ? { nextRunAt: best.nextRunAt, purpose: best.purpose } : null;
}

function formatPrWatchWait(watch: SessionActivePrWatch): LeadPassiveWait {
  const activity = prWatchActivity(watch);
  const verb = activity.shipping ? "Shipping" : "Watching";
  const target = prWatchHint(watch) ?? "pull request";
  const label = watch.count > 1 ? `${verb} ${watch.count} PRs` : `${verb} ${target}`;
  return {
    kind: "pr_watch",
    label,
    purpose: target,
    atIso: null,
    detail: activity.detail,
  };
}

function deriveLeadPassiveWait(args: {
  lead: TerminalSessionSummary | null;
  leadBackgroundWork: SessionBackgroundWork | null;
  waitingThreads: readonly TerminalSessionSummary[];
  nowMs: number;
  live: LeadOperationalLiveContext;
  labelFor: (session: TerminalSessionSummary) => string;
}): LeadPassiveWait | null {
  const { lead, leadBackgroundWork, waitingThreads, nowMs, live, labelFor } = args;

  // 1. Live monitored task on the Lead itself (e.g., monitor / monitor_mcp).
  const monitorCount = leadBackgroundWork?.monitoringCount ?? 0;
  if (monitorCount > 0) {
    const taskLabel = normalizeWakePurpose(live.runningMonitorLabel);
    const label = taskLabel
      ? `Monitoring ${taskLabel}`
      : monitorCount > 1
        ? `Monitoring ${monitorCount} background tasks`
        : "Monitoring background task";
    return { kind: "monitoring", label, purpose: taskLabel, atIso: null, detail: null };
  }

  // 2. Lead's own active PR watch.
  if (lead?.activePrWatch) {
    return formatPrWatchWait(lead.activePrWatch);
  }

  // 3. Lead's own armed, unpaused, non-overdue scheduled wake.
  if (live.scheduledWork !== undefined) {
    const next = pickEarliestLiveSchedule(live.scheduledWork, live.scheduledWorkPaused === true, nowMs);
    if (next) {
      const label = formatScheduledWakeLabel({
        nextWakeAt: next.nextRunAt,
        purpose: next.purpose,
        nowMs,
        formatClockTime: live.formatClockTime,
      });
      if (label) {
        return { kind: "scheduled_wake", label, purpose: next.purpose, atIso: next.nextRunAt, detail: null };
      }
    }
  } else if (lead?.nextWakeAt && scheduledWakeState(lead.nextWakeAt, nowMs) === "pending") {
    const purpose = normalizeWakePurpose(lead.nextWakePurpose);
    const label = formatScheduledWakeLabel({
      nextWakeAt: lead.nextWakeAt,
      purpose,
      nowMs,
      formatClockTime: live.formatClockTime,
    });
    if (label) {
      return { kind: "scheduled_wake", label, purpose, atIso: lead.nextWakeAt, detail: null };
    }
  }

  // 4. Passively waiting helpers (PR watch, scheduled check, or monitor).
  if (waitingThreads.length === 1) {
    const only = waitingThreads[0]!;
    const childName = clipText(labelFor(only), 28);
    if (only.activePrWatch) {
      const prWait = formatPrWatchWait(only.activePrWatch);
      return {
        kind: "child_wait",
        label: `${childName} · ${prWait.label}`,
        purpose: prWait.purpose,
        atIso: null,
        detail: prWait.detail,
      };
    }
    if (only.nextWakeAt && scheduledWakeState(only.nextWakeAt, nowMs) === "pending") {
      const childWake = formatScheduledWakeLabel({
        nextWakeAt: only.nextWakeAt,
        purpose: only.nextWakePurpose,
        nowMs,
        formatClockTime: live.formatClockTime,
      });
      if (childWake) {
        return {
          kind: "child_wait",
          label: `${childName} · ${childWake}`,
          purpose: normalizeWakePurpose(only.nextWakePurpose),
          atIso: only.nextWakeAt,
          detail: null,
        };
      }
    }
    const childBg = backgroundWorkFromSummary(only);
    if ((childBg?.monitoringCount ?? 0) > 0) {
      return {
        kind: "child_wait",
        label: `${childName} · Monitoring`,
        purpose: null,
        atIso: null,
        detail: null,
      };
    }
    return {
      kind: "child_wait",
      label: `Waiting on ${childName}`,
      purpose: null,
      atIso: null,
      detail: null,
    };
  }
  if (waitingThreads.length > 1) {
    return {
      kind: "child_wait",
      label: `Waiting on ${waitingThreads.length} helpers`,
      purpose: null,
      atIso: null,
      detail: null,
    };
  }

  return null;
}

/**
 * Derive a DAEX Lead's complete operational state from canonical session data,
 * its deduplicated crew, and optional live open-chat signals.
 */
export function deriveLeadOperationalState(
  lead: TerminalSessionSummary | null,
  children: readonly TerminalSessionSummary[],
  nowMs: number,
  live: LeadOperationalLiveContext = {},
): LeadOperationalState {
  const labelFor = live.labelForSession ?? defaultSessionName;
  const leadState = lead ? canonicalStateFromSummary(lead, nowMs) : null;
  const phase = leadState?.phase ?? null;
  const liveness = leadState?.liveness ?? null;
  const leadBackgroundWork = lead ? backgroundWorkFromSummary(lead) : null;

  const isLeadTurnRunning = Boolean(
    live.compacting
    || (live.isTurnRunning ?? ((phase === "running" || phase === "starting") && (liveness ?? "turn") === "turn")),
  );
  const isLeadBackgroundWorking = !isLeadTurnRunning && (leadBackgroundWork?.workingCount ?? 0) > 0;
  const isLeadMonitoring = (leadBackgroundWork?.monitoringCount ?? 0) > 0;
  const isLeadRunning = isLeadTurnRunning || isLeadBackgroundWorking;

  const leadOwnFailed = Boolean(
    lead
    && !isLeadTurnRunning
    && sessionHasGenuineRedFailure(lead, nowMs, phase ?? undefined),
  );
  const failuresSettledMs = leadFailuresSettledMs(lead, children, {
    // By phase: a turn that hit a usage limit reads amber, but it did not finish cleanly.
    ownFailed: phase === "failed",
    turnLive: isLeadTurnRunning || phase === "needs_you",
  });

  const seenChildIds = new Set<string>();
  const activeThreads: TerminalSessionSummary[] = [];
  const waitingThreads: TerminalSessionSummary[] = [];
  const unresolvedFailedThreads: TerminalSessionSummary[] = [];
  let waitingThread: TerminalSessionSummary | null = null;
  let waitingThreadCount = 0;
  let anyChildNeedsYou = false;

  for (const child of children) {
    if (child.archivedAt || seenChildIds.has(child.id)) continue;
    seenChildIds.add(child.id);
    // Plain shells (including idle dev servers) are never Lead helpers.
    if (child.toolType === "shell") continue;

    const childState = canonicalStateFromSummary(child, nowMs);
    const childPhase = childState.phase;
    const childLiveness = childState.liveness;
    if (isSessionFiledAsSnoozed(child, childPhase, nowMs)) continue;

    if (childPhase === "needs_you") {
      anyChildNeedsYou = true;
      if (!live.shownCardIds?.has(child.id)) {
        waitingThread ??= child;
        waitingThreadCount += 1;
      }
      continue;
    }

    if (sessionHasGenuineRedFailure(child, nowMs, childPhase)) {
      const childFailedMs = sessionFailureInstantMs(child);
      if (failuresSettledMs == null || childFailedMs == null || failuresSettledMs <= childFailedMs) {
        unresolvedFailedThreads.push(child);
      }
      continue;
    }

    // Active helper: live foreground turn (not stalled) or non-passive background work.
    const childStalled = childPhase === "running"
      && (childLiveness ?? "turn") === "turn"
      && sessionTurnStallMs(child, nowMs) !== null;
    if (
      (childPhase === "running" || childPhase === "starting")
      && childLiveness !== "pr_watch"
      && childLiveness !== "monitoring"
      && !childStalled
    ) {
      activeThreads.push(child);
      continue;
    }

    // Passive waiting helper: PR watch, monitor, or armed pending scheduled wake.
    const childPassivelyWaiting =
      childLiveness === "pr_watch"
      || childLiveness === "monitoring"
      || (childStalled && scheduledWakeState(child.nextWakeAt, nowMs) === "pending")
      || (subagentKeepsParentBusy(child, nowMs) && (
        Boolean(child.activePrWatch)
        || scheduledWakeState(child.nextWakeAt, nowMs) === "pending"
        || (backgroundWorkFromSummary(child)?.monitoringCount ?? 0) > 0
      ));
    if (childPassivelyWaiting) {
      waitingThreads.push(child);
    }
  }

  const activeHelpers: LeadActiveHelper[] = activeThreads.map((child) => ({
    id: child.id,
    name: labelFor(child),
    activity: structuredActivityBucketOf(child),
  }));
  if (live.nativeSubagents && live.nativeSubagents.length > 0) {
    for (const sub of live.nativeSubagents) {
      if (seenChildIds.has(sub.id)) continue;
      seenChildIds.add(sub.id);
      activeHelpers.push({
        id: sub.id,
        name: sub.name.trim() || "Helper",
        activity: sub.activity ?? null,
        isNativeSubagent: true,
      });
    }
  } else if ((live.nativeSubagentCount ?? 0) > 0) {
    const count = Math.trunc(live.nativeSubagentCount ?? 0);
    for (let index = 0; index < count; index += 1) {
      activeHelpers.push({
        id: `native-subagent-${index}`,
        name: "Helper",
        activity: null,
        isNativeSubagent: true,
      });
    }
  }

  const activeCrewCount = activeHelpers.length;
  const waitingCrewCount = waitingThreads.length;
  const needsYou = live.needsInput === true || anyChildNeedsYou || phase === "needs_you";
  const hasFailed = leadOwnFailed || unresolvedFailedThreads.length > 0;
  const passiveWait = deriveLeadPassiveWait({
    lead,
    leadBackgroundWork,
    waitingThreads,
    nowMs,
    live,
    labelFor,
  });

  // Snooze check kept only for legacy rows (Leads are never snoozed).
  const isWaiting = Boolean(
    lead
    && !isLeadRunning
    && activeCrewCount === 0
    && !needsYou
    && !hasFailed
    && (passiveWait != null || isSessionSnoozed(lead, nowMs)),
  );
  const isDone = Boolean(
    !isLeadRunning
    && activeCrewCount === 0
    && !needsYou
    && !hasFailed
    && !isWaiting
    && (phase === "ready" || phase === "idle" || phase === "ended")
    && lead?.lastTurnInterrupted !== true,
  );

  let mode: LeadOperationalMode;
  if (needsYou) mode = "needs_you";
  else if (isLeadRunning) mode = "lead_turn";
  else if (activeCrewCount > 0) mode = "helpers_working";
  else if (hasFailed) mode = "failed";
  else if (isWaiting) mode = "passive_wait";
  else mode = "idle";

  const leadActivityBucket = isLeadTurnRunning && lead
    ? (live.compacting ? "compacting" : structuredActivityBucketOf(lead))
    : null;

  return {
    mode,
    isLeadRunning,
    isLeadTurnRunning,
    isLeadBackgroundWorking,
    isLeadMonitoring,
    activeCrewCount,
    waitingCrewCount,
    totalCrewCount: seenChildIds.size,
    activeThreads,
    waitingThreads,
    activeHelpers,
    waitingThread,
    waitingThreadCount,
    needsYou,
    leadOwnFailed,
    unresolvedFailedThreads,
    failuresSettledMs,
    hasFailed,
    isWaiting,
    passiveWait,
    waitsFor: passiveWait?.label ?? null,
    isDone,
    crewActivityLine: formatLeadCrewActivityLine(activeHelpers, waitingCrewCount),
    leadActivityBucket,
  };
}

/**
 * Shared single-line preview for sidebar tooltips and accessibility labels,
 * derived from the exact same `LeadOperationalState` as the thread status line.
 */
export function leadSidebarStatusLine(
  state: LeadOperationalState,
  options: { prCount?: number } = {},
): string {
  const prs = (options.prCount ?? 0) > 0
    ? ` · ${options.prCount} ${options.prCount === 1 ? "PR" : "PRs"}`
    : "";
  if (state.needsYou) {
    if (state.activeCrewCount > 0) {
      return `Needs you · ${state.activeCrewCount} ${state.activeCrewCount === 1 ? "agent" : "agents"} working`;
    }
    return "Needs you";
  }
  const failureSummary = state.unresolvedFailedThreads.length > 0
    ? `${state.unresolvedFailedThreads.length} failed`
    : state.leadOwnFailed
      ? "last turn failed"
      : null;

  if (state.isLeadRunning) {
    const own = state.isLeadTurnRunning
      ? leadTurnPhaseLabel(resolveLeadTurnPhase({ detectedBucket: state.leadActivityBucket }))
      : state.isLeadBackgroundWorking
        ? "Running background task"
        : "Working";
    const extras: string[] = [];
    if (state.activeCrewCount > 0) {
      extras.push(`${state.activeCrewCount} ${state.activeCrewCount === 1 ? "helper" : "helpers"}`);
    }
    if (failureSummary) {
      extras.push(failureSummary);
    }
    return extras.length > 0 ? `${own} · ${extras.join(" · ")}` : own;
  }
  if (state.activeCrewCount > 0) {
    const base = state.crewActivityLine?.full ?? `${state.activeCrewCount} working`;
    const failed = failureSummary ? ` · ${failureSummary}` : "";
    return `${base}${failed}${prs}`;
  }
  if (state.hasFailed) {
    if (!state.leadOwnFailed && state.unresolvedFailedThreads.length === 1) {
      const name = defaultSessionName(state.unresolvedFailedThreads[0]!);
      return `Failed · ${clipText(name, 32)}`;
    }
    if (!state.leadOwnFailed && state.unresolvedFailedThreads.length > 1) {
      return `Failed · ${state.unresolvedFailedThreads.length} helpers failed`;
    }
    return "Failed";
  }
  if (state.isWaiting) {
    return state.waitsFor ?? "Waiting";
  }
  if (state.isDone) {
    return prs ? `Idle${prs}` : "Idle";
  }
  return "Idle";
}
