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
} from "../../../shared/types";
import type { CloudInstance, CloudLaunchAttachment, CloudLaunchMessage, CloudLaunchRecord, CloudLaunchSummary, CloudServerLaunchRequest } from "../../../../../account-directory/src/cloud/contract";
import {
  CLOUD_AUTO_SIZE,
  CLOUD_COMPUTER_DELETE_OWED_CODE,
  CLOUD_LAUNCH_DELETE_OWED,
  cloudAutoSizeSentence,
} from "../../../../../account-directory/src/cloud/contract";
import { CLOUD_LAUNCH_IN_PROGRESS } from "../../../shared/accountCloudLaunches";
import { cloudCatalogOf, normalizeCloudMachineName } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { chatLaunchAlreadyStartedMessage, createChatLaunchSnapshot, isChatLaunchTerminal, toQueuedMessage } from "../../../shared/chatLaunch";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import {
  adoptBrainLaunchSnapshot,
  CLOUD_LAUNCH_BRAIN_STAGE_IDS,
  cloudLaunchComputerWords,
  cloudLaunchFailureSentence,
  cloudLaunchRefusalOf,
  cloudServerLaunchRequestOf,
  COMPUTER_DELETED_SENTENCE,
  COMPUTER_GONE_CHECK_MS,
  CREATE_IN_PROGRESS_POLL_MS,
  CREATE_IN_PROGRESS_WAIT_MS,
  DEFAULT_FINISHED_RETENTION_MS,
  failingChatLaunchStage,
  isCloudLaunchCloned,
  isCloudLaunchStartRetryable,
  isFinishedStage,
  LEFT_COMPUTER_RETRY_MS,
  markCloudLaunchCancelled,
  MAX_QUEUED_MESSAGES,
  SERVER_LAUNCH_BIND_WAIT_MS,
  SERVER_LAUNCH_POLL_MS,
  SERVER_LAUNCH_SLOW_POLL_MS,
  setChatLaunchStage,
  showCloudLaunchRecord,
  takeCloudLaunchSize,
  withKeptComputerSentence,
  type CloudChatLaunchSnapshot,
} from "../../../shared/cloudLaunchCard";
import {
  CLOUD_LAUNCH_CONTENT_TYPES,
  CLOUD_LAUNCH_TOO_BIG_MESSAGE,
  cloudLaneLaunchStartRefusal,
  HELD_ATTACHMENT_PATH_PREFIX,
  heldAttachmentGoneMessage,
  type CloudLaneLaunchAttachmentSource,
} from "../../../shared/cloudLaneLaunch";
import { cloudTier } from "../../../shared/cloudTiers";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { AdeExpectedError } from "../../../shared/expectedError";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import { base64ToBytes } from "../../lib/base64";
import { createBackoffPoller } from "../../lib/backoffPoller";
import { captureCloudComputerCreate, classifyCloudCreateFailure } from "../../onboarding/onboardingAnalytics";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { pinKey } from "../../state/pinKey";
import type { AdeNamespace } from "./types";

/**
 * DAEX Cloud launches for DAEX Web, behind the same `window.ade.chatLaunch`
 * the desktop has. So a cloud chat opens its thread at once and shows the
 * same setup card in both; the card, its store and its buttons are one code.
 *
 * On the desktop the main process runs this part
 * (`cloudLaneLaunchService.ts`). A browser tab has no main process, so this
 * file does it:
 * - The account server makes the computer. Its record of the launch moves
 *   the first rows (`showCloudLaunchRecord`, shared with the desktop).
 * - Once the computer has the repository, the tab connects to it and takes
 *   the launch from its brain, whose events move the rest.
 * - A launch goes on with this tab closed. A later tab, or another browser,
 *   finds it again in the server's list (`findActive`).
 *
 * The record says `running` from the moment the computer starts the lane,
 * before the chat exists, so only an ended launch stops the reads.
 */

type RemoteBinding = Extract<OpenProjectBinding, { kind: "remote" }>;
type LaunchBridge = Required<AdeNamespace<"chatLaunch">>;
type AttachmentSources = Record<string, CloudLaneLaunchAttachmentSource> | null | undefined;

export type CloudChatLaunchHostDeps = {
  /** The account server's cloud API, or null while signed out. */
  cloud: () => CloudApiClient | null;
  /** The account's cloud computers, read now; null when the server didn't answer. */
  computers: () => Promise<CloudInstance[] | null>;
  /** Connects this tab to an account machine. Its target id, or null when it can't be reached yet. */
  connect: (machineKey: string, options: { background: boolean }) => Promise<string | null>;
  /** The repository's project on a connected computer, or null while it isn't there. */
  projectOn: (targetId: string, projectOrigin: string) => Promise<RemoteBinding | null>;
  /** The calls to a machine's own brain. */
  brain: LaunchBridge;
  /** An image a machine holds, by its path there. */
  readImage: (path: string, pin: OpenProjectBinding) => Promise<{ dataUrl: string }>;
  /** Saves a file on the machine of `pin`; the path it has there. */
  stageFile: (file: { bytes: Uint8Array<ArrayBuffer>; filename: string; contentType: string }, pin: OpenProjectBinding) => Promise<{ path: string }>;
  /** The server made, or finished with, a cloud computer. */
  onComputersChanged?: () => void;
  /** The server took a start sent from this tab. */
  onStarted?: () => void;
  /** How long a chat that already ran took to show in the tab that sent it. */
  onChatOpened?: (opened: { outcome: "opened" | "timed_out"; waitMs: number }) => void;
};

