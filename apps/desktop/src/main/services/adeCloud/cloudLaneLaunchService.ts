import { currentRepositoryAddressHere, sameRepositoryHere } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { markCloudLanePhase } from "../../sentry/ipcCallScope";
import { randomUUID } from "node:crypto";
import {
  CHAT_LAUNCH_CLOUD_STAGE_IDS,
  chatLaunchAlreadyStartedMessage,
  chatLaunchKindOf,
  createChatLaunchSnapshot,
  isChatLaunchTerminal,
  toQueuedMessage,
} from "../../../shared/chatLaunch";
import { normalizeCloudMachineName, type CloudAgentMaker } from "../../../shared/adeCloud";
import { createCloudCliFailureCheck, failedBeforeCloudCli, resumeRetainedCloudCli } from "../../../shared/cloudCliSignInRecovery";
import { sameMachineKey } from "../../../shared/machineAddress";
import type { MachineConnector } from "../machines/machineConnector";
import {
  adoptBrainLaunchSnapshot,
  CLOUD_LAUNCH_BRAIN_STAGE_IDS,
  cloudLaunchComputerGone,
  cloudLaunchFailureSentence,
  cloudLaunchRetryRoute,
  cloudLaunchVerdict,
  CLOUD_LAUNCH_UNKNOWN_SENTENCE,
  DEFAULT_FINISHED_RETENTION_MS,
  failingChatLaunchStage,
  LAUNCH_ANSWER_CHECK_MS,
  LAUNCH_ANSWER_SLOW_CHECK_MS,
  LEFT_COMPUTER_RETRY_MS,
  markCloudLaunchCancelled,
  markCloudLaunchCompleted,
  markCloudLaunchLaneDeleted,
  MAX_QUEUED_MESSAGES,
  newCloudLaunchState,
  setChatLaunchStage,
  showCloudLaunchEndFacts,
  showCloudLaunchRecord,
  withKeptComputerSentence,
  setupSizePastCard,
} from "../../../shared/cloudLaunchCard";
import { LAUNCH_MESSAGE_LOST_SENTENCE, LAUNCH_MESSAGE_UNSURE_SENTENCE } from "../../../shared/chatUserMessageStatus";
import { CLOUD_LANE_BRANCH_METADATA, cloudLaneLaunchStartRefusal, daexCloudClone } from "../../../shared/cloudLaneLaunch";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { deriveDeterministicLaneNameFromPrompt, deriveDeterministicLaneTitleFromPrompt } from "../../../shared/laneNameFallback";
import { requireNormalizedUuid } from "../../../shared/uuid";
import { launchModelRequiredMessage } from "../../../shared/launchModelRule";
import type {
  ChatLaunchChatArgs,
  ChatLaunchCloudStageId,
  ChatLaunchCloudState,
  ChatLaunchCompleteClientArgs,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ChatLaunchCancelArgs,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
  AgentChatEventHistorySnapshot,
  AgentChatFileRef,
  OpenProjectBinding,
  ResumeCloudCliSignInArgs,
} from "../../../shared/types";
import { AdeExpectedError } from "../../../shared/expectedError";
import { getErrorMessage } from "../shared/utils";
import { CloudCreateCancelled } from "./cloudMachineCreator";
import { createCloudLaneComputerStages } from "./cloudLaneComputerStages";
import { CLOUD_LAUNCH_DELETE_OWED, CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, type CloudLaunchRecord } from "../../../../../account-directory/src/cloud/contract";
import { launchFileName } from "./cloudLaunchFileCopies";
import { createCloudLaneLaunchRecordStore, type CloudLaneLaunchRecord } from "./cloudLaneLaunchRecords";
import {
  CANCEL_PIPELINE_WAIT_MS,
  CANCELLED_CREATE_FOLLOW_MS,
  CANCELLED_CREATE_FOLLOW_POLL_MS,
  CANT_CARRY_FILES,
  cantDeleteComputer,
  DEFAULT_RESUME_DELAY_MS,
  LaunchCancelled,
  LaunchCancelledOnServer,
  LaunchEndedOnServer,
  LaunchStepError,
  isLaunchNotFound,
  MessageNotTaken,
  RESUBSCRIBE_ATTEMPTS,
  RESUBSCRIBE_MS,
  clip,
  cloudLaneLaunchFailureSentence,
  githubClone,
  hasLocalAttachments,
  requireLaunchId,
  type CloudLaneLaunchDeps,
  type CloudLaneLaunchStartInput,
} from "./cloudLaneLaunchSteps";
import { BRAND } from "../../../shared/brand";

export type { CloudLaneLaunchDeps, CloudLaneLaunchStartInput } from "./cloudLaneLaunchSteps";

/**
 * "ADE Cloud" picked where a machine goes, then Send: one new cloud computer
 * for one new lane, and the chat starts there.
 *
 * One launch, two owners, one id. The launch id is the chat's session id,
 * the server launch's id and the computer's create request id
 * (`ade_request_id`).
 *
 * - Before the hand-off this service owns the launch here, and ADE's server
 *   launcher (`/cloud/launches`) runs it there (`cloudLaneComputerStages.ts`):
 *   the server makes the computer with a one-time join key, and the computer
 *   signs itself in (no device approval), clones the repository and starts
 *   the same launch on its own brain from this app's args (same `launchId`
 *   and `laneId`, lane start forced to `on: "remote"`). The `computer`,
 *   `join` and `clone` rows show the server's stages, and the brain's own
 *   rows too once the computer reports them there.
 * - The hand-off: once the computer is in the account, this app pairs with
 *   it, finds the brain's launch there and follows it, and hands it the
 *   messages typed meanwhile, in order. From then on that brain owns the
 *   launch, and it finishes with this app closed.
 *
 * Routing: the renderer keeps one contract, `window.ade.chatLaunch.*`. A start
 * whose args carry `cloud` comes here (`IPC.cloudLaneLaunchCall`). Every later
 * call asks this service first by launch id: before the hand-off it answers
 * from its own record; after it, it forwards the call to the computer's brain
 * through the computer's pin and adds the `cloud` block to what comes back.
 * An id it does not own falls through to the ordinary runtime route. Events
 * leave on `IPC.cloudLaneLaunchEvent`; after the hand-off they are the
 * brain's own `chat_launch_event`s, followed here while the launch is live.
 *
 * Two hosts run this core: the desktop app's main process
 * (`registerCloudLaneLaunchIpc.ts`) for a Send in the app, and a brain
 * (`cloudLaneLaunchBrainHost.ts`, the `cloud.lane_launch*` actions) for
 * `ade chat create --machine cloud` and agents. Each keeps its own records.
 *
 * Not tied to a window: closing the window that pressed Send stops nothing.
 * Each step is safe to run again (Retry, or ADE opening after a quit): the
 * same launch id answers the same server launch (a Retry of one whose
 * computer failed begins again on a new computer), and pairing and
 * connecting repeat. Nothing runs while no cloud launch is live.
 */

/**
 * A chat launch names its model, like every launch: ADE never picks one for a
 * caller (ADE Cloud would refuse it at "Make computer" anyway). Refused here,
 * before a computer is made, with the sentence that says what to pass.
 */
function requireChatModel(launch: { chat?: ChatLaunchChatArgs }): void {
  const create = launch.chat?.create;
  if (!create || create.modelId?.trim() || create.model?.trim()) return;
  throw new AdeExpectedError(launchModelRequiredMessage(create.provider ?? null, "model"), "user");
}

