import type { PtyCreateArgs } from "./sessions";
import type { AgentChatContextAttachment, AgentChatCreateArgs, AgentChatSendArgs, AgentChatFileRef, AgentChatSpawnKind } from "./chat";
import type { LaneEnvInitStep } from "./config";
import type { LaneJiraIssue } from "./jira";
import type { LaneCreator, LaneGitHubIssue, LaneLinearIssue } from "./lanes";
import type { LaneStart } from "../laneStart";
import type { OpenProjectBinding } from "./core";
import type { LeadChildReportMode, SessionLeadConfig } from "../lead";
import type { SessionWorkGroup } from "../workGroups";
import type { CLOUD_COMPUTER_LIMIT_CODE, CLOUD_OUTSIDE_AGENT_FREE_CODE, CloudComputerLimitDetail, CloudLaunchSnapshotInfo, CloudLaunchRecord, CloudRemoteSignInKind } from "../../../../account-directory/src/cloud/contract";

/**
 * A chat (or CLI session) launched into a lane that does not exist yet.
 *
 * The brain owns the whole launch: it reserves the chat's session id and the
 * lane's id up front, returns immediately, and then fetches the start branch
 * (when the lane starts from pushed work), checks out the worktree, applies the project's default lane template, creates the
 * chat and sends the opening message. Every client (desktop, hosted web, iOS)
 * renders the same snapshot, streamed as `chat_launch_event` runtime events
 * and readable on demand with `chat.getLaunch` / `chat.listLaunches`.
 *
 * Because the session id is reserved before anything runs, the chat a client
 * opens the instant the user hits send is the same chat the agent later runs
 * in — there is no swap from a placeholder to a real session.
 *
 * Surfaces (one contract, typed here):
 * - Brain action domain `chat`: `startLaunch`, `getLaunch`, `listLaunches`,
 *   `cancelLaunch`, `retryLaunch`, `startLaunchNow`, `queueLaunchMessage`,
 *   `completeLaunchClient`.
 * - Runtime event `{ type: "chat_launch_event", event: ChatLaunchEvent }`.
 * - Preload `window.ade.chatLaunch.{start,get,list,cancel,retry,startNow,
 *   queueMessage,completeClient,onEvent}` (every call takes an optional pin).
 * - Sync commands `chat.startLaunch` … `chat.completeLaunchClient` (same names
 *   as the action domain) and the pushed `chat_launch_event` envelope for iOS.
 * - A launch whose args carry a `cloud` target first makes its own ADE Cloud
 *   computer. The desktop app's main process owns `computer`, `join` and
 *   `clone`, then starts the same launch (same id) on that computer's brain
 *   with those stages as `priorStages`; that brain owns the rest. The desktop
 *   routes every `window.ade.chatLaunch.*` call for such a launch to whichever
 *   side owns it now (see `cloudLaneLaunchService.ts`).
 * - Once the chat exists its transcript carries an `ade_card` with variant
 *   `lane_setup` and cardId `lane-setup:<launchId>` (built by
 *   `buildLaneSetupCard` in shared/chatLaunch.ts; each row's `key` is its stage
 *   id, the template name is the `Template` metric), so the setup record stays
 *   in the thread after reload and on every device.
 */

/**
 * What the launch starts in its new lane: a chat, a tracked CLI session, or nothing (`lane`: the
 * lane alone, with no `agent` stage; `ade lanes create --machine cloud`).
 */
export type ChatLaunchKind = "chat" | "cli" | "lane";

/**
 * Every kind this ADE's brain runs. A brain advertises them as the
 * `chatLaunchKinds` capability of `ade/initialize`, so the ADE Cloud hand-off
 * can refuse a kind an older brain (which would read it as `chat`) can't run.
 */
export const CHAT_LAUNCH_KINDS: readonly ChatLaunchKind[] = ["chat", "cli", "lane"];

/** foreground = the launching client opens the chat now; background = it keeps its composer. */
export type ChatLaunchMode = "foreground" | "background";

