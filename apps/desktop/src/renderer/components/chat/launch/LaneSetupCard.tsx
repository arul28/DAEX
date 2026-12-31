import { AddProjectSecretDialog } from "../ProjectSecretCard";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowClockwise,
  ArrowSquareOut,
  CaretRight,
  Cloud,
  CloudArrowDown,
  Copy,
  DownloadSimple,
  Files,
  HardDrives,
  Key,
  Lightning,
  Package,
  Play,
  Scroll,
  ShippingContainer,
  Sparkle,
  Stack,
  TerminalWindow,
  Trash,
  UserCirclePlus,
  Wrench,
  X,
  type Icon,
} from "@phosphor-icons/react";
import type {
  ChatLaunchKind,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  LaneEnvInitStep,
} from "../../../../shared/types";
import {
  CHAT_LAUNCH_CANCELLED_TITLE,
  CHAT_LAUNCH_LANE_DELETED_TITLE,
  CHAT_LAUNCH_REFUSED_TITLE,
  CLOUD_LAUNCH_IN_USE_CANCEL_NOTE,
  chatLaunchCopyText,
  chatLaunchErrorMessage,
  chatLaunchHasWarnings,
  chatLaunchMilestones,
  chatLaunchStageDurationMs,
  chatLaunchStartedAt,
  chatLaunchStageLabel,
  chatLaunchVisibleStages,
  formatChatLaunchDuration,
  isChatLaunchLaneDeleted,
  isChatLaunchRefused,
  isEnvironmentInBackground,
  type ChatLaunchMilestone,
  type ChatLaunchMilestoneId,
} from "../../../../shared/chatLaunch";
import {
  CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE,
  shouldShowFirstLaunchSnapshotNotice,
} from "../../../../shared/accountCloudLaunches";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";
import { confirmDialog } from "../../ui/dialog";
import { STANDARD_EASE } from "../../../lib/motion";
import { openUrlInAdeBrowser } from "../../../lib/openExternal";
import { getChatLaunchEntry, useChatLaunchHostReady } from "../../../state/chatLaunchStore";
import { useChatRuntimeScope } from "../ChatRuntimeScope";
import { showToast } from "../../app/toast/toastStore";
import {
  cancelChatLaunch,
  retryChatLaunch,
  startChatLaunchNow,
} from "./chatLaunchActions";
import { useLaunchDurationText } from "./launchClock";
import {
  StageErrorCallout,
  StageLine,
  StatusMark,
  STEP_CARD_FRAME_CLASS,
  TextAction,
  copyStepCardDetails,
  normalizeStatus,
} from "./stepCardParts";
import { CLOUD_COMPUTER_LIMIT_CODE } from "../../../../shared/adeCloud";
import { openCloudComputerLimitCard } from "../../cloudLane/CloudComputerLimitCard";
import { ClaudeSignInReceipt } from "./CloudSignInStep";
import {
  CompactSignIn,
  DetailsList,
  LaneSetupHeader,
  LaunchSignInStep,
  ReadySummary,
} from "./LaneSetupHeader";
import { BRAND } from "../../../../shared/brand";

export { LaunchAgentMark, launchProviderId } from "./LaneSetupHeader";

/** A launch's own error text without Electron's wrapper; the raw text when the wrapper was all there was. */
export function launchErrorText(raw: string): string {
  return chatLaunchErrorMessage(raw, raw);
}

/**
 * The lane setup card: a header on the night sky (mark, title, then the lane,
 * its repository and the computer's size in one line, live elapsed) that ends
 * in the shared segmented progress rail, then one row per milestone
 * (`chatLaunchMilestones`: cloud workspace, repository, environment, agent),
 * then small text actions. Details opens the full record: one row per stage the
 * host reports, with its time, and the environment's own steps underneath.
 *
 * While a cloud launch waits for a provider sign-in, that is the one thing to
 * do: finished milestones fold into one line, and the sign-in step follows. In
 * the slide-out it is one button, which opens the chat (or, for a launch with
 * no chat yet, the same step in a dialog).
 *
 * Rendered in three places from the same snapshot: under the prompt bubble of
 * a chat whose lane is still being set up (`variant="thread"`), inside a row
 * of the Launches slide-out (`variant="compact"`), and — once the launch is
 * over — as a one-line "Lane set up in 4.2s ›" summary in the transcript that
 * expands back to the stage list.
 *
 * Colour carries status everywhere: running is ADE violet, done is emerald,
 * warning and failure are amber — never red (house rule in `shared/adeCard.ts`).
 *
 * Render cost: milestone rows are memoized on their values and stage rows on
 * their stage (the store keeps unchanged stage objects across snapshots), so a
 * checkout percent tick re-renders the card shell, the rail and that row only. Durations read the shared
 * launch clock (`launchClock.ts`) and re-render just their own text.
 */

