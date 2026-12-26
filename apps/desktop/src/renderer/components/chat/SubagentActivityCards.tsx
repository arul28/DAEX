import React, { useMemo, useState } from "react";
import { useLiveDurationMs } from "../../lib/liveDuration";
import { CaretDown, CaretRight, ListChecks, Square, Stop, X } from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { formatSubagentDurationMs } from "../../lib/format";
import { pluralCount } from "../../../shared/formatting";
import { chatToolTypeForProvider } from "../../lib/sessions";
import { ToolLogo } from "../terminals/ToolLogos";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import {
  ChatSubagentGlyph,
  chatSubagentColor,
  resolveKnownSubagentProvider,
  subagentGlyphShowsProvider,
} from "./chatSubagentIdentity";
import { navigateToSpawnedChat } from "./spawnNavigation";
import { useSpawnedChildPaneStatus, useSpawnedChildPaneStatuses } from "./chatSubagentRoster";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { resolveSubagentDisplayStatus, type SubagentDisplayStatus } from "./chatPaneSelfHeal";
import { ORPHAN_SUBAGENT_NO_REPORT_SUMMARY } from "../../../shared/chatOrphanRunReconcile";
import {
  CHAT_CARD_WIDTH_CLASS,
  ChatCard,
  ChatCardDetail,
  ChatCardDetailRow,
  ChatCardRow,
  ChatCardTitle,
  firstMeaningfulSummary,
} from "./chatCardPrimitives";
import { deriveSubagentCardName, formatSubagentModelLabel, subagentSummaryPlainText } from "../../../shared/chatSubagents";
import { modelMentionEffortLabel } from "../../../shared/modelMentions";
import {
  CHAT_STOP_REASON_BRAIN_RESTARTED,
  CHAT_STOP_REASON_FOREIGN_BRAIN,
  LEGACY_CHAT_STOP_REASON_BRAIN_RESTARTED,
  LEGACY_CHAT_STOP_REASON_FOREIGN_BRAIN,
  type OpenProjectBinding,
} from "../../../shared/types";
import { formatContextTokens } from "./usage/contextUsageModel";
import {
  subagentCardGridSpan,
  type SubagentCardGridMember,
  type SubagentResultCardRenderEvent,
  type SubagentSpawnAnchorRenderEvent,
  type SubagentStoppedGroupEvent,
  type SubagentStoppedGroupItem,
  meaningfulStoppedSummary,
} from "./chatTranscriptRows";

// Transcripts from before the rename store the stop reasons with the old
// product name; the card shows the current one.
const STOP_REASON_DISPLAY: Readonly<Record<string, string>> = {
  [LEGACY_CHAT_STOP_REASON_BRAIN_RESTARTED]: CHAT_STOP_REASON_BRAIN_RESTARTED,
  [LEGACY_CHAT_STOP_REASON_FOREIGN_BRAIN]: CHAT_STOP_REASON_FOREIGN_BRAIN,
};

function displayStopReason(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  return STOP_REASON_DISPLAY[trimmed] ?? trimmed;
}

// Re-exported for existing importers that reach it through this module.
export { navigateToSpawnedChat };

// ONE row per real subagent: the card is anchored where the agent started and
// settles in place (the collapse converts the spawn row into the result row).
// Running and settled cards share one frame and one chrome, so a grid of mixed
// states reads as one set of cards; only the glyph badge and the status line
// change. Background shell commands get no cards at all — just a compact row
// (`BackgroundJobRunRow`).

type SubagentCardStatus = SubagentDisplayStatus;

const SUBAGENT_CARD_STATUS_WORD: Record<SubagentCardStatus, string> = {
  running: "running",
  standby: "standing by",
  paused: "paused",
  last_seen_running: "last seen running",
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

/**
 * The agent's primary mark with its state drawn directly on it: provider logo
 * for spawned chats and general workers, a crisp Phosphor role icon for
 * role-typed native subagents, or the Scout's animal avatar when the agent is
 * a Scout. Native 24px (no CSS scale blurriness), spinning ring while running,
 * corner check / X / square badge once settled.
 */
function SubagentCardGlyph({
  agentKey,
  status,
  provider,
  agentType,
  spawnedChat = false,
  animateSpawn = false,
}: {
  agentKey: string;
  status: SubagentCardStatus;
  provider?: string | null;
  agentType?: string | null;
  spawnedChat?: boolean;
  animateSpawn?: boolean;
}) {
  return (
    <span
      className="relative flex shrink-0 items-center justify-center"
      data-subagent-glyph-status={status}
    >
      <ChatSubagentGlyph
        id={agentKey}
        color={chatSubagentColor(agentKey)}
        status={status}
        size={24}
        provider={provider}
        agentType={agentType}
        spawnedChat={spawnedChat}
        animateSpawn={animateSpawn}
      />
    </span>
  );
}

/**
 * Compact secondary provider mark shown only when the card's primary glyph is
 * showing a role icon or Scout avatar instead of the provider logo.
 */
function SubagentProviderMark({ provider, size = 12 }: { provider?: string | null; size?: number }) {
  const known = resolveKnownSubagentProvider(provider);
  if (!known) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center"
      data-subagent-provider={known}
      title={providerDisplayLabel(known, known)}
    >
      <ToolLogo
        toolType={chatToolTypeForProvider(known)}
        size={size}
        appearance="provider-mark"
        className="block shrink-0 opacity-70"
      />
    </span>
  );
}

