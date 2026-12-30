import { AddProjectSecretDialog } from "../ProjectSecretCard";
import React, { useEffect, useRef, useState } from "react";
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
  Warning,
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
  LANE_SETUP_CARD_TEMPLATE_METRIC,
  chatLaunchCopyText,
  chatLaunchErrorMessage,
  chatLaunchHasWarnings,
  chatLaunchStageDurationMs,
  chatLaunchStartedAt,
  chatLaunchStageLabel,
  formatChatLaunchDuration,
  isChatLaunchLaneDeleted,
  isChatLaunchRefused,
} from "../../../../shared/chatLaunch";
import {
  CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE,
  CLOUD_WARM_SNAPSHOT_LABEL,
  isWarmSnapshotLaunch,
  shouldShowFirstLaunchSnapshotNotice,
} from "../../../../shared/accountCloudLaunches";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";
import { BranchIcon, LaneIcon } from "../../ui/vcsIcons";
import { confirmDialog } from "../../ui/dialog";
import { LaneNamingLabel } from "../../terminals/LaneNamingLabel";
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
import { LaunchProgressRail } from "./LaunchProgressRail";
import { useLaunchDurationText } from "./launchClock";
import { CloudMark } from "../../remoteTargets/cloudBrand";
import {
  Chip,
  CloudDrift,
  PHASE_TILE_TONE,
  StageErrorCallout,
  StageLine,
  StatusMark,
  StepCardHeader,
  TextAction,
  copyStepCardDetails,
  normalizeStatus,
  stepCardFrameClass,
} from "./stepCardParts";
import { CLOUD_COMPUTER_LIMIT_CODE } from "../../../../shared/adeCloud";
import { openCloudComputerLimitCard } from "../../cloudLane/CloudComputerLimitCard";
import { ClaudeSignInReceipt, CloudSignInStep } from "./CloudSignInStep";
import { BRAND } from "../../../../shared/brand";

/** A launch's own error text without Electron's wrapper; the raw text when the wrapper was all there was. */
export function launchErrorText(raw: string): string {
  return chatLaunchErrorMessage(raw, raw);
}

/**
 * The lane setup card: a header (phase tile, title, lane + base chips, live
 * elapsed), the shared segmented progress rail, then one row per stage the
 * host reports — `[stage icon] label  detail ........ duration [status]` —
 * with the environment's own steps nested underneath, then small text actions.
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
 * Render cost: stage rows are memoized and the store keeps unchanged stage
 * objects across snapshots, so a checkout percent tick re-renders the card
 * shell, the rail and the checkout row only. Durations read the shared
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

const ENV_STEP_ICON: Record<LaneEnvInitStep["kind"], Icon> = {
  "env-files": Key,
  docker: ShippingContainer,
  dependencies: Package,
  "mount-points": HardDrives,
  "copy-paths": Copy,
  "setup-script": Scroll,
};


/* ── Durations ──────────────────────────────────────────────────────────── */

function StageDuration({ stage, className }: { stage: ChatLaunchStage; className?: string }) {
  const live = stage.status === "running" && Boolean(stage.startedAt) && !stage.endedAt;
  const text = useLaunchDurationText(stage.startedAt, stage.endedAt, live);
  return (
    <span className={cn("tabular-nums", className)} data-testid="lane-setup-stage-duration">
      {text}
    </span>
  );
}

function LaunchElapsed({ snapshot, className }: { snapshot: ChatLaunchSnapshot; className?: string }) {
  const live = !snapshot.endedAt && (snapshot.phase === "running" || snapshot.phase === "awaiting-client");
  const text = useLaunchDurationText(chatLaunchStartedAt(snapshot), snapshot.endedAt, live);
  return <span className={cn("shrink-0 tabular-nums", className)} data-testid="lane-setup-elapsed">{text}</span>;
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
      return "Setting up lane…";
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
    startNow: running && !snapshot.agentStarted && environment?.status === "running",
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
        "mb-1.5 ml-[9px] space-y-px border-l border-fg/[0.07] pl-[17px]",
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
  showSteps,
  cloud,
  copyText,
}: {
  stage: ChatLaunchStage;
  kind: ChatLaunchKind;
  templateName: string | null;
  compact: boolean;
  showSteps: boolean;
  cloud: boolean;
  /** The project copy to the person's own computer says itself in one line. */
  copyText: string | null;
}) {
  const context = { kind, templateName };
  const detail = copyText ? null : stage.detail?.trim() || null;
  const percent = (stage.id === "checkout" || stage.id === "clone") && stage.status === "running" ? stage.percent : null;
  return (
    <li data-testid="lane-setup-stage" data-stage-id={stage.id} data-stage-status={stage.status}>
      <StageLine
        icon={launchStageIcon(stage.id, context)}
        status={stage.status}
        label={copyText ?? chatLaunchStageLabel(stage.id, context)}
        detail={detail}
        percent={percent}
        compact={compact}
        cloud={cloud}
        trailing={<StageDuration stage={stage} className="min-w-[3rem] shrink-0 text-right text-fg/35" />}
      />
      {(stage.status === "failed" || stage.status === "warning") && stage.error ? (
        <StageErrorCallout
          error={launchErrorText(stage.error)}
          compact={compact}
          className={compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]"}
        />
      ) : null}
      {stage.id === "environment" && showSteps && stage.steps?.length ? (
        <EnvironmentSteps steps={stage.steps} compact={compact} />
      ) : null}
    </li>
  );
});

