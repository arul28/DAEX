import type { CliOpeningSubmit } from "../../../shared/sessionInputOrigin";
import type { PtyCreateArgs, PtyCreateResult } from "../../../shared/types";
import { isLaunchProfile, LAUNCH_PROFILE_TOOL_TYPE } from "../../../shared/cliLaunch";
import { assertCliModelAllowed } from "../../../shared/adeFreeModels";
import { randomUUID } from "node:crypto";
import { reportLaunchFailure } from "./chatServiceProblem";
import type {
  AgentChatCreateArgs,
  AgentChatEventEnvelope,
  AgentChatSendArgs,
  AgentChatSession,
  AgentChatSuggestLaneNameArgs,
  AutoLaneIdentitySuggestion,
  ChatLaunchArgs,
  ChatLaunchLaneConfig,
  ChatLaunchChatArgs,
  ChatLaunchCompleteClientArgs,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ChatLaunchPhase,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
  DeleteLaneArgs,
  LaneEnvInitEvent,
  LaneEnvInitProgress,
  LaneGitHubIssue,
  LaneCreator,
  LaneLinearIssue,
  LaneSummary,
  NewLaneDefaultsSnapshot,
  ResumeCloudCliSignInArgs,
} from "../../../shared/types";
import type { LaneJiraIssue } from "../../../shared/types/jira";
import type { AdeCardPayload } from "../../../shared/adeCard";
import {
  chatLaunchAlreadyStartedMessage,
  chatLaunchLaneStart,
  createChatLaunchSnapshot,
  isChatLaunchTerminal,
  chatLaunchKindOf,
  normalizeChatLaunchPriorStages,
  toQueuedMessage,
} from "../../../shared/chatLaunch";
import { DEFAULT_LANE_START, laneStartSourceBranch, type LaneStart } from "../../../shared/laneStart";
import { mainCheckoutNoteLines } from "../../../shared/mainCheckoutNotes";
import {
  deriveDeterministicLaneNameFromPrompt,
  deriveDeterministicLaneTitleFromPrompt,
} from "../../../shared/laneNameFallback";
import { requireNormalizedUuid } from "../../../shared/uuid";
import { CLI_SIGN_IN_NOT_SUBMITTED } from "../../../shared/cloudCliSignInRecovery";
import { expectedErrorKind } from "../../../shared/expectedError";
import { formatLaneBaseAge } from "../../../shared/defaultRemoteLaneBase";
import type { Logger } from "../logging/logger";
import { getErrorMessage } from "../shared/utils";
import { runGit } from "../git/git";
import { parseWorktreeStatusPorcelainV2 } from "../lanes/laneBranchDrift";
import type { LaneCreateRuntimeOptions } from "../lanes/laneService";
import type { ChatLaunchEnvironmentPlan } from "../lanes/laneEnvironmentSetup";
import { buildLaneSetupFailureNotice, buildLaneSetupNotice } from "../../../shared/laneSetupBackground";
import { createChatLaunchRecordStore, type ChatLaunchRecord as LaunchRecord } from "./chatLaunchRecords";
import { createQueuedMessageDelivery, type QueuedDeliveryState } from "./chatLaunchDelivery";
import { cloudLaneRestoreInstalled, prepareCloudLaneBranch, restoreCloudLaneWork } from "../lanes/cloudLaneRestoreHook";
import { createLaneSetupTranscriptCard, type LaneSetupCardState } from "./chatLaunchTranscriptCard";
import { isDiskFullText, isLaneSetupOutOfMemoryText, LANE_SETUP_NO_ROOM_TO_SAVE_ERROR } from "../../../shared/types/storage";
import {
  CLOUD_AUTO_SIZE_STEPS,
  CLOUD_LAUNCH_ENV,
  CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  CLOUD_SNAPSHOT_ENV,
  cloudAutoSizeSentence,
  cloudAutoSizeStepTo,
  isCloudKeyVersion,
  type CloudAutoSizeStep,
} from "../../../../../account-directory/src/cloud/contract";
import type {
  BackgroundSetupAnalyticsValue,
  CloudSnapshotAnalyticsValue,
  HotSpareAnalyticsValue,
} from "../analytics/productAnalyticsPolicy";
import { buildBranchNamingDirective, planBranchVars, type BranchVarsPlan } from "../lanes/laneBranchVarResolver";
import { BRAND } from "../../../shared/brand";

/**
 * Brain-owned "launch a chat into a new lane".
 *
 * The client reserves the chat's session id (= launchId) and the lane id, calls
 * `start`, and opens the chat immediately. This service then walks the stages —
 * fetch the start branch, check out files, lane environment (default template / project
 * env config), start agent — and publishes a full snapshot on every change.
 * Everything a client shows (thread card, sidebar row, slide-out, iOS) is
 * rendered from those snapshots, so every surface agrees. Records persist
 * across restarts (see `chatLaunchRecords.ts`).
 */

type LaneServiceLike = {
  create: (
    args: {
      name: string;
      start?: LaneStart | null;
      branchName?: string;
      /** The brain names a placeholder branch that the lane's AI naming replaces. */
      autoNamedBranch?: boolean;
      /** Values for the branch pattern's custom variables. */
      branchVars?: Record<string, string> | null;
      /** Bound to the new lane the same way a manual create binds it. */
      linearIssue?: LaneLinearIssue | null;
      /** Linked to the new lane, so its pull request names the issue. */
      githubIssue?: LaneGitHubIssue | null;
      jiraIssue?: LaneJiraIssue | null;
      /** Who started the launch (`ChatLaunchArgs.createdBy`). */
      createdBy?: LaneCreator | null;
    },
    options?: LaneCreateRuntimeOptions,
  ) => Promise<LaneSummary>;
  /** Lists lanes in the project (used when launching into the primary checkout). */
  list?: (args?: { includeArchived?: boolean; includeStatus?: boolean }) => Promise<LaneSummary[]>;
  /** The project's new-lane defaults, plus its default and primary branches. */
  getNewLaneDefaults?: () => NewLaneDefaultsSnapshot;
  /** Catches the main checkout's branch up with HEAD (`laneService.syncPrimaryLaneBranch`). */
  syncPrimaryLaneBranch?: () => Promise<void>;
  /** existing-branch launches work on that branch instead of cutting a new one. */
  importBranch?: (
    args: { branchRef: string; name: string; publishUpstream?: boolean; createdBy?: LaneCreator | null },
    options?: { laneId?: string },
  ) => Promise<LaneSummary>;
  /** Accent color applied once the lane row exists. */
  updateAppearance?: (args: { laneId: string; color: string | null }) => void;
  delete: (args: DeleteLaneArgs) => Promise<unknown>;
  /** Clear what an earlier, failed checkout left at the lane's reserved worktree path. */
  cleanupReservedWorktree?: (args: { laneId: string; name: string }) => Promise<void>;
  /** The live lane row with this id, or null (see `laneService.findLaneIdentity`). */
  findLaneIdentity?: (laneId: string) => ReservedLaneIdentity | null;
  /** Throws the one-lane refusal of an ADE Cloud computer that already holds a lane (`laneService.assertRoomForNewLane`). */
  assertRoomForNewLane?: () => void;
};

type ReservedLaneIdentity = Pick<LaneSummary, "id" | "name" | "branchRef" | "baseRef" | "worktreePath">;

type AgentChatServiceLike = {
  typeIntoAgentCliWhenFree?(args: { sessionId: string; text: string; holdUntilFree: true; clientMessageId?: string }): Promise<{ outcome: string }>;
  createSession: (args: AgentChatCreateArgs) => Promise<AgentChatSession>;
  sendMessage(args: AgentChatSendArgs, options: { awaitDispatch?: boolean; routeActiveToSteer: true }): Promise<unknown>;
  sendMessage(args: AgentChatSendArgs): Promise<unknown>;
  deleteSession: (args: { sessionId: string }) => Promise<unknown>;
  emitAdeCard: (args: { sessionId: string; card: AdeCardPayload }) => Promise<void>;
  subscribeToEvents: (callback: (event: AgentChatEventEnvelope) => void) => () => void;
  generateAutoLaneIdentity?: (args: AgentChatSuggestLaneNameArgs) => Promise<AutoLaneIdentitySuggestion>;
  getChatTranscript?: (args: { sessionId: string; limit?: number }) => Promise<{ entries: Array<{ role: string }> }>;
};

export type ChatLaunchBaseResolution = {
  /** `origin/<branch>` once it resolves, or null when the remote has no such branch. */
  baseRef: string | null;
  /** The commit `baseRef` named when the fetch stage read it (null with no `baseRef`); the lane starts there. */
  baseSha: string | null;
  /**
   * Remote fetch outcome: "ok" (fetched, or the remote's tip already
   * matched so none ran); "timeout" (still running when the launch
   * stopped waiting) or "failed" (git reported an error) — both branch from
   * the last-known ref; or "skipped" (nothing to fetch with).
   */
  fetch: "ok" | "timeout" | "failed" | "skipped";
  /** git's error for a failed fetch. */
  fetchError?: string | null;
  /** When the base was last fetched (epoch ms), reported when the fetch did not succeed. */
  lastFetchedAtMs?: number | null;
  /** The base's tip commit time (epoch ms), reported when the fetch did not succeed. */
  baseCommittedAtMs?: number | null;
  /** Commits on the local base branch the chosen base lacks (a lower bound on how far behind it is). */
  behindLocal?: number | null;
  /** The base still looks stale after the fetch attempt. */
  stale?: boolean;
};

/** What the fetch stage hands the checkout stage. */
type StartFetchResult = { fetched: boolean; start: LaneCreateRuntimeOptions["fetchedStart"] };

/** Progress the start-branch fetch reports while the fetch stage runs. */
export type ChatLaunchBaseProgress = {
  /** Cancel aborts the in-flight `git fetch` instead of leaving it to finish. */
  signal?: AbortSignal;
  /** The base looks stale, so the launch waits for the whole fetch instead of a few seconds. */
  onWaitingForStaleFetch?: (info: { remoteRef: string; lastFetchedAtMs: number | null }) => void;
};

/**
 * What a host does once a launch's setup filled the disk (`environmentDisk`).
 * `growing`: the stage keeps running with `detail` while the host makes room,
 * and setup runs again once `ready` resolves true (the disk grew in place) or
 * after the restart the grow brings (the record says so, and the reloaded
 * launch goes on by itself). `refused`: the stage fails with the host's own
 * sentence.
 */
export type ChatLaunchEnvironmentRoom =
  | { state: "growing"; detail: string; ready: Promise<boolean> }
  | { state: "refused"; error: string };

/** The move a room mark (or a host) names; one that names none is an older brain's, which knew only Small to Medium. */
const memoryStep = (to: string | undefined): CloudAutoSizeStep => cloudAutoSizeStepTo(to) ?? CLOUD_AUTO_SIZE_STEPS[0]!;

/**
 * A host that can make room on its disk for a lane's setup (an ADE Cloud
 * computer grows its disk: `cloudDiskGrow.ts`). Every call is per launch.
 */
export type ChatLaunchEnvironmentDisk = {
  /** A setup run starts: the host keeps a small reserve on the disk and watches how low its free space goes. */
  setupStarting(args: { launchId: string }): void;
  /** The run is over, however it ended: the reserve and the watch go. Safe to call twice. */
  setupEnded(args: { launchId: string }): void;
  /**
   * The run said the disk is full (`error`, the step's sentence). The host
   * checks its own disk: grow only when it really ran short this run, and a
   * second grow only when this run used more than the last. On grow it frees
   * its reserve, so the launch's mark can be written.
   */
  diskFull(args: { launchId: string; error: string }): { grow: true } | { grow: false; error: string };
  /**
   * Grows, once the launch's mark is on disk. `signal` aborts on Cancel.
   * `onAsking` gets the stage's sentence ("growing it to N GB") right before
   * the grow is asked for, from what the host already read: the restart a
   * grow brings often comes before its answer.
   */
  makeRoom(args: { launchId: string; laneId: string; signal: AbortSignal; onAsking?: (detail: string) => void }): Promise<ChatLaunchEnvironmentRoom | null>;
  /**
   * The run was stopped by the memory guard (`error`, its sentence). A host
   * that can move the computer up a size (an ADE Cloud launch whose size was
   * ADE's default: `cloudSetupUpsize.ts`) says whether it will, and to which
   * step's size (`CloudAutoSizeStep.to`; none: Medium), each step once per launch; otherwise
   * the sentence the stage fails with. Unset: the stage fails with the
   * guard's sentence.
   */
  outOfMemory?(args: { launchId: string; error: string }): { upsize: true; to?: string } | { upsize: false; error: string };
  /** Moves the computer up, once the launch's mark is on disk, as `makeRoom` grows its disk (a resize restarts the computer too). */
  moreMemory?(args: { launchId: string; laneId: string; signal: AbortSignal; onAsking?: (detail: string) => void }): Promise<ChatLaunchEnvironmentRoom | null>;
};

