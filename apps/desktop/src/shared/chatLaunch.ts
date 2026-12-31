import type { AdeCardIcon, AdeCardPayload, AdeCardRow } from "./adeCard";
import { stripElectronErrorWrapper, withoutRefusalCode } from "./codedError";
import type { LaneStart } from "./laneStart";
import type {
  ChatLaunchArgs,
  ChatLaunchChatArgs,
  ChatLaunchChatSettings,
  ChatLaunchCloudStageId,
  ChatLaunchKind,
  ChatLaunchLaneConfig,
  ChatLaunchPhase,
  ChatLaunchQueueMessageArgs,
  ChatLaunchQueuedMessage,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
} from "./types/chatLaunch";
import { stripAttachmentTokens } from "./attachmentLabels";
import { BRAND } from "./brand";
import { normalizeSessionLeadConfig } from "./lead";
import { normalizeSessionWorkGroup } from "./workGroups";

/**
 * Pure helpers for chat launches, shared by the host (`chatLaunchService`),
 * every desktop surface (thread card, sidebar row, launches slide-out) and the
 * browser preview mock, and mirrored by hand in iOS
 * (`WorkChatLaunchPresentation.swift`). Keep the two in step.
 */

export const CHAT_LAUNCH_STAGE_ORDER: readonly ChatLaunchStageId[] = [
  "computer",
  "join",
  "clone",
  "fetch",
  "checkout",
  "environment",
  "agent",
];

/** The stages an ADE Cloud launch runs on the desktop, in order (see `ChatLaunchCloudStageId`). */
export const CHAT_LAUNCH_CLOUD_STAGE_IDS: readonly ChatLaunchCloudStageId[] = ["computer", "join", "clone"];

export function isChatLaunchCloudStageId(id: unknown): id is ChatLaunchCloudStageId {
  return (CHAT_LAUNCH_CLOUD_STAGE_IDS as readonly unknown[]).includes(id);
}

const FINISHED_STAGE_STATUSES: readonly ChatLaunchStageStatus[] = ["done", "skipped", "warning"];