/**
 * The stages a launch walks through, in order. Only stages that are true for
 * this launch are present in `ChatLaunchSnapshot.stages`:
 * - `fetch` is present only when the lane starts from pushed work
 *   (`LaneStart.on === "remote"`); it fetches the start branch.
 * - `environment` is omitted when neither a default lane template nor a
 *   project lane-environment config applies.
 * - `agent` is "Start agent" for a chat and "Start CLI session" for a CLI launch.
 * - `computer`, `join` and `clone` are present only for an ADE Cloud launch
 *   (`ChatLaunchArgs.cloud`): make the computer, let it join the account, and
 *   clone the repository there. They come before every other stage. A launch
 *   on a computer with no copy of the project shows `clone` alone: the window
 *   copies the project there first, then that computer takes the launch.
 */
export type ChatLaunchStageId = "computer" | "join" | "clone" | "fetch" | "checkout" | "environment" | "agent";

/** The stages an ADE Cloud launch runs on the desktop before its computer's brain takes over. */
export type ChatLaunchCloudStageId = "computer" | "join" | "clone";

export type ChatLaunchStageStatus =
  | "pending"
  | "running"
  | "done"
  | "skipped"
  /** Finished, but not the way it was asked to (fetch failed, so the last-known base was used). */
  | "warning"
  | "failed";

export type ChatLaunchStage = {
  id: ChatLaunchStageId;
  status: ChatLaunchStageStatus;
  startedAt: string | null;
  endedAt: string | null;
  /** Only `checkout` reports a real percentage, parsed from git's `Updating files` progress. */
  percent: number | null;
  /** Short trailing text for the row: "origin/main at 807fb2c", "4,917 files", a template name. */
  detail: string | null;
  /** Human-readable failure for this stage. */
  error: string | null;
  /** `environment` only: the lane-environment steps (env files, Docker, dependencies, setup script…). */
  steps?: LaneEnvInitStep[];
  /**
   * `environment` only: setup ran out of memory and ADE Cloud moved the
   * computer up to this size (`CloudAutoSizeStep.to`: a tier, or a size's own
   * id). `detail` says it in words; an older brain sends only those.
   */
  autoSize?: { why: "setup_memory"; to: string };
};

export type ChatLaunchPhase =
  /** Stages are running. */
  | "running"
  /** Older brains only: the lane is ready and the launching client is starting the CLI session. */
  | "awaiting-client"
  /** A stage failed. The launch waits for Retry, Start anyway, or Delete. */
  | "failed"
  /** The agent is running (a `lane` launch: the lane is ready) and every stage has finished. Terminal. */
  | "completed"
  /** The user cancelled or deleted the launch; its lane and chat are gone. Terminal. */
  | "cancelled";

/**
 * A message typed into the chat while its lane was still being set up. It stays
 * in `queuedMessages` until the host has delivered it to the chat — including
 * after the launch completes, if delivery failed.
 */
export type ChatLaunchQueuedMessage = {
  id: string;
  text: string;
  displayText?: string;
  attachments?: AgentChatFileRef[];
  /** Issues (Linear, GitHub, Jira) attached to the message; shown on its bubble and sent with it. */
  contextAttachments?: AgentChatContextAttachment[];
  createdAt: string;
  /**
   * The last delivery failure, or absent/null while it has not failed. The
   * host retries on a short backoff and on every later `queueMessage`; the
   * message is never dropped. Clients show it as failed-to-send.
   */
  deliveryError?: string | null;
};

/**
 * Why ADE Cloud refused a launch, when the card or the agent answers it
 * itself: `computer_limit` (all the plan's cloud computers in use) carries
 * what the limit card shows; `outside_agent_free_plan` is an outside agent on
 * the free plan.
 */
export type ChatLaunchCloudRefusal = {
  code: typeof CLOUD_COMPUTER_LIMIT_CODE | typeof CLOUD_OUTSIDE_AGENT_FREE_CODE;
  computerLimit?: CloudComputerLimitDetail | null;
};