/**
 * The tighter card container every subagent card wears, running or settled.
 */
const SUBAGENT_CARD_CHROME = "rounded-[calc(var(--chat-radius-card)-7px)] border border-fg/[0.07] bg-fg/[0.028] px-2.5 py-2 hover:border-fg/[0.13] hover:bg-fg/[0.04]";

export const CARD_META_TEXT = "font-mono text-[length:calc(var(--chat-font-size)*10/14)] tabular-nums";
/** The card's status word and its one overview line. */
const SUBAGENT_OVERVIEW_TEXT = "font-sans text-[length:calc(var(--chat-font-size)*11/14)]";

/**
 * A click anywhere on the card opens it, except on a control inside it and
 * except when the click ended a text selection (a reader copying the summary).
 */
function openOnCardClick(event: React.MouseEvent<HTMLElement>, open: (() => void) | null): void {
  if (!open) return;
  const target = event.target instanceof Element ? event.target : null;
  const control = target?.closest("button, a, input, textarea, select, [role='button']");
  if (control && control !== event.currentTarget) return;
  const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
  if (selection && !selection.isCollapsed && selection.toString().trim()) return;
  open();
}

/** The status word's tone: colour is for meaning, so only active/problem states carry tint. */
const SUBAGENT_STATUS_WORD_TONE: Record<SubagentCardStatus, string> = {
  running: "text-[color:var(--color-accent-bright,#C4B5FD)]",
  standby: "text-fg/45",
  paused: "text-fg/45",
  last_seen_running: "text-fg/45",
  completed: "text-fg/40",
  failed: "text-rose-300/80",
  stopped: "text-amber-300/60",
};

/**
 * The one layout both subagent cards share — short, so a run of agents reads
 * as a list instead of a wall of paragraphs:
 * `[glyph] [name · status / one overview line] [metrics · provider · stop · open]`.
 * Anything the card does not need to say on its face (agent type, model,
 * effort, tool count, who spawned it) lives in `metaTitle`, the card's
 * tooltip. Fills its grid cell (`h-full`), so cards in one grid row are
 * equally tall.
 */
const ANIMATED_SUBAGENT_KEYS = new Set<string>();
const MAX_ANIMATED_SUBAGENT_KEYS = 500;

/**
 * Claim the one-shot spawn entrance for `agentKey` on first running mount.
 * Returns `false` if this card already animated (e.g. virtualizer scroll remount
 * or collapsing/re-expanding `SubagentRunGroup`) so it never flashes invisible.
 */
function claimSubagentSpawnAnimation(agentKey: string, status: SubagentCardStatus): boolean {
  if (status !== "running") return false;
  if (ANIMATED_SUBAGENT_KEYS.has(agentKey)) return false;
  if (ANIMATED_SUBAGENT_KEYS.size >= MAX_ANIMATED_SUBAGENT_KEYS) {
    const oldest = ANIMATED_SUBAGENT_KEYS.values().next().value;
    if (oldest !== undefined) ANIMATED_SUBAGENT_KEYS.delete(oldest);
  }
  ANIMATED_SUBAGENT_KEYS.add(agentKey);
  return true;
}