function DetailsList({ snapshot, compact }: { snapshot: ChatLaunchSnapshot; compact: boolean }) {
  const rows: Array<[string, string, boolean?]> = [];
  if (snapshot.branchRef) rows.push(["Branch", snapshot.branchRef.replace(/^refs\/heads\//, ""), true]);
  if (snapshot.baseRef) rows.push(["Base", snapshot.baseRef, true]);
  if (snapshot.worktreePath) rows.push(["Worktree", snapshot.worktreePath, true]);
  if (snapshot.templateName) rows.push([LANE_SETUP_CARD_TEMPLATE_METRIC, snapshot.templateName]);
  if (snapshot.error) rows.push(["Error", launchErrorText(snapshot.error)]);
  if (rows.length === 0) return null;
  return (
    <dl
      data-testid="lane-setup-details"
      className={cn(
        "mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-fg/[0.05] bg-black/[0.12] px-2.5 py-2",
        compact ? "text-[10.5px]" : "text-[length:calc(var(--chat-font-size)*11/14)]",
      )}
    >
      {rows.map(([label, value, mono]) => (
        <React.Fragment key={label}>
          <dt className="text-fg/35">{label}</dt>
          <dd className={cn("min-w-0 truncate", label === "Error" ? "text-amber-200/80" : "text-fg/60", mono && "font-mono")} title={value}>
            {value}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}


function CardHeader({ snapshot, metaSize }: { snapshot: ChatLaunchSnapshot; metaSize: string }) {
  const failed = snapshot.phase === "failed";
  const cloud = snapshot.cloud != null;
  const base = snapshot.baseRef ?? (snapshot.branchRef ? snapshot.branchRef.replace(/^refs\/heads\//, "") : null);
  const makingComputer = cloud && snapshot.stages.some((stage) => stage.id === "computer" && stage.status === "running");
  // Running ADE Cloud launches wear the blue; failed stays amber, done green.
  const tileTone = cloud && (snapshot.phase === "running" || snapshot.phase === "awaiting-client")
    ? "adec-tile"
    : PHASE_TILE_TONE[snapshot.phase];
  return (
    <StepCardHeader
      backdrop={makingComputer ? <CloudDrift /> : null}
      tileTone={tileTone}
      tileIcon={failed ? <Warning size={13} weight="bold" /> : cloud ? <CloudMark size={13} bold /> : <LaneIcon size={13} weight="bold" />}
      title={laneSetupTitle(snapshot)}
      titleTestId="lane-setup-title"
      failed={failed}
      // A refused launch made nothing, so it has no time to show.
      trailing={isChatLaunchRefused(snapshot) ? null : <LaunchElapsed snapshot={snapshot} className={cn("ml-auto text-fg/38", metaSize)} />}
      metaSize={metaSize}
      chips={(
        <>
          <Chip title={snapshot.laneName}>
            <LaneIcon size={10} className="text-violet-300/80" />
            <span className="min-w-0 truncate"><LaneNamingLabel laneName={snapshot.laneName} naming={snapshot.laneNaming} /></span>
          </Chip>
          {base ? (
            <Chip title={base} mono>
              <BranchIcon size={10} className="text-fg/40" />
              <span className="min-w-0 truncate">{base}</span>
            </Chip>
          ) : null}
          {isWarmSnapshotLaunch(snapshot.cloud?.snapshot) ? (
            <Chip title={CLOUD_WARM_SNAPSHOT_LABEL}>
              <Lightning size={10} weight="fill" className="text-fg/55" />
              <span data-testid="lane-setup-warm-snapshot">{CLOUD_WARM_SNAPSHOT_LABEL}</span>
            </Chip>
          ) : null}
        </>
      )}
    />
  );
}

/* ── The card ──────────────────────────────────────────────────────────── */

export function LaneSetupCard({
  snapshot,
  variant = "thread",
  className,
  onOpen,
  showTitle = true,
}: {
  snapshot: ChatLaunchSnapshot;
  variant?: LaneSetupCardVariant;
  className?: string;
  /** Slide-out only: open the chat / CLI session once it exists. */
  onOpen?: (() => void) | null;
  showTitle?: boolean;
}) {
  const compact = variant === "compact";
  const reduceMotion = useReducedMotion();
  const hostReady = useChatLaunchHostReady(snapshot.launchId);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [expandedPendingKey, setExpandedPendingKey] = useState<string | null>(null);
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
  const envStage = snapshot.stages.find((stage) => stage.id === "environment");
  const showEnvSteps = Boolean(detailsOpen || envStage?.status === "running" || envStage?.status === "failed");
  const { binding: secretPin } = useChatRuntimeScope();
  const [addingSecrets, setAddingSecrets] = useState(false);
  const needsInput = failed && [snapshot.error, ...snapshot.stages.map((s) => s.error)].some((error) => error?.includes("Needs you"));
  const hasDetails = Boolean(snapshot.branchRef || snapshot.baseRef || snapshot.worktreePath || snapshot.templateName || (snapshot.error && !refused));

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
  // In compact failure panels (the corner slide-out), collapse untouched trailing
  // pending stages by default so the failed step, its error and Retry/Cancel stay
  // immediately visible without scrolling. Keyed on launch id + attempt timestamp
  // so a reused card or retry collapses cleanly without an effect.
  const canFoldPending = compact && failed && !refused;
  const pendingFoldKey = `${snapshot.launchId}:${snapshot.startedAt}:${snapshot.endedAt ?? ""}`;
  const showPendingInCompact = expandedPendingKey === pendingFoldKey;
  const pendingStageCount = canFoldPending
    ? snapshot.stages.reduce((count, stage) => count + (stage.status === "pending" ? 1 : 0), 0)
    : 0;
  const visibleStages = pendingStageCount > 0 && !showPendingInCompact
    ? snapshot.stages.filter((stage) => stage.status !== "pending")
    : snapshot.stages;
  const showActions = hasDetails || (envStage?.steps?.length ?? 0) > 0 || Boolean(onOpen) || failureFix != null
    || actions.startNow || actions.retry || actions.startAnyway || actions.delete || actions.cancel;

  return (
    <div
      data-testid="lane-setup-card"
      data-launch-id={snapshot.launchId}
      data-launch-phase={snapshot.phase}
      className={cn(
        "font-sans",
        textSize,
        compact
          ? "w-full"
          : stepCardFrameClass(failed),
        className,
      )}
    >
      {showTitle ? (
        <>
          <CardHeader snapshot={snapshot} metaSize={metaSize} />
          {refused ? null : <LaunchProgressRail stages={snapshot.stages} cloud={cloudLaunch} className="mb-1 mt-3" />}
        </>
      ) : null}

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
          <ul className="divide-y divide-fg/[0.045]" aria-label="Lane setup stages">
            {visibleStages.map((stage) => (
              <StageRow
                key={stage.id}
                stage={stage}
                kind={snapshot.kind}
                templateName={snapshot.templateName}
                compact={compact}
                showSteps={showEnvSteps}
                cloud={cloudLaunch}
                copyText={chatLaunchCopyText(stage, snapshot.stages)}
              />
            ))}
          </ul>
          {pendingStageCount > 0 ? (
            <button
              type="button"
              onClick={() => setExpandedPendingKey((current) => (current === pendingFoldKey ? null : pendingFoldKey))}
              className={cn(
                "mt-0.5 inline-flex items-center gap-1 rounded px-1 py-0.5 text-fg/40 transition-colors hover:bg-fg/[0.04] hover:text-fg/70",
                metaSize,
              )}
            >
              <CaretRight
                size={9}
                weight="bold"
                aria-hidden
                className={cn("transition-transform duration-150", showPendingInCompact && "rotate-90")}
              />
              {showPendingInCompact
                ? "Hide remaining steps"
                : `${pendingStageCount} remaining ${pendingStageCount === 1 ? "step" : "steps"}`}
            </button>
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
      {signIn && (variant !== "thread" || (signIn.provider !== "claude" && signIn.provider !== "codex" && signIn.kind !== "terminal")) ? (
        <CloudSignInStep
          signIn={signIn}
          cli={snapshot.kind === "cli"}
          instanceId={snapshot.cloud?.instanceId ?? null}
          machineKey={snapshot.cloud?.machineKey}
          launchId={snapshot.launchId}
          currentModelId={snapshot.modelId ?? null}
          cloudOs={snapshot.cloud?.os ?? null}
          testId="lane-setup-sign-in"
          className="mt-1.5"
          metaClassName={metaSize}
        />
      ) : null}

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

      {cloudLaunch && !refused && !failed && snapshot.phase !== "cancelled" && shouldShowFirstLaunchSnapshotNotice(snapshot.cloud?.snapshot) ? (
        <p
          data-testid="lane-setup-snapshot-notice"
          className={cn("mt-2 flex items-start gap-1.5 leading-snug text-fg/60", metaSize)}
        >
          <Lightning size={12} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-fg/45" />
          <span>{CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE}</span>
        </p>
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
            <DetailsList snapshot={snapshot} compact={compact} />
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
        <div className={cn("mt-1 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 border-t border-fg/[0.05] pt-1.5 px-0", !compact && "-mx-1.5", metaSize)}>
          {hasDetails || (envStage?.steps?.length ?? 0) > 0 ? (
            <TextAction onClick={() => setDetailsOpen((open) => !open)} testId="lane-setup-details-toggle">
              <CaretRight
                size={10}
                weight="bold"
                aria-hidden
                className={cn("transition-transform duration-150", detailsOpen && "rotate-90")}
              />
              Details
            </TextAction>
          ) : null}
          <span className="ml-auto" aria-hidden />
          {onOpen ? (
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
  );
}
