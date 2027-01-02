import { providerPlanMayBeOn, providerPlanOn, providerPlanReadKnown, refreshProviderPlan } from "../../../../desktop/src/main/services/adeCloud/providerPlanSwitch";
import { isPlanProvider } from "../../../../desktop/src/shared/providerPlans";
/**
 * A server launch, run by the new computer itself (docs/features/ade-cloud/
 * README.md, "A new lane with no computer of your own"). ADE's server made this computer for a caller with
 * no computer (the web, the phone, an automation) and put two values in its
 * env: the launch id and its join code. At brain start, with no account
 * session yet, this:
 *
 *   1. starts ADE's device sign-in (retried while the network comes up);
 *   2. joins: the server checks the code and answers a one-time sign-in link
 *      for the launch's account, which a headless Chromium here opens. When
 *      the page stops on something a person must confirm, it reports
 *      `needs_approval` and the caller shows one "Approve" tap. The whole
 *      wait stays inside the server's join window (`joinExpiresAt`); a brain
 *      that restarts inside it joins again with the same code. A join that
 *      lands while the server is still making this computer is asked again
 *      with a backoff (`join_not_ready`, up to 10 minutes);
 *   3. once signed in, reads the launch's facts, sets the repository up, and
 *      runs the launch through this brain's own launch pipeline
 *      (`chat.startLaunch`, parsed by `parseChatLaunchArgs` like every other
 *      entry) with the same launch id and lane id, so the lane is the same as
 *      one a desktop handed off;
 *   4. posts stage changes, one at a time and in order (a handful of writes
 *      per launch). The last one is retried with a backoff, and a later boot
 *      sends it when it still couldn't land.
 *
 * A chat or CLI whose provider isn't signed in here pauses before its start
 * (`waiting_for_sign_in`): this brain starts the provider's own sign-in for
 * a person on another screen (or names the key or ADE desktop step), reports
 * it, and goes on by itself once the provider can run. Messages the person
 * sent while the chat didn't exist are kept by the server; once the chat
 * started with the first one, each is claimed, sent once, and reported.
 *
 * No credentials in the request: the person's own account
 * approves the computer, and their providers come from the account vault.
 * The join code leaves this process's env as soon as it is read, so nothing
 * this brain starts inherits it. A server copy's fork, which can't be given
 * env, gets the two values in a one-time file instead (`takeCloudLaunch`).
 * A state file lets a restart go on where the last boot stopped.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { allowsAutomaticCloudKey, cloudLaunchConnection, CLOUD_CONNECTION_MISMATCH, sameConsoleSelection } from "../../../../desktop/src/shared/cloudConnectionRoute";
import { decodeConnectionRoute } from "../../../../desktop/src/shared/connectionRoute";
import type { ConnectionSelection } from "../../../../desktop/src/shared/connectionPreferences";
import type {
  CloudChatMessageSettings,
  CloudLaunchRecord,
  CloudLaunchStage,
  CloudLaunchStagesUpdate,
  CloudRemoteSignInStatus,
  CloudServerLaunchRequest,
} from "../../../../account-directory/src/cloud/contract";
import {
  cloudLaneColorOf,
  isCloudKeyVersion,
  cloudSignInWaitMsFor,
  CLOUD_AUTOMATION_RUN_STAGE,
  CLOUD_LAUNCH_ENV,
  CLOUD_LAUNCH_JOIN_FILE,
  CLOUD_LAUNCH_MAX_PROMPT_CHARS,
  CLOUD_LAUNCH_MAX_STAGES,
  CLOUD_LAUNCH_SIGN_IN_INTERRUPTED,
  SNAPSHOT_REFRESH_COMMIT_DRIFT,
} from "../../../../account-directory/src/cloud/contract";
import { readCloudSnapshotEnv, type SnapshotDeltaSyncResult } from "../../../../desktop/src/main/services/projects/cloudPartialClone";
import { joinCloudBootLaunch } from "./cloudBootJoin";
import type { CloudProvider } from "../../../../desktop/src/main/services/adeCloud/cloudProvider";
import { cloudGrantReportMode, readCloudParentGrant } from "../../../../desktop/src/main/services/adeCloud/cloudLaunchParentGrant";
import { withAgentMadeLead, withoutLeadConfig } from "../../../../desktop/src/shared/lead";
import { cloudLaunchIsAutomated } from "../../../../desktop/src/shared/cloudSignIns";
import { rememberChildWakeToken, rememberExternalChat } from "../../../../desktop/src/main/services/chat/externalChats";
import { parseChatLaunchArgs } from "../../../../desktop/src/main/services/chat/chatLaunchArgs";
import { isProviderSlashCommandInput } from "../../../../desktop/src/shared/chatSlashCommands";
import { HOST_INSTANCE_ENV } from "../sync/hostInstanceGuard";
import { saveCloudFiles, withAttachmentPaths, type SavedCloudFile } from "../cloudChats/cloudAttachmentFiles";
import {
  readCloudLaunchFileIntents,
  readCloudLaunchUploadedFiles,
} from "../../../../desktop/src/shared/cloudLaneLaunch";
import type { ChatLaunchService, CloudCliSignInHost } from "../../../../desktop/src/main/services/chat/chatLaunchService";
import { CHAT_LAUNCH_INTERRUPTED, type ChatLaunchRecord } from "../../../../desktop/src/main/services/chat/chatLaunchRecords";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { repositoryLabel } from "../../../../desktop/src/shared/codeHost";
import { DAEX_COMPUTER_NOT_REGISTERED_CODE, isCodedError, isDaexCredentialRefusal } from "../../../../desktop/src/shared/codedError";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import type {
  ChatLaunchArgs,
  ChatLaunchEvent,
  ChatLaunchLaneConfig,
  ChatLaunchPhase,
  ChatLaunchSnapshot,
} from "../../../../desktop/src/shared/types";
import { isUuid } from "../../../../desktop/src/shared/uuid";
import type { ProjectRegistry } from "../projects/projectRegistry";
import type { AccountAuthService, AccountAuthStatus } from "./accountAuthService";
import type { HeadlessApprovalResult } from "./cloudHeadlessApproval";
import { deliverQueuedMessagesWithRetry, isFinalRefusal } from "./cloudLaunchMessages";
import { cliOnlySubscriptionSentence, INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS, SIGN_IN_STAGE, waitForProviderSignIn, verifyCloudSendConnection, type CloudConnectionReaders, type ProviderReady, type SignInWait } from "./cloudLaunchSignInWait";
import { defaultProviderInstanceId } from "../../../../desktop/src/shared/types/providerInstances";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { applyPickedChatSettings, type ApplyChatSettings } from "../cloudChats/queuedChatSettings";
import type { HoldCloudWork } from "../power/cloudKeepAwake";
import { resolveProjectAdeDir } from "../../../../desktop/src/shared/adeDirNames";
import { isAdeCloudMac } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { providerFieldsNameAccess, type SessionPermissionFields } from "../../../../desktop/src/shared/permissionLadder";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

export type CloudBootLaunchDeps = {
  connectionReaders?: CloudConnectionReaders;
  launchId: string;
  joinCode: string | null;
  instanceId: string;
  stateFile: string;
  logger: Logger;
  /** The account server's typed client; its bearer is this brain's account token once signed in. */
  api: () => CloudApiClient | null;
  account: {
    isSignedIn: () => boolean;
    startDeviceLogin: () => Promise<{ sessionId: string; userCode: string; intervalSec: number; expiresAt: string }>;
    pollDeviceLogin: (sessionId: string) => Promise<{ status: "pending" | "slow_down" | "signed_in" | "expired" | "error"; intervalSec: number | null; message: string | null }>;
  };
  /** Opens the one-time link here; null when this computer has no headless browser. */
  approveHeadless: ((url: string, signal: AbortSignal) => Promise<HeadlessApprovalResult>) | null;
  /**
   * Sets the GitHub or DAEX private repository up here with this computer's own Git sign-in
   * (a partial clone where it can). `freshClone`: this call cloned it now, so
   * its default branch was fetched seconds ago. `updateSavedCopy`: a folder
   * that came from a saved copy gets the newest code first.
   */
  setUpProject: (originUrl: string, options: { partialClone: boolean; updateSavedCopy: boolean }) => Promise<{ projectId: string; rootPath: string; freshClone?: boolean; snapshotSync?: SnapshotDeltaSyncResult | null }>;
  /**
   * A borrowed runner that booted without a repository (device-only,
   * `--no-code` scratch, local-only folder work, or a warm clone that skipped)
   * still gets one lightweight empty managed project, so project-scoped calls
   * such as device controls and folder workspaces have a project to open.
   */
  ensureRunnerWorkspace?: () => { projectId: string; rootPath: string };
  /**
   * After the clone, before the lane: brings `origin/<branch>` here for a
   * lane on an existing branch (a partial clone has its default branch only).
   * Best effort; a branch the remote lacks comes from the lane's backup.
   */
  fetchLaneBranch?: (rootPath: string, branch: string) => Promise<"fetched" | "missing" | "failed" | void>;
  /**
   * Before the lane: puts back on disk, in the project's main folder, the
   * tracked files its lane setup reads from there (a partial clone checks out
   * only the lane's worktree). A primary launch requires the whole tree.
   */
  preparePrimary?: (projectId: string, rootPath: string, paths?: string[]) => Promise<void>;
  /** Before any lane or chat: whether this computer works in the main checkout (`cloudComputerLaneHold.ts`). */
  markCheckout?: (mainCheckout: boolean) => void;
  /**
   * Once the launch this boot set up has started its chat: fills the clone's
   * history in the background (`startPartialCloneBackfill`). Never awaited;
   * not run again after a restart. None on a DAEX Cloud Mac (`startCloudBootLaunch`).
   */
  fillCloneHistory?: (rootPath: string) => void;
  /** This brain's own launch pipeline in that project. */
  launches: (projectId: string) => Promise<{
    start: ChatLaunchService["start"];
    get: (launchId: string) => Promise<ChatLaunchSnapshot | null>;
    /** Stops a launch the person cancelled on the server; its finished lane and its chat stay. */
    cancelKeepingLane?: (launchId: string) => Promise<unknown>;
    /** The first message waits (a few seconds at most) until `serverAnswered` settles. */
    holdFirstMessage?: ChatLaunchService["holdFirstMessage"];
    subscribe: (listener: (event: ChatLaunchEvent) => void) => () => void;
  }>;
  /** Signed in: let ADE Cloud sleep this computer when idle (its brain keeps it awake while it works), and name this machine on the computer (`ade_machine_key`). */
  afterJoin?: () => Promise<void>;
  /** Holds the computer awake from the join to the hand-off (nothing on its busy list sees them). */
  hold?: <T>(run: () => Promise<T>) => Promise<T>;
  /** Holds the computer awake for one named step, up to `ttlMs` (the provider sign-in wait outlasts `hold`'s limit). */
  holdFor?: HoldCloudWork;
  /** Told when the provider sign-in wait begins and ends: the first remote work during it goes to the server at once. */
  onSignInWait?: (waiting: boolean) => void;
  /**
   * Resolves once the launch's chat ended its run (its turn finished, or it
   * stopped). For an automation's run (C9) the computer then reports the
   * `run` stage, and ADE Cloud saves its chats, pushes its work and frees it.
   */
  waitForChatEnd?: (projectId: string, sessionId: string) => Promise<{ ok: boolean; error?: string | null }>;
  /**
   * Whether the chat's provider can run here now: `missing` pauses the launch
   * for a sign-in; `unknown` goes on (the chat says so if it can't). Left
   * out, nothing pauses (`createProviderReady` builds it).
   */
  providerReady?: ProviderReady;
  /** The provider's own sign-in for a person on another screen (`ade providers sign-in --remote`). */
  remoteSignIn?: {
    /** `timeoutMs`: how long the provider's sign-in may run (the wait's own end), so its link holds for the whole wait. */
    start: (provider: string, options?: { timeoutMs?: number; waiterId?: string }) => Promise<CloudRemoteSignInStatus>;
    status: (jobId: string) => Promise<CloudRemoteSignInStatus>;
    /** Stops a sign-in the wait started, once the wait ends. Left out: it runs to its own timeout. */
    cancel?: (jobId: string, waiterId?: string) => Promise<void>;
  };
  /** Pulls the account vault now, so a key saved on another screen is read. */
  refreshVault?: () => Promise<void>;
  /**
   * Waits (bounded by the caller) for the account's first provider-login
   * sync to apply on this cloud computer before deciding a sign-in card is needed.
   */
  waitForProviderLoginSync?: (provider: string) => Promise<void>;
  /** Sends one message to the launch's chat; `clientSendId` makes a retry a no-op. */
  sendChatMessage?: (
    projectId: string,
    sessionId: string,
    message: { text: string; clientSendId: string; attachments?: SavedCloudFile[]; compactFirst?: boolean },
  ) => Promise<void>;
  /**
   * Types a queued message at a restored CLI's prompt (`typeIntoAgentCliWhenFree`
   * with `holdUntilFree`): a CLI row takes no chat send.
   */
  typeIntoCli?: (projectId: string, sessionId: string, message: { text: string; clientMessageId: string; onSignInSettled?: (submitted: boolean) => void }) => Promise<import("../../../../desktop/src/shared/types/sessions").AgentCliTypeOutcome>;
  /** Fork-continue: the person's picked settings, applied to the restored chat before its message (the queue's own apply). */
  applyChatSettings?: ApplyChatSettings;
  /**
   * Fork-continue (`continueChat`): restores the saved chat in its lane here,
   * with the same chat id (`cloudChatRestore.ts`). Left out, a continue
   * launch starts a new chat, as an older computer does.
   */
  continueChat?: (projectId: string, args: {
    fromMachineKey: string;
    credentialId?: string;
    connectionPresetId?: string;
    openCodeSelection?: ConnectionSelection;
    connectionKeyVersion?: string;
    chatId: string;
    laneId: string;
    modelId: string | null;
    /** The person's message; a restored CLI types it itself (`promptSent`). */
    prompt: string;
    clientMessageId: string;
    /** `cli`: the saved row is a CLI session copy. Left out (an older server): a chat, then a CLI. */
    kind?: "chat" | "cli";
  }) => Promise<{ sessionId: string; promptSent?: boolean }>;
  /**
   * A lane that comes back here (a new computer for a kept lane, or a continue)
   * gets its other saved chats back too (`restoreLaneChats`): their old computer
   * is gone, so they list under this one. Returns how many came back.
   */
  restoreLaneChats?: (projectId: string, args: { laneId: string; projectKey: string }) => Promise<number>;
  /**
   * Waits until the chat's running turn is over; false when it still runs at the
   * wait's limit. Claude takes a send during a turn and then fails that turn, so
   * a queued message goes only to an idle chat.
   */
  waitForChatIdle?: (projectId: string, sessionId: string) => Promise<boolean>;
  /**
   * Starts downloading the pinned tool of the agent the launch runs
   * (`launchAgentOf`) and returns at once, so it downloads while the
   * repository clones and the lane sets up. Never awaited.
   */
  prefetchAgentTools?: (agent: LaunchAgent) => void;
  /** Whether the launch still makes or sets up its lane, told on each of its changes: a Retry sets up again. */
  onSettingUp?: (settingUp: boolean) => void;
  sleep?: (ms: number) => Promise<void>;
};

/** The agent a server launch runs on this computer: a chat, or a CLI by its launch profile. */
export type LaunchAgent = { kind: "chat" | "cli"; provider: string };

/**
 * Which agent a server launch runs, from its facts: the chat's provider (a
 * continued CLI copy is that provider's CLI), or a CLI launch's profile from
 * the app's own args. Null for a lane alone (`ade lanes create --machine
 * cloud`) and a shell.
 */
export function launchAgentOf(request: CloudServerLaunchRequest): LaunchAgent | null {
  if (request.cli?.provider && request.cli.provider !== "shell") return { kind: "cli", provider: request.cli.provider };
  const provider = request.chat?.provider?.trim();
  if (provider) return { kind: request.continueChat?.kind === "cli" ? "cli" : "chat", provider };
  const base = request.launch && typeof request.launch === "object" ? request.launch : null;
  const profile = typeof base?.provider === "string" ? base.provider.trim() : "";
  if (request.kind === "lane" && base?.kind === "cli" && profile && profile !== "shell") return { kind: "cli", provider: profile };
  return null;
}

