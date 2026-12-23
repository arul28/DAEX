import React, { useEffect, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CaretRight, Check, CircleNotch, Warning, Wrench } from "@phosphor-icons/react";
import type { AdeCardPayload, AdeCardRow } from "../../../../shared/adeCard";
import type {
  ChatLaunchKind,
  ChatLaunchSnapshot,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
} from "../../../../shared/types";
import {
  CHAT_LAUNCH_STAGE_ORDER,
  LANE_SETUP_CARD_TEMPLATE_METRIC,
  chatLaunchHasWarnings,
  chatLaunchStageLabel,
  isChatLaunchPending,
  isChatLaunchTerminal,
  laneSetupLaunchIdFromCardId,
} from "../../../../shared/chatLaunch";
import { cn } from "../../ui/cn";
import { LaneIcon } from "../../ui/vcsIcons";
import { STANDARD_EASE } from "../../../lib/motion";
import {
  CHAT_LAUNCH_HYDRATE_RETRY_MS,
  hydrateChatLaunchFromHost,
  refreshChatLaunch,
  useChatLaunchSnapshot,
} from "../../../state/chatLaunchStore";
import { useChatRuntimeScope } from "../ChatRuntimeScope";
import { CHAT_CARD_WIDTH_CLASS } from "../chatCardPrimitives";
import { LaneSetupCard, laneSetupTitle, launchErrorText, launchStageIcon } from "./LaneSetupCard";
import { StageErrorCallout, StageLine, TILE_TONE } from "./stepCardParts";

/** A transcript payload row's stage id: its `key` (every `lane_setup` row carries one). */
function stageIdForCardRow(row: AdeCardRow): ChatLaunchStageId | null {
  const key = row.key?.trim();
  return key && (CHAT_LAUNCH_STAGE_ORDER as readonly string[]).includes(key) ? key as ChatLaunchStageId : null;
}

/** A payload card's launch kind, read off its `agent` row (the shared builder labels it per kind). */
function launchKindForCardRows(rows: readonly AdeCardRow[]): ChatLaunchKind {
  const agentRow = rows.find((row) => stageIdForCardRow(row) === "agent");
  return agentRow?.text === chatLaunchStageLabel("agent", { kind: "cli" }) ? "cli" : "chat";
}

/* ── Transcript row ────────────────────────────────────────────────────────
   The `ade_card` `lane_setup` row. While the launch is live the store's
   snapshot wins (it moves faster than transcript merges and carries actions);
   once it is over the row collapses to one line that expands on demand. */

function stageStatusFromCardRow(row: AdeCardRow): ChatLaunchStageStatus {
  switch (row.icon) {
    case "pass":
      // A stage that finished, just not as asked, is a pass in the warning tone.
      return row.tone === "warning" ? "warning" : "done";
    case "fail":
      return "failed";
    case "running":
      return "running";
    case "skipped":
      return "skipped";
    default:
      return "pending";
  }
}

function laneSetupBackgroundSummary(snapshot: ChatLaunchSnapshot): {
  title: string;
  detail: string;
  failed: boolean;
} {
  const envStage = snapshot.stages.find((stage) => stage.id === "environment") ?? null;
  const runningStep = envStage?.steps?.find((step) => step.status === "running")?.label?.trim() || null;
  const runningStage = snapshot.stages.find((stage) => stage.status === "running") ?? null;
  const failed = chatLaunchHasWarnings(snapshot);
  const detail = runningStep
    ? `Setup running in background · ${runningStep}`
    : envStage?.status === "running"
      ? "Setup running in background…"
      : runningStage
        ? `${chatLaunchStageLabel(runningStage.id, { kind: snapshot.kind, templateName: snapshot.templateName })} in background…`
        : "Setup running in background…";
  return {
    title: "Lane ready",
    detail,
    failed,
  };
}

