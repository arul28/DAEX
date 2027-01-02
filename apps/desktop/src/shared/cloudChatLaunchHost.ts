import type {
  AgentChatFileRef,
  ChatLaunchArgs,
  ChatLaunchCancelArgs,
  ChatLaunchCloudRefusal,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ChatLaunchQueuedMessage,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
  OpenProjectBinding,
} from "./types";
import type { CloudInstance, CloudLaunchAttachment, CloudLaunchMessage, CloudLaunchRecord, CloudLaunchSummary, CloudServerLaunchRequest } from "../../../account-directory/src/cloud/contract";
import {
  CLOUD_COMPUTER_DELETE_OWED_CODE,
  CLOUD_LAUNCH_DELETE_OWED,
  CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  isCloudKeyVersion,
} from "../../../account-directory/src/cloud/contract";
import { CLOUD_LAUNCH_IN_PROGRESS } from "./accountCloudLaunches";
import { normalizeCloudMachineName, type CloudCatalog } from "./adeCloud";
import { cloudKnownSize, cloudSizeOfFields } from "./cloudTiers";
import { isAdeCloudBinding } from "./adeCloud/binding";
import { BRAND } from "./brand";
import { decodeConnectionRoute, isConnectionRoute } from "./connectionRoute";
import { cloudConsoleSelection, CLOUD_CONNECTION_MISMATCH } from "./cloudConnectionRoute";
import { chatLaunchAlreadyStartedMessage, createChatLaunchSnapshot, isChatLaunchTerminal, toQueuedMessage } from "./chatLaunch";
import { CloudApiError, type CloudApiClient } from "./cloudApiClient";
import {
  adoptBrainLaunchSnapshot,
  CLOUD_LAUNCH_BRAIN_STAGE_IDS,
  cloudLaunchAgentBegan,
  cloudLaunchAgentStarted,
  cloudLaunchComputerGone,
  cloudLaunchComputerWords,
  cloudLaunchFailureSentence,
  cloudLaunchRefusalOf,
  cloudLaunchRetryRoute,
  cloudLaunchSetupFailed,
  cloudLaunchVerdict,
  CLOUD_LAUNCH_UNKNOWN_SENTENCE,
  cloudServerLaunchRequestOf,
  CREATE_IN_PROGRESS_POLL_MS,
  CREATE_IN_PROGRESS_WAIT_MS,
  DEFAULT_FINISHED_RETENTION_MS,
  failingChatLaunchStage,
  isCloudLaunchCloned,
  isCloudLaunchStartRetryable,
  isFinishedStage,
  LEFT_COMPUTER_RETRY_MS,
  markCloudLaunchCancelled,
  markCloudLaunchCompleted,
  markCloudLaunchLaneDeleted,
  MAX_QUEUED_MESSAGES,
  newCloudLaunchState,
  SERVER_LAUNCH_BIND_WAIT_MS,
  SERVER_LAUNCH_POLL_MS,
  SERVER_LAUNCH_SLOW_POLL_MS,
  setChatLaunchStage,
  showCloudLaunchEndFacts,
  showCloudLaunchRecord,
  setupSizePastCard,
  setupSizeReadDue,
  takeCloudLaunchSize,
  withKeptComputerSentence,
  type CloudChatLaunchSnapshot,
  type SetupSizeRead,
} from "./cloudLaunchCard";
import { LAUNCH_MESSAGE_LOST_SENTENCE } from "./chatUserMessageStatus";
import { CLOUD_LAUNCH_TOO_BIG_MESSAGE, cloudLaneLaunchStartRefusal, type CloudLaneLaunchAttachmentSource } from "./cloudLaneLaunch";
import { normalizeGitRemoteIdentity } from "./crossMachineHandoff";
import { createCloudCliFailureCheck, failedBeforeCloudCli, resumeRetainedCloudCli } from "./cloudCliSignInRecovery";
import { AdeExpectedError } from "./expectedError";
import { foundLaunchSnapshot } from "./cloudChatLaunchFound";
import { decodeRoutePresetId, encodeRoutePresetId } from "./harnessRoutes";
import { errorMessage } from "./runtimeErrors";

/**
 * Follows DAEX Cloud launches from the account server's record, behind the
 * same `window.ade.chatLaunch` calls everywhere. So the setup card, its store
 * and its buttons are one code. Two places run it:
 * - A browser tab (`webclient/adapter/cloudChatLaunches.ts`), for every launch:
 *   the ones sent there and the ones it finds on the account.
 * - The desktop's main process (`foundCloudLaunches.ts`), only for launches it
 *   finds: made on the web, on a phone, by an agent or on another computer. One
 *   sent from the app itself is `cloudLaneLaunchService.ts`'s.
 *
 * How it follows one:
 * - The account server makes the computer. Its record of the launch moves
 *   the first rows (`showCloudLaunchRecord`, shared with the desktop).
 * - Once the computer has the repository, this app connects to it and takes
 *   the launch from its brain, whose events move the rest.
 * - A launch goes on with this app closed. A later one, or another device,
 *   finds it again in the server's list (`findActive`).
 *
 * The record says `running` from the moment the computer starts the lane,
 * before the chat exists, so only an ended launch stops the reads.
 */

type RemoteBinding = Extract<OpenProjectBinding, { kind: "remote" }>;
export type CloudChatLaunchBridge = Omit<Required<Window["ade"]["chatLaunch"]>, "resumeCloudCliSignIn">
  & Pick<Window["ade"]["chatLaunch"], "resumeCloudCliSignIn">;
/** Consecutive `brain.get` errors tolerated before falling back to opening via `server.sessionId`. */
const DIRECT_COMPLETE_AFTER_BRAIN_GET_FAILURES = 3;

/** Where the files of a message are: in this window, or on the machine they were attached on. */
export type AttachmentSources = Record<string, CloudLaneLaunchAttachmentSource> | null | undefined;
export type LaunchFilesFrom = { sources: AttachmentSources; /** The project the person attached them in. */ pin: OpenProjectBinding | null };
export type CloudLaunchFiles = {
  /** The first message's files, each sent once: `sent` has the ones an earlier try gave the server, by path. */
  upload: (launchId: string, files: readonly AgentChatFileRef[], from: LaunchFilesFrom & { sent: Map<string, CloudLaunchAttachment> }) => Promise<CloudLaunchAttachment[]>;
  /** Puts a later message's files on the launch's computer; the same files, by their paths there. */
  stage: (files: readonly AgentChatFileRef[], from: LaunchFilesFrom, binding: OpenProjectBinding) => Promise<AgentChatFileRef[]>;
};

export type CloudChatLaunchHostDeps = {
  files: (cloud: () => CloudApiClient) => CloudLaunchFiles;
  /** The account server's cloud API, or null while signed out. */
  cloud: () => CloudApiClient | null;
  /** The account's cloud computers, read now; null when the server didn't answer. */
  computers: () => Promise<CloudInstance[] | null>;
  /**
   * Connects this app to an account machine. Its target id, or null when it can't be reached yet.
   * `forceWakeCheck`: the person's press. A saved connection can still look open after the computer fell asleep.
   */
  connect: (machineKey: string, options: { background: boolean; forceWakeCheck?: boolean }) => Promise<string | null>;
  /** The repository's project on a connected computer, or null while it isn't there. `projectId`: only that checkout of it. */
  projectOn: (targetId: string, projectOrigin: string, projectId?: string) => Promise<RemoteBinding | null>;
  /** The calls to a machine's own brain. */
  brain: CloudChatLaunchBridge;
  /** Whether two repository addresses name one project, renames included. */
  sameRepository: (a: string | null, b: string | null) => boolean;
  /** Whether two pins name one copy of a project. */
  samePin: (a: OpenProjectBinding, b: OpenProjectBinding) => boolean;
  /** The account's sizes, for the computer row's words. */
  catalog: () => Pick<CloudCatalog, "sizes">;
  /** Reads on a cadence that slows down while nothing changes. */
  createPoller: (options: { baseMs: number; maxMs: number; isActive: () => boolean; read: () => Promise<boolean> }) => { start: () => void; stop: () => void; kick: () => void };
  /** A step that failed and is tried again, or ended the launch. */
  noteFailure: (step: string, error: unknown) => void;
  /** Every change of every launch held here, for a host with no pins of its own. */
  onEvent?: (event: ChatLaunchEvent) => void;
  /** Another part of this app follows the launch already. */
  isElsewhere?: (launchId: string) => boolean;
  /** The server made, or finished with, a cloud computer. */
  onComputersChanged?: () => void;
  /** A launch's computer is no longer on the account: a cancel, or a Retry on a new one, deleted it. */
  onComputerDeleted?: (computer: { machineKey: string | null; instanceId: string }) => void;
  /** A start or Retry sent from this app failed. The server's refusal, or null when it failed later. */
  onStartFailed?: (refusal: CloudApiError | null) => void;
  /** The server took a start sent from this tab. */
  onStarted?: () => void;
  /** How long a chat that already ran took to show in the tab that sent it. */
  onChatOpened?: (opened: { outcome: "opened" | "timed_out"; waitMs: number }) => void;
};

/** A message that waits in this tab for the chat's computer: one with files or issues, or one the server couldn't take. */
type WaitingMessage = {
  message: ChatLaunchQueuedMessage;
  sources: AttachmentSources;
  /** Its files on the computer, once they are there: a second try doesn't send them again. */
  staged: AgentChatFileRef[] | null;
  /** The tries that failed since the person last sent something. */
  tries: number;
  /** The server was asked to keep it and gave no answer: it can have it, and would send it too. */
  maybeOnServer?: boolean;
};