type BootState = {
  launchId: string;
  phase: "joining" | "handed_off" | "ended";
  projectId?: string | null;
  /** What came of bringing the saved copy up to date. A later boot shows it, and doesn't update again: a chat or a person can work in the folder by then. */
  savedCopy?: SnapshotDeltaSyncResult | null;
  /** A setup failure's last report that never landed: a later boot sends it before anything else. */
  unsent?: CloudLaunchStagesUpdate | null;
  /**
   * The last report that landed, by its shape (phase, then each stage's id,
   * status and detail). A failed launch is followed across boots (a Retry on
   * this computer goes on after a restart its disk grow brings), and a boot
   * doesn't send the same failure again.
   */
  reported?: string | null;
  /** The chat whose queued messages aren't all sent yet: a later boot sends them. */
  messagesOwed?: { sessionId: string; kind?: "cli" } | null;
  /** Fork-continue: the restored chat, named in the launch's report once the lane is done. */
  continuedSessionId?: string | null;
  /** `cli`: the restored row is a CLI, so its queued messages are typed at its prompt. */
  continuedKind?: "cli" | null;
  /**
   * Fork-continue still to do: `follow` restores the chat once the lane's
   * launch completes, then sends the person's message. Kept until the restore
   * is done, so a restart does it then.
   */
  continueChat?: PendingContinue | null;
  /** A lane that came back: its other saved chats come back once it is ready. Kept until done, so a restart does it then. */
  laneChatsOwed?: { laneId: string; projectKey: string } | null;
};

/** A fork-continue `follow` runs when the lane is ready (`BootState.continueChat`). */
type PendingContinue = {
  credentialId?: string;
  connectionPresetId?: string;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  fromMachineKey: string;
  chatId: string;
  /** The launch's lane id; the launch's own `laneId` wins when it has one. */
  laneId: string;
  modelId: string | null;
  kind: "chat" | "cli" | null;
  /** The person's message as typed. */
  text: string;
  /** The same id as the person's send, so a retry is the same message. */
  clientMessageId: string;
  attachments: SavedCloudFile[];
  /** The person's picked settings (a chat only, never a CLI); applied once the chat is restored. */
  settings?: CloudChatMessageSettings;
};

/** The last stage report (`done` or `failed`) is sent this many times before a later boot is left to send it. */
const TERMINAL_REPORT_ATTEMPTS = 4;
const TERMINAL_REPORT_FIRST_DELAY_MS = 2_000;

/** How long the first copy waits for its computer's registration, and how often it asks for its Git sign-in. */
const REGISTRATION_WAIT_MS = 60_000;
const REGISTRATION_RETRY_MS = 1_500;
/** For this long the fetch of a clone (or of a saved copy's update) also counts as the new lane's own. */
const START_FETCH_STANDS_MS = 60_000;
const TERMINAL: ReadonlySet<ChatLaunchPhase> = new Set(["completed", "failed", "cancelled"]);
/**
 * Whether the launch still makes its lane or runs the lane's setup: not once its agent works (background setup), nor while
 * that waits for a sign-in. One that failed before its lane was there still makes it: a Retry goes on with it.
 */
const setsUpLane = (snapshot: ChatLaunchSnapshot): boolean => {
  if (snapshot.phase === "failed") return !snapshot.laneCreated;
  return !TERMINAL.has(snapshot.phase) && !snapshot.agentStarted
    && snapshot.stages.some((stage) => (stage.id === "checkout" || stage.id === "environment") && (stage.status === "pending" || stage.status === "running"));
};
/** What the server records for the brain's own phase; every other phase is `running`. */
const REPORTED_STATE: Partial<Record<ChatLaunchPhase, NonNullable<CloudLaunchStagesUpdate["state"]>>> = {
  completed: "done",
  failed: "failed",
  // A person stopped it in this computer's own ADE: the caller shows it ended.
  cancelled: "failed",
};
const STOPPED_ON_COMPUTER = "The launch was stopped on the computer.";

/** Sends one stage report; true once it is settled (stored, or refused for good), false when it couldn't reach the server. */
export type ReportStages = (update: CloudLaunchStagesUpdate) => Promise<boolean>;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readState(file: string, logger: Logger): BootState | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    // No file yet is a first boot.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("cloud_boot_launch.state_unreadable", { error: errorText(error) });
    return null;
  }
  try {
    const parsed = JSON.parse(text) as BootState;
    return parsed && typeof parsed.launchId === "string" ? parsed : null;
  } catch (error) {
    logger.warn("cloud_boot_launch.state_unreadable", { error: errorText(error) });
    return null;
  }
}

function writeState(file: string, state: BootState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/** The two env values, taken out of this process's env so nothing it starts inherits the code. */
function takeCloudLaunchEnv(env: NodeJS.ProcessEnv = process.env): { launchId: string; joinCode: string | null } | null {
  const launchId = env[CLOUD_LAUNCH_ENV.launchId]?.trim().toLowerCase() ?? "";
  const joinCode = env[CLOUD_LAUNCH_ENV.join]?.trim() || null;
  delete env[CLOUD_LAUNCH_ENV.join];
  delete env[CLOUD_LAUNCH_ENV.launchId];
  return isUuid(launchId) ? { launchId, joinCode } : null;
}

/** The env launch a join file replaced (`takeCloudLaunch`), under `$ADE_HOME`: left alone at every later start. */
const REPLACED_ENV_LAUNCH_FILE = "cloud/launch-env-replaced";

/** The join file's values; the file is gone once this returns, read or not. */
function takeCloudLaunchJoinFile(adeDir: string, logger: Logger): { launchId: string; joinCode: string; signInOf?: string } | null {
  const file = path.join(adeDir, CLOUD_LAUNCH_JOIN_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("cloud_boot_launch.join_file_unreadable", { error: errorText(error) });
    return null;
  }
  // Gone before anything else: the code lives on only in this process's memory.
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    logger.warn("cloud_boot_launch.join_file_left", { error: errorText(error) });
  }
  try {
    const parsed = JSON.parse(text) as { launchId?: unknown; join?: unknown; signInOf?: unknown };
    const launchId = typeof parsed.launchId === "string" ? parsed.launchId.trim().toLowerCase() : "";
    const joinCode = typeof parsed.join === "string" ? parsed.join.trim() : "";
    const signInOf = typeof parsed.signInOf === "string" ? parsed.signInOf.trim() : "";
    if (isUuid(launchId) && joinCode) return { launchId, joinCode, ...(signInOf ? { signInOf } : {}) };
  } catch {
    // Read as unreadable below; the text holds the code, so it is never logged.
  }
  logger.warn("cloud_boot_launch.join_file_unreadable", { error: "not a launch" });
  return null;
}