/**
 * An ADE Cloud launch's computer, on its snapshot. Absent for a launch that
 * runs on a machine that already exists.
 */
export type ChatLaunchCloudState = {
  /** Only the account service can confirm that the original request is still available on this computer. */
  retainedCliSignIn?: CloudLaunchRecord["retainedCliSignIn"];
  /** The CLI login this launch waited for. Kept after the short-lived sign-in code expires. */
  cliSignInProvider?: "claude" | "codex";
  /** The Claude login finished ahead of setup. */
  claudeSignedIn?: boolean;
  /** The terminal sign-in provider that finished ahead of setup ("claude" or "codex"). */
  signedInProvider?: "claude" | "codex";
  /** The size picked at Send (a `CloudTierId`); Medium once ADE Cloud started a default Small there (`sizeNote`). */
  sizeId: string;
  /** The computer's size by its own id when it has no tier (picked, or its setup needed 16 GB); `sizeId` is then the tier nearest to it. */
  shapeId?: string;
  /** The size first asked for, once the server gave the launch a bigger one (`takeCloudLaunchSize`): a Retry with no credits or room for that one starts here again. */
  askedSize?: { sizeId: string; shapeId?: string };
  /** How the size was chosen (`CloudLaunchSizeChoice`); absent is `picked`. */
  sizeChoice?: "default" | "picked";
  /** A DAEX Cloud Mac (`CloudServerLaunchRequest.os`); absent is Linux. */
  os?: "linux" | "mac";
  /** Why the computer is bigger than the size asked for, in plain words ("Medium: this repo's setup needed more than 4 GB before."). */
  sizeNote?: string | null;
  /** Per-repo warm snapshot status from the account server (warm hit vs cold eligible first launch). */
  snapshot?: CloudLaunchSnapshotInfo | null;
  /** The repository the lane clones, `github.com/owner/repo`: which project's views show this launch. */
  projectOrigin: string;
  /** The ADE Cloud computer, once the create answered. */
  instanceId: string | null;
  /** Set on a failed launch the server refused with a code the card answers itself (`computer_limit`); absent otherwise. */
  refusal?: ChatLaunchCloudRefusal | null;
  /** On a refused start: the GitHub page that fixes it (`trustedGithubPageUrl`), as a button beside Retry; absent when there is none. */
  fix?: { label: string; url: string } | null;
  /** The computer's ADE account machine key, once it joined. */
  machineKey: string | null;
  /**
   * The project on the new computer, once it is cloned there. This is the pin
   * for every call to the chat (its session id is the launch id) and its lane.
   * Null until the `clone` stage is done.
   */
  binding: (OpenProjectBinding & { kind: "remote" }) | null;
  /**
   * True once the computer's own brain owns the launch. From then on the
   * snapshot is that brain's, and the launch goes on with this app closed.
   */
  handedOff: boolean;
  /**
   * True once the launch ended with its computer: nothing reads that brain
   * again. `completed` or `cancelled`: the lane was deleted, and nothing
   * failed. `failed`: nobody deleted it, its agent had not started, and Retry
   * makes a new computer (`CloudLaunchRecord.computerDeleted`), unless
   * `retryRefused`.
   */
  computerGone?: boolean;
  /** A failed launch whose agent had begun, on a computer that is gone or still there: no prompt runs twice, so no Retry. */
  retryRefused?: boolean;
  /** With `computerGone`: who deleted it (`CloudLaunchRecord.computerDeletedBy`). */
  computerDeletedBy?: "person" | "other";
  /** Its computer doesn't answer, and DAEX Cloud has not said that the launch ended: the card says that it looks. */
  checking?: boolean;
  /** The server's note on a launch cancelled in its sign-in step: what the wait cost (`CloudLaunchRecord.endNote`). */
  endNote?: string | null;
  /**
   * A cancelled launch whose computer isn't deleted yet (the provider refused
   * the delete): `error` says so and who keeps trying. A cancel sent again
   * ("Delete it now") tries the delete at once; false again once it's gone.
   */
  computerLeft?: boolean;
  /**
   * Someone used the launch's computer before its chat started (a terminal,
   * another chat): a cancel deletes that work too, so its confirm says so
   * (`CloudLaunchRecord.computerInUse`).
   */
  computerInUse?: boolean;
  /**
   * What the start's GitHub check (contract C4) could not settle, in plain
   * words: GitHub didn't answer whether the repository is public, and the
   * account has no GitHub sign-in, so a private one won't clone. The card
   * shows it until the clone is done. Absent when the check settled it.
   */
  warning?: string;
  /**
   * While ADE Cloud waits for a person to let the new computer join: its own
   * sign-in stopped on a page a person must confirm (the server launcher's
   * `needs_approval`). The page that approves it, opened where the person is
   * signed in to ADE; the card shows Approve. Absent otherwise.
   */
  approvalUrl?: string;
  /**
   * While the new computer waits for the chat's provider sign-in (the server
   * launcher's `waiting_for_sign_in`): the provider, its sign-in link, the
   * code to enter there, and one sentence on what to do. The card shows it.
   * Absent otherwise.
   */
  signIn?: {
    providerInstanceId?: string;
    /** Absent from older hosts. Only known non-code steps can show their instructions in Streamer mode. */
    kind?: CloudRemoteSignInKind;
    label: string;
    url: string | null;
    userCode: string | null;
    reason: string | null;
    /** The computer's sign-in job, for a pasted code (`providers.remoteSignInCode` on that computer). */
    jobId?: string | null;
    /** The provider shows a code after sign-in that goes back to the computer (Claude). */
    needsPastedCode?: boolean;
    /** The chat's provider id (`claude`, `codex`, …), for the step's words. */
    provider?: string | null;
    /** When the computer stops waiting (ms since epoch); the card says how many minutes are left. */
    expiresAt?: number | null;
    /** The free model "Start with … instead" moves this launch to (the server's pick: a DAEX Free Model, else OpenCode Zen's); null when it can't move. */
    freeModel?: { modelId: string; label: string } | null;
    /** The account has a computer of its own: the card names Share my sign-ins. */
    ownComputer?: boolean;
    /** What the wait costs, in the server's words (free: "Nothing is charged…"); null on a size that uses no credits. */
    charge?: { free: boolean; sentence: string } | null;
  };
};