/** A message that waits in this tab for the chat's computer: one with files or issues, or one the server couldn't take. */
type WaitingMessage = { message: ChatLaunchQueuedMessage; sources: AttachmentSources };

type HeldLaunch = {
  snapshot: CloudChatLaunchSnapshot;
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
  /** A start is out: the server may not know the launch yet, so nothing reads it. */
  starting: boolean;
  targetId: string | null;
  bindPass: Promise<void> | null;
  /** When the clone was done: the time to find the launch on its computer counts from here. */
  clonedAt: number | null;
  /** When the server first said the chat runs, until this tab shows it (`cloud_chat_auto_opened`). */
  chatReadyAt: number | null;
  /** The local sequence at the hand-off. */
  sequenceBase: number;
  brainSequence: number;
  brainQueued: ChatLaunchQueuedMessage[];
  brainReadAt: number;
  sizeReadAt: number;
  goneSince: number | null;
  serverMessages: CloudLaunchMessage[];
  waiting: WaitingMessage[];
  delivering: boolean;
  deleteTries: number;
  unfollow: (() => void) | null;
  timers: Set<ReturnType<typeof setTimeout>>;
  expiry: ReturnType<typeof setTimeout> | null;
};

/** A found launch starts here, so it is never older than a copy a window kept. */
const FOUND_SEQUENCE = 1_000;
/** The server's list of active launches is read again at most this often. */
const FIND_ACTIVE_MIN_MS = 10_000;
/** A list never waits longer than this for the server; what it finds later comes as events. */
const FIND_ACTIVE_WAIT_MS = 5_000;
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
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const originOf = (pin: OpenProjectBinding | null | undefined): string | null => normalizeGitRemoteIdentity(pin?.gitOriginUrl);
const isServerWaiting = (message: CloudLaunchMessage): boolean => message.state === "queued" || message.state === "sending";
/** Words only, which the server can keep. The composer names what it shows also when that is the text itself. */
const isPlainMessage = (message: Pick<ChatLaunchQueueMessageArgs, "text" | "displayText" | "attachments" | "contextAttachments">): boolean => (
  Boolean(message.text.trim())
  && (message.displayText ?? message.text).trim() === message.text.trim()
  && !message.attachments?.length
  && !message.contextAttachments?.length
);

function noteFailure(step: string, error: unknown): void {
  console.warn(`[ade-web] cloud launch: ${step} failed`, error);
  const code = error instanceof CloudApiError ? error.code : null;
  forwardSignalToSentry("web.cloud_launch_step_failed", { step, code }, `cloud_launch_step_failed:${step}`, "info");
}