export type LaneSetupCardVariant = "thread" | "compact";

/* ── Icons ──────────────────────────────────────────────────────────────── */

export function launchStageIcon(id: ChatLaunchStageId, context: { kind: ChatLaunchKind; templateName?: string | null }): Icon {
  switch (id) {
    case "computer":
      return Cloud;
    case "join":
      return UserCirclePlus;
    case "clone":
      // The repository comes down onto the new computer.
      return DownloadSimple;
    case "fetch":
      return CloudArrowDown;
    case "checkout":
      return Files;
    case "environment":
      return context.templateName ? Stack : Wrench;
    case "agent":
      return context.kind === "cli" ? TerminalWindow : Sparkle;
  }
}

function milestoneIcon(id: ChatLaunchMilestoneId, kind: ChatLaunchKind): Icon {
  switch (id) {
    case "workspace":
      return Cloud;
    case "repository":
      return Files;
    case "environment":
      return Stack;
    case "agent":
      return launchStageIcon("agent", { kind });
  }
}

const ENV_STEP_ICON: Record<LaneEnvInitStep["kind"], Icon> = {
  "env-files": Key,
  docker: ShippingContainer,
  dependencies: Package,
  "mount-points": HardDrives,
  "copy-paths": Copy,
  "setup-script": Scroll,
};


/* ── Durations ──────────────────────────────────────────────────────────── */

function StageDuration({ stage, className }: { stage: Pick<ChatLaunchStage, "status" | "startedAt" | "endedAt">; className?: string }) {
  const live = stage.status === "running" && Boolean(stage.startedAt) && !stage.endedAt;
  const text = useLaunchDurationText(stage.startedAt, stage.endedAt, live);
  return (
    <span className={cn("tabular-nums", className)} data-testid="lane-setup-stage-duration">
      {text}
    </span>
  );
}

function launchDurationMs(snapshot: ChatLaunchSnapshot, nowMs: number): number | null {
  return chatLaunchStageDurationMs({ startedAt: chatLaunchStartedAt(snapshot), endedAt: snapshot.endedAt }, nowMs);
}

/* ── Copy ──────────────────────────────────────────────────────────────── */

export function laneSetupTitle(snapshot: ChatLaunchSnapshot, nowMs = Date.now()): string {
  if (isChatLaunchLaneDeleted(snapshot)) return CHAT_LAUNCH_LANE_DELETED_TITLE;
  switch (snapshot.phase) {
    case "failed":
      if (snapshot.stages.some((stage) => stage.error?.includes("Needs you")) || snapshot.error?.includes("Needs you")) return "Needs you";
      return isChatLaunchRefused(snapshot) ? CHAT_LAUNCH_REFUSED_TITLE : "Lane setup failed";
    case "cancelled":
      return CHAT_LAUNCH_CANCELLED_TITLE;
    case "completed": {
      const duration = formatChatLaunchDuration(launchDurationMs(snapshot, nowMs));
      const warned = chatLaunchHasWarnings(snapshot);
      const lead = warned ? "Lane set up with warnings" : "Lane set up";
      return duration ? `${lead} in ${duration}` : lead;
    }
    case "awaiting-client":
      return "Starting CLI session…";
    default:
      if (snapshot.cloud?.checking) return "Checking the lane…";
      if (snapshot.cloud?.signIn) return `Waiting for ${snapshot.cloud.signIn.label} sign-in`;
      return snapshot.cloud ? `Setting up ${BRAND.CLOUD_NAME} lane…` : "Setting up lane…";
  }
}

/**
 * Past the point Cancel/Delete can undo: the agent (or CLI session) runs. The
 * host refuses a cancel from here on, so the card never sends one.
 */