function readReplacedEnvLaunch(adeDir: string): string | null {
  try {
    return fs.readFileSync(path.join(adeDir, REPLACED_ENV_LAUNCH_FILE), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * The launch a join file named, kept (without its code) under `$ADE_HOME`
 * once the file is gone, with the host it was read on: a brain that restarts
 * before the launch ended goes on with it. A copy of this computer (another
 * host) never takes it up.
 */
const TAKEN_FILE_LAUNCH_FILE = "cloud/launch-join-taken.json";
/** `runCloudBootLaunch`'s state, under `$ADE_HOME` (`startCloudBootLaunch`). */
const BOOT_STATE_FILE = "cloud/boot-launch.json";
/** The same for a "Sign in again", so the computer's own launch keeps its state. */
const SIGN_IN_STATE_FILE = "cloud/sign-in-again.json";

/** What a brain start runs: a launch, or a "Sign in again" of the account `signInOf` and then the computer's own launch. */
export type TakenCloudLaunch = {
  launchId: string;
  joinCode: string | null;
  signInOf?: string;
  /** With `signInOf` only: the launch a plain restart would go on with. */
  ownLaunch?: { launchId: string; joinCode: string | null } | null;
};

function noteTakenFileLaunch(adeDir: string, launchId: string, env: NodeJS.ProcessEnv, logger: Logger): void {
  const host = env[HOST_INSTANCE_ENV]?.trim();
  if (!host) return;
  try {
    const noted = path.join(adeDir, TAKEN_FILE_LAUNCH_FILE);
    fs.mkdirSync(path.dirname(noted), { recursive: true });
    fs.writeFileSync(noted, JSON.stringify({ launchId, host }), { mode: 0o600 });
  } catch (error) {
    logger.warn("cloud_boot_launch.file_launch_note_failed", { error: errorText(error) });
  }
}

/** The launch a join file named on this host, while its boot hasn't ended; the note goes once it has, or on another host. */
function takenFileLaunch(adeDir: string, env: NodeJS.ProcessEnv, logger: Logger): string | null {
  const noted = path.join(adeDir, TAKEN_FILE_LAUNCH_FILE);
  let parsed: { launchId?: unknown; host?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(noted, "utf8")) as typeof parsed;
  } catch {
    return null;
  }
  const launchId = typeof parsed.launchId === "string" && isUuid(parsed.launchId) ? parsed.launchId : null;
  const host = env[HOST_INSTANCE_ENV]?.trim();
  const boot = launchId ? readState(path.join(adeDir, BOOT_STATE_FILE), logger) : null;
  // A finished launch can still owe a CLI prompt after a restart during sign-in.
  const ended = boot?.launchId === launchId && boot?.phase === "ended" && !boot.messagesOwed;
  if (!launchId || !host || parsed.host !== host || ended) {
    fs.rmSync(noted, { force: true });
    return null;
  }
  return launchId;
}

/**
 * The server launch this computer runs at brain start: the join file a
 * server copy handed it (`CLOUD_LAUNCH_JOIN_FILE`), else its env's
 * (`takeCloudLaunchEnv`; those leave this process's env either way).
 *
 * - The file is deleted as it is read, so the code then lives only in this
 *   process's memory, as the env's does.
 * - The file wins over the env: a copy's fork can carry its original's env,
 *   whose launch is spent and names the original. That env launch is noted
 *   and left alone at every later start, so a restart after the join never
 *   takes it up (its code would be refused anyway: it names another computer).
 * - A restart after the file was read and before its launch ended goes on
 *   with that launch, with no code: signed in, it reports the launch done;
 *   not signed in, it can't join, and the server hands the file again.
 * - A file that names an account (`signInOf`) is a "Sign in again" of this
 *   same computer: it replaces no launch and is not gone on with after a
 *   restart. The computer's own launch goes on after it (`ownLaunch`).
 */
export function takeCloudLaunch(adeDir: string, logger: Logger, env: NodeJS.ProcessEnv = process.env): TakenCloudLaunch | null {
  const fromEnv = takeCloudLaunchEnv(env);
  const fromFile = takeCloudLaunchJoinFile(adeDir, logger);
  if (fromFile?.signInOf) {
    const ownLaunch = takeOwnLaunch(adeDir, logger, env, fromEnv);
    logger.info("cloud_boot_launch.sign_in_file_read", { launchId: fromFile.launchId, ownLaunch: ownLaunch?.launchId ?? null });
    return { ...fromFile, ownLaunch };
  }
  if (fromFile) {
    noteTakenFileLaunch(adeDir, fromFile.launchId, env, logger);
    if (fromEnv && fromEnv.launchId !== fromFile.launchId) {
      try {
        const noted = path.join(adeDir, REPLACED_ENV_LAUNCH_FILE);
        fs.mkdirSync(path.dirname(noted), { recursive: true });
        fs.writeFileSync(noted, `${fromEnv.launchId}\n`, { mode: 0o600 });
      } catch (error) {
        logger.warn("cloud_boot_launch.env_launch_note_failed", { error: errorText(error) });
      }
    }
    logger.info("cloud_boot_launch.join_file_read", { launchId: fromFile.launchId, replacedEnvLaunch: fromEnv?.launchId ?? null });
    return fromFile;
  }
  return takeOwnLaunch(adeDir, logger, env, fromEnv);
}

/** The launch of a start with no join file: the env's unless a file replaced it, else one a file named that hasn't ended. */
function takeOwnLaunch(adeDir: string, logger: Logger, env: NodeJS.ProcessEnv, fromEnv: { launchId: string; joinCode: string | null } | null): { launchId: string; joinCode: string | null } | null {
  const envLaunch = fromEnv && readReplacedEnvLaunch(adeDir) === fromEnv.launchId ? null : fromEnv;
  if (fromEnv && !envLaunch) logger.info("cloud_boot_launch.env_launch_replaced", { launchId: fromEnv.launchId });
  if (envLaunch) return envLaunch;
  const taken = takenFileLaunch(adeDir, env, logger);
  if (taken) logger.info("cloud_boot_launch.file_launch_resumed", { launchId: taken });
  return taken ? { launchId: taken, joinCode: null } : null;
}

const doneStage = (id: string, detail: string | null = null): CloudLaunchStage => ({ id, status: "done", detail });

/** The copy step's end. `old`: the folder came from a saved copy, and the newest code could not be put in it. */
const clonedStage = (repository: string | null, old: boolean): CloudLaunchStage => old
  ? { id: "clone", status: "warning", detail: repository, error: `${BRAND.NAME} couldn't get the newest code for this copy of the repository. It may be missing recent changes.` }
  : doneStage("clone", repository);

/** For the log: whether the folder came from a saved copy, and what its update did (`project_scaffold.snapshot_delta_failed` says why it didn't work). */
const savedCopyFields = (delta: SnapshotDeltaSyncResult | null) => ({
  snapshotUsed: delta !== null,
  ...(delta ? { snapshotUpdated: delta.ok, snapshotCommitsBehind: delta.commitsBehind, snapshotLockfileChanged: delta.lockfileChanged } : {}),
});

/**
 * The copy step as the server keeps it. The apps' cards know only "done" for
 * this step there and wait at any other word, so a warning goes as the text
 * of a step that is done. The computer's own card shows it as a warning.
 */
const serverStage = (stage: CloudLaunchStage): CloudLaunchStage => stage.id === "clone" && stage.status === "warning"
  ? doneStage("clone", stage.error ?? stage.detail)
  : stage;

/** The brain's stage rows as the server keeps them. */
function stagesOf(snapshot: ChatLaunchSnapshot): CloudLaunchStage[] {
  return snapshot.stages.map((stage) => ({ id: stage.id, status: stage.status, detail: stage.detail, error: stage.error }));
}

/** A delivery round that couldn't reach the server is tried again this much later, at most this many times. */
const OWED_MESSAGE_ROUND_MS = 2 * 60_000;
const OWED_MESSAGE_ROUNDS = 15;

/**
 * What a report says, for "has it changed": the phase and each stage's id
 * and status, plus a running stage's detail (a disk grow says "growing it to
 * N GB" there, for the phone and MCP). Never progress: a detail changes only
 * when a stage's step does, a handful of writes per launch.
 */
function reportShapeOf(phase: ChatLaunchPhase, stages: CloudLaunchStage[]): string {
  return `${phase}|${stages.map((stage) => `${stage.id}:${stage.status}${stage.status === "running" ? `:${stage.detail ?? ""}` : ""}`).join(",")}`;
}

/**
 * The lane recipe: always from the pushed copy of its branch, as every ADE
 * Cloud lane starts. A name from the prompt (`autoName`) is renamed with the AI
 * name, the lane and its branch, as a lane on the person's own computer is.
 */
/** Checkout mode requested by a Cloud boot launch (`new-lane` default, or `primary` for main checkout). */
export type CloudBootCheckoutMode = "new-lane" | "primary";

function cloudCheckoutModeOf(request: CloudServerLaunchRequest): CloudBootCheckoutMode {
  const laneRaw = (request.lane as Record<string, unknown> | undefined)?.checkoutMode;
  const launchRaw = request.launch && typeof request.launch === "object"
    ? (request.launch as Record<string, unknown>).checkoutMode
    : undefined;
  const mode = request.checkoutMode ?? laneRaw ?? launchRaw;
  return mode === "primary" ? "primary" : "new-lane";
}

function laneConfigOf(request: CloudServerLaunchRequest): ChatLaunchLaneConfig {
  // The app's pick for the lane's color; none (an older app, the web): the lane service picks one from the lane id.
  const color = cloudLaneColorOf(request.lane.color);
  if (cloudCheckoutModeOf(request) === "primary") {
    return { mode: "primary", ...(color ? { color } : {}) };
  }
  if (request.lane.existingBranch) return { mode: "existing", branchRef: request.lane.existingBranch, ...(color ? { color } : {}) };
  return {
    mode: "new",
    start: request.lane.from ? { from: "branch", branch: request.lane.from, on: "remote" } : { from: "default", on: "remote" },
    ...(request.lane.autoName === true ? { autoName: true } : {}),
    ...(color ? { color } : {}),
  };
}

/**
 * The launch as a child of the chat that asked for it on another machine, when
 * it carries that chat's grant: recorded before the chat exists, so its first
 * turn already finds where to report and with what token. The parser drops a
 * parent named any other way.
 */
function underGrantedParent(args: ChatLaunchArgs, request: CloudServerLaunchRequest): ChatLaunchArgs {
  const grant = readCloudParentGrant(request.launch);
  if (!grant) {
    // Detached helpers have no reporting rights. Stamp their origin after
    // parsing so they don't inherit settings reserved for a person's own chat.
    if (args.chat && request.madeBy?.kind === "agent") {
      return { ...args, chat: { ...args.chat, create: {
        ...args.chat.create, runtimeActor: { kind: "agent", chatSessionId: null }, noParent: true,
      } } };
    }
    return args;
  }
  if (!(args.kind === "cli" ? args.cli : args.chat)) return args;
  rememberExternalChat(grant.parentSessionId, {
    scope: null,
    machineKey: grant.machineKey,
    machineName: grant.machineName,
    permissionLevel: grant.permissionLevel,
    ...cloudGrantReportMode(grant),
  });
  // Both chat and CLI sessions reserve the launch id.
  rememberChildWakeToken(args.launchId, grant.wakeToken);
  const lineage = {
    orchestrationParentSessionId: grant.parentSessionId,
    spawnKind: grant.spawnKind,
    ...cloudGrantReportMode(grant),
  };
  if (args.kind === "cli" && args.cli) return { ...args, cli: { ...args.cli, ...lineage } };
  if (!args.chat) return args;
  return {
    ...args,
    chat: {
      ...args.chat,
      create: {
        ...withAgentMadeLead(args.chat.create),
        ...lineage,
      },
    },
  };
}

function launchFilesOf(request: CloudServerLaunchRequest) {
  const fallbackIntents = readCloudLaunchFileIntents(request.launch);
  const uploaded = request.chat?.attachments ?? request.cli?.attachments;
  const rawLaunchFiles = uploaded?.length
    ? uploaded
    : readCloudLaunchUploadedFiles(request.launch);
  return rawLaunchFiles.map((file, index) => (
    file.intent === "user_prompt" || fallbackIntents[index] !== "user_prompt"
      ? file
      : { ...file, intent: "user_prompt" as const }
  ));
}

async function expandLaunchPastes(request: CloudServerLaunchRequest, api: CloudApiClient, launchId: string) {
  const launchFiles = launchFilesOf(request);
  // Chat expands folded pastes on send. A CLI goes straight to the PTY,
  // so expand from the uploaded bytes here, never a client-supplied path.
  // Leave oversized pastes as files for CLIs that launch via argv.
  const filesToStage: typeof launchFiles = [];
  const pastes: string[] = [];
  const pasteLabel = "Pasted text:\n";
  let remaining = CLOUD_LAUNCH_MAX_PROMPT_CHARS - Buffer.byteLength(request.cli?.prompt ?? "");
  for (const file of launchFiles) {
    const size = file.sizeBytes + pasteLabel.length + 2;
    if (request.cli && file.intent === "user_prompt" && !file.contentType.startsWith("image/") && size <= remaining) {
      const bytes = Buffer.from(await api.readLaunchFile(launchId, file.fileId));
      if (bytes.includes(0)) throw new Error("The pasted prompt is not plain text. Paste it again and retry.");
      pastes.push(pasteLabel + bytes.toString("utf8"));
      remaining -= size;
    } else {
      filesToStage.push(file);
    }
  }
  if (request.cli && pastes.length) {
    const text = request.cli.prompt;
    return { filesToStage, prompt: (isProviderSlashCommandInput(text) ? [text, ...pastes] : [...pastes, text]).filter(Boolean).join("\n\n") };
  }
  return { filesToStage, prompt: request.cli?.prompt };
}

/**
 * The launch as `chat.startLaunch`'s raw payload, before `parseChatLaunchArgs`
 * checks it as it checks every other entry's. A launch from an ADE app
 * carries its own args (`request.launch`): they are the base, so its plan
 * mode, permission modes, lane template and the rest carry. The facts win
 * over them where both say something: the ids, names and kind, the lane's
 * start (always the pushed copy), the files this computer downloaded, and the
 * stages and clock of this launch.
 */
function launchPayloadOf(
  launchId: string,
  record: Pick<CloudLaunchRecord, "createdAt">,
  request: CloudServerLaunchRequest,
  attachments: SavedCloudFile[],
  priorStages: CloudLaunchStage[],
  options: { startFetched?: boolean; storedKey?: string } = {},
): Record<string, unknown> {
  const chat = request.chat;
  const endedAt = new Date().toISOString();
  const base = request.launch && typeof request.launch === "object" ? request.launch : null;
  const baseChat = base?.chat && typeof base.chat === "object" ? base.chat as Record<string, unknown> : null;
  const baseMessage = baseChat?.message && typeof baseChat.message === "object" ? baseChat.message as Record<string, unknown> : null;
  const baseLane = base?.laneConfig && typeof base.laneConfig === "object" ? base.laneConfig as Record<string, unknown> : null;
  // Links need no download: they stay as the app sent them, after the files.
  const links = (list: unknown) => (Array.isArray(list) ? list : []).filter((entry) => entry && typeof entry === "object" && (entry as { type?: unknown }).type === "image-url");
  const facts = laneConfigOf(request);
  const laneConfig: Record<string, unknown> = baseLane
    ? {
        ...baseLane,
        mode: facts.mode,
        ...(facts.mode === "primary"
          ? { branchRef: null, start: null }
          : facts.mode === "existing"
            ? { branchRef: facts.branchRef, start: null }
            : { start: { ...(baseLane.start && typeof baseLane.start === "object" ? baseLane.start : {}), ...facts.start } }),
        ...(facts.autoName ? { autoName: true } : { autoName: undefined }),
        ...(facts.color ? { color: facts.color } : {}),
      }
    : facts;
  const baseCreate = baseChat?.create && typeof baseChat.create === "object" ? baseChat.create as Record<string, unknown> : null;
  const baseModelId = typeof baseCreate?.modelId === "string"
    ? baseCreate.modelId
    : typeof baseCreate?.model === "string"
      ? baseCreate.model
      : null;
  const modelOrProviderChanged = Boolean(
    baseCreate && chat && (
      chat.switchedFrom || (typeof baseCreate.provider === "string" && baseCreate.provider !== chat.provider)
      || (baseModelId !== null && baseModelId !== chat.modelId)
    ),
  );
  // Defense-in-depth alongside `cloudAgentActions.ts` and `withCloudParentGrant`:
  // a person-made launch (without a non-person `createdBy` stamp; iOS and web
  // omit `createdBy`) carries `lead` onto the cloud computer as it is, an
  // agent's only the plain one, an automation's or an unnamed maker's none.
  const rawCreatedBy = base?.createdBy;
  const createdByAllowed = rawCreatedBy == null
    || (typeof rawCreatedBy === "object"
      && !Array.isArray(rawCreatedBy)
      && (rawCreatedBy as { kind?: unknown }).kind === "person");
  const allowLead = request.madeBy?.kind === "person" && createdByAllowed;
  const createdByKind = createdByAllowed ? null : (rawCreatedBy as { kind?: unknown }).kind;
  const agentLead = !allowLead
    && ((request.madeBy?.kind === "agent" && request.madeBy.agent !== "automation") || request.madeBy?.kind === "person")
    && (createdByAllowed || createdByKind === "agent" || createdByKind === "cli");
  const heldLead = (create: Record<string, unknown> & { lead?: unknown }): Record<string, unknown> =>
    allowLead ? create : agentLead ? withAgentMadeLead(create) : withoutLeadConfig(create);
  const baseCreateForKeep = baseCreate ? heldLead(baseCreate) : null;
  // When the user switched models or providers during sign-in, drop the old
  // model's effort/fast options so the replacement model starts cleanly.
  const keptBaseCreate = baseCreateForKeep
    ? Object.fromEntries(
      Object.entries(baseCreateForKeep).filter(([key]) =>
        key !== "cloudKeyVersion" && (!modelOrProviderChanged || !["reasoningEffort", "fastMode", "presetId", "credentialId", "instanceId"].includes(key)),
      ),
    )
    : {};
  const baseCli = base?.cli as ChatLaunchArgs["cli"];
  const baseWithoutLead = (() => {
    if (!base || allowLead) return base;
    const topClean = withoutLeadConfig(base as Record<string, unknown> & { lead?: unknown });
    if (!chat && baseChat && baseCreate && "lead" in baseCreate) {
      return {
        ...topClean,
        chat: {
          ...baseChat,
          create: heldLead(baseCreate),
        },
      };
    }
    return topClean;
  })();
  // An older app built the server's word from `permissionMode` alone, so a
  // pick made in the provider's own fields (Claude's full access) arrived as
  // the fallback "default" and the chat started asking. That fallback never
  // replaces the app's own access fields; any other word is the pick (the
  // phone sends its word only there, e.g. "plan" beside Muse's mode).
  const baseNamesAccess = Boolean(baseCreate && chat)
    && (baseCreate!.provider == null || baseCreate!.provider === chat!.provider)
    && providerFieldsNameAccess({ ...baseCreate, provider: chat!.provider } as SessionPermissionFields);
  const keepBaseAccess = chat?.permissions === "default" && baseNamesAccess;
  // The clone can finish while the computer is still reporting a selection.
  // Persist the same pin on that initial launch and on the confirmed route.
  // A confirmed Settings default still needs consent at the host's insert
  // boundary. A credential override would bypass the host's automatic check.
  const chatCredentialId = chat?.automaticCloudKey ? undefined : chat?.credentialId ?? options.storedKey;
  const chatPayload = chat
    ? {
        chat: {
          create: {
            ...keptBaseCreate,
            // The readiness gate already resolved the key. A change to account
            // defaults while setup ran must not change billing on first send.
            ...(!chat.automaticCloudKey && (["claude", "codex", "antigravity", "grok"].includes(chat.provider) || request.disableAutomaticApiKey
              || (request.madeBy && request.madeBy.kind !== "person")) ? { disableAutomaticApiKey: true } : {}),
            ...(chatCredentialId ? { credentialId: chatCredentialId } : {}),
            ...((chat.automaticCloudKey || chatCredentialId === "default") && isCloudKeyVersion(chat.cloudKeyVersion)
              ? { cloudKeyVersion: chat.cloudKeyVersion } : {}),
            provider: chat.provider,
            model: chat.modelId,
            modelId: chat.modelId,
            ...(chat.effort ? { reasoningEffort: chat.effort } : {}),
            ...(keepBaseAccess ? {} : { permissionMode: chat.permissions }),
            ...(chat.fast ? { fastMode: true } : {}),
          },
          message: {
            ...(baseMessage ?? {}),
            text: chat.prompt,
            attachments: [...attachments, ...links(baseMessage?.attachments)],
          },
        },
      }
    : {};
  return {
    ...(baseWithoutLead ?? {}),
    // A CLI launch reaches the server as the lane, with `cli` kept in the app's own args.
    kind: request.cli || (request.kind === "lane" && base?.kind === "cli") ? "cli" : request.kind,
    ...(request.cli ? {
      provider: request.cli.provider,
      modelId: request.cli.modelId,
      // A provider switch keeps the permission ceiling, never a preset,
      // credential, or native flags from the previous provider.
      ...(request.cli.switchedFrom || request.cli.cloudKeyVersion || options.storedKey ? { cli: {
        ...(!request.cli.switchedFrom ? baseCli : {
          automationId: baseCli?.automationId,
          automationRunId: baseCli?.automationRunId,
          surface: baseCli?.surface,
        }),
        cloudKeyVersion: request.cli.cloudKeyVersion,
        ...(options.storedKey ? { credentialId: options.storedKey } : {}),
        permissionMode: baseCli?.permissionMode,
        workGroup: baseCli?.workGroup,
      } } : {}),
    } : {}),
    mode: "background",
    launchId,
    // The server's launch start: the card's total counts making the computer, the join and the clone too.
    ...(Number.isFinite(record.createdAt) ? { setupStartedAt: new Date(record.createdAt).toISOString() } : {}),
    laneId: request.lane.id,
    laneName: request.lane.name,
    prompt: request.cli?.prompt ?? chat?.prompt ?? (typeof base?.prompt === "string" ? base.prompt : ""),
    attachments: [...attachments, ...links(base?.attachments)],
    laneConfig,
    ...(chat ? { provider: chat.provider, modelId: chat.modelId } : {}),
    ...chatPayload,
    // Never a target again: this computer is the launch's.
    cloud: null,
    priorStages: priorStages.map((stage) => ({ id: stage.id, status: stage.status, endedAt, detail: stage.detail ?? null, error: stage.error ?? null })),
    // The clone just fetched the default branch a new lane starts from: no second fetch. Always
    // written, so an app's own args never carry one in.
    startFetched: options.startFetched === true && facts.mode === "new" && facts.start?.from === "default" ? true : undefined,
  };
}

/** A client constraint cannot take the place of the account's verified pin. */
function checkCloudChatPin(request: CloudServerLaunchRequest): void {
  const chat = request.chat;
  const create = (request.launch as Partial<ChatLaunchArgs> | undefined)?.chat?.create;
  if (chat?.expectedCloudKeyVersion !== undefined
    || (chat?.automaticCloudKey && (!isCloudKeyVersion(chat.cloudKeyVersion) || !allowsAutomaticCloudKey(request)))
    || (!chat?.switchedFrom && create?.cloudKeyVersion !== undefined
      && (!chat || !isCloudKeyVersion(create.cloudKeyVersion) || create.cloudKeyVersion !== chat.cloudKeyVersion
        || (chat.automaticCloudKey ? create.credentialId != null : create.credentialId !== "default" || chat.credentialId !== "default")
        || create.instanceId || create.presetId || create.presetSnapshot || create.connectionKeyVersion !== undefined
        || create.openCodeSelection !== undefined || (create.provider != null && create.provider !== chat.provider)
        || [create.model, create.modelId].some(model => model != null && model !== chat.modelId)))) {
    throw new Error("The selected Cloud key changed or is unavailable. Start a new launch to choose a key.");
  }
}

/** The account has one launch record. Serialize writes and merge the latest
 * setup rows with any active sign-in so neither can hide the other. */
function beginLaunchSignIn(
  deps: CloudBootLaunchDeps,
  request: CloudServerLaunchRequest,
  startStages: CloudLaunchStage[],
  existing: CloudLaunchRecord["signIn"],
  report: ReportStages,
  sleep: (ms: number) => Promise<void>,
) {
  // Native SDK chats wait for scoped keys without opening a terminal
  // subscription sign-in sheet. The host still enforces billing policy.
  const launch = request.launch as Partial<ChatLaunchArgs> | undefined;
  let planChat = isPlanProvider(request.chat?.provider) && providerPlanOn(request.chat.provider)
    && !request.chat.automaticCloudKey && !request.chat.credentialId && !request.chat.cloudKeyVersion
    && !launch?.chat?.create?.credentialId && !launch?.chat?.create?.presetId;
  const isNativeSdkChat = (request.chat?.automaticCloudKey || (isPlanProvider(request.chat?.provider) && !planChat))
    && request.continueChat?.kind !== "cli";
  // A continued CLI copy is a CLI route too (its `cli` is left out): its subscription is the CLI's to use.
  const cliRoute = Boolean(request.cli) || request.continueChat?.kind === "cli";
  const target = request.chat ?? request.cli;
  const controller = new AbortController();
  let progress = startStages;
  let storedKey: string | undefined;
  // A signed-in Google account is never evidence for a pinned Gemini key.
  // Require positive selection of the exact default slot on both reads.
  const checkDefault = async () => {
    const chat = request.chat;
    if (!chat || !allowsAutomaticCloudKey(request) || !isCloudKeyVersion(chat.cloudKeyVersion) || !deps.providerReady) {
      throw new Error("Start a new chat to confirm the Cloud default key.");
    }
    let selected: string | undefined;
    const state = await deps.providerReady(chat.provider, {
      cli: false, fresh: true, model: chat.modelId, cloudKeyVersion: chat.cloudKeyVersion,
      useStoredKey: id => { selected = id; },
    });
    if (state === "ready" && selected === "default") return "ready" as const;
    if (typeof state === "object") return state;
    return { kind: "failed" as const, error: "The Cloud default key changed or is unavailable." };
  };
  let waiting: CloudLaunchStagesUpdate | null = existing && target && !isNativeSdkChat && deps.providerReady ? {
    state: "waiting_for_sign_in", signIn: existing,
    stages: [{ id: SIGN_IN_STAGE, status: "running", detail: existing.label }],
  } : null;
  let reports = Promise.resolve(true);
  let attempt = new AbortController();
  let checking = Boolean(target && !isNativeSdkChat && deps.providerReady);
  const send = (update: CloudLaunchStagesUpdate, reporter = report) => {
    reports = reports.then(() => reporter(update));
    return reports;
  };
  const setupReport = (update: CloudLaunchStagesUpdate, reporter = report) => {
    progress = update.stages ?? progress;
    if (update.state === "failed" || update.state === "done") {
      attempt.abort();
      waiting = null;
    } else if (waiting) {
      const row = waiting.stages?.find((stage) => stage.id === SIGN_IN_STAGE);
      return send({ ...update, state: "waiting_for_sign_in", signIn: waiting.signIn,
        stages: row ? [...progress, row] : progress }, reporter);
    } else if (checking) {
      // A fast clone can finish before the initial login sync. The account
      // still owns the card until it knows whether to show sign-in.
      return send({ ...update, stages: [...progress, { id: SIGN_IN_STAGE, status: "pending" }] }, reporter);
    }
    return send(update, reporter);
  };
  const check = async (current: AbortController, expiresAt?: number | null): Promise<void> => {
    const deadline = Math.min(expiresAt ?? Infinity, Date.now() + cloudSignInWaitMsFor(request));
    const signal = AbortSignal.any([controller.signal, current.signal]);
    checkCloudChatPin(request);
    if (!target) return;
    // Project setup binds the scoped connection store. Validate the shape
    // now, and run the fresh check in ready() after that binding exists.
    if (cloudLaunchConnection(request)) return;
    const allowNewKey = () => !planChat && !cloudLaunchIsAutomated(request) && !cliRoute && !existing && !target.switchedFrom && !request.launch?.parentGrant
      && !request.disableAutomaticApiKey && !launch?.chat?.create?.disableAutomaticApiKey
      && !request.continueChat && (!request.madeBy || request.madeBy.kind === "person");
    // Scheduled launches have no account bearer at provisioning. Capture the
    // host's first eligible revision before setup, then check it like any pin.
    const keyRoute = () => ({
      cloudKeyVersion: target.cloudKeyVersion,
      onKeyVersion: request.madeBy?.kind === "automation" ? (version: string) => {
        const selected = request.chat?.credentialId ?? (request.cli && !target.switchedFrom ? launch?.cli?.credentialId : undefined);
        if (!signal.aborted && selected === "default" && !target.cloudKeyVersion && isCloudKeyVersion(version)) {
          target.cloudKeyVersion = version;
        }
      } : undefined,
    });
    const checkCancelledAfterSync = async (): Promise<boolean> => {
      if (signal.aborted) return true;
      const api = deps.api();
      if (!api) return false;
      const cancelReadBy = Math.min(deadline, Date.now() + 5_000);
      const readOnce = async (): Promise<boolean | null> => {
        const left = cancelReadBy - Date.now();
        if (left <= 0) return null;
        const latest = await withTimeout(
          api.launchStatus(deps.launchId).catch((error: unknown) => {
            deps.logger.warn("cloud_boot_launch.sign_in_launch_read_failed", {
              launchId: deps.launchId, error: errorText(error),
            });
            return null;
          }),
          left,
        );
        if (!latest) return null;
        return latest.state === "cancelled" || latest.state === "done" || latest.state === "failed";
      };
      let cancelled = await readOnce();
      while (cancelled === null && !signal.aborted && Date.now() + 500 < cancelReadBy) {
        await sleep(500);
        cancelled = await readOnce();
      }
      if (cancelled === null) {
        deps.logger.warn("cloud_boot_launch.cancel_read_unavailable", { launchId: deps.launchId, provider: target.provider });
      }
      return signal.aborted || cancelled === true;
    };
    const syncLogin = async () => {
      if (!deps.waitForProviderLoginSync || signal.aborted) return;
      const syncWaitMs = Math.max(0, Math.min(INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS, deadline - Date.now()));
      await withTimeout(
        deps.waitForProviderLoginSync(target.provider).catch((error: unknown) => {
          deps.logger.warn("cloud_boot_launch.provider_login_sync_wait_failed", {
            launchId: deps.launchId, provider: target.provider, error: errorText(error),
          });
        }),
        syncWaitMs,
      );
      if (await checkCancelledAfterSync()) throw new Error(STOPPED_ON_COMPUTER);
    };
    if (request.chat?.automaticCloudKey) {
      if (!allowNewKey()) throw new Error("Start a new chat to confirm the Cloud default key.");
      let result = await checkDefault();
      if (result !== "ready" && deps.waitForProviderLoginSync && !signal.aborted) {
        await syncLogin();
        result = await checkDefault();
      }
      if (result !== "ready") throw new Error(result.error);
      if (!signal.aborted) storedKey = "default";
      return;
    }
    if (isNativeSdkChat || (planChat && !cliRoute)) {
      const controls = target.switchedFrom ? undefined : launch?.chat?.create;
      // A continued chat restores on its saved route only (`continueChat` names no account), so a named
      // account here would silently come back on the default one. Refused at boot, ready or not.
      const namedAccount = typeof controls?.instanceId === "string" ? controls.instanceId.trim() : "";
      if (request.continueChat && namedAccount && namedAccount !== defaultProviderInstanceId(target.provider as "claude" | "codex")) {
        throw new Error(`${BRAND.CLOUD_NAME} can't continue this chat on its named ${target.provider === "codex" ? "Codex" : "Claude"} account. Start a new chat on that account, or continue it on the default account.`);
      }
    }
    if (isNativeSdkChat) {
      const controls = target.switchedFrom ? undefined : launch?.chat?.create;
      const route = {
        ...keyRoute(),
        cli: false,
        presetId: controls?.presetId,
        credentialId: request.chat?.credentialId ?? controls?.credentialId,
        instanceId: controls?.instanceId,
        useStoredKey: !allowNewKey() ? undefined : (credentialId: string) => {
          if (!signal.aborted) storedKey = credentialId;
        },
      };
      // A wake request often has only the model. The key or preset lives
      // in the saved chat. Sync it before restore, but never probe the
      // machine's unrelated default subscription in its place.
      const savedRoute = request.continueChat && !route.credentialId && !route.presetId && !route.cloudKeyVersion;
      const initial = !savedRoute && deps.providerReady
        ? await deps.providerReady(target.provider, { ...route, fresh: true, model: target.modelId })
        : "missing";
      let result = initial;
      if (initial !== "ready" && deps.waitForProviderLoginSync && !signal.aborted) {
        await syncLogin();
        if (!savedRoute && deps.providerReady) {
          result = await deps.providerReady(target.provider, { ...route, fresh: true, model: target.modelId });
        }
      }
      if (typeof result === "object") throw new Error(result.error);
      if (result !== "ready" && (target.switchedFrom || route.credentialId)) throw new Error("The selected Cloud key is unavailable.");
      // A restore validates the saved route at its own destination preflight.
      let fallThroughToPlanSignIn = false;
      if (deps.providerReady && result === "missing" && !request.continueChat) {
        if (isPlanProvider(target.provider) && !providerPlanReadKnown() && providerPlanMayBeOn(target.provider) && !route.presetId) {
          await refreshProviderPlan(
            target.provider,
            (error) => deps.logger.warn("cloud_boot_launch.provider_plan_unread", { launchId: deps.launchId, error: errorText(error) }),
            0,
          );
          if (signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
          if (!providerPlanReadKnown()) {
            throw new Error(`This computer couldn't reach your ${BRAND.NAME} account to check your subscription. Start again.`);
          }
          if (providerPlanOn(target.provider)) {
            planChat = true;
            const afterPlan = await deps.providerReady(target.provider, { ...route, useStoredKey: undefined, fresh: true, model: target.modelId });
            if (afterPlan === "ready") return;
            if (typeof afterPlan === "object") throw new Error(afterPlan.error);
            fallThroughToPlanSignIn = true;
          }
        }
        if (!fallThroughToPlanSignIn) throw new Error(cliOnlySubscriptionSentence(target.provider));
      }
      if (!fallThroughToPlanSignIn) return;
    }
    const providerReady = deps.providerReady;
    if (!providerReady) return;
    const signInReport: ReportStages = (update) => {
      if (signal.aborted) return Promise.resolve(false);
      waiting = update.state === "waiting_for_sign_in" ? update : null;
      const row = update.stages?.find((stage) => stage.id === SIGN_IN_STAGE);
      return send({ ...update, stages: row ? [...progress, row] : progress });
    };
    const waitMs = Math.max(0, deadline - Date.now());
    const run = async () => {
      // Every provider choice shares the original wait deadline.
      for (let switches = 0; switches <= 6; switches++) {
        const controls = target.switchedFrom ? undefined : request.cli ? launch?.cli : launch?.chat?.create;
        // A continued CLI or Gemini chat can need an interactive sign-in.
        // Probe the saved route before offering one, without copying a key
        // choice onto a switched model. Restore reads the authoritative row.
        let presetId = controls?.presetId;
        let credentialId = request.chat?.credentialId ?? controls?.credentialId;
        let accountId = controls?.instanceId;
        let githubOnly = target.provider === "copilot" && controls?.disableAutomaticApiKey === true;
        const pending = request.continueChat;
        if (pending && !target.switchedFrom && !credentialId && !presetId && !controls?.instanceId) {
          const readRoute = async () => {
            const api = deps.api();
            if (!api) return null;
            const { machineKey, chatId } = pending;
            if (pending.kind === "cli") {
              const copy = await api.savedSession(machineKey, chatId);
              return copy?.session.toolType === target.provider ? copy.session.cliRoute : null;
            }
            const copy = await api.savedChat({ machineKey, chatId, limit: 1 });
            return copy?.chat.provider === target.provider ? copy.chat.settings : null;
          };
          const route = await withTimeout(readRoute(), Math.max(0, Math.min(5_000, deadline - Date.now())));
          if (signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
          if (route?.requiresLocalKey) throw new Error("Choose a sign-in on this computer before continuing.");
          presetId = route?.presetId ?? undefined;
          credentialId = route?.credentialId ?? undefined;
          accountId = route?.cloudAccount;
          if (target.provider === "copilot" && route && "disableAutomaticApiKey" in route && route.disableAutomaticApiKey === true) {
            githubOnly = true;
          }
          if (credentialId || presetId) await syncLogin();
        }
        storedKey = undefined;
        const outcome: SignInWait = await waitForProviderSignIn(deps, target.provider, signInReport,
          startStages, sleep, target.modelId, Math.max(0, deadline - Date.now()), signal, {
            ...keyRoute(),
            cli: cliRoute,
            ...(githubOnly && !credentialId && !presetId ? { githubOnly: true } : {}),
            presetId, credentialId, instanceId: accountId,
            useStoredKey: !allowNewKey() || switches > 0 ? undefined : (credentialId) => {
              // Launch on the route that actually passed readiness, even when the key arrived mid-wait.
              if (!signal.aborted) storedKey = credentialId;
            },
          });
        if (signal.aborted || outcome.kind === "cancelled") throw new Error(STOPPED_ON_COMPUTER);
        if (outcome.kind === "failed") throw new Error(outcome.error);
        if (outcome.kind === "ready") {
          if ((switches || existing) && !outcome.waited) {
            await signInReport({ state: "joined", stages: [doneStage(SIGN_IN_STAGE, target.provider)] });
          }
          return;
        }
        target.switchedFrom ??= { provider: target.provider, modelId: target.modelId };
        target.provider = outcome.provider;
        target.modelId = outcome.model;
        if (request.cli) delete request.cli.cloudKeyVersion;
        if (request.chat) {
          delete request.chat.automaticCloudKey;
          request.chat.credentialId = outcome.credentialId;
          request.chat.cloudKeyVersion = outcome.cloudKeyVersion;
          request.chat.effort = null;
          request.chat.fast = false;
          const planProvider = isPlanProvider(target.provider) ? target.provider : null;
          let plan = planProvider !== null && !outcome.credentialId && await refreshProviderPlan(planProvider);
          if (planProvider !== null && !outcome.credentialId && !plan && !providerPlanReadKnown() && providerPlanMayBeOn(planProvider)) {
            plan = await refreshProviderPlan(planProvider, undefined, 0);
          }
          if (request.continueChat?.kind !== "cli" && ((planProvider && !plan)
            || (outcome.credentialId === "default" && (target.provider === "antigravity" || target.provider === "grok")))) {
            storedKey = undefined;
            await syncLogin();
            const nextState = await providerReady(target.provider, {
              fresh: true,
              cli: false,
              model: target.modelId,
              ...keyRoute(),
              credentialId: outcome.credentialId,
            });
            if (signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
            if (nextState === "ready") {
              await signInReport({ state: "joined", stages: [doneStage(SIGN_IN_STAGE, target.provider)] });
              return;
            }
            const refusal = typeof nextState === "object"
              ? nextState.error
              : planProvider
                ? (!providerPlanReadKnown() && providerPlanMayBeOn(planProvider)
                  ? `This computer couldn't reach your ${BRAND.NAME} account to check your subscription. Start again.`
                  : cliOnlySubscriptionSentence(planProvider))
                : "The selected Cloud API key is unavailable.";
            throw new Error(refusal);
          }
        }
      }
      throw new Error("Too many model switches during sign-in. Start again with the model you want.");
    };
    deps.onSignInWait?.(true);
    try {
      await (deps.holdFor?.("provider_sign_in", waitMs + 10 * 60_000, run) ?? run());
    } finally {
      if (attempt === current) {
        checking = false;
        deps.onSignInWait?.(false);
      }
    }
  };
  // Capture a rejection even if the clone is still running. A retry after a
  // setup failure starts a fresh check instead of using an aborted one.
  const start = (expiresAt?: number | null, current = attempt) => check(current, expiresAt)
    .then(async () => {
      if (storedKey !== "default" || !request.chat || request.chat.credentialId || current.signal.aborted
        || !["claude", "codex", "antigravity", "grok"].includes(request.chat.provider)) return;
      const api = deps.api();
      if (!api) throw new Error("Could not save the selected Cloud key.");
      const { provider, modelId, cloudKeyVersion } = request.chat;
      if (!isCloudKeyVersion(cloudKeyVersion)) throw new Error("Start a new launch to confirm the selected Cloud key.");
      // A lost response may mean the idempotent write already landed. Re-read
      // a conflict before retrying, including on the final attempt.
      const stopped = () => controller.signal.aborted || current.signal.aborted;
      let retries = 0;
      const retry = async (error: unknown) => {
        if (stopped() || retries >= 3) throw error;
        await sleep(250 * 2 ** retries++);
      };
      const readAfterConflict = async (): Promise<CloudLaunchRecord> => {
        while (!stopped()) {
          try {
            return await api.launchStatus(deps.launchId);
          } catch (error) {
            if (isFinalRefusal(error)) throw error;
            await retry(error);
          }
        }
        throw new Error(STOPPED_ON_COMPUTER);
      };
      for (;;) {
        if (stopped()) throw new Error(STOPPED_ON_COMPUTER);
        try {
          await api.reportLaunchStages(deps.launchId, { selectedKey: { provider, credentialId: "default", cloudKeyVersion } });
          break;
        } catch (error) {
          if (error instanceof CloudApiError && error.status === 409) {
            // Don't repeat a conflicted write until we know the route is unchanged.
            const latest = await readAfterConflict();
            const chat = latest.request?.chat;
            if (latest.request) checkCloudChatPin(latest.request);
            const controls = (latest.request?.launch as Partial<ChatLaunchArgs> | undefined)?.chat?.create;
            if (stopped() || ["done", "cancelled", "failed", "retrying"].includes(latest.state)
              || chat?.automaticCloudKey !== request.chat.automaticCloudKey
              || !chat || chat.provider !== provider || chat.modelId !== modelId || chat.cloudKeyVersion !== cloudKeyVersion
              || latest.request?.disableAutomaticApiKey || latest.request?.continueChat
              || (!chat.switchedFrom && (controls?.instanceId || controls?.presetId || controls?.disableAutomaticApiKey))) throw error;
            if (chat.credentialId === "default") break;
            if (chat.credentialId || (!chat.switchedFrom && controls?.credentialId)) throw error;
          } else if (isFinalRefusal(error)) throw error;
          await retry(error);
        }
      }
      if (stopped()) throw new Error(STOPPED_ON_COMPUTER);
      request.chat.credentialId = "default";
    })
    .then(() => null, (error: unknown) => new Error(errorText(error)));
  let signIn = start(existing?.expiresAt);
  return {
    controller, setupReport, get storedKey() { return storedKey; }, settled: () => reports,
    ready: async (signal: AbortSignal) => {
      if (signal.aborted || controller.signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
      if (attempt.signal.aborted) {
        // A setup retry rechecks the original route. A key that arrived
        // after the failure cannot become a new billing choice.
        request.disableAutomaticApiKey = true;
        attempt = new AbortController();
        checking = true;
        signIn = start();
      }
      signal.addEventListener("abort", () => controller.abort(), { once: true });
      const error = await signIn;
      if (error) throw error;
      if (request.chat?.automaticCloudKey) {
        const result = await checkDefault();
        if (signal.aborted || controller.signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
        if (result !== "ready") throw new Error(result.error);
        return;
      }
      const direct = cloudLaunchConnection(request);
      if (direct) {
        const ready = await deps.providerReady?.(direct.route.harness, {
          cli: direct.mode === "cli", fresh: true, model: target?.modelId, presetId: direct.presetId,
          continuing: !!request.continueChat,
          ...(direct.route.harness === "opencode" ? {
            openCodeSelection: direct.openCodeSelection, connectionKeyVersion: direct.route.revision,
          } : {}),
        });
        if (signal.aborted || controller.signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
        if (ready !== "ready") throw new Error(typeof ready === "object" ? ready.error : "This computer couldn't verify the selected API connection.");
        return;
      }
      // The clone can outlive the first key check. A default credential id
      // alone does not identify the key that the person agreed to use.
      if (!target || request.continueChat || !["claude", "codex", "antigravity", "grok"].includes(target.provider)) return;
      const controls = target.switchedFrom ? undefined : request.cli ? launch?.cli : launch?.chat?.create;
      if ((request.chat?.credentialId ?? controls?.credentialId) !== "default" || controls?.presetId) return;
      if (!isCloudKeyVersion(target.cloudKeyVersion)) throw new Error("Start a new launch to confirm the selected Cloud key.");
      const ready = await deps.providerReady?.(target.provider, {
        cli: cliRoute, fresh: true, model: target.modelId, credentialId: "default", cloudKeyVersion: target.cloudKeyVersion,
      });
      if (signal.aborted || controller.signal.aborted) throw new Error(STOPPED_ON_COMPUTER);
      if (ready !== "ready") throw new Error(typeof ready === "object" ? ready.error : "The selected Cloud key is unavailable.");
    },
  };
}

export async function runCloudBootLaunch(deps: CloudBootLaunchDeps): Promise<void> {
  const { launchId, logger } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const state = readState(deps.stateFile, logger);
  const known = state?.launchId === launchId ? state : null;
  // An automation's run can go on for long after its launch.
  if (known?.phase === "ended") deps.onSettingUp?.(false);
  // Messages a chat was still owed when the last boot stopped go first.
  if (known?.messagesOwed && known.projectId) await deliverOwedMessages(deps, known.projectId, known.messagesOwed, sleep);
  if (known?.phase === "ended") {
    // A setup failure whose report never landed: the caller (and an automation's run) still waits for it.
    if (known.unsent) {
      if (await reportFinal(stageReporter(deps), known.unsent, sleep)) {
        writeState(deps.stateFile, { launchId, phase: "ended", projectId: known.projectId ?? null });
        logger.info("cloud_boot_launch.final_report_resent", { launchId });
      } else {
        logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: "resend" });
      }
      return;
    }
    // A restart after the hand-off: an automation's run may still owe its end.
    if (known.projectId) await reportAutomationRunEnd(deps, known.projectId);
    return;
  }
  const hold = deps.hold ?? (<T>(run: () => Promise<T>) => run());
  // The copy starts right after the sign-in, beside this computer's own registration. DAEX's
  // server gives no Git sign-in for a project it keeps before that lands, so the copy asks again.
  const setUpProject = async (originUrl: string, options: { partialClone: boolean }) => {
    const giveUpAt = Date.now() + REGISTRATION_WAIT_MS;
    for (let tries = 1; ; tries += 1) {
      try {
        const project = await deps.setUpProject(originUrl, { ...options, updateSavedCopy: !known?.savedCopy });
        if (project.snapshotSync) writeState(deps.stateFile, { launchId, phase: "joining", savedCopy: project.snapshotSync });
        return project;
      } catch (error) {
        if (Date.now() >= giveUpAt || !isCodedError(error, DAEX_COMPUTER_NOT_REGISTERED_CODE)) throw error;
        logger.info("cloud_boot_launch.clone_waits_for_registration", { launchId, tries });
        await sleep(REGISTRATION_RETRY_MS);
      }
    }
  };
  const report = stageReporter(deps);

  if (known?.phase === "handed_off" && known.projectId) {
    await follow(deps, known.projectId, report, known.reported ?? "");
    await reportAutomationRunEnd(deps, known.projectId);
    return;
  }

  // The folder this boot cloned into, for the history fill after the launch is set up.
  // Set inside `hold`'s callback, which TypeScript's narrowing does not follow.
  let setUpRoot = null as string | null;
  let snapshotDelta = null as SnapshotDeltaSyncResult | null;
  let launchRepoOrigin = null as string | null;
  let launchSetupKey = "" as string;
  let handedOff = null as { projectId: string; followed: Promise<FollowOutcome> } | null;
  await hold(async () => {
    // Before the join, so a restart mid-sign-in finds a launch in progress here.
    writeState(deps.stateFile, { launchId, phase: "joining", ...(known?.savedCopy ? { savedCopy: known.savedCopy } : {}) });
    if (!deps.account.isSignedIn()) {
      const joined = await joinCloudBootLaunch(deps, sleep);
      if (!joined) return;
    }
    // Start afterJoin (identify + sleep setup + machine-key recording) so it
    // overlaps with `launchStatus` and `git clone` for chat/lane launches,
    // while `machine`/`bot` launches await it before reporting `done`.
    const afterJoinDone = (deps.afterJoin?.() ?? Promise.resolve()).catch((error: unknown) => {
      logger.warn("cloud_boot_launch.after_join_failed", { launchId, error: errorText(error) });
    });

    const api = deps.api();
    if (!api) {
      logger.warn("cloud_boot_launch.no_account_server", { launchId });
      await afterJoinDone;
      return;
    }
    const record = await api.launchStatus(launchId);
    if (record.kind === "machine" || record.kind === "bot" || record.kind === "runner") {
      // A computer with nothing on it (a move's new computer), a scout's home,
      // or a borrowed local-chat runner: sign in and publish `ade_machine_key`
      // first, then (for a runner naming a repository) warm-clone the repo from
      // its snapshot before reporting `done` so the calling chat can drive it.
      await afterJoinDone;
      if (record.state === "cancelled" || record.state === "done" || record.state === "failed") {
        writeState(deps.stateFile, { launchId, phase: "ended" });
        return;
      }
      const stages: CloudLaunchStage[] = [doneStage("computer"), doneStage("join")];
      const runnerOrigin = record.kind === "runner" ? record.runner?.projectOrigin?.trim() || null : null;
      let runnerProjectId: string | null = null;
      if (runnerOrigin) {
        const repoLabel = repositoryLabel(runnerOrigin);
        await report({ state: "joined", stages: [...stages, { id: "clone", status: "running", detail: repoLabel }] });
        try {
          const cloned = await setUpProject(`https://${runnerOrigin}.git`, { partialClone: true });
          runnerProjectId = cloned.projectId;
          if (cloned.rootPath) deps.fillCloneHistory?.(cloned.rootPath);
          const savedCopy = cloned.snapshotSync ?? known?.savedCopy ?? null;
          logger.info("cloud_boot_launch.clone_done", { launchId, kind: "runner", freshClone: cloned.freshClone === true, ...savedCopyFields(savedCopy) });
          stages.push(clonedStage(repoLabel, savedCopy?.ok === false));
        } catch (error) {
          // Best effort: the local chat can still push its work copy even if
          // GitHub warm-clone failed (e.g. a local-only or non-GitHub repo).
          logger.warn("cloud_boot_launch.runner_clone_skipped", { launchId, origin: runnerOrigin, error: errorText(error) });
        }
      }
      if (record.kind === "runner" && !runnerProjectId) {
        try {
          const workspace = deps.ensureRunnerWorkspace?.();
          if (workspace) {
            runnerProjectId = workspace.projectId;
            logger.info("cloud_boot_launch.runner_workspace_ready", { launchId, projectId: workspace.projectId });
          }
        } catch (error) {
          logger.warn("cloud_boot_launch.runner_workspace_failed", { launchId, error: errorText(error) });
        }
      }
      const update: CloudLaunchStagesUpdate = { state: "done", stages };
      const landed = await reportFinal(report, update, sleep);
      if (!landed) logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: record.kind });
      writeState(deps.stateFile, { launchId, phase: "ended", ...(landed ? {} : { unsent: update }) });
      return;
    }
    if (record.state === "cancelled" || record.state === "done" || record.state === "failed" || !record.request) {
      await afterJoinDone;
      writeState(deps.stateFile, { launchId, phase: "ended" });
      return;
    }
    const request = record.request;
    const legacy = request.launch;
    if (!request.cli && request.kind === "lane" && legacy?.kind === "cli" && typeof legacy.provider === "string") {
      request.cli = {
        provider: legacy.provider,
        modelId: typeof legacy.modelId === "string" ? legacy.modelId : "",
        prompt: typeof legacy.prompt === "string" ? legacy.prompt : "",
      };
    }
    // A new computer has no agent tools yet: the launch's own downloads now,
    // beside the clone and the setup, not inside the first turn.
    const agent = launchAgentOf(request);
    if (agent && deps.prefetchAgentTools) {
      try {
        deps.prefetchAgentTools(agent);
      } catch (error) {
        logger.warn("cloud_boot_launch.tools_prefetch_failed", { launchId, error: errorText(error) });
      }
    }
    const computerStage = doneStage("computer");
    const joinStage = doneStage("join");
    const github = request.project.origin.startsWith("github.com/");
    const repository = repositoryLabel(request.project.origin);
    const startStages: CloudLaunchStage[] = [computerStage, joinStage, { id: "clone", status: "running", detail: repository }];
    // A restart during sign-in must not report success (and charge the wait) before rechecking.
    if (record.state !== "waiting_for_sign_in") await report({ state: "joined", stages: startStages });
    // The account is signed in here by now. Retry a transient boot read before deciding whether a subscription can run in Chat.
    const launchControls = (request.launch as Partial<ChatLaunchArgs> | undefined)?.chat?.create;
    const explicitChatKeyOrPreset = Boolean(
      request.chat?.automaticCloudKey || request.chat?.credentialId || request.chat?.cloudKeyVersion
      || launchControls?.credentialId || launchControls?.presetId,
    );
    if (isPlanProvider(request.chat?.provider) && request.continueChat?.kind !== "cli" && !explicitChatKeyOrPreset) {
      const chatProvider = request.chat.provider;
      const retryDelaysMs = [1_000, 2_000];
      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        await refreshProviderPlan(
          chatProvider,
          (error) => logger.warn("cloud_boot_launch.provider_plan_unread", { launchId, attempt, error: errorText(error) }),
          attempt === 0 ? undefined : 0,
        );
        if (providerPlanReadKnown() || !providerPlanMayBeOn(chatProvider)) break;
        const delay = retryDelaysMs[attempt];
        if (delay !== undefined) await sleep(delay);
      }
    }
    const providerGate = beginLaunchSignIn(deps, request, startStages, record.state === "waiting_for_sign_in" ? record.signIn : null, report, sleep);
    const { controller, setupReport } = providerGate;

    let project: { projectId: string; rootPath: string; freshClone?: boolean; snapshotSync?: SnapshotDeltaSyncResult | null };
    const primary = cloudCheckoutModeOf(request) === "primary";
    const cloneStartedAt = Date.now();
    try {
      project = await setUpProject(`https://${request.project.origin}.git`, { partialClone: !primary });
    } catch (error) {
      controller.abort();
      await providerGate.settled();
      const raw = errorText(error);
      const kind = expectedErrorKind(error);
      const sentence = github && /repository not found|authentication failed|could not read username|permission denied|access denied|returned error: 40[34]/i.test(raw)
        ? `The new computer can't read this repository. Check that ${BRAND.CLOUD_NAME} can sign in to GitHub for it, then start again.`
        : isDaexCredentialRefusal(error)
          ? `The new computer couldn't copy this project. ${raw}`
          : kind === "network"
            ? `The new computer couldn't copy the repository, because the connection failed or was too slow. Start again.`
            : `${BRAND.NAME} couldn't clone the repository on the new computer.`;
      logger.warn("cloud_boot_launch.clone_failed", { launchId, kind, error: raw });
      const update: CloudLaunchStagesUpdate = { state: "failed", stages: [computerStage, joinStage, { id: "clone", status: "failed", error: sentence }], error: sentence };
      const landed = await reportFinal(report, update, sleep);
      if (!landed) logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: "clone_failed" });
      writeState(deps.stateFile, { launchId, phase: "ended", ...(landed ? {} : { unsent: update }) });
      return;
    }
    setUpRoot = project.rootPath;
    const fetchedAt = Date.now();
    snapshotDelta = project.snapshotSync ?? known?.savedCopy ?? null;
    launchRepoOrigin = request.project.origin;
    const reqLaneCfg = request.launch && typeof request.launch === "object"
      ? (request.launch as { laneConfig?: { templateId?: unknown } }).laneConfig
      : null;
    launchSetupKey = typeof reqLaneCfg?.templateId === "string" ? reqLaneCfg.templateId.trim().slice(0, 120) : "";
    // The clone's length on the computer (the server's `cloud.launch_stage_done` times it from the launch's start).
    logger.info("cloud_boot_launch.clone_done", {
      launchId,
      ms: Date.now() - cloneStartedAt,
      freshClone: project.freshClone === true,
      ...savedCopyFields(snapshotDelta),
    });
    const setupStartedAt = Date.now();
    // Inside the clone's time: a lane on a branch the clone didn't bring, and the main folder's files its setup reads.
    let branchFetch: "fetched" | "missing" | "failed" | void = undefined;
    if (request.lane.existingBranch && deps.fetchLaneBranch) {
      branchFetch = await deps.fetchLaneBranch(project.rootPath, request.lane.existingBranch).catch((error: unknown) => {
        logger.warn("cloud_boot_launch.branch_fetch_failed", { launchId, error: errorText(error) });
        return "failed" as const;
      });
    }
    // A new lane fetches its own start (the Fetch step) and says there when it can't. The main folder and a
    // branch that a saved copy brought have no such step.
    const cloneStage = clonedStage(repository, snapshotDelta !== null
      && (primary ? !snapshotDelta.ok : branchFetch === "failed"));
    startStages[2] = cloneStage;
    // Past the clone, anything that stops the hand-off is the launch's failure, reported as one.
    let pendingContinue: PendingContinue | null = null;
    // A lane that comes back (its branch is kept, or a chat of it continues) brings its other chats.
    const laneChatsOwed = deps.restoreLaneChats && (request.continueChat || request.lane.existingBranch)
      ? { laneId: request.lane.id, projectKey: request.project.origin }
      : null;
    try {
      deps.markCheckout?.(primary);
      if (deps.preparePrimary) {
        await deps.preparePrimary(project.projectId, project.rootPath, primary ? ["."] : undefined).catch((error: unknown) => {
          logger.warn("cloud_boot_launch.primary_prepare_failed", { launchId, error: errorText(error) });
          if (primary) throw error;
        });
      }
      const { filesToStage, prompt } = await expandLaunchPastes(request, api, launchId);
      if (request.cli && prompt !== undefined) request.cli.prompt = prompt;
      const attachments = await saveCloudFiles(
        path.join(resolveProjectAdeDir(project.rootPath), "attachments", `launch-${launchId}`),
        filesToStage,
        (file) => api.readLaunchFile(launchId, file.fileId),
        "launch",
      );
      // Fork-continue: the launch makes the lane only; the chat is the restored one, not a new one.
      // `follow` restores it once the lane is ready, so the setup's stages are reported meanwhile.
      const continuing = request.continueChat && request.chat && deps.continueChat ? request.continueChat : null;
      checkCloudChatPin(request);
      if (request.chat?.automaticCloudKey && !deps.providerReady) throw new Error("This computer couldn't verify the Cloud default key.");
      const direct = cloudLaunchConnection(request);
      if (direct && (!deps.providerReady || !request.disableAutomaticApiKey || (request.continueChat && !continuing))) {
        throw new Error("Update DAEX on this computer to verify the selected API connection.");
      }
      const payloadRequest: CloudServerLaunchRequest = continuing ? { ...request, kind: "lane", chat: undefined } : request;
      const buildArgs = () => {
        const parsed = parseChatLaunchArgs(launchPayloadOf(launchId, record, payloadRequest, attachments, startStages, {
          storedKey: providerGate.storedKey,
          // Not after a long wait for the person's sign-in: the origin can have new commits by then.
          startFetched: (project.freshClone === true || project.snapshotSync?.ok === true) && Date.now() - fetchedAt < START_FETCH_STANDS_MS,
        }));
        if (direct && !continuing) {
          const controls = request.cli ? parsed.cli : parsed.chat?.create;
          const model = (request.cli ?? request.chat)?.modelId;
          if (!controls || !model || parsed.provider !== direct.route.harness || parsed.modelId !== model || controls.model !== model
            || (!request.cli && (parsed.chat?.create.provider !== direct.route.harness || parsed.chat.create.modelId !== model))
            || controls.presetId !== direct.presetId || controls.credentialId || controls.instanceId || controls.cloudKeyVersion !== undefined
            || !sameConsoleSelection(controls.openCodeSelection, direct.openCodeSelection)
            || controls.connectionKeyVersion !== (direct.route.harness === "opencode" ? direct.route.revision : undefined)) {
            throw new Error(CLOUD_CONNECTION_MISMATCH);
          }
        }
        return parsed;
      };
      const args = buildArgs();
      const launches = await deps.launches(project.projectId);
      // The clone, the files and a sign-in take minutes. A launch cancelled meanwhile starts nothing on a computer the
      // person keeps. A read that fails stops nothing.
      const latest = await api.launchStatus(launchId).catch((error: unknown) => {
        logger.warn("cloud_boot_launch.last_status_read_failed", { launchId, error: errorText(error) });
        return null;
      });
      if (latest?.state === "cancelled" || latest?.state === "failed" || latest?.state === "done") {
        controller.abort();
        writeState(deps.stateFile, { launchId, phase: "ended", projectId: project.projectId });
        return;
      }
      const beforeAgent = async (signal: AbortSignal) => {
        await providerGate.ready(signal);
        return underGrantedParent(buildArgs(), request);
      };
      // A restored chat has no beforeAgent hook. Do not lose a refusal or
      // deliver its prompt under the previous billing route.
      if (direct && (!latest?.request?.disableAutomaticApiKey || JSON.stringify(cloudLaunchConnection(latest.request)) !== JSON.stringify(direct))) {
        throw new Error(CLOUD_CONNECTION_MISMATCH);
      }
      if (request.chat?.automaticCloudKey) {
        const current = latest?.request?.chat;
        if (!latest?.request || !current?.automaticCloudKey || current.provider !== request.chat.provider
          || current.modelId !== request.chat.modelId || current.cloudKeyVersion !== request.chat.cloudKeyVersion) {
          throw new Error("The Cloud default key changed during setup. Start a new chat.");
        }
        checkCloudChatPin(latest.request);
      }
      if (continuing && (direct || (continuing.kind !== "cli" && (request.chat?.provider === "claude" || request.chat?.provider === "codex") && deps.providerReady))) {
        await providerGate.ready(controller.signal);
      }
      await launches.start(continuing ? args : underGrantedParent(args, request),
        agent && deps.providerReady ? beforeAgent : undefined,
        request.cli && (!request.madeBy || request.madeBy.kind === "person")
          ? { origin: "cloud", messageId: request.cli.messageId ?? launchId } : undefined);
      if (continuing && request.chat) {
        pendingContinue = {
          fromMachineKey: continuing.machineKey,
          ...(direct?.presetId ? { connectionPresetId: direct.presetId } : {}),
          ...(direct?.openCodeSelection ? { openCodeSelection: direct.openCodeSelection } : {}),
          ...(direct?.route.harness === "opencode" ? { connectionKeyVersion: direct.route.revision } : {}),
          ...(request.chat.credentialId ? { credentialId: request.chat.credentialId } : {}),
          chatId: continuing.chatId,
          laneId: request.lane.id,
          modelId: request.chat.modelId || null,
          kind: continuing.kind === "cli" ? "cli" : null,
          text: request.chat.prompt,
          clientMessageId: request.chat.messageId ?? launchId,
          attachments,
          ...(continuing.settings ? { settings: continuing.settings } : {}),
        };
      }
    } catch (error) {
      const raw = errorText(error);
      controller.abort();
      await providerGate.settled();
      logger.warn("cloud_boot_launch.start_failed", { launchId, error: raw });
      // No `agent` row: nothing of the agent ran, so a cancel still deletes the computer.
      const sentence = `${BRAND.NAME} couldn't start the lane on the new computer: ${raw}`.slice(0, 400);
      const update: CloudLaunchStagesUpdate = { state: "failed", stages: [computerStage, joinStage, cloneStage], error: sentence };
      const landed = await reportFinal(report, update, sleep);
      if (!landed) logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: "start_failed" });
      writeState(deps.stateFile, { launchId, phase: "ended", projectId: project.projectId, ...(landed ? {} : { unsent: update }) });
      return;
    }
    writeState(deps.stateFile, {
      launchId,
      phase: "handed_off",
      projectId: project.projectId,
      ...(pendingContinue ? { continueChat: pendingContinue } : {}),
      ...(laneChatsOwed ? { laneChatsOwed } : {}),
    });
    logger.info("cloud_boot_launch.handed_off", { launchId, projectId: project.projectId, msSinceClone: Date.now() - setupStartedAt });
    // Followed at once: the machine key can take a minute, and a cancel during it must reach the start.
    handedOff = { projectId: project.projectId, followed: follow(deps, project.projectId, setupReport, "", afterJoinDone, setupReport).finally(() => controller.abort()) };
    handedOff.followed.catch(() => {}); // Thrown where it is awaited, below.
    await afterJoinDone;
  });

  const after = handedOff;
  if (after) {
    const followed = await after.followed;
    // The lane is set up and its chat started, so the fill never slows the first turn's setup.
    if (setUpRoot) {
      try {
        deps.fillCloneHistory?.(setUpRoot);
      } catch (error) {
        logger.warn("cloud_boot_launch.clone_history_fill_failed", { launchId, error: errorText(error) });
      }
    }
    // Only refresh after a completed launch whose environment stage settled cleanly
    // (never after a failed/cancelled setup or a `Start now` / `phase: "background"` warning with broken node_modules).
    if (
      followed.phase === "completed"
      && followed.environmentClean
      && snapshotDelta
      && launchRepoOrigin
      && (snapshotDelta.lockfileChanged || snapshotDelta.commitsBehind >= SNAPSHOT_REFRESH_COMMIT_DRIFT)
    ) {
      const refreshApi = deps.api();
      if (refreshApi) {
        void refreshApi.refreshRepoSnapshot({
          instanceId: deps.instanceId,
          repoOrigin: launchRepoOrigin,
          ...(launchSetupKey ? { setupKey: launchSetupKey } : {}),
          commitsBehind: snapshotDelta.commitsBehind,
          lockfileChanged: snapshotDelta.lockfileChanged,
        }).catch((error: unknown) => {
          logger.warn("cloud_boot_launch.snapshot_refresh_failed", { launchId, error: errorText(error) });
        });
      }
    }
    await reportAutomationRunEnd(deps, after.projectId);
  }
}