export type ChatLaunchSnapshot = {
  /** Stable id for the launch. For a chat launch this equals `sessionId`. */
  launchId: string;
  kind: ChatLaunchKind;
  mode: ChatLaunchMode;
  /**
   * The chat's session id. Reserved up front for a chat launch; for a CLI
   * launch it is null until the brain reports the PTY session.
   */
  sessionId: string | null;
  /** Reserved lane id. The lane row exists once `laneCreated` is true. */
  laneId: string;
  laneName: string;
  /** True while the lane's AI name is still being generated. */
  laneNaming: boolean;
  branchRef: string | null;
  /** The ref the lane branches from, e.g. `origin/main`. */
  baseRef: string | null;
  /**
   * The commit the new lane started at, once its checkout made it. Null when
   * the lane has no recorded start (an imported branch); absent before the
   * checkout made the lane, after a restart mid-checkout, and from an older brain.
   */
  startSha?: string | null;
  /**
   * What the caller should know about where the lane started, in plain words:
   * how the start went another way than asked (a failed fetch, a missing
   * branch), and for a start from the main checkout's own branch on `local`
   * or `uncommitted`, that checkout's uncommitted files the lane leaves out
   * or how far it is behind its upstream. Warnings only. Absent when none.
   */
  startNotes?: string[];
  worktreePath: string | null;
  /** Default lane template applied to this lane, if any. */
  templateName: string | null;
  /** Chat title / launch label derived from the prompt. */
  title: string;
  /** The opening message, shown as the user's bubble before the chat exists. */
  prompt: {
    text: string;
    displayText: string | null;
    attachments: AgentChatFileRef[];
    /**
     * Issues (Linear, GitHub, Jira) attached to the opening message, so its
     * bubble shows them while the lane is set up. Absent when none, and on a
     * launch from an older brain.
     */
    contextAttachments?: AgentChatContextAttachment[];
  };
  /** Chat model id the launch runs with (for display). */
  modelId: string | null;
  /** Workstream Group assigned to this launch's chat, so its booting row renders in the right group immediately. */
  workGroup?: SessionWorkGroup | null;
  /** The Lead role this launch's chat starts with, so its row is on the Leads shelf however long setup takes. Absent on a launch from an older brain. */
  lead?: SessionLeadConfig | null;
  /**
   * The chat that started this launch and the kind of that link, as the new
   * chat will carry them, so its row sits under its Lead from the first frame.
   * Absent when nobody did, or on a launch from an older brain.
   */
  orchestrationParentSessionId?: string | null;
  spawnKind?: AgentChatSpawnKind | null;
  /**
   * What the person picked at Send besides the model (effort, Fast,
   * permissions), so every client shows it while the chat is set up, after a
   * failed setup, and on Retry, before the chat's own settings exist. Absent
   * on a launch from an older brain.
   */
  chatSettings?: ChatLaunchChatSettings | null;
  phase: ChatLaunchPhase;
  stages: ChatLaunchStage[];
  /** Failure summary when `phase === "failed"`. */
  error: string | null;
  laneCreated: boolean;
  sessionCreated: boolean;
  /** The agent was started (normally, or early with Start now / Start anyway). */
  agentStarted: boolean;
  /**
   * Messages typed while the lane was being set up; sent in order once the
   * agent starts. Non-empty after the agent started only when a delivery
   * failed (see `ChatLaunchQueuedMessage.deliveryError`); later messages then
   * queue behind it to keep their order.
   */
  queuedMessages: ChatLaunchQueuedMessage[];
  /** Id of the device/window that started the launch (for "mine" filtering in the slide-out). */
  originClientId: string | null;
  startedAt: string;
  /**
   * When an earlier host began this attempt (an ADE Cloud launch's computer,
   * join and clone ran on the launching app before this brain's clock
   * started), or null when this host's `startedAt` is the whole launch. A
   * retry here resets it to null, so its clock starts again. Absent on a
   * launch from an older brain (`chatLaunchStartedAt` falls back to the cloud
   * steps' own times).
   */
  setupStartedAt?: string | null;
  endedAt: string | null;
  updatedAt: string;
  /** Monotonic per launch; clients drop snapshots older than the one they hold. */
  sequence: number;
  /** Present only for an ADE Cloud launch. */
  cloud?: ChatLaunchCloudState;
  /**
   * True on a snapshot from a host that keeps attached issues
   * (`contextAttachments`) on the opening message and on every queued
   * message, on every delivery path. Absent from an older host, which drops
   * them: a client then keeps a queued message's issues in its composer.
   */
  keepsIssueContext?: true;
};