export function createCloudChatLaunches(deps: CloudChatLaunchHostDeps): {
  chatLaunch: LaunchBridge;
  /** Another account signed in, or this one signed out: nothing of it stays. */
  reset: () => void;
  dispose: () => void;
} {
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

  /* ---- What the page sees ---- */

  /** The launch belongs to the project it was sent from, to its repository, and to its own computer. */
  const matches = (record: HeldLaunch, pin: OpenProjectBinding | null | undefined): boolean => {
    if (!pin) return true;
    if (record.pin && pinKey(record.pin) === pinKey(pin)) return true;
    if (record.snapshot.cloud.binding?.key === pin.key) return true;
    return sameRepositoryNow(originOf(pin), record.snapshot.cloud.projectOrigin);
  };

  const served = (record: HeldLaunch): ChatLaunchSnapshot => structuredClone(record.snapshot);

  /** Messages the computer's own launch doesn't have: on the server until its chat exists, or in this tab. */
  const stillHere = (record: HeldLaunch): ChatLaunchQueuedMessage[] => [
    ...record.serverMessages.map((message): ChatLaunchQueuedMessage => ({
      ...toQueuedMessage({ text: message.text }, { id: message.messageId, createdAt: new Date(message.createdAt).toISOString() }),
      ...(message.state === "failed" ? { deliveryError: message.error?.trim() || "This message wasn't sent." } : {}),
    })),
    ...record.waiting.map((entry) => entry.message),
  ];

  const emit = (event: ChatLaunchEvent, record: HeldLaunch): void => {
    for (const entry of listeners) if (matches(record, entry.pin)) entry.listener(event);
  };

  const publish = (record: HeldLaunch): void => {
    const { snapshot } = record;
    if (held.get(snapshot.launchId) !== record) return;
    snapshot.sequence += 1;
    snapshot.updatedAt = nowIso();
    snapshot.queuedMessages = [...record.brainQueued, ...stillHere(record)];
    emit({ type: "launch-updated", launch: served(record) }, record);
    const finished = isChatLaunchTerminal(snapshot.phase) && !snapshot.queuedMessages.length && snapshot.cloud.computerLeft !== true;
    if (finished && !record.expiry) record.expiry = setTimeout(() => forget(record), DEFAULT_FINISHED_RETENTION_MS);
    if (!finished && record.expiry) {
      clearTimeout(record.expiry);
      record.expiry = null;
    }
  };

  const release = (record: HeldLaunch): void => {
    record.attempt = {};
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
      computerName: normalizeCloudMachineName(snapshot.laneName),
      server: null,
      attempt: {},
      starting: false,
      targetId: null,
      bindPass: null,
      clonedAt: null,
      chatReadyAt: null,
      sequenceBase: 0,
      brainSequence: -1,
      brainQueued: [],
      brainReadAt: 0,
      sizeReadAt: 0,
      goneSince: null,
      serverMessages: [],
      waiting: [],
      delivering: false,
      deleteTries: 0,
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

  const fail = (record: HeldLaunch, error: unknown): void => {
    const { snapshot } = record;
    const sentence = messageOf(error);
    setChatLaunchStage(snapshot, failingChatLaunchStage(snapshot), "failed", nowIso(), { error: sentence });
    snapshot.phase = "failed";
    snapshot.error = sentence;
    snapshot.endedAt = nowIso();
    if (error instanceof LaunchFailure) {
      if (error.refusal) snapshot.cloud.refusal = error.refusal;
      if (error.fix) snapshot.cloud.fix = error.fix;
    }
    publish(record);
  };

  /** The chat runs and its computer keeps no launch record any more, or this tab can't read it: every row is done. */
  const complete = (record: HeldLaunch): void => {
    const { snapshot } = record;
    for (const stage of snapshot.stages) {
      if (!isFinishedStage(stage)) setChatLaunchStage(snapshot, stage.id, "done", nowIso(), { error: null });
    }
    snapshot.phase = "completed";
    snapshot.error = null;
    snapshot.laneCreated = true;
    snapshot.sessionCreated = snapshot.kind !== "lane";
    snapshot.agentStarted = snapshot.kind !== "lane";
    snapshot.endedAt = nowIso();
    publish(record);
    deps.onComputersChanged?.();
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
    deps.onComputersChanged?.();
  };

  /* ---- Cancel, on the server ---- */

  type CancelAnswer = { result: "cancelled" | "kept" | "started" | "unreached" } | { result: "owed"; sentence: string };

  const cancelOnServer = async (record: HeldLaunch, deleteComputer: boolean): Promise<CancelAnswer & { endNote: string | null }> => {
    try {
      const answer = await cloud().cancelLaunch(record.snapshot.launchId, { deleteComputer });
      return { result: answer?.keptComputerId ? "kept" : "cancelled", endNote: answer?.endNote ?? null };
    } catch (error) {
      if (!(error instanceof CloudApiError) || error.status === 0) return { result: "unreached", endNote: null };
      if (error.code === CLOUD_COMPUTER_DELETE_OWED_CODE) return { result: "owed", sentence: error.message.trim() || CLOUD_LAUNCH_DELETE_OWED, endNote: null };
      if (error.status === 409 && error.code === "launch_started") return { result: "started", endNote: null };
      if (error.status === 429 || error.status >= 500) return { result: "unreached", endNote: null };
      // The server has no such launch (a refused start leaves none): nothing is left to delete.
      return { result: "cancelled", endNote: null };
    }
  };

  /** The cancelled launch's computer is still there: the server is asked once more. */
  const deleteLeft = async (record: HeldLaunch): Promise<void> => {
    const { attempt } = record;
    const answer = await cancelOnServer(record, true);
    if (!isCurrent(record, attempt) || record.snapshot.cloud.computerLeft !== true) return;
    if (answer.result === "owed" || answer.result === "unreached") {
      if (answer.result === "owed" && record.snapshot.error !== answer.sentence) {
        record.snapshot.error = answer.sentence;
        publish(record);
      }
      return;
    }
    record.snapshot.cloud.computerLeft = false;
    record.snapshot.error = null;
    publish(record);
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

  /* ---- Files ---- */

  const contentTypeOf = (file: AgentChatFileRef, filename: string, given?: string | null): string => {
    const dot = filename.lastIndexOf(".");
    return given?.trim() || (dot >= 0 ? CLOUD_LAUNCH_CONTENT_TYPES[filename.slice(dot).toLowerCase()] : undefined)
      || (file.type === "image" ? "image/png" : "application/octet-stream");
  };

  /** A file's bytes: the ones this window kept, else (an image) read back from the machine that has it. */
  const readFile = async (file: AgentChatFileRef, record: HeldLaunch, sources: AttachmentSources): Promise<{ bytes: Uint8Array<ArrayBuffer>; filename: string; contentType: string }> => {
    const source = sources && Object.hasOwn(sources, file.path) ? sources[file.path]! : null;
    if (source?.kind === "bytes") {
      return { bytes: base64ToBytes(source.data), filename: source.filename, contentType: contentTypeOf(file, source.filename, source.mimeType) };
    }
    if (file.path.startsWith(HELD_ATTACHMENT_PATH_PREFIX)) throw new Error(heldAttachmentGoneMessage(file.path));
    const pin: OpenProjectBinding | null = source?.kind === "remote"
      ? { kind: "remote", key: `remote:${source.targetId}:${source.projectId}`, targetId: source.targetId, projectId: source.projectId, rootPath: source.rootPath, runtimeName: "", displayName: "" }
      : record.pin;
    if (!pin) throw new Error("the machine it was attached on is not connected");
    const { dataUrl } = await deps.readImage(file.path, pin);
    const [, mimeType, base64, data] = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(dataUrl) ?? [];
    if (!data) throw new Error("its file couldn't be read");
    const filename = basenameCrossPlatform(file.path) || "file";
    return {
      bytes: base64 ? base64ToBytes(data) : new TextEncoder().encode(decodeURIComponent(data)),
      filename,
      contentType: contentTypeOf(file, filename, mimeType),
    };
  };

  /** The first message's files, each sent once: a Retry names the ones the server already has. */
  const uploadFiles = async (record: HeldLaunch, launch: NonNullable<HeldLaunch["launch"]>): Promise<CloudLaunchAttachment[]> => {
    const { launchId } = record.snapshot;
    const files = (launch.chat?.message.attachments ?? launch.attachments ?? []).filter((file) => file.type !== "image-url");
    const out: CloudLaunchAttachment[] = [];
    for (const [index, file] of files.entries()) {
      let sent = record.serverFiles.get(file.path);
      if (!sent) {
        const name = basenameCrossPlatform(file.path) || "a file";
        try {
          const { bytes, filename, contentType } = await readFile(file, record, record.sources);
          const { fileId, sizeBytes } = await cloud().uploadLaunchFile(launchId, `f${index}-${launchId.slice(0, 8)}`, bytes, contentType);
          sent = { fileId, name: filename, contentType, sizeBytes, ...(file.type === "file" && file.intent === "user_prompt" ? { intent: "user_prompt" as const } : {}) };
        } catch (error) {
          throw new LaunchFailure(`${BRAND.NAME} couldn't send ${name} to ${BRAND.CLOUD_NAME}: ${messageOf(error).replace(/\.$/, "")}. Retry to send it again.`);
        }
        record.serverFiles.set(file.path, sent);
      }
      out.push(sent);
    }
    return out;
  };

  /* ---- The start ---- */

  const requestOf = async (record: HeldLaunch, retry: boolean): Promise<CloudServerLaunchRequest> => {
    if (!record.launch) {
      const known = record.server?.request;
      if (!known) throw new LaunchFailure(`${BRAND.CLOUD_NAME} no longer has this launch. Cancel it and send again.`);
      return { ...known, ...(retry ? { retry: true } : {}) };
    }
    const files = await uploadFiles(record, record.launch);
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
          sent = true;
          const server = await cloud().startLaunch(request);
          if (!isCurrent(record, attempt)) break;
          record.starting = false;
          deps.onStarted?.();
          deps.onComputersChanged?.();
          take(record, server);
          poller.kick();
          void giveToServer(record);
          return;
        } catch (error) {
          failingSince ??= Date.now();
          const wait = error instanceof CloudApiError && error.status >= 500 && error.code !== "create_in_progress" ? SERVER_ERROR_WAIT_MS : CREATE_IN_PROGRESS_WAIT_MS;
          if (isCloudLaunchStartRetryable(error) && Date.now() - failingSince < wait) {
            await pause(CREATE_IN_PROGRESS_POLL_MS);
            continue;
          }
          if (error instanceof CloudApiError) {
            const { refusal, fix } = cloudLaunchRefusalOf(error);
            captureCloudComputerCreate({ outcome: "failed", ...classifyCloudCreateFailure(error) });
            throw new LaunchFailure(error.message, refusal, fix);
          }
          throw error;
        }
      }
      // Cancelled while the start was out: it may have landed after the cancel, so the server hears the cancel again.
      if (sent && record.snapshot.phase === "cancelled") {
        const answer = await cancelOnServer(record, false);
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
    cloudLaunchComputerWords(record.snapshot.cloud, cloudTier(cloudCatalogOf(cloudAccountNow()), record.snapshot.cloud.sizeId));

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
    if (server.instanceId && server.instanceId !== state.instanceId) {
      if (state.instanceId) {
        // A Retry began again on a new computer: nothing of the old one is kept.
        state.machineKey = null;
        state.binding = null;
        record.targetId = null;
        record.clonedAt = null;
        for (const id of ["join", "clone", ...CLOUD_LAUNCH_BRAIN_STAGE_IDS] as const) setChatLaunchStage(snapshot, id, "pending", nowIso());
      }
      state.instanceId = server.instanceId;
      changed = true;
      deps.onComputersChanged?.();
    }
    const shown = showCloudLaunchRecord(snapshot, server, { computerName: record.computerName, computer: computerWords(record) }, nowIso);
    changed ||= shown.changed;

    if (server.state === "cancelled") {
      close(record, { endNote: server.endNote, kept: Boolean(server.keptComputerId) });
      return true;
    }
    if (server.state === "failed") {
      const failure = new LaunchFailure(cloudLaunchFailureSentence(server));
      const agentBegan = server.stages.some((stage) => stage.id === "agent" && stage.status !== "pending");
      if (record.launch && moved) captureCloudComputerCreate({ outcome: "failed", reason: "start_failed" });
      if (!state.instanceId || !agentBegan) {
        fail(record, failure);
        return true;
      }
      // Its agent began: the computer's own launch is the one to hold, so Retry reaches the computer.
      const { attempt } = record;
      if (changed) publish(record);
      void bind(record).then(() => {
        if (isCurrent(record, attempt) && record.snapshot.phase === "running" && !record.snapshot.cloud.handedOff) fail(record, failure);
      });
      return true;
    }
    if (changed) publish(record);
    const onComputer = server.state === "joined" || server.state === "running" || server.state === "done";
    // A provider sign-in waits on a person: the time to find the launch starts again after it.
    if (!onComputer) {
      record.clonedAt = null;
      return moved;
    }
    if (record.launch?.kind === "chat" && server.sessionId && server.state !== "joined") record.chatReadyAt ??= Date.now();
    void bind(record);
    if (!isCloudLaunchCloned(server)) return true;
    record.clonedAt ??= Date.now();
    if (Date.now() - record.clonedAt > SERVER_LAUNCH_BIND_WAIT_MS && server.state !== "joined") {
      noteChatOpened(record, "timed_out");
      if (!record.launch || server.sessionId) complete(record);
      else fail(record, new LaunchFailure(`The new computer started the lane, but ${BRAND.NAME} can't find it there. Retry to look again.`));
    }
    return true;
  };

  /** One read of the server's record. A read that fails is read again; a launch the server doesn't have ends here. */
  const readServer = async (record: HeldLaunch): Promise<boolean> => {
    const { attempt } = record;
    try {
      const server = await cloud().launchStatus(record.snapshot.launchId);
      return isCurrent(record, attempt) ? take(record, server) : false;
    } catch (error) {
      if (!isCurrent(record, attempt)) return false;
      if (error instanceof CloudApiError && error.status === 404) {
        fail(record, new LaunchFailure(`${BRAND.CLOUD_NAME} no longer has this launch. Cancel it and send again.`));
        return true;
      }
      noteFailure("status", error);
      return false;
    }
  };

  /* ---- The hand-off to the computer ---- */

  /** One try to find the launch on its computer. Each step it finishes is kept, so the next try goes on from there. */
  const bindOnce = async (record: HeldLaunch, attempt: object): Promise<void> => {
    const { launchId } = record.snapshot;
    const state = record.snapshot.cloud;
    if (!state.machineKey) {
      const computer = (await deps.computers())?.find((entry) => entry.id === state.instanceId);
      if (!isCurrent(record, attempt)) return;
      state.machineKey = computer?.metadata?.ade_machine_key?.trim() || null;
      if (!state.machineKey) return;
    }
    if (!record.targetId) {
      // A launch from this tab is the person's own connect. One it only found never takes another computer's place.
      const targetId = await deps.connect(state.machineKey, { background: !record.launch });
      if (!isCurrent(record, attempt) || !targetId) return;
      record.targetId = targetId;
    }
    if (!record.server || !isCloudLaunchCloned(record.server)) return;
    if (!state.binding) {
      const binding = await deps.projectOn(record.targetId, state.projectOrigin);
      if (!isCurrent(record, attempt) || !binding) return;
      state.binding = binding;
      publish(record);
    }
    // The card shows the server's sign-in link while the launch waits on it.
    if (record.server.state === "waiting_for_sign_in") return;
    const brain = await deps.brain.get({ launchId }, state.binding);
    if (!isCurrent(record, attempt)) return;
    if (brain?.launchId === launchId) handOff(record, brain);
    else if (record.server.state === "done" || record.server.sessionId) complete(record);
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

  const adopt = (record: HeldLaunch, brain: ChatLaunchSnapshot): void => {
    record.brainSequence = brain.sequence;
    record.brainQueued = brain.queuedMessages;
    record.snapshot = adoptBrainLaunchSnapshot(record.snapshot, brain, { sequenceBase: record.sequenceBase, stillHere: stillHere(record) });
    record.computerName = normalizeCloudMachineName(brain.laneName || record.computerName);
    const state = record.snapshot.cloud;
    const computer = record.snapshot.stages.find((stage) => stage.id === "computer");
    if (state.sizeNote && computer) computer.detail = computerWords(record) ?? computer.detail;
    // Setup moved the computer up: its new size comes from the server, asked at most once a minute.
    const movedUp = brain.stages.find((stage) => stage.id === "environment")?.detail === cloudAutoSizeSentence("setup_memory");
    if (movedUp && state.sizeId !== CLOUD_AUTO_SIZE.to && Date.now() - record.sizeReadAt > 60_000) {
      record.sizeReadAt = Date.now();
      void readSize(record);
    }
    if (brain.phase === "completed") deps.onComputersChanged?.();
  };

  const readSize = async (record: HeldLaunch): Promise<void> => {
    try {
      const server = await cloud().launchStatus(record.snapshot.launchId);
      if (held.get(record.snapshot.launchId) !== record || !takeCloudLaunchSize(record.snapshot, server)) return;
      const computer = record.snapshot.stages.find((stage) => stage.id === "computer");
      if (computer) computer.detail = computerWords(record) ?? computer.detail;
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
    const moved = brain.sequence !== record.brainSequence || record.snapshot.phase !== brain.phase;
    if (moved) {
      adopt(record, brain);
      publish(record);
    }
    void deliver(record);
    return moved;
  };

  const follow = (record: HeldLaunch): void => {
    const { binding } = record.snapshot.cloud;
    if (!binding) return;
    record.unfollow?.();
    record.unfollow = deps.brain.onEvent(
      (event) => {
        if (event.type !== "launch-updated" || event.launch.launchId !== record.snapshot.launchId) return;
        if (held.get(event.launch.launchId) === record) takeBrain(record, event.launch);
      },
      binding,
      () => void readBrain(record),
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
   * the server says how the launch ended, or that its computer is gone.
   */
  const readHandedOff = async (record: HeldLaunch): Promise<boolean> => {
    if (Date.now() - record.brainReadAt < BRAIN_READ_MS) return false;
    const { attempt } = record;
    const read = await readBrain(record);
    if (read !== "unread" || !isCurrent(record, attempt)) {
      record.goneSince = null;
      return read === "moved";
    }
    const computers = await deps.computers();
    if (!isCurrent(record, attempt)) return false;
    if (computers && !computers.some((entry) => entry.id === record.snapshot.cloud.instanceId)) {
      // One list can miss a computer that is there; two, a minute apart, can't.
      record.goneSince ??= Date.now();
      if (Date.now() - record.goneSince < COMPUTER_GONE_CHECK_MS) return false;
      record.snapshot.cloud.computerGone = true;
      fail(record, new LaunchFailure(COMPUTER_DELETED_SENTENCE));
      return true;
    }
    if (computers) record.goneSince = null;
    try {
      const server = await cloud().launchStatus(record.snapshot.launchId);
      if (!isCurrent(record, attempt)) return false;
      record.server = server;
      if (server.state === "cancelled") close(record, { endNote: server.endNote, kept: Boolean(server.keptComputerId) });
      else if (server.state === "done" || server.sessionId) complete(record);
      else return false;
      return true;
    } catch (error) {
      noteFailure("status", error);
      return false;
    }
  };

  /* ---- Messages typed before the chat exists ---- */

  const readMessages = async (record: HeldLaunch): Promise<boolean> => {
    const { attempt } = record;
    try {
      const { messages } = await cloud().launchMessages(record.snapshot.launchId);
      if (!isCurrent(record, attempt)) return false;
      // Row 1 is the message the launch started with. A delivered one is in the thread; "Cancelled." is one the person took back.
      const next = messages.filter((message) => message.seq > 1 && message.state !== "delivered" && message.error !== "Cancelled.");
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
        const message = record.waiting[0]?.message;
        if (!message || !isPlainMessage(message)) return;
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
        try {
          const attachments = await stageFiles(record, message.attachments, entry.sources, binding);
          const brain = await deps.brain.queueMessage({
            launchId: record.snapshot.launchId,
            text: message.text,
            ...(message.displayText ? { displayText: message.displayText } : {}),
            ...(attachments?.length ? { attachments } : {}),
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
          if (message.deliveryError !== messageOf(error)) {
            message.deliveryError = messageOf(error);
            publish(record);
          }
          return;
        }
      }
    } finally {
      record.delivering = false;
    }
  };

  const stageFiles = async (
    record: HeldLaunch,
    attachments: AgentChatFileRef[] | undefined,
    sources: AttachmentSources,
    binding: RemoteBinding,
  ): Promise<AgentChatFileRef[] | undefined> => attachments && await Promise.all(attachments.map(async (file) => (
    file.type === "image-url" ? file : { ...file, path: (await deps.stageFile(await readFile(file, record, sources), binding)).path }
  )));

  /* ---- One poll for every launch ---- */

  const needsRead = (record: HeldLaunch): boolean => {
    if (record.starting) return false;
    if (record.snapshot.phase === "running" || record.snapshot.phase === "awaiting-client") return true;
    return record.serverMessages.some(isServerWaiting) || (record.snapshot.cloud.handedOff && record.waiting.length > 0);
  };

  const readOne = async (record: HeldLaunch): Promise<boolean> => {
    let changed = false;
    if (record.snapshot.phase === "running" || record.snapshot.phase === "awaiting-client") {
      changed = record.snapshot.cloud.handedOff ? await readHandedOff(record) : await readServer(record);
    }
    if (record.serverMessages.some(isServerWaiting)) changed = (await readMessages(record)) || changed;
    void deliver(record);
    return changed;
  };

  const poller = createBackoffPoller({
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

  /** A launch from the server's record alone: after a reload, or one another device started. */
  const foundSnapshot = (server: CloudLaunchRecord): CloudChatLaunchSnapshot | null => {
    const { request, laneId } = server;
    const projectOrigin = normalizeGitRemoteIdentity(server.projectOrigin);
    if (!request || !laneId || !projectOrigin) return null;
    const app = (request.launch && typeof request.launch === "object" ? request.launch : {}) as Partial<ChatLaunchArgs>;
    // A CLI session is started by the window that launched it.
    if (app.kind === "cli") return null;
    const kind = server.kind === "chat" ? "chat" as const : "lane" as const;
    const facts = request.chat;
    const prompt = facts?.prompt ?? app.prompt ?? "";
    const attachments: AgentChatFileRef[] = [
      ...(app.chat?.message?.attachments ?? app.attachments ?? []),
      ...(facts?.attachments ?? []).map((file) => ({ type: "file" as const, path: file.name })),
    ];
    const snapshot = createChatLaunchSnapshot({
      launch: {
        ...app,
        kind,
        mode: app.mode ?? "foreground",
        launchId: server.launchId,
        prompt,
        modelId: facts?.modelId ?? app.modelId ?? null,
        attachments,
        ...(kind === "chat" && facts
          ? {
            chat: {
              create: app.chat?.create ?? {
                provider: facts.provider,
                model: facts.modelId,
                modelId: facts.modelId,
                ...(facts.effort ? { reasoningEffort: facts.effort } : {}),
                ...(facts.fast ? { fastMode: true } : {}),
              } as NonNullable<ChatLaunchArgs["chat"]>["create"],
              message: { ...app.chat?.message, text: prompt, attachments },
            },
          }
          : {}),
      },
      laneId,
      laneName: server.laneName ?? request.lane.name,
      includeCloud: true,
      includeFetch: true,
      includeEnvironment: true,
      nowIso: new Date(server.createdAt).toISOString(),
    });
    return {
      ...snapshot,
      sequence: FOUND_SEQUENCE,
      cloud: {
        sizeId: server.sizeId ?? request.sizeId,
        ...(request.sizeChoice ? { sizeChoice: request.sizeChoice } : {}),
        ...(server.os ? { os: server.os } : {}),
        projectOrigin,
        instanceId: null,
        machineKey: null,
        binding: null,
        handedOff: false,
      },
    };
  };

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
      .finally(() => { activeRead = null; });
    return activeRead;
  };

  /** Holds the account's launches of this project that this tab doesn't know, and sees which failed ones go on. */
  const findActive = async (pin: OpenProjectBinding | null | undefined): Promise<void> => {
    const startEpoch = epoch;
    const rows = await activeRows();
    for (const row of rows) {
      if (row.kind !== "chat" && row.kind !== "lane") continue;
      if (row.state !== "failed" && !(row.state === "running" || CLOUD_LAUNCH_IN_PROGRESS.has(row.state))) continue;
      if (pin && !sameRepositoryNow(originOf(pin), normalizeGitRemoteIdentity(row.projectOrigin))) continue;
      const known = held.get(row.launchId);
      // Retried on another device: this tab's failed card follows it again.
      const goesOn = known && known.snapshot.phase === "failed" && !known.starting && row.state !== "failed" && known.server?.updatedAt !== row.updatedAt;
      if (known && !goesOn) continue;
      const server = await cloud().launchStatus(row.launchId);
      if (epoch !== startEpoch) return;
      if (known) {
        if (known.snapshot.phase !== "failed" || known.snapshot.cloud.handedOff) continue;
        beginAgain(known);
        take(known, server);
        continue;
      }
      if (held.has(row.launchId)) continue;
      const snapshot = foundSnapshot(server);
      if (!snapshot) continue;
      const record = hold(snapshot, { launch: null, sources: null, pin: null });
      take(record, server);
      // These rows ended before this tab looked, so it has no times for them.
      for (const stage of record.snapshot.stages) if (isFinishedStage(stage)) stage.startedAt = stage.endedAt = null;
      publish(record);
      if (snapshot.kind === "chat") await readMessages(record);
    }
    poller.kick();
  };

  const beginAgain = (record: HeldLaunch): void => {
    const { snapshot } = record;
    record.attempt = {};
    record.clonedAt = null;
    record.goneSince = null;
    for (const stage of snapshot.stages) if (stage.status === "failed") setChatLaunchStage(snapshot, stage.id, "pending", nowIso());
    snapshot.phase = "running";
    snapshot.error = null;
    snapshot.startedAt = nowIso();
    snapshot.endedAt = null;
    delete snapshot.cloud.refusal;
    delete snapshot.cloud.fix;
    delete snapshot.cloud.endNote;
  };

  /* ---- The bridge ---- */

  const alreadyStarted = (record: HeldLaunch): Error => new AdeExpectedError(chatLaunchAlreadyStartedMessage(record.snapshot.kind), "user");

  const chatLaunch: LaunchBridge = {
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
        ...(rest.chat ? { chat: { ...rest.chat, create: withoutMachineIds(rest.chat.create) } } : {}),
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
        cloud: {
          sizeId: target.sizeId,
          ...(target.sizeChoice ? { sizeChoice: target.sizeChoice } : {}),
          ...(target.os ? { os: target.os } : {}),
          projectOrigin: normalizeGitRemoteIdentity(originUrl)!,
          instanceId: null,
          machineKey: null,
          binding: null,
          handedOff: false,
        },
      }, { launch, sources: attachmentSources, pin });
      setChatLaunchStage(record.snapshot, "computer", "running", nowIso(), { detail: computerWords(record) });
      publish(record);
      void sendStart(record, false);
      return served(record);
    },

    get: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      return record ? served(record) : await deps.brain.get(args, pin);
    },

    list: async (pin: OpenProjectBinding) => {
      const found = Promise.race([
        findActive(pin).catch((error: unknown) => noteFailure("list", error)),
        pause(FIND_ACTIVE_WAIT_MS),
      ]);
      const [onMachine] = await Promise.all([deps.brain.list(pin), found]);
      return [
        // The computer's own copy of a launch held here has no cloud rows.
        ...onMachine.filter((launch) => !held.has(launch.launchId)),
        ...[...held.values()].filter((record) => matches(record, pin)).map(served),
      ];
    },

    cancel: async (args: ChatLaunchCancelArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.cancel(args, pin);
      const { snapshot } = record;
      const state = snapshot.cloud;
      if (snapshot.phase === "cancelled") {
        if (state.computerLeft) await deleteLeft(record);
        return served(record);
      }
      if (snapshot.agentStarted || snapshot.phase === "completed") throw alreadyStarted(record);
      const deleteComputer = args.deleteComputer === true;
      const onBrain = state.handedOff && state.computerGone !== true;
      // The brain refuses once its agent runs; then nothing is deleted.
      if (onBrain && !(await deps.brain.cancel({ launchId: args.launchId }, state.binding!))) throw alreadyStarted(record);
      const answer = await cancelOnServer(record, deleteComputer);
      if (!onBrain && state.computerGone !== true) {
        if (answer.result === "started") throw alreadyStarted(record);
        if (answer.result === "unreached") throw new Error(`${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} to cancel this launch. Try again in a moment.`);
      }
      close(record, {
        endNote: answer.endNote,
        kept: answer.result === "kept" || (onBrain && answer.result === "started"),
        owed: answer.result === "owed" ? answer.sentence : null,
      });
      return served(record);
    },

    retry: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.retry(args, pin);
      const state = record.snapshot.cloud;
      if (state.computerGone) throw new AdeExpectedError(COMPUTER_DELETED_SENTENCE, "user");
      if (state.handedOff) {
        const brain = await deps.brain.retry({ launchId: args.launchId }, state.binding!);
        if (brain) takeBrain(record, brain);
        poller.kick();
        return served(record);
      }
      if (record.snapshot.phase !== "failed" || record.starting) return served(record);
      beginAgain(record);
      publish(record);
      void sendStart(record, true);
      return served(record);
    },

    startNow: async (args: ChatLaunchIdArgs, pin: OpenProjectBinding) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.startNow(args, pin);
      // Before the hand-off there is no environment to skip yet.
      if (!record.snapshot.cloud.handedOff) return served(record);
      const brain = await deps.brain.startNow({ launchId: args.launchId }, record.snapshot.cloud.binding!);
      if (brain) takeBrain(record, brain);
      poller.kick();
      return served(record);
    },

    queueMessage: async (args: ChatLaunchQueueMessageArgs, pin: OpenProjectBinding, attachmentSources?: AttachmentSources) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.queueMessage(args, pin);
      const text = String(args.text ?? "");
      if (!text.trim() && !args.attachments?.length && !args.contextAttachments?.length) throw new Error("A queued message needs text or an attachment.");
      if (record.snapshot.phase === "cancelled") throw new Error("This launch was cancelled.");
      if (record.snapshot.kind === "lane") throw new Error("This lane starts no chat, so it can't take messages.");
      const id = args.clientSendId?.trim() || crypto.randomUUID();
      // The server keeps words for a chat that doesn't exist yet, so they are sent with this tab closed too.
      if (isPlainMessage({ ...args, text }) && !record.waiting.length && !record.starting && !record.snapshot.cloud.handedOff && record.snapshot.phase === "running") {
        const { attempt } = record;
        try {
          const message = await cloud().addLaunchMessage(args.launchId, { messageId: id, text });
          if (isCurrent(record, attempt)) keptByServer(record, message);
          return served(record);
        } catch (error) {
          // The chat is there already, or the server didn't answer: the message waits here and goes to the computer.
          if (error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.code !== "chat_ready" && error.code !== "launch_closed" && error.status !== 404) throw error;
        }
      }
      if (record.waiting.length >= MAX_QUEUED_MESSAGES) throw new Error(`At most ${MAX_QUEUED_MESSAGES} messages can wait for the lane.`);
      record.waiting.push({ message: toQueuedMessage({ ...args, text }, { id, createdAt: nowIso() }), sources: attachmentSources });
      for (const entry of record.waiting) delete entry.message.deliveryError;
      publish(record);
      await deliver(record);
      return served(record);
    },

    completeClient: async (args, pin) => {
      const record = held.get(args.launchId);
      if (!record) return await deps.brain.completeClient(args, pin);
      if (record.snapshot.kind !== "cli" || !record.snapshot.cloud.handedOff) return served(record);
      const brain = await deps.brain.completeClient(args, record.snapshot.cloud.binding!);
      if (brain) takeBrain(record, brain);
      return served(record);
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
    reset,
    dispose: () => {
      poller.stop();
      listeners.clear();
      reset();
    },
  };
}

/** A provider account, a saved preset and a key live on one machine: a new computer can't look them up. */
function withoutMachineIds(create: NonNullable<ChatLaunchArgs["chat"]>["create"]): NonNullable<ChatLaunchArgs["chat"]>["create"] {
  const { instanceId: _instanceId, presetId: _presetId, presetSnapshot: _presetSnapshot, credentialId: _credentialId, ...rest } = create as typeof create & Record<"instanceId" | "presetId" | "presetSnapshot" | "credentialId", unknown>;
  return rest as typeof create;
}