/** Sends one stage update; true when it landed, or the server refused it for good. */
function stageReporter(deps: CloudBootLaunchDeps, onRefused?: () => Promise<void>): ReportStages {
  const { launchId, logger } = deps;
  return async (update) => {
    const api = deps.api();
    if (!api) {
      logger.warn("cloud_boot_launch.report_failed", { launchId, error: "no account server" });
      return false;
    }
    try {
      const payload = { ...update, ...(update.stages ? { stages: update.stages.map(serverStage) } : {}) };
      // The one-shot claim is already consumed. Only retry this idempotent
      // pre-start report, never the claim or the terminal launch itself.
      const confirmingStart = update.cliSignInResumedAt != null && update.state === "running" && !update.sessionId;
      const result = await api.reportLaunchStages(launchId, payload).catch(async error => {
        if (!confirmingStart || isFinalRefusal(error)) throw error;
        const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
        await sleep(TERMINAL_REPORT_FIRST_DELAY_MS);
        return api.reportLaunchStages(launchId, payload);
      });
      if (update.cliSignInResumedAt) {
        return result.launchId === launchId && result.instanceId === deps.instanceId && result.laneId === update.laneId
          && result.cliSignInResumedAt === update.cliSignInResumedAt && result.state === update.state
          && (result.sessionId ?? null) === (update.sessionId ?? null);
      }
      return true;
    } catch (error) {
      // The server's own no (a closed or finished launch) is final: sending it again changes nothing.
      const final = isFinalRefusal(error);
      logger.warn("cloud_boot_launch.report_failed", { launchId, final, error: errorText(error) });
      // A refusal can't authorize a resumed opening or release queued input.
      if (update.cliSignInResumedAt) return false;
      if (final) await onRefused?.();
      return final;
    }
  };
}