type HeldLaunch = {
  snapshot: CloudChatLaunchSnapshot;
  /** Another device moved it on since (a Retry there): its connect is no longer this person's own. */
  elsewhere: boolean;
  /** What was sent from this tab; null for a launch found on the account. */
  launch: Omit<ChatLaunchArgs, "cloud" | "priorStages"> | null;
  sources: AttachmentSources;
  /** The project the person sent it from; null for a found one. */
  pin: OpenProjectBinding | null;
  /** The first message's files, by path, as the server has them. */
  serverFiles: Map<string, CloudLaunchAttachment>;
  computerName: string;
  server: CloudLaunchRecord | null;
  /** A new object for each attempt: work of an earlier one (before a cancel or a Retry) stops when it differs. */
  attempt: object;
  /** The old event stream can report the new PTY before its resume call returns. */
  resumingCli?: object;
  cliFailureCheck?: ReturnType<typeof createCloudCliFailureCheck>;
  /** A start is out: the server may not know the launch yet, so nothing reads it. */
  starting: boolean;
  targetId: string | null;
  bindPass: Promise<void> | null;
  /** Which prerequisite blocked the last `bindOnce` pass, for timeout diagnostics. */
  lastBindBlocker: "machineKey" | "connect" | "projectOn" | "brain.get" | null;
  /** Consecutive `brain.get` errors once `state.binding` is resolved. */
  brainGetFailures: number;
  /** When the clone was done: the time to find the launch on its computer counts from here. */
  clonedAt: number | null;
  /** When the server first said the chat runs, until this tab shows it (`cloud_chat_auto_opened`). */
  chatReadyAt: number | null;
  /** The local sequence at the hand-off. */
  sequenceBase: number;
  brainSequence: number;
  brainQueued: ChatLaunchQueuedMessage[];
  brainReadAt: number;
  sizeRead: SetupSizeRead | null;
  /** This app began this attempt, so its times are this app's. Else they are the server's. */
  ownClock: boolean;
  serverMessages: CloudLaunchMessage[];
  waiting: WaitingMessage[];
  delivering: boolean;
  deleteTries: number;
  /** The computer the person said yes to delete although someone used it, for the tries after the first. */
  deleteYesFor: string | null;
  unfollow: (() => void) | null;
  timers: Set<ReturnType<typeof setTimeout>>;
  expiry: ReturnType<typeof setTimeout> | null;
};

/** The server's list of active launches is read again at most this often. */
const FIND_ACTIVE_MIN_MS = 10_000;
/** A list never waits longer than this for the server; what it finds later comes as events. */
const FIND_ACTIVE_WAIT_MS = 5_000;
/** A message the computer refuses this often in a row waits for the person: they send again, or press Retry. */
const MAX_DELIVERY_TRIES = 10;
const MESSAGE_NOT_SENT_SENTENCE = "This message wasn't sent.";
/** The server's messages are read this long after the launch ended. */
const SERVER_MESSAGES_READ_MS = 10 * 60_000;
/** The brain sends its own events; this read is for the ones a dropped connection lost. */
const BRAIN_READ_MS = 15_000;
/** A server that only fails (no "still creating", no "busy") gets this long, not the whole create. */
const SERVER_ERROR_WAIT_MS = 45_000;

/** A failure with the card's own way out. */
class LaunchFailure extends Error {
  constructor(message: string, readonly refusal: ChatLaunchCloudRefusal | null = null, readonly fix: CloudChatLaunchSnapshot["cloud"]["fix"] = null) {
    super(message);
  }
}

const nowIso = (): string => new Date().toISOString();
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const originOf = (pin: OpenProjectBinding | null | undefined): string | null => normalizeGitRemoteIdentity(pin?.gitOriginUrl);

/** It still goes on, or a Retry can make it go on. */
const isUnfinished = ({ state }: Pick<CloudLaunchRecord, "state">): boolean => state === "failed" || state === "running" || CLOUD_LAUNCH_IN_PROGRESS.has(state);
const isServerWaiting = (message: CloudLaunchMessage): boolean => message.state === "queued" || message.state === "sending";
/** Row 1 is the message the launch started with. A delivered one is in the thread; "Cancelled." is one the person took back. */
const isServerShown = (message: CloudLaunchMessage): boolean => message.seq > 1 && message.state !== "delivered" && message.error !== "Cancelled.";
/** Words only, which the server can keep. The composer names what it shows also when that is the text itself. */
const isPlainMessage = (message: Pick<ChatLaunchQueueMessageArgs, "text" | "displayText" | "attachments" | "contextAttachments">): boolean => (
  Boolean(message.text.trim())
  && (message.displayText ?? message.text).trim() === message.text.trim()
  && !message.attachments?.length
  && !message.contextAttachments?.length
);

export type CloudChatLaunchHost = {
  chatLaunch: CloudChatLaunchBridge;
  owns: (launchId: string) => boolean;
  /** The launches of one project held now, with no read. */
  held: (pin: OpenProjectBinding | null) => ChatLaunchSnapshot[];
  /** Looks on the account for launches of one project that aren't held yet. They come as events. */
  find: (pin: OpenProjectBinding | null) => Promise<void>;
  /** Whether a message is only here: it waits for its computer, or its launch is not on the server yet. */
  holdsMessages: () => boolean;
  /** Another account signed in, or this one signed out: nothing of it stays. */
  reset: () => void;
  dispose: () => void;
};