function launchPastCancel(snapshot: Pick<ChatLaunchSnapshot, "agentStarted" | "phase">): boolean {
  return snapshot.agentStarted || snapshot.phase === "completed";
}

const NOTHING_TO_CANCEL_NOTICE = "Setup finished — nothing to cancel";

/* ── Action visibility ─────────────────────────────────────────────────────
   Pure so the rules are testable without rendering. */

export type LaneSetupActions = {
  cancel: boolean;
  startNow: boolean;
  retry: boolean;
  startAnyway: boolean;
  delete: boolean;
};

export function laneSetupActions(snapshot: ChatLaunchSnapshot): LaneSetupActions {
  const running = snapshot.phase === "running" || snapshot.phase === "awaiting-client";
  const failed = snapshot.phase === "failed";
  const environment = snapshot.stages.find((stage) => stage.id === "environment") ?? null;
  const failedStage = snapshot.stages.find((stage) => stage.status === "failed") ?? null;
  return {
    cancel: running && !snapshot.agentStarted,
    // Start now skips the wait for the setup, so it needs one: not for a sign-in, and not once the setup went to the background.
    startNow: running && !snapshot.agentStarted && !snapshot.cloud?.signIn
      && environment?.status === "running" && !isEnvironmentInBackground(environment, snapshot.kind),
    retry: failed && !snapshot.cloud?.retryRefused && !snapshot.cloud?.retainedCliSignIn,
    startAnyway: failed && !snapshot.cloud?.computerGone && snapshot.laneCreated && failedStage?.id === "environment",
    delete: failed,
  };
}

/* ── Rows ──────────────────────────────────────────────────────────────── */

const EnvironmentSteps = React.memo(function EnvironmentSteps({ steps, compact }: { steps: LaneEnvInitStep[]; compact: boolean }) {
  if (steps.length === 0) return null;
  return (
    <ul
      className={cn(
        "mb-1.5 space-y-px border-l border-fg/[0.07]",
        compact ? "ml-[9px] pl-[17px]" : "ml-[19px] pl-[31px]",
        compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]",
      )}
    >
      {steps.map((step, index) => {
        const status = normalizeStatus(step.status);
        const StepIcon = ENV_STEP_ICON[step.kind] ?? Wrench;
        return (
          <li
            key={`${step.kind}:${index}`}
            className="flex h-[20px] min-w-0 items-center gap-2"
            data-testid="lane-setup-env-step"
            data-step-status={status}
          >
            <StepIcon
              size={11}
              aria-hidden
              className={cn(
                "shrink-0 transition-colors duration-300",
                status === "running" ? "text-violet-300/90"
                  : status === "done" ? "text-emerald-300/65"
                    : status === "failed" ? "text-amber-300/85"
                      : "text-fg/25",
              )}
            />
            <span className={cn("min-w-0 flex-1 truncate", status === "pending" || status === "skipped" ? "text-fg/35" : status === "running" ? "text-fg/78" : "text-fg/55")} title={step.label}>
              {step.label}
            </span>
            {status === "failed" && step.error ? (
              <span className="min-w-0 max-w-[55%] truncate text-amber-200/75" title={step.error}>{step.error}</span>
            ) : typeof step.durationMs === "number" ? (
              <span className="shrink-0 tabular-nums text-fg/30">{formatChatLaunchDuration(step.durationMs)}</span>
            ) : null}
            <StatusMark status={step.status} size={9} />
          </li>
        );
      })}
    </ul>
  );
});