export type ChatLaunchServiceDeps = {
  launchesDir: string;
  logger: Logger;
  laneService: LaneServiceLike;
  /** The project checkout: on an ADE Cloud computer a lane gets its saved work there (`cloudLaneRestoreHook.ts`). */
  projectRoot?: string;
  agentChatService: AgentChatServiceLike;
  ptyService?: {
    create(args: PtyCreateArgs, internal?: { openingSubmit?: CliOpeningSubmit }): Promise<PtyCreateResult>;
    dispose(args: { sessionId: string; ptyId: string }): unknown;
  };
  /**
   * Links a lane to its pull request (`prService.linkToLane`), for an
   * existing-branch launch that names one. Unset: the lane stays unlinked.
   */
  linkPullRequest?: (args: { laneId: string; prUrlOrNumber: string }) => Promise<unknown>;
  /**
   * Fetch the branch a new lane starts from (`on: "remote"` only) and
   * report `origin/<branch>` and how fresh it is (`fetchLaneStartBranch`).
   */
  fetchStartBranch: (args: ChatLaunchBaseProgress & { branch: string }) => Promise<ChatLaunchBaseResolution>;
  planEnvironment: (templateId?: string | null) => ChatLaunchEnvironmentPlan;
  /**
   * Fill an empty chat `model` with the host's first available one — the same
   * auto-pick the sync host's `chat.create` applies. Every launch path (desktop
   * action, sync `chat.startLaunch`) goes through it.
   */
  resolveChatCreate?: (create: ChatLaunchChatArgs["create"]) => Promise<ChatLaunchChatArgs["create"]>;
  /**
   * `background: "detach"` settles once the blocking steps ran; background
   * steps go on and report through `onEnvironmentEvent`.
   */
  runEnvironment: (args: { laneId: string; templateId: string | null; background?: "await" | "detach"; signal?: AbortSignal }) => Promise<LaneEnvInitProgress>;
  onEnvironmentEvent: (listener: (event: LaneEnvInitEvent) => void) => () => void;
  /** Stop a lane's in-flight environment setup and kill its running commands (Cancel). */
  abortEnvironment?: (args: { laneId: string; worktreePath: string | null }) => void;
  /**
   * The lane's setup filled the disk. An ADE Cloud computer grows its own
   * disk, as long as nothing else runs there. Unset: the launch fails with
   * the disk-full sentence, as anywhere else.
   */
  environmentDisk?: ChatLaunchEnvironmentDisk;
  /**
   * A launch reached an outcome (once per outcome per launch in this process).
   * Product analytics hangs off this; the service itself stays analytics-free.
   */
  onOutcome?: (args: {
    outcome: "completed" | "cancelled" | "failed";
    provider: string | null;
    hotSpare: HotSpareAnalyticsValue;
    backgroundSetup: BackgroundSetupAnalyticsValue;
    cloudSnapshot: CloudSnapshotAnalyticsValue;
  }) => void;
  /** Saved boot launch ID from `takeCloudLaunch` (since `takeCloudLaunch` deletes `ADE_LAUNCH_ID` from `process.env`). */
  cloudBootLaunchId?: () => string | null;
  /** Includes ended terminals. Reusing a terminal ID could resume an unrelated run. */
  hasSession?: (sessionId: string) => boolean;
  /** Override cloud snapshot state for unit tests; defaults from `cloudBootLaunchId` / `ADE_REPO_SNAPSHOT` for the matching cloud boot launch. */
  cloudSnapshotState?: (launchId: string) => CloudSnapshotAnalyticsValue;
  emit: (event: ChatLaunchEvent) => void;
  now?: () => Date;
  /** How long a finished launch stays readable before it is dropped. */
  finishedRetentionMs?: number;
};

type EnvironmentOutcome = "ok" | "failed" | "empty";
type CloudCliSignInClaim = {
  cliSignInResumedAt: number;
  providerInstanceId: string;
  messageId: string;
  verify: () => Promise<void>;
};
/** Installed only by the follower of the original Cloud computer's launch. */
export type CloudCliSignInHost = {
  instanceId: string;
  prepareClaim: (record: LaunchRecord, projectRoot?: string) => Promise<() => Promise<CloudCliSignInClaim>>;
};
function requiresCloudCliRecovery(record: LaunchRecord): boolean {
  const { snapshot, cli } = record;
  if (snapshot.cliSignInResumedAt !== undefined) return true;
  if (snapshot.kind !== "cli" || (record.provider !== "claude" && record.provider !== "codex")
    || !snapshot.stages.some(stage => stage.id === "computer")) return false;
  if (snapshot.error === CLOUD_LAUNCH_SIGN_IN_TIMED_OUT || snapshot.error === LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT) return true;
  // The server may have timed out while the computer slept. On reboot the
  // local failure then says "interrupted". Only the server can authorize it.
  return snapshot.phase === "failed" && snapshot.laneCreated && !snapshot.agentStarted
    && !cli?.credentialId && !cli?.presetId && !cli?.inheritedUnattended
    && snapshot.stages.some(stage => stage.id === "agent" && stage.status === "pending")
    && snapshot.stages.every(stage => stage.id === "agent" || stage.status === "done"
      || stage.status === "warning" || stage.status === "skipped");
}

/** A setup run that ran short of disk (`disk`) or memory (`memory`): the stage still runs while the host may make room. */
type SetupShort = { short: "disk" | "memory"; steps: LaneEnvInitProgress["steps"]; error: string };

type LaunchRuntime = LaneSetupCardState & QueuedDeliveryState & {
  abort: AbortController;
  /** Cloud checks sign-in during checkout. Only agent creation waits for it. */
  beforeAgent?: (signal: AbortSignal) => Promise<ChatLaunchArgs>;
  /** The running pipeline; Retry/Start anyway re-enter through it, Cancel awaits it. */
  pipeline: Promise<void> | null;
  /** The in-flight environment setup, reused when the pipeline re-enters. */
  environment: Promise<EnvironmentOutcome> | null;
  startNow: (() => void) | null;
  /** A DAEX Cloud start (`holdFirstMessage`): settles once the server answered that the agent starts. */
  serverAnswered: (() => Promise<void>) | null;
  cloudCliSignIn?: CloudCliSignInHost;
  resumingCli?: Promise<ChatLaunchSnapshot>;
  /** The one-shot claim left this computer. Its answer can be lost, so no later refusal says "never sent". */
  cliClaimSent?: boolean;
  /** A disk grow is in flight for this launch's setup (its restart may come any moment): Start now waits. */
  growInFlight: boolean;
  /**
   * The lane's setup is past its blocking steps and runs background steps
   * while the agent works: the latest progress, null once they settled.
   */
  backgroundSetup: LaneEnvInitProgress | null;
  /** A background failure that landed before the opening message went: its first turn says so. */
  backgroundFailure: LaneEnvInitProgress | null;
  /** The agent already heard about the background failure (first-turn notice or failure notice). */
  backgroundFailureNoticed: boolean;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  lastProgressEmitAt: number;
  progressTimer: ReturnType<typeof setTimeout> | null;
};

class LaunchCancelledError extends Error {
  constructor() { super("Launch cancelled."); }
}

const MAX_QUEUED_MESSAGES = 10;
const CANCEL_PIPELINE_WAIT_MS = 15_000;
/** A DAEX Cloud start's first message waits at most this long for the server's answer. */
const FIRST_MESSAGE_HOLD_MS = 3_000;
/** How long a setup stopped by a signal waits for the brain's own shutdown before it fails as itself. */
const SIGNAL_STOP_SHUTDOWN_WAIT_MS = 10_000;

/** A closed name for why a cancelled launch's cleanup step failed. Never the text, which holds paths. */
function cancelCleanupFailureKind(error: unknown): string {
  const text = getErrorMessage(error);
  if (/not found/i.test(text)) return "not_found";
  if (/already running|already in progress/i.test(text)) return "already_running";
  if (/index\.lock|another git process/i.test(text)) return "git_lock";
  if (/not answering/i.test(text)) return "storage_wait";
  if (/\b(?:EBUSY|EPERM|EACCES)\b|resource busy|permission denied|access is denied/i.test(text)) return "file_in_use";
  if (/timed out|timeout|made no progress/i.test(text)) return "timeout";
  if (/primary lane/i.test(text)) return "primary_lane";
  if (/worktree/i.test(text)) return "worktree";
  if (/branch/i.test(text)) return "branch";
  return "other";
}
const PROGRESS_EMIT_INTERVAL_MS = 120;
const DEFAULT_FINISHED_RETENTION_MS = 10 * 60_000;

const requireLaunchId = (value: unknown): string => requireNormalizedUuid(value, "launchId must be a UUID.");

/** A lane launch starts no chat, so there is nothing to send a message to. */
const CHAT_LAUNCH_NO_CHAT_ERROR = "This lane starts no chat, so it can't take messages.";