function CollapsedSummary({
  title,
  detail,
  running = false,
  failed,
  expanded,
  onToggle,
  children,
}: {
  title: string;
  detail?: string | null;
  running?: boolean;
  failed: boolean;
  expanded: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  return (
    <div
      className={cn(CHAT_CARD_WIDTH_CLASS, "font-sans text-[length:calc(var(--chat-font-size)*11.5/14)]")}
      data-testid="lane-setup-summary"
      data-launch-state={running ? "background" : failed ? "warning" : "completed"}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className={cn(
          "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 -ml-1.5 transition-colors",
          failed ? "text-amber-200/80 hover:bg-amber-400/[0.06] hover:text-amber-100" : "text-fg/55 hover:bg-fg/[0.04] hover:text-fg/80",
        )}
      >
        <span
          className={cn(
            "grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border",
            failed ? TILE_TONE.failed : TILE_TONE.done,
          )}
          aria-hidden
        >
          {failed ? <Warning size={9} weight="bold" /> : <Check size={9} weight="bold" />}
        </span>
        <span className="shrink-0">{title}</span>
        {detail ? (
          <>
            <span className="shrink-0 text-fg/25" aria-hidden>·</span>
            {running ? (
              <span
                className="inline-flex h-3 w-3 shrink-0 items-center justify-center text-violet-300/80 motion-safe:animate-spin"
                aria-hidden
                data-testid="lane-setup-background-spinner"
              >
                <CircleNotch size={10} weight="bold" />
              </span>
            ) : null}
            <span className="min-w-0 truncate text-fg/45" title={detail}>{detail}</span>
          </>
        ) : null}
        <CaretRight size={10} weight="bold" aria-hidden className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-90")} />
      </button>
      <AnimatePresence initial={false}>
        {expanded ? (
          <motion.div
            key="stages"
            initial={reduceMotion ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={reduceMotion ? undefined : { opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: STANDARD_EASE }}
            className="overflow-hidden"
          >
            <div className="mt-1.5 rounded-lg border border-fg/[0.06] bg-fg/[0.018] px-3 py-1">{children}</div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** Bounded background re-asks for a launch a transcript-only card is waiting on. */
const HYDRATE_ATTEMPT_LIMIT = 3;

export function LaneSetupTranscriptCard({ card }: { card: AdeCardPayload }) {
  const launchId = laneSetupLaunchIdFromCardId(card.cardId);
  const storeSnapshot = useChatLaunchSnapshot(launchId);
  const { binding } = useChatRuntimeScope();
  const [expanded, setExpanded] = useState(false);
  // The host writes the finished card into the transcript. When the store
  // still holds a running snapshot, a live update was lost: trust the
  // transcript and re-read the launch so the Work row and slide-out catch up.
  const storeBehindTranscript = card.state === "terminal"
    && storeSnapshot != null
    && !isChatLaunchTerminal(storeSnapshot.phase);
  useEffect(() => {
    if (storeBehindTranscript) refreshChatLaunch(launchId);
  }, [storeBehindTranscript, launchId]);
  const [hydrateAttempt, setHydrateAttempt] = useState(0);
  // A failed launch this window never started — a chat opened on another
  // device. The payload card can only show a truncated row and no actions;
  // ask the chat's own machine for the launch so the live, actionable card
  // takes over. Only a failed stage: a running card already streams through
  // sync, and a warning (a completed launch) has no Retry to offer.
  const payloadFailed = (card.rows ?? []).some((row) => row.icon === "fail");
  useEffect(() => {
    if (storeSnapshot || !launchId || !payloadFailed) return;
    hydrateChatLaunchFromHost(launchId, binding);
    // The store's cooldown stops rapid re-asks, but a static failed card never
    // re-renders on its own: without a timed nudge a host that was offline when
    // the card mounted would never be asked again. A few bounded tries, then
    // the payload stays (its full error is shown either way).
    if (hydrateAttempt >= HYDRATE_ATTEMPT_LIMIT) return;
    const timer = setTimeout(() => setHydrateAttempt((attempt) => attempt + 1), CHAT_LAUNCH_HYDRATE_RETRY_MS);
    return () => clearTimeout(timer);
  }, [binding, hydrateAttempt, launchId, payloadFailed, storeSnapshot]);
  const live = storeBehindTranscript ? null : storeSnapshot;

  if (live && (isChatLaunchPending(live) || live.phase === "failed")) {
    return <LaneSetupCard snapshot={live} variant="thread" />;
  }
  if (live && live.agentStarted && (live.phase === "running" || live.phase === "awaiting-client")) {
    const background = laneSetupBackgroundSummary(live);
    return (
      <CollapsedSummary
        title={background.title}
        detail={background.detail}
        running
        failed={background.failed}
        expanded={expanded}
        onToggle={() => setExpanded((v) => !v)}
      >
        <LaneSetupCard snapshot={live} variant="compact" showTitle={false} />
      </CollapsedSummary>
    );
  }
  if (live && live.phase === "completed") {
    return (
      <CollapsedSummary
        title={laneSetupTitle(live)}
        failed={chatLaunchHasWarnings(live)}
        expanded={expanded}
        onToggle={() => setExpanded((v) => !v)}
      >
        <LaneSetupCard snapshot={live} variant="compact" showTitle={false} />
      </CollapsedSummary>
    );
  }
  return <LaneSetupCardFromPayload card={card} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />;
}

function LaneSetupCardFromPayload({
  card,
  expanded,
  onToggle,
}: {
  card: AdeCardPayload;
  expanded: boolean;
  onToggle: () => void;
}) {
  const rows = card.rows ?? [];
  const failed = rows.some((row) => row.icon === "fail" || row.tone === "warning");
  const hardFailed = rows.some((row) => row.icon === "fail");
  const agentDone = rows.some((row) => stageIdForCardRow(row) === "agent" && stageStatusFromCardRow(row) === "done");
  const templateName = card.metrics?.find((metric) => metric.label === LANE_SETUP_CARD_TEMPLATE_METRIC)?.value?.trim() || null;
  const title = card.title;
  const kind = launchKindForCardRows(rows);
  const list = (
    <ul className="divide-y divide-fg/[0.045]" aria-label="Lane setup stages">
      {rows.map((row, index) => {
        const status = stageStatusFromCardRow(row);
        const id = stageIdForCardRow(row);
        const icon = id ? launchStageIcon(id, { kind, templateName }) : Wrench;
        // The host folds a stage's error into the row detail. Show it in full
        // under the row, the way the live card does, instead of truncating the
        // only explanation to one line.
        const rawError = status === "failed" || status === "warning" ? row.detail?.trim() || null : null;
        const error = rawError ? launchErrorText(rawError) : null;
        return (
          <li key={row.key || `${row.text}:${index}`} data-testid="lane-setup-stage" data-stage-id={id ?? undefined} data-stage-status={status}>
            <StageLine icon={icon} status={status} label={row.text} detail={error ? null : row.detail ?? null} compact />
            {error ? <StageErrorCallout error={error} compact className="text-[10.5px]" /> : null}
          </li>
        );
      })}
    </ul>
  );
  if (card.state === "live" && agentDone && !hardFailed) {
    const envDetail = rows.find((row) => stageIdForCardRow(row) === "environment")?.detail?.trim() || null;
    return (
      <CollapsedSummary
        title="Lane ready"
        detail={envDetail ? `Setup running in background · ${envDetail}` : "Setup running in background…"}
        running
        failed={failed}
        expanded={expanded}
        onToggle={onToggle}
      >
        {list}
      </CollapsedSummary>
    );
  }
  if (card.state === "live") {
    return (
      <div
        data-testid="lane-setup-card"
        className={cn(CHAT_CARD_WIDTH_CLASS, "rounded-[calc(var(--chat-radius-card,16px)-6px)] border border-fg/[0.07] bg-fg/[0.022] px-3.5 py-3 font-sans text-[length:calc(var(--chat-font-size)*12/14)]")}
      >
        <div className="flex items-center gap-2.5">
          <span className={cn("grid h-6 w-6 place-items-center rounded-[7px] border", TILE_TONE.running)} aria-hidden>
            <LaneIcon size={13} weight="bold" />
          </span>
          <span className="font-medium text-fg/82">{title}</span>
        </div>
        <div className="mt-2">{list}</div>
      </div>
    );
  }
  return (
    <CollapsedSummary title={title} failed={failed} expanded={expanded} onToggle={onToggle}>
      {list}
    </CollapsedSummary>
  );
}