export type ChatLaunchEvent =
  | { type: "launch-updated"; launch: ChatLaunchSnapshot }
  /** The launch record expired: it finished (completed or cancelled) and its retention window ran out. */
  | { type: "launch-removed"; launchId: string };

/** The settings a launch's chat starts with, as picked at Send (`ChatLaunchSnapshot.chatSettings`). */
export type ChatLaunchChatSettings = Pick<
  AgentChatCreateArgs,
  | "reasoningEffort"
  | "fastMode"
  | "fastTier"
  | "interactionMode"
  | "permissionMode"
  | "claudePermissionMode"
  | "codexApprovalPolicy"
  | "codexSandbox"
  | "codexConfigSource"
  | "opencodePermissionMode"
  | "droidPermissionMode"
  | "copilotPermissionMode"
  | "musePermissionMode"
  | "devinPermissionMode"
  | "cursorModeId"
>;

export type ChatLaunchChatArgs = {
  /** Session args minus the lane, which the launch creates. */
  create: Omit<AgentChatCreateArgs, "laneId" | "sessionId">;
  /** Opening message minus the session id, which the launch reserves. */
  message: Omit<AgentChatSendArgs, "sessionId">;
};

/**
 * An explicit recipe for the lane a launch creates, when the user configured one
 * instead of taking the project's new-lane defaults. Optional: a launch that
 * omits it gets a prompt-named lane with the defaults
 * (`laneService.getNewLaneDefaults()`: start and template). The lane name
 * travels as `ChatLaunchArgs.laneName`.
 */