/**
 * An automation's run (C9): once its chat ends, the computer says so with the
 * `run` stage, one write. Nobody watches an automation's chat, so this is how
 * ADE Cloud knows to save its chats, push its work and free the computer.
 * Any other launch, or a run already reported, writes nothing.
 */
async function reportAutomationRunEnd(deps: CloudBootLaunchDeps, projectId: string): Promise<void> {
  const { launchId, logger } = deps;
  const api = deps.api();
  if (!api || !deps.waitForChatEnd) return;
  const record = await api.launchStatus(launchId).catch((error: unknown) => {
    // Unread, the run would hold its computer until the server's stop limit: say why.
    logger.warn("cloud_boot_launch.automation_run_status_failed", { launchId, error: errorText(error) });
    return null;
  });
  if (!record || record.request?.madeBy?.kind !== "automation" || record.state !== "done" || !record.sessionId) return;
  if (record.stages.some((stage) => stage.id === CLOUD_AUTOMATION_RUN_STAGE && (stage.status === "done" || stage.status === "failed"))) return;
  const end = await deps.waitForChatEnd(projectId, record.sessionId).catch((error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  const runStage: CloudLaunchStage = { id: CLOUD_AUTOMATION_RUN_STAGE, status: end.ok ? "done" : "failed", error: end.ok ? null : end.error ?? "The run's chat stopped with an error." };
  const stages = [...record.stages.filter((stage) => stage.id !== CLOUD_AUTOMATION_RUN_STAGE).slice(-(CLOUD_LAUNCH_MAX_STAGES - 1)), runStage];
  // The launch is `done`, and a `done` launch takes only `done` again (launches.ts `handleStages`).
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const landed = await reportFinal(stageReporter(deps), { state: "done", stages, ...(end.ok ? {} : { error: runStage.error }) }, sleep);
  if (landed) logger.info("cloud_boot_launch.automation_run_ended", { launchId, ok: end.ok });
  else logger.warn("cloud_boot_launch.automation_run_end_report_failed", { launchId });
}

/**
 * A launch's last report (`done` or `failed`): nothing else writes the launch
 * after it, so a blip is retried with a backoff. True once it settled.
 */
async function reportFinal(report: ReportStages, update: CloudLaunchStagesUpdate, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  let delay = TERMINAL_REPORT_FIRST_DELAY_MS;
  for (let attempt = 1; attempt <= TERMINAL_REPORT_ATTEMPTS; attempt += 1) {
    if (await report(update)) return true;
    if (attempt < TERMINAL_REPORT_ATTEMPTS) {
      await sleep(delay);
      delay *= 2;
    }
  }
  return false;
}

// Boot recovery, the launch follower and a late sign-in share one journal.
const messageDrains = new Map<string, Promise<boolean>>();

/**
 * Sends a chat's queued messages, tried again with a backoff; once all are
 * sent, the state file stops naming them. True when nothing is left.
 */
async function deliverOwedMessages(deps: CloudBootLaunchDeps, projectId: string, owed: { sessionId: string; kind?: "cli" }, sleep: (ms: number) => Promise<void>): Promise<boolean> {
  const active = messageDrains.get(deps.stateFile);
  if (active) return active;
  const onSignInSettled = () => {
    // A sign-in can outlast every scheduled retry. Let the current round
    // finish writing its journal before checking whether we still owe it.
    return drain.then(async (done) => {
      if (done) return;
      const state = readState(deps.stateFile, deps.logger);
      if (state?.launchId === deps.launchId && state.messagesOwed?.sessionId === owed.sessionId) {
        await deliverOwedMessages(deps, projectId, owed, sleep);
      }
    }).catch((error: unknown) => { reportFailure(error); });
  };
  const reportFailure = (error: unknown) => {
    deps.logger.warn("cloud_boot_launch.messages_failed", { launchId: deps.launchId, error: errorText(error) });
    return false;
  };
  const drain: Promise<boolean> = deliverQueuedMessagesWithRetry(deps, projectId, owed, sleep, onSignInSettled)
    .then((done) => {
      if (!done) return false;
      const current = readState(deps.stateFile, deps.logger);
      if (current?.launchId === deps.launchId && current.messagesOwed?.sessionId === owed.sessionId) {
        const { messagesOwed: _sent, ...rest } = current;
        writeState(deps.stateFile, rest);
      }
      return true;
    })
    .catch(reportFailure)
    .finally(() => { messageDrains.delete(deps.stateFile); });
  messageDrains.set(deps.stateFile, drain);
  return drain;
}

/** True when the environment stage (if present) finished cleanly so snapshot refresh is safe. */
function isEnvironmentCleanForSnapshot(stages: ReadonlyArray<{ id: string; status: string }>): boolean {
  const envStage = stages.find((stage) => stage.id === "environment");
  return !envStage || envStage.status === "done" || envStage.status === "skipped";
}

type FollowOutcome = { phase: ChatLaunchPhase | null; environmentClean: boolean };

/** This hook belongs to one hand-off, including when a wake reattaches its
 * follower. Only the original local record supplies the command and prompt. */
function retainedCliSignInHost(deps: CloudBootLaunchDeps, projectId: string, acknowledged: () => number | undefined): CloudCliSignInHost {
  const { instanceId, launchId } = deps;
  const changed = () => new Error("The original Cloud CLI launch changed or is no longer available.");
  const assertHost = () => {
    const boot = readState(deps.stateFile, deps.logger);
    if (!deps.account.isSignedIn() || boot?.phase !== "handed_off" || boot.launchId !== launchId
      || boot.projectId !== projectId || boot.continueChat || boot.continuedSessionId) throw changed();
  };
  /**
   * This claim threw, so its caller never got leave to start the CLI, and nobody else can hold a claim that
   * this one won. End only that claim, by its own id. A refusal can mean that the request is still on its
   * way: ask a few times, then leave the launch as it is. This never claims or starts anything.
   */
  const endLostClaim = async (claimId: string, laneId: string, stages: CloudLaunchStage[], refused: boolean): Promise<void> => {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const error = "The account's answer was lost, so the CLI didn't start.";
    for (let attempt = 0; attempt < (refused ? 1 : 5); attempt += 1) {
      if (attempt > 0) await sleep(TERMINAL_REPORT_FIRST_DELAY_MS * 2 ** (attempt - 1));
      assertHost();
      try {
        const api = deps.api();
        if (!api) throw new Error("no account server");
        await api.reportLaunchStages(launchId, {
          state: "failed", cliSignInResumedAt: 0, cliSignInClaimId: claimId, laneId, error,
          stages: stages.map((stage) => serverStage(stage.id === "agent" ? { ...stage, status: "failed", error } : stage)),
        });
        return;
      } catch (reportError) {
        deps.logger.warn("cloud_boot_launch.lost_claim_report_failed", { launchId, attempt, error: errorText(reportError) });
      }
    }
  };
  return {
    instanceId,
    prepareClaim: async (local, projectRoot) => {
      assertHost();
      const api = deps.api();
      if (!api || !deps.providerReady) throw changed();
      const { snapshot, provider } = local;
      const { laneId } = snapshot;
      const status = await api.launchStatus(launchId);
      const retained = status.retainedCliSignIn;
      if (!status.request?.cli || !retained || retained.provider !== provider || (provider !== "claude" && provider !== "codex")
        || status.state !== "failed" || status.cliSignInResumedAt !== undefined
        || !Number.isSafeInteger(status.updatedAt) || status.updatedAt <= 0) throw changed();
      const providerInstanceId = retained.providerInstanceId ?? defaultProviderInstanceId(provider);
      const messageId = status.request.cli.messageId ?? launchId;
      const serverPrompt = status.request.cli.prompt;
      const files = launchFilesOf(status.request);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(providerInstanceId)
        || !messageId || typeof messageId !== "string"
        || (local.cli?.instanceId != null && providerInstanceId !== local.cli.instanceId)) throw changed();

      const checkRecord = (row: CloudLaunchRecord, resumed: boolean) => {
        const request = row.request;
        const cli = request?.cli;
        const launch = request?.launch;
        const agents = row.stages.filter(stage => stage.id === "agent");
        if (row.launchId !== launchId || row.instanceId !== instanceId || row.laneId !== laneId || row.kind !== "lane"
          || row.sessionId != null || !row.computerInUse || row.computerDeleted || row.computerDeletedBy || row.os === "mac"
          || row.projectOrigin !== status.projectOrigin || row.createdAt !== status.createdAt
          || agents.length !== 1 || agents[0]?.status !== (resumed ? "running" : "pending")
          || (resumed && (row.state !== "running" || row.signIn || row.retainedCliSignIn))
          || !request || request.launchId !== launchId || request.kind !== "lane" || request.os === "mac"
          // The claim returns the stored request. For primary checkouts its
          // reserved ID was the launch ID until the host reported the real lane.
          || (request.lane.id !== laneId && !(resumed && request.checkoutMode === "primary" && request.lane.id === launchId))
          || request.chat || request.continueChat || (request.madeBy && request.madeBy.kind !== "person")
          || cloudLaunchIsAutomated(request) || launch?.parentGrant || launch?.chat
          || (launch?.kind != null && launch.kind !== "cli") || (launch?.provider != null && launch.provider !== provider)
          || !cli || cli.provider !== provider || cli.switchedFrom || cli.modelId !== snapshot.modelId
          || cli.prompt !== serverPrompt || (cli.messageId ?? launchId) !== messageId
          || !isDeepStrictEqual(launchFilesOf(request), files)
          || (local.openingSubmit && (local.openingSubmit.origin !== "cloud" || local.openingSubmit.messageId !== messageId))) throw changed();
        for (const source of [cli, launch, launch?.cli, local.cli]) {
          if (source == null) continue;
          if (typeof source !== "object" || Array.isArray(source)) throw changed();
          const controls = source as Record<string, unknown>;
          if ((controls.instanceId != null && controls.instanceId !== providerInstanceId)
            || ["credentialId", "presetId", "presetSnapshot", "cloudKeyVersion", "connectionKeyVersion", "keyVersion",
              "openCodeSelection", "connection", "preferApiKey", "automationId",
              "orchestrationParentSessionId", "launchedBySessionId"].some(key => controls[key] != null)) throw changed();
        }
        const original = parseChatLaunchArgs(launchPayloadOf(launchId, row, request, [], []));
        const links = snapshot.prompt.attachments.filter(file => file.type === "image-url");
        if (!isDeepStrictEqual(original.attachments ?? [], links)) throw changed();
        // Ignore object order and optional undefined fields lost on disk.
        if (!original.cli || !local.cli || !isDeepStrictEqual(
          JSON.parse(JSON.stringify(original.cli)), JSON.parse(JSON.stringify(local.cli)),
        )) throw changed();
      };
      checkRecord(status, false);
      // The server keeps the original text. The host saved any short pasted
      // files inline and staged the other uploads in this launch's directory.
      const { prompt, filesToStage } = await expandLaunchPastes(status.request, api, launchId);
      const staged = snapshot.prompt.attachments.filter(file => file.type !== "image-url");
      if (prompt !== snapshot.prompt.text || staged.length !== filesToStage.length) throw changed();
      for (const [index, file] of filesToStage.entries()) {
        const saved = staged[index];
        if (!saved || !projectRoot || !/^[A-Za-z0-9_-]{1,64}$/.test(file.fileId)
          || path.dirname(saved.path) !== path.join(resolveProjectAdeDir(projectRoot), "attachments", `launch-${launchId}`, `f-${file.fileId}`)
          || saved.type !== (file.contentType.startsWith("image/") ? "image" : "file")) throw changed();
        const stat = await fs.promises.lstat(saved.path).catch(() => null);
        if (!stat?.isFile() || stat.size !== file.sizeBytes) throw changed();
      }
      const ready = async () => {
        assertHost();
        const state = await deps.providerReady!(provider, {
          cli: true, fresh: true, model: snapshot.modelId, instanceId: providerInstanceId,
          subscriptionOnly: true, projectRoot: snapshot.worktreePath,
        });
        if (state !== "ready") throw new Error("Finish signing in to the original CLI account on this Cloud computer first.");
        assertHost();
      };
      await ready();
      return async () => {
        assertHost();
        // Never infer a successful claim from a later GET. The response may
        // have been lost, or a different host may have consumed the revision.
        const claimId = randomUUID();
        const stages = stagesOf(snapshot);
        let revision: number;
        try {
          const claimed = await api.resumeCloudCliSignIn(launchId, {
            claimId, instanceId, laneId, expectedUpdatedAt: status.updatedAt, expectedProjectOrigin: status.projectOrigin,
          });
          checkRecord(claimed, true);
          if (!claimed.cliSignInResumedAt || !Number.isSafeInteger(claimed.cliSignInResumedAt) || claimed.cliSignInResumedAt <= 0) throw changed();
          revision = claimed.cliSignInResumedAt;
        } catch (error) {
          void endLostClaim(claimId, laneId, stages, isFinalRefusal(error)).catch((cause: unknown) =>
            deps.logger.warn("cloud_boot_launch.lost_claim_report_failed", { launchId, error: errorText(cause) }));
          throw error;
        }
        return {
          cliSignInResumedAt: revision, providerInstanceId, messageId,
          verify: async () => {
            if (acknowledged() !== revision) throw changed();
            const current = await api.launchStatus(launchId);
            if (current.cliSignInResumedAt !== revision) throw changed();
            checkRecord(current, true);
            await ready();
          },
        };
      };
    },
  };
}

/** A CLI whose lane was ready and whose agent never started, cut short by a restart of this computer. */
const interruptedBeforeCli = (snapshot: ChatLaunchRecord["snapshot"]): boolean =>
  snapshot.kind === "cli" && snapshot.phase === "failed" && snapshot.error === CHAT_LAUNCH_INTERRUPTED
  && snapshot.cliSignInResumedAt === undefined && snapshot.laneCreated && !snapshot.agentStarted
  && !snapshot.sessionCreated && !snapshot.sessionId
  && snapshot.stages.filter((stage) => stage.id === "agent").length === 1
  && snapshot.stages.every((stage) => stage.id === "agent" ? stage.status === "pending" : ["done", "warning", "skipped"].includes(stage.status));

/**
 * The account still holds this exact launch in its sign-in step, so its CLI never started. Only a computer
 * the person used: the server takes an interrupted sign-in for no other, which gets the plain setup failure.
 */
const stillWaitsForCliSignIn = (server: CloudLaunchRecord, snapshot: ChatLaunchSnapshot, instanceId: string): boolean => {
  const cli = server.request?.cli;
  return server.launchId === snapshot.launchId && server.instanceId === instanceId && server.laneId === snapshot.laneId
    && server.kind === "lane" && server.state === "waiting_for_sign_in" && server.computerInUse === true
    && server.os !== "mac" && !server.sessionId && server.cliSignInResumedAt === undefined
    && (cli?.provider === "claude" || cli?.provider === "codex") && !cli.switchedFrom && server.signIn?.provider === cli.provider
    && server.stages.every((stage) => stage.id !== "agent" || stage.status === "pending");
};

/**
 * Reports the brain's own launch until it ends: a write when a stage's status
 * (or a running stage's detail) changes or the launch ends, never on a timer,
 * one after another so a later write never lands before an earlier one. A
 * failed launch is followed on, here and after a restart (opening its
 * project at boot): a Retry on this computer, and the restart a disk grow
 * brings it, go on and are reported with nobody watching.
 */
async function follow(
  deps: CloudBootLaunchDeps,
  projectId: string,
  report: ReportStages,
  reported: string,
  /** Settles once this computer is known to the account: the launch ends (and a saved chat comes back) only then. */
  joined: Promise<void> = Promise.resolve(),
  mergeProgress?: (update: CloudLaunchStagesUpdate, reporter: ReportStages) => Promise<boolean>,
): Promise<FollowOutcome> {
  const { launchId, logger } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const launches = await deps.launches(projectId);
  // Only the server's clear "cancelled" stops the start. A cancelled launch never runs again (a new try has
  // a new launch id), so this can't stop a newer one. No answer, or any other state: the start goes on.
  const cancelledOnServer = async (): Promise<boolean> =>
    (await deps.api()?.launchStatus(launchId).catch(() => null))?.state === "cancelled";
  const reportRunning = stageReporter(deps, async () => {
    if (!await cancelledOnServer()) return;
    await launches.cancelKeepingLane?.(launchId).catch((error: unknown) =>
      logger.warn("cloud_boot_launch.cancel_failed", { launchId, error: errorText(error) }));
  });
  /**
   * A restart lost the sign-in check of a CLI. The plain "interrupted" setup error would close the launch for
   * good, so while the account still waits for that sign-in, name the interrupted sign-in. The server then
   * decides if the person may sign in again and continue. This starts nothing. With no answer nothing is
   * reported: the server keeps the step, and a later try or boot asks again.
   */
  const reportInterruptedCli = (snapshot: ChatLaunchSnapshot): ReportStages => async (update) => {
    try {
      const server = await deps.api()?.launchStatus(launchId);
      if (!server) return false;
      if (!stillWaitsForCliSignIn(server, snapshot, deps.instanceId)) return await report(update);
      logger.info("cloud_boot_launch.sign_in_interrupted", { launchId });
      return await report({ ...update, error: CLOUD_LAUNCH_SIGN_IN_INTERRUPTED });
    } catch (error) {
      logger.warn("cloud_boot_launch.sign_in_launch_read_failed", { launchId, error: errorText(error) });
      return isFinalRefusal(error) ? await report(update) : false;
    }
  };
  let last = reported;
  // A failure's shape is saved so a restart doesn't report it twice; once a Retry reports a
  // new attempt it's cleared, or a restart that fails the same step again would match it
  // (the shape leaves out errors and times) and never be reported.
  let savedFailure = reported !== "";
  // The person's queued messages go once the server knows the chat (it then takes no more of them).
  // Until all are sent the state file names the chat, so a restart sends the rest.
  const followed = readState(deps.stateFile, logger);
  let owed = followed?.messagesOwed ?? null;
  // Fork-continue: the chat is the restored one, not one the launch made.
  const ours = followed?.launchId === launchId ? followed : null;
  let continued = ours?.continuedSessionId ?? null;
  let continuedKind = ours?.continuedKind ?? null;
  let pendingContinue = continued ? null : ours?.continueChat ?? null;
  let laneChatsOwed = ours?.laneChatsOwed ?? null;
  const chatOf = (snapshot: ChatLaunchSnapshot): string | null =>
    snapshot.sessionCreated && snapshot.sessionId ? snapshot.sessionId : snapshot.phase === "completed" ? continued : null;
  const save = (state: BootState) => writeState(deps.stateFile, {
    ...state,
    ...(owed ? { messagesOwed: owed } : {}),
    ...(continued ? { continuedSessionId: continued } : {}),
    ...(continued && continuedKind ? { continuedKind } : {}),
    ...(pendingContinue ? { continueChat: pendingContinue } : {}),
    ...(laneChatsOwed ? { laneChatsOwed } : {}),
  });
  /**
   * The lane is ready: restore the saved chat here with its own id, then send
   * the person's message. A restore that ran before (a restart after it) is
   * found again by the restore and the message's id, so nothing doubles.
   * Null when done; else the sentence the launch fails with.
   */
  const continueNow = async (snapshot: ChatLaunchSnapshot, pending: PendingContinue): Promise<string | null> => {
    if (!deps.continueChat) return `This computer's ${BRAND.NAME} can't continue a saved chat.`;
    try {
      const restored = await deps.continueChat(projectId, {
        fromMachineKey: pending.fromMachineKey,
        ...(pending.connectionPresetId ? { connectionPresetId: pending.connectionPresetId } : {}),
        ...(pending.openCodeSelection ? { openCodeSelection: pending.openCodeSelection } : {}),
        ...(pending.connectionKeyVersion ? { connectionKeyVersion: pending.connectionKeyVersion } : {}),
        ...(pending.credentialId ? { credentialId: pending.credentialId } : {}),
        chatId: pending.chatId,
        laneId: snapshot.laneId || pending.laneId,
        modelId: pending.modelId,
        prompt: withAttachmentPaths(pending.text, pending.attachments),
        clientMessageId: pending.clientMessageId,
        ...(pending.kind === "cli" ? { kind: "cli" as const } : {}),
      });
      if (!restored.promptSent) {
        // Never deliver the message on the previous route after a refused model switch.
        const { compactFirst } = pending.kind === "cli"
          ? {}
          : await applyPickedChatSettings({
            apply: deps.applyChatSettings,
            projectId,
            sessionId: restored.sessionId,
            settings: pending.settings,
            modelId: pending.modelId,
            modelAloneApplies: Boolean(deps.applyChatSettings),
            requireRoute: true,
            logger,
            logEvent: "cloud_boot_launch.continue_settings_failed",
            logMeta: { launchId },
          });
        if (pending.connectionPresetId || pending.openCodeSelection || pending.connectionKeyVersion) {
          if (pending.kind === "cli" || !deps.sendChatMessage) throw new Error(CLOUD_CONNECTION_MISMATCH);
          await verifyCloudSendConnection(deps.connectionReaders, deps.providerReady, {
            provider: pending.connectionKeyVersion ? "opencode" : decodeConnectionRoute(pending.connectionPresetId)?.harness ?? null,
            modelId: pending.modelId, connectionPresetId: pending.connectionPresetId, settings: pending.settings,
            openCodeSelection: pending.openCodeSelection, connectionKeyVersion: pending.connectionKeyVersion,
          }, projectId, restored.sessionId, false);
        }
        await deps.sendChatMessage?.(projectId, restored.sessionId, {
          text: pending.text,
          clientSendId: pending.clientMessageId,
          ...(pending.attachments.length ? { attachments: pending.attachments } : {}),
          ...(compactFirst !== undefined ? { compactFirst } : {}),
        });
      }
      continued = restored.sessionId;
      continuedKind = pending.kind === "cli" ? "cli" : null;
      pendingContinue = null;
      save({ launchId, phase: "handed_off", projectId });
      logger.info("cloud_boot_launch.chat_continued", { launchId });
      return null;
    } catch (error) {
      const raw = errorText(error);
      logger.warn("cloud_boot_launch.continue_failed", { launchId, error: raw });
      return `${BRAND.NAME} couldn't continue the chat on the new computer: ${raw}`.slice(0, 400);
    }
  };
  let delivery: Promise<void> | null = null;
  let messagesSent = false;
  let deliveryRounds = 0;
  const sendQueued = (snapshot: ChatLaunchSnapshot): void => {
    // Only once the launch is done: the chat exists and has its opening message, so a queued one
    // can't go first (or meet the opening turn still starting).
    const sessionId = chatOf(snapshot);
    if (messagesSent || delivery || !sessionId || snapshot.phase !== "completed") return;
    // A restored CLI keeps its kind: its messages are typed, never sent as a chat's.
    owed = snapshot.kind === "cli" || (sessionId === continued && continuedKind === "cli") ? { sessionId, kind: "cli" } : { sessionId };
    const current = readState(deps.stateFile, logger);
    if (current?.launchId === launchId) save(current);
    delivery = deliverOwedMessages(deps, projectId, owed, sleep).then((done) => {
      delivery = null;
      if (done) {
        owed = null;
        messagesSent = true;
        return;
      }
      // Not all sent: tried again here a while later (also after the launch ended, so a
      // server that was down doesn't need another event), a few times; a later boot tries too.
      if (deliveryRounds >= OWED_MESSAGE_ROUNDS) return;
      deliveryRounds += 1;
      const timer = setTimeout(() => sendQueued(snapshot), OWED_MESSAGE_ROUND_MS);
      timer.unref?.();
    });
  };
  let continueFailed = false;
  let acknowledgedCliStart: number | undefined;
  const send = async (snapshot: ChatLaunchRecord["snapshot"]): Promise<boolean> => {
    const stages = stagesOf(snapshot);
    const { cliSignInResumedAt } = snapshot;
    if (snapshot.phase === "completed") await joined;
    if (snapshot.phase === "completed" && pendingContinue) {
      if (await cancelledOnServer()) {
        // The lane stays; no saved chat is restored, and the message isn't sent.
        pendingContinue = laneChatsOwed = null;
        continueFailed = true;
        save({ launchId, phase: "ended", projectId });
        return true;
      }
      const failure = await continueNow(snapshot, pendingContinue);
      if (failure) {
        // The lane is there, but the chat isn't: the launch failed, and the person sends again.
        pendingContinue = null;
        continueFailed = true;
        const update: CloudLaunchStagesUpdate = { state: "failed", stages, error: failure };
        const landed = await reportFinal(report, update, sleep);
        if (!landed) logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: "continue_failed" });
        save({ launchId, phase: "ended", projectId, ...(landed ? {} : { unsent: update }) });
        return true;
      }
    }
    // After the continued chat (its copy is here by then, so it isn't restored twice). A failure never fails the launch.
    if (snapshot.phase === "completed" && laneChatsOwed) {
      const owed = laneChatsOwed;
      try {
        const count = await deps.restoreLaneChats?.(projectId, { laneId: snapshot.laneId || owed.laneId, projectKey: owed.projectKey }) ?? 0;
        logger.info("cloud_boot_launch.lane_chats_restored", { launchId, count });
      } catch (error) {
        logger.warn("cloud_boot_launch.lane_chats_restore_failed", { launchId, error: errorText(error) });
      }
      laneChatsOwed = null;
      save({ launchId, phase: "handed_off", projectId });
    }
    const terminal = TERMINAL.has(snapshot.phase);
    // The checkout and chat can resolve independently of stage changes.
    const chatId = chatOf(snapshot);
    const shape = `${reportShapeOf(snapshot.phase, stages)}|${snapshot.laneId ?? ""}${chatId ? "|chat" : ""}`
      + (cliSignInResumedAt ? `|${cliSignInResumedAt}` : "");
    if (shape === last) return terminal;
    last = shape;
    const error = snapshot.phase === "cancelled" ? STOPPED_ON_COMPUTER : snapshot.phase === "failed" ? snapshot.error : null;
    const update: CloudLaunchStagesUpdate = {
      state: REPORTED_STATE[snapshot.phase] ?? "running",
      stages,
      ...(cliSignInResumedAt ? { cliSignInResumedAt } : {}),
      ...(snapshot.laneId ? { laneId: snapshot.laneId } : {}),
      // Named only once the chat exists: the server then marks the first message sent and takes no more.
      ...(chatId ? { sessionId: chatId } : {}),
      ...(error ? { error } : {}),
    };
    if (!terminal) {
      if (await (mergeProgress && !cliSignInResumedAt ? mergeProgress(update, reportRunning) : reportRunning(update))) {
        if (cliSignInResumedAt && !chatId) acknowledgedCliStart = cliSignInResumedAt;
        sendQueued(snapshot);
      }
      if (savedFailure) {
        save({ launchId, phase: "handed_off", projectId });
        savedFailure = false;
      }
      return false;
    }
    const reporter = cliSignInResumedAt ? stageReporter(deps) : interruptedBeforeCli(snapshot) ? reportInterruptedCli(snapshot) : report;
    if (await reportFinal(reporter, update, sleep)) {
      sendQueued(snapshot);
      // Failed: followed on after a restart too, for a Retry (one launch's state file, one write).
      save(snapshot.phase === "failed"
        ? { launchId, phase: "handed_off", projectId, reported: shape }
        : { launchId, phase: "ended", projectId });
      savedFailure = snapshot.phase === "failed";
      return true;
    }
    // Still unsent: the state stays `handed_off`, so the next boot follows the
    // launch again and sends it (and a later change here sends it too).
    last = "";
    logger.warn("cloud_boot_launch.final_report_unsent", { launchId, phase: snapshot.phase });
    save({ launchId, phase: "handed_off", projectId });
    savedFailure = false;
    return true;
  };
  let finalPhase: ChatLaunchPhase | null = null;
  let environmentClean = false;
  await new Promise<void>((resolve) => {
    let ended = false;
    let unsubscribe: (() => void) | null = null;
    let queue: Promise<void> = Promise.resolve();
    const end = () => {
      if (ended) return;
      ended = true;
      unsubscribe?.();
      deps.onSettingUp?.(false);
      // Queued messages on their way finish first (the state file still names any left).
      void Promise.resolve(delivery).then(() => resolve());
    };
    /** The launch is gone here (removed, or expired after it failed): nothing more to follow at a later boot. */
    const gone = () => {
      if (ended) return;
      queue = queue.then(() => {
        const current = readState(deps.stateFile, logger);
        if (current?.launchId === launchId && current.phase === "handed_off" && !current.unsent) {
          save({ launchId, phase: "ended", projectId });
        }
      }).catch((error: unknown) => logger.warn("cloud_boot_launch.state_write_failed", { launchId, error: errorText(error) }));
      void queue.then(end);
    };
    // A failed launch waits for a retry on this computer; it is reported once and followed on.
    const onSnapshot = (snapshot: ChatLaunchSnapshot) => {
      deps.onSettingUp?.(setsUpLane(snapshot));
      queue = queue.then(() => send(snapshot)).then(
        (terminal) => {
          if (terminal && snapshot.phase !== "failed") {
            finalPhase = continueFailed ? "failed" : snapshot.phase;
            environmentClean = !continueFailed && snapshot.phase === "completed" && isEnvironmentCleanForSnapshot(snapshot.stages);
            end();
          }
        },
        (error: unknown) => logger.warn("cloud_boot_launch.follow_report_failed", { launchId, error: errorText(error) }),
      );
    };
    // By then the queue holds the report that the agent starts. The server takes that or a cancel, never both.
    launches.holdFirstMessage?.(launchId, () => queue, retainedCliSignInHost(deps, projectId, () => acknowledgedCliStart));
    unsubscribe = launches.subscribe((event) => {
      if (event.type === "launch-updated" && event.launch.launchId === launchId) onSnapshot(event.launch);
      if (event.type === "launch-removed" && event.launchId === launchId) gone();
    });
    launches.get(launchId).then(
      (snapshot) => {
        if (snapshot) onSnapshot(snapshot);
        else gone();
      },
      (error: unknown) => {
        logger.warn("cloud_boot_launch.follow_read_failed", { launchId, error: errorText(error) });
        end();
      },
    );
  });
  return { phase: finalPhase, environmentClean };
}