function optionalIso(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function optionalText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * The stages an ADE Cloud launch finished before its computer's brain got it,
 * from untrusted input. Keeps only `computer`, `join` and `clone`, only when
 * finished, once each, in their order; anything else is dropped, because a
 * brain must never show a stage it can't account for.
 */
export function normalizeChatLaunchPriorStages(value: unknown): ChatLaunchStage[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<ChatLaunchCloudStageId, ChatLaunchStage>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (!isChatLaunchCloudStageId(record.id) || byId.has(record.id)) continue;
    const status = record.status as ChatLaunchStageStatus;
    if (!FINISHED_STAGE_STATUSES.includes(status)) continue;
    byId.set(record.id, {
      id: record.id,
      status,
      startedAt: optionalIso(record.startedAt),
      endedAt: optionalIso(record.endedAt),
      percent: typeof record.percent === "number" && Number.isFinite(record.percent)
        ? Math.max(0, Math.min(100, Math.round(record.percent)))
        : null,
      detail: optionalText(record.detail, 200),
      error: status === "warning" ? optionalText(record.error, 400) : null,
    });
  }
  return CHAT_LAUNCH_CLOUD_STAGE_IDS.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

/**
 * The start a launch's new lane uses: the lane config's own, else the
 * project's default start. Null when the launch works on an existing branch.
 * A launch shows the `fetch` stage exactly when this brings pushed work.
 */
export function chatLaunchLaneStart(
  laneConfig: ChatLaunchLaneConfig | null | undefined,
  defaultStart: LaneStart,
): LaneStart | null {
  if (laneConfig?.mode === "existing") return null;
  return laneConfig?.start ?? defaultStart;
}

/** `ade_card` id prefix of a launch's setup card: `lane-setup:<launchId>`. */
export const LANE_SETUP_CARD_ID_PREFIX = "lane-setup:";

export function laneSetupCardId(launchId: string): string {
  return `${LANE_SETUP_CARD_ID_PREFIX}${launchId}`;
}

export function laneSetupLaunchIdFromCardId(cardId: string | null | undefined): string | null {
  if (!cardId?.startsWith(LANE_SETUP_CARD_ID_PREFIX)) return null;
  return cardId.slice(LANE_SETUP_CARD_ID_PREFIX.length) || null;
}

/** `metrics[].label` under which a `lane_setup` card carries its lane template's name. */
export const LANE_SETUP_CARD_TEMPLATE_METRIC = "Template";

/**
 * Whether a brain can't run a launch of this kind handed to it, from the
 * `chatLaunchKinds` capability it advertised. A chat runs on any brain. Null
 * (its answer couldn't be read) is not refused; a brain that answered without
 * the list predates the kinds, so only `chat` is assumed.
 */
export function chatLaunchKindUnknownToBrain(kind: ChatLaunchKind, brainKinds: readonly string[] | null): boolean {
  if (kind === "chat" || brainKinds === null) return false;
  return !brainKinds.includes(kind);
}

/**
 * The refusal when a launch is cancelled after its agent started (or, for a
 * lane launch, after the lane is set up): from then on the lane is the user's
 * to delete. Shared by the local and ADE Cloud launch hosts.
 */
export function chatLaunchAlreadyStartedMessage(kind: ChatLaunchKind): string {
  if (kind === "lane") return "This lane is already set up. Delete it from the lane menu instead.";
  if (kind === "cli") return "This CLI session already started. Delete its lane from the lane menu instead.";
  return "This chat already started. Delete its lane from the lane menu instead.";
}

const CHAT_LAUNCH_ALREADY_STARTED_PATTERN = /This (chat|CLI session) already started\. Delete its lane|This lane is already set up\. Delete it/;

/** True when `message` carries one of the canonical {@link chatLaunchAlreadyStartedMessage} refusals. */
export function isChatLaunchAlreadyStartedMessage(message: string): boolean {
  return CHAT_LAUNCH_ALREADY_STARTED_PATTERN.test(message);
}

/** The `chatLaunchKinds` capability as a brain sent it: the strings only; absent is an empty list. */
export function readChatLaunchKindsCapability(capabilities: unknown): string[] {
  if (!capabilities || typeof capabilities !== "object") return [];
  const kinds = (capabilities as { chatLaunchKinds?: unknown }).chatLaunchKinds;
  return Array.isArray(kinds) ? kinds.filter((kind): kind is string => typeof kind === "string") : [];
}

/** A launch kind from untrusted input; anything unknown is a chat, as before kinds grew. */
export function chatLaunchKindOf(value: unknown): ChatLaunchKind {
  return value === "cli" || value === "lane" ? value : "chat";
}

function newChatLaunchStage(id: ChatLaunchStageId): ChatLaunchStage {
  return { id, status: "pending", startedAt: null, endedAt: null, percent: null, detail: null, error: null };
}

/** The stages a launch shows, in {@link CHAT_LAUNCH_STAGE_ORDER}. */
function chatLaunchStageIds(args: { includeCloud?: boolean; includeFetch: boolean; includeEnvironment: boolean; includeAgent: boolean }): ChatLaunchStageId[] {
  return CHAT_LAUNCH_STAGE_ORDER.filter((id) =>
    (!isChatLaunchCloudStageId(id) || args.includeCloud === true)
    && (id !== "agent" || args.includeAgent)
    && (id !== "fetch" || args.includeFetch)
    && (id !== "environment" || args.includeEnvironment));
}

/** A title from prompt text: one line, without its `[Image #1]` attachment tokens. Empty when the prompt was only those. */
function clipLaunchTitle(text: string, max: number): string {
  const trimmed = stripAttachmentTokens(text).trim().replace(/\s+/g, " ");
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

const CHAT_LAUNCH_SETTING_KEYS = [
  "reasoningEffort",
  "fastMode",
  "fastTier",
  "interactionMode",
  "permissionMode",
  "claudePermissionMode",
  "codexApprovalPolicy",
  "codexSandbox",
  "codexConfigSource",
  "opencodePermissionMode",
  "droidPermissionMode",
  "copilotPermissionMode",
  "musePermissionMode",
  "devinPermissionMode",
  "cursorModeId",
] as const satisfies ReadonlyArray<keyof ChatLaunchChatSettings>;

/** The picked settings of a launch's chat, for display before the chat exists (only these keys, never routes or keys). */
function chatLaunchChatSettings(create: ChatLaunchChatArgs["create"]): ChatLaunchChatSettings {
  const out: ChatLaunchChatSettings = {};
  for (const key of CHAT_LAUNCH_SETTING_KEYS) copyChatSetting(out, create, key);
  return out;
}

function copyChatSetting<K extends keyof ChatLaunchChatSettings>(
  out: ChatLaunchChatSettings,
  create: ChatLaunchChatArgs["create"],
  key: K,
): void {
  const value = create[key];
  if (value !== undefined) out[key] = value;
}

/**
 * Who started the launch's chat, as the finished chat will carry it: from its
 * create args, or from the grant a DAEX Cloud launch carries instead
 * (`withCloudParentGrant` moves it there). `madeBy` is not it: a chat can
 * start another that does not report to it.
 */
function chatLaunchLineage(launch: ChatLaunchArgs): Pick<ChatLaunchSnapshot, "orchestrationParentSessionId" | "spawnKind"> {
  const grant = (launch as { parentGrant?: { parentSessionId?: unknown; spawnKind?: unknown } | null }).parentGrant;
  const create = launch.kind === "cli" ? launch.cli : launch.chat?.create;
  const own = create?.orchestrationParentSessionId?.trim();
  const parent = own || (typeof grant?.parentSessionId === "string" ? grant.parentSessionId.trim() : "");
  if (!parent) return {};
  // No kind makes a subagent, as the chat service and the computer (`readCloudParentGrant`) read it.
  const kind = own ? create?.spawnKind : grant?.spawnKind;
  return { orchestrationParentSessionId: parent, spawnKind: kind === "peer" ? "peer" : "subagent" };
}

/**
 * The one constructor for a launch's first snapshot. The host builds it in
 * `start`; a client builds the identical optimistic copy before the host
 * answers, so the two never disagree about title, prompt, or stages.
 */
export function createChatLaunchSnapshot(args: {
  launch: ChatLaunchArgs;
  laneId: string;
  laneName: string;
  includeFetch: boolean;
  includeEnvironment: boolean;
  /** An ADE Cloud launch on the desktop: the `computer`, `join` and `clone` rows come first, pending. */
  includeCloud?: boolean;
  /** Finished stages from before this host got the launch; shown first, as they are. */
  priorStages?: ChatLaunchStage[];
  templateName?: string | null;
  nowIso: string;
}): ChatLaunchSnapshot {
  const launch = args.launch;
  const kind = chatLaunchKindOf(launch.kind);
  const prompt = String(launch.prompt ?? "");
  const chat = kind === "chat" ? launch.chat : undefined;
  const workGroup = normalizeSessionWorkGroup(kind === "cli" ? launch.cli?.workGroup : chat?.create.workGroup);
  const lead = chat ? normalizeSessionLeadConfig(chat.create.lead) : null;
  return {
    launchId: launch.launchId,
    kind,
    mode: launch.mode === "background" ? "background" : "foreground",
    sessionId: kind === "chat" ? launch.launchId : null,
    laneId: args.laneId,
    laneName: args.laneName,
    laneNaming: false,
    branchRef: null,
    baseRef: null,
    worktreePath: null,
    templateName: args.templateName ?? null,
    title: launch.title?.trim() || clipLaunchTitle(launch.displayPrompt?.trim() || prompt, 80) || "New chat",
    prompt: {
      text: chat?.message.text ?? prompt,
      displayText: launch.displayPrompt ?? chat?.message.displayText ?? null,
      attachments: launch.attachments ?? chat?.message.attachments ?? [],
      ...(chat?.message.contextAttachments?.length ? { contextAttachments: chat.message.contextAttachments } : {}),
    },
    modelId: launch.modelId ?? chat?.create.modelId ?? null,
    ...(workGroup ? { workGroup } : {}),
    ...(lead ? { lead } : {}),
    ...(kind !== "lane" ? chatLaunchLineage(launch) : {}),
    chatSettings: chat ? chatLaunchChatSettings(chat.create) : null,
    phase: "running",
    stages: [
      ...(args.priorStages ?? []).map((stage) => ({ ...stage })),
      // A lane launch starts nothing in the lane, so it has no agent stage.
      ...chatLaunchStageIds({ ...args, includeCloud: args.includeCloud === true && !args.priorStages?.length, includeAgent: kind !== "lane" })
        .map(newChatLaunchStage),
    ],
    error: null,
    laneCreated: false,
    sessionCreated: false,
    agentStarted: false,
    queuedMessages: [],
    originClientId: launch.originClientId ?? null,
    startedAt: args.nowIso,
    setupStartedAt: optionalIso(launch.setupStartedAt),
    endedAt: null,
    updatedAt: args.nowIso,
    sequence: 0,
    keepsIssueContext: true,
  };
}

export function chatLaunchStageLabel(
  id: ChatLaunchStageId,
  context: { kind: ChatLaunchKind; templateName?: string | null },
): string {
  switch (id) {
    case "computer":
      return "Make computer";
    case "join":
      return "Join your account";
    case "clone":
      return "Clone repository";
    case "fetch":
      return "Fetch base branch";
    case "checkout":
      return "Check out files";
    case "environment":
      return context.templateName ? "Apply lane template" : "Set up environment";
    case "agent":
      return context.kind === "cli" ? "Start CLI session" : "Start agent";
  }
}

/**
 * The words of a project copy to one of the person's own computers ("Copying
 * acme-web to Studio Mac..."), or null for any other stage. A DAEX Cloud
 * launch's `clone` always follows its `computer` or `join` step and keeps the
 * plain label.
 */
export function chatLaunchCopyText(
  stage: Pick<ChatLaunchStage, "id" | "detail">,
  stages: readonly Pick<ChatLaunchStage, "id">[],
): string | null {
  if (stage.id !== "clone" || stages.some((other) => other.id === "computer" || other.id === "join")) return null;
  return stage.detail?.trim() || null;
}

/** Present-tense label for the stage currently running ("Checking out files"). */
function chatLaunchStageActiveLabel(
  id: ChatLaunchStageId,
  context: { kind: ChatLaunchKind; templateName?: string | null },
): string {
  switch (id) {
    case "computer":
      return "Setting up cloud workspace";
    case "join":
      return "Connecting cloud workspace";
    case "clone":
      return "Cloning repository";
    case "fetch":
      return "Fetching base branch";
    case "checkout":
      return "Checking out files";
    case "environment":
      return context.templateName ? "Applying lane template" : "Setting up environment";
    case "agent":
      return context.kind === "cli" ? "Starting CLI session" : "Starting agent";
  }
}

/**
 * The one builder for a queued message. The host stamps the id and time; a
 * client building an optimistic copy passes its own.
 */
export function toQueuedMessage(
  args: Pick<ChatLaunchQueueMessageArgs, "text" | "displayText" | "attachments" | "contextAttachments">,
  meta: { id: string; createdAt: string },
): ChatLaunchQueuedMessage {
  return {
    id: meta.id,
    text: args.text,
    ...(args.displayText ? { displayText: args.displayText } : {}),
    ...(args.attachments?.length ? { attachments: args.attachments } : {}),
    ...(args.contextAttachments?.length ? { contextAttachments: args.contextAttachments } : {}),
    createdAt: meta.createdAt,
  };
}

export function isChatLaunchTerminal(phase: ChatLaunchPhase): boolean {
  return phase === "completed" || phase === "cancelled";
}

/** A launch still owns the chat's first moments: the thread shows its card, the composer queues. */
export function isChatLaunchPending(launch: Pick<ChatLaunchSnapshot, "phase" | "agentStarted">): boolean {
  return !launch.agentStarted && (launch.phase === "running" || launch.phase === "failed" || launch.phase === "awaiting-client");
}

/**
 * The launch was refused before anything was made (its `start` was turned
 * down: a start refusal, an unreachable machine): failed, with no step ever
 * started. The card shows the sentence, not a failed step.
 */
export function isChatLaunchRefused(launch: Pick<ChatLaunchSnapshot, "phase" | "stages" | "laneCreated">): boolean {
  return launch.phase === "failed" && !launch.laneCreated && launch.stages.every((stage) => stage.status === "pending");
}

/**
 * The plain sentence of a launch error, without Electron's IPC wrapper, an
 * error class name or a person's refusal code (`withoutRefusalCode`: a launch
 * refused while its computer moves reads as the sentence).
 */
export function chatLaunchErrorMessage(error: unknown, fallback = `${BRAND.NAME} couldn't start this launch.`): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return withoutRefusalCode(stripElectronErrorWrapper(raw)) || fallback;
}

/** The agent (or CLI session) is up: completed, or started early and not since failed or cancelled. */
export function isChatLaunchSucceeded(launch: Pick<ChatLaunchSnapshot, "phase" | "agentStarted">): boolean {
  return launch.phase === "completed" || (launch.agentStarted && launch.phase !== "failed" && launch.phase !== "cancelled");
}

/**
 * A stage finished in warning (Start anyway, or an environment that failed
 * after Start now). On a completed launch this reads "set up with warnings",
 * never a clean setup and never a failed one: its agent is running.
 */
export function chatLaunchHasWarnings(launch: Pick<ChatLaunchSnapshot, "stages">): boolean {
  return launch.stages.some((stage) => stage.status === "warning" || stage.status === "failed");
}

function chatLaunchActiveStage(launch: Pick<ChatLaunchSnapshot, "kind" | "stages">): ChatLaunchStage | null {
  return launch.stages.find((stage) => stage.status === "running" && !isEnvironmentInBackground(stage, launch.kind))
    ?? launch.stages.find((stage) => stage.status === "failed")
    ?? launch.stages.find((stage) => stage.status === "pending")
    ?? launch.stages.find((stage) => stage.status === "running")
    ?? null;
}

/**
 * The setup's blocking steps are over and only background steps still run:
 * nothing waits for it any more. An ADE Cloud launch's record carries no
 * steps, only the host's sentence (`runBackgroundSetup` in chatLaunchService).
 * A lane-only launch starts no agent, so the host never detaches its setup.
 */
export function isEnvironmentInBackground(
  stage: Pick<ChatLaunchStage, "id" | "status" | "steps" | "detail">,
  kind?: ChatLaunchKind,
): boolean {
  if (kind === "lane" || stage.id !== "environment" || stage.status !== "running") return false;
  const steps = stage.steps ?? [];
  if (steps.some((step) => step.phase === "background")) {
    return steps.every((step) => step.phase === "background" || step.status === "completed" || step.status === "skipped");
  }
  return /\bcontinues? in the background\b/i.test(stage.detail ?? "");
}

/** What a setup in the background is doing, never the host's raw "Template: 1 step(s) continue…" sentence. */
function environmentBackgroundText(stage: Pick<ChatLaunchStage, "steps" | "detail">): string {
  const background = stage.steps?.filter((step) => step.phase === "background") ?? [];
  const installs = background.length
    ? background.some((step) => step.kind === "dependencies" || /\b(install|packages?|dependenc|deps)/i.test(step.label))
    : /\b(install|packages?|dependenc|deps)/i.test(stage.detail ?? "");
  return installs ? "Installing packages in background" : "Running in background";
}

const cleanTemplateName = (name: string | null | undefined): string | null =>
  name?.replace(/\s*\(auto-background\)/gi, "").trim() || null;

/**
 * The stages worth a row. A stage a DAEX Cloud launch skipped without a word is
 * one this app guessed and the computer never had (the fetch, on a fresh
 * clone), so it has none. A launch that was stopped keeps every row: there
 * "skipped" says what never ran.
 */
export function chatLaunchVisibleStages(launch: Pick<ChatLaunchSnapshot, "stages" | "phase" | "cloud">): ChatLaunchStage[] {
  if (!launch.cloud || launch.phase === "cancelled" || launch.cloud.computerGone) return launch.stages;
  return launch.stages.filter((stage) => stage.status !== "skipped" || Boolean(stage.detail?.trim() || stage.error?.trim()));
}

export type ChatLaunchMilestoneId = "workspace" | "repository" | "environment" | "agent";

/** One of the few steps a person follows; the stages behind it are in the card's Details. */
export type ChatLaunchMilestone = {
  id: ChatLaunchMilestoneId;
  status: ChatLaunchStageStatus;
  label: string;
  detail: string | null;
  /** The running stage's own percent, for the row. */
  percent: number | null;
  /** How much of the milestone is over, 0 to 100, for the rail. */
  progress: number;
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The environment only: it goes on, and nothing waits for it. */
  background: boolean;
};

const MILESTONE_STAGES: ReadonlyArray<readonly [ChatLaunchMilestoneId, readonly ChatLaunchStageId[]]> = [
  ["workspace", ["computer", "join"]],
  ["repository", ["clone", "fetch", "checkout"]],
  ["environment", ["environment"]],
  ["agent", ["agent"]],
];

function milestoneStatus(stages: readonly ChatLaunchStage[], phase: ChatLaunchPhase): ChatLaunchStageStatus {
  const has = (status: ChatLaunchStageStatus) => stages.some((stage) => stage.status === status);
  if (has("failed")) return "failed";
  if (has("running")) return "running";
  if (has("pending")) {
    // Between two of its stages the milestone still runs.
    return stages.every((stage) => stage.status === "pending") || phase === "failed" ? "pending" : "running";
  }
  if (has("warning")) return "warning";
  if (has("skipped") && (phase === "cancelled" || !has("done"))) return "skipped";
  return "done";
}

function milestoneLabel(id: ChatLaunchMilestoneId, running: boolean, kind: ChatLaunchKind): string {
  switch (id) {
    case "workspace":
      return running ? "Setting up cloud workspace" : "Cloud workspace";
    case "repository":
      return running ? "Preparing repository" : "Repository";
    case "environment":
      return running ? "Setting up environment" : "Environment";
    case "agent":
      if (kind === "cli") return running ? "Starting CLI session" : "CLI session";
      return running ? "Starting agent" : "Agent";
  }
}

function milestoneDetail(
  id: ChatLaunchMilestoneId,
  status: ChatLaunchStageStatus,
  stages: readonly ChatLaunchStage[],
  current: ChatLaunchStage | null,
  launch: Pick<ChatLaunchSnapshot, "kind" | "stages" | "templateName" | "cloud">,
): string | null {
  const said = (stageId: ChatLaunchStageId) => stages.find((stage) => stage.id === stageId)?.detail?.trim() || null;
  const context = { kind: launch.kind, templateName: launch.templateName };
  switch (id) {
    case "workspace":
      if (status === "running" && current?.id === "join") {
        // The card's own notice has the approval link and its words.
        return launch.cloud?.approvalUrl ? "Waiting for your approval" : said("join") ?? said("computer");
      }
      return said("computer");
    case "repository": {
      if (status === "pending") return null;
      if (status === "failed") return current ? chatLaunchStageLabel(current.id, context) : null;
      if (status === "running" && current) {
        const copy = chatLaunchCopyText(current, launch.stages);
        if (copy) return copy;
        if (current.id === "clone") return said("clone") ?? chatLaunchStageActiveLabel("clone", context);
        if (current.id === "fetch") return said("fetch") ?? chatLaunchStageActiveLabel("fetch", context);
        return chatLaunchStageActiveLabel(current.id, context);
      }
      if (status === "warning") return stages.find((stage) => stage.status === "warning")?.detail?.trim() || null;
      return said("clone") ?? said("checkout") ?? said("fetch");
    }
    case "environment": {
      const running = current?.steps?.find((step) => step.status === "running")?.label;
      return (status === "running" ? running : null) || cleanTemplateName(said("environment")) || cleanTemplateName(launch.templateName);
    }
    case "agent":
      return launch.cloud?.signIn && status !== "done" && status !== "failed" ? "Waiting for sign-in" : said("agent");
  }
}

/**
 * The launch as the setup card, its rail and the slide-out show it: the cloud
 * workspace (a DAEX Cloud launch only), the repository, the environment (only
 * when there is one) and the agent.
 */
export function chatLaunchMilestones(
  launch: Pick<ChatLaunchSnapshot, "kind" | "phase" | "stages" | "templateName" | "cloud">,
): ChatLaunchMilestone[] {
  const visible = chatLaunchVisibleStages(launch);
  return MILESTONE_STAGES.flatMap(([id, stageIds]) => {
    const stages = visible.filter((stage) => stageIds.includes(stage.id));
    if (stages.length === 0) return [];
    const status = milestoneStatus(stages, launch.phase);
    const background = stages.some((stage) => isEnvironmentInBackground(stage, launch.kind));
    const current = stages.find((stage) => stage.status === "failed")
      ?? stages.find((stage) => stage.status === "running")
      ?? stages.find((stage) => stage.status === "pending")
      ?? null;
    const percent = status === "running" ? current?.percent ?? null : null;
    const steps = id === "environment" && status === "running" ? current?.steps ?? [] : [];
    const over = steps.length > 0
      ? steps.filter((step) => step.status === "completed" || step.status === "skipped").length / steps.length
      : stages.filter((stage) => FINISHED_STAGE_STATUSES.includes(stage.status)).length;
    const settled = status !== "running" && status !== "pending";
    const errorStage = stages.find((stage) => stage.status === "failed" && stage.error?.trim())
      ?? stages.find((stage) => stage.status === "warning" && stage.error?.trim())
      ?? null;
    return [{
      id,
      status,
      label: background ? "Environment" : milestoneLabel(id, status === "running", launch.kind),
      detail: background ? environmentBackgroundText(stages[0]!) : milestoneDetail(id, status, stages, current, launch),
      percent,
      progress: Math.round(((over + (percent ?? 0) / 100) / stages.length) * 100),
      error: errorStage?.error?.trim() || null,
      startedAt: stages.find((stage) => stage.startedAt)?.startedAt ?? null,
      endedAt: settled ? stages.reduce<string | null>((last, stage) => stage.endedAt ?? last, null) : null,
      background,
    }];
  });
}

/** A cancel's confirm, on every screen, when someone used the launch's computer (`computerInUse`): that work goes with it. */
export const CLOUD_LAUNCH_IN_USE_CANCEL_NOTE = "Another chat or terminal was used on this computer; that work is deleted too.";

/**
 * The launch in one short line, for the sidebar row and the slide-out:
 * "Checking out files · 62%", "Applying lane template · Install dependencies",
 * "Fetching latest main (last fetched 2 days ago)", "Lane ready".
 */
export function chatLaunchStatusLine(launch: ChatLaunchSnapshot): string {
  const context = { kind: launch.kind, templateName: launch.templateName };
  if (launch.phase === "cancelled") return "Cancelled";
  if (launch.phase === "failed") {
    if (isChatLaunchRefused(launch)) return "Couldn't start";
    const failed = launch.stages.find((stage) => stage.status === "failed");
    const label = failed ? chatLaunchStageLabel(failed.id, context) : "Setup";
    return `${label} failed`;
  }
  if (launch.phase === "completed") {
    return launch.kind === "cli" ? "CLI session started" : launch.kind === "lane" ? "Lane ready" : "Agent started";
  }
  // The computer waits for the person's provider sign-in, whatever row is still open beside it.
  if (launch.cloud?.signIn) return "Waiting for sign-in";
  const active = chatLaunchActiveStage(launch);
  if (!active) return "Setting up lane";
  const copyText = chatLaunchCopyText(active, launch.stages);
  if (copyText) return copyText;
  const label = chatLaunchStageActiveLabel(active.id, context);
  // A stale base names what it is waiting on. The generic label does not.
  if (active.id === "fetch" && active.detail?.trim()) return active.detail.trim();
  if ((active.id === "checkout" || active.id === "clone") && active.percent != null) return `${label} · ${active.percent}%`;
  // "Confirm in the window that opened": the one stage that can wait on the person.
  if (active.id === "join" && active.status === "running" && active.detail?.trim()) return `${label} · ${active.detail.trim()}`;
  if (active.id === "environment") {
    if (isEnvironmentInBackground(active, launch.kind)) return environmentBackgroundText(active);
    const step = active.steps?.find((entry) => entry.status === "running");
    if (step) return `${label} · ${step.label}`;
    // Between runs, what the host is doing about it ("…ADE is moving this computer to Medium").
    const detail = active.detail?.trim();
    if (detail && cleanTemplateName(detail) !== cleanTemplateName(launch.templateName)) return `${label} · ${detail}`;
  }
  // A computer bigger than the size asked for says why ("Medium: this repo's setup needed more than 4 GB before.").
  if (active.id === "computer" && launch.cloud?.sizeNote?.trim()) return `${label} · ${launch.cloud.sizeNote.trim()}`;
  return label;
}

/** Apply an incoming snapshot only if it is newer than the one held. */
export function mergeChatLaunchSnapshot(
  current: ChatLaunchSnapshot | null | undefined,
  next: ChatLaunchSnapshot,
): ChatLaunchSnapshot {
  if (!current || current.launchId !== next.launchId) return next;
  return next.sequence >= current.sequence ? next : current;
}

export function chatLaunchStageDurationMs(stage: Pick<ChatLaunchStage, "startedAt" | "endedAt">, nowMs = Date.now()): number | null {
  if (!stage.startedAt) return null;
  const start = Date.parse(stage.startedAt);
  if (!Number.isFinite(start)) return null;
  const end = stage.endedAt ? Date.parse(stage.endedAt) : nowMs;
  if (!Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/**
 * When the launch's current attempt really began. An ADE Cloud launch makes
 * the computer, joins it and clones there before the computer's brain takes
 * the launch over with a clock of its own, so the brain's `startedAt` alone
 * would leave those steps out of the total. The launching app's own start
 * (`setupStartedAt`) covers them, and a retry on either host resets its clock.
 * From an older brain without that field, the handed-over cloud steps' own
 * start stands in (a retry there still counts from the first attempt); the
 * brain's own finished steps never count, since they keep their first
 * attempt's times.
 */
export function chatLaunchStartedAt(snapshot: Pick<ChatLaunchSnapshot, "startedAt" | "setupStartedAt" | "stages">): string {
  const startedMs = Date.parse(snapshot.startedAt);
  if (snapshot.setupStartedAt !== undefined) {
    const setupMs = snapshot.setupStartedAt ? Date.parse(snapshot.setupStartedAt) : Number.NaN;
    return Number.isFinite(setupMs) && (!Number.isFinite(startedMs) || setupMs < startedMs)
      ? snapshot.setupStartedAt!
      : snapshot.startedAt;
  }
  let earliest = snapshot.startedAt;
  let earliestMs = startedMs;
  for (const stage of snapshot.stages) {
    if (!stage.startedAt || !isChatLaunchCloudStageId(stage.id)) continue;
    const ms = Date.parse(stage.startedAt);
    if (Number.isFinite(ms) && (!Number.isFinite(earliestMs) || ms < earliestMs)) {
      earliest = stage.startedAt;
      earliestMs = ms;
    }
  }
  return earliest;
}

export function formatChatLaunchDuration(ms: number | null): string {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

function laneSetupRowIcon(status: ChatLaunchStageStatus): AdeCardIcon {
  switch (status) {
    case "done":
    case "warning":
      // Finished, just not as asked; the row's warning tone says so.
      return "pass";
    case "running":
      return "running";
    case "failed":
      return "fail";
    case "skipped":
      return "skipped";
    default:
      return "queued";
  }
}

/**
 * The launch's `ade_card` (variant `lane_setup`). The host writes it into the
 * chat transcript; clients render the same payload as a stand-in until the
 * host's copy arrives. Each row carries `key` = its stage id, so readers never
 * have to match on the English label; the template name (if any) rides in the
 * `Template` metric.
 */
/** The setup card's title for a launch refused before anything was made. */
export const CHAT_LAUNCH_REFUSED_TITLE = "Couldn't start this lane";
/** The setup card's title for a launch the person cancelled. */
export const CHAT_LAUNCH_CANCELLED_TITLE = "Lane setup cancelled";

/** The launch ended because its lane was deleted, and nothing failed (`CloudLaunchRecord.computerDeleted`). */
export const CHAT_LAUNCH_LANE_DELETED_TITLE = "This lane was deleted";
export const isChatLaunchLaneDeleted = (snapshot: Pick<ChatLaunchSnapshot, "phase" | "cloud">): boolean =>
  snapshot.cloud?.computerGone === true && isChatLaunchTerminal(snapshot.phase);

export function buildLaneSetupCard(snapshot: ChatLaunchSnapshot, nowMs: number): AdeCardPayload {
  const context = { kind: snapshot.kind, templateName: snapshot.templateName };
  // Its open steps read "skipped", so the cancel decides before the steps do.
  const cancelled = snapshot.phase === "cancelled";
  const rows: AdeCardRow[] = chatLaunchVisibleStages(snapshot).map((stage) => {
    const duration = formatChatLaunchDuration(chatLaunchStageDurationMs(stage, nowMs));
    // A warning keeps its detail ("Fetch timed out; using …") and adds why it warns.
    const copyText = chatLaunchCopyText(stage, snapshot.stages);
    const text = stage.status === "warning" && stage.error && stage.detail
      ? `${stage.detail} — ${stage.error}`
      : stage.error ?? (copyText ? null : isEnvironmentInBackground(stage, snapshot.kind) ? environmentBackgroundText(stage) : stage.detail);
    // The card keeps no steps, so what they left out goes here.
    const notes = stage.steps?.map((step) => step.note) ?? [];
    const detail = [...notes, text, stage.status === "running" ? null : duration || null]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return {
      key: stage.id,
      icon: laneSetupRowIcon(stage.status),
      text: copyText ?? chatLaunchStageLabel(stage.id, context),
      detail: detail || null,
      // A cancelled card's skipped steps warn too: each client draws a card with no warning row as a clean setup.
      ...(stage.status === "failed" || stage.status === "warning" || (cancelled && stage.status === "skipped") ? { tone: "warning" as const } : {}),
    };
  });
  const allSettled = snapshot.stages.every((stage) => stage.status !== "pending" && stage.status !== "running");
  // A failed stage is a failed setup until the launch completes; after that
  // the agent runs, so it reads as a warning (the same rule as the live card).
  const failed = snapshot.phase === "failed"
    || (snapshot.phase !== "completed" && snapshot.stages.some((stage) => stage.status === "failed"));
  const warned = !failed && chatLaunchHasWarnings(snapshot);
  // The whole launch, from its first step to the agent's start.
  const durationMs = snapshot.endedAt
    ? chatLaunchStageDurationMs({ startedAt: chatLaunchStartedAt(snapshot), endedAt: snapshot.endedAt }, nowMs)
    : null;
  const durationText = formatChatLaunchDuration(durationMs);
  const base = snapshot.baseRef ? ` from ${snapshot.baseRef}` : "";
  const refused = isChatLaunchRefused(snapshot);
  const title = refused
    ? CHAT_LAUNCH_REFUSED_TITLE
    : isChatLaunchLaneDeleted(snapshot)
    ? CHAT_LAUNCH_LANE_DELETED_TITLE
    : cancelled
    ? CHAT_LAUNCH_CANCELLED_TITLE
    : failed
    ? "Lane setup failed"
    : allSettled
      ? warned
        ? durationText ? `Lane set up with warnings in ${durationText}` : "Lane set up with warnings"
        : durationText ? `Lane set up in ${durationText}` : "Lane set up"
      : "Setting up lane";
  const fallbackText = refused
    ? `${CHAT_LAUNCH_REFUSED_TITLE}: ${snapshot.error ?? "unknown error"}`
    : cancelled
    ? `Lane ${snapshot.laneName} setup cancelled.`
    : failed
    ? `Lane ${snapshot.laneName} setup failed: ${snapshot.error ?? "unknown error"}`
    : allSettled
      ? `Lane ${snapshot.laneName} set up${base}${durationText ? ` in ${durationText}` : ""}.`
      : `Setting up lane ${snapshot.laneName}${base}…`;
  return {
    cardId: laneSetupCardId(snapshot.launchId),
    variant: "lane_setup",
    state: cancelled || (allSettled && !failed) ? "terminal" : "live",
    title,
    subtitle: `${snapshot.laneName}${base}${snapshot.templateName ? ` · ${snapshot.templateName}` : ""}`,
    ...(snapshot.templateName ? { metrics: [{ label: LANE_SETUP_CARD_TEMPLATE_METRIC, value: snapshot.templateName }] } : {}),
    // A refused launch made nothing: no step rows, the sentence says why.
    rows: refused ? [] : rows,
    fallbackText,
    durationMs,
  };
}