const StageRow = React.memo(function StageRow({
  stage,
  kind,
  templateName,
  compact,
  cloud,
  copyText,
}: {
  stage: ChatLaunchStage;
  kind: ChatLaunchKind;
  templateName: string | null;
  compact: boolean;
  cloud: boolean;
  /** The project copy to the person's own computer says itself in one line. */
  copyText: string | null;
}) {
  const context = { kind, templateName };
  const background = isEnvironmentInBackground(stage, kind);
  // The steps under the row say what a background setup does; the host's sentence is a log line.
  const detail = copyText ? null : background ? "Running in background" : stage.detail?.trim() || null;
  const percent = (stage.id === "checkout" || stage.id === "clone") && stage.status === "running" ? stage.percent : null;
  const stageError = (stage.status === "failed" || stage.status === "warning") ? stage.error?.trim() || null : null;
  return (
    <li data-testid="lane-setup-stage" data-stage-id={stage.id} data-stage-status={stage.status}>
      <StageLine
        icon={launchStageIcon(stage.id, context)}
        status={background ? "done" : stage.status}
        label={copyText ?? chatLaunchStageLabel(stage.id, context)}
        detail={detail}
        percent={percent}
        compact={compact}
        cloud={cloud}
        mark={background ? BACKGROUND_MARK : undefined}
        trailing={background ? null : <StageDuration stage={stage} className="min-w-[3rem] shrink-0 text-right text-fg/50" />}
      />
      {stageError ? (
        <StageErrorCallout
          error={launchErrorText(stageError)}
          compact={compact}
          className={compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]"}
        />
      ) : null}
      {stage.id === "environment" && stage.steps?.length ? (
        <EnvironmentSteps steps={stage.steps} compact={compact} />
      ) : null}
    </li>
  );
});

/** A milestone that goes on while nothing waits for it: a still dot, not a spinner. */
const BACKGROUND_MARK = (
  <span className="grid h-4 w-4 shrink-0 place-items-center" data-launch-glyph="background" aria-hidden>
    <span className="h-1.5 w-1.5 rounded-full bg-fg/30" />
  </span>
);

const MilestoneRow = React.memo(function MilestoneRow({
  milestone,
  kind,
  compact,
  cloud,
}: {
  milestone: ChatLaunchMilestone;
  kind: ChatLaunchKind;
  compact: boolean;
  cloud: boolean;
}) {
  const { status, background, error } = milestone;
  return (
    <li
      data-testid="lane-setup-milestone"
      data-milestone-id={milestone.id}
      data-milestone-status={background ? "background" : status}
    >
      <StageLine
        icon={milestoneIcon(milestone.id, kind)}
        status={background ? "done" : status}
        label={milestone.label}
        detail={milestone.detail}
        percent={milestone.percent}
        compact={compact}
        cloud={cloud}
        mark={background ? BACKGROUND_MARK : undefined}
        trailing={background ? null : <StageDuration stage={milestone} className="min-w-[3rem] shrink-0 text-right text-fg/50" />}
      />
      {error ? (
        <StageErrorCallout
          error={launchErrorText(error)}
          compact={compact}
          className={compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]"}
        />
      ) : null}
    </li>
  );
}, (a, b) => a.kind === b.kind && a.compact === b.compact && a.cloud === b.cloud
  && (Object.keys(a.milestone) as Array<keyof ChatLaunchMilestone>).every((key) => a.milestone[key] === b.milestone[key]));

/** The full record: every stage the host reports, with its time and steps. */
function StageList({ snapshot, compact }: { snapshot: ChatLaunchSnapshot; compact: boolean }) {
  return (
    <ul className={cn("mt-1.5 border-t border-fg/[0.06]", compact ? "divide-y divide-fg/[0.045]" : "ade-lsc-rows")} aria-label="All setup stages">
      {chatLaunchVisibleStages(snapshot).map((stage) => (
        <StageRow
          key={stage.id}
          stage={stage}
          kind={snapshot.kind}
          templateName={snapshot.templateName}
          compact={compact}
          cloud={snapshot.cloud != null}
          copyText={chatLaunchCopyText(stage, snapshot.stages)}
        />
      ))}
    </ul>
  );
}

/* ── The card ──────────────────────────────────────────────────────────── */