/** What the brain hands a server launch at start (`runServe`). */
export type CloudBootLaunchHost = {
  cloudInstanceId: string;
  /** `$ADE_HOME` and its secrets folder. */
  adeDir: string;
  secretsDir: string;
  logger: Logger;
  account: AccountAuthService;
  /**
   * The computer signed in during this launch. The brain identifies the
   * account at process start, which is before this sign-in, so without this
   * the computer stays an anonymous install until the next start.
   */
  onAccountSignedIn?: (status: AccountAuthStatus) => void;
  directoryBaseUrl: () => string | null;
  /** The Clerk issuer this machine signs in with (`CLERK_ISSUER`); its join link must be on its hosts. */
  clerkIssuer: () => string;
  projectRegistry: ProjectRegistry;
  /** The launch pipeline of one project's runtime, once its scope is open. */
  chatLaunchService: (projectId: string) => Promise<Pick<ChatLaunchService, "start" | "get" | "cancel" | "holdFirstMessage" | "subscribe"> | null | undefined>;
  /** This brain's ADE Cloud client (`cloudBrainAccess`). */
  cloudClient: () => Promise<CloudProvider | null>;
  holdCloudWork: HoldCloudWork | null;
  /** Told when the provider sign-in wait begins and ends (`CloudComputerRest.noteSignInWait`). */
  onSignInWait?: (waiting: boolean) => void;
  /** Called once `recordCloudMachineKey` finishes (or boot launch exits early), so scout home claim can publish safely. */
  onMachineKeyRecorded?: () => void;
  /** An automation's run (C9): resolves when the run's chat ends (`CloudBootLaunchDeps.waitForChatEnd`). */
  waitForChatEnd?: CloudBootLaunchDeps["waitForChatEnd"];
  /** A chat or CLI whose provider isn't signed in waits for the person's sign-in (`CloudBootLaunchDeps`). */
  providerReady?: CloudBootLaunchDeps["providerReady"];
  connectionReaders?: CloudConnectionReaders;
  remoteSignIn?: CloudBootLaunchDeps["remoteSignIn"];
  refreshVault?: CloudBootLaunchDeps["refreshVault"];
  waitForProviderLoginSync?: CloudBootLaunchDeps["waitForProviderLoginSync"];
  /** The person's queued messages reach the chat through it. */
  sendChatMessage?: CloudBootLaunchDeps["sendChatMessage"];
  applyChatSettings?: CloudBootLaunchDeps["applyChatSettings"];
  waitForChatIdle?: CloudBootLaunchDeps["waitForChatIdle"];
  typeIntoCli?: CloudBootLaunchDeps["typeIntoCli"];
  /** Fork-continue: restores the saved chat here (`cloudChatRestore.ts`). */
  continueChat?: CloudBootLaunchDeps["continueChat"];
  /** A lane that came back: its other saved chats come back here (`restoreLaneChats`). */
  restoreLaneChats?: CloudBootLaunchDeps["restoreLaneChats"];
  onSettingUp?: CloudBootLaunchDeps["onSettingUp"];
  /**
   * The project-root paths its lane setups may read (`laneSetupPrimaryPaths`
   * of the project's templates and lane env config), for `preparePrimary`.
   */
  laneSetupPaths: (projectId: string) => Promise<string[]>;
};