export type ChatLaunchLaneConfig = {
  /** `new` cuts a new branch from `start`; `existing` works directly on `branchRef`; `primary` runs in the main checkout. */
  mode: "new" | "existing" | "primary";
  /** new mode: where the branch starts and what it brings; omitted = the project's default start. */
  start?: LaneStart | null;
  /** existing mode: the local or remote branch ref the lane works on. */
  branchRef?: string | null;
  /** new mode: the branch name the user typed; omitted = the project's branch pattern. */
  branchName?: string | null;
  /**
   * new mode, no `branchName`: values for the branch pattern's custom
   * variables (`{version}` → `v1.6.0`). An auto-named lane's agent-filled
   * values still come from its naming.
   */
  branchVars?: Record<string, string> | null;
  /** Lane template applied as this launch's environment; omitted = project default. */
  templateId?: string | null;
  /** Accent color applied once the lane row exists. */
  color?: string | null;
  /** Linear issue bound to the new lane. */
  linearIssue?: LaneLinearIssue | null;
  /** New mode: a GitHub issue linked to the new lane, as a local lane from that issue links it. */
  githubIssue?: LaneGitHubIssue | null;
  /** New mode: a Jira issue linked to the new lane, as a local lane from that issue links it. */
  jiraIssue?: LaneJiraIssue | null;
  /**
   * Existing mode: the pull request this branch belongs to. The lane is
   * linked to it once it exists, as a local lane made from a PR's branch is.
   */
  pullRequestUrl?: string | null;
  /**
   * New mode: nobody chose the lane's name, so the launch names it like a
   * plain auto-create (placeholder branch, then a title from the prompt).
   */
  autoName?: boolean;
};

export type ChatLaunchArgs = {
  checkoutMode?: "primary" | "new-lane";
  kind: ChatLaunchKind;
  mode: ChatLaunchMode;
  /**
   * Client-chosen launch id (a UUID). For a chat launch it also becomes the
   * chat's session id, which lets the client open the chat before this call
   * returns. Replaying a known id returns the existing launch (idempotent).
   */
  launchId: string;
  /**
   * Client-chosen id (a UUID) for the lane this launch creates, so the client
   * can open the chat under its lane immediately. Omitted = the brain picks one.
   */
  laneId?: string | null;
  /**
   * Initial lane name the client already shows. Omitted = the brain derives the
   * same deterministic name from the prompt. Either way the lane is renamed in
   * the background once its AI name arrives.
   */
  laneName?: string | null;
  /** Opening prompt text used for the lane name and title seed and the pending bubble. */
  prompt: string;
  displayPrompt?: string | null;
  attachments?: AgentChatFileRef[];
  /**
   * Optional explicit recipe for the lane this launch creates (start, existing
   * branch, template, color, Linear issue). Omitted = a prompt-named lane with
   * the project's new-lane defaults.
   */
  laneConfig?: ChatLaunchLaneConfig | null;
  /** Registry model id used for background lane naming and for display. */
  modelId?: string | null;
  /** ADE provider of the chat (lane-naming hint). */
  provider?: string | null;
  title?: string | null;
  originClientId?: string | null;
  /**
   * Who starts the launch, recorded on the lane it makes (`LaneCreator`).
   * Set by the runtime that takes the call, never by the caller.
   */
  createdBy?: LaneCreator | null;
  /** Required for kind "chat"; ignored for kinds "cli" and "lane". */
  chat?: ChatLaunchChatArgs;
  /** CLI controls only. The target brain supplies the session, provider and prompt. */
  cli?: Omit<NonNullable<PtyCreateArgs["runtimeCliLaunch"]>, "provider" | "sessionId" | "initialPrompt">
    & Pick<AgentChatCreateArgs, "orchestrationParentSessionId" | "spawnKind" | "workGroup" | "noParent">
    & { childReportMode?: LeadChildReportMode };
  /**
   * Run the launch on a new ADE Cloud computer made for this lane alone.
   * Any kind (a chat, a CLI session, or the lane alone). The desktop app handles it, or a brain's
   * `cloud.lane_launch` (the CLI's `--machine cloud`); `chat.startLaunch` ignores it.
   */
  cloud?: ChatLaunchCloudTarget | null;
  /**
   * Stages that finished before this brain got the launch (an ADE Cloud
   * launch's `computer`, `join` and `clone`, or the project copy that put this
   * repository on the computer). Only those ids, only finished
   * statuses; the brain shows them first and keeps them on the card.
   */
  priorStages?: ChatLaunchStage[];
  /**
   * The new lane's start branch was fetched moments ago, by the clone that
   * set this repository up (a DAEX Cloud computer's first launch): no Fetch
   * stage, and the lane starts from the remote branch the clone brought.
   */
  startFetched?: boolean;
  /**
   * When the host before this brain began the launch's current attempt (an
   * ADE Cloud launch: the launching app's own clock, reset by its Retry), so
   * the card's total counts the steps that ran there (`setupStartedAt`).
   */
  setupStartedAt?: string | null;
};