function SubagentCardFrame({
  agentKey,
  status,
  name,
  statusWord,
  overview,
  overviewTone = "quiet",
  metrics,
  metaTitle,
  action,
  provider,
  agentType,
  spawnedChat = false,
  workflowName = null,
  open,
  openLabel,
  openTitle,
  testId,
}: {
  agentKey: string;
  status: SubagentCardStatus;
  name: string;
  /** Set on a dynamic workflow's own card: it wears the workflow mark and chip. */
  workflowName?: string | null;
  /** `running` / `done` / `failed` / `stopped` — the day the agent is having. */
  statusWord: string;
  /** The one line under the name: what it is doing, or what it found. */
  overview: string | null;
  overviewTone?: "quiet" | "crit";
  /** Right-aligned counts, mono: tools, tokens, elapsed. */
  metrics: string | null;
  /** The full quiet facts, shown on hover. */
  metaTitle: string;
  /** A control other than open (the running card's Stop). */
  action?: React.ReactNode;
  provider?: string | null;
  agentType?: string | null;
  spawnedChat?: boolean;
  open: (() => void) | null;
  openLabel: string;
  openTitle: string;
  testId?: string;
}) {
  // Play the one-shot spawn entrance once per agentKey when born running;
  // virtualizer remounts, group collapse/expand, and historical cards stay still.
  const [animateEnter] = useState(() => claimSubagentSpawnAnimation(agentKey, status));
  const normalizedOverview = overview?.trim() || null;
  const glyphShowsProvider = !workflowName && subagentGlyphShowsProvider({
    id: agentKey,
    provider,
    agentType,
    spawnedChat,
  });

  return (
    <div
      data-subagent-card={status === "running" ? "spawn" : "result"}
      data-subagent-status={status}
      data-testid={testId}
      onClick={open ? (event) => openOnCardClick(event, open) : undefined}
      title={metaTitle}
      className={cn(
        "@container flex h-full w-full min-w-0 items-center gap-2 overflow-hidden text-left transition-colors",
        SUBAGENT_CARD_CHROME,
        animateEnter && "ade-subagent-card-enter",
        open && "cursor-pointer",
      )}
    >
      {workflowName ? (
        <span
          aria-hidden
          data-subagent-workflow-mark={workflowName}
          className="grid h-6 w-6 shrink-0 place-items-center rounded-[8px] border border-amber-200/20 bg-amber-200/[0.08] text-amber-100/85"
        >
          <ListChecks size={13} weight="bold" />
        </span>
      ) : (
        <SubagentCardGlyph
          agentKey={agentKey}
          status={status}
          provider={provider}
          agentType={agentType}
          spawnedChat={spawnedChat}
          animateSpawn={animateEnter}
        />
      )}
      {/* Compact single row when idle/no overview yet; expands cleanly to a
          tight two-line layout as soon as live activity or a summary lands.
          Metrics and controls stay consistently visible across every grid width. */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-sans text-[length:calc(var(--chat-font-size)*12/14)] font-medium leading-[1.3]",
              workflowName ? "text-amber-100/90" : "text-fg/85",
            )}
            title={name}
            data-subagent-name
          >
            {name}
          </span>
          {workflowName ? (
            <span className="shrink-0 rounded-sm bg-amber-200/[0.12] px-1 py-px font-sans text-[length:calc(var(--chat-font-size)*10/14)] font-medium text-amber-200/70">
              Workflow
            </span>
          ) : null}
          <span className="sr-only">{statusWord}</span>
          {!normalizedOverview && !glyphShowsProvider ? <SubagentProviderMark provider={provider} size={12} /> : null}
          {metrics ? (
            <span
              className={cn(
                "shrink-0 whitespace-nowrap",
                CARD_META_TEXT,
                status === "failed" ? "text-rose-300/85" : "text-fg/40",
              )}
            >
              {metrics}
            </span>
          ) : null}
          {action}
          {open ? (
            <button
              type="button"
              onClick={open}
              aria-label={openLabel}
              title={openTitle}
              className="-my-1 -mr-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg/35 transition-colors hover:bg-fg/[0.06] hover:text-fg/75 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--chat-accent)]"
            >
              <CaretRight size={11} weight="bold" aria-hidden />
            </button>
          ) : null}
        </div>
        {normalizedOverview ? (
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
            {!glyphShowsProvider ? <SubagentProviderMark provider={provider} size={12} /> : null}
            <span
              className={cn(
                "min-w-0 flex-1 truncate leading-[1.3]",
                SUBAGENT_OVERVIEW_TEXT,
                overviewTone === "crit" ? "text-rose-200/85" : "text-fg/50",
              )}
              data-subagent-overview
            >
              {normalizedOverview}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function subagentQuietMetadata(
  event: {
    spawnKind?: "subagent" | "peer" | null;
    provider?: string | null;
    agentType?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    background?: boolean;
  },
  provider?: string | null,
): string[] {
  // `spawnKind` is internal: whether a child reports back is never printed.
  const metadata: string[] = [];
  const resolvedProvider = event.provider?.trim() || provider?.trim() || "";
  if (resolvedProvider) metadata.push(providerDisplayLabel(resolvedProvider, resolvedProvider));
  const agentType = event.agentType?.trim() || "";
  if (agentType && !agentType.includes("/") && agentType.toLowerCase() !== resolvedProvider.toLowerCase()) {
    metadata.push(agentType.replace(/[-_]+/g, " ").replace(/^\w/, (letter) => letter.toUpperCase()));
  }
  // Only what the agent reported: a parent's model or effort is not shown as the child's.
  const model = formatSubagentModelLabel(event.model);
  if (model) metadata.push(model);
  const effort = event.reasoningEffort?.trim();
  if (effort) metadata.push(modelMentionEffortLabel(effort));
  if (event.background) metadata.push("background");
  return metadata;
}

/**
 * Running card — one row anchored where the agent started, titled with the
 * agent's name (`deriveSubagentCardName`: the task description, else the
 * explicit label, else the agent type; a Codex path reads `Desktop scan`, never
 * `/root/desktop_scan`). Under the name ONE live line says what it is doing.
 * Clicking the card opens the spawned chat, or the agent's transcript in Chat
 * Info for a runtime-native subagent; Stop ends a native one in place.
 */
export function SubagentSpawnCard({
  event,
  onStop,
  onOpenTranscript,
  laneId,
  provider,
  spawnedChatTitle,
}: {
  event: SubagentSpawnAnchorRenderEvent;
  onStop?: (taskId: string) => void;
  /** Opens a runtime-native agent's transcript; spawned chats navigate instead. */
  onOpenTranscript?: () => void;
  /** Lane of the spawner, forwarded to the navigation event when known. */
  laneId?: string | null;
  /** Runtime that owns this agent; drives the quiet provider mark. */
  provider?: string | null;
  /** Live title of the spawned child chat when resolved from the session roster. */
  spawnedChatTitle?: string | null;
}) {
  // A spawned chat has its own status on its machine; the spawn event alone
  // never closes for a chat that does not report back, so read the chat's.
  // Runtime-native subagents read parent runtime liveness & cloud sleep from
  // `ChatRuntimeScope` so parked workers, sleeping computers, and exited
  // runtimes never stay stuck at "running" with a live ticking clock.
  const scope = useChatRuntimeScope();
  const childStatus = useSpawnedChildPaneStatus(event.childSessionId);
  const status = resolveSubagentDisplayStatus({
    status: spawnedChildCardStatus(event, childStatus) as "running" | "completed" | "failed" | "stopped",
    standby: event.standby,
    childSessionId: event.childSessionId,
    childMachineName: event.childMachineName,
    childStatus,
    runtimeAlive: scope.runtimeAlive,
    machineRests: scope.machineRests,
    computerGone: scope.computerGone,
  });
  const isRunning = status === "running";
  const statusWord = SUBAGENT_CARD_STATUS_WORD[status];
  const liveMs = useLiveDurationMs(event.startedAt, isRunning);
  const frozenMs = !isRunning && event.updatedAt
    ? Math.max(0, Date.parse(event.updatedAt) - Date.parse(event.startedAt))
    : null;
  const elapsed = isRunning
    ? formatSubagentDurationMs(liveMs)
    : status === "standby"
      ? null
      : frozenMs != null && Number.isFinite(frozenMs) && frozenMs > 0
        ? formatSubagentDurationMs(frozenMs)
        : null;

  const workflowName = event.workflowName?.trim() || null;
  // A workflow card is named by the run's `meta.name`; a spawned chat prefers
  // its live session title (or lane name) over the spawn-time placeholder.
  const name = workflowName ?? (spawnedChatTitle?.trim() || deriveSubagentCardName(event));
  // Suppress activity text that just echoes the name (e.g. name
  // "Run affected suites" + status "running · Run affected suites · 27s").
  const rawActivity = event.statusLine?.trim() || event.lastToolName?.trim() || null;
  const activity = rawActivity
    && ![name, event.description].some((title) => title && title.toLowerCase().includes(rawActivity.toLowerCase()))
    ? rawActivity
    : null;
  const tools = typeof event.toolCount === "number" && event.toolCount > 0
    ? `${event.toolCount} tool${event.toolCount === 1 ? "" : "s"}`
    : null;
  const metrics = [tools, elapsed].filter((part): part is string => Boolean(part)).join(" · ");
  const metaTitle = [
    name,
    statusWord,
    ...subagentQuietMetadata(event, provider),
    isRunning ? activity : null,
    tools,
    elapsed,
    event.parentLabel ? `spawned by ${event.parentLabel}` : null,
  ].filter((part): part is string => Boolean(part)).join(" · ");

  const childSessionId = event.childSessionId?.trim() || null;
  const open = childSessionId
    ? () => navigateToSpawnedChat(childSessionId, laneId ?? null)
    : onOpenTranscript ?? null;
  const stopControl = onStop && event.taskId && isRunning ? (
    <button
      type="button"
      aria-label={`Stop ${name}`}
      title="Stop this subagent"
      onClick={(clickEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        const taskId = event.taskId;
        if (!taskId) return;
        onStop(taskId);
      }}
      className="-my-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-fg/40 transition-colors hover:bg-rose-500/10 hover:text-rose-400 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-rose-400/40"
    >
      <Square size={10} weight="fill" aria-hidden />
    </button>
  ) : null;

  return (
    <SubagentCardFrame
      agentKey={event.agentKey}
      status={status}
      name={name}
      statusWord={statusWord}
      overview={(isRunning ? activity : null) ?? (workflowName ? event.description : null)}
      metrics={metrics || null}
      workflowName={workflowName}
      metaTitle={metaTitle}
      action={stopControl}
      provider={event.provider ?? provider}
      agentType={event.agentType}
      spawnedChat={Boolean(childSessionId)}
      open={open}
      openLabel={childSessionId ? `Open ${name}` : `View ${name} transcript`}
      openTitle={childSessionId ? "Open the spawned chat" : "View transcript"}
    />
  );
}

/**
 * The status a card shows for a spawned chat. A running card follows the
 * chat's own status on its machine. A settled card keeps its own status, with
 * one exception: a row the restart sweep closed as "went idle without a
 * report" while the chat itself is idle and fine reads done, as the chat's
 * Work row and the actions pane do. Nothing was lost; the chat is still there.
 */
export function spawnedChildCardStatus(
  event: SubagentSpawnAnchorRenderEvent | SubagentResultCardRenderEvent,
  childStatus: "running" | "completed" | "failed" | "stopped" | null | undefined,
): SubagentCardStatus {
  if (event.type === "subagent_spawn_anchor") return childStatus ?? event.status;
  if (
    event.status === "stopped"
    && event.childSessionId
    && event.stopSource !== "user"
    && event.summaryPreview?.trim() === ORPHAN_SUBAGENT_NO_REPORT_SUMMARY
    && childStatus === "completed"
  ) {
    return "completed";
  }
  return event.status;
}

/**
 * A settled agent's card, in the running card's place (the row settles in
 * place). Same short layout and chrome as the running card — the agent's name,
 * its glyph now wearing a status badge, one line of what it found (a failure
 * shows its own message in the error tone), and the counts on the right. The
 * full facts (type, model, effort, tools, worktree, the whole error) are the
 * card's tooltip; the card itself opens the spawned chat or the transcript.
 *
 * Runtime filler (`"Agent completed"`, an all-zero `+0 −0 · 0 files` diff stat)
 * is filtered out by {@link firstMeaningfulSummary}; a stopped agent names who
 * stopped it.
 */
export function SubagentResultCard({
  event,
  laneId,
  onViewTranscript,
  provider,
  spawnedChatTitle,
}: {
  event: SubagentResultCardRenderEvent;
  laneId?: string | null;
  onViewTranscript?: () => void;
  /** Runtime that owns this agent; drives the quiet provider mark. */
  provider?: string | null;
  /** Live title of the spawned child chat when resolved from the session roster. */
  spawnedChatTitle?: string | null;
}) {
  const childStatus = useSpawnedChildPaneStatus(event.childSessionId);
  const status = spawnedChildCardStatus(event, childStatus);
  // The sweep's stop sentence is not this chat's story once it reads done.
  const sweptIdleChild = status !== event.status;
  const isStopped = status === "stopped";
  const isFailed = status === "failed";
  const duration = formatSubagentDurationMs(event.durationMs);
  const workflowName = event.workflowName?.trim() || null;
  const name = workflowName ?? (spawnedChatTitle?.trim() || deriveSubagentCardName(event));
  // A stopped card's summary is usually just the stop sentence ("Interrupted",
  // "Stopped: the ADE brain restarted"), which the status word already says.
  // Reports are markdown; the one-line preview shows them as plain prose.
  const summary = sweptIdleChild ? null : subagentSummaryPlainText(
    firstMeaningfulSummary(isStopped ? meaningfulStoppedSummary(event) : event.summaryPreview),
  );
  const stopCause = isStopped
    ? (event.stopSource === "user" ? "you interrupted" : displayStopReason(event.stopReason))
    : null;
  // Without a report of its own, a stopped card says what the agent was doing,
  // WHO stopped it and whether the work survived — a stopped card that only
  // says "stopped" hides the difference between an interrupt and a lost run.
  const stoppedOutcome = isStopped && !summary
    ? [
      subagentSummaryPlainText(event.lastActivity),
      stopCause,
      stoppedResultOutcome(event.resultLanded === true),
    ].filter((part): part is string => Boolean(part)).join(" · ")
    : null;
  const childSessionId = event.childSessionId?.trim() || null;
  const open = childSessionId
    ? () => navigateToSpawnedChat(childSessionId, laneId ?? null)
    : onViewTranscript ?? null;
  const errorText = isFailed ? event.error?.trim() || null : null;
  // A failed agent's message IS its card: its first line shows in the error
  // tone (`error` and the summary hold the same sentence for a failure, so the
  // summary is the fallback, never a second copy). The rest of the error rides
  // the tooltip.
  const errorHeadline = errorText ? (errorText.split(/\r?\n/, 1)[0] ?? "").trim() || null : null;
  const failureMessage = isFailed ? (errorHeadline ?? summary) : null;
  const statusWord = isStopped ? "stopped" : isFailed ? "failed" : "done";
  // A workflow card says what the run was for; "Dynamic workflow … completed"
  // is filler the status word already carries.
  const overview = failureMessage ?? (workflowName ? event.description : null) ?? summary ?? stoppedOutcome;
  const tokens = typeof event.totalTokens === "number" && event.totalTokens > 0
    ? formatContextTokens(event.totalTokens)
    : null;
  const tools = typeof event.toolUseCount === "number" && event.toolUseCount > 0
    ? `${event.toolUseCount} tool${event.toolUseCount === 1 ? "" : "s"}`
    : null;
  const worktreeLabel = event.worktreeBranch?.trim() || null;
  const metrics = [tokens, duration].filter((part): part is string => Boolean(part)).join(" · ");
  const metaTitle = [
    name,
    statusWord,
    ...subagentQuietMetadata(event, provider),
    stopCause,
    duration ? `ran for ${duration}` : null,
    tools,
    tokens ? `${tokens} tokens` : null,
    event.parentLabel ? `spawned by ${event.parentLabel}` : null,
    worktreeLabel ? `worktree ${event.worktreePath || worktreeLabel}` : null,
    errorText,
  ].filter((part): part is string => Boolean(part)).join(" · ");

  return (
    <SubagentCardFrame
      agentKey={event.agentKey}
      status={status}
      name={name}
      statusWord={statusWord}
      overview={overview}
      overviewTone={isFailed ? "crit" : "quiet"}
      metrics={metrics || null}
      metaTitle={metaTitle}
      provider={event.provider ?? provider}
      agentType={event.agentType}
      spawnedChat={Boolean(childSessionId)}
      workflowName={workflowName}
      open={open}
      openLabel={childSessionId ? `Open ${name}` : `View ${name} transcript`}
      openTitle={childSessionId ? "Open the spawned chat" : "View transcript"}
      testId={isStopped ? "subagent-stopped-card" : undefined}
    />
  );
}

/**
 * Per-card span classes for the card grid. The grid has six tracks (the least
 * common multiple of 1, 2, and 3 columns): four cards form a balanced 2 × 2
 * grid, a lone card stays half-width on wide panes, and a single trailing card
 * keeps normal column width rather than stretching across all six tracks
 * (`subagentCardGridSpan`). Breakpoints match `subagentCardGridColumns` (two
 * columns from 470px, three from 708px with 232px min card width + 6px gap).
 * Literal strings keep Tailwind happy.
 */
const SPAN_ONE_COLUMN = "col-span-6";
const SPAN_AT_TWO_COLUMNS: Record<number, string> = {
  3: "@min-[406px]:col-span-3",
  6: "@min-[406px]:col-span-6",
};
const SPAN_AT_THREE_COLUMNS: Record<number, string> = {
  2: "@min-[612px]:col-span-2",
  3: "@min-[612px]:col-span-3",
  6: "@min-[612px]:col-span-6",
};

/** The span classes for card `index` of `count` at every column count. */
function subagentCardGridCellClass(index: number, count: number): string {
  return cn(
    SPAN_ONE_COLUMN,
    SPAN_AT_TWO_COLUMNS[subagentCardGridSpan(index, count, 2)],
    SPAN_AT_THREE_COLUMNS[subagentCardGridSpan(index, count, 3)],
  );
}

/**
 * The tally a run's header shows: how many agents are doing what, in the same
 * words the drawer's rows use (`running` / `done` / `failed` / `stopped`).
 */
export function subagentStatusTally(members: readonly { event: { status: SubagentCardStatus } }[]): {
  total: number;
  running: number;
  standby: number;
  paused: number;
  completed: number;
  failed: number;
  stopped: number;
} {
  const counts = { total: members.length, running: 0, standby: 0, paused: 0, completed: 0, failed: 0, stopped: 0 };
  for (const member of members) {
    const status = member.event.status;
    if (status === "running") counts.running += 1;
    else if (status === "standby") counts.standby += 1;
    else if (status === "paused") counts.paused += 1;
    else if (status === "failed") counts.failed += 1;
    else if (status === "stopped") counts.stopped += 1;
    else counts.completed += 1;
  }
  return counts;
}

/** The `·`-separated status tally both run headers show, zeroes omitted. */
export function subagentStatusParts(counts: ReturnType<typeof subagentStatusTally>): Array<{ key: string; text: string; className: string }> {
  return [
    counts.running > 0
      ? { key: "running", text: `${counts.running} running`, className: SUBAGENT_STATUS_WORD_TONE.running }
      : null,
    counts.standby > 0
      ? { key: "standby", text: `${counts.standby} standing by`, className: SUBAGENT_STATUS_WORD_TONE.standby }
      : null,
    counts.paused > 0
      ? { key: "paused", text: `${counts.paused} paused`, className: SUBAGENT_STATUS_WORD_TONE.paused }
      : null,
    counts.completed > 0 ? { key: "done", text: `${counts.completed} done`, className: "text-fg/45" } : null,
    counts.failed > 0 ? { key: "failed", text: `${counts.failed} failed`, className: "text-rose-300/80" } : null,
    counts.stopped > 0 ? { key: "stopped", text: `${counts.stopped} stopped`, className: "text-amber-300/60" } : null,
  ].filter((part): part is { key: string; text: string; className: string } => part !== null);
}
export const SUBAGENT_RUN_HEADER_TEXT = "font-sans text-[length:calc(var(--chat-font-size)*11.5/14)]";

/** An agent run this long earns a header; below it the cards read fine alone. */
export const SUBAGENT_RUN_HEADER_MIN = 4;

/**
 * One quiet status line over a run of agent cards: just the live status tally
 * (`4 running`, `1 running · 3 done`, `4 done`) without repeating `N started`
 * or stacking redundant mini-icons. Optionally collapsible so a long burst can
 * tuck neatly out of the way.
 */
export function SubagentRunHeader({
  members,
  collapsed,
  onToggleCollapse,
}: {
  members: readonly SubagentCardGridMember[];
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  // A spawned chat's card reads the chat's own status on its machine
  // (`spawnedChildCardStatus`), so the tally counts what the cards show.
  const spawnedChildIds = useMemo(
    () => members.flatMap((member) => {
      const id = member.event.childSessionId?.trim();
      return id ? [id] : [];
    }),
    [members],
  );
  const scope = useChatRuntimeScope();
  const childStatuses = useSpawnedChildPaneStatuses(spawnedChildIds);
  const counts = subagentStatusTally(members.map((member) => {
    const id = member.event.childSessionId?.trim() || null;
    const childStatus = id ? childStatuses.get(id) : undefined;
    const base = id ? spawnedChildCardStatus(member.event, childStatus) : member.event.status;
    const resolved = member.event.type === "subagent_spawn_anchor"
      ? resolveSubagentDisplayStatus({
          status: base as "running" | "completed" | "failed" | "stopped",
          standby: member.event.standby,
          childSessionId: id,
          childMachineName: member.event.childMachineName,
          childStatus,
          runtimeAlive: scope.runtimeAlive,
          machineRests: scope.machineRests,
          computerGone: scope.computerGone,
        })
      : base;
    return { event: { status: resolved } };
  }));
  const parts = subagentStatusParts(counts);
  const hasRunning = counts.running > 0;
  const hasFailed = counts.failed > 0;
  const hasPassiveOnly = !hasRunning && !hasFailed && counts.completed === 0 && counts.stopped === 0 && (counts.standby > 0 || counts.paused > 0);

  const content = (
    <>
      <span
        aria-hidden
        className={cn(
          "h-1.5 w-1.5 shrink-0 rounded-full",
          hasRunning
            ? "bg-[color:var(--color-accent-bright,#C4B5FD)] motion-safe:animate-pulse"
            : hasFailed
              ? "bg-rose-400/80"
              : hasPassiveOnly
                ? "bg-fg/35"
                : counts.stopped > 0 && counts.completed === 0
                  ? "bg-amber-400/70"
                  : "bg-emerald-400/70",
        )}
      />
      <span className={cn("min-w-0 truncate", SUBAGENT_RUN_HEADER_TEXT)}>
        {parts.length > 0 ? (
          parts.map((part, index) => (
            <span key={part.key} className={part.className}>
              {index > 0 ? " · " : null}
              {part.text}
            </span>
          ))
        ) : (
          <span className="text-fg/50">{pluralCount(members.length, "agent")}</span>
        )}
      </span>
      {onToggleCollapse ? (
        <span
          aria-hidden
          className={cn(
            "inline-flex items-center text-fg/35 transition-opacity",
            collapsed ? "opacity-80" : "opacity-0 group-hover/run-header:opacity-80 group-focus-visible/run-header:opacity-80",
          )}
        >
          {collapsed ? <CaretRight size={10} weight="bold" /> : <CaretDown size={10} weight="bold" />}
        </span>
      ) : null}
    </>
  );

  if (onToggleCollapse) {
    return (
      <button
        type="button"
        onClick={onToggleCollapse}
        aria-expanded={!collapsed}
        data-subagent-run-header=""
        data-subagent-run-count={members.length}
        title={collapsed ? `Show ${pluralCount(members.length, "subagent")}` : `Collapse ${pluralCount(members.length, "subagent")}`}
        className="group/run-header mb-1.5 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 -ml-1 text-left transition-colors hover:bg-fg/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-fg/20"
      >
        {content}
      </button>
    );
  }

  return (
    <div
      data-subagent-run-header=""
      data-subagent-run-count={members.length}
      className="mb-1.5 flex min-w-0 items-center gap-1.5"
    >
      {content}
    </div>
  );
}

/**
 * Consecutive subagent cards, running and settled alike, side by side
 * (`subagent_card_grid`). A lone card renders through this too, with one
 * member, so a card joining it keeps the first one mounted. Four cards form a
 * balanced 2 × 2 grid, and single trailing cards keep normal column width
 * instead of stretching across the whole thread.
 */
export function SubagentCardGrid<Member extends { key: string }>({
  members,
  renderCard,
}: {
  members: readonly Member[];
  renderCard: (member: Member) => React.ReactNode;
}) {
  return (
    <div
      data-subagent-card-grid=""
      data-subagent-card-count={members.length}
      className={cn(CHAT_CARD_WIDTH_CLASS, "@container grid grid-cols-6 items-stretch gap-1.5")}
    >
      {members.map((member, index) => (
        <div
          key={member.key}
          data-subagent-card-key={member.key}
          className={cn("flex min-w-0", subagentCardGridCellClass(index, members.length))}
        >
          {renderCard(member)}
        </div>
      ))}
    </div>
  );
}

const COLLAPSED_SUBAGENT_RUN_KEYS = new Set<string>();
const MAX_COLLAPSED_SUBAGENT_RUN_KEYS = 250;

function setRunCollapsedMemory(runKey: string, collapsed: boolean): void {
  if (!runKey) return;
  if (!collapsed) {
    COLLAPSED_SUBAGENT_RUN_KEYS.delete(runKey);
    return;
  }
  if (COLLAPSED_SUBAGENT_RUN_KEYS.size >= MAX_COLLAPSED_SUBAGENT_RUN_KEYS) {
    const oldest = COLLAPSED_SUBAGENT_RUN_KEYS.values().next().value;
    if (oldest !== undefined) COLLAPSED_SUBAGENT_RUN_KEYS.delete(oldest);
  }
  COLLAPSED_SUBAGENT_RUN_KEYS.add(runKey);
}

/** Collapsible run group: status header above the grid for runs of 4+ agents. */
export function SubagentRunGroup({
  members,
  renderCard,
}: {
  members: readonly SubagentCardGridMember[];
  renderCard: (member: SubagentCardGridMember) => React.ReactNode;
}) {
  // Stable key of the run (same first-member key `groupSubagentCardGrids` uses)
  // so collapse state survives virtualized row unmount/remount in long threads.
  const runKey = members[0]?.key ?? "";
  const [collapsed, setCollapsed] = useState(() => (runKey ? COLLAPSED_SUBAGENT_RUN_KEYS.has(runKey) : false));
  return (
    <>
      <SubagentRunHeader
        members={members}
        collapsed={collapsed}
        onToggleCollapse={() => {
          const next = !collapsed;
          setRunCollapsedMemory(runKey, next);
          setCollapsed(next);
        }}
      />
      {collapsed ? null : (
        <SubagentCardGrid members={members} renderCard={renderCard} />
      )}
    </>
  );
}

/**
 * The fan-in cell: ONE card standing in for a run of subagents that all ended
 * for the same reason, instead of a wall of identical result cards.
 *
 * Head row is the count and the shared cause; each agent is a detail row inside
 * the same card, which is what keeps a mass stop (a dozen — or fifty — agents)
 * legible at a glance. Collapsible, expanded by default up to a handful of
 * agents. Never a red error block for an interrupt or a usage limit — neither
 * is something that broke. A run of same-reason failures (`cause: "failed"`)
 * is, so it takes the error tint and folds once it passes four agents.
 */
/**
 * The one sentence this card exists to get right.
 *
 * "N agents stopped when you interrupted" is reserved for `stopSource: "user"`.
 * An ADE brain restart, a sibling brain claiming the chat, and a provider that
 * ended the turn under the agents all used to render as the reader's own Stop
 * press, which is both false and the most annoying possible false thing for a
 * card to say. Anything that is not the user names itself instead.
 */
type StoppedAttributionEvent = Pick<SubagentStoppedGroupEvent, "stopSource" | "stopReason">;

function stoppedAttributionSuffix(event: StoppedAttributionEvent): string {
  if (event.stopSource === "user") return " when you interrupted";
  const reason = displayStopReason(event.stopReason);
  return reason ? `: ${reason}` : "";
}

/** Status line for the individual card that represents one stopped agent. */
export function stoppedResultStatusLine(event: StoppedAttributionEvent): string {
  return event.stopSource === "user"
    ? "Stopped — interrupted"
    : `Stopped${stoppedAttributionSuffix(event)}`;
}

export function stoppedGroupHeadline(agents: string, event: SubagentStoppedGroupEvent): string {
  if (event.cause === "usage_limit") return `${agents} stopped · usage limit`;
  if (event.cause === "failed") {
    const reason = event.stopReason?.trim();
    return reason ? `${agents} failed · ${reason}` : `${agents} failed`;
  }
  return `${agents} stopped${stoppedAttributionSuffix(event)}`;
}

/** Title plus what the agent was actually doing when it ended. */
export function stoppedGroupItemLabel(item: SubagentStoppedGroupItem, separator = " · "): string {
  // Titles and progress lines can be markdown; the one-line row shows plain text.
  const title = subagentSummaryPlainText(item.title) ?? item.title;
  const activity = subagentSummaryPlainText(item.lastActivity);
  return activity ? `${title}${separator}${activity}` : title;
}

/**
 * Whether this agent's work survived. A folded row that only says "stopped"
 * hides the difference between a report that had already landed and one that
 * was lost mid-flight — which is the whole question the reader has.
 */
export function stoppedGroupItemOutcome(item: SubagentStoppedGroupItem): string {
  return stoppedResultOutcome(item.resultLanded);
}

export function stoppedResultOutcome(resultLanded: boolean): string {
  return resultLanded ? "report landed" : "work lost";
}

export function SubagentStoppedGroupCard({
  event,
  laneId = null,
  runtimePin = null,
  onOpenTranscript,
}: {
  event: SubagentStoppedGroupEvent;
  laneId?: string | null;
  runtimePin?: OpenProjectBinding | null;
  onOpenTranscript?: (agentKey: string) => void;
}) {
  const count = event.count;
  const failed = event.cause === "failed";
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const expanded = expandedOverride ?? count <= (failed ? 4 : 6);
  const agents = `${count} ${count === 1 ? "agent" : "agents"}`;
  const headline = stoppedGroupHeadline(agents, event);

  return (
    <ChatCard
      skin="rail"
      tone="warn"
      data-subagent-group-cause={event.cause}
    >
      <ChatCardRow
        tone="warn"
        icon={failed ? X : Stop}
        action={(
          <span className="text-amber-100/55">
            {expanded ? <CaretDown size={12} weight="bold" aria-hidden /> : <CaretRight size={12} weight="bold" aria-hidden />}
          </span>
        )}
      >
        <button
          type="button"
          onClick={() => setExpandedOverride(!expanded)}
          aria-expanded={expanded}
          title={failed ? headline : undefined}
          className="min-w-0 text-left"
        >
          <ChatCardTitle className="text-amber-100/85">{headline}</ChatCardTitle>
        </button>
      </ChatCardRow>
      {expanded ? (
        <ChatCardDetail>
          {event.items.map((item) => {
            const childSessionId = item.childSessionId?.trim() || null;
            const onOpen = childSessionId
              ? () => navigateToSpawnedChat(childSessionId, laneId, runtimePin)
              : onOpenTranscript
                ? () => onOpenTranscript(item.agentKey)
                : undefined;
            return (
              <ChatCardDetailRow
                key={item.agentKey}
                tone={failed ? "warn" : "idle"}
                label={stoppedGroupItemLabel(item)}
                value={failed ? "failed" : stoppedGroupItemOutcome(item)}
                title={stoppedGroupItemLabel(item, " — ")}
                onClick={onOpen}
              />
            );
          })}
        </ChatCardDetail>
      ) : null}
    </ChatCard>
  );
}