/**
 * Reads this machine's key from the relay identity file, or "" while there is
 * none yet. Read by hand on purpose, not through `createSyncCloudRelayStore`:
 * the store mints a key on its first read when the file is missing, and this
 * poll must only ever see the key the signed-in brain registers. The same
 * read as the desktop's join over exec (`cloudMachineCreator.ts`).
 */
function readRelayMachineKey(secretsDir: string, logger: Logger): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(secretsDir, "sync-cloud-relay.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("cloud_boot_launch.machine_key_unreadable", { error: errorText(error) });
    return "";
  }
  try {
    const relay = JSON.parse(text) as { machineKey?: unknown; config?: { machineKey?: unknown } };
    const value = relay.config?.machineKey ?? relay.machineKey;
    return typeof value === "string" ? value.trim() : "";
  } catch (error) {
    // Mid-write: the next read gets it.
    logger.warn("cloud_boot_launch.machine_key_unreadable", { error: errorText(error) });
    return "";
  }
}

/**
 * A server launch on this cloud computer (C6): the launch the server named in
 * this computer's env, wired to the brain's own services. Runs in the
 * background; nothing awaits it, and a failure is logged.
 *
 * A "Sign in again" (`signInOf`) runs first, with a state file of its own;
 * then the computer's own launch goes on as after a plain restart.
 */