export function LaneSetupCard({
  snapshot,
  variant = "thread",
  className,
  onOpen,
  showTitle = true,
  inlineTerminalSignIn = false,
}: {
  snapshot: ChatLaunchSnapshot;
  variant?: LaneSetupCardVariant;
  className?: string;
  /** Slide-out only: open the chat / CLI session once it exists. */
  onOpen?: (() => void) | null;
  showTitle?: boolean;
  /** Render Claude/Codex/terminal sign-in inline when mounted outside a pane with a composer slot (e.g. CloudCliLaunchCard). */
  inlineTerminalSignIn?: boolean;
}) {
  const compact = variant === "compact";
  const reduceMotion = useReducedMotion();
  const hostReady = useChatLaunchHostReady(snapshot.launchId);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [readyOpen, setReadyOpen] = useState(false);
  const milestones = useMemo(() => chatLaunchMilestones(snapshot), [snapshot]);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Set while the Cancel/Delete confirmation is up; aborting withdraws it.
  const [confirmAbort, setConfirmAbort] = useState<AbortController | null>(null);
  const confirmAbortRef = useRef<AbortController | null>(null);
  const actions = laneSetupActions(snapshot);
  const failed = snapshot.phase === "failed";
  // Refused before anything was made: the sentence, not a failed step.
  const refused = isChatLaunchRefused(snapshot);
  const cloudLaunch = snapshot.cloud != null;
  /**
   * What "Copy details" puts on the clipboard for a failed launch: the launch
   * id, the step and the sentence the card shows. The snapshot carries no
   * secret; nothing else goes in.
   */
  const copyFailureDetails = () => {
    const failedStage = snapshot.stages.find((stage) => stage.status === "failed") ?? null;
    copyStepCardDetails([
      `Launch: ${snapshot.launchId}`,
      failedStage ? `Step: ${chatLaunchStageLabel(failedStage.id, { kind: snapshot.kind, templateName: snapshot.templateName })} (${failedStage.id})` : null,
      `What happened: ${chatLaunchErrorMessage(failedStage?.error?.trim() || snapshot.error?.trim() || "", "Setup stopped.")}`,
    ], "launch details");
  };
  const { binding: secretPin } = useChatRuntimeScope();
  const [addingSecrets, setAddingSecrets] = useState(false);
  const needsInput = failed && [snapshot.error, ...snapshot.stages.map((s) => s.error)].some((error) => error?.includes("Needs you"));

  const run = (name: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(name);
    setActionError(null);
    setNotice(null);
    void action()
      // The host's own words (e.g. "This chat already started. …"), minus the IPC wrapper.
      .catch((error: unknown) => setActionError(chatLaunchErrorMessage(error, "That didn't work. Try again.")))
      .finally(() => setBusy(null));
  };

  const confirmDelete = (name: "cancel" | "delete") => {
    const subject = snapshot.kind === "cli" ? "CLI session" : "chat";
    const launchId = snapshot.launchId;
    const laneExists = snapshot.laneCreated;
    // The person sees that someone used the computer: their yes deletes that work too (without it the server keeps it).
    const warnedInUse = cloudLaunch && snapshot.cloud?.computerInUse === true;
    const abort = new AbortController();
    confirmAbortRef.current = abort;
    setConfirmAbort(abort);
    void confirmDialog({
      title: name === "cancel" || cloudLaunch ? "Cancel this launch?" : "Delete this launch?",
      message: cloudLaunch
        // An ADE Cloud lane's computer was made for it alone: it goes too.
        ? `${BRAND.NAME} stops the setup and deletes the ${BRAND.CLOUD_NAME} computer it made for this lane.${warnedInUse ? ` ${CLOUD_LAUNCH_IN_USE_CANCEL_NOTE}` : ""} Your prompt goes back into the composer.`
        : laneExists
          ? `${BRAND.NAME} deletes the lane it created for this ${subject} — its worktree and its local and remote branch — and the ${subject} itself. Your prompt goes back into the composer.`
          : "Setup stops before a lane is created. Your prompt goes back into the composer.",
      confirmLabel: cloudLaunch ? "Stop and delete computer" : laneExists ? `Delete lane and ${subject}` : "Stop setup",
      destructive: true,
      signal: abort.signal,
    }).then((ok) => {
      if (confirmAbortRef.current === abort) confirmAbortRef.current = null;
      setConfirmAbort((current) => (current === abort ? null : current));
      if (!ok) return;
      // The launch may have moved on while the dialog was up: never cancel a
      // chat that already runs (its lane is now the user's to delete).
      const latest = getChatLaunchEntry(launchId)?.snapshot ?? null;
      if (!latest || latest.phase === "cancelled") return;
      if (launchPastCancel(latest)) {
        setNotice(NOTHING_TO_CANCEL_NOTICE);
        return;
      }
      run(name, () => cancelChatLaunch(launchId, { deleteComputer: warnedInUse }));
    });
  };

  // The launch finished (or was cancelled elsewhere) while the dialog was up:
  // close it and say why, rather than leave a confirm that no longer applies.
  const pastCancel = launchPastCancel(snapshot);
  const cancelledElsewhere = snapshot.phase === "cancelled";
  useEffect(() => {
    if (!confirmAbort || (!pastCancel && !cancelledElsewhere)) return;
    confirmAbort.abort();
    if (pastCancel) setNotice(NOTHING_TO_CANCEL_NOTICE);
  }, [cancelledElsewhere, confirmAbort, pastCancel]);

  // A finished launch can also collapse this card (thread) or drop its row
  // (slide-out) in the same update, taking the dialog with it: say so in a toast.
  const launchIdRef = useRef(snapshot.launchId);
  launchIdRef.current = snapshot.launchId;
  useEffect(() => () => {
    const abort = confirmAbortRef.current;
    if (!abort) return;
    confirmAbortRef.current = null;
    abort.abort();
    const latest = getChatLaunchEntry(launchIdRef.current)?.snapshot;
    if (latest && launchPastCancel(latest)) showToast({ title: NOTHING_TO_CANCEL_NOTICE, tone: "info" });
  }, []);

  // The start's GitHub check couldn't tell whether the repository clones (C4): said until the clone is done.
  const gitWarning = snapshot.cloud?.warning && !snapshot.stages.some((stage) => stage.id === "clone" && stage.status === "done")
    ? snapshot.cloud.warning
    : null;
  // ADE Cloud's own sign-in for the new computer stopped on a page a person must confirm: one tap, on the account's page.
  const approvalUrl = snapshot.phase === "running"
    && snapshot.stages.some((stage) => stage.id === "join" && stage.status === "running")
    ? snapshot.cloud?.approvalUrl ?? null
    : null;
  // A refusal with a page that fixes it (GitHub has no access to the repository): that page, beside Retry.
  const failureFix = failed ? snapshot.cloud?.fix ?? null : null;
  // The new computer waits for the chat's provider sign-in (the server launcher's `waiting_for_sign_in`).
  const signIn = !failed && snapshot.phase !== "cancelled" ? snapshot.cloud?.signIn ?? null : null;
  const textSize = compact ? "text-[11.5px]" : "text-[length:calc(var(--chat-font-size)*12/14)]";
  const metaSize = compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]";
  // Inside a chat pane, AgentChatPane renders Claude/Codex/terminal sign-in once above the composer;
  // standalone panes without a composer (CloudCliLaunchCard) pass `inlineTerminalSignIn`.
  const composerSignIn = !inlineTerminalSignIn && signIn != null
    && (signIn.provider === "claude" || signIn.provider === "codex" || signIn.kind === "terminal");
  const compactSignIn = compact ? signIn : null;
  const threadSignIn = compact || composerSignIn ? null : signIn;
  const framed = !compact || showTitle;
  const ready = signIn && !compact ? milestones.filter(({ id, status }) => id !== "agent" && status === "done") : [];
  const rows = compactSignIn
    // The rail over the row has the progress; the slide-out keeps to the one thing to do.
    ? []
    : milestones.filter((milestone) => {
      // The slide-out's failed row leads with what failed, not with what never ran.
      if (compact && failed) return milestone.status !== "pending";
      if (milestone.id === "agent") return threadSignIn == null;
      return readyOpen || !ready.includes(milestone);
    });
  const showActions = !refused || Boolean(onOpen) || failureFix != null || actions.retry || actions.delete;

  return (
    <div
      data-testid="lane-setup-card"
      data-launch-id={snapshot.launchId}
      data-launch-phase={snapshot.phase}
      className={cn(
        "font-sans",
        textSize,
        framed ? STEP_CARD_FRAME_CLASS : "w-full",
        className,
      )}
      data-failed={failed || undefined}
    >
      {showTitle ? (
        <LaneSetupHeader snapshot={snapshot} title={laneSetupTitle(snapshot)} milestones={milestones} />
      ) : null}

      <div className={framed ? "ade-lsc-body" : undefined}>
      {needsInput ? <>
        <button className="kit-btn" type="button" onClick={() => setAddingSecrets(true)}>Add secrets</button>
        <AddProjectSecretDialog open={addingSecrets} onOpenChange={setAddingSecrets} pin={secretPin} onSaved={() => setAddingSecrets(false)} />
      </> : null}
      {refused ? (
        <div data-testid="lane-setup-refusal" className="mt-2">
          <StageErrorCallout error={snapshot.error?.trim() || `${BRAND.NAME} couldn't start this launch.`} compact={compact} className={metaSize} />
        </div>
      ) : (
        <>
          {ready.length > 0 ? (
            <ReadySummary snapshot={snapshot} milestones={ready} expanded={readyOpen} onToggle={() => setReadyOpen((open) => !open)} />
          ) : null}
          {rows.length > 0 ? (
            <ul className={compact ? "divide-y divide-fg/[0.045]" : "ade-lsc-rows"} aria-label="Lane setup steps">
              {rows.map((milestone) => (
                <MilestoneRow key={milestone.id} milestone={milestone} kind={snapshot.kind} compact={compact} cloud={cloudLaunch} />
              ))}
            </ul>
          ) : null}
        </>
      )}

      {failed && !refused && snapshot.error?.trim() && !snapshot.stages.some((stage) => stage.status === "failed") ? (
        // A failure no row holds (a cloud launch the server ended in its sign-in step): its sentence under the rows.
        <div data-testid="lane-setup-failure" className="mt-1.5">
          <StageErrorCallout error={launchErrorText(snapshot.error)} compact={compact} className={metaSize} />
        </div>
      ) : null}

      {(snapshot.phase === "cancelled" || isChatLaunchLaneDeleted(snapshot)) && snapshot.cloud?.endNote ? (
        <p data-testid="lane-setup-end-note" className={cn("mt-1.5 text-muted-fg", metaSize)}>{snapshot.cloud.endNote}</p>
      ) : null}

      {failed && snapshot.cloud?.refusal?.code === CLOUD_COMPUTER_LIMIT_CODE ? (
        // All the plan's cloud computers in use: the card offers the three ways out, then Retry starts this one.
        <div className={cn("mt-1.5", metaSize)}>
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            data-testid="lane-setup-computer-limit"
            onClick={() => openCloudComputerLimitCard(snapshot.cloud?.refusal?.computerLimit ?? null, snapshot.laneId)}
          >
            See your options
          </button>
        </div>
      ) : null}

      {snapshot.phase === "running" && (snapshot.cloud?.signedInProvider || snapshot.cloud?.claudeSignedIn) && !signIn && (
        <ClaudeSignInReceipt provider={snapshot.cloud.signedInProvider ?? "claude"} />
      )}
      {compactSignIn ? <CompactSignIn snapshot={snapshot} signIn={compactSignIn} onOpen={onOpen ?? null} /> : null}
      {threadSignIn ? <LaunchSignInStep snapshot={snapshot} signIn={threadSignIn} className="mt-1.5" metaClassName={metaSize} /> : null}

      {approvalUrl ? (
        <Banner
          layout="inline"
          testId="lane-setup-approve"
          style={{ marginTop: 6 }}
          model={{
            id: "lane-setup-approval",
            tone: "warning",
            title: "Confirm this computer joining your account",
            detail: `${BRAND.CLOUD_NAME} couldn't sign this computer in automatically. Confirm it in your browser to continue.`,
            actions: [
              {
                label: "Confirm sign-in",
                // The approval is the account's, not a machine's: this computer's ADE browser, where the person is signed in.
                onClick: () => openUrlInAdeBrowser(approvalUrl, { keepChatVisible: true }),
              },
            ],
          }}
        />
      ) : null}

      {gitWarning ? (
        <Banner
          layout="inline"
          style={{ marginTop: 6 }}
          model={{ id: "lane-setup-git-warning", tone: "warning", title: gitWarning }}
        />
      ) : null}

      <AnimatePresence initial={false}>
        {detailsOpen ? (
          <motion.div
            key="details"
            initial={reduceMotion ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={reduceMotion ? undefined : { opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: STANDARD_EASE }}
            className="overflow-hidden"
          >
            <StageList snapshot={snapshot} compact={compact} />
            <DetailsList snapshot={snapshot} compact={compact} errorText={snapshot.error ? launchErrorText(snapshot.error) : null} />
          </motion.div>
        ) : null}
      </AnimatePresence>

      {actionError ? (
        <Banner
          layout="inline"
          style={{ marginTop: 6 }}
          model={{
            id: "lane-setup-action-error",
            tone: "error",
            title: actionError,
            report: { surface: "lane_setup_action" },
            dismiss: { onDismiss: () => setActionError(null) },
          }}
        />
      ) : notice ? (
        <p className={cn("mt-1.5 leading-snug text-fg/55", metaSize)} role="status" data-testid="lane-setup-notice">{notice}</p>
      ) : null}

      {showActions ? (
        <div className={cn(compact ? "mt-1.5 flex min-w-0 flex-wrap items-center gap-1" : "ade-lsc-foot", metaSize)}>
          {!refused ? (
            <button
              type="button"
              className={compact ? "inline-flex items-center gap-1 rounded-md py-0.5 pr-1.5 text-fg/60 transition-colors hover:text-fg" : "ade-lsc-details"}
              aria-expanded={detailsOpen}
              onClick={() => setDetailsOpen((open) => !open)}
              data-testid="lane-setup-details-toggle"
            >
              <CaretRight size={10} weight="bold" aria-hidden className={cn("shrink-0 transition-transform duration-150", detailsOpen && "rotate-90")} />
              Details
            </button>
          ) : null}
          {!compact && cloudLaunch && !failed && snapshot.phase !== "cancelled" && shouldShowFirstLaunchSnapshotNotice(snapshot.cloud?.snapshot) ? (
            <span
              data-testid="lane-setup-snapshot-notice"
              title={CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE}
              className="ml-3 inline-flex min-w-0 items-center gap-1 text-fg/50"
            >
              <Lightning size={10} weight="fill" aria-hidden className="shrink-0" />
              <span className="min-w-0 truncate">Next launch here will be faster</span>
            </span>
          ) : null}
          <span className="ml-auto" aria-hidden />
          {onOpen && !compactSignIn ? (
            <TextAction tone="primary" onClick={onOpen} testId="lane-setup-open">
              <ArrowSquareOut size={11} weight="bold" aria-hidden />
              Open
            </TextAction>
          ) : null}
          {failureFix ? (
            <TextAction
              tone="primary"
              // A page of the person's own account, so this computer's browser, not the chat's machine.
              onClick={() => openUrlInAdeBrowser(failureFix.url)}
              testId="lane-setup-fix"
            >
              <ArrowSquareOut size={11} weight="bold" aria-hidden />
              {failureFix.label}
            </TextAction>
          ) : null}
          {actions.startNow ? (
            <TextAction
              tone="primary"
              disabled={busy != null}
              onClick={() => run("start-now", () => startChatLaunchNow(snapshot.launchId))}
              testId="lane-setup-start-now"
            >
              <Lightning size={11} weight="fill" aria-hidden />
              Start now
            </TextAction>
          ) : null}
          {actions.retry ? (
            <TextAction
              tone="primary"
              disabled={busy != null}
              onClick={() => run("retry", () => retryChatLaunch(snapshot.launchId))}
              testId="lane-setup-retry"
            >
              <ArrowClockwise size={11} weight="bold" aria-hidden />
              Retry
            </TextAction>
          ) : null}
          {actions.startAnyway ? (
            <TextAction
              disabled={busy != null}
              onClick={() => run("start-anyway", () => startChatLaunchNow(snapshot.launchId))}
              testId="lane-setup-start-anyway"
            >
              <Play size={11} weight="fill" aria-hidden />
              Start anyway
            </TextAction>
          ) : null}
          {actions.delete ? (
            <TextAction disabled={busy != null} onClick={() => confirmDelete("delete")} testId="lane-setup-delete">
              {cloudLaunch ? <X size={10} weight="bold" aria-hidden /> : <Trash size={11} aria-hidden />}
              {cloudLaunch ? "Cancel" : "Delete"}
            </TextAction>
          ) : null}
          {failed ? (
            <TextAction onClick={copyFailureDetails} testId="lane-setup-copy-details">
              <Copy size={11} aria-hidden />
              Copy details
            </TextAction>
          ) : null}
          {actions.cancel ? (
            <TextAction
              disabled={busy != null || !hostReady}
              onClick={() => confirmDelete("cancel")}
              testId="lane-setup-cancel"
            >
              <X size={10} weight="bold" aria-hidden />
              Cancel
            </TextAction>
          ) : null}
        </div>
      ) : null}
      </div>
    </div>
  );
}