export type ChatLaunchCloudTarget = {
  /** The size's tier: `small`, `medium`, `large` or `xlarge`; the nearest one when it has none. */
  sizeId: string;
  /** The size's own id when it has no tier (`cloudSizeFields`): it wins over `sizeId`. */
  shapeId?: string;
  /**
   * How it was chosen (`CloudLaunchSizeChoice`): `default` when nobody picked
   * one for this launch, so ADE may move it up when its setup needs
   * more memory. Absent is `picked`: the size stays.
   */
  sizeChoice?: "default" | "picked";
  /**
   * `mac`: a DAEX Cloud Mac, only when a person picked it for this start or a
   * caller asked for it by name (a saved default never makes a Mac for an
   * agent). Absent is Linux. `sizeId` is still sent and ignored on a Mac.
   */
  os?: "linux" | "mac";
  /**
   * The project's git origin as the launching window knows it (the one its
   * composer checked before Send), so main clones the same repository the
   * composer allowed. Absent: main reads the project's origin itself.
   */
  originUrl?: string | null;
};

export type ResumeCloudCliSignInArgs = { launchId: string; instanceId: string; laneId: string };
export type ChatLaunchIdArgs = { launchId: string };

/**
 * A cancel. `deleteComputer`: a DAEX Cloud launch whose computer someone used
 * (`ChatLaunchCloudState.computerInUse`), cancelled after the person saw that
 * warning and chose to delete that work too. Without it, the server keeps
 * such a computer and only the launch ends.
 */
export type ChatLaunchCancelArgs = ChatLaunchIdArgs & { deleteComputer?: boolean };

export type ChatLaunchQueueMessageArgs = {
  launchId: string;
  text: string;
  displayText?: string | null;
  attachments?: AgentChatFileRef[];
  /** Issues (Linear, GitHub, Jira) attached to the message. */
  contextAttachments?: AgentChatContextAttachment[];
  /**
   * The message's id from whoever queued it first (an ADE Cloud launch hands
   * its queued messages to the computer with their ids). It becomes the queued
   * message's id and its `clientSendId`, so a retried hand-off is queued and
   * sent once. Absent: the host makes one.
   */
  clientSendId?: string;
};

/** CLI launches: the launching client reports the PTY session it started in the lane. */
export type ChatLaunchCompleteClientArgs = {
  launchId: string;
  sessionId?: string | null;
  error?: string | null;
};