export function createCloudChatLaunchHost(deps: CloudChatLaunchHostDeps): CloudChatLaunchHost {
  const { noteFailure } = deps;
  const held = new Map<string, HeldLaunch>();
  const listeners = new Set<{ listener: (event: ChatLaunchEvent) => void; pin: OpenProjectBinding | null }>();
  let active: { rows: CloudLaunchSummary[]; readAt: number } | null = null;
  let activeRead: Promise<CloudLaunchSummary[]> | null = null;
  /** Grows with each `reset`: an answer for the account before it changes nothing. */
  let epoch = 0;

  const isCurrent = (record: HeldLaunch, attempt: object): boolean =>
    held.get(record.snapshot.launchId) === record && record.attempt === attempt;

  const cloud = (): CloudApiClient => {
    const api = deps.cloud();
    if (!api) throw new LaunchFailure(`Sign in to ${BRAND.NAME} first. The new computer joins your account.`);
    return api;
  };

  const launchFiles = deps.files(cloud);

  /* ---- What the page sees ---- */

  /** The launch belongs to the project it was sent from, to its repository, and to its own computer. */
  const matches = (record: HeldLaunch, pin: OpenProjectBinding | null | undefined): boolean => {
    if (!pin) return true;
    if (record.pin && deps.samePin(record.pin, pin)) return true;
    if (record.snapshot.cloud.binding?.key === pin.key) return true;
    return deps.sameRepository(originOf(pin), record.snapshot.cloud.projectOrigin);
  };

  const served = (record: HeldLaunch): ChatLaunchSnapshot => structuredClone(record.snapshot);
  /** The answer to a call that took a while: nothing when another account signed in meanwhile. */
  const answerFor = (record: HeldLaunch): ChatLaunchSnapshot | null => (held.get(record.snapshot.launchId) === record ? served(record) : null);

  /** Messages the computer's own launch doesn't have: on the server until its chat exists, or in this tab. */
  const stillHere = (record: HeldLaunch): ChatLaunchQueuedMessage[] => [
    ...record.serverMessages.map((message): ChatLaunchQueuedMessage => ({
      ...toQueuedMessage({ text: message.text }, { id: message.messageId, createdAt: new Date(message.createdAt).toISOString() }),
      ...(message.state === "failed" ? { deliveryError: message.error?.trim() || MESSAGE_NOT_SENT_SENTENCE } : {}),
    })),
    ...record.waiting.map((entry) => entry.message),
  ];

  const emit = (event: ChatLaunchEvent, record: HeldLaunch): void => {
    deps.onEvent?.(event);
    for (const entry of listeners) if (matches(record, entry.pin)) entry.listener(event);
  };

  const publish = (record: HeldLaunch): void => {
    const { snapshot } = record;
    if (held.get(snapshot.launchId) !== record) return;
    snapshot.sequence += 1;
    // The list shows this time: for one this app only found, when it ended.
    snapshot.updatedAt = (!record.ownClock && snapshot.endedAt) || nowIso();
    snapshot.queuedMessages = [...record.brainQueued, ...stillHere(record)];
    emit({ type: "launch-updated", launch: served(record) }, record);
    const finished = !snapshot.cloud.retainedCliSignIn && isChatLaunchTerminal(snapshot.phase)
      && !snapshot.queuedMessages.length && snapshot.cloud.computerLeft !== true;
    if (finished && !record.expiry) record.expiry = setTimeout(() => forget(record), DEFAULT_FINISHED_RETENTION_MS);
    if (!finished && record.expiry) {
      clearTimeout(record.expiry);
      record.expiry = null;
    }
  };

  const release = (record: HeldLaunch): void => {
    record.attempt = {};
    record.cliFailureCheck?.dispose();
    record.unfollow?.();
    record.unfollow = null;
    for (const timer of record.timers) clearTimeout(timer);
    record.timers.clear();
    if (record.expiry) clearTimeout(record.expiry);
    record.expiry = null;
  };

  const forget = (record: HeldLaunch): void => {
    const { launchId } = record.snapshot;
    if (held.get(launchId) !== record) return;
    release(record);
    held.delete(launchId);
    emit({ type: "launch-removed", launchId }, record);
  };

  const hold = (snapshot: CloudChatLaunchSnapshot, from: Pick<HeldLaunch, "launch" | "sources" | "pin">): HeldLaunch => {
    const record: HeldLaunch = {
      ...from,
      snapshot,
      serverFiles: new Map(),
      elsewhere: false,
      computerName: normalizeCloudMachineName(snapshot.laneName),
      server: null,
      attempt: {},
      starting: false,
      targetId: null,
      bindPass: null,
      lastBindBlocker: null,
      brainGetFailures: 0,
      clonedAt: null,
      chatReadyAt: null,
      sequenceBase: 0,
      brainSequence: -1,
      brainQueued: [],
      brainReadAt: 0,
      sizeRead: null,
      ownClock: from.launch !== null,
      serverMessages: [],
      waiting: [],
      delivering: false,
      deleteTries: 0,
      deleteYesFor: null,
      unfollow: null,
      timers: new Set(),
      expiry: null,
    };
    held.set(snapshot.launchId, record);
    return record;
  };

  /* ---- How a launch ends ---- */

  /** Counts how long the person waited from a chat that runs to the chat on screen. Only a chat sent from this tab. */
  const noteChatOpened = (record: HeldLaunch, outcome: "opened" | "timed_out"): void => {
    if (record.chatReadyAt == null) return;
    deps.onChatOpened?.({ outcome, waitMs: Date.now() - record.chatReadyAt });
    record.chatReadyAt = null;
  };

  /** A launch this app only found can have failed long before this app read it. */
  const failedAt = (record: HeldLaunch, server: CloudLaunchRecord): string => (record.ownClock ? nowIso() : new Date(server.updatedAt).toISOString());

  const fail = (record: HeldLaunch, error: unknown, endedAt = nowIso()): void => {
    const { snapshot } = record;
    const sentence = errorMessage(error);
    const stage = snapshot.cloud.retainedCliSignIn ? null : failingChatLaunchStage(snapshot);
    if (snapshot.cloud.retainedCliSignIn) snapshot.laneCreated = true;
    if (stage) setChatLaunchStage(snapshot, stage, "failed", nowIso(), { error: sentence });
    snapshot.phase = "failed";
    snapshot.error = sentence;
    snapshot.endedAt = endedAt;
    delete snapshot.cloud.checking;
    if (error instanceof LaunchFailure) {
      if (error.refusal) snapshot.cloud.refusal = error.refusal;
      if (error.fix) snapshot.cloud.fix = error.fix;
    }
    publish(record);
  };

  /** The chat runs and its computer keeps no launch record any more, or this tab can't read it: every row is done. */
  const complete = (record: HeldLaunch): void => {
    const { snapshot } = record;
    delete snapshot.cloud.retainedCliSignIn;
    markCloudLaunchCompleted(snapshot, record.server, nowIso());
    // Without a hand-off no computer takes what waits here any more: the card says so.
    if (!snapshot.cloud.handedOff) for (const { message } of record.waiting) message.deliveryError ??= MESSAGE_NOT_SENT_SENTENCE;
    // Direct completion with a live binding & sessionId opens the chat in the UI;
    // record `opened` unless the timeout path already emitted `timed_out`.
    if (snapshot.cloud.binding && (snapshot.sessionId || snapshot.kind === "lane")) {
      noteChatOpened(record, "opened");
    }
    publish(record);
    deps.onComputersChanged?.();
  };

  /**
   * The server names the chat and this app reached its computer, but the launch there can't be read: the chat opens, and
   * the launch goes on. Its setup can still fail, and its lane can still be deleted.
   */
  const showChat = (record: HeldLaunch): void => {
    const { snapshot, server } = record;
    if (snapshot.kind === "lane" || !server?.sessionId || !snapshot.cloud.binding || snapshot.sessionCreated) return;
    snapshot.sessionId = server.sessionId;
    snapshot.laneCreated = snapshot.sessionCreated = true;
    snapshot.agentStarted ||= cloudLaunchAgentStarted(server);
    noteChatOpened(record, "opened");
    publish(record);
  };

  /** Drops this app's saved connection to a launch's computer once the account doesn't have it: a cancel or a Retry can keep one. */
  const dropConnection = async ({ instanceId, machineKey }: CloudChatLaunchSnapshot["cloud"]): Promise<void> => {
    if (!instanceId || !deps.onComputerDeleted) return;
    const startEpoch = epoch;
    const computers = await deps.computers();
    if (epoch === startEpoch && computers && !computers.some((entry) => entry.id === instanceId)) deps.onComputerDeleted({ machineKey, instanceId });
  };

  const close = (record: HeldLaunch, end: { endNote?: string | null; kept?: boolean; owed?: string | null }): void => {
    record.attempt = {};
    record.unfollow?.();
    record.unfollow = null;
    record.waiting = [];
    record.serverMessages = [];
    record.brainQueued = [];
    markCloudLaunchCancelled(record.snapshot, nowIso());
    const state = record.snapshot.cloud;
    delete state.signIn;
    delete state.approvalUrl;
    state.endNote = end.kept ? withKeptComputerSentence(end.endNote) : end.endNote ?? null;
    state.computerLeft = Boolean(end.owed);
    record.snapshot.error = end.owed ?? null;
    publish(record);
    if (end.owed) deleteLeftLater(record);
    else if (!end.kept) void dropConnection(state);
    deps.onComputersChanged?.();
  };

  /** The lane was deleted with its computer (`lane_deleted`): nothing failed, and the card says so in one line. */
  const endLaneDeleted = (record: HeldLaunch, server: CloudLaunchRecord): void => {
    const { snapshot } = record;
    record.attempt = {};
    record.unfollow?.();
    record.unfollow = null;
    // What the person typed and no computer took stays on the card, and says what to do.
    for (const entry of record.waiting) {
      entry.tries = MAX_DELIVERY_TRIES;
      entry.message.deliveryError = LAUNCH_MESSAGE_LOST_SENTENCE;
    }
    record.serverMessages = record.serverMessages.map((message) => ({ ...message, state: "failed", error: LAUNCH_MESSAGE_LOST_SENTENCE }));
    record.brainQueued = [];
    markCloudLaunchLaneDeleted(snapshot, server, record.ownClock ? nowIso() : new Date(server.updatedAt).toISOString());
    publish(record);
    void dropConnection(snapshot.cloud);
    deps.onComputersChanged?.();
  };

  /**
   * DAEX Cloud's answer (`cloudLaunchVerdict`) ends the launch on the card. Nothing else does while its computer is
   * silent. False when that answer ends nothing.
   */
  const endAsServerSays = (record: HeldLaunch, server: CloudLaunchRecord): boolean => {
    const { snapshot } = record;
    const verdict = cloudLaunchVerdict(server, snapshot.cloud.instanceId);
    if (verdict !== "lane_deleted" && verdict !== "cancelled" && verdict !== "failed") return false;
    record.server = server;
    if (server.state === "failed" && snapshot.kind === "cli") {
      showCloudLaunchRecord(snapshot, server, { computerName: record.computerName, computer: computerWords(record) }, nowIso);
    }
    showCloudLaunchEndFacts(snapshot.cloud, server);
    delete snapshot.cloud.checking;
    if (verdict === "lane_deleted" || (snapshot.agentStarted && cloudLaunchComputerGone(server))) endLaneDeleted(record, server);
    else if (verdict === "cancelled") close(record, { endNote: server.endNote, kept: Boolean(server.keptComputerId) });
    else fail(record, new LaunchFailure(cloudLaunchFailureSentence(server)), failedAt(record, server));
    return true;
  };

  /** The server has no launch any more (it expired): nobody can say what its agent took, so the card has no Retry. */
  const endUnknown = (record: HeldLaunch): void => {
    const { snapshot } = record;
    if (record.waiting.length === 0 && (!record.launch || snapshot.phase === "failed" || snapshot.cloud.handedOff)) {
      forget(record);
      return;
    }
    snapshot.cloud.retryRefused = true;
    fail(record, new LaunchFailure(CLOUD_LAUNCH_UNKNOWN_SENTENCE));
  };

  /* ---- Cancel, on the server ---- */

  type CancelAnswer = { result: "cancelled" | "kept" | "started" | "unreached" } | { result: "owed"; sentence: string };

  /** `yesFor`: the computer that was on the card when the person said yes. A Retry can have replaced it by now. */
  const cancelOnServer = async (record: HeldLaunch, yesFor: string | null): Promise<CancelAnswer & { endNote: string | null }> => {
    try {
      const answer = await cloud().cancelLaunch(record.snapshot.launchId, { deleteComputer: yesFor != null, computerId: yesFor });
      return { result: answer?.keptComputerId ? "kept" : "cancelled", endNote: answer?.endNote ?? null };
    } catch (error) {
      if (!(error instanceof CloudApiError) || error.status === 0) return { result: "unreached", endNote: null };
      if (error.code === CLOUD_COMPUTER_DELETE_OWED_CODE) return { result: "owed", sentence: error.message.trim() || CLOUD_LAUNCH_DELETE_OWED, endNote: null };
      if (error.status === 409 && error.code === "launch_started") return { result: "started", endNote: null };
      if (error.status === 401 || error.status === 403 || error.status === 429 || error.status >= 500) return { result: "unreached", endNote: null };
      // The server has no such launch (a refused start leaves none): nothing is left to delete.
      return { result: "cancelled", endNote: null };
    }
  };

  /** The cancelled launch's computer is still there: the server is asked once more. */
  const deleteLeft = async (record: HeldLaunch): Promise<void> => {
    const { attempt } = record;
    const answer = await cancelOnServer(record, record.deleteYesFor);
    const state = record.snapshot.cloud;
    if (!isCurrent(record, attempt) || state.computerLeft !== true) return;
    if (answer.result === "owed" || answer.result === "unreached") {
      if (answer.result === "owed" && record.snapshot.error !== answer.sentence) {
        record.snapshot.error = answer.sentence;
        publish(record);
      }
      return;
    }
    state.computerLeft = false;
    if (answer.result !== "cancelled") state.endNote = withKeptComputerSentence(answer.endNote);
    record.snapshot.error = null;
    publish(record);
    if (answer.result === "cancelled") void dropConnection(state);
    deps.onComputersChanged?.();
  };

  const deleteLeftLater = (record: HeldLaunch): void => {
    const wait = LEFT_COMPUTER_RETRY_MS[record.deleteTries];
    if (wait === undefined) return;
    record.deleteTries += 1;
    const timer = setTimeout(() => {
      record.timers.delete(timer);
      void deleteLeft(record).then(() => {
        if (record.snapshot.cloud.computerLeft === true && held.get(record.snapshot.launchId) === record) deleteLeftLater(record);
      });
    }, wait);
    record.timers.add(timer);
  };

  /* ---- The start ---- */

  const requestOf = async (record: HeldLaunch, retry: boolean): Promise<CloudServerLaunchRequest> => {
    if (!record.launch) {
      const known = record.server?.request;
      if (!known) throw new LaunchFailure(`${BRAND.CLOUD_NAME} no longer has this launch. Cancel it and send again.`);
      return { ...known, ...(retry ? { retry: true } : {}) };
    }
    const attached = record.launch.chat?.message.attachments ?? record.launch.attachments ?? [];
    const files = await launchFiles.upload(record.snapshot.launchId, attached, { sources: record.sources, pin: record.pin, sent: record.serverFiles });
    const request = cloudServerLaunchRequestOf(record.launch, record.snapshot, { files, madeBy: { kind: "person" }, retry });
    if (!request) throw new LaunchFailure(CLOUD_LAUNCH_TOO_BIG_MESSAGE);
    return request;
  };

  /** Starts the launch on the server, sending the same id again while the server may still be making it. */
  const sendStart = async (record: HeldLaunch, retry: boolean): Promise<void> => {
    const { attempt } = record;
    record.starting = true;
    let sent = false;
    try {
      const request = await requestOf(record, retry);
      let failingSince: number | null = null;
      while (isCurrent(record, attempt)) {
        try {
          const server = await cloud().startLaunch(request, () => {
            if (!isCurrent(record, attempt)) throw new LaunchFailure("This launch was cancelled.");
            sent = true;
          });
          if (!isCurrent(record, attempt)) break;
          record.starting = false;
          deps.onStarted?.();
          deps.onComputersChanged?.();
          take(record, server);
          poller.kick();
          void giveToServer(record);
          return;
        } catch (error) {
          if (!isCurrent(record, attempt)) break;
          failingSince ??= Date.now();
          const wait = error instanceof CloudApiError && error.status >= 500 && error.code !== "create_in_progress" ? SERVER_ERROR_WAIT_MS : CREATE_IN_PROGRESS_WAIT_MS;
          if (isCloudLaunchStartRetryable(error) && Date.now() - failingSince < wait) {
            await pause(CREATE_IN_PROGRESS_POLL_MS);
            continue;
          }
          if (error instanceof CloudApiError) {
            const { refusal, fix } = cloudLaunchRefusalOf(error);
            deps.onStartFailed?.(error);
            throw new LaunchFailure(error.message, refusal, fix);
          }
          throw error;
        }
      }
      // Cancelled while the start was out: it may have landed after the cancel, so the server hears the cancel again.
      if (sent && record.snapshot.phase === "cancelled") {
        const answer = await cancelOnServer(record, null);
        if (answer.result === "owed" && held.get(record.snapshot.launchId) === record && record.snapshot.phase === "cancelled") {
          close(record, { endNote: record.snapshot.cloud.endNote, owed: answer.sentence });
        }
      }
    } catch (error) {
      if (!isCurrent(record, attempt)) return;
      record.starting = false;
      noteFailure("start", error);
      fail(record, error);
    }
  };

  /* ---- The server's record ---- */

  const computerWords = (record: HeldLaunch): string | null =>
    cloudLaunchComputerWords(record.snapshot.cloud, cloudKnownSize(deps.catalog(), cloudSizeOfFields(record.snapshot.cloud)));

  /** The computer's row says its size as it is now. */
  const showSize = (record: HeldLaunch): void => {
    const computer = record.snapshot.stages.find((stage) => stage.id === "computer");
    if (computer) computer.detail = computerWords(record) ?? computer.detail;
  };

  /** Nothing goes to the launch's earlier computer any more, and what is still out there (a connect, an upload) changes nothing. */
  const leaveComputer = (record: HeldLaunch): void => {
    const { snapshot } = record;
    record.attempt = {};
    record.unfollow?.();
    record.unfollow = null;
    record.brainQueued = [];
    // Their files, and their failed tries, are of the old one.
    for (const entry of record.waiting) entry.staged = null;
    tryWaitingAgain(record);
    snapshot.cloud.handedOff = false;
    delete snapshot.cloud.computerGone;
    delete snapshot.cloud.computerDeletedBy;
    delete snapshot.cloud.retryRefused;
    delete snapshot.cloud.retainedCliSignIn;
    delete snapshot.cloud.cliSignInProvider;
    delete snapshot.cloud.signIn;
    delete snapshot.cloud.signedInProvider;
    delete snapshot.cloud.claudeSignedIn;
    delete snapshot.cloud.checking;
    snapshot.cloud.binding = null;
    snapshot.laneCreated = snapshot.sessionCreated = snapshot.agentStarted = false;
    record.targetId = null;
    record.clonedAt = null;
    for (const id of ["join", "clone", ...CLOUD_LAUNCH_BRAIN_STAGE_IDS] as const) setChatLaunchStage(snapshot, id, "pending", nowIso());
  };

  /** Puts the server's record on the card, and goes on from it. True when it moved, or the hand-off is near. */
  const take = (record: HeldLaunch, server: CloudLaunchRecord): boolean => {
    const { snapshot } = record;
    const state = snapshot.cloud;
    const moved = record.server?.updatedAt !== server.updatedAt;
    record.server = server;
    let changed = takeCloudLaunchSize(snapshot, server);
    const origin = normalizeGitRemoteIdentity(server.projectOrigin);
    if (origin && origin !== state.projectOrigin) {
      state.projectOrigin = origin;
      changed = true;
    }
    // A Retry began again, and its new computer can still be missing here.
    if (state.instanceId && server.instanceId !== state.instanceId
      && (server.instanceId || snapshot.kind === "cli" || state.handedOff || state.binding || record.targetId || record.bindPass || state.computerGone || state.retryRefused)) {
      leaveComputer(record);
      if (!server.instanceId && snapshot.kind === "cli") {
        void dropConnection(state);
        state.instanceId = null;
        state.machineKey = null;
      }
      changed = true;
    }
    if (server.instanceId && server.instanceId !== state.instanceId) {
      if (state.instanceId) {
        void dropConnection(state);
        state.machineKey = null;
      }
      state.instanceId = server.instanceId;
      changed = true;
      deps.onComputersChanged?.();
    }
    if (server.machineKey && server.instanceId && server.instanceId === state.instanceId && !state.machineKey) {
      state.machineKey = server.machineKey;
      changed = true;
    }
    const shown = showCloudLaunchRecord(snapshot, server, { computerName: record.computerName, computer: computerWords(record) }, nowIso);
    changed ||= shown.changed;

    const gone = cloudLaunchComputerGone(server);
    if (server.state === "failed" && !gone) {
      const failure = new LaunchFailure(cloudLaunchFailureSentence(server));
      if (record.launch && moved) deps.onStartFailed?.(null);
      if (!state.instanceId || !cloudLaunchAgentBegan(server)) {
        // Its lane is there: the card offers to start without the setup, and only that press reaches the computer (`startNow`).
        showCloudLaunchEndFacts(state, server);
        snapshot.laneCreated = Boolean(server.retainedCliSignIn) || cloudLaunchSetupFailed(server);
        fail(record, failure, failedAt(record, server));
        return true;
      }
      // Its agent began: the computer's own launch is the one to hold, because its chat is there. It has no Retry.
      const { attempt } = record;
      changed = showCloudLaunchEndFacts(state, server) || changed;
      if (changed) publish(record);
      void bind(record).then(() => {
        if (isCurrent(record, attempt) && record.snapshot.phase === "running" && !record.snapshot.cloud.handedOff) fail(record, failure, failedAt(record, server));
      });
      return true;
    }
    if (server.state === "failed" && record.launch && moved) deps.onStartFailed?.(null);
    if (endAsServerSays(record, server)) return true;
    if (changed) publish(record);
    const onComputer = server.state === "joined" || server.state === "running" || server.state === "done";
    // A provider sign-in waits on a person: the time to find the launch starts again after it.
    if (!onComputer) {
      record.clonedAt = null;
      if (state.checking) {
        delete state.checking;
        publish(record);
      }
      return moved;
    }
    if (record.launch?.kind !== "lane" && server.sessionId && server.state !== "joined") record.chatReadyAt ??= Date.now();
    void bind(record);
    if (!isCloudLaunchCloned(server)) return true;
    record.clonedAt ??= Date.now();
    if (Date.now() - record.clonedAt > SERVER_LAUNCH_BIND_WAIT_MS && server.state !== "joined") {
      if (!state.checking) {
        noteFailure(
          "bind_timeout",
          new Error(
            `Cloud launch bind timed out waiting on ${record.lastBindBlocker ?? (state.binding ? "brain.get" : record.targetId ? "projectOn" : state.machineKey ? "connect" : "machineKey")}`,
          ),
        );
        noteChatOpened(record, "timed_out");
      }
      // A message that waits here needs that computer, so the launch stays open for it.
      if (server.state === "done" && !record.waiting.length) {
        complete(record);
        return true;
      }
      showChat(record);
      // A computer that doesn't answer is no failed launch: the usual poll goes on, and only the server's answer ends it.
      // One this app only found can be on a computer it isn't connected to: the server's record goes on being the card.
      if (record.launch && !state.checking) {
        state.checking = true;
        publish(record);
      }
      return moved;
    }
    return true;
  };

  /** The launch as the server has it now; null when it has none. Throws when it doesn't answer. */
  const statusOf = (launchId: string): Promise<CloudLaunchRecord | null> => cloud().launchStatus(launchId).catch((error: unknown) => {
    if (error instanceof CloudApiError && error.status === 404) return null;
    throw error;
  });

  /** One read of the server's record. A read that fails is read again; a launch the server doesn't have ends here. */
  const readServer = async (record: HeldLaunch): Promise<boolean> => {
    const { attempt, snapshot } = record;
    try {
      const server = await cloud().launchStatus(snapshot.launchId);
      return isCurrent(record, attempt) && record.snapshot === snapshot ? take(record, server) : false;
    } catch (error) {
      if (!isCurrent(record, attempt) || record.snapshot !== snapshot) return false;
      if (error instanceof CloudApiError && error.status === 404) {
        endUnknown(record);
        return true;
      }
      noteFailure("status", error);
      return false;
    }
  };

  /* ---- The hand-off to the computer ---- */

  /** One try to find the launch on its computer. Each step it finishes is kept, so the next try goes on from there. */
  const bindOnce = async (record: HeldLaunch, attempt: object, pressed = false): Promise<void> => {
    const { launchId } = record.snapshot;
    const state = record.snapshot.cloud;
    if (!state.machineKey) {
      const computer = (await deps.computers())?.find((entry) => entry.id === state.instanceId);
      if (!isCurrent(record, attempt)) return;
      state.machineKey = computer?.metadata?.ade_machine_key?.trim() || null;
      if (!state.machineKey) {
        record.lastBindBlocker = "machineKey";
        return;
      }
    }
    if (!record.targetId) {
      // A launch from this tab is the person's own connect. One it only found never takes another computer's place.
      record.lastBindBlocker = "connect";
      const targetId = await deps.connect(state.machineKey, pressed
        ? { background: false, forceWakeCheck: true }
        // Long after the start it only looks: each try would wake a computer that sleeps, and keep it awake.
        : { background: !record.launch || record.elsewhere || state.checking === true });
      if (!isCurrent(record, attempt) || !targetId) return;
      record.targetId = targetId;
    }
    if (!record.server || !isCloudLaunchCloned(record.server)) return;
    if (!state.binding) {
      record.lastBindBlocker = "projectOn";
      const binding = await deps.projectOn(record.targetId, state.projectOrigin);
      if (!isCurrent(record, attempt) || !binding) return;
      state.binding = binding;
      record.brainGetFailures = 0;
      publish(record);
    }
    // The card shows the server's sign-in link while the launch waits on it.
    if (record.server.state === "waiting_for_sign_in"
      || record.server.stages.some((stage) => stage.id === "sign_in" && stage.status === "pending")) return;
    record.lastBindBlocker = "brain.get";
    let brain: ChatLaunchSnapshot | null = null;
    try {
      brain = await deps.brain.get({ launchId }, state.binding);
      record.brainGetFailures = 0;
    } catch (error) {
      if (!isCurrent(record, attempt)) return;
      record.brainGetFailures += 1;
      // The computer's project answers, but its launch does not: after a few
      // brief blips the server's word counts, instead of a stall until the
      // 10-minute bind timeout. Done with no message left here: the launch is
      // complete. Before that a chat that is there opens, and the launch goes on.
      if (record.brainGetFailures >= DIRECT_COMPLETE_AFTER_BRAIN_GET_FAILURES) {
        if (record.server.state === "done" && record.waiting.length === 0) {
          noteFailure("brain.get", error);
          record.lastBindBlocker = null;
          complete(record);
          return;
        }
        showChat(record);
      }
      throw error;
    }
    if (!isCurrent(record, attempt)) return;
    record.lastBindBlocker = null;
    if (brain?.launchId === launchId) handOff(record, brain);
    // It keeps no launch any more, so it takes no message that waits here either: the card says that those were not sent.
    else if (record.server.state === "done") complete(record);
    else showChat(record);
  };

  const bind = (record: HeldLaunch): Promise<void> => {
    if (record.snapshot.cloud.handedOff || isChatLaunchTerminal(record.snapshot.phase)) return Promise.resolve();
    record.bindPass ??= bindOnce(record, record.attempt)
      .catch((error: unknown) => {
        // The connection dropped, or the computer isn't up yet: the next try connects again.
        record.targetId = null;
        noteFailure("connect", error);
      })
      .finally(() => { record.bindPass = null; });
    return record.bindPass;
  };

  /**
   * The person goes on with a launch its computer still has: the computer is woken, and its launch taken.
   * False when the launch moved on meanwhile (a Retry on another device). Throws when the computer can't be reached.
   */
  const reach = async (record: HeldLaunch): Promise<boolean> => {
    const { attempt } = record;
    await record.bindPass;
    // Connected before, it can sleep by now.
    record.targetId = null;
    const { handedOff, machineKey } = record.snapshot.cloud;
    if (!handedOff) {
      await bindOnce(record, attempt, true);
      // Its chat runs, and the computer keeps no launch any more: nothing is left to go on with.
      if (record.snapshot.phase === "completed") return false;
    }
    else if (machineKey) record.targetId = await deps.connect(machineKey, { background: false, forceWakeCheck: true });
    if (!isCurrent(record, attempt)) return false;
    if (!record.snapshot.cloud.handedOff || !record.targetId) throw new Error(`${BRAND.NAME} couldn't connect to the new computer in time.`);
    return true;
  };

  const adopt = (record: HeldLaunch, brain: ChatLaunchSnapshot): void => {
    record.brainSequence = brain.sequence;
    record.brainQueued = brain.queuedMessages;
    record.snapshot = adoptBrainLaunchSnapshot(record.snapshot, brain, { sequenceBase: record.sequenceBase, stillHere: stillHere(record) });
    record.computerName = normalizeCloudMachineName(brain.laneName || record.computerName);
    const state = record.snapshot.cloud;
    if (state.sizeNote) showSize(record);
    if (brain.phase === "completed") deps.onComputersChanged?.();
  };

  /** Setup moved the computer up: its new size comes from the server, with every read of its brain until it does. */
  const readMovedSize = async (record: HeldLaunch, brain: ChatLaunchSnapshot): Promise<void> => {
    const to = setupSizePastCard(record.snapshot.cloud, brain);
    if (to == null || !setupSizeReadDue(to, record.sizeRead, Date.now())) return;
    const { attempt } = record;
    record.sizeRead = { to, at: Date.now() };
    try {
      const server = await cloud().launchStatus(record.snapshot.launchId);
      // The launch moved to another computer during the read: that one's size comes with it.
      if (!isCurrent(record, attempt) || server.instanceId !== record.snapshot.cloud.instanceId || !takeCloudLaunchSize(record.snapshot, server)) return;
      showSize(record);
      publish(record);
    } catch (error) {
      noteFailure("size", error);
    }
  };

  /** The computer's brain has the launch: from here its snapshots are the card. */
  const handOff = (record: HeldLaunch, brain: ChatLaunchSnapshot): void => {
    if (record.snapshot.cloud.handedOff) return;
    record.sequenceBase = record.snapshot.sequence;
    record.brainSequence = -1;
    record.brainReadAt = Date.now();
    noteChatOpened(record, "opened");
    takeBrain(record, brain);
    follow(record);
  };

  /** False for a snapshot older than the one held: it would put an earlier state back. */
  const takeBrain = (record: HeldLaunch, brain: ChatLaunchSnapshot): boolean => {
    if (record.snapshot.phase === "cancelled" || brain.sequence < record.brainSequence) return false;
    if (record.snapshot.kind === "cli" && (record.resumingCli === record.attempt || record.cliFailureCheck?.following
      || (record.snapshot.agentStarted && !brain.agentStarted)
      || (record.snapshot.sessionId && brain.sessionId !== record.snapshot.sessionId)
      || (brain.sequence === record.brainSequence && record.snapshot.phase !== brain.phase))) return false;
    const moved = brain.sequence !== record.brainSequence || record.snapshot.phase !== brain.phase || record.snapshot.cloud.checking === true;
    if (moved) {
      adopt(record, brain);
      const { snapshot } = record;
      const checkFailure = failedBeforeCloudCli(snapshot);
      if (snapshot.kind === "cli" && !checkFailure) {
        delete snapshot.cloud.retainedCliSignIn;
        record.cliFailureCheck?.dispose();
        delete record.cliFailureCheck;
      }
      if (checkFailure && brain.error === CLOUD_LAUNCH_SIGN_IN_TIMED_OUT) {
        // The hand-off may predate the sign-in stage. Keep the card visible
        // while the account confirms whether this computer was retained.
        const request = record.server?.request;
        const provider = request?.cli?.provider ?? request?.launch?.provider ?? record.launch?.provider;
        if (provider === "claude" || provider === "codex") snapshot.cloud.cliSignInProvider = provider;
      }
      publish(record);
      if (checkFailure) void checkCliFailure(record);
    }
    void readMovedSize(record, brain);
    void deliver(record);
    return moved;
  };

  /** What a computer sent while the launch could move to another one: only its computer of now counts. */
  const takeAnswer = (record: HeldLaunch, from: OpenProjectBinding, brain: ChatLaunchSnapshot | null): void => {
    if (brain && record.snapshot.cloud.binding === from) takeBrain(record, brain);
  };

  const follow = (record: HeldLaunch): void => {
    const { binding } = record.snapshot.cloud;
    if (!binding) return;
    const { attempt } = record;
    record.unfollow?.();
    record.unfollow = deps.brain.onEvent(
      (event) => {
        if (event.type !== "launch-updated" || event.launch.launchId !== record.snapshot.launchId) return;
        if (isCurrent(record, attempt)) takeAnswer(record, binding, event.launch);
      },
      binding,
      () => { if (isCurrent(record, attempt) && !record.cliFailureCheck?.following) void readBrain(record); },
    );
  };

  const readBrain = async (record: HeldLaunch): Promise<"moved" | "same" | "unread"> => {
    const { attempt } = record;
    const { launchId } = record.snapshot;
    record.brainReadAt = Date.now();
    try {
      const brain = await deps.brain.get({ launchId }, record.snapshot.cloud.binding!);
      if (!isCurrent(record, attempt)) return "same";
      if (brain?.launchId !== launchId) return "unread";
      return takeBrain(record, brain) ? "moved" : "same";
    } catch {
      return "unread";
    }
  };

  /**
   * A launch the computer's brain owns. Its events move the card; this read
   * finds what a dropped connection lost. While the computer doesn't answer,
   * only the server's answer about this launch ends it; until then the card says that it checks.
   */
  const readHandedOff = async (record: HeldLaunch): Promise<boolean> => {
    if (Date.now() - record.brainReadAt < BRAIN_READ_MS) return false;
    const { attempt, snapshot } = record;
    const read = await readBrain(record);
    if (read !== "unread" || !isCurrent(record, attempt) || record.snapshot !== snapshot) return read === "moved";
    const server = await statusOf(snapshot.launchId).catch((error: unknown) => {
      noteFailure("status", error);
      return undefined;
    });
    if (!isCurrent(record, attempt) || record.snapshot !== snapshot) return false;
    const state = record.snapshot.cloud;
    if (server === null) {
      endUnknown(record);
      return true;
    }
    if (server && server.instanceId !== state.instanceId) {
      // A Retry on another device replaced the computer, or has no new one.
      record.elsewhere = true;
      beginAgain(record, server);
      take(record, server);
      return true;
    }
    if (server && endAsServerSays(record, server)) return true;
    if (server) record.server = server;
    // Its setup can still run after the agent started, and a message can still wait here: then this app goes on looking.
    if (server?.state === "done" && !record.waiting.length) {
      complete(record);
      return true;
    }
    if (!state.checking) {
      state.checking = true;
      publish(record);
    }
    return false;
  };

  /* ---- Messages typed before the chat exists ---- */

  const readMessages = async (record: HeldLaunch): Promise<boolean> => {
    const { attempt } = record;
    try {
      const { messages } = await cloud().launchMessages(record.snapshot.launchId);
      if (!isCurrent(record, attempt)) return false;
      const next = messages.filter(isServerShown);
      if (JSON.stringify(next) === JSON.stringify(record.serverMessages)) return false;
      record.serverMessages = next;
      publish(record);
      void deliver(record);
      return true;
    } catch (error) {
      noteFailure("messages", error);
      return false;
    }
  };

  const keptByServer = (record: HeldLaunch, message: CloudLaunchMessage): void => {
    if (held.get(record.snapshot.launchId) !== record || record.snapshot.phase === "cancelled") return;
    record.serverMessages = [...record.serverMessages.filter((entry) => entry.messageId !== message.messageId), message];
    publish(record);
    poller.kick();
  };

  /**
   * Gives the server the words typed while the start was still out, in order,
   * so they are sent with this tab closed too. From the first one it can't
   * keep (it has files), the rest wait here for the computer.
   */
  const giveToServer = async (record: HeldLaunch): Promise<void> => {
    if (record.delivering) return;
    const { attempt } = record;
    record.delivering = true;
    try {
      while (isCurrent(record, attempt) && record.snapshot.phase === "running" && !record.snapshot.cloud.handedOff) {
        const entry = record.waiting[0];
        if (!entry || !isPlainMessage(entry.message)) return;
        const { message } = entry;
        // Until it answers. The same id if this is sent again: the server keeps it once.
        entry.maybeOnServer = true;
        const kept = await cloud().addLaunchMessage(record.snapshot.launchId, { messageId: message.id, text: message.text });
        if (!isCurrent(record, attempt)) return;
        record.waiting.shift();
        keptByServer(record, kept);
      }
    } catch (error) {
      noteFailure("messages", error);
    } finally {
      record.delivering = false;
    }
  };

  const tryWaitingAgain = (record: HeldLaunch): void => {
    for (const entry of record.waiting) {
      entry.tries = 0;
      delete entry.message.deliveryError;
    }
  };

  /** Gives this tab's waiting messages to the computer, in order, once the ones before them on the server are sent. */
  const deliver = async (record: HeldLaunch): Promise<void> => {
    const { binding, handedOff } = record.snapshot.cloud;
    if (!handedOff || !binding || record.delivering || !record.waiting.length || record.serverMessages.some(isServerWaiting)) return;
    if (record.snapshot.phase === "cancelled") return;
    const { attempt } = record;
    record.delivering = true;
    try {
      while (record.waiting.length && isCurrent(record, attempt)) {
        const entry = record.waiting[0]!;
        const { message } = entry;
        if (entry.tries >= MAX_DELIVERY_TRIES) return;
        try {
          if (entry.maybeOnServer) {
            const messages = await cloud().launchMessages(record.snapshot.launchId).then((answer) => answer.messages, (error: unknown) => {
              // It has no launch any more, so it sends nothing.
              if (error instanceof CloudApiError && error.status === 404) return [];
              throw error;
            });
            if (!isCurrent(record, attempt)) return;
            entry.maybeOnServer = false;
            const kept = messages.find((other) => other.messageId === message.id);
            if (kept) {
              record.waiting.shift();
              if (isServerShown(kept)) keptByServer(record, kept);
              else publish(record);
              if (isServerWaiting(kept)) return;
              continue;
            }
          }
          if (!entry.staged) {
            const staged = await launchFiles.stage(message.attachments ?? [], { sources: entry.sources, pin: record.pin }, binding);
            if (!isCurrent(record, attempt)) return;
            entry.staged = staged;
          }
          const brain = await deps.brain.queueMessage({
            launchId: record.snapshot.launchId,
            text: message.text,
            ...(message.displayText ? { displayText: message.displayText } : {}),
            ...(entry.staged.length ? { attachments: entry.staged } : {}),
            ...(message.contextAttachments?.length ? { contextAttachments: message.contextAttachments } : {}),
            // The same id if this is sent again: the computer queues it once.
            clientSendId: message.id,
          }, binding);
          if (!isCurrent(record, attempt)) return;
          record.waiting.shift();
          if (brain?.launchId === record.snapshot.launchId && brain.sequence >= record.brainSequence) adopt(record, brain);
          publish(record);
        } catch (error) {
          if (!isCurrent(record, attempt)) return;
          noteFailure("message", error);
          entry.tries += 1;
          if (message.deliveryError !== errorMessage(error)) {
            message.deliveryError = errorMessage(error);
            publish(record);
          }
          return;
        }
      }
    } finally {
      record.delivering = false;
    }
  };

  /* ---- One poll for every launch ---- */

  const goesOn = ({ snapshot }: HeldLaunch): boolean => snapshot.phase === "running" || snapshot.phase === "awaiting-client";

  /** The server still has messages to send. Long after the launch ended it says nothing new about them. */
  const awaitsServerMessages = (record: HeldLaunch): boolean => {
    const endedAt = Date.parse(record.snapshot.endedAt ?? "");
    return record.serverMessages.some(isServerWaiting) && !(Date.now() - endedAt > SERVER_MESSAGES_READ_MS);
  };

  const needsRead = (record: HeldLaunch): boolean => !record.starting && !record.cliFailureCheck?.following
    && (goesOn(record) || awaitsServerMessages(record) || (record.snapshot.cloud.handedOff && record.waiting.length > 0 && record.waiting[0]!.tries < MAX_DELIVERY_TRIES));

  const readOne = async (record: HeldLaunch): Promise<boolean> => {
    let changed = false;
    if (goesOn(record)) {
      changed = record.snapshot.cloud.handedOff ? await readHandedOff(record) : await readServer(record);
    }
    if (awaitsServerMessages(record)) changed = (await readMessages(record)) || changed;
    void deliver(record);
    return changed;
  };

  const poller = deps.createPoller({
    baseMs: SERVER_LAUNCH_POLL_MS,
    maxMs: SERVER_LAUNCH_SLOW_POLL_MS,
    isActive: () => [...held.values()].some(needsRead),
    read: async () => {
      let changed = false;
      // One at a time: a browser has few connections to the account server.
      for (const record of [...held.values()]) if (needsRead(record)) changed = (await readOne(record)) || changed;
      return changed;
    },
  });
  poller.start();

  /* ---- Launches this tab didn't start ---- */

  const activeRows = (): Promise<CloudLaunchSummary[]> => {
    if (active && Date.now() - active.readAt < FIND_ACTIVE_MIN_MS) return Promise.resolve(active.rows);
    const api = deps.cloud();
    if (!api) return Promise.resolve([]);
    const readEpoch = epoch;
    activeRead ??= api.activeLaunches()
      .then(({ launches }) => {
        if (epoch !== readEpoch) return [];
        active = { rows: launches, readAt: Date.now() };
        return launches;
      })
      .finally(() => { if (epoch === readEpoch) activeRead = null; });
    return activeRead;
  };

  const holdFound = async (server: CloudLaunchRecord): Promise<void> => {
    if (held.has(server.launchId) || deps.isElsewhere?.(server.launchId)) return;
    const snapshot = foundLaunchSnapshot(server);
    if (!snapshot) return;
    if (server.kind === "lane" && server.retainedCliSignIn) snapshot.kind = "cli";
    const record = hold(snapshot, { launch: null, sources: null, pin: null });
    take(record, server);
    // These rows ended before this tab looked, so it has no times for them.
    for (const stage of record.snapshot.stages) if (isFinishedStage(stage) || stage.status === "failed") stage.startedAt = stage.endedAt = null;
    publish(record);
    if (snapshot.kind !== "lane" && !server.retainedCliSignIn) await readMessages(record);
  };

  /** A failed card takes what became of its launch on the server since: another device's Retry, or its computer's end. */
  const moveOn = async (known: HeldLaunch, server: CloudLaunchRecord | null): Promise<void> => {
    const { snapshot } = known;
    const state = snapshot.cloud;
    if (!server) {
      endUnknown(known);
      return;
    }
    if (server.instanceId === state.instanceId) {
      if (server.state === "failed") {
        known.server = server;
        if (snapshot.phase !== "failed" || showCloudLaunchEndFacts(state, server)) endAsServerSays(known, server);
        return;
      }
      if (endAsServerSays(known, server)) return;
      if (snapshot.kind === "cli" && server.state === "done" && server.sessionId === snapshot.launchId
        && state.binding && !known.waiting.length) {
        // The resume reply was lost. The server already knows the PTY, even
        // if the old subscription or a cached brain read still says failed.
        known.server = server;
        complete(known);
        return;
      }
      if (state.handedOff) {
        // It goes on where this card already follows it: that computer says how far it is.
        const { attempt } = known;
        if (await readBrain(known) !== "unread" || !isCurrent(known, attempt)) return;
        // Its card of now: an event of its computer can have come during the read, and then that one is newer.
        const { snapshot: now } = known;
        if (now.phase !== "failed") return;
        known.server = server;
        if (server.state === "done" && !known.waiting.length) {
          complete(known);
          return;
        }
        // It doesn't answer, and the server says that the launch goes on: so it does here, and the poll follows it.
        for (const stage of now.stages) if (stage.status === "failed") setChatLaunchStage(now, stage.id, "pending", nowIso());
        now.phase = "running";
        now.error = null;
        now.endedAt = null;
        delete now.cloud.retryRefused;
        now.cloud.checking = true;
        publish(known);
        return;
      }
    }
    known.elsewhere = true;
    // With a message still waiting here, its computer is followed first, and gets it.
    if (server.state === "done" && !cloudLaunchComputerGone(server) && !known.waiting.length) {
      known.server = server;
      // What still waits on the earlier computer stops, and the card names the one that replaced it.
      known.attempt = {};
      if (server.instanceId !== state.instanceId) {
        void dropConnection(state);
        leaveComputer(known);
        state.instanceId = server.instanceId;
        state.machineKey = null;
      }
      delete state.retryRefused;
      complete(known);
      return;
    }
    beginAgain(known, server);
    take(known, server);
  };

  const checkCliFailure = (record: HeldLaunch): Promise<void> => {
    const { snapshot, attempt } = record;
    if (record.cliFailureCheck?.snapshot !== snapshot) {
      record.cliFailureCheck?.dispose();
      record.cliFailureCheck = createCloudCliFailureCheck(snapshot, {
        launch: record.launch,
        current: () => isCurrent(record, attempt) && record.snapshot === snapshot && record.resumingCli !== attempt,
        read: () => statusOf(snapshot.launchId),
        sameRepository: deps.sameRepository,
        lastUpdatedAt: record.server?.updatedAt,
        onClaim: (server) => {
          record.server = server;
          record.unfollow?.();
          record.unfollow = null;
          publish(record);
        },
        apply: async (server) => {
          await moveOn(record, server);
          // A different computer deliberately replaces the attempt token.
          if (held.get(snapshot.launchId) === record && goesOn(record)) poller.kick();
        },
        onError: (error) => noteFailure("status", error),
      });
    }
    return record.cliFailureCheck.refresh();
  };

  /** One launch as the server has it now: held when it is new here. */
  const lookAt = async (launchId: string, startEpoch: number, isHere: (origin: string | null) => boolean): Promise<void> => {
    const known = held.get(launchId);
    if (known && failedBeforeCloudCli(known.snapshot)) return checkCliFailure(known);
    const attempt = known?.attempt;
    const before = known?.snapshot;
    const server = await statusOf(launchId);
    if (epoch !== startEpoch) return;
    if (server && (server.launchId !== launchId || !isHere(server.projectOrigin))) return;
    if (!known) {
      if (server && isUnfinished(server)) await holdFound(server);
      return;
    }
    // A Retry here during the read is newer than its answer.
    if (!isCurrent(known, attempt!) || known.snapshot !== before) return;
    if (known.snapshot.phase === "failed" && !known.starting) await moveOn(known, server);
  };

  /** Holds the account's launches of this project that this tab doesn't know, and sees which failed ones another device moved on. */
  const findActive = async (pin: OpenProjectBinding | null | undefined): Promise<void> => {
    const startEpoch = epoch;
    const rows = await activeRows();
    if (epoch !== startEpoch) return;
    const isHere = (origin: string | null | undefined): boolean => !pin || deps.sameRepository(originOf(pin), normalizeGitRemoteIdentity(origin));
    const listed = new Map(rows.map((row) => [row.launchId, row]));
    const ids = [
      ...rows
        .filter((row) => (row.kind === "chat" || row.kind === "lane") && isUnfinished(row) && !held.has(row.launchId) && !deps.isElsewhere?.(row.launchId) && isHere(row.projectOrigin))
        .map((row) => row.launchId),
      // A failed card whose launch moved, or left the list: retried, finished or cancelled on another device.
      ...[...held.values()]
        .filter(({ snapshot, server }) => snapshot.phase === "failed" && server && isHere(snapshot.cloud.projectOrigin) && listed.get(snapshot.launchId)?.updatedAt !== server.updatedAt)
        .map(({ snapshot }) => snapshot.launchId),
    ];
    for (const launchId of ids) {
      if (epoch !== startEpoch) return;
      // One that can't be read never holds the others back.
      await lookAt(launchId, startEpoch, isHere).catch((error: unknown) => noteFailure("status", error));
    }
    poller.kick();
  };

  /** One launch by its id, for a page that opens its chat: after a reload nothing here knows it yet. */
  const findOne = async (launchId: string): Promise<HeldLaunch | null> => {
    const startEpoch = epoch;
    try {
      const server = await cloud().launchStatus(launchId);
      if (epoch !== startEpoch || server.launchId !== launchId || !isUnfinished(server)) return null;
      await holdFound(server);
      poller.kick();
    } catch (error) {
      if (!(error instanceof CloudApiError && error.status === 404)) noteFailure("status", error);
    }
    return held.get(launchId) ?? null;
  };

  /** `server`: a Retry on another device, with the times of the server. Without it, the Retry of this app. */
  const beginAgain = (record: HeldLaunch, server?: CloudLaunchRecord): void => {
    const { snapshot } = record;
    record.attempt = {};
    record.cliFailureCheck?.dispose();
    delete record.cliFailureCheck;
    record.clonedAt = null;
    for (const stage of snapshot.stages) if (stage.status === "failed") setChatLaunchStage(snapshot, stage.id, "pending", nowIso());
    snapshot.phase = "running";
    snapshot.laneCreated = false;
    snapshot.error = null;
    record.ownClock = !server;
    // The server keeps no start of a Retry: its last change is the nearest time while it goes on.
    snapshot.startedAt = server ? new Date(server.state === "failed" ? server.createdAt : server.updatedAt).toISOString() : nowIso();
    snapshot.endedAt = null;
    delete snapshot.cloud.refusal;
    delete snapshot.cloud.fix;
    delete snapshot.cloud.endNote;
    delete snapshot.cloud.checking;
    delete snapshot.cloud.retryRefused;
  };

  const heldFor = (pin: OpenProjectBinding | null): ChatLaunchSnapshot[] => [...held.values()].filter((record) => matches(record, pin)).map(served);
  const find = (pin: OpenProjectBinding | null): Promise<void> => findActive(pin).catch((error: unknown) => noteFailure("list", error));

  /* ---- The bridge ---- */

  const queuedOn = (record: HeldLaunch): ChatLaunchSnapshot => {
    const answer = answerFor(record);
    if (!answer) throw new Error(`Launch not found: ${record.snapshot.launchId}`);
    return answer;
  };

  /**
   * The launch ends on its computer. False only for a failed one that its computer no longer has, or whose computer
   * doesn't answer (it sleeps, or is gone; a cancel wakes nothing): then the server alone decides.
   */
  const endOnBrain = async (record: HeldLaunch): Promise<boolean> => {
    const failed = record.snapshot.phase === "failed";
    try {
      if (await deps.brain.cancel({ launchId: record.snapshot.launchId }, record.snapshot.cloud.binding!)) return true;
    } catch (error) {
      if (!failed) throw error;
      noteFailure("cancel", error);
      return false;
    }
    if (!failed) throw alreadyStarted(record);
    return false;
  };

  const alreadyStarted = (record: HeldLaunch): Error => new AdeExpectedError(chatLaunchAlreadyStartedMessage(record.snapshot.kind), "user");

  const chatLaunch: CloudChatLaunchBridge = {
    start: async (args: ChatLaunchArgs, pin: OpenProjectBinding, attachmentSources?: AttachmentSources) => {
      const known = held.get(args.launchId);
      if (known) return served(known);
      if (!args.cloud) return await deps.brain.start(args, pin);
      const originUrl = args.cloud.originUrl ?? pin?.gitOriginUrl ?? null;
      const refusal = cloudLaneLaunchStartRefusal({ args, originUrl });
      if (refusal) throw new AdeExpectedError(refusal.message, "user");
      const { cloud: target, priorStages: _priorStages, ...rest } = args;
      const launch = {
        ...rest,
        ...(rest.checkoutMode === "primary" ? { laneId: rest.launchId } : {}),
        ...(rest.chat ? { chat: { ...rest.chat, create: cloudChatCreate(rest.chat.create) } } : {}),
      };
      const snapshot = createChatLaunchSnapshot({
        launch,
        // The main checkout of a new project has the launch's own id on the server.
        laneId: args.checkoutMode === "primary" ? args.launchId : args.laneId?.trim() || args.launchId,
        laneName: args.laneName?.trim() || "New lane",
        includeCloud: true,
        includeFetch: true,
        includeEnvironment: true,
        nowIso: nowIso(),
      });
      const record = hold({
        ...snapshot,
        cloud: newCloudLaunchState(target, normalizeGitRemoteIdentity(originUrl)!),
      }, { launch, sources: attachmentSources, pin });
      setChatLaunchStage(record.snapshot, "computer", "running", nowIso(), { detail: computerWords(record) });
      publish(record);
      void sendStart(record, false);
      return served(record);
    },

    get: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      // DAEX Cloud itself has no brain to ask: the account server knows the launch.
      const record = held.get(args.launchId) ?? (isAdeCloudBinding(pin) ? await findOne(args.launchId) : null);
      // A lost reply to a recovery request may already have started the original CLI.
      if (record && (failedBeforeCloudCli(record.snapshot) || record.cliFailureCheck?.following)) {
        await checkCliFailure(record);
        return answerFor(record);
      }
      return record ? served(record) : await deps.brain.get(args, pin);
    },

    list: async (pin: OpenProjectBinding) => {
      const [onMachine] = await Promise.all([deps.brain.list(pin), Promise.race([find(pin), pause(FIND_ACTIVE_WAIT_MS)])]);
      // The computer's own copy of a launch held here has no cloud rows.
      return [...onMachine.filter((launch) => !held.has(launch.launchId)), ...heldFor(pin)];
    },

    cancel: async (args: ChatLaunchCancelArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.cancel(args, pin);
      const { snapshot } = record;
      const state = snapshot.cloud;
      if (snapshot.phase === "cancelled") {
        if (state.computerLeft) await deleteLeft(record);
        return answerFor(record);
      }
      if (snapshot.agentStarted || snapshot.phase === "completed") throw alreadyStarted(record);
      const yesFor = args.deleteComputer === true ? state.instanceId : null;
      // The brain refuses once its agent runs; then nothing is deleted.
      const onBrain = state.handedOff && state.computerGone !== true && await endOnBrain(record);
      const answer = await cancelOnServer(record, yesFor);
      if (held.get(args.launchId) !== record) return null;
      if (!onBrain && state.computerGone !== true) {
        if (answer.result === "started") throw alreadyStarted(record);
        if (answer.result === "unreached") throw new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to cancel this launch. Try again in a moment.`);
      }
      record.deleteYesFor = yesFor;
      close(record, {
        endNote: answer.endNote,
        kept: answer.result === "kept" || (onBrain && answer.result === "started"),
        // The computer ended the launch, but the server never heard of it: it is asked again.
        owed: answer.result === "owed" ? answer.sentence
          : onBrain && answer.result === "unreached" ? `${BRAND.CLOUD_NAME} can't delete the computer right now. Delete it in Settings › ${BRAND.CLOUD_NAME}.`
            : null,
      });
      return served(record);
    },

    resumeCloudCliSignIn: async (args, pin) => {
      const record = held.get(args.launchId);
      const resume = deps.brain.resumeCloudCliSignIn;
      if (!record || !resume) throw new AdeExpectedError("Reopen this launch in an updated app to continue.", "user");
      const { attempt, snapshot } = record;
      if (record.resumingCli === attempt) throw new AdeExpectedError("This CLI is already continuing. Check Work for the session.", "user");
      record.resumingCli = attempt;
      try {
        const current = () => isCurrent(record, attempt) && record.snapshot === snapshot && snapshot.phase === "failed";
        const { brain, binding } = await resumeRetainedCloudCli(args, pin, snapshot, {
          current,
          read: () => statusOf(args.launchId),
          sameRepository: deps.sameRepository,
          targetFor: (machineKey) => deps.connect(machineKey, { background: true }),
          projectOn: deps.projectOn,
          dispatch: resume,
        });
        if (!current()) throw new AdeExpectedError("This CLI launch changed. Check Work for the session.", "user");
        beginAgain(record);
        // A retained computer has the same instance id. leaveComputer never
        // ran, so replace its old stream even when the binding object is reused.
        record.unfollow?.();
        record.unfollow = null;
        snapshot.cloud.handedOff = false;
        record.targetId = binding.targetId;
        snapshot.cloud.binding = binding;
        delete snapshot.cloud.retainedCliSignIn;
        delete snapshot.cloud.signIn;
        record.server = null;
        handOff(record, brain);
        poller.kick();
        return served(record);
      } finally {
        if (record.resumingCli === attempt) delete record.resumingCli;
      }
    },

    retry: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.retry(args, pin);
      if (record.cliFailureCheck?.following) return served(record);
      const state = record.snapshot.cloud;
      if (record.server?.retainedCliSignIn) {
        throw new AdeExpectedError("Sign in again on the existing computer to continue this CLI.", "user");
      }
      let onComputer = state.handedOff && state.computerGone !== true;
      if (record.snapshot.phase === "failed" && !record.starting && state.instanceId) {
        // Every app asks the server before a Retry: only it knows if the prompt went out, and if another device was first.
        const { attempt } = record;
        const server = await statusOf(args.launchId).catch((error: unknown) => {
          noteFailure("status", error);
          throw new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to retry this launch. Try again in a moment.`);
        });
        if (!isCurrent(record, attempt) || record.snapshot.phase !== "failed" || record.starting) return answerFor(record);
        const route = cloudLaunchRetryRoute(server, state);
        if (route === "refused") {
          if (server) endAsServerSays(record, server);
          else endUnknown(record);
          throw new AdeExpectedError(server ? cloudLaunchFailureSentence(server) : CLOUD_LAUNCH_UNKNOWN_SENTENCE, "user");
        }
        if (route === "follow") {
          await moveOn(record, server);
          poller.kick();
          return answerFor(record);
        }
        if (server) record.server = server;
        onComputer = route === "computer";
        // The server makes a new computer: nothing goes to the earlier one any more.
        if (route === "server" && (state.handedOff || state.computerGone || (server && cloudLaunchComputerGone(server)))) leaveComputer(record);
      }
      if (onComputer) {
        if (record.snapshot.phase === "failed" && !await reach(record)) return answerFor(record);
        tryWaitingAgain(record);
        const binding = record.snapshot.cloud.binding!;
        takeAnswer(record, binding, await deps.brain.retry({ launchId: args.launchId }, binding));
        poller.kick();
        return answerFor(record);
      }
      if (record.snapshot.phase !== "failed" || record.starting) return served(record);
      record.elsewhere = false;
      beginAgain(record);
      publish(record);
      void sendStart(record, true);
      return served(record);
    },

    startNow: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.startNow(args, pin);
      if (record.snapshot.cloud.computerGone || record.cliFailureCheck?.following) return served(record);
      // Before the hand-off there is no environment to skip yet, unless it failed on the computer.
      if (!record.snapshot.cloud.handedOff) {
        if (!record.server || !cloudLaunchSetupFailed(record.server) || record.snapshot.phase !== "failed") return served(record);
      }
      if (record.snapshot.phase === "failed" && !await reach(record)) return answerFor(record);
      const binding = record.snapshot.cloud.binding!;
      takeAnswer(record, binding, await deps.brain.startNow({ launchId: args.launchId }, binding));
      poller.kick();
      return answerFor(record);
    },

    queueMessage: async (args: ChatLaunchQueueMessageArgs, pin: OpenProjectBinding, attachmentSources?: AttachmentSources) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.queueMessage(args, pin);
      const text = String(args.text ?? "");
      if (!text.trim() && !args.attachments?.length && !args.contextAttachments?.length) throw new Error("A queued message needs text or an attachment.");
      if (record.snapshot.phase === "cancelled") throw new Error("This launch was cancelled.");
      if (record.snapshot.kind === "lane") throw new Error("This lane starts no chat, so it can't take messages.");
      const id = args.clientSendId?.trim() || crypto.randomUUID();
      let maybeOnServer = false;
      // The server keeps words for a chat that doesn't exist yet, so they are sent with this tab closed too.
      if (isPlainMessage({ ...args, text }) && !record.waiting.length && !record.starting && !record.snapshot.cloud.handedOff && record.snapshot.phase === "running") {
        try {
          const message = await cloud().addLaunchMessage(args.launchId, { messageId: id, text });
          // The server has it whatever computer the launch is on by now.
          keptByServer(record, message);
          return queuedOn(record);
        } catch (error) {
          // The chat is there already, or the server didn't answer: the message waits here and goes to the computer.
          if (error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.code !== "chat_ready" && error.code !== "launch_closed" && error.status !== 404) throw error;
          maybeOnServer = !(error instanceof CloudApiError) || error.status === 0 || error.status >= 500;
        }
      }
      if (record.waiting.length >= MAX_QUEUED_MESSAGES) throw new Error(`At most ${MAX_QUEUED_MESSAGES} messages can wait for the lane.`);
      record.waiting.push({ message: toQueuedMessage({ ...args, text }, { id, createdAt: nowIso() }), sources: attachmentSources, staged: null, tries: 0, maybeOnServer });
      tryWaitingAgain(record);
      publish(record);
      await deliver(record);
      poller.kick();
      return queuedOn(record);
    },

    completeClient: async (args, pin) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.completeClient(args, pin);
      if (record.snapshot.kind !== "cli" || !record.snapshot.cloud.handedOff) return served(record);
      const binding = record.snapshot.cloud.binding!;
      takeAnswer(record, binding, await deps.brain.completeClient(args, binding));
      return answerFor(record);
    },

    onEvent: (listener, pin, onResync) => {
      const entry = { listener, pin };
      listeners.add(entry);
      const offMachine = deps.brain.onEvent((event) => {
        if (!held.has(event.type === "launch-updated" ? event.launch.launchId : event.launchId)) listener(event);
      }, pin, onResync);
      queueMicrotask(() => {
        if (!listeners.has(entry)) return;
        for (const record of held.values()) if (matches(record, pin)) listener({ type: "launch-updated", launch: served(record) });
      });
      return () => {
        listeners.delete(entry);
        offMachine();
      };
    },
  };

  const reset = (): void => {
    epoch += 1;
    active = null;
    activeRead = null;
    for (const record of [...held.values()]) forget(record);
  };

  return {
    chatLaunch,
    owns: (launchId) => held.has(launchId),
    held: heldFor,
    find,
    holdsMessages: () => [...held.values()].some((record) => record.waiting.length > 0 || (record.starting && record.launch !== null && record.snapshot.phase === "running")),
    reset,
    dispose: () => {
      poller.stop();
      listeners.clear();
      reset();
    },
  };
}

/** Dropping a machine-specific choice would let a different Cloud default pay
 * for this launch. Keep portable references and reject the rest before upload. */
function cloudChatCreate(create: NonNullable<ChatLaunchArgs["chat"]>["create"]): NonNullable<ChatLaunchArgs["chat"]>["create"] {
  const { instanceId, presetId, presetSnapshot, credentialId, cloudKeyVersion, ...rest } = create;
  if (create.openCodeSelection !== undefined) {
    const model = create.modelId ?? create.model;
    if (create.provider !== "opencode" || !model || (create.model && create.model !== model)
      || presetId || instanceId || credentialId || presetSnapshot || cloudKeyVersion !== undefined) {
      throw new AdeExpectedError(CLOUD_CONNECTION_MISMATCH, "user");
    }
    const openCodeSelection = cloudConsoleSelection(create.openCodeSelection, create.connectionKeyVersion, model);
    return { ...rest, openCodeSelection, disableAutomaticApiKey: true };
  }
  if (isConnectionRoute(presetId)) {
    const direct = decodeConnectionRoute(presetId);
    if (!direct || instanceId || credentialId || presetSnapshot || cloudKeyVersion !== undefined || create.connectionKeyVersion !== undefined
      || direct.harness !== create.provider || direct.model !== create.model
      || (create.modelId != null && direct.model !== create.modelId)) {
      throw new AdeExpectedError(CLOUD_CONNECTION_MISMATCH, "user");
    }
    return { ...rest, presetId, disableAutomaticApiKey: true };
  }
  const route = decodeRoutePresetId(presetId);
  const native = create.provider === "claude" || create.provider === "codex" || create.provider === "antigravity" || create.provider === "grok";
  if ((instanceId && (instanceId !== create.provider || presetId || credentialId))
    || ((presetId || presetSnapshot) && (!route || route.source.kind === "account"
      || (route.source.kind === "key" && route.source.credentialId !== "default")))
    || (credentialId && (!native || credentialId !== "default" || presetId))
    || (cloudKeyVersion !== undefined && (!isCloudKeyVersion(cloudKeyVersion) || !native
      || instanceId || presetId || presetSnapshot || create.connectionKeyVersion !== undefined
      || (!credentialId && create.disableAutomaticApiKey)))) {
    throw new AdeExpectedError(`This sign-in can't be used on a new ${BRAND.CLOUD_NAME} computer. Choose a Cloud model or API key before starting.`, "user");
  }
  return {
    ...rest,
    ...(instanceId ? { instanceId } : {}),
    ...(route ? { presetId: encodeRoutePresetId(route) } : {}),
    ...(credentialId ? { credentialId } : {}),
    ...(cloudKeyVersion !== undefined ? { cloudKeyVersion } : {}),
  };
}