export function createCloudLaneLaunchService(deps: CloudLaneLaunchDeps & { connectMachine?: MachineConnector["connect"] }) {
  const { logger } = deps;
  const now = () => deps.now?.() ?? new Date();
  const nowIso = () => now().toISOString();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
  const finishedRetentionMs = deps.finishedRetentionMs ?? DEFAULT_FINISHED_RETENTION_MS;
  const store = createCloudLaneLaunchRecordStore({ recordsDir: deps.recordsDir, logger });
  const records = new Map<string, CloudLaneLaunchRecord>();
  const account = () => deps.creator.getAccountUserId?.() ?? null;
  let owner = account();
  // The desktop shares one records directory across sign-ins. Records without a known
  // owner can still be rediscovered from the signed-in account's own launch list.
  const belongs = (record: CloudLaneLaunchRecord): boolean =>
    !deps.creator.getAccountUserId || Boolean(record.accountUserId && record.accountUserId === account());
  const ownedRecord = (id: string) => {
    const record = records.get(id);
    return record && belongs(record) ? record : null;
  };

  type Runtime = {
    abort: AbortController;
    pipeline: Promise<void> | null;
    delivering: Promise<void> | null;
    unsubscribe: (() => void) | null;
    subscribing: boolean;
    resubscribeAttempts: number;
    /** A read of the brain failed and none worked since: repeats log at info. */
    readFailing: boolean;
    cliFailureCheck?: ReturnType<typeof createCloudCliFailureCheck>;
    resumingCli?: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    expiry: ReturnType<typeof setTimeout> | null;
  };
  const runtimes = new Map<string, Runtime>();
  let disposed = false;

  const runtimeFor = (launchId: string): Runtime => {
    let runtime = runtimes.get(launchId);
    if (!runtime) {
      runtime = { abort: new AbortController(), pipeline: null, delivering: null, unsubscribe: null, subscribing: false, resubscribeAttempts: 0, readFailing: false, timer: null, expiry: null };
      if (disposed) runtime.abort.abort();
      else runtimes.set(launchId, runtime);
    }
    return runtime;
  };

  const disposeRuntime = (launchId: string): void => {
    const runtime = runtimes.get(launchId);
    if (!runtime) return;
    runtime.unsubscribe?.();
    runtime.cliFailureCheck?.dispose();
    if (runtime.timer) clearTimeout(runtime.timer);
    if (runtime.expiry) clearTimeout(runtime.expiry);
    runtimes.delete(launchId);
  };

  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  /**
   * Which try of a launch a call belongs to. A Retry, a cancel, an end or another computer begins a new one. A call that
   * was out meanwhile (a read, an error, an action's answer) speaks for the try before it, and changes nothing.
   */
  const attempts = new WeakMap<CloudLaneLaunchRecord, object>();
  const attemptOf = (record: CloudLaneLaunchRecord): object => {
    const attempt = attempts.get(record) ?? {};
    attempts.set(record, attempt);
    return attempt;
  };
  const isCurrent = (record: CloudLaneLaunchRecord, attempt: object): boolean =>
    records.get(record.snapshot.launchId) === record && attempts.get(record) === attempt;
  const beginAttempt = (record: CloudLaneLaunchRecord): void => {
    const { launchId } = record.snapshot;
    attempts.set(record, {});
    serverAskedAt.delete(launchId);
    stopFollowing(launchId);
    const runtime = runtimes.get(launchId);
    if (runtime) {
      runtime.resubscribeAttempts = 0;
      runtime.cliFailureCheck?.dispose();
      delete runtime.cliFailureCheck;
    }
  };

  // ---------------------------------------------------------------------------
  // Snapshots
  // ---------------------------------------------------------------------------

  const scheduleExpiry = (record: CloudLaneLaunchRecord): void => {
    const launchId = record.snapshot.launchId;
    const snapshot = record.snapshot;
    const previous = runtimes.get(launchId);
    if (previous?.expiry) {
      clearTimeout(previous.expiry);
      previous.expiry = null;
    }
    if (disposed || snapshot.cloud.retainedCliSignIn || !isChatLaunchTerminal(snapshot.phase) || record.pendingMessageIds.length > 0) return;
    if (snapshot.phase === "cancelled" && !record.cleanupDone) return;
    const runtime = runtimeFor(launchId);
    runtime.expiry = setTimeout(() => {
      if (records.get(launchId) !== record) return;
      records.delete(launchId);
      disposeRuntime(launchId);
      store.unpersist(launchId);
      deps.emit({ type: "launch-removed", launchId });
    }, finishedRetentionMs);
    runtime.expiry.unref?.();
  };

  /** Every change goes out through here: count up, save, tell every window. */
  const publish = (record: CloudLaneLaunchRecord, options: { persist?: boolean } = {}): void => {
    if (disposed) return;
    record.snapshot.sequence += 1;
    record.snapshot.updatedAt = nowIso();
    if (options.persist !== false) store.persist(record);
    deps.emit({ type: "launch-updated", launch: clone(record.snapshot) });
    scheduleExpiry(record);
  };

  const stageOf = (record: CloudLaneLaunchRecord, id: ChatLaunchStageId): ChatLaunchStage | null =>
    record.snapshot.stages.find((stage) => stage.id === id) ?? null;

  const setStage = (
    record: CloudLaneLaunchRecord,
    id: ChatLaunchStageId,
    status: ChatLaunchStageStatus,
    patch: Partial<Omit<ChatLaunchStage, "id" | "status">> = {},
  ): void => {
    setChatLaunchStage(record.snapshot, id, status, nowIso(), patch);
  };

  const stageDurationMs = (record: CloudLaneLaunchRecord, id: ChatLaunchStageId): number | null => {
    const stage = stageOf(record, id);
    if (!stage?.startedAt || !stage.endedAt) return null;
    return Math.max(0, Date.parse(stage.endedAt) - Date.parse(stage.startedAt));
  };

  const noteFinished = (record: CloudLaneLaunchRecord, id: ChatLaunchCloudStageId): void => {
    logger.info("cloud_lane_launch.stage_done", {
      launchId: record.snapshot.launchId,
      stage: id,
      durationMs: stageDurationMs(record, id),
    });
  };

  const assertActive = (record: CloudLaneLaunchRecord, signal: AbortSignal): void => {
    if (disposed || signal.aborted || record.snapshot.phase === "cancelled" || (record.snapshot.kind === "cli" && !belongs(record))) throw new LaunchCancelled();
  };

  const isHandedOff = (record: CloudLaneLaunchRecord): boolean => record.snapshot.cloud.handedOff;

  /**
   * Whether the brain is followed (and read on `get`). A failed launch is not:
   * it waits for Retry, and every read reaches the computer and can wake it.
   */
  const isSettled = (record: CloudLaneLaunchRecord): boolean =>
    isChatLaunchTerminal(record.snapshot.phase) || record.snapshot.phase === "failed";

  /**
   * Whether the brain's event stream is followed: a launch still running, or
   * a finished one whose AI lane name has not landed yet (the name can arrive
   * after the chat started). Following stops once the record expires.
   */
  const followed = (record: CloudLaneLaunchRecord): boolean =>
    !runtimes.get(record.snapshot.launchId)?.cliFailureCheck?.following
    && (!isSettled(record) || (record.snapshot.laneNaming && !record.snapshot.cloud.computerGone && isChatLaunchTerminal(record.snapshot.phase)));

  /**
   * The brain's snapshot, served as this launch: its sequence above the local
   * one, the `cloud` block on it, and any message still waiting here behind
   * the ones the brain already holds.
   */
  /** The brain's sequence each launch last took (an event, a read or an action's answer). */
  const brainSequences = new Map<string, number>();
  /** A read the brain answered before an event this app already took: it would put an older state back. */
  const isStaleRead = (launchId: string, brain: ChatLaunchSnapshot): boolean =>
    brain.sequence < (brainSequences.get(launchId) ?? Number.NEGATIVE_INFINITY);

  const adoptBrainSnapshot = (record: CloudLaneLaunchRecord, brain: ChatLaunchSnapshot): void => {
    brainSequences.set(record.snapshot.launchId, brain.sequence);
    const local = record.snapshot;
    const pending = local.queuedMessages.filter((message) => record.pendingMessageIds.includes(message.id));
    record.snapshot = adoptBrainLaunchSnapshot(local, brain, { sequenceBase: record.sequenceBase, stillHere: pending });
    if (record.via === "server" && failedBeforeCloudCli(record.snapshot)) {
      // A hand-off during setup can precede every server sign-in stage.
      // The provider keeps Work visible. Only the server can grant recovery.
      const provider = record.launch.provider;
      if (brain.error === CLOUD_LAUNCH_SIGN_IN_TIMED_OUT && (provider === "claude" || provider === "codex")) {
        record.snapshot.cloud.cliSignInProvider = provider;
      }
      void checkSavedFailure(record);
    }
    // The computer's brain renames its computer with the lane (cloudLaneNameSync.ts):
    // this launch's sentences name it the same, never the placeholder it started on.
    const laneName = brain.laneName?.trim();
    if (laneName) record.computerName = normalizeCloudMachineName(laneName);
    // The brain's rows are the ones it was handed: the computer's row says the size this app knows now.
    showComputerSize(record);
    // Setup moved the computer up: the size comes from the server.
    const movedTo = setupSizePastCard(record.snapshot.cloud, brain);
    if (movedTo != null) {
      void refreshServerSize(record, movedTo).then((changed) => {
        if (!changed || records.get(record.snapshot.launchId) !== record) return;
        showComputerSize(record);
        publish(record);
      });
    }
  };

  /** The computer row's words, once the size is bigger than the one asked for (`sizeNote`). */
  const showComputerSize = (record: CloudLaneLaunchRecord): void => {
    if (!record.snapshot.cloud.sizeNote) return;
    const computer = record.snapshot.stages.find((stage) => stage.id === "computer");
    const words = computerWords(record);
    if (computer && words) computer.detail = words;
  };

  /**
   * Writes the lane's branch into its computer's metadata once the brain
   * named it, so a lane that outlives its computer (the 30-day rule) knows
   * where to start again. Metadata writes replace, so it merges first. One
   * write at a time per launch, and a write a newer name replaced is skipped,
   * so a slow placeholder write can never land after the AI-named branch.
   */
  const branchWrites = new Map<string, Promise<void>>();
  const recordBranch = (record: CloudLaneLaunchRecord): void => {
    const branchRef = record.snapshot.branchRef?.trim() || null;
    const instanceId = record.snapshot.cloud.instanceId;
    if (!branchRef || !instanceId || record.branchRecorded === branchRef || record.snapshot.phase === "cancelled") return;
    record.branchRecorded = branchRef;
    const launchId = record.snapshot.launchId;
    const write = (branchWrites.get(launchId) ?? Promise.resolve()).then(async () => {
      if (record.branchRecorded !== branchRef) return;
      const client = await providerClient();
      const instance = await client.getInstance(instanceId);
      if (instance.metadata[CLOUD_LANE_BRANCH_METADATA] === branchRef) return;
      await client.setInstanceMetadata(instanceId, { ...instance.metadata, [CLOUD_LANE_BRANCH_METADATA]: branchRef });
    }).catch((error: unknown) => {
      // Tried again on the next snapshot that names it.
      if (record.branchRecorded === branchRef) record.branchRecorded = null;
      logger.warn("cloud_lane_launch.branch_metadata_failed", { launchId, error: getErrorMessage(error) });
    });
    branchWrites.set(launchId, write);
    void write.finally(() => {
      if (branchWrites.get(launchId) === write) branchWrites.delete(launchId);
    });
  };

  /** What a reader gets: the record's snapshot, unshared. */
  const served = (record: CloudLaneLaunchRecord): ChatLaunchSnapshot => {
    if (!belongs(record)) throw new AdeExpectedError("This launch belongs to another account.", "user");
    return clone(record.snapshot);
  };

  // ---------------------------------------------------------------------------
  // The computer, through the server launcher (cloudLaneComputerStages.ts)
  // ---------------------------------------------------------------------------

  const computerStages = (transport: CloudLaneLaunchDeps) => createCloudLaneComputerStages(
    transport,
    { stageOf, setStage, noteFinished, nowIso, publish, persist: (record) => store.persist(record), assertActive },
    { logger, sleep },
  );
  const { providerClient, runServerLaunch, readOnServer, cancelOnServer, deleteOwnComputers, refreshServerSize, computerWords } = computerStages(deps);
  // A Retry detected by a status read is another device's start. Follow it
  // without letting the initial bind pass wake the replacement computer.
  const followServerLaunch = computerStages({ ...deps, connect: (targetId) => deps.connect(targetId, { background: true }) }).runServerLaunch;

  // ---------------------------------------------------------------------------
  // Hand-off, and following the brain after it
  // ---------------------------------------------------------------------------

  const markRemoved = (launchId: string): void => {
    if (!records.has(launchId)) return;
    records.delete(launchId);
    disposeRuntime(launchId);
    store.unpersist(launchId);
    deps.emit({ type: "launch-removed", launchId });
  };

  const onBrainEvent = (launchId: string, event: ChatLaunchEvent): void => {
    const record = records.get(launchId);
    if (!record || !isHandedOff(record) || record.snapshot.cloud.computerGone) return;
    if (record.snapshot.kind === "cli" && (!belongs(record) || !followed(record))) return;
    if (event.type === "launch-removed") {
      if (event.launchId === launchId) void brainDropped(record);
      return;
    }
    if (event.launch.launchId !== launchId) return;
    if (record.snapshot.kind === "cli" && event.launch.sequence <= (brainSequences.get(launchId) ?? -1)) return;
    adoptBrainSnapshot(record, event.launch);
    recordBranch(record);
    // Progress ticks are many; only settled changes are written down.
    const settled = !event.launch.stages.some((stage) => stage.status === "running") || isChatLaunchTerminal(event.launch.phase);
    publish(record, { persist: settled });
    // A finished launch is followed until its AI name lands (`followed`), so
    // the lane's name and renamed branch reach the card and the computer's
    // metadata.
    if (!followed(record)) stopFollowing(launchId);
  };

  const stopFollowing = (launchId: string): void => {
    const runtime = runtimes.get(launchId);
    if (!runtime) return;
    runtime.unsubscribe?.();
    runtime.unsubscribe = null;
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = null;
  };

  /** Follows the brain's events for a live, handed-off launch; tries again if the stream drops. */
  const follow = async (record: CloudLaneLaunchRecord): Promise<void> => {
    const launchId = record.snapshot.launchId;
    const binding = record.snapshot.cloud.binding;
    const runtime = runtimeFor(launchId);
    if (disposed || !binding || !isHandedOff(record) || runtime.unsubscribe || runtime.subscribing || !followed(record)) return;
    const attempt = attemptOf(record);
    runtime.subscribing = true;
    try {
      const unsubscribe = await deps.subscribeChatLaunchEvents(
        binding,
        (event) => { if (isCurrent(record, attempt)) onBrainEvent(launchId, event); },
        () => {
          if (!isCurrent(record, attempt)) return;
          runtime.unsubscribe = null;
          scheduleFollowAgain(launchId);
        },
      );
      if (!isCurrent(record, attempt) || disposed || !followed(record)) {
        unsubscribe();
        return;
      }
      runtime.unsubscribe = unsubscribe;
      runtime.resubscribeAttempts = 0;
      // One read once subscribed: a change between the hand-off's read (or
      // the last stream) and this subscribe never comes as an event.
      void refreshFromBrain(record);
    } catch (error) {
      logger.warn("cloud_lane_launch.follow_failed", { launchId, error: getErrorMessage(error) });
      if (isCurrent(record, attempt)) scheduleFollowAgain(launchId);
    } finally {
      runtime.subscribing = false;
      // The launch began again meanwhile, and could not be followed until this ended.
      if (records.get(launchId) === record && !isCurrent(record, attempt)) void follow(record);
    }
  };

  const scheduleFollowAgain = (launchId: string): void => {
    const record = records.get(launchId);
    const runtime = runtimes.get(launchId);
    if (disposed || !record || !runtime || runtime.timer || !followed(record)) return;
    if (runtime.resubscribeAttempts >= RESUBSCRIBE_ATTEMPTS) {
      // `get` still reads the brain on demand. The server says when the launch ended, and that read wakes no computer.
      if (runtime.resubscribeAttempts === RESUBSCRIBE_ATTEMPTS) logger.warn("cloud_lane_launch.follow_gave_up", { launchId });
      runtime.resubscribeAttempts += 1;
      if (record.via !== "server") return;
      const attempt = attemptOf(record);
      runtime.timer = setTimeout(() => {
        runtime.timer = null;
        void askServer(record).finally(() => { if (isCurrent(record, attempt)) scheduleFollowAgain(launchId); });
      }, LAUNCH_ANSWER_SLOW_CHECK_MS);
      runtime.timer.unref?.();
      return;
    }
    runtime.resubscribeAttempts += 1;
    runtime.timer = setTimeout(() => {
      runtime.timer = null;
      if (!followed(record)) return;
      void refreshFromBrain(record).finally(() => void follow(record));
    }, RESUBSCRIBE_MS);
    runtime.timer.unref?.();
  };

  /**
   * DAEX Cloud's answer about a launch (`cloudLaunchVerdict`), put on the card. Only it ends a launch whose computer is
   * silent. A deleted lane ends quietly; a computer that nobody deleted, gone before the agent started, is a failure.
   */
  const takeServerAnswer = (record: CloudLaneLaunchRecord, server: CloudLaunchRecord | null): void => {
    const { snapshot } = record;
    const { launchId } = snapshot;
    const verdict = cloudLaunchVerdict(server, snapshot.cloud.instanceId);
    if (server && verdict === "elsewhere") {
      followElsewhere(record, server);
      return;
    }
    if (verdict === "unknown") {
      // Its record expired, so it ended long ago. What the person typed and no computer took keeps the card.
      if (record.pendingMessageIds.length === 0) markRemoved(launchId);
      else refuseUnknown(record);
      return;
    }
    if (!server) return;
    if (server.state !== "draft") record.onServer = true;
    if (verdict === "goes_on") {
      goOn(record, server);
      return;
    }
    // A Retry on another device that made no computer: the earlier one is replaced all the same.
    const replaced = snapshot.cloud.instanceId != null && server.instanceId !== snapshot.cloud.instanceId;
    if (replaced) leaveComputer(record);
    delete snapshot.cloud.checking;
    const gone = cloudLaunchComputerGone(server);
    const shown = server.state === "failed" && snapshot.kind === "cli"
      ? showCloudLaunchRecord(snapshot, server, { computerName: record.computerName, computer: computerWords(record) }, nowIso)
      : null;
    const changed = showCloudLaunchEndFacts(snapshot.cloud, server) || shown?.changed;
    if (snapshot.cloud.retainedCliSignIn) {
      snapshot.laneCreated = true;
      // A refresh of the same failure must not supersede a recovery already in flight.
      if (!changed && !replaced && snapshot.phase === "failed") return;
    }
    beginAttempt(record);
    if (verdict === "lane_deleted" || (gone && snapshot.agentStarted)) {
      const unsent = snapshot.queuedMessages.filter((message) => record.pendingMessageIds.includes(message.id));
      markCloudLaunchLaneDeleted(snapshot, server, nowIso());
      // What the person typed and no computer took stays on the card, and says what to do.
      snapshot.queuedMessages = unsent.map((message) => ({ ...message, deliveryError: LAUNCH_MESSAGE_LOST_SENTENCE }));
      record.pendingMessageIds = [];
      publish(record);
      logger.info("cloud_lane_launch.lane_deleted", { launchId, instanceId: snapshot.cloud.instanceId, by: server.computerDeletedBy ?? null });
    } else if (verdict === "cancelled") {
      void cancelledOnServer(record, server.endNote ?? null, server.keptComputerId ?? null);
    } else if (snapshot.phase !== "failed" || changed || replaced) {
      fail(record, snapshot.cloud.retainedCliSignIn ? null : failingChatLaunchStage(snapshot) ?? "agent", new LaunchStepError(cloudLaunchFailureSentence(server)));
    }
  };

  /** A launch that did not end: done with its computer silent, or failed on this card and going on at the server. */
  const goOn = (record: CloudLaneLaunchRecord, server: CloudLaunchRecord): void => {
    const { snapshot } = record;
    // Only its files are there: Retry starts it.
    if (server.state === "draft") return;
    delete snapshot.cloud.retainedCliSignIn;
    if (server.state === "done" && (record.pendingMessageIds.length === 0 || record.droppedByBrain)) {
      beginAttempt(record);
      delete snapshot.cloud.retryRefused;
      markCloudLaunchCompleted(snapshot, server, nowIso());
      publish(record);
    } else if (!isHandedOff(record)) {
      // Its steps go on from here, and the launch is only read (`onServer`): its prompt went out already.
      record.retryOnServer = false;
      runAgain(record, { startedAt: snapshot.startedAt });
    } else if (snapshot.phase === "failed") {
      beginAttempt(record);
      delete snapshot.cloud.retryRefused;
      snapshot.phase = "running";
      snapshot.error = null;
      snapshot.endedAt = null;
      for (const stage of snapshot.stages) if (stage.status === "failed") setStage(record, stage.id, "pending");
      publish(record);
      void refreshFromBrain(record).then(() => deliverQueued(record)).finally(() => void follow(record));
    }
  };

  /** The server has no launch any more, so nobody can say what its agent took: the card says so, and has no Retry. */
  const refuseUnknown = (record: CloudLaneLaunchRecord): void => {
    record.snapshot.cloud.retryRefused = true;
    for (const message of record.snapshot.queuedMessages) {
      if (record.pendingMessageIds.includes(message.id)) message.deliveryError = LAUNCH_MESSAGE_UNSURE_SENTENCE;
    }
    fail(record, failingChatLaunchStage(record.snapshot) ?? "agent", new LaunchStepError(CLOUD_LAUNCH_UNKNOWN_SENTENCE));
  };

  /** Cancelled from the web, the phone, the CLI or another desktop: a cancel here too, not a failure to retry. */
  const cancelledOnServer = (record: CloudLaneLaunchRecord, endNote: string | null, keptComputerId: string | null): Promise<void> => {
    // A computer that cancel kept (someone used it) stays, and the cancel's toast says so.
    const kept = keptComputerId != null;
    record.snapshot.cloud.endNote = kept ? withKeptComputerSentence(endNote) : endNote;
    markCancelled(record);
    publish(record);
    logger.info("cloud_lane_launch.cancelled_on_server", { launchId: record.snapshot.launchId, instanceId: record.snapshot.cloud.instanceId, kept });
    return cleanUp(record, { serverCancelled: true, computerKept: kept });
  };

  /** A Retry on another device gave the launch another computer: this app follows that one from the start, and ends nothing. */
  const followElsewhere = (record: CloudLaneLaunchRecord, server: CloudLaunchRecord): void => {
    leaveComputer(record);
    if (record.snapshot.kind === "cli") {
      // A Retry can still be deleting the old computer. With no instance
      // yet, onServer is what makes the pipeline read instead of POST.
      record.onServer = true;
      record.snapshot.cloud.instanceId = server.instanceId;
      record.snapshot.cloud.machineKey = null;
      delete record.pendingJoin;
    }
    record.retryOnServer = false;
    runAgain(record);
    logger.info("cloud_lane_launch.followed_elsewhere", { launchId: record.snapshot.launchId });
  };

  /** While the brain can't be read, the server is asked how the launch stands, at most once a minute per launch. */
  const serverAskedAt = new Map<string, number>();
  const askServer = async (record: CloudLaneLaunchRecord): Promise<void> => {
    const { launchId, cloud } = record.snapshot;
    if (!cloud.instanceId || record.via !== "server" || !isHandedOff(record) || isSettled(record)) return;
    const attempt = attemptOf(record);
    const now = Date.now();
    if (now - (serverAskedAt.get(launchId) ?? 0) < LAUNCH_ANSWER_CHECK_MS) return;
    serverAskedAt.set(launchId, now);
    markCloudLanePhase("server_read");
    let server: CloudLaunchRecord | null | undefined;
    try {
      server = await readOnServer(record);
    } catch (error) {
      logger.info("cloud_lane_launch.server_answer_failed", { launchId, error: getErrorMessage(error) });
    }
    if (!isCurrent(record, attempt) || isSettled(record)) return;
    if (server !== undefined) takeServerAnswer(record, server);
    if (records.get(launchId) !== record || isSettled(record) || !isHandedOff(record) || record.snapshot.cloud.checking) return;
    record.snapshot.cloud.checking = true;
    publish(record, { persist: false });
  };

  /**
   * The brain keeps this launch no more: it finished there a while ago. Nothing the person typed goes with it: the server
   * says how the launch ended, and what still waits here goes to its chat. No answer keeps all of it, and asks again.
   */
  const brainDropped = async (record: CloudLaneLaunchRecord): Promise<void> => {
    const { launchId } = record.snapshot;
    if (record.pendingMessageIds.length === 0 && (isSettled(record) || record.via !== "server")) {
      markRemoved(launchId);
      return;
    }
    if (record.snapshot.phase === "failed") return;
    if (!record.droppedByBrain) {
      record.droppedByBrain = true;
      store.persist(record);
    }
    if (!isSettled(record)) {
      // An app before the server launcher made it: only the brain knew it.
      if (record.via !== "server") {
        beginAttempt(record);
        markCloudLaunchCompleted(record.snapshot, null, nowIso());
        publish(record);
      } else await askServer(record);
    }
    if (records.get(launchId) !== record || !record.droppedByBrain || disposed) return;
    const runtime = runtimeFor(launchId);
    if (isChatLaunchTerminal(record.snapshot.phase)) {
      // Its name comes with the brain's launch, so none comes any more.
      record.snapshot.laneNaming = false;
      stopFollowing(launchId);
      if (record.pendingMessageIds.length > 0 && !runtime.delivering) void deliverQueued(record);
    } else if (!isSettled(record) && !runtime.timer) {
      // The server alone is asked: that wakes no computer.
      runtime.timer = setTimeout(() => {
        runtime.timer = null;
        void brainDropped(record);
      }, LAUNCH_ANSWER_CHECK_MS);
      runtime.timer.unref?.();
    }
  };

  /** One read of the brain's snapshot; false when it could not be read. Null answers mean the brain dropped a finished launch. */
  const refreshFromBrain = async (record: CloudLaneLaunchRecord): Promise<boolean> => {
    const binding = record.snapshot.cloud.binding;
    if (!binding || !isHandedOff(record)) return false;
    const launchId = record.snapshot.launchId;
    const attempt = attemptOf(record);
    try {
      const brain = await deps.callChatAction(binding, "getLaunch", { args: { launchId } }) as ChatLaunchSnapshot | null;
      // A read that was out when the launch ended or moved to another computer says nothing about it now, nor does "no launch".
      if (!isCurrent(record, attempt) || record.snapshot.cloud.computerGone) return false;
      if (record.snapshot.kind === "cli" && (!belongs(record) || !followed(record))) return false;
      const reading = runtimes.get(launchId);
      const back = reading?.readFailing === true;
      if (reading) reading.readFailing = false;
      if (!brain) {
        await brainDropped(record);
        return true;
      }
      if (!isStaleRead(launchId, brain)) {
        adoptBrainSnapshot(record, brain);
        recordBranch(record);
        publish(record);
      }
      // What could not go while the computer was silent goes now.
      if (back && record.pendingMessageIds.length > 0 && !reading?.delivering) void deliverQueued(record);
      return true;
    } catch (error) {
      if (!isCurrent(record, attempt)) return false;
      // The follow loop reads each few seconds: one warn for each outage.
      const reading = runtimes.get(launchId);
      const repeat = reading?.readFailing === true;
      if (reading) reading.readFailing = true;
      logger[repeat ? "info" : "warn"]("cloud_lane_launch.brain_read_failed", { launchId, error: getErrorMessage(error) });
      await askServer(record);
      return false;
    }
  };

  /**
   * Files from this computer named in the launch, sent to the project on the
   * new computer: the same list with each file's path there. Each file goes
   * once per launch (`record.carriedFiles`), so a Retry sends none twice.
   * Links and files already there pass as they are.
   */
  const carryAttachments = async (
    record: CloudLaneLaunchRecord,
    list: AgentChatFileRef[] | undefined,
    /** This computer's copies for this message: the start's (`localCopies`), or a queued message's own. */
    copies: Record<string, string> | undefined = record.localCopies,
  ): Promise<AgentChatFileRef[] | undefined> => {
    if (!list?.length || !hasLocalAttachments(list)) return list;
    const binding = record.snapshot.cloud.binding;
    const upload = deps.uploadAttachment;
    if (!binding || !upload) throw new LaunchStepError(CANT_CARRY_FILES);
    const carried = (record.carriedFiles ??= {});
    const out: AgentChatFileRef[] = [];
    for (const attachment of list) {
      if (attachment.type === "image-url") {
        out.push(attachment);
        continue;
      }
      // Keyed by the bytes read: two messages can name one path with different copies.
      const sourcePath = copies?.[attachment.path] ?? attachment.path;
      const there = carried[sourcePath];
      if (there) {
        out.push({ ...attachment, path: there });
        continue;
      }
      const filename = launchFileName(attachment.path, sourcePath);
      try {
        const uploaded = await upload(binding, { sourcePath, filename });
        carried[sourcePath] = uploaded.path;
        store.persist(record);
        out.push({ ...attachment, path: uploaded.path });
      } catch (error) {
        throw new LaunchStepError(`${BRAND.NAME} couldn't send ${filename} to the new computer: ${getErrorMessage(error).replace(/\.$/, "")}. Retry to send it again.`);
      }
    }
    return out;
  };

  /** One message to the computer: to the launch there, or to its chat once the brain keeps the launch no more. */
  const sendToComputer = async (
    record: CloudLaneLaunchRecord,
    id: string,
    message: Pick<ChatLaunchQueueMessageArgs, "text" | "displayText" | "contextAttachments">,
    attachments: AgentChatFileRef[] | undefined,
  ): Promise<ChatLaunchSnapshot | null> => {
    const { launchId, sessionId, cloud } = record.snapshot;
    const args = {
      text: message.text,
      ...(message.displayText ? { displayText: message.displayText } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(message.contextAttachments?.length ? { contextAttachments: message.contextAttachments } : {}),
      // A retried hand-off (the reply was lost) is queued and sent once.
      clientSendId: id,
    };
    if (!record.droppedByBrain) return await deps.callChatAction(cloud.binding!, "queueLaunchMessage", { args: { launchId, ...args } }) as ChatLaunchSnapshot;
    // `sentByUser`: it joins a turn that runs, as the launch there would send it.
    const sent = await deps.callChatAction(cloud.binding!, "sendMessage", { args: { sessionId: sessionId ?? launchId, sentByUser: true, ...args } }) as { ok?: boolean; note?: string } | null;
    if (sent?.ok === false) throw new MessageNotTaken(sent.note?.trim() || "Couldn't send.");
    return null;
  };

  /** Whether the chat shows a message that went out with no answer. False proves nothing: only the newest rows are read. */
  const chatHasMessage = async (record: CloudLaneLaunchRecord, id: string): Promise<boolean> => {
    const { launchId, sessionId, cloud } = record.snapshot;
    try {
      const history = await deps.callChatAction(cloud.binding!, "getChatEventHistory", { args: { sessionId: sessionId ?? launchId } }) as AgentChatEventHistorySnapshot | null;
      return (history?.events ?? []).some(({ event }) => event.type === "user_message" && event.clientSendId === id);
    } catch (error) {
      logger.info("cloud_lane_launch.chat_read_failed", { launchId, error: getErrorMessage(error) });
      return false;
    }
  };

  /** A message that waits here no more: the computer took it, or the person went past it. */
  const forgetQueued = (record: CloudLaneLaunchRecord, id: string): void => {
    record.pendingMessageIds = record.pendingMessageIds.filter((entry) => entry !== id);
    record.triedMessageIds = record.triedMessageIds?.filter((entry) => entry !== id);
    record.snapshot.queuedMessages = record.snapshot.queuedMessages.filter((message) => message.id !== id);
    if (record.messageCopies) delete record.messageCopies[id];
  };

  /** Messages typed before the brain had the launch, to the brain in order. Stops at the first that fails. */
  const deliverQueued = (record: CloudLaneLaunchRecord): Promise<void> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.delivering) return runtime.delivering;
    const attempt = attemptOf(record);
    const run = (async () => {
      const binding = record.snapshot.cloud.binding;
      if (!binding) return;
      const launchId = record.snapshot.launchId;
      // The launch as it is there decides where a message goes. A computer that is silent got nothing.
      const read = record.pendingMessageIds.length === 0 || await refreshFromBrain(record);
      if (!isCurrent(record, attempt)) return;
      for (;;) {
        // The brain's own queue holds what it got; only messages still here are sent.
        const nextId = record.pendingMessageIds[0];
        const next = nextId ? record.snapshot.queuedMessages.find((message) => message.id === nextId) : undefined;
        if (nextId && !next) {
          record.pendingMessageIds.shift();
          continue;
        }
        if (!next || disposed || record.snapshot.phase === "cancelled") return;
        // How it ended is not known yet: the server is asked again (`brainDropped`), and nothing goes out before.
        if (record.droppedByBrain && !isChatLaunchTerminal(record.snapshot.phase)) return;
        if (!read) {
          next.deliveryError ??= `${BRAND.NAME} can't reach the computer.`;
          publish(record);
          return;
        }
        const wentBefore = record.triedMessageIds?.includes(next.id) === true;
        if (wentBefore) {
          const there = await chatHasMessage(record, next.id);
          if (!isCurrent(record, attempt)) return;
          if (there) {
            forgetQueued(record, next.id);
            publish(record);
            continue;
          }
          // The launch there knows a repeat by its id. The chat alone does not, so nobody sends this one twice but the person.
          if (record.droppedByBrain) {
            next.deliveryError = LAUNCH_MESSAGE_UNSURE_SENTENCE;
            publish(record);
            return;
          }
        }
        try {
          const attachments = await carryAttachments(record, next.attachments, record.messageCopies?.[next.id] ?? record.localCopies);
          if (!isCurrent(record, attempt)) return;
          // Written before it goes: a quit now leaves a message that the computer may have.
          record.triedMessageIds = [...new Set([...(record.triedMessageIds ?? []), next.id])];
          store.persist(record);
          const brain = await sendToComputer(record, next.id, next, attachments);
          // The computer it went to is not the launch's any more: the message still waits for the one that is.
          if (!isCurrent(record, attempt)) return;
          forgetQueued(record, next.id);
          // Written before the next send, so a quit now never sends this one twice.
          store.persist(record);
          if (brain?.launchId === launchId) adoptBrainSnapshot(record, brain);
          publish(record);
        } catch (error) {
          const dropped = !record.droppedByBrain && isLaunchNotFound(error);
          // The computer said that it did not take it, so it can go again. That says nothing about an earlier time with no answer.
          if (!wentBefore && (dropped || error instanceof MessageNotTaken)) record.triedMessageIds = record.triedMessageIds?.filter((id) => id !== next.id);
          if (!isCurrent(record, attempt)) return;
          if (dropped) {
            await brainDropped(record);
            if (!isCurrent(record, attempt)) return;
            if (record.droppedByBrain) continue;
          }
          const message = clip(getErrorMessage(error), 200);
          logger.warn("cloud_lane_launch.queued_delivery_failed", { launchId, error: getErrorMessage(error) });
          // Nothing sends it again by itself once only the chat is left.
          next.deliveryError = record.droppedByBrain && record.triedMessageIds?.includes(next.id) ? LAUNCH_MESSAGE_UNSURE_SENTENCE : message || "Couldn't send.";
          publish(record);
          return;
        }
      }
    })().finally(() => {
      if (runtime.delivering === run) runtime.delivering = null;
    }).then(async () => {
      // A Retry meanwhile found this delivery still out: what waits goes now.
      if (records.get(record.snapshot.launchId) === record && !isCurrent(record, attempt) && isHandedOff(record)) await deliverQueued(record);
    });
    runtime.delivering = run;
    return run;
  };

  /** The computer's brain holds the launch: from here on it is followed, and the messages typed meanwhile go to it. */
  const handOff = async (record: CloudLaneLaunchRecord, brain: ChatLaunchSnapshot): Promise<void> => {
    record.sequenceBase = record.snapshot.sequence;
    delete record.snapshot.cloud.approvalUrl;
    // Queued here and not yet sent stay ahead of nothing: the brain's queue is empty at its start.
    adoptBrainSnapshot(record, brain);
    publish(record);
    logger.info("cloud_lane_launch.handed_off", {
      launchId: record.snapshot.launchId,
      instanceId: record.snapshot.cloud.instanceId,
      queued: record.pendingMessageIds.length,
    });
    void follow(record);
    await deliverQueued(record);
  };

  // ---------------------------------------------------------------------------
  // The pipeline
  // ---------------------------------------------------------------------------

  /** `stageId` null: the failure has no row of its own (the sign-in step); the card says why under the rows. */
  const fail = (record: CloudLaneLaunchRecord, stageId: ChatLaunchStageId | null, error: unknown): void => {
    if (record.snapshot.cloud.retainedCliSignIn) record.snapshot.laneCreated = true;
    const sentence = cloudLaneLaunchFailureSentence(stageId ?? "agent", error);
    if (stageId) setStage(record, stageId, "failed", { error: sentence });
    record.snapshot.phase = "failed";
    record.snapshot.error = sentence;
    delete record.snapshot.cloud.checking;
    // A refusal the card answers itself (the computer limit card); a retry clears it.
    if (error instanceof LaunchStepError && error.refusal) record.snapshot.cloud.refusal = error.refusal;
    else delete record.snapshot.cloud.refusal;
    if (error instanceof LaunchStepError && error.fix) record.snapshot.cloud.fix = error.fix;
    else delete record.snapshot.cloud.fix;
    publish(record);
    logger.warn("cloud_lane_launch.failed", {
      launchId: record.snapshot.launchId,
      stage: stageId,
      instanceId: record.snapshot.cloud.instanceId,
      error: getErrorMessage(error),
    });
    // Nothing is followed until Retry: a start the brain never took has nothing
    // there, and a failed one only waits (each read could wake the computer).
    stopFollowing(record.snapshot.launchId);
  };

  /**
   * A launch from an ADE before the server launcher: its computer was made
   * here and never joins by itself. That computer is deleted, and the launch
   * starts again on the server, under the same id.
   */
  const startOverOnServer = async (record: CloudLaneLaunchRecord): Promise<void> => {
    const launchId = record.snapshot.launchId;
    if (record.snapshot.cloud.instanceId || record.snapshot.stages.some((stage) => stage.id === "computer" && stage.startedAt)) {
      const { found, deleted } = await deleteOwnComputers(record);
      if (found > deleted) throw new LaunchStepError(cantDeleteComputer(record.computerName));
    }
    record.snapshot.cloud.instanceId = null;
    record.snapshot.cloud.machineKey = null;
    record.snapshot.cloud.binding = null;
    record.targetId = null;
    for (const id of CHAT_LAUNCH_CLOUD_STAGE_IDS) setStage(record, id, "pending");
    record.via = "server";
    delete record.onServer;
    store.persist(record);
    logger.info("cloud_lane_launch.moved_to_server", { launchId });
  };

  const runPipelineOnce = async (record: CloudLaneLaunchRecord): Promise<void> => {
    const signal = runtimeFor(record.snapshot.launchId).abort.signal;
    try {
      record.snapshot.phase = "running";
      record.snapshot.error = null;
      delete record.snapshot.cloud.checking;
      delete record.snapshot.cloud.refusal;
      delete record.snapshot.cloud.fix;
      // A new try has no end note yet; one from an earlier cancel doesn't speak for this one.
      delete record.snapshot.cloud.endNote;
      if (record.via !== "server") await startOverOnServer(record);
      assertActive(record, signal);
      const run = record.snapshot.kind === "cli" && record.onServer && !record.retryOnServer ? followServerLaunch : runServerLaunch;
      const brain = await run(record, signal);
      assertActive(record, signal);
      await handOff(record, brain);
    } catch (error) {
      if (error instanceof LaunchCancelled || error instanceof CloudCreateCancelled || record.snapshot.phase === "cancelled" || disposed) return;
      if (error instanceof LaunchEndedOnServer) {
        // The card is on its way on the screen: it says why it stops, where a saved one goes without a word.
        if (error.server) takeServerAnswer(record, error.server);
        else refuseUnknown(record);
        return;
      }
      if (error instanceof LaunchCancelledOnServer) {
        await cancelledOnServer(record, error.endNote, error.keptComputerId);
        return;
      }
      fail(record, error instanceof LaunchStepError && error.onSignIn ? null : failingChatLaunchStage(record.snapshot), error);
    }
  };

  const runPipeline = (record: CloudLaneLaunchRecord): Promise<void> => {
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.pipeline) return runtime.pipeline;
    const run = runPipelineOnce(record).finally(() => {
      if (runtime.pipeline === run) runtime.pipeline = null;
    });
    runtime.pipeline = run;
    return run;
  };

  // ---------------------------------------------------------------------------
  // Cancel cleanup
  // ---------------------------------------------------------------------------

  /** Cancel's cleanup; a create still in flight is followed until its computer shows up and is deleted. */
  /** Cancelled here: rows not done are skipped, and messages queued for the chat go with it. */
  const markCancelled = (record: CloudLaneLaunchRecord): void => {
    beginAttempt(record);
    markCloudLaunchCancelled(record.snapshot, nowIso());
    record.pendingMessageIds = [];
  };

  /** Launches whose computer a cancel couldn't delete yet: the tries this app made while open (`LEFT_COMPUTER_RETRY_MS`). */
  const leftRetries = new Map<string, { tries: number; waiting: boolean }>();

  /** The computer isn't deleted yet: the card and the notice say `message`, and this app tries again by itself a few times. */
  const computerLeft = (record: CloudLaneLaunchRecord, message: string): void => {
    record.snapshot.error = message;
    record.snapshot.cloud.computerLeft = true;
    publish(record);
    const launchId = record.snapshot.launchId;
    const state = leftRetries.get(launchId) ?? { tries: 0, waiting: false };
    leftRetries.set(launchId, state);
    if (state.waiting || state.tries >= LEFT_COMPUTER_RETRY_MS.length || disposed) return;
    const wait = LEFT_COMPUTER_RETRY_MS[state.tries]!;
    state.tries += 1;
    state.waiting = true;
    void (async () => {
      await sleep(wait);
      state.waiting = false;
      if (disposed || records.get(launchId) !== record || record.cleanupDone || !record.snapshot.cloud.computerLeft) return;
      logger.info("cloud_lane_launch.left_computer_retry", { launchId, attempt: state.tries });
      await cleanUp(record);
    })();
  };

  /** Its computer is gone (or kept): nothing is left to say or to try. */
  const computerNotLeft = (record: CloudLaneLaunchRecord): void => {
    record.snapshot.cloud.computerLeft = false;
    leftRetries.delete(record.snapshot.launchId);
  };

  const cleanUp = async (record: CloudLaneLaunchRecord, options: { serverCancelled?: boolean; computerKept?: boolean; computerOwed?: boolean } = {}): Promise<void> => {
    const launchId = record.snapshot.launchId;
    // Someone used its computer and the person never chose to delete that work: it stays, a plain computer of the account.
    const keep = () => {
      logger.info("cloud_lane_launch.cancelled_computer_kept", { launchId, instanceId: record.snapshot.cloud.instanceId });
      // Said where the cancel's end note shows (the cancel's toast), after what the wait cost.
      record.snapshot.cloud.endNote = withKeptComputerSentence(record.snapshot.cloud.endNote);
      record.snapshot.error = null;
      computerNotLeft(record);
      record.cleanupDone = true;
      publish(record);
    };
    if (options.computerKept) {
      keep();
      return;
    }
    // The server closed the launch but couldn't delete its computer yet: it keeps trying, and its sentence says so.
    // This app's own delete would find nothing (the server lists it no more), so it asks the server again later.
    if (options.computerOwed) {
      computerLeft(record, record.snapshot.error ?? CLOUD_LAUNCH_DELETE_OWED);
      return;
    }
    try {
      // The server's cancel first: it deletes the computer, also one its create
      // is still making. `cancel` already asked (`serverCancelled`); this is ADE
      // opening again on a cancel whose delete didn't finish, which the server
      // tries once more.
      // A launch handed off asks too once its computer's delete is owed: the server's delete is the one left.
      if (!options.serverCancelled && (!isHandedOff(record) || record.snapshot.cloud.computerLeft === true) && record.via === "server") {
        const answer = await cancelOnServer(record);
        if (answer === "kept") {
          keep();
          return;
        }
        if (answer === "owed") {
          computerLeft(record, record.snapshot.error ?? CLOUD_LAUNCH_DELETE_OWED);
          return;
        }
        if (answer === "started") {
          // Its agent runs there (a cancel from before the server was asked first): that computer stays.
          logger.warn("cloud_lane_launch.cancelled_launch_running", { launchId });
          record.cleanupDone = true;
          publish(record);
          return;
        }
        if (answer === "unreached") {
          // Nobody knows yet whether its agent started: nothing is deleted, and ADE opening again asks again.
          logger.warn("cloud_lane_launch.cleanup_waits_for_server", { launchId });
          publish(record);
          return;
        }
      }
      const { found, deleted, kept, accountRowLeft } = await deleteOwnComputers(record);
      if (kept > 0) {
        // The server's answer to a cancel this app couldn't read (or an older answer) said nothing of a keep, but
        // the computer's own delete was refused for it: someone's work is there, so it stays.
        keep();
        return;
      }
      if (found > deleted) {
        computerLeft(record, cantDeleteComputer(record.computerName));
        return;
      }
      if (accountRowLeft) {
        // The computers are gone; its account row is tried again when ADE opens again.
        record.snapshot.error = null;
        record.snapshot.cloud.instanceId = null;
        computerNotLeft(record);
        publish(record);
        return;
      }
      record.snapshot.error = null;
      record.snapshot.cloud.instanceId = null;
      computerNotLeft(record);
      // No computer yet, but a create may still land: watch for it a while.
      if (found === 0 && !record.cleanupDone && record.snapshot.stages.some((stage) => stage.id === "computer" && stage.startedAt)) {
        const followUntil = Date.now() + CANCELLED_CREATE_FOLLOW_MS;
        void (async () => {
          // A late computer counts as cleaned up only once it is deleted; one
          // that is still starting refuses the delete, so it is tried again.
          let left: "none" | "computer" | "unknown" = "none";
          while (Date.now() < followUntil && !disposed && records.get(launchId) === record) {
            await sleep(CANCELLED_CREATE_FOLLOW_POLL_MS);
            const late = await deleteOwnComputers(record).catch((error: unknown) => {
              logger.warn("cloud_lane_launch.cleanup_failed", { launchId, error: getErrorMessage(error) });
              return null;
            });
            if (!late) {
              left = left === "computer" ? "computer" : "unknown";
              continue;
            }
            if (late.found === 0) {
              // None yet, or one seen before is gone now.
              left = "none";
              continue;
            }
            if (late.deleted === late.found) {
              left = "none";
              break;
            }
            left = "computer";
          }
          if (disposed || records.get(launchId) !== record) return;
          if (left === "none") {
            record.cleanupDone = true;
            record.snapshot.error = null;
            computerNotLeft(record);
          } else {
            // Kept open: tried again a few times while ADE stays open, and when it opens again.
            logger.warn("cloud_lane_launch.cancelled_computer_left", { launchId, left });
            computerLeft(record, cantDeleteComputer(record.computerName));
            return;
          }
          publish(record);
        })();
        return;
      }
      record.cleanupDone = true;
      publish(record);
    } catch (error) {
      logger.warn("cloud_lane_launch.cleanup_failed", { launchId, error: getErrorMessage(error) });
      computerLeft(record, cantDeleteComputer(record.computerName));
    }
  };

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  const start = async (input: CloudLaneLaunchStartInput): Promise<ChatLaunchSnapshot> => {
    if (disposed) throw new Error(`${BRAND.NAME} is shutting down.`);
    const args = input.args;
    const accountUserId = account();
    const launchId = requireLaunchId(args?.launchId);
    const existing = records.get(launchId);
    if (existing) return served(existing);
    const problem = cloudLaneLaunchStartRefusal(input)?.message;
    // The launch the person asked for can't run on ADE Cloud (no synced
    // origin, no size, uncommitted start): the sentence says why.
    if (problem) throw new AdeExpectedError(problem, "user");
    if (!deps.uploadAttachment && (hasLocalAttachments(args.attachments) || hasLocalAttachments(args.chat?.message?.attachments))) {
      throw new Error(CANT_CARRY_FILES);
    }
    // The refusal above already asked for both; this narrows them.
    // A renamed repository's old remote URL (e.g. a remote tab bound to another machine's checkout)
    // still launches under the repository's current canonical GitHub address so templates & snapshots stay unified.
    const rawProject = githubClone(input.originUrl);
    const currentAddress = rawProject ? currentRepositoryAddressHere(rawProject.identity) : null;
    const project = (currentAddress && currentAddress !== rawProject?.identity
      ? githubClone(`https://${currentAddress}.git`)
      : null) ?? rawProject ?? daexCloudClone(input.originUrl);
    const cloud = args.cloud;
    if (!project || !cloud) throw new Error(`${BRAND.CLOUD_NAME} can't start this launch.`);
    // C4: a private repository needs a GitHub sign-in that follows the
    // account, checked before any computer is made (and hours spent).
    // No answer from GitHub goes on, and the card says what may happen.
    let gitWarning: string | null = null;
    if (rawProject && deps.gitPreflight && project.cloneUrl) {
      markCloudLanePhase("git_preflight");
      const git = await deps.gitPreflight(project.cloneUrl);
      if (!git.ok) {
        logger.info("cloud_lane_launch.git_refused", { launchId, reason: git.reason });
        throw new AdeExpectedError(git.message, "user");
      }
      if (git.via === "unknown") {
        logger.warn("cloud_lane_launch.git_check_unknown", { launchId });
        gitWarning = git.warning;
      }
      // A second start of the same launch while GitHub answered: the first one owns it.
      const raced = records.get(launchId);
      if (raced) return served(raced);
    }
    // A chat, a tracked CLI session the launching window starts after the
    // hand-off (as on this computer), or the lane alone.
    const kind = chatLaunchKindOf(args.kind);
    const checkoutMode = args.checkoutMode ?? (args.laneConfig?.mode === "primary" ? "primary" : undefined);
    const laneId = checkoutMode === "primary" ? launchId : args.laneId?.trim() ? requireNormalizedUuid(args.laneId, "laneId must be a UUID.") : randomUUID();
    const prompt = String(args.prompt ?? "");
    const laneName = args.laneName?.trim()
      || deriveDeterministicLaneTitleFromPrompt(prompt)
      || deriveDeterministicLaneNameFromPrompt(prompt, { genericSuffix: launchId.slice(0, 8) });
    const { cloud: _cloud, priorStages: _priorStages, ...launch } = args;
    requireChatModel(launch);
    const snapshot = createChatLaunchSnapshot({
      launch: { ...launch, launchId, kind },
      laneId,
      laneName,
      includeCloud: true,
      // The brain decides these; the rows show until its snapshot arrives.
      includeFetch: true,
      includeEnvironment: true,
      nowIso: nowIso(),
    });
    const record: CloudLaneLaunchRecord = {
      v: 1,
      ...(accountUserId ? { accountUserId } : {}),
      snapshot: {
        ...snapshot,
        cloud: {
          ...newCloudLaunchState(cloud, project.identity),
          ...(gitWarning ? { warning: gitWarning } : {}),
        },
      },
      launch: { ...launch, launchId, kind, laneId, laneName, checkoutMode },
      project,
      tier: null,
      computerName: normalizeCloudMachineName(laneName),
      targetId: null,
      via: "server",
      sequenceBase: 0,
      pendingMessageIds: [],
      cleanupDone: false,
      madeByChat: input.madeByChat?.trim() || null,
      madeByAgent: input.madeByAgent ?? null,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.localCopies && Object.keys(input.localCopies).length ? { localCopies: { ...input.localCopies } } : {}),
    };
    if (disposed) throw new Error(`${BRAND.NAME} is shutting down.`);
    if (!belongs(record)) throw new AdeExpectedError("Sign in to your original account before starting this launch.", "user");
    if (input.isOrphaned?.()) {
      throw new AdeExpectedError("The parent chat was deleted before this Cloud launch started.", "user");
    }
    records.set(launchId, record);
    publish(record);
    logger.info("cloud_lane_launch.started", { launchId, laneId, kind, sizeId: cloud.sizeId });
    void runPipeline(record);
    return served(record);
  };

  const owns = (launchId: unknown): boolean => typeof launchId === "string" && ownedRecord(launchId.trim().toLowerCase()) != null;

  /** What the record knows beyond the snapshot: the computer's name, the agent's chat that started it, a page waiting for the person. */
  const facts = (launchId: string): CloudLaneLaunchFacts | null => {
    const record = ownedRecord(launchId.trim().toLowerCase());
    return record
      ? {
        computerName: record.computerName,
        madeByChat: record.madeByChat ?? null,
        madeByAgent: record.madeByAgent ?? null,
        approvalUrl: isHandedOff(record) || record.snapshot.phase !== "running" ? null : record.snapshot.cloud.approvalUrl ?? null,
      }
      : null;
  };

  const recordFor = (args: ChatLaunchIdArgs | ChatLaunchQueueMessageArgs): CloudLaneLaunchRecord | null =>
    ownedRecord(requireLaunchId(args?.launchId));

  const get = async (args: ChatLaunchIdArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = recordFor(args);
    if (!record) return null;
    if (record.via === "server" && (failedBeforeCloudCli(record.snapshot) || runtimes.get(record.snapshot.launchId)?.cliFailureCheck?.following)) {
      // A lost recovery reply must refresh the existing launch, never submit a second start.
      await checkSavedFailure(record);
      return ownedRecord(record.snapshot.launchId) === record ? served(record) : null;
    }
    // Followed launches only: a finished one still naming its lane is read too, so the final name lands.
    if (isHandedOff(record) && followed(record)) {
      markCloudLanePhase("brain");
      await refreshFromBrain(record);
    }
    const current = ownedRecord(record.snapshot.launchId);
    return current ? served(current) : null;
  };

  /** Every cloud launch here, or only those from one project (its normalized origin). */
  const list = (filter: { originUrl?: string | null } = {}): ChatLaunchSnapshot[] => {
    const identity = filter.originUrl ? normalizeGitRemoteIdentity(filter.originUrl) : null;
    return [...records.values()]
      .filter(belongs)
      .filter((record) => !identity
        || sameRepositoryHere(record.project.identity, identity)
        || (record.originalProjectIdentity ? sameRepositoryHere(record.originalProjectIdentity, identity) : false))
      .map(served)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  };

  /**
   * The launch ends on its computer. False only for a failed one of the server that its computer no longer has, or whose
   * computer doesn't answer (it sleeps, or is gone; a cancel wakes nothing): then the server alone decides.
   */
  const endOnBrain = async (record: CloudLaneLaunchRecord): Promise<boolean> => {
    const { launchId } = record.snapshot;
    const serverDecides = record.snapshot.phase === "failed" && record.via === "server";
    const attempt = attemptOf(record);
    let brain: ChatLaunchSnapshot | null = null;
    try {
      markCloudLanePhase("brain");
      brain = await deps.callChatAction(record.snapshot.cloud.binding!, "cancelLaunch", { args: { launchId } }) as ChatLaunchSnapshot | null;
    } catch (error) {
      if (!serverDecides && isCurrent(record, attempt)) throw error;
      logger.info("cloud_lane_launch.cancel_unreached", { launchId, error: getErrorMessage(error) });
    }
    // It moved to another computer meanwhile: the earlier one ended nothing.
    if (!isCurrent(record, attempt)) return false;
    if (brain) {
      adoptBrainSnapshot(record, brain);
      return true;
    }
    // The brain refuses once the agent runs; then nothing here is deleted.
    if (!serverDecides) throw new Error(chatLaunchAlreadyStartedMessage(record.snapshot.kind));
    return false;
  };

  const cancel = async (args: ChatLaunchCancelArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = recordFor(args);
    if (!record) return null;
    const launchId = record.snapshot.launchId;
    if (record.snapshot.phase === "cancelled") {
      // "Delete it now": a cancel whose computer isn't deleted yet tries the delete again at once.
      if (!record.cleanupDone && record.snapshot.cloud.computerLeft === true) {
        markCloudLanePhase("cleanup");
        await cleanUp(record);
      }
      return served(record);
    }
    if (record.snapshot.agentStarted || record.snapshot.phase === "completed") throw new Error(chatLaunchAlreadyStartedMessage(record.snapshot.kind));
    // Sent only after the person saw that someone used the computer and chose to delete that work too.
    // It names the computer of the card they saw, never one that a Retry made since.
    const onCard = record.snapshot.cloud.instanceId;
    const deleteYes = (): boolean => args.deleteComputer === true && record.snapshot.cloud.instanceId === onCard;
    const computerGone = record.snapshot.cloud.computerGone === true;
    // A computer someone used, with no such choice: the launch ends, the computer stays.
    let computerKept = false;
    // A handed-off launch the server cancelled too: its delete is the server's, as for a launch not handed off.
    let serverAnswered = false;
    // The server closed the launch, but the provider refused its computer's delete: the server keeps trying.
    let computerOwed = false;
    const cancelServerLaunch = () => {
      markCloudLanePhase("server_cancel");
      return cancelOnServer(record, { deleteComputer: deleteYes() });
    };
    if (computerGone) {
      // No brain to ask: the server's launch row is closed too, as far as it answers.
      computerOwed = await cancelServerLaunch() === "owed";
    } else if (isHandedOff(record) && await endOnBrain(record)) {
      // Then the server's word, as every other cancel: it reads the computer's use at this moment (someone may have
      // used it since this app's last read), deletes it or keeps it, and this app deletes only what it allows.
      const answer = record.via === "server" ? await cancelServerLaunch() : "unreached";
      serverAnswered = answer === "cancelled" || answer === "kept" || answer === "owed";
      computerOwed = answer === "owed";
      // No answer: the use this app read last decides, and the server still refuses to delete a computer it kept.
      computerKept = answer === "kept" || answer === "started" || (!serverAnswered && !deleteYes() && record.snapshot.cloud.computerInUse === true);
    } else if (record.via === "server") {
      // The server's word first: the computer can start its agent before this
      // app has paired and read it, and then its work is never deleted here.
      const answer = await cancelServerLaunch();
      if (answer === "started") throw new Error(chatLaunchAlreadyStartedMessage(record.snapshot.kind));
      if (answer === "unreached") throw new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to cancel this launch. Try again in a moment.`);
      serverAnswered = true;
      computerKept = answer === "kept";
      computerOwed = answer === "owed";
    }
    const runtime = runtimeFor(launchId);
    const pipeline = runtime.pipeline;
    markCancelled(record);
    runtime.abort.abort();
    publish(record);
    logger.info("cloud_lane_launch.cancelled", { launchId, handedOff: isHandedOff(record), instanceId: record.snapshot.cloud.instanceId });
    if (pipeline) {
      markCloudLanePhase("pipeline_wait");
      await Promise.race([pipeline, sleep(CANCEL_PIPELINE_WAIT_MS)]);
    }
    markCloudLanePhase("cleanup");
    await cleanUp(record, { serverCancelled: computerGone || serverAnswered, computerKept, computerOwed });
    return served(record);
  };

  /** Nothing goes to the launch's earlier computer any more: it is gone, or a Retry replaced it. */
  const leaveComputer = (record: CloudLaneLaunchRecord): void => {
    const { cloud } = record.snapshot;
    beginAttempt(record);
    delete cloud.computerGone;
    delete cloud.computerDeletedBy;
    delete cloud.retryRefused;
    delete cloud.retainedCliSignIn;
    delete cloud.cliSignInProvider;
    delete cloud.signIn;
    delete cloud.signedInProvider;
    delete cloud.claudeSignedIn;
    delete cloud.checking;
    // `instanceId` and `machineKey` stay until the new computer is there: `runServerLaunch` then forgets their connections.
    cloud.handedOff = false;
    cloud.binding = null;
    record.targetId = null;
    delete record.carriedFiles;
    delete record.branchRecorded;
    // What went to the earlier computer went with it: all that waits is new to the next one.
    record.triedMessageIds = [];
    delete record.droppedByBrain;
    record.snapshot.laneCreated = record.snapshot.sessionCreated = record.snapshot.agentStarted = false;
    for (const id of [...CHAT_LAUNCH_CLOUD_STAGE_IDS, ...CLOUD_LAUNCH_BRAIN_STAGE_IDS]) setStage(record, id, "pending");
  };

  /**
   * The launch runs again from its first step not done: a Retry, or a Retry on another device. With `startedAt` it is no
   * new try but the same one, picked up again.
   */
  const runAgain = (record: CloudLaneLaunchRecord, same?: { startedAt: string }): void => {
    beginAttempt(record);
    delete record.snapshot.cloud.retryRefused;
    const runtime = runtimeFor(record.snapshot.launchId);
    if (runtime.abort.signal.aborted) runtime.abort = new AbortController();
    for (const stage of record.snapshot.stages) {
      if (stage.status === "failed") setStage(record, stage.id, "pending");
    }
    record.snapshot.phase = "running";
    record.snapshot.error = null;
    // A retry is a new attempt: its clock starts now, not at the first one
    // (finished steps keep their own durations), and the brain is handed this start.
    record.snapshot.startedAt = same?.startedAt ?? nowIso();
    record.snapshot.endedAt = null;
    publish(record);
    // A run that still ends (its last messages go out) is waited for: two never run at once.
    void (async () => {
      await runtime.pipeline;
      if (!disposed && records.get(record.snapshot.launchId) === record && record.snapshot.phase === "running") await runPipeline(record);
    })();
  };

  const resumeCloudCliSignIn = async (args: ResumeCloudCliSignInArgs, pin: OpenProjectBinding): Promise<ChatLaunchSnapshot> => {
    const record = recordFor(args);
    const connect = deps.connectMachine;
    if (!record || !connect) throw new AdeExpectedError("Reopen this launch on the original account.", "user");
    const attempt = attemptOf(record);
    const { snapshot } = record;
    const runtime = runtimeFor(snapshot.launchId);
    if (runtime.resumingCli) throw new AdeExpectedError("This CLI is already continuing. Check Work for the session.", "user");
    const current = () => !disposed && belongs(record) && isCurrent(record, attempt)
      && record.snapshot === snapshot && snapshot.phase === "failed";
    runtime.resumingCli = true;
    try {
      const { brain, binding } = await resumeRetainedCloudCli(args, pin, snapshot, {
        current,
        read: () => readOnServer(record),
        sameRepository: sameRepositoryHere,
        targetFor: async (key) => {
          const result = await connect(key, { background: true });
          return result.ok && result.address.kind === "remote" && sameMachineKey(result.address.machineKey, key)
            ? result.address.targetId : null;
        },
        projectOn: async (targetId, origin) => {
          const project = (await deps.listProjects(targetId)).find((entry) => entry.exists !== false
            && pin.kind === "remote" && entry.projectId === pin.projectId
            && sameRepositoryHere(normalizeGitRemoteIdentity(entry.gitOriginUrl), origin));
          return project ? deps.resolveBinding(targetId, project.projectId, project.rootPath) : null;
        },
        dispatch: (input, target) => deps.callChatAction(target, "resumeCloudCliSignIn", { args: input }) as Promise<ChatLaunchSnapshot>,
      });
      if (!current()) throw new AdeExpectedError("This CLI launch changed. Check Work for the session.", "user");
      beginAttempt(record);
      record.targetId = binding.targetId;
      record.snapshot.cloud.binding = binding;
      delete record.pendingJoin;
      delete record.snapshot.cloud.retainedCliSignIn;
      delete record.snapshot.cloud.signIn;
      delete record.snapshot.cloud.endNote;
      await handOff(record, brain);
      return served(record);
    } finally {
      delete runtime.resumingCli;
    }
  };

  const retry = async (args: ChatLaunchIdArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = recordFor(args);
    if (!record) return null;
    const { launchId, cloud } = record.snapshot;
    if (runtimes.get(launchId)?.cliFailureCheck?.following) return served(record);
    if (cloud.retainedCliSignIn) throw new AdeExpectedError("Sign in again on the existing computer to continue this CLI.", "user");
    let onComputer = isHandedOff(record) && !cloud.computerGone;
    if (record.snapshot.phase === "failed" && (cloud.instanceId || record.onServer) && record.via === "server") {
      const attempt = attemptOf(record);
      // Every app asks the server before a Retry: only it knows if the prompt went out, and if another device was first.
      markCloudLanePhase("server_read");
      const server = await readOnServer(record).catch((error: unknown) => {
        logger.info("cloud_lane_launch.server_answer_failed", { launchId, error: getErrorMessage(error) });
        throw new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to retry this launch. Try again in a moment.`);
      });
      if (!isCurrent(record, attempt) || record.snapshot.phase !== "failed") return served(record);
      const route = cloudLaunchRetryRoute(server, record.snapshot.cloud);
      if (route === "refused" || route === "follow") {
        if (server) takeServerAnswer(record, server);
        else refuseUnknown(record);
        if (route === "refused") throw new AdeExpectedError(record.snapshot.error ?? CLOUD_LAUNCH_UNKNOWN_SENTENCE, "user");
        return served(record);
      }
      onComputer = route === "computer" && isHandedOff(record);
      // The server makes a new computer: nothing goes to the earlier one any more.
      if (route === "server" && (isHandedOff(record) || cloud.computerGone || (server && cloudLaunchComputerGone(server)))) leaveComputer(record);
    }
    if (onComputer) {
      beginAttempt(record);
      const attempt = attemptOf(record);
      markCloudLanePhase("brain");
      const brain = await deps.callChatAction(record.snapshot.cloud.binding!, "retryLaunch", { args: { launchId } }) as ChatLaunchSnapshot | null;
      if (!isCurrent(record, attempt)) return served(record);
      if (brain) {
        adoptBrainSnapshot(record, brain);
        publish(record);
      }
      void deliverQueued(record);
      void follow(record);
      return served(record);
    }
    if (record.snapshot.phase !== "failed") return served(record);
    // A computer that failed on its own side begins again on a new one; the server leaves any other launch as it is.
    record.retryOnServer = true;
    logger.info("cloud_lane_launch.retried", { launchId });
    runAgain(record);
    return served(record);
  };

  const startNow = async (args: ChatLaunchIdArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = recordFor(args);
    if (!record) return null;
    // Before the hand-off there is no environment to skip yet.
    if (!isHandedOff(record) || record.snapshot.cloud.computerGone || runtimes.get(record.snapshot.launchId)?.cliFailureCheck?.following) return served(record);
    const attempt = attemptOf(record);
    markCloudLanePhase("brain");
    const brain = await deps.callChatAction(record.snapshot.cloud.binding!, "startLaunchNow", { args: { launchId: record.snapshot.launchId } }) as ChatLaunchSnapshot | null;
    if (!isCurrent(record, attempt)) return served(record);
    if (brain) {
      adoptBrainSnapshot(record, brain);
      publish(record);
    }
    // A failed environment step stopped the follow loop: the launch runs again.
    void follow(record);
    return served(record);
  };

  const queueMessage = async (
    args: ChatLaunchQueueMessageArgs,
    /** This computer's copies of the message's files from another machine (`CloudLaneLaunchRecord.localCopies`). */
    localCopies?: Record<string, string>,
  ): Promise<ChatLaunchSnapshot> => {
    const record = recordFor(args);
    // Throw rather than answer: a caller holding a message must never read "no launch" as "queued".
    if (!record) throw new Error(`Launch not found: ${String(args?.launchId)}`);
    const copies = localCopies && Object.keys(localCopies).length ? localCopies : undefined;
    const text = String(args.text ?? "");
    if (!text.trim() && !args.attachments?.length && !args.contextAttachments?.length) {
      throw new Error("A queued message needs text or an attachment.");
    }
    if (record.snapshot.phase === "cancelled") throw new Error("This launch was cancelled.");
    if (record.snapshot.kind === "lane") throw new Error("This lane starts no chat, so it can't take messages.");
    if (hasLocalAttachments(args.attachments) && !deps.uploadAttachment) throw new Error(CANT_CARRY_FILES);
    const waitingHere = record.pendingMessageIds.length > 0;
    // One id for each way it can go: a computer that took it already queues it once.
    const messageId = args.clientSendId?.trim() || randomUUID();
    if (isHandedOff(record) && !waitingHere) {
      const attempt = attemptOf(record);
      try {
        markCloudLanePhase("copy_files");
        const attachments = await carryAttachments(record, args.attachments, copies ?? record.localCopies);
        markCloudLanePhase("brain");
        const brain = isCurrent(record, attempt) ? await sendToComputer(record, messageId, { ...args, text }, attachments) : null;
        if (isCurrent(record, attempt)) {
          if (brain?.launchId === record.snapshot.launchId) {
            adoptBrainSnapshot(record, brain);
            publish(record);
          }
          return served(record);
        }
      } catch (error) {
        if (isCurrent(record, attempt)) throw error;
      }
      // The launch ended meanwhile, or it began again: then the message waits for its computer of now.
      if (records.get(record.snapshot.launchId) !== record || isChatLaunchTerminal(record.snapshot.phase) || record.snapshot.cloud.computerGone) {
        throw new AdeExpectedError(LAUNCH_MESSAGE_LOST_SENTENCE, "user");
      }
    }
    if (record.pendingMessageIds.includes(messageId)) return served(record);
    // The person read "Check the chat" and writes on: that one is theirs to send again, and holds nothing back.
    if (record.droppedByBrain) {
      for (const { id, deliveryError } of record.snapshot.queuedMessages) if (deliveryError === LAUNCH_MESSAGE_UNSURE_SENTENCE) forgetQueued(record, id);
    }
    if (record.pendingMessageIds.length >= MAX_QUEUED_MESSAGES) {
      throw new Error(`At most ${MAX_QUEUED_MESSAGES} messages can wait for the lane.`);
    }
    const queued = toQueuedMessage({ ...args, text }, { id: messageId, createdAt: nowIso() });
    record.snapshot.queuedMessages.push(queued);
    record.pendingMessageIds.push(queued.id);
    // Its copies go with it, not with the path: another message can name the same path.
    if (copies) (record.messageCopies ??= {})[queued.id] = copies;
    publish(record);
    // Waiting behind an earlier one that failed to send: this is the cue to try them all again.
    if (isHandedOff(record)) {
      for (const message of record.snapshot.queuedMessages) {
        if (record.pendingMessageIds.includes(message.id)) delete message.deliveryError;
      }
      void deliverQueued(record);
    }
    return served(record);
  };

  /**
   * A CLI launch: the launching window started the CLI session on the
   * computer (through `snapshot.cloud.binding`) and reports it, or reports why
   * it couldn't. Only the computer's brain waits on it, so before the
   * hand-off there is nothing to complete.
   */
  const completeClient = async (args: ChatLaunchCompleteClientArgs): Promise<ChatLaunchSnapshot | null> => {
    const record = recordFor(args);
    if (!record) return null;
    if (record.snapshot.kind !== "cli" || !isHandedOff(record)) return served(record);
    const attempt = attemptOf(record);
    markCloudLanePhase("brain");
    const brain = await deps.callChatAction(record.snapshot.cloud.binding!, "completeLaunchClient", {
      args: {
        launchId: record.snapshot.launchId,
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.error ? { error: args.error } : {}),
      },
    }) as ChatLaunchSnapshot | null;
    if (isCurrent(record, attempt) && brain?.launchId === record.snapshot.launchId) {
      adoptBrainSnapshot(record, brain);
      publish(record);
    }
    return served(record);
  };

  /** A CLI can time out while this app is still following the computer.
   * Read only the account, also on refresh and refocus. */
  const checkSavedFailure = async (record: CloudLaneLaunchRecord): Promise<void> => {
    if (disposed || record.via !== "server" || !belongs(record)) return;
    const { snapshot } = record;
    const { launchId } = snapshot;
    const active = runtimes.get(launchId)?.cliFailureCheck;
    if (active?.following) return active.refresh();
    const attempt = attemptOf(record);
    if (failedBeforeCloudCli(snapshot)) {
      const runtime = runtimeFor(launchId);
      if (runtime.cliFailureCheck?.snapshot !== snapshot) {
        runtime.cliFailureCheck?.dispose();
        runtime.cliFailureCheck = createCloudCliFailureCheck(snapshot, {
          launch: record.launch,
          current: () => !disposed && belongs(record) && isCurrent(record, attempt)
            && record.snapshot === snapshot && !runtime.resumingCli,
          read: () => readOnServer(record),
          sameRepository: sameRepositoryHere,
          onClaim: () => {
            stopFollowing(launchId);
            publish(record);
          },
          apply: (server) => takeServerAnswer(record, server),
          onError: (error) => logger.info("cloud_lane_launch.server_answer_failed", { launchId, error: getErrorMessage(error) }),
        });
      }
      return runtime.cliFailureCheck.refresh();
    }
    try {
      const server = await readOnServer(record);
      if (belongs(record) && isCurrent(record, attempt) && record.snapshot.phase === "failed") takeServerAnswer(record, server);
    } catch (error) {
      logger.info("cloud_lane_launch.server_answer_failed", { launchId, error: getErrorMessage(error) });
    }
  };

  /** Picks up what a quit left: setup goes on, a handed-off launch is followed again, a cancel finishes its cleanup. */
  const resume = (): void => {
    for (const record of records.values()) {
      if (!belongs(record)) continue;
      const launchId = record.snapshot.launchId;
      if (record.snapshot.phase === "cancelled") {
        if (!record.cleanupDone) void cleanUp(record);
        continue;
      }
      if (isHandedOff(record)) {
        if (isChatLaunchTerminal(record.snapshot.phase) && record.pendingMessageIds.length === 0) {
          scheduleExpiry(record);
          // A finished launch still waiting on its AI lane name is followed again.
          if (!followed(record)) continue;
        }
        // A failed launch waits for Retry, which reads and follows the brain again.
        if (record.snapshot.phase === "failed") {
          void checkSavedFailure(record);
          continue;
        }
        void (async () => {
          if (record.targetId) {
            // Startup resume uses a background connect so it attaches to an
            // already-running launch box without waking a sleeping computer.
            await deps.connect(record.targetId, { background: true }).catch((error: unknown) => {
              logger.warn("cloud_lane_launch.resume_connect_failed", { launchId, error: getErrorMessage(error) });
            });
          }
          // A delivery reads the brain first.
          if (record.pendingMessageIds.length > 0) await deliverQueued(record);
          else await refreshFromBrain(record);
          void follow(record);
        })();
        continue;
      }
      if (record.snapshot.phase === "failed") void checkSavedFailure(record);
      if (record.snapshot.phase !== "running") continue;
      // The step that was running when ADE quit runs again; each one checks what it already did.
      for (const stage of record.snapshot.stages) {
        if (stage.status === "running") setStage(record, stage.id, "pending", { startedAt: stage.startedAt });
      }
      logger.info("cloud_lane_launch.resumed", { launchId });
      publish(record);
      void runPipeline(record);
    }
  };

  for (const record of store.loadAll()) {
    // A reloaded snapshot jumps ahead, so a window that kept an older copy takes it.
    record.snapshot.sequence += 1_000;
    records.set(record.snapshot.launchId, record);
  }
  const resumeTimer = records.size > 0
    ? setTimeout(() => resume(), deps.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS)
    : null;
  resumeTimer?.unref?.();

  const dispose = (): void => {
    disposed = true;
    if (resumeTimer) clearTimeout(resumeTimer);
    for (const [launchId, runtime] of runtimes) {
      runtime.abort.abort();
      disposeRuntime(launchId);
    }
  };

  const lookAgain = (): void => {
    if (disposed) return;
    const next = account();
    if (owner === next) {
      for (const record of records.values()) {
        if (failedBeforeCloudCli(record.snapshot) || runtimes.get(record.snapshot.launchId)?.cliFailureCheck?.following) void checkSavedFailure(record);
      }
      return;
    }
    owner = next;
    if (resumeTimer) clearTimeout(resumeTimer);
    for (const [id, record] of records) {
      if (belongs(record)) continue;
      attempts.delete(record);
      runtimes.get(id)?.abort.abort();
      disposeRuntime(id);
    }
    if (owner) resume();
  };

  return { start, owns, facts, get, list, cancel, retry, resumeCloudCliSignIn, lookAgain, startNow, queueMessage, completeClient, dispose };
}

export type CloudLaneLaunchService = ReturnType<typeof createCloudLaneLaunchService>;

export type CloudLaneLaunchFacts = {
  computerName: string;
  madeByChat: string | null;
  madeByAgent: CloudAgentMaker | null;
  /** While the computer's sign-in waits on a page a person must confirm (rare): that page. */
  approvalUrl: string | null;
};