function autoLaneGenericSuffix(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

/** First line of a git error, trimmed for a stage row. */
function shortFetchError(error: string | null | undefined): string | null {
  const line = error?.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  if (!line) return null;
  const cleaned = line.replace(/^(fatal|error):\s*/i, "");
  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
}

/** "47 days ago", or "just now" under a minute (never "just now ago"). */
function laneBaseAgo(ms: number): string {
  const age = formatLaneBaseAge(ms);
  return age === "just now" ? age : `${age} ago`;
}

/** "Fetching latest main (last fetched 47 days ago)" — shown while a stale base waits for the fetch. */
export function describeStaleFetchWait(remoteRef: string, lastFetchedAtMs: number | null, nowMs: number): string {
  const branch = remoteRef.replace(/^[^/]+\//, "") || remoteRef;
  const last = lastFetchedAtMs == null ? "never fetched before" : `last fetched ${laneBaseAgo(nowMs - lastFetchedAtMs)}`;
  return `Fetching latest ${branch} (${last})`;
}

/**
 * The fetch stage's row when the lane branches from what was fetched last:
 * why (timed out / failed) and which commit, plus — when the base looks stale
 * — a warning with its age and how far behind, so a months-old base is never
 * silent. `warning` rides in the stage's `error`, which the card shows as a
 * callout under the row.
 */
export function describeUnfetchedBase(args: {
  resolution: ChatLaunchBaseResolution;
  baseRef: string;
  at: string;
  nowMs: number;
}): { detail: string; warning: string | null } {
  const { resolution, baseRef, at, nowMs } = args;
  const fetchedAgo = resolution.lastFetchedAtMs != null
    ? ` (fetched ${laneBaseAgo(nowMs - resolution.lastFetchedAtMs)})`
    : "";
  let detail: string;
  if (resolution.fetch === "timeout") {
    detail = `Fetch timed out; using last-fetched ${baseRef}${at}${fetchedAgo}`;
  } else if (resolution.fetch === "failed") {
    const reason = shortFetchError(resolution.fetchError);
    detail = `Fetch failed${reason ? ` (${reason})` : ""}; using last-fetched ${baseRef}${at}${fetchedAgo}`;
  } else {
    detail = `${baseRef}${at}`;
  }
  if (!resolution.stale) return { detail, warning: null };
  const age: string[] = [];
  if (resolution.baseCommittedAtMs != null) {
    const commitAge = formatLaneBaseAge(nowMs - resolution.baseCommittedAtMs);
    age.push(commitAge === "just now" ? "its latest commit is from just now" : `its latest commit is ${commitAge} old`);
  }
  age.push(resolution.lastFetchedAtMs != null
    ? `it was last fetched ${laneBaseAgo(nowMs - resolution.lastFetchedAtMs)}`
    : "it was never fetched");
  if (resolution.behindLocal != null && resolution.behindLocal > 0) {
    age.push(`it is at least ${resolution.behindLocal} commit${resolution.behindLocal === 1 ? "" : "s"} behind your local ${baseRef.replace(/^[^/]+\//, "")}`);
  }
  return { detail, warning: `${baseRef} may be out of date: ${age.join(", ")}. This lane may be missing recent changes.` };
}

/**
 * Whether the launch names the lane itself: a plain auto-create, or a recipe
 * whose name nobody chose. Such a lane gets a placeholder branch and a title
 * from the prompt once it exists.
 */
function laneIsAutoNamed(record: { laneConfig?: ChatLaunchLaneConfig | null }): boolean {
  return !record.laneConfig || record.laneConfig.autoName === true;
}

/** How long the main checkout's `git status` may take before its notes are left out. */
const MAIN_CHECKOUT_STATUS_TIMEOUT_MS = 10_000;

export function createChatLaunchService(deps: ChatLaunchServiceDeps) {
  const { logger } = deps;
  const now = () => deps.now?.() ?? new Date();
  const nowIso = () => now().toISOString();
  const finishedRetentionMs = deps.finishedRetentionMs ?? DEFAULT_FINISHED_RETENTION_MS;
  const records = new Map<string, LaunchRecord>();
  const runtimes = new Map<string, LaunchRuntime>();
  const listeners = new Set<(event: ChatLaunchEvent) => void>();
  let disposed = false;
  /** Resolves when this service is disposed (the brain shutting down). */
  let markDisposed: () => void = () => {};
  const disposedNow = new Promise<void>((resolve) => { markDisposed = resolve; });

  /** Runtime event stream first, then in-process observers (the sync host's phone fan-out). */
  const emit = (event: ChatLaunchEvent): void => {
    deps.emit(event);
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        logger.warn("chat_launch.listener_failed", { error: getErrorMessage(error) });
      }
    }
  };

  const store = createChatLaunchRecordStore({ launchesDir: deps.launchesDir, logger });

  // ---------------------------------------------------------------------------
  // Snapshot plumbing
  // ---------------------------------------------------------------------------

  const newRuntime = (): LaunchRuntime => ({
    abort: new AbortController(),
    pipeline: null,
    environment: null,
    delivery: null,
    deliveryAttempts: 0,
    deliveryTimer: null,
    startNow: null,
    serverAnswered: null,
    growInFlight: false,
    backgroundSetup: null,
    backgroundFailure: null,
    backgroundFailureNoticed: false,
    cardEmitted: false,
    cardTimer: null,
    unsubscribeChat: null,
    expiryTimer: null,
    lastProgressEmitAt: 0,
    progressTimer: null,
  });

  const runtimeFor = (launchId: string): LaunchRuntime => {
    let runtime = runtimes.get(launchId);
    if (!runtime) {
      runtime = newRuntime();
      if (disposed) {
        // After dispose nothing registers again: a pipeline still unwinding
        // gets an already-aborted, untracked runtime (no timers to leak).
        runtime.abort.abort();
        return runtime;
      }
      runtimes.set(launchId, runtime);
    }
    return runtime;
  };

  const cloneSnapshot = (snapshot: ChatLaunchSnapshot): ChatLaunchSnapshot => JSON.parse(JSON.stringify(snapshot));

  /** Undelivered queued messages keep a completed record (and its Retry) around; a cancelled one owes nothing. */
  const owesQueuedMessages = (snapshot: ChatLaunchSnapshot): boolean =>
    snapshot.phase !== "cancelled" && snapshot.queuedMessages.length > 0;

  const scheduleExpiry = (record: LaunchRecord): void => {
    if (disposed || owesQueuedMessages(record.snapshot)) return;
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.expiryTimer) clearTimeout(runtime.expiryTimer);
    runtime.expiryTimer = setTimeout(() => {
      const launchId = record.snapshot.launchId;
      const current = records.get(launchId);
      if (!current || !isChatLaunchTerminal(current.snapshot.phase) || owesQueuedMessages(current.snapshot)) return;
      records.delete(launchId);
      reportedOutcomes.delete(launchId);
      disposeRuntime(launchId);
      store.unpersist(launchId);
      emit({ type: "launch-removed", launchId });
    }, finishedRetentionMs);
    runtime.expiryTimer.unref?.();
  };

  const defaultCloudSnapshotState = (launchId: string): CloudSnapshotAnalyticsValue => {
    const bootLaunchId = deps.cloudBootLaunchId?.()?.trim() || process.env[CLOUD_LAUNCH_ENV.launchId]?.trim();
    if (!bootLaunchId || bootLaunchId.toLowerCase() !== launchId.trim().toLowerCase()) return "none";
    return process.env[CLOUD_SNAPSHOT_ENV.used] === "1" ? "warm" : "cold";
  };

  /** Outcomes already handed to analytics, per launch (seeded from reloaded records). */
  const reportedOutcomes = new Map<string, ChatLaunchPhase>();
  const reportOutcome = (record: LaunchRecord): void => {
    const phase = record.snapshot.phase;
    if (phase !== "completed" && phase !== "cancelled" && phase !== "failed") return;
    const launchId = record.snapshot.launchId;
    if (reportedOutcomes.get(launchId) === phase) return;
    reportedOutcomes.set(launchId, phase);
    try {
      deps.onOutcome?.({
        outcome: phase,
        provider: record.provider,
        hotSpare: record.hotSpare ?? "off",
        backgroundSetup: record.backgroundSetup ?? "none",
        cloudSnapshot: deps.cloudSnapshotState?.(launchId) ?? defaultCloudSnapshotState(launchId),
      });
    } catch (error) {
      logger.warn("chat_launch.outcome_hook_failed", { launchId, error: getErrorMessage(error) });
    }
  };

  const laneSettledWaiters = new Map<string, Array<(laneCreated: boolean) => void>>();
  const settleLaneWaiters = (launchId: string, laneCreated: boolean): void => {
    const waiters = laneSettledWaiters.get(launchId);
    if (!waiters?.length) return;
    laneSettledWaiters.delete(launchId);
    for (const resolve of waiters) resolve(laneCreated);
  };
  const hasRetainedLane = (record: LaunchRecord): boolean => {
    if (record.snapshot.laneCreated) return true;
    try {
      return Boolean(findInterruptedLane(record));
    } catch {
      return false;
    }
  };

  /** Publish the record's current state. Every mutation funnels through here. */
  const publish = (record: LaunchRecord, options: { persist?: boolean; requireSaved?: boolean } = {}): void => {
    // Disposed: the host is shutting down and the persisted record is what the
    // next start revives; late pipeline work must not emit or re-arm timers.
    if (disposed) return;
    const snapshot = record.snapshot;
    snapshot.sequence += 1;
    snapshot.updatedAt = nowIso();
    if (options.persist !== false && !store.persist(record) && options.requireSaved) {
      throw new Error("Could not save the Cloud CLI recovery on this computer.");
    }
    emit({ type: "launch-updated", launch: cloneSnapshot(snapshot) });
    if (snapshot.laneCreated) settleLaneWaiters(snapshot.launchId, true);
    else if (
      snapshot.phase === "failed"
      || (isChatLaunchTerminal(snapshot.phase) && !runtimes.get(snapshot.launchId)?.pipeline)
    ) {
      settleLaneWaiters(snapshot.launchId, hasRetainedLane(record));
    }
    reportOutcome(record);
    if (isChatLaunchTerminal(snapshot.phase)) scheduleExpiry(record);
    void transcriptCard.sync(record);
  };

  /** Checkout progress arrives many times a second; coalesce it. */
  const publishProgress = (record: LaunchRecord): void => {
    if (disposed) return;
    const runtime = runtimeFor(record.snapshot.launchId);
    const elapsed = Date.now() - runtime.lastProgressEmitAt;
    if (elapsed >= PROGRESS_EMIT_INTERVAL_MS) {
      runtime.lastProgressEmitAt = Date.now();
      publish(record, { persist: false });
      return;
    }
    if (runtime.progressTimer) return;
    runtime.progressTimer = setTimeout(() => {
      runtime.progressTimer = null;
      runtime.lastProgressEmitAt = Date.now();
      publish(record, { persist: false });
    }, PROGRESS_EMIT_INTERVAL_MS - elapsed);
  };

  const stageOf = (record: LaunchRecord, id: ChatLaunchStageId): ChatLaunchStage | null =>
    record.snapshot.stages.find((stage) => stage.id === id) ?? null;

  const setStage = (
    record: LaunchRecord,
    id: ChatLaunchStageId,
    status: ChatLaunchStageStatus,
    patch: Partial<Omit<ChatLaunchStage, "id" | "status">> = {},
  ): void => {
    const stage = stageOf(record, id);
    if (!stage) return;
    const at = nowIso();
    if (status === "running") {
      stage.startedAt = at;
      stage.endedAt = null;
      stage.error = null;
      stage.percent = id === "checkout" ? 0 : null;
    } else if (status !== "pending") {
      stage.startedAt ??= at;
      stage.endedAt = at;
    } else {
      stage.startedAt = null;
      stage.endedAt = null;
      stage.error = null;
      stage.percent = null;
    }
    stage.status = status;
    Object.assign(stage, patch);
  };

  const failLaunch = (record: LaunchRecord, stageId: ChatLaunchStageId, message: string): void => {
    setStage(record, stageId, "failed", { error: message });
    record.snapshot.phase = "failed";
    record.snapshot.error = message;
    publish(record);
  };

  const assertActive = (record: LaunchRecord): void => {
    if (disposed || record.snapshot.phase === "cancelled" || runtimeFor(record.snapshot.launchId).abort.signal.aborted) {
      throw new LaunchCancelledError();
    }
  };

  const transcriptCard = createLaneSetupTranscriptCard({
    agentChatService: deps.agentChatService,
    logger,
    now,
    stateFor: runtimeFor,
    isDisposed: () => disposed,
  });

  // ---------------------------------------------------------------------------
  // Stages
  // ---------------------------------------------------------------------------

  /** The project's new-lane defaults right now, or null when the lane service has none. */
  const laneDefaults = (): NewLaneDefaultsSnapshot | null => {
    try {
      return deps.laneService.getNewLaneDefaults?.() ?? null;
    } catch (error) {
      logger.warn("chat_launch.lane_defaults_failed", { error: getErrorMessage(error) });
      return null;
    }
  };

  /** Where this launch's new lane starts; null when it works on an existing branch. */
  const launchStart = (record: LaunchRecord): LaneStart | null =>
    record.laneConfig?.mode === "existing"
      ? null
      : record.start ?? laneDefaults()?.defaults.start ?? DEFAULT_LANE_START;

  /**
   * The fetch stage: fetch the branch the lane starts from. `fetched` once it
   * ran, so the lane create does not fetch again; `start` is the ref and the
   * commit it read, so the create does not read them again.
   */
  const runFetchStage = async (record: LaunchRecord): Promise<StartFetchResult> => {
    const notFetched: StartFetchResult = { fetched: false, start: null };
    const stage = stageOf(record, "fetch");
    if (!stage) return notFetched;
    const start = launchStart(record);
    // A start from the main checkout's branch must see a branch switched
    // outside DAEX before it picks what to fetch.
    if (start?.from === "primary" && start.on === "remote") {
      await deps.laneService.syncPrimaryLaneBranch?.().catch((error: unknown) => {
        logger.warn("chat_launch.sync_primary_branch_failed", { error: getErrorMessage(error) });
      });
    }
    const defaults = laneDefaults();
    const branch = start
      ? laneStartSourceBranch(start, { defaultBranch: defaults?.defaultBranch, primaryBranch: defaults?.primaryBranch })
      : "";
    if (!start || start.on !== "remote" || !branch) {
      // Nothing to fetch here; the lane create resolves (or explains) the start itself.
      setStage(record, "fetch", "skipped");
      publish(record);
      return notFetched;
    }
    setStage(record, "fetch", "running");
    publish(record, { persist: false });
    const resolution = await deps.fetchStartBranch({
      branch,
      signal: runtimeFor(record.snapshot.launchId).abort.signal,
      onWaitingForStaleFetch: ({ remoteRef, lastFetchedAtMs }) => {
        if (disposed || record.snapshot.phase === "cancelled") return;
        const current = stageOf(record, "fetch");
        if (!current || current.status !== "running") return;
        current.detail = describeStaleFetchWait(remoteRef, lastFetchedAtMs, now().getTime());
        publish(record, { persist: false });
      },
    });
    assertActive(record);
    if (resolution.fetch === "skipped") {
      setStage(record, "fetch", "skipped");
      publish(record);
      return notFetched;
    }
    const sha = resolution.baseSha;
    // A remote ref that does not resolve must not fail the checkout: the lane
    // create falls back to the local branch and says so.
    const baseRef = sha ? resolution.baseRef : null;
    record.snapshot.baseRef = baseRef;
    const at = sha ? ` at ${sha.slice(0, 7)}` : "";
    if (!baseRef) {
      if (resolution.fetch === "ok") {
        setStage(record, "fetch", "skipped", { detail: `No origin/${branch} on the remote; using local ${branch}` });
      } else {
        const reason = shortFetchError(resolution.fetchError);
        const what = resolution.fetch === "timeout" ? "Fetch timed out" : `Fetch failed${reason ? ` (${reason})` : ""}`;
        setStage(record, "fetch", "warning", { detail: `${what}; using local ${branch}` });
      }
    } else if (resolution.fetch === "failed" || resolution.fetch === "timeout" || resolution.stale) {
      const { detail, warning } = describeUnfetchedBase({ resolution, baseRef, at, nowMs: now().getTime() });
      setStage(record, "fetch", "warning", { detail, error: warning });
    } else {
      setStage(record, "fetch", "done", { detail: `${baseRef}${at}` });
    }
    publish(record);
    return { fetched: true, start: baseRef && sha ? { ref: baseRef, sha } : null };
  };

  const startLaneNaming = (record: LaunchRecord, lane: Pick<LaneSummary, "id" | "name" | "branchRef">): void => {
    const generate = deps.agentChatService.generateAutoLaneIdentity;
    const prompt = record.snapshot.prompt.text.trim();
    if (!generate || !prompt) return;
    record.snapshot.laneNaming = true;
    const launchId = record.snapshot.launchId;
    void generate({
      laneId: lane.id,
      prompt,
      modelId: record.snapshot.modelId ?? record.chat?.create.modelId ?? "",
      ...(record.snapshot.modelId ? { chatModelId: record.snapshot.modelId } : {}),
      ...(record.provider ? { provider: record.provider } : {}),
      fallbackName: lane.name,
      temporaryBranch: lane.branchRef,
      ...(record.snapshot.prompt.attachments.length ? { attachments: record.snapshot.prompt.attachments.slice(0, 8) } : {}),
      // Typed values for the pattern's variables: the naming AI never overwrites them.
      ...(record.laneConfig?.branchVars ? { branchVars: record.laneConfig.branchVars } : {}),
    })
      .then((identity) => {
        const current = records.get(launchId);
        if (!current || current.snapshot.phase === "cancelled") return;
        if (identity.laneRenameOutcome === "renamed" && identity.laneTitle.trim()) {
          current.snapshot.laneName = identity.laneTitle.trim();
        }
        if (identity.branchRef?.trim()) current.snapshot.branchRef = identity.branchRef.trim();
      })
      .catch((error) => {
        logger.warn("chat_launch.lane_naming_failed", { launchId, error: getErrorMessage(error) });
      })
      .finally(() => {
        const current = records.get(launchId);
        if (!current) return;
        current.snapshot.laneNaming = false;
        publish(current);
      });
  };

  /**
   * The lane row a previous checkout of this launch inserted, if any. The row
   * lands before `laneService.create` returns, so ADE restarting in that
   * window leaves a real lane the record does not know about yet.
   */
  const findInterruptedLane = (record: LaunchRecord): ReservedLaneIdentity | null =>
    record.checkoutAttempted ? deps.laneService.findLaneIdentity?.(record.snapshot.laneId) ?? null : null;

  const adoptLane = (record: LaunchRecord, lane: ReservedLaneIdentity): void => {
    record.snapshot.laneCreated = true;
    record.snapshot.laneId = lane.id;
    record.snapshot.laneName = lane.name;
    record.snapshot.branchRef = lane.branchRef;
    record.snapshot.worktreePath = lane.worktreePath ?? null;
    record.snapshot.baseRef ??= lane.baseRef ?? null;
  };

  /** ADE Cloud: the lane's work that wasn't on GitHub comes back before its chat starts. Never fails the launch. */
  const restoreSavedWork = async (record: LaunchRecord, laneId: string, worktreePath: string): Promise<string | null> => {
    if (!deps.projectRoot || !cloudLaneRestoreInstalled()) return null;
    return await restoreCloudLaneWork({ laneId, worktreePath, projectRoot: deps.projectRoot }).catch((error: unknown) => {
      logger.warn("chat_launch.cloud_restore_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      return `${BRAND.NAME} couldn't put back this lane's saved work (${getErrorMessage(error).replace(/[.\s]+$/, "")}). It stays on ${BRAND.CLOUD_NAME}: download it from the lane.`;
    });
  };

  /**
   * What a lane that starts from the main checkout's own branch should say
   * about that checkout: uncommitted files the lane starts without (a `local`
   * start; `uncommitted` copies them), and how far the branch is behind its
   * upstream as last fetched. Warnings only. One local `git status` in the
   * main checkout, no fetch, and only for a `local` or `uncommitted` start
   * from the branch the main checkout has checked out; [] on any failure.
   */
  const mainCheckoutNotes = async (start: LaneStart | null): Promise<string[]> => {
    if (!deps.projectRoot || !start || start.on === "remote") return [];
    const defaults = laneDefaults();
    const branch = laneStartSourceBranch(start, { defaultBranch: defaults?.defaultBranch, primaryBranch: defaults?.primaryBranch });
    if (!branch || defaults?.primaryBranch !== branch) return [];
    const status = await runGit(
      ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "-z"],
      { cwd: deps.projectRoot, timeoutMs: MAIN_CHECKOUT_STATUS_TIMEOUT_MS },
    ).catch((error: unknown) => {
      // The notes are a help, never a reason to stop the launch.
      logger.warn("chat_launch.main_checkout_status_failed", { error: getErrorMessage(error) });
      return null;
    });
    if (!status || status.exitCode !== 0) return [];
    const parsed = parseWorktreeStatusPorcelainV2(status.stdout);
    // A detached HEAD (null) or another branch: nothing to say about this one.
    if (parsed.headBranchRef !== branch) return [];
    return mainCheckoutNoteLines({
      for: "new-lane",
      uncommittedFiles: start.on === "local" ? parsed.changedFileCount : 0,
      behind: parsed.upstreamBehind ?? 0,
      upstream: parsed.upstreamRef ?? null,
      branch,
    });
  };

  const runCheckoutStage = async (record: LaunchRecord, startFetch: StartFetchResult): Promise<void> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    const interrupted = findInterruptedLane(record);
    if (interrupted) {
      adoptLane(record, interrupted);
      // A restart can come after the lane was made and before its saved work came back.
      // The restore is a no-op when the work is here already.
      const restoreNote = interrupted.worktreePath ? await restoreSavedWork(record, interrupted.id, interrupted.worktreePath) : null;
      setStage(record, "checkout", restoreNote ? "warning" : "done", {
        percent: 100,
        detail: "Recovered after restart",
        ...(restoreNote ? { error: restoreNote } : {}),
      });
      publish(record);
      assertActive(record);
      // A user-configured lane keeps the name they chose; only a prompt-derived
      // auto-create lane is AI-renamed.
      if (laneIsAutoNamed(record)) startLaneNaming(record, interrupted);
      return;
    }
    if (record.checkoutAttempted && deps.laneService.cleanupReservedWorktree) {
      // An earlier attempt (failed, or killed by a restart) may have left a
      // worktree at the reserved path; every retry would fail on it.
      await deps.laneService.cleanupReservedWorktree({ laneId: record.snapshot.laneId, name: record.snapshot.laneName });
      assertActive(record);
    }
    record.checkoutAttempted = true;
    setStage(record, "checkout", "running");
    publish(record);
    let totalFiles = 0;
    const onCheckoutProgress = (progress: { percent: number; total: number }) => {
      const stage = stageOf(record, "checkout");
      if (!stage || stage.status !== "running") return;
      if (stage.percent === progress.percent) return;
      stage.percent = progress.percent;
      totalFiles = progress.total;
      publishProgress(record);
    };
    const runtimeOptions: LaneCreateRuntimeOptions = {
      laneId: record.snapshot.laneId,
      signal: runtime.abort.signal,
      onCheckoutProgress,
      onHotSpareOutcome: (outcome) => {
        record.hotSpare = outcome;
      },
    };
    const config = record.laneConfig;
    let lane: LaneSummary;
    let branchNote: string | null = null;
    let mainNotes: Promise<string[]> = Promise.resolve([]);
    if (config?.mode === "primary") {
      record.hotSpare = "off";
      if (!deps.laneService.list) throw new Error("This runtime cannot resolve the primary checkout lane.");
      const lanes = await deps.laneService.list({ includeArchived: false, includeStatus: false });
      const primaryLane = lanes.find((entry) => entry.laneType === "primary");
      if (!primaryLane) throw new Error("Primary checkout lane was not found for this project.");
      record.snapshot.laneId = primaryLane.id;
      lane = primaryLane;
    } else if (config?.mode === "existing") {
      record.hotSpare = "off";
      if (!config.branchRef) throw new Error("Importing a branch needs a branch ref.");
      if (!deps.laneService.importBranch) throw new Error("This runtime cannot import an existing branch.");
      // ADE Cloud: a branch never pushed comes from the lane's backup, and is then not published.
      const madeFromBackup = deps.projectRoot && cloudLaneRestoreInstalled()
        ? await prepareCloudLaneBranch({ laneId: record.snapshot.laneId, branchRef: config.branchRef, projectRoot: deps.projectRoot }).catch((error: unknown) => {
            logger.warn("chat_launch.cloud_branch_prepare_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
            return null;
          })
        : null;
      branchNote = madeFromBackup?.note ?? null;
      lane = await deps.laneService.importBranch(
        {
          branchRef: madeFromBackup?.branch ?? config.branchRef,
          name: record.snapshot.laneName,
          ...(madeFromBackup ? { publishUpstream: false } : {}),
          ...(record.createdBy ? { createdBy: record.createdBy } : {}),
        },
        // Keep the launch's reserved lane id so the chat the client already
        // opened, restart recovery, and cleanup all address the same lane.
        { laneId: record.snapshot.laneId },
      );
    } else {
      const start = launchStart(record);
      // Read beside the checkout; it never fails the launch.
      mainNotes = mainCheckoutNotes(start).catch(() => []);
      lane = await deps.laneService.create(
        {
          name: record.snapshot.laneName,
          // A branch the user typed is kept, even when the lane's name is
          // left to ADE; otherwise a configured lane derives its branch from
          // its name, and an auto-create lane gets a placeholder branch in
          // the project's pattern that is renamed once the lane is named.
          ...(config?.branchName
            ? { branchName: config.branchName }
            : laneIsAutoNamed(record) ? { autoNamedBranch: true } : {}),
          ...(!config?.branchName && config?.branchVars ? { branchVars: config.branchVars } : {}),
          ...(start ? { start } : {}),
          ...(config?.linearIssue ? { linearIssue: config.linearIssue } : {}),
          ...(config?.githubIssue ? { githubIssue: config.githubIssue } : {}),
          ...(config?.jiraIssue ? { jiraIssue: config.jiraIssue } : {}),
          ...(record.createdBy ? { createdBy: record.createdBy } : {}),
        },
        // The fetch stage already fetched the start branch and read its commit.
        startFetch.fetched
          ? { ...runtimeOptions, skipStartFetch: true, ...(startFetch.start ? { fetchedStart: startFetch.start } : {}) }
          : runtimeOptions,
      );
    }
    adoptLane(record, lane);
    if (lane.createdFrom?.startRef) record.snapshot.baseRef = lane.createdFrom.startRef;
    // Where the lane really started, so a caller can tell what its work is on.
    record.snapshot.startSha = lane.createdFrom?.startSha || null;
    const startNotes = [...(lane.createdFrom?.notes ?? []), ...await mainNotes];
    if (startNotes.length) record.snapshot.startNotes = startNotes;
    else delete record.snapshot.startNotes;
    const restoreNote = await restoreSavedWork(record, lane.id, lane.worktreePath);
    // Appearance is a nicety; a color collision must never fail the launch.
    if (config?.color && deps.laneService.updateAppearance) {
      try {
        deps.laneService.updateAppearance({ laneId: lane.id, color: config.color });
      } catch (error) {
        logger.warn("chat_launch.appearance_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      }
    }
    if (runtime.progressTimer) {
      clearTimeout(runtime.progressTimer);
      runtime.progressTimer = null;
    }
    // A lane from a PR's branch is linked to that PR, as a local one is. A
    // failed link is a warning: the lane is there and the person can link it.
    const linkNotes: string[] = [];
    if (config?.mode === "existing" && config.pullRequestUrl && deps.linkPullRequest) {
      try {
        await deps.linkPullRequest({ laneId: lane.id, prUrlOrNumber: config.pullRequestUrl });
      } catch (error) {
        logger.warn("chat_launch.pr_link_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
        linkNotes.push(`${BRAND.NAME} couldn't link the lane to its pull request (${getErrorMessage(error).replace(/[.\s]+$/, "")}). Link it from the lane.`);
      }
    }
    // The start's fallbacks (no local branch, nothing to copy, a copy that
    // failed) finished the checkout another way than asked: say so.
    const notes = [...(lane.createdFrom?.notes ?? []), ...(branchNote ? [branchNote] : []), ...linkNotes, ...(restoreNote ? [restoreNote] : [])];
    setStage(record, "checkout", notes.length ? "warning" : "done", {
      percent: 100,
      detail: totalFiles > 0 ? `${totalFiles.toLocaleString("en-US")} files` : null,
      ...(notes.length ? { error: notes.join(" ") } : {}),
    });
    publish(record);
    // A cancel that raced the checkout's last moments still owns this lane.
    assertActive(record);
    // Keep the user's configured name and its derived branch; only a
    // prompt-derived auto-create lane is AI-renamed.
    if (laneIsAutoNamed(record)) startLaneNaming(record, lane);
  };

  /**
   * An environment that fails after Start now was requested is a warning (the
   * agent runs anyway, like "Start anyway"); decided when the failure lands so
   * no snapshot ever shows a failed setup for a launch whose agent started.
   */
  const environmentFailureStatus = (record: LaunchRecord): ChatLaunchStageStatus =>
    record.startNowRequested ? "warning" : "failed";

  /** One run of the lane's setup: its outcome, or the disk filling up (the stage is still running then). */
  /**
   * A setup command stopped by a signal ADE didn't send, while a launch waits
   * out a grow's restarts: a service stop signals every process at once, so
   * the setup can die a moment before this service hears of the shutdown.
   * True when the shutdown comes within a few seconds; otherwise it was a
   * real stop and the setup fails as itself.
   */
  const shutDownSoon = async (): Promise<boolean> => {
    if (disposed) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const later = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SIGNAL_STOP_SHUTDOWN_WAIT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    await Promise.race([disposedNow, later]);
    if (timer) clearTimeout(timer);
    return disposed;
  };

  const runEnvironmentOnce = async (record: LaunchRecord): Promise<EnvironmentOutcome | SetupShort> => {
    const laneId = record.snapshot.laneId;
    const mark = record.roomMark ?? null;
    const resumes = mark?.kind === "memory" ? 0 : mark?.resumes ?? 0;
    // Kept from here on, also through a later run after the disk grew: the person sees why the computer is bigger.
    const step = mark?.kind === "memory" && !mark.checking ? memoryStep(mark.to) : null;
    setStage(record, "environment", "running", {
      ...(step ? { autoSize: { why: "setup_memory" as const, to: step.to } } : {}),
      detail: step
        ? cloudAutoSizeSentence("setup_memory", step)
        : resumes > 0
          ? `${record.snapshot.templateName ?? "Setup"}: running again after the disk grew (restart ${resumes})`
          : record.snapshot.templateName,
      steps: [],
    });
    // Written down: a restart during this run reads this run, never the grow's "Making room…".
    publish(record);
    const runtime = runtimeFor(record.snapshot.launchId);
    // The run's end past its blocking boundary (detached runs), resolved even
    // when it lands before the detached promise is read.
    let resolveEnded!: (progress: LaneEnvInitProgress) => void;
    const ended = new Promise<LaneEnvInitProgress>((resolve) => { resolveEnded = resolve; });
    const unsubscribe = deps.onEnvironmentEvent((event) => {
      if (event.progress.laneId !== laneId) return;
      if (event.progress.blockingDoneAt) {
        if (runtime.backgroundSetup) runtime.backgroundSetup = event.progress;
        if (event.progress.overallStatus === "completed" || event.progress.overallStatus === "failed") resolveEnded(event.progress);
      }
      const stage = stageOf(record, "environment");
      if (!stage || stage.status !== "running") return;
      stage.steps = event.progress.steps.map((step) => ({ ...step }));
      publish(record, { persist: false });
    });
    try {
      // A lane launch starts no agent, so nothing could go on early.
      const detach = record.snapshot.kind !== "lane";
      let progress = await deps.runEnvironment({ laneId, templateId: record.templateId, signal: runtime.abort.signal, ...(detach ? { background: "detach" as const } : {}) });
      if (record.snapshot.phase === "cancelled") return "failed";
      if (progress.overallStatus === "running" && progress.backgroundStatus === "running") {
        progress = await runBackgroundSetup(record, progress, ended);
        // Cancel may land while the background steps run (the type narrowed before it).
        if ((record.snapshot.phase as string) === "cancelled") return "failed";
        // Stopped waiting without an end (an abort): never record the setup as done.
        if (progress.overallStatus === "running") return "failed";
      }
      if (progress.steps.length === 0) {
        record.snapshot.stages = record.snapshot.stages.filter((stage) => stage.id !== "environment");
        publish(record);
        return "empty";
      }
      if (progress.overallStatus === "failed") {
        const failedStep = progress.steps.find((step) => step.status === "failed");
        if (failedStep?.stoppedBySignal && record.roomMark && await shutDownSoon()) {
          // The service stop that is restarting the brain stopped the setup too:
          // left running, with its mark, for the next start to resume.
          logger.info("chat_launch.environment_stopped_for_restart", { launchId: record.snapshot.launchId });
          return "failed";
        }
        // Cancel may land during that wait (the type narrowed before it).
        if ((record.snapshot.phase as string) === "cancelled") return "failed";
        const steps = progress.steps.map((step) => ({ ...step }));
        if (failedStep?.error && isDiskFullText(failedStep.error)) return { short: "disk", steps, error: failedStep.error };
        if (failedStep?.error && isLaneSetupOutOfMemoryText(failedStep.error)) return { short: "memory", steps, error: failedStep.error };
        const message = failedStep ? `${failedStep.label}: ${failedStep.error ?? "failed"}` : "Lane environment setup failed.";
        setStage(record, "environment", environmentFailureStatus(record), {
          steps,
          error: message,
          ...(record.startNowRequested ? { detail: message } : {}),
        });
        publish(record);
        return "failed";
      }
      setStage(record, "environment", "done", { steps: progress.steps.map((step) => ({ ...step })) });
      publish(record);
      return "ok";
    } catch (error) {
      if (record.snapshot.phase === "cancelled") return "failed";
      const message = getErrorMessage(error);
      if (isDiskFullText(message)) return { short: "disk", steps: stageOf(record, "environment")?.steps ?? [], error: message };
      setStage(record, "environment", environmentFailureStatus(record), {
        error: message,
        ...(record.startNowRequested ? { detail: message } : {}),
      });
      publish(record);
      return "failed";
    } finally {
      unsubscribe();
    }
  };

  /**
   * The blocking steps ran and background steps go on: the agent starts now
   * (as Start now would), the stage keeps running with the background steps,
   * and this resolves with the run's end. A background failure then lands as
   * a warning, and the agent hears about it once.
   */
  const runBackgroundSetup = async (
    record: LaunchRecord,
    progress: LaneEnvInitProgress,
    ended: Promise<LaneEnvInitProgress>,
  ): Promise<LaneEnvInitProgress> => {
    const launchId = record.snapshot.launchId;
    const runtime = runtimeFor(launchId);
    runtime.backgroundSetup = progress;
    const stage = stageOf(record, "environment");
    const background = progress.steps.filter((step) => step.phase === "background").length;
    if (stage) {
      stage.steps = progress.steps.map((step) => ({ ...step }));
      stage.detail = `${record.snapshot.templateName ?? "Setup"}: ${background} step(s) continue in the background`;
    }
    logger.info("chat_launch.environment_background", { launchId, backgroundSteps: background });
    // Start now's path: the agent starts, failures read as warnings, and no
    // disk grow restarts the computer under the running agent.
    if (record.backgroundSetup !== "start_now") record.backgroundSetup = "steps";
    record.startNowRequested = true;
    publish(record);
    runtime.startNow?.();
    // A cancel stops waiting (its abort kills the commands; the run's end may never be heard).
    const signal = runtime.abort.signal;
    let onAbort!: () => void;
    const aborted = new Promise<LaneEnvInitProgress>((resolve) => {
      onAbort = () => resolve(runtime.backgroundSetup ?? progress);
    });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      const final = await Promise.race([ended, aborted]);
      if (final.overallStatus === "failed") {
        // A service stop (a brain restart) signals every process at once: not the template's failure.
        const failedStep = final.steps.find((step) => step.status === "failed");
        if (!(failedStep?.stoppedBySignal && await shutDownSoon())) void noticeBackgroundFailure(record, final);
      }
      return final;
    } finally {
      signal.removeEventListener("abort", onAbort);
      runtime.backgroundSetup = null;
    }
  };

  /** Tell a running chat agent its lane's background setup failed: once, and never for a cancelled launch. */
  const noticeBackgroundFailure = async (record: LaunchRecord, progress: LaneEnvInitProgress): Promise<void> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    const snapshot = record.snapshot;
    if (runtime.backgroundFailureNoticed || snapshot.phase === "cancelled" || disposed) return;
    if (snapshot.kind !== "chat") return;
    if (!record.messageSent) {
      // Not started yet: its first turn carries the failure instead (`withLaneSetupNotice`).
      runtime.backgroundFailure = progress;
      return;
    }
    if (!snapshot.sessionId) return;
    const notice = buildLaneSetupFailureNotice(progress);
    if (!notice) return;
    runtime.backgroundFailureNoticed = true;
    try {
      // Steered into a running turn at its next boundary, or the next turn.
      await deps.agentChatService.sendMessage(
        { sessionId: snapshot.sessionId, text: notice.text, displayText: notice.displayText },
        { awaitDispatch: false, routeActiveToSteer: true },
      );
      logger.info("chat_launch.background_failure_noticed", { launchId: snapshot.launchId });
    } catch (error) {
      // Not heard: nothing may claim the agent was told.
      runtime.backgroundFailureNoticed = false;
      logger.warn("chat_launch.background_failure_notice_failed", { launchId: snapshot.launchId, error: getErrorMessage(error) });
    }
  };

  /**
   * The setup filled the disk. A host that can make room keeps the stage
   * running while it does: true when setup should run again now. The record
   * says so on disk before the host grows anything (the host frees a reserve
   * for it first), so the restart an ADE Cloud disk grow brings goes on by
   * itself after it instead of reading as interrupted; a mark that can't be
   * written means no grow. Otherwise the sentence the stage fails with.
   */
  const waitForRoom = async (record: LaunchRecord, full: SetupShort): Promise<true | string> => {
    const host = deps.environmentDisk;
    // Started anyway: the agent already runs, so nothing restarts under it.
    if (!host || record.startNowRequested) return full.error;
    const launchId = record.snapshot.launchId;
    const memory = full.short === "memory";
    let step: CloudAutoSizeStep | null = null;
    if (memory) {
      // A host that can't move the computer up (not ADE Cloud, an older brain): the guard's sentence.
      if (!host.outOfMemory || !host.moreMemory) return full.error;
      const verdict = host.outOfMemory({ launchId, error: full.error });
      if (!verdict.upsize) return verdict.error;
      step = memoryStep(verdict.to);
    } else {
      const verdict = host.diskFull({ launchId, error: full.error });
      if (!verdict.grow) return verdict.error;
    }
    const runtime = runtimeFor(launchId);
    const signal = runtime.abort.signal;
    // A new grow, a new mark: its own clock and restart count (a regrow during a
    // rerun never spends the last grow's resumes; the grow cap bounds the grows).
    const previousMark = record.roomMark ?? null;
    record.roomMark = { at: nowIso(), resumes: 0, ...(step ? { kind: "memory" as const, to: step.to, checking: true as const } : {}) };
    setStage(record, "environment", "running", {
      // Not "moving" yet: the server may keep the size (it was picked), and says so.
      detail: step ? cloudAutoSizeSentence("checking", step) : "The disk filled up during setup. Making room…",
      steps: full.steps,
    });
    if (!store.persist(record)) {
      record.roomMark = previousMark;
      logger.warn("chat_launch.environment_room_mark_failed", { launchId });
      return LANE_SETUP_NO_ROOM_TO_SAVE_ERROR;
    }
    publish(record, { persist: false });
    runtime.growInFlight = true;
    /** The move is asked for: a restart from here on is most likely its own. Written down by the publish that follows. */
    const moveAsked = (): void => {
      if (record.roomMark) delete record.roomMark.checking;
    };
    let room: ChatLaunchEnvironmentRoom | null = null;
    try {
      room = await (memory ? host.moreMemory! : host.makeRoom)({
        launchId,
        laneId: record.snapshot.laneId,
        signal,
        // Said (and written down) as the grow is asked for: the restart often comes before its answer.
        onAsking: (detail) => {
          const stage = stageOf(record, "environment");
          if (!stage || stage.status !== "running") return;
          stage.detail = detail;
          moveAsked();
          publish(record);
        },
      });
      if (room?.state === "growing") {
        const stage = stageOf(record, "environment");
        if (stage) stage.detail = room.detail;
        moveAsked();
        publish(record);
        logger.info("chat_launch.environment_making_room", { launchId, kind: memory ? "memory" : "disk" });
        if (await room.ready.catch(() => false)) return true;
        return memory
          ? `${BRAND.NAME} asked to move this computer to a bigger size, but it didn't change in time. Retry to set up again.`
          : `${BRAND.NAME} asked for a bigger disk, but it didn't grow in time. Retry to set up again.`;
      }
    } catch (error) {
      logger.warn("chat_launch.environment_room_failed", { launchId, error: getErrorMessage(error) });
    } finally {
      runtime.growInFlight = false;
    }
    return room?.state === "refused" ? room.error : full.error;
  };

  /**
   * The launch no longer resumes after a restart: its environment stage
   * settled, or it was cancelled or retried. Written down at once; a write
   * that fails is said in the log (the next publish writes it again).
   */
  const clearRoomMark = (record: LaunchRecord, why: string): void => {
    // Shutting down (the grow's own restart aborts the run on the way out): the
    // mark is what the next start resumes from, so it stays.
    if (!record.roomMark || disposed) return;
    record.roomMark = null;
    if (!store.persist(record)) logger.warn("chat_launch.room_mark_clear_failed", { launchId: record.snapshot.launchId, why });
  };

  /** Resolves when the environment settles (ok or failed); never throws. Its room mark goes then. */
  const runEnvironmentStage = async (record: LaunchRecord): Promise<EnvironmentOutcome> => {
    try {
      return await runEnvironmentRuns(record);
    } finally {
      clearRoomMark(record, "environment_settled");
    }
  };

  const runEnvironmentRuns = async (record: LaunchRecord): Promise<EnvironmentOutcome> => {
    const launchId = record.snapshot.launchId;
    const host = deps.environmentDisk;
    for (;;) {
      host?.setupStarting({ launchId });
      let room: true | string;
      let full: SetupShort;
      try {
        const outcome = await runEnvironmentOnce(record);
        if (typeof outcome === "string") return outcome;
        full = outcome;
        room = await waitForRoom(record, outcome);
      } finally {
        host?.setupEnded({ launchId });
      }
      if (record.snapshot.phase === "cancelled") return "failed";
      // Start now pressed while the disk grew: held through the grow, it goes now
      // (setup runs again, or the grow was refused and the stage fails as a warning).
      if (record.startNowRequested) runtimeFor(launchId).startNow?.();
      if (room === true) continue;
      setStage(record, "environment", environmentFailureStatus(record), {
        steps: full.steps,
        error: room,
        detail: record.startNowRequested ? room : record.snapshot.templateName,
      });
      publish(record);
      return "failed";
    }
  };

  /** One environment run per launch, however often the pipeline re-enters (Start now, then Retry). */
  const ensureEnvironment = (record: LaunchRecord): Promise<EnvironmentOutcome> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    if (!runtime.environment) {
      const run = runEnvironmentStage(record);
      runtime.environment = run;
      void run.finally(() => {
        if (runtime.environment === run) runtime.environment = null;
      });
    }
    return runtime.environment;
  };

  const queuedDelivery = createQueuedMessageDelivery({
    logger,
    sendMessage: async (args, options, kind) => {
      if (kind !== "cli") return deps.agentChatService.sendMessage(args, options);
      if (!deps.agentChatService.typeIntoAgentCliWhenFree) throw new Error("CLI sessions are unavailable.");
      const files = args.attachments?.map((file) => file.type === "image-url" ? file.url : file.path) ?? [];
      const result = await deps.agentChatService.typeIntoAgentCliWhenFree({
        sessionId: args.sessionId,
        text: [...files, args.text].filter(Boolean).join("\n"),
        holdUntilFree: true,
        clientMessageId: args.clientSendId?.slice(0, 128),
      });
      if (result.outcome !== "delivered" && result.outcome !== "held") throw new Error("The CLI could not take this message.");
    },
    stateFor: runtimeFor,
    publish: (record) => publish(record),
    isDisposed: () => disposed,
  });
  const sendChatMessage = queuedDelivery.send;
  const deliverQueuedMessages = queuedDelivery.deliver;

  const openingMessageLanded = async (sessionId: string): Promise<boolean> => {
    try {
      const transcript = await deps.agentChatService.getChatTranscript?.({ sessionId, limit: 20 });
      // A user row alone proves nothing: providers persist it before they
      // dispatch. An assistant reply means the provider took the prompt.
      return transcript?.entries.some((entry) => entry.role === "assistant") ?? false;
    } catch {
      return false;
    }
  };

  /** A failed chat launch whose chat exists but whose agent never started through it. */
  const isStrandedChatLaunch = (record: LaunchRecord): boolean =>
    record.snapshot.kind === "chat"
    && record.snapshot.phase === "failed"
    && !record.snapshot.agentStarted
    && record.snapshot.sessionCreated
    && Boolean(record.snapshot.sessionId);

  /**
   * The agent stage failed (a sign-in hiccup, say), then a plain send to the
   * chat started the agent anyway. The launch is done: mark it so. Left
   * failed, it shows "Setup failed" and keeps catching the chat's sends in a
   * queue that only a started launch delivers, so they never arrive.
   */
  const adoptStartedChat = (record: LaunchRecord): void => {
    if (!isStrandedChatLaunch(record)) return;
    record.messageSent = true;
    record.snapshot.agentStarted = true;
    record.snapshot.error = null;
    setStage(record, "agent", "done", { error: null });
    record.snapshot.phase = "completed";
    record.snapshot.endedAt = nowIso();
    logger.info("chat_launch.adopted_started_chat", {
      launchId: record.snapshot.launchId,
      queued: record.snapshot.queuedMessages.length,
    });
    publish(record);
    void deliverQueuedMessages(record);
  };

  /** Adopt the chat if its agent has replied (see `openingMessageLanded`). */
  const adoptIfChatStarted = async (record: LaunchRecord): Promise<void> => {
    if (!isStrandedChatLaunch(record)) return;
    if (await openingMessageLanded(record.snapshot.sessionId!)) adoptStartedChat(record);
  };

  /** The issue a launch's lane is for, whichever tracker it came from. */
  const launchIssue = (record: LaunchRecord): unknown =>
    record.laneConfig?.linearIssue ?? record.laneConfig?.githubIssue ?? record.laneConfig?.jiraIssue ?? null;

  /**
   * The project's branch-variable plan for any newly created branch without an
   * explicit `branchName` (whether auto-named or named via More options), or
   * null (no lane made here, an existing branch, a typed branch, no pattern
   * variables, or the defaults can't be read).
   */
  const launchBranchVarsPlan = (record: LaunchRecord): BranchVarsPlan | null => {
    if (!record.snapshot.laneCreated || record.laneConfig?.mode === "existing" || record.laneConfig?.branchName) return null;
    const defaults = deps.laneService.getNewLaneDefaults?.()?.defaults;
    if (!defaults) return null;
    return planBranchVars({
      pattern: defaults.branchPattern,
      vars: defaults.branchVars,
      issue: launchIssue(record),
      explicitValues: record.laneConfig?.branchVars ?? null,
    });
  };

  /**
   * The opening message with the branch-naming first step in front, when the
   * project's branch pattern has a variable only the lane's agent can look up
   * with its tools (`needsTools`). The person still sees only their prompt.
   * Every chat provider gets it the same way: it is part of the first user
   * turn. A CLI launch has no DAEX-written first turn, so it keeps the
   * deterministic and typed values (see the `cli` branch of the agent stage).
   */
  const withBranchNamingDirective = <T extends Pick<AgentChatSendArgs, "text" | "displayText">>(record: LaunchRecord, message: T): T => {
    try {
      const plan = launchBranchVarsPlan(record);
      if (!plan?.toolVars.length) return message;
      const directive = buildBranchNamingDirective({
        laneId: record.snapshot.laneId,
        laneName: record.snapshot.laneName,
        plan,
        fallback: deps.laneService.getNewLaneDefaults?.()?.defaults.branchFallback,
        issue: launchIssue(record),
      });
      return { ...message, text: `${directive}\n\n${message.text}`, displayText: message.displayText ?? message.text };
    } catch (error) {
      logger.warn("chat_launch.branch_naming_directive_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      return message;
    }
  };

  /**
   * The opening message with a hidden lane-setup block in front, when the
   * agent starts while the lane's background setup steps still run (or one
   * already failed). Modelled on the branch-naming directive: part of the
   * first user turn, the person still sees only their prompt.
   */
  const withLaneSetupNotice = <T extends Pick<AgentChatSendArgs, "text" | "displayText">>(record: LaunchRecord, message: T): T => {
    try {
      const runtime = runtimeFor(record.snapshot.launchId);
      const progress = runtime.backgroundSetup ?? runtime.backgroundFailure;
      if (!progress || runtime.backgroundFailureNoticed) return message;
      const notice = buildLaneSetupNotice(progress);
      if (!notice) return message;
      if (progress.steps.some((step) => step.phase === "background" && step.status === "failed")) runtime.backgroundFailureNoticed = true;
      return { ...message, text: `${notice}\n\n${message.text}`, displayText: message.displayText ?? message.text };
    } catch (error) {
      logger.warn("chat_launch.lane_setup_notice_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      return message;
    }
  };

  /** A CLI launch whose pattern has tool-only variables: say why no agent looks them up. */
  const noteCliBranchNamingSkipped = (record: LaunchRecord): void => {
    try {
      const plan = launchBranchVarsPlan(record);
      if (!plan?.toolVars.length) return;
      logger.info("chat_launch.cli_branch_naming_skipped", {
        launchId: record.snapshot.launchId,
        laneId: record.snapshot.laneId,
        toolVars: plan.toolVars,
        reason: "CLI launches get no <daex-branch-naming> first turn; the branch keeps its deterministic and typed values.",
      });
    } catch (error) {
      logger.debug("chat_launch.cli_branch_naming_check_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
    }
  };

  const runCliAgentStage = async (record: LaunchRecord, recovery?: CloudCliSignInClaim): Promise<void> => {
    const { provider, snapshot, cli } = record;
    const pty = deps.ptyService;
    if (!pty || !isLaunchProfile(provider) || provider === "shell") throw new Error("Choose a CLI provider.");
    assertCliModelAllowed(snapshot.modelId, cli?.model);
    if (!cli?.presetId && cli?.credentialId === "default" && !isCloudKeyVersion(cli.cloudKeyVersion)
      && (provider === "claude" || provider === "codex") && snapshot.stages.some(stage => stage.id === "computer")) {
      throw new Error("Start a new CLI session to confirm the selected Cloud key.");
    }
    noteCliBranchNamingSkipped(record);
    setStage(record, "agent", "running");
    publish(record, { requireSaved: Boolean(recovery) });
    const runtime = runtimeFor(snapshot.launchId);
    if (recovery) {
      // Never let the usual bounded first-message wait authorize a recovery.
      await runtime.serverAnswered!();
      assertActive(record);
      await recovery.verify();
      assertRetainedLane(record);
    } else if (runtime.serverAnswered) await Promise.race([
      runtime.serverAnswered(),
      delay(FIRST_MESSAGE_HOLD_MS),
      new Promise((resolve) => runtime.abort.signal.addEventListener("abort", resolve, { once: true })),
    ]);
    assertActive(record);
    const files = snapshot.prompt.attachments.map((file) => file.type === "image-url" ? file.url : file.path);
    const initialPrompt = [files.length ? "Attached files and images:\n" + files.join("\n") : "", snapshot.prompt.text]
      .filter(Boolean).join("\n\n");
    const { orchestrationParentSessionId, spawnKind, workGroup, childReportMode: _reportMode, noParent: _noParent, ...controls } = cli ?? {};
    const result = await pty.create({
      sessionId: snapshot.launchId,
      allowNewSessionId: true,
      chatSessionId: snapshot.launchId,
      ...(orchestrationParentSessionId ? {
        spawnLineage: { parentChatSessionId: orchestrationParentSessionId, spawnKind: spawnKind ?? "subagent" },
      } : {}),
      ...(workGroup ? { workGroup } : {}),
      laneId: snapshot.laneId,
      title: snapshot.title,
      tracked: true,
      cols: 120,
      rows: 36,
      toolType: LAUNCH_PROFILE_TOOL_TYPE[provider],
      ...(stageOf(record, "environment")?.status === "running" ? { env: { DAEX_LANE_SETUP: "running" } } : {}),
      ...(record.laneConfig?.linearIssue ? { linearIssues: [record.laneConfig.linearIssue] } : {}),
      runtimeCliLaunch: { permissionMode: "default", ...controls, provider, model: cli?.model ?? snapshot.modelId, initialPrompt,
        ...(recovery ? { instanceId: recovery.providerInstanceId } : {}) },
    }, record.openingSubmit ? { openingSubmit: record.openingSubmit } : undefined);
    if (recovery && result.sessionId !== snapshot.launchId) {
      await pty.dispose({ sessionId: result.sessionId, ptyId: result.ptyId });
      throw new Error("The CLI returned a different session. The opening will not be sent again.");
    }
    if (runtime.abort.signal.aborted) {
      await pty.dispose({ sessionId: result.sessionId, ptyId: result.ptyId });
      throw new LaunchCancelledError();
    }
    snapshot.sessionId = result.sessionId;
    snapshot.agentStarted = snapshot.sessionCreated = true;
    record.messageSent = true;
    setStage(record, "agent", "done");
    publish(record);
    await deliverQueuedMessages(record);
  };

  const runChatAgentStage = async (record: LaunchRecord): Promise<void> => {
    const chat = record.chat;
    if (!chat) throw new Error("Chat launch is missing its chat arguments.");
    // A host restart can lose the in-memory readiness hook. Never recover
    // a Cloud opening message against an unversioned default key.
    const { cloudKeyVersion, credentialId, presetId, provider } = chat.create;
    if (!record.messageSent && !presetId && credentialId === "default" && !isCloudKeyVersion(cloudKeyVersion)
      && (provider === "claude" || provider === "codex" || provider === "antigravity" || provider === "grok")
      && record.snapshot.stages.some(stage => stage.id === "computer")) {
      throw new Error("Start a new launch to confirm the selected Cloud key.");
    }
    setStage(record, "agent", "running");
    publish(record, { persist: false });
    const sessionId = record.snapshot.launchId;
    // Asked while the chat is made. A cancel ends the wait at once.
    const { serverAnswered, abort } = runtimeFor(sessionId);
    const answered = serverAnswered && !record.messageSent && Promise.race([
      serverAnswered(),
      delay(FIRST_MESSAGE_HOLD_MS),
      new Promise((resolve) => abort.signal.addEventListener("abort", resolve, { once: true })),
    ]);
    const resumingSession = record.snapshot.sessionCreated;
    if (!record.snapshot.sessionCreated) {
      await deps.agentChatService.createSession({
        ...chat.create,
        laneId: record.snapshot.laneId,
        sessionId,
      });
      record.snapshot.sessionCreated = true;
      record.snapshot.sessionId = sessionId;
      publish(record);
    }
    assertActive(record);
    if (!record.messageSent && resumingSession) {
      // A restart (or a send that failed after it reached the provider) lost
      // the "sent" mark. The chat exists only for this launch, so a reply in
      // it answers the opening prompt: never send that twice.
      const landed = await openingMessageLanded(sessionId);
      assertActive(record);
      if (landed) record.messageSent = true;
    }
    if (answered) {
      await answered;
      assertActive(record);
    }
    if (!record.messageSent) {
      transcriptCard.arm(record);
      await deps.agentChatService.sendMessage({
        ...withLaneSetupNotice(record, withBranchNamingDirective(record, chat.message)),
        sessionId,
        ...(cloudKeyVersion !== undefined ? { cloudKeyVersion } : {}),
      });
      record.messageSent = true;
      // A background step that failed while the opening message was on its way.
      const missed = runtimeFor(record.snapshot.launchId).backgroundFailure;
      if (missed) void noticeBackgroundFailure(record, missed);
    }
    record.snapshot.agentStarted = true;
    setStage(record, "agent", "done");
    publish(record);
    await deliverQueuedMessages(record);
  };

  /** Complete the launch once the agent runs and no stage is still open. Returns whether it did. */
  const finishIfSettled = (record: LaunchRecord): boolean => {
    const snapshot = record.snapshot;
    // A lane launch starts nothing: it is done once its stages are.
    if (snapshot.phase !== "running" || (!snapshot.agentStarted && snapshot.kind !== "lane")) return false;
    if (snapshot.stages.some((stage) => stage.status === "pending" || stage.status === "running")) return false;
    snapshot.phase = "completed";
    snapshot.endedAt = nowIso();
    publish(record);
    return true;
  };

  /**
   * The pipeline. Re-entrant by design: every stage checks what already
   * happened, so Retry simply runs it again from the first unfinished stage.
   */
  const runPipelineOnce = async (record: LaunchRecord): Promise<void> => {
    const launchId = record.snapshot.launchId;
    const runtime = runtimeFor(launchId);
    let activeStage: ChatLaunchStageId = "fetch";
    try {
      record.snapshot.phase = "running";
      record.snapshot.error = null;
      if (!record.snapshot.laneCreated) {
        activeStage = "fetch";
        // A fresh cloud clone fetched the start branch seconds ago: the lane create resolves it without a second fetch.
        const startFetch: StartFetchResult = record.startFetched === true ? { fetched: true, start: null } : await runFetchStage(record);
        // Only the first attempt: a Retry later has no fresh clone behind it, so its lane create fetches.
        record.startFetched = false;
        assertActive(record);
        activeStage = "checkout";
        await runCheckoutStage(record, startFetch);
      }
      assertActive(record);

      const environment = stageOf(record, "environment");
      let environmentDone: Promise<EnvironmentOutcome> | null = null;
      if (environment && (environment.status === "pending" || environment.status === "running")) {
        activeStage = "environment";
        environmentDone = ensureEnvironment(record);
        const startNow = new Promise<"start-now">((resolve) => {
          runtime.startNow = () => resolve("start-now");
          if (record.startNowRequested) resolve("start-now");
        });
        const first = await Promise.race([environmentDone, startNow]);
        runtime.startNow = null;
        assertActive(record);
        // The agent starts while setup still runs: a restart from here would rerun
        // setup under it, so it reads as interrupted instead of resuming.
        if (first === "start-now") clearRoomMark(record, "start_now");
        if (first === "failed") {
          record.snapshot.phase = "failed";
          record.snapshot.error = stageOf(record, "environment")?.error ?? "Lane environment setup failed.";
          publish(record);
          return;
        }
      }

      activeStage = "agent";
      if (runtime.beforeAgent) {
        let ready: ChatLaunchArgs;
        try {
          ready = await runtime.beforeAgent(runtime.abort.signal);
        } catch (error) {
          assertActive(record);
          // No agent ran. Keep its row pending so a sign-in timeout cannot
          // look like an agent that already received the opening message.
          record.snapshot.phase = "failed";
          record.snapshot.error = getErrorMessage(error);
          publish(record);
          return;
        }
        assertActive(record);
        runtime.beforeAgent = undefined;
        record.provider = ready.provider ?? record.provider;
        record.snapshot.modelId = ready.modelId ?? record.snapshot.modelId;
        // A key saved during sign-in can change the route without changing the model.
        if (ready.chat && (ready.chat.create.provider !== record.chat?.create.provider
          || ready.chat.create.modelId !== record.chat?.create.modelId
          || ready.chat.create.credentialId !== record.chat?.create.credentialId
          || ready.chat.create.cloudKeyVersion !== record.chat?.create.cloudKeyVersion
          || ready.chat.create.presetId !== record.chat?.create.presetId
          || ready.chat.create.instanceId !== record.chat?.create.instanceId)) {
          record.chat = ready.chat;
          publish(record);
        }
        if (ready.cli) record.cli = ready.cli;
      }
      if (record.snapshot.kind === "chat") {
        await runChatAgentStage(record);
      } else if (record.snapshot.kind === "cli" && !record.snapshot.agentStarted) {
        await runCliAgentStage(record);
      }

      if (environmentDone) {
        // Started early (Start now): the environment keeps running and its
        // outcome still lands on the card, but it no longer gates anything.
        void environmentDone.then((outcome) => {
          const current = records.get(launchId);
          if (!current || current.snapshot.phase === "cancelled") return;
          if (outcome === "failed") current.snapshot.error = stageOf(current, "environment")?.error ?? null;
          if (!finishIfSettled(current) && outcome === "failed") publish(current);
        });
      }
      finishIfSettled(record);
    } catch (error) {
      if (error instanceof LaunchCancelledError || record.snapshot.phase === "cancelled") return;
      const message = getErrorMessage(error);
      if (!disposed) reportLaunchFailure(error, activeStage, record.snapshot.kind);
      logger.warn("chat_launch.stage_failed", { launchId, stage: activeStage, error: message });
      failLaunch(record, activeStage, message);
    }
  };

  const runPipeline = (record: LaunchRecord): Promise<void> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.pipeline) return runtime.pipeline;
    const run = runPipelineOnce(record);
    runtime.pipeline = run;
    void run.finally(() => {
      if (runtime.pipeline === run) runtime.pipeline = null;
      if (record.snapshot.laneCreated) {
        settleLaneWaiters(record.snapshot.launchId, true);
      } else if (record.snapshot.phase === "failed" || isChatLaunchTerminal(record.snapshot.phase)) {
        settleLaneWaiters(record.snapshot.launchId, hasRetainedLane(record));
      }
    });
    return run;
  };

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  const start = async (args: ChatLaunchArgs, beforeAgent?: LaunchRuntime["beforeAgent"], openingSubmit?: CliOpeningSubmit): Promise<ChatLaunchSnapshot> => {
    if (disposed) throw new Error("Chat launch service is shutting down.");
    const launchId = requireLaunchId(args?.launchId);
    const existing = records.get(launchId);
    if (existing) return cloneSnapshot(existing.snapshot);
    // Every launch makes a lane. A cloud computer that already holds one says
    // so now, to the caller, instead of at the checkout stage. A launch whose
    // reserved lane row already exists is a retry, not a new lane.
    const reservedLaneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
    if (!(reservedLaneId && deps.laneService.findLaneIdentity?.(reservedLaneId))) {
      deps.laneService.assertRoomForNewLane?.();
    }

    const kind = chatLaunchKindOf(args.kind);
    if (kind === "cli") assertCliModelAllowed(args.modelId, args.cli?.model);
    let chat: ChatLaunchChatArgs | null = null;
    if (kind === "chat") {
      // Untrusted payloads were already parsed by `parseChatLaunchArgs` (chatLaunchArgs.ts).
      if (!args.chat) throw new Error("A chat launch needs its chat create and message arguments.");
      chat = args.chat;
      if (deps.resolveChatCreate) chat = { ...chat, create: await deps.resolveChatCreate(chat.create) };
      // Idempotent even across the model lookup above.
      const raced = records.get(launchId);
      if (raced) return cloneSnapshot(raced.snapshot);
    }
    const laneId = args.laneId?.trim() ? requireNormalizedUuid(args.laneId, "laneId must be a UUID.") : randomUUID();
    const prompt = String(args.prompt ?? "");
    const laneName = args.laneName?.trim()
      || deriveDeterministicLaneTitleFromPrompt(prompt)
      || deriveDeterministicLaneNameFromPrompt(prompt, { genericSuffix: autoLaneGenericSuffix(now()) });
    const laneConfig = args.laneConfig ?? null;
    // Fixed now, so the stages shown and the lane created agree even if the
    // project's defaults change mid-launch.
    const start = chatLaunchLaneStart(laneConfig, laneDefaults()?.defaults.start ?? DEFAULT_LANE_START);
    // A fresh cloud clone fetched the remote start branch seconds ago: no second fetch.
    const startFetched = start?.on === "remote" && args.startFetched === true;
    // No template asked for: the project's default template (its new-lane defaults).
    const environment = deps.planEnvironment(laneConfig?.templateId ?? null);
    // An ADE Cloud launch's desktop stages: shown first and never run here.
    // Re-checked even after the parser, because in-process callers skip it.
    const priorStages = normalizeChatLaunchPriorStages(args.priorStages);
    const snapshot = createChatLaunchSnapshot({
      launch: { ...args, launchId, kind, ...(chat ? { chat } : {}) },
      laneId,
      laneName,
      includeFetch: start?.on === "remote" && !startFetched,
      includeEnvironment: environment.hasEnvironment,
      ...(priorStages.length ? { priorStages } : {}),
      templateName: environment.templateName,
      nowIso: nowIso(),
    });
    const record: LaunchRecord = {
      snapshot,
      chat,
      cli: args.cli,
      ...(kind === "cli" && openingSubmit ? { openingSubmit } : {}),
      start,
      laneConfig,
      provider: args.provider ?? chat?.create.provider ?? null,
      createdBy: args.createdBy ?? null,
      templateId: environment.templateId,
      startFetched,
      messageSent: false,
      startNowRequested: false,
      checkoutAttempted: false,
      roomMark: null,
    };
    records.set(launchId, record);
    if (typeof beforeAgent === "function") runtimeFor(launchId).beforeAgent = beforeAgent;
    publish(record);
    logger.info("chat_launch.started", {
      launchId,
      kind,
      laneId,
      stages: snapshot.stages.map((stage) => stage.id),
      ...(priorStages.length ? { priorStages: priorStages.length } : {}),
    });
    void runPipeline(record);
    return cloneSnapshot(record.snapshot);
  };

  const get = (args: ChatLaunchIdArgs): ChatLaunchSnapshot | null => {
    const record = records.get(requireLaunchId(args?.launchId));
    return record ? cloneSnapshot(record.snapshot) : null;
  };

  const list = (): ChatLaunchSnapshot[] =>
    [...records.values()]
      .map((record) => cloneSnapshot(record.snapshot))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));

  /**
   * Delete whatever a cancelled launch created. Flags flip only once their
   * deletion succeeded. `final` is false for the pass that runs while the
   * launch's own checkout may still be writing the lane: a failure there is
   * expected (the lane is still being made) and the pass after the pipeline
   * settles tries again, so only a final failure is an error.
   */
  const cleanupCancelled = async (record: LaunchRecord, opts: { final: boolean; keepLane: boolean }): Promise<string[]> => {
    const failures: string[] = [];
    // Closed kinds for the log: the failure text holds paths and branch names.
    const failureKinds: string[] = [];
    // A failure its throw site marked as an answer (a lane with a file Windows
    // reserves, a folder not answering) is the person's to fix: it is shown
    // on the launch, and logged as a warning, not as an ADE failure.
    let unexpectedFailure = false;
    const noteFailure = (what: "chat" | "lane", error: unknown) => {
      failures.push(`${what}: ${getErrorMessage(error)}`);
      failureKinds.push(`${what}:${cancelCleanupFailureKind(error)}`);
      if (!expectedErrorKind(error)) unexpectedFailure = true;
    };
    const sessionId = record.snapshot.sessionId;
    if (record.snapshot.sessionCreated && sessionId && !opts.keepLane) {
      try {
        await deps.agentChatService.deleteSession({ sessionId });
        record.snapshot.sessionCreated = false;
      } catch (error) {
        noteFailure("chat", error);
      }
    }
    // A lane whose create inserted its row but never returned (restart
    // mid-checkout) is this launch's too, even though laneCreated is false.
    if (record.snapshot.laneCreated ? !opts.keepLane : findInterruptedLane(record)) {
      // An existing-branch lane adopted a branch the user already had.
      // Deleting the lane row is this launch's to do; deleting that branch
      // (local or remote) is not — the manual delete defaults to keeping it.
      const importedBranch = record.laneConfig?.mode === "existing";
      try {
        await deps.laneService.delete({
          laneId: record.snapshot.laneId,
          force: true,
          deleteBranch: !importedBranch,
          deleteRemoteBranch: !importedBranch,
          requireRemoteBranchDelete: false,
        });
        record.snapshot.laneCreated = false;
      } catch (error) {
        noteFailure("lane", error);
      }
    }
    if (failures.length) {
      const detail = { launchId: record.snapshot.launchId, failureKinds, final: opts.final };
      if (opts.final && unexpectedFailure) logger.error("chat_launch.cancel_cleanup_incomplete", detail);
      else if (opts.final) logger.warn("chat_launch.cancel_cleanup_incomplete", detail);
      else logger.warn("chat_launch.cancel_cleanup_deferred", detail);
    }
    return failures;
  };

  /** `keepLane`: the person cancelled the launch elsewhere (DAEX Cloud). Only the start stops; a finished lane and its chat stay. */
  const cancel = async (args: ChatLaunchIdArgs, { keepLane = false }: { keepLane?: boolean } = {}): Promise<ChatLaunchSnapshot | null> => {
    const launchId = requireLaunchId(args?.launchId);
    const record = records.get(launchId);
    if (!record) return null;
    if (record.snapshot.phase === "cancelled") return cloneSnapshot(record.snapshot);
    if (record.snapshot.agentStarted || record.snapshot.phase === "completed") {
      // Cancel is for setup only; once the agent runs, the lane is the user's to delete.
      throw new Error(chatLaunchAlreadyStartedMessage(record.snapshot.kind));
    }
    const runtime = runtimeFor(launchId);
    if (runtime.resumingCli && !keepLane) throw new Error("This Cloud CLI is already resuming.");
    const pipeline = runtime.pipeline;
    record.snapshot.phase = "cancelled";
    record.snapshot.error = null;
    // Nothing to resume after a restart (the publish below writes it down).
    record.roomMark = null;
    // Messages queued for a chat that will never exist have nowhere to go.
    if (!keepLane) record.snapshot.queuedMessages = [];
    runtime.abort.abort();
    runtime.startNow?.();
    if (runtime.deliveryTimer) clearTimeout(runtime.deliveryTimer);
    runtime.deliveryTimer = null;
    if (record.snapshot.laneCreated) {
      try {
        deps.abortEnvironment?.({ laneId: record.snapshot.laneId, worktreePath: record.snapshot.worktreePath });
      } catch (error) {
        logger.warn("chat_launch.abort_environment_failed", { launchId, error: getErrorMessage(error) });
      }
    }
    for (const stage of record.snapshot.stages) {
      if (stage.status === "running" || stage.status === "pending") {
        stage.status = "skipped";
        stage.endedAt = nowIso();
      }
    }
    publish(record);
    // Give an in-flight checkout a beat to observe the abort and clean up its
    // own half-written worktree before the lane is deleted underneath it.
    let pipelineSettled = !pipeline;
    if (pipeline) {
      await Promise.race([pipeline.then(() => { pipelineSettled = true; }), delay(CANCEL_PIPELINE_WAIT_MS)]);
    }
    const failures = await cleanupCancelled(record, { final: pipelineSettled, keepLane });
    record.snapshot.error = failures.length ? `Cleanup incomplete — ${failures.join("; ")}` : null;
    record.snapshot.endedAt = nowIso();
    publish(record);
    if (!pipelineSettled && pipeline) {
      // The pipeline outlived the wait; whatever it creates from here on (a
      // lane whose checkout finished, a chat) is still this cancel's to delete.
      // That includes a lane whose create inserted its row and then threw on
      // the abort, which leaves laneCreated false.
      void pipeline.then(async () => {
        if (!record.snapshot.laneCreated && !record.snapshot.sessionCreated && !findInterruptedLane(record)) {
          if (failures.length) {
            record.snapshot.error = null;
            publish(record);
          }
          return;
        }
        const late = await cleanupCancelled(record, { final: true, keepLane });
        record.snapshot.error = late.length ? `Cleanup incomplete — ${late.join("; ")}` : null;
        publish(record);
      }).catch((error: unknown) => {
        // Nothing awaits this callback, and its reads (the interrupted-lane
        // lookup reads the database) can throw: report it like any other
        // cleanup that could not finish.
        logger.error("chat_launch.cancel_cleanup_incomplete", {
          launchId,
          failureKinds: [`late:${cancelCleanupFailureKind(error)}`],
          final: true,
        });
        record.snapshot.error = `Cleanup incomplete — ${getErrorMessage(error)}`;
        publish(record);
      });
    }
    logger.info("chat_launch.cancelled", { launchId });
    return cloneSnapshot(record.snapshot);
  };

  /** A DAEX Cloud start: no first message before `serverAnswered` settles, so a cancel the computer hasn't heard of yet stops it. */
  const holdFirstMessage = (launchId: string, serverAnswered: () => Promise<void>, host?: CloudCliSignInHost): void => {
    if (!records.has(launchId)) return;
    const runtime = runtimeFor(launchId);
    runtime.serverAnswered = serverAnswered;
    runtime.cloudCliSignIn = host;
  };

  const assertRetainedLane = (record: LaunchRecord): void => {
    const { launchId, laneId, worktreePath } = record.snapshot;
    const lane = deps.laneService.findLaneIdentity?.(laneId);
    if (disposed || deps.cloudBootLaunchId?.() !== launchId || records.get(launchId) !== record
      || !lane || lane.id !== laneId || !worktreePath || lane.worktreePath !== worktreePath
      || deps.hasSession?.(launchId) !== false) {
      throw new Error("The original Cloud lane is unavailable or the session already exists.");
    }
  };

  /** A refusal before the one-shot claim. It is certified as never sent only while nothing here says otherwise. */
  const cliResumeRefusal = (record: LaunchRecord | undefined, runtime: LaunchRuntime | undefined, error: unknown): Error => {
    const refusal = new Error(getErrorMessage(error), { cause: error });
    const { snapshot } = record ?? {};
    if (!snapshot || runtime?.cliClaimSent || snapshot.cliSignInResumedAt !== undefined || snapshot.agentStarted
      || snapshot.sessionCreated || snapshot.sessionId != null || record?.messageSent) return refusal;
    return Object.assign(refusal, { code: CLI_SIGN_IN_NOT_SUBMITTED });
  };

  const resumeCloudCliSignIn = async (args: ResumeCloudCliSignInArgs): Promise<ChatLaunchSnapshot> => {
    const launchId = requireLaunchId(args?.launchId);
    const record = records.get(launchId);
    const runtime = runtimes.get(launchId);
    const host = runtime?.cloudCliSignIn;
    if (!record || !runtime || !host || !args.instanceId || args.instanceId !== host.instanceId
      || args.launchId !== launchId || args.laneId !== record.snapshot.laneId) {
      // After a wake, the host is absent until the boot launch is followed again.
      throw cliResumeRefusal(record, runtime, new Error("Reconnect to the original Cloud computer and lane to continue this CLI."));
    }
    if (runtime.resumingCli) return runtime.resumingCli;
    const { snapshot } = record;
    const assertCurrent = () => {
      assertRetainedLane(record);
      if (!deps.ptyService || runtime.pipeline || runtime.abort.signal.aborted || runtime.cloudCliSignIn !== host
        || !runtime.serverAnswered || !requiresCloudCliRecovery(record) || snapshot.cliSignInResumedAt !== undefined
        || snapshot.phase !== "failed" || !snapshot.laneCreated || snapshot.agentStarted || snapshot.sessionCreated
        || snapshot.sessionId != null || record.messageSent || record.chat || record.roomMark
        || snapshot.stages.filter(stage => stage.id === "agent").length !== 1 || stageOf(record, "agent")?.status !== "pending"
        || snapshot.stages.some(stage => stage.id !== "agent" && ["pending", "running", "failed"].includes(stage.status))
        || !store.matchesPersisted(record)) {
        throw new Error("This Cloud CLI is no longer waiting for sign-in recovery.");
      }
    };
    const resume = async () => {
      let submit: () => Promise<CloudCliSignInClaim>;
      try {
        assertCurrent();
        submit = await host.prepareClaim(record, deps.projectRoot);
        assertCurrent();
      } catch (error) {
        throw cliResumeRefusal(record, runtime, error);
      }
      runtime.cliClaimSent = true;
      const claim = await submit();
      try {
        assertCurrent();
        // Never re-enter checkout, setup, or the original beforeAgent promise.
        snapshot.cliSignInResumedAt = claim.cliSignInResumedAt;
        runtime.beforeAgent = undefined;
        record.openingSubmit = { origin: "cloud", messageId: claim.messageId };
        snapshot.phase = "running";
        snapshot.error = null;
        snapshot.endedAt = null;
        await runCliAgentStage(record, claim);
        finishIfSettled(record);
      } catch (error) {
        if (!disposed && !runtime.abort.signal.aborted) {
          // Even a conflicting terminal discovered during the claim consumes it.
          snapshot.cliSignInResumedAt = claim.cliSignInResumedAt;
          failLaunch(record, "agent", getErrorMessage(error));
        }
        throw error;
      }
      return cloneSnapshot(snapshot);
    };
    runtime.resumingCli = resume();
    try {
      return await runtime.resumingCli;
    } finally {
      runtime.resumingCli = undefined;
    }
  };

  const retry = async (args: ChatLaunchIdArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = records.get(requireLaunchId(args?.launchId));
    if (!record) return null;
    if (record.snapshot.phase !== "failed") return cloneSnapshot(record.snapshot);
    if (requiresCloudCliRecovery(record)) throw new Error("This Cloud CLI cannot be retried. Check its sign-in in Work.");
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.abort.signal.aborted) runtime.abort = new AbortController();
    if (record.chat) record.chat.create.disableAutomaticApiKey = true;
    // A new attempt: no mark from the last one (a grow during it starts its own count at 0).
    record.roomMark = null;
    for (const stage of record.snapshot.stages) {
      if (stage.status === "failed") {
        setStage(record, stage.id, "pending");
        if (stage.id === "environment" && !record.startNowRequested) record.backgroundSetup = undefined;
      }
    }
    record.snapshot.phase = "running";
    record.snapshot.error = null;
    // A retry is a new attempt: the card's clock counted from the first one,
    // so the minutes the failed card sat waiting read as setup time (a 29 s
    // retry showed as 7m 32s). Finished stages keep their own durations.
    record.snapshot.startedAt = nowIso();
    // The steps an earlier host ran (an ADE Cloud launch's) are not this attempt's either.
    record.snapshot.setupStartedAt = null;
    record.snapshot.endedAt = null;
    publish(record);
    void runPipeline(record);
    return cloneSnapshot(record.snapshot);
  };

  const startNow =async (args: ChatLaunchIdArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = records.get(requireLaunchId(args?.launchId));
    if (!record) return null;
    if (requiresCloudCliRecovery(record)) return cloneSnapshot(record.snapshot);
    const environment = stageOf(record, "environment");
    if (!record.snapshot.laneCreated || !environment) return cloneSnapshot(record.snapshot);
    record.startNowRequested = true;
    if (record.backgroundSetup !== "steps") record.backgroundSetup = "start_now";
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.growInFlight && record.snapshot.phase === "running") {
      // The disk is growing, and the grow restarts the computer: an agent
      // started now would die with it. Kept, so it starts the moment setup
      // runs again (here, or after the restart).
      environment.detail = "The disk is growing, which restarts this computer. The agent starts right after.";
      publish(record);
      return cloneSnapshot(record.snapshot);
    }
    if (record.snapshot.phase === "running" && environment.status === "running") {
      runtime.startNow?.();
      return cloneSnapshot(record.snapshot);
    }
    if (record.snapshot.phase === "failed" && environment.status === "failed") {
      // "Start anyway": keep the failed step visible, move on to the agent.
      setStage(record, "environment", "warning", { detail: environment.error ?? "Setup failed; started anyway" });
      record.snapshot.phase = "running";
      record.snapshot.error = null;
      publish(record);
      void runPipeline(record);
    }
    return cloneSnapshot(record.snapshot);
  };

  const queueMessage = async (args: ChatLaunchQueueMessageArgs): Promise<ChatLaunchSnapshot> => {
    const launchId = requireLaunchId(args?.launchId);
    const record = records.get(launchId);
    // Throw rather than return null: a caller holding a message must never
    // mistake "no such launch" for "queued".
    if (!record) throw new Error(`Launch not found: ${launchId}`);
    const text = String(args.text ?? "");
    if (!text.trim() && !args.attachments?.length && !args.contextAttachments?.length) {
      throw new Error("A queued message needs text or an attachment.");
    }
    if (record.snapshot.phase === "cancelled") throw new Error("This launch was cancelled.");
    if (record.snapshot.kind === "lane") throw new Error(CHAT_LAUNCH_NO_CHAT_ERROR);
    // A client that still sees the failed launch routes the chat's sends here.
    await adoptIfChatStarted(record);
    // A cancel can land during that transcript read (re-read: the await widens what TS narrowed).
    if ((record.snapshot.phase as ChatLaunchSnapshot["phase"]) === "cancelled") throw new Error("This launch was cancelled.");
    const delivering = record.snapshot.agentStarted && Boolean(record.snapshot.sessionId);
    // A retried hand-off of a message this launch already holds: queued once.
    if (args.clientSendId && record.snapshot.queuedMessages.some((message) => message.id === args.clientSendId)) {
      return cloneSnapshot(record.snapshot);
    }
    const messageId = args.clientSendId ?? randomUUID();
    if (delivering && record.snapshot.queuedMessages.length === 0) {
      // Too late to queue here and nothing waits ahead of it: a normal send.
      await sendChatMessage(record.snapshot.sessionId!, { ...args, text, clientSendId: messageId }, record.snapshot.kind);
      return cloneSnapshot(record.snapshot);
    }
    if (record.snapshot.queuedMessages.length >= MAX_QUEUED_MESSAGES) {
      throw new Error(`At most ${MAX_QUEUED_MESSAGES} messages can wait for the lane.`);
    }
    record.snapshot.queuedMessages.push(toQueuedMessage({ ...args, text }, { id: messageId, createdAt: nowIso() }));
    publish(record);
    if (delivering) {
      // Earlier messages failed to deliver: this one waits behind them, and
      // the user acting again is the cue to retry them all now.
      runtimeFor(record.snapshot.launchId).deliveryAttempts = 0;
      await deliverQueuedMessages(record);
    }
    return cloneSnapshot(record.snapshot);
  };

  const completeClient = async (args: ChatLaunchCompleteClientArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = records.get(requireLaunchId(args?.launchId));
    if (!record) return null;
    if (record.snapshot.kind !== "cli" || record.snapshot.phase !== "awaiting-client") {
      return cloneSnapshot(record.snapshot);
    }
    const error = args.error?.trim();
    if (error) {
      failLaunch(record, "agent", error);
      return cloneSnapshot(record.snapshot);
    }
    record.snapshot.sessionId = args.sessionId?.trim() || null;
    record.snapshot.sessionCreated = Boolean(record.snapshot.sessionId);
    record.snapshot.agentStarted = true;
    setStage(record, "agent", "done");
    record.snapshot.phase = "running";
    publish(record);
    finishIfSettled(record);
    return cloneSnapshot(record.snapshot);
  };

  const disposeRuntime = (launchId: string): void => {
    const runtime = runtimes.get(launchId);
    if (!runtime) return;
    if (runtime.cardTimer) clearTimeout(runtime.cardTimer);
    if (runtime.expiryTimer) clearTimeout(runtime.expiryTimer);
    if (runtime.progressTimer) clearTimeout(runtime.progressTimer);
    if (runtime.deliveryTimer) clearTimeout(runtime.deliveryTimer);
    runtime.unsubscribeChat?.();
    runtimes.delete(launchId);
  };

  const dispose = (): void => {
    disposed = true;
    markDisposed();
    unsubscribeChatEvents();
    for (const launchId of [...laneSettledWaiters.keys()]) {
      settleLaneWaiters(launchId, false);
    }
    for (const [launchId, runtime] of runtimes) {
      runtime.abort.abort();
      disposeRuntime(launchId);
    }
  };

  /** Launches whose setup waited for room when the host restarted (an ADE Cloud disk grow): their setup runs again. */
  const resumeAfterRoom: LaunchRecord[] = [];
  for (const record of store.loadAll(nowIso())) {
    records.set(record.snapshot.launchId, record);
    if (record.roomMark && record.snapshot.phase === "running") resumeAfterRoom.push(record);
    // An outcome reached before the restart was already reported.
    const reloadedPhase = record.snapshot.phase;
    if (reloadedPhase === "completed" || reloadedPhase === "cancelled" || reloadedPhase === "failed") {
      reportedOutcomes.set(record.snapshot.launchId, reloadedPhase);
    }
    // A completed launch reloaded with undelivered queued messages resumes delivery.
    if (record.snapshot.phase === "completed") {
      if (record.snapshot.cliSignInResumedAt) scheduleExpiry(record);
      void deliverQueuedMessages(record);
    }
    // Its chat may have started some other way since the launch failed.
    else void adoptIfChatStarted(record);
  }

  // Reply text in a stranded launch's chat proves its agent runs (a plain send started it).
  // A brain without the agent chat runtime passes a stand-in chat service with no event stream.
  const unsubscribeChatEvents = typeof deps.agentChatService.subscribeToEvents === "function"
    ? deps.agentChatService.subscribeToEvents((envelope) => {
      if (envelope.event.type !== "text") return;
      const record = records.get(envelope.sessionId);
      if (record?.snapshot.sessionId === envelope.sessionId) adoptStartedChat(record);
    })
    : () => {};

  if (resumeAfterRoom.length) {
    // After this constructor returns, so the host's wiring is in place first.
    setTimeout(() => {
      for (const record of resumeAfterRoom) {
        if (disposed || record.snapshot.phase !== "running") continue;
        // Counted and written down before setup runs again: a grow can restart the
        // computer more than once, so a restart during this run resumes again,
        // CHAT_LAUNCH_ROOM_MAX_RESUMES times at most and within the mark's hour.
        const mark = record.roomMark!;
        record.roomMark = { ...mark, resumes: mark.resumes + 1 };
        if (!store.persist(record)) {
          // Not written down (the disk is still full): running setup now could repeat on
          // every restart, so it stops here with the free-space sentence and Retry.
          logger.warn("chat_launch.environment_resume_unsaved", { launchId: record.snapshot.launchId });
          failLaunch(record, "environment", LANE_SETUP_NO_ROOM_TO_SAVE_ERROR);
          continue;
        }
        logger.info("chat_launch.environment_resumed_after_room", {
          launchId: record.snapshot.launchId,
          resume: record.roomMark.resumes,
          ageMs: Math.max(0, Date.now() - Date.parse(mark.at)),
        });
        void runPipeline(record);
      }
    }, 0).unref?.();
  }

  const subscribe = (listener: (event: ChatLaunchEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  /**
   * Resolves `true` once `launchId`'s background pipeline creates its lane, or
   * `false` if the launch ends/cancels/disposes without creating a lane.
   */
  const whenLaneSettled = (launchId: string): Promise<boolean> => {
    const trimmed = launchId.trim().toLowerCase();
    const record = trimmed ? records.get(trimmed) : undefined;
    if (!record) return Promise.resolve(false);
    if (record.snapshot.laneCreated) return Promise.resolve(true);
    if (disposed) return Promise.resolve(false);
    const pipelineActive = Boolean(runtimes.get(trimmed)?.pipeline);
    if (record.snapshot.phase === "failed" || (isChatLaunchTerminal(record.snapshot.phase) && !pipelineActive)) {
      return Promise.resolve(hasRetainedLane(record));
    }
    return new Promise<boolean>((resolve) => {
      const existing = laneSettledWaiters.get(trimmed);
      if (existing) existing.push(resolve);
      else laneSettledWaiters.set(trimmed, [resolve]);
    });
  };

  return {
    start,
    get,
    list,
    cancel,
    holdFirstMessage,
    resumeCloudCliSignIn,
    retry,
    startNow,
    queueMessage,
    completeClient,
    whenLaneSettled,
    subscribe,
    dispose,
  };
}

export type ChatLaunchService = ReturnType<typeof createChatLaunchService>;