/**
 * The one empty managed project a borrowed runner gets when it booted without
 * a repository. It lives inside the brain's own home (never the person's
 * projects), is a system registration with no git origin, and is idempotent
 * across restarts. No project setup runs for it.
 */
export function ensureRunnerWorkspaceProject(
  projectRegistry: Pick<ProjectRegistry, "add">,
  adeDir: string,
): ReturnType<ProjectRegistry["add"]> {
  const rootPath = path.join(adeDir, "runner-workspace");
  fs.mkdirSync(rootPath, { recursive: true, mode: 0o700 });
  return projectRegistry.add(rootPath, { catalogVisibility: "system", registrationSource: "runtime-auto" });
}

export function startCloudBootLaunch(taken: TakenCloudLaunch, host: CloudBootLaunchHost): void {
  let machineKeyNotified = false;
  // Told once: by the first of the two that records the key, or when both have ended.
  const onMachineKeyRecorded = (): void => {
    if (machineKeyNotified) return;
    machineKeyNotified = true;
    try {
      host.onMachineKeyRecorded?.();
    } catch {
      // Best effort.
    }
  };
  const bootHost: CloudBootLaunchHost = { ...host, onMachineKeyRecorded };
  void (async () => {
    // It sets up no lane: only the computer's own launch does.
    if (taken.signInOf) await bootCloudLaunch(taken, { ...bootHost, onSettingUp: undefined }, SIGN_IN_STATE_FILE);
    const launch = taken.signInOf ? taken.ownLaunch : taken;
    if (launch) await bootCloudLaunch(launch, bootHost, BOOT_STATE_FILE);
  })().finally(() => {
    onMachineKeyRecorded();
    host.onSettingUp?.(false);
  });
}

async function bootCloudLaunch(launchEnv: { launchId: string; joinCode: string | null; signInOf?: string }, host: CloudBootLaunchHost, stateFile: string): Promise<void> {
  const { logger } = host;
  await (async () => {
    const [{ createCloudApiClient }, headless, { setUpRepositoryOnThisMachine }, { enableCloudSleep }, { recordCloudMachineKey }, { startPinnedToolsForLaunch }, { startPartialCloneBackfill, fetchCloneBranch, materializePrimaryPaths }, { markCloudComputerCheckout }] = await Promise.all([
      import("../../../../desktop/src/shared/cloudApiClient"),
      import("./cloudHeadlessApproval"),
      import("../../multiProjectRpcServer"),
      import("../../../../desktop/src/main/services/adeCloud/cloudSleep"),
      import("../../../../desktop/src/main/services/adeCloud/cloudMachines"),
      import("../../../../desktop/src/main/services/ai/pinnedProviderTools"),
      import("../../../../desktop/src/main/services/projects/cloudPartialClone"),
      import("../../../../desktop/src/main/services/adeCloud/cloudComputerLaneHold"),
    ]);
    const chromium = headless.findHeadlessChromium();
    const { account, cloudInstanceId } = host;
    /** Signed in, and for a "Sign in again" with the computer's own account. */
    const isSignedIn = (): boolean => {
      const status = account.getStatus();
      return status.signedIn && (!launchEnv.signInOf || status.userId === launchEnv.signInOf);
    };
    // Another account's session ends here before anything else of it is kept on this computer.
    const endOtherAccount = (): boolean => {
      if (!account.getStatus().signedIn || isSignedIn()) return false;
      logger.warn("cloud_boot_launch.other_account_signed_out", { launchId: launchEnv.launchId });
      account.signOut();
      return true;
    };
    endOtherAccount();
    await runCloudBootLaunch({
      launchId: launchEnv.launchId,
      joinCode: launchEnv.joinCode,
      instanceId: cloudInstanceId,
      stateFile: path.join(host.adeDir, stateFile),
      markCheckout: (mainCheckout) => markCloudComputerCheckout(host.adeDir, mainCheckout),
      logger,
      api: () => {
        const base = host.directoryBaseUrl();
        return base
          ? createCloudApiClient({
              baseUrl: base,
              accessToken: async (options) => {
                if (!account.getStatus().signedIn) return null;
                return await account.getAccessToken(options).catch((error: unknown) => {
                  logger.warn("cloud_boot_launch.token_failed", { error: errorText(error) });
                  return null;
                });
              },
            })
          : null;
      },
      account: {
        isSignedIn,
        // A computer that just booted can start its sign-in before its network is up.
        startDeviceLogin: () => account.startDeviceLogin({ retryUnreachableForMs: 60_000 }),
        pollDeviceLogin: async (sessionId) => {
          const result = await account.pollDeviceLogin(sessionId);
          if (result.status === "signed_in" && endOtherAccount()) return { ...result, status: "error" };
          if (result.status === "signed_in") host.onAccountSignedIn?.(result.authStatus);
          return result;
        },
      },
      approveHeadless: (url, signal) => headless.approveSignInLink({
        url,
        signal,
        binary: chromium,
        trust: () => ({ clerkIssuer: host.clerkIssuer(), directoryBaseUrl: host.directoryBaseUrl() }),
        logger,
      }),
      setUpProject: async (originUrl, { partialClone, updateSavedCopy }) => {
        const snapshotSync = updateSavedCopy ? readCloudSnapshotEnv() : null;
        return await setUpRepositoryOnThisMachine(host.projectRegistry, originUrl, host.holdCloudWork, {
          partialClone,
          ...(snapshotSync ? { snapshotSync } : {}),
        });
      },
      ensureRunnerWorkspace: () => ensureRunnerWorkspaceProject(host.projectRegistry, host.adeDir),
      fetchLaneBranch: (rootPath, branch) => fetchCloneBranch(rootPath, branch, logger),
      preparePrimary: async (projectId, rootPath, requestedPaths) => {
        const paths = requestedPaths ?? await host.laneSetupPaths(projectId);
        if (paths.length) await materializePrimaryPaths(rootPath, paths, logger);
      },
      // Not on a DAEX Cloud Mac: its drive is a fixed 20 GB, and the fill downloads the whole history the partial clone saved.
      ...(isAdeCloudMac() ? {} : { fillCloneHistory: (rootPath: string) => startPartialCloneBackfill(rootPath, logger) }),
      waitForChatEnd: host.waitForChatEnd,
      providerReady: host.providerReady,
      connectionReaders: host.connectionReaders,
      remoteSignIn: host.remoteSignIn,
      refreshVault: host.refreshVault,
      waitForProviderLoginSync: host.waitForProviderLoginSync,
      sendChatMessage: host.sendChatMessage,
      applyChatSettings: host.applyChatSettings,
      waitForChatIdle: host.waitForChatIdle,
      typeIntoCli: host.typeIntoCli,
      continueChat: host.continueChat,
      restoreLaneChats: host.restoreLaneChats,
      onSettingUp: host.onSettingUp,
      prefetchAgentTools: (agent) => {
        const tools = startPinnedToolsForLaunch(agent.kind, agent.provider);
        logger.info("cloud_boot_launch.tools_prefetch", {
          launchId: launchEnv.launchId,
          kind: agent.kind,
          provider: agent.provider,
          tools: tools.join(","),
        });
      },
      launches: async (projectId) => {
        const service = await host.chatLaunchService(projectId);
        if (!service) throw new Error(`This ${BRAND.NAME} runtime can't run a lane launch.`);
        return {
          start: service.start,
          get: async (launchId) => service.get({ launchId }),
          cancelKeepingLane: (launchId) => service.cancel({ launchId }, { keepLane: true }),
          holdFirstMessage: service.holdFirstMessage,
          subscribe: (listener) => service.subscribe(listener),
        };
      },
      afterJoin: async () => {
        // The poll reports `signed_in` itself. A sign-in that landed another
        // way (the poll expired, or this computer was already signed in)
        // still has to identify, or the launch's first events stay anonymous.
        const status = account.getStatus();
        if (status.signedIn) host.onAccountSignedIn?.(status);
        const client = await host.cloudClient();
        if (!client) return;
        const sleepSetup = enableCloudSleep(client, cloudInstanceId, { logger }).catch((error: unknown) => {
          logger.warn("cloud_boot_launch.sleep_enable_failed", { error: errorText(error) });
        });
        const recordKey = (async () => {
          let machineKey = readRelayMachineKey(host.secretsDir, logger);
          const delays = [200, 400, 800, 1_500];
          for (let tries = 0; !machineKey && tries < 24; tries += 1) {
            await new Promise((resolve) => setTimeout(resolve, delays[tries] ?? 3_000));
            machineKey = readRelayMachineKey(host.secretsDir, logger);
          }
          if (machineKey) await recordCloudMachineKey(client, cloudInstanceId, machineKey, logger);
          else logger.warn("cloud_boot_launch.machine_key_missing", { launchId: launchEnv.launchId });
        })().catch((error: unknown) => {
          logger.warn("cloud_boot_launch.machine_key_record_failed", { error: errorText(error) });
        }).finally(() => {
          host.onMachineKeyRecorded?.();
        });
        await Promise.all([sleepSetup, recordKey]);
      },
      hold: host.holdCloudWork ? (run) => host.holdCloudWork!("lane_launch", 30 * 60_000, run) : undefined,
      holdFor: host.holdCloudWork ?? undefined,
      ...(host.onSignInWait ? { onSignInWait: host.onSignInWait } : {}),
    });
  })().catch((error: unknown) => {
    logger.warn("cloud_boot_launch.failed", { error: errorText(error) });
  });
}
