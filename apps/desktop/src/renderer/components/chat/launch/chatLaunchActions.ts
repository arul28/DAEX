import type { AgentChatContextAttachment, AgentChatFileRef, ChatLaunchSnapshot, ChatLaunchStage, OpenProjectBinding } from "../../../../shared/types";
import {
  appendOptimisticQueuedMessage,
  applyChatLaunchSnapshot,
  chatLaunchStore,
  forgetChatLaunchLocalRecord,
  getChatLaunchEntry,
  getChatLaunchLocalRecord,
  markChatLaunchStartFailed,
  noteChatLaunchCancelHere,
  dismissChatLaunches,
  noteChatLaunchPromptRestored,
  recordChatLaunchAcceptedHeldPaths,
  removeChatLaunch,
  removeChatLaunchQueuedAttachmentOwners,
  removeOptimisticQueuedMessage,
  registerChatLaunchLocalRecord,
  resetChatLaunchStartFailure,
  setChatLaunchCopyStep,
  setChatLaunchQueuedAttachmentOwners,
  setChatLaunchWakeWait,
  transferChatLaunchQueuedAttachmentOwners,
} from "../../../state/chatLaunchStore";
import {
  isUnavailableOnConnectedHostMessage,
  isUnknownAdeActionMessage,
  isUnsupportedAdeActionError,
  parseCodedErrorMessage,
} from "../../../../shared/codedError";
import { isChatLaunchAlreadyStartedMessage, toQueuedMessage } from "../../../../shared/chatLaunch";
import { remoteProjectBindingKey } from "../../../../shared/projectIdentity";
import type { RemoteRuntimeTarget } from "../../../../shared/types/remoteRuntime";
import type { CopyOpenTarget } from "../../projects/projectCopies";
import { afterFailedTry, cancelCopyJob, runCopyJob } from "../../projects/projectCopyJobs";
import { newClientSendId } from "../../../../shared/adeCloud/chatQueue";
import { showToast } from "../../app/toast/toastStore";
import { forgetCloudLaneComputer } from "../../../state/adeCloudLaneIndex";
import { cloudAccountNow } from "../../../state/cloudAccountStore";
import { extractError } from "../../../lib/format";
import {
  announceChatLaunchClosed,
  consumeChatLaunchDraftRestore,
  queueChatLaunchDraftRestore,
  type ChatLaunchClosedNotice,
  type ChatLaunchDraftRestoreRequest,
} from "./chatLaunchDraftRestore";
import { dropCopyDraft } from "./keptCopyDraft";
import { requireChatPin } from "../chatMachinePin";
import { CLOUD_COMPUTER_SLEEPING_CODE } from "../../../../../../account-directory/src/cloud/contract";
import { CLOUD_WAKE_WAIT_MS } from "../../../../shared/adeCloud";
import { CLOUD_COMPUTER_SIGNED_OUT_CONNECT } from "../../../../shared/cloudMac";
import { BRAND } from "../../../../shared/brand";
import type { ChatLaunchCopyFirst, ChatLaunchLocalRecord } from "../../../state/chatLaunchStore";
import { resolveCloudLaunchAttachmentSources } from "./cloudLaunchAttachmentSources";
import { attachmentMachine } from "../draftAttachmentSources";
import { keepUpstreamMessage } from "../../upstream/upstreamMessages";

/**
 * Every button a launch surface offers (thread card, slide-out, sidebar) goes
 * through here, so each action behaves identically wherever it is pressed and
 * always targets the machine that owns the launch.
 */

function pinFor(launchId: string): OpenProjectBinding | null {
  return getChatLaunchEntry(launchId)?.binding ?? getChatLaunchLocalRecord(launchId)?.pin ?? null;
}

function applyResult(launchId: string, snapshot: ChatLaunchSnapshot | null | undefined): void {
  if (!snapshot || snapshot.launchId !== launchId) return;
  applyChatLaunchSnapshot(pinFor(launchId), snapshot);
}

/** Codes a runtime (or the web client's command layer) uses for "I don't serve that action". */
const UNSUPPORTED_ACTION_CODES = new Set(["unsupported_action", "unknown_action"]);

/**
 * True when a runtime rejected `chat.startLaunch` because it predates it (an
 * older paired machine). The launching composer then runs its own legacy
 * create-lane chain for that one launch instead of showing a failed card.
 *
 * Only "the action does not exist" counts: a brain's coded
 * `action_not_callable` / `action_not_exposed` (behind the runtime RPC
 * wrapper), a JSON-RPC `Unknown ADE action`, or the web client finding no
 * command descriptor. Any other rejection is a real failure of a launch the
 * host does support, and shows on the card.
 */
export function isChatLaunchUnsupportedError(error: unknown): boolean {
  if (isUnsupportedAdeActionError(error)) return true;
  const parsed = parseCodedErrorMessage(error);
  if (parsed.code && UNSUPPORTED_ACTION_CODES.has(parsed.code)) return true;
  return isUnknownAdeActionMessage(parsed.message) || isUnavailableOnConnectedHostMessage(parsed.message);
}

export type StartChatLaunchOutcome = "started" | "failed" | "unsupported";

/** The computer refused the start because it is going to sleep (`computer_sleeping`): nothing was made there. */
function refusedForSleep(error: unknown): boolean {
  return parseCodedErrorMessage(error).code === CLOUD_COMPUTER_SLEEPING_CODE;
}

const SLEEPING_LAUNCH_RETRY_MS = 4_000;
/**
 * How long a start refused for the sleep keeps trying. A Linux computer wakes
 * in seconds once it slept; a DAEX Cloud Mac first saves its drive and ends its
 * session, then starts a new one ("in a minute or two"), so the wait covers that.
 */
const SLEEPING_LAUNCH_WAIT_MS = Math.max(CLOUD_WAKE_WAIT_MS, 5 * 60_000);

/**
 * A start a DAEX Cloud computer refused because it is going to sleep: wait for
 * the sleep (on a Mac, the stop) to end and the computer to wake through the
 * account, which the reconnect asks for, then send the same start again,
 * until it lands or `SLEEPING_LAUNCH_WAIT_MS` runs out. The wake does not stop
 * the sleep that is under way: the server sleeps the computer, and the start
 * lands after its wake. Out of time, the launch fails with a sentence that says
 * so, and its card keeps Retry. The launch id is the same in every start,
 * and the computer answers a start whose launch it already holds with that
 * launch (`chatLaunchService.start`): a start that did land, a Retry, or
 * another window's start never makes a second chat or lane.
 */
async function startAfterCloudWake(
  launchId: string,
  record: ChatLaunchLocalRecord,
  api: NonNullable<typeof window.ade.chatLaunch>,
  firstError: unknown,
): Promise<ChatLaunchSnapshot> {
  // Loaded on use: a static import closes an import cycle through the saved chats.
  const [{ isCloudPin, cloudConnectionMachineKey }, { projectPinOnMachine }] = await Promise.all([
    import("../../../state/cloudSavedChats"),
    import("../../../lib/machineConnect"),
  ]);
  const pin = record.pin;
  const machineKey = isCloudPin(pin) ? cloudConnectionMachineKey(pin.targetId) : null;
  if (!isCloudPin(pin) || !machineKey) throw firstError;
  const name = pin.runtimeName || BRAND.CLOUD_NAME;
  showToast({ title: `Waking ${name}…`, message: "It was going to sleep. The launch starts once it is awake. Cancel the launch to stop waiting.", tone: "info" });
  // The card says so too, and its Cancel stops this wait (`cancelChatLaunch`).
  setChatLaunchWakeWait(launchId, `Waking ${name}…`);
  const cancelled = (): boolean => {
    const entry = getChatLaunchEntry(launchId);
    return !entry || entry.snapshot.phase === "cancelled";
  };
  const deadline = Date.now() + SLEEPING_LAUNCH_WAIT_MS;
  let lastError = firstError;
  try {
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SLEEPING_LAUNCH_RETRY_MS));
      if (cancelled()) throw new Error("The launch was cancelled.");
      let woken: OpenProjectBinding | null;
      try {
        woken = (await projectPinOnMachine(machineKey, { projectId: pin.projectId, rootPath: pin.rootPath, originUrl: pin.gitOriginUrl ?? null })).pin;
      } catch (error) {
        // Signed out: it can't answer until the person signs it in again.
        if (error instanceof Error && error.message === CLOUD_COMPUTER_SIGNED_OUT_CONNECT) throw error;
        // Still going to sleep, or waking: the link is closed meanwhile.
        lastError = error;
        continue;
      }
      if (!woken) throw firstError;
      // Cancelled while the computer woke: nothing goes to it.
      if (cancelled()) throw new Error("The launch was cancelled.");
      let started: ChatLaunchSnapshot;
      try {
        started = await api.start(record.args, woken);
      } catch (error) {
        // A start that failed may still have landed (a timeout): a cancel meanwhile goes to the woken computer too.
        if (cancelled()) await api.cancel({ launchId }, woken).catch(() => undefined);
        if (!refusedForSleep(error)) throw error;
        lastError = error;
        continue;
      }
      // Cancelled while the start was out: the card's cancel went to the sleeping computer,
      // so the woken one, which took the start, gets it now (the same launch id).
      if (cancelled()) {
        await api.cancel({ launchId }, woken).catch(() => undefined);
        throw new Error("The launch was cancelled.");
      }
      return started;
    }
  } finally {
    setChatLaunchWakeWait(launchId, null);
  }
  const reason = lastError instanceof Error && lastError.message && !refusedForSleep(lastError) ? ` (${lastError.message})` : "";
  throw new Error(`${name} went to sleep before this launch could start, and it is not awake yet${reason}. Nothing was started. Retry once it is awake.`);
}

/** Launches still resolving renderer-side cloud attachments before `api.start` has been sent. */
const pendingPreStartLaunches = new Set<string>();
/** Launches cancelled locally while `resolveCloudLaunchAttachmentSources` was still running. */
const cancelledBeforeStartLaunches = new Set<string>();

/** The copy step's one line, in the words of its state ("Copying acme-web to Studio Mac..."). */
export function copyStepText(copy: ChatLaunchCopyFirst, done = false): string {
  const { displayName, machine } = copy.job;
  const where = machine.targetId ? machine.name : "this computer";
  if (copy.found) return done ? `Using ${displayName} on ${where}` : `Opening ${displayName} on ${where}...`;
  return done ? `Copied ${displayName} to ${where}` : `Copying ${displayName} to ${where}...`;
}

/** The copy step as the card shows it from its first frame. */
export function firstCopyStage(copy: ChatLaunchCopyFirst): ChatLaunchStage {
  return {
    id: "clone",
    status: "running",
    startedAt: new Date().toISOString(),
    endedAt: null,
    percent: null,
    detail: copyStepText(copy),
    error: null,
  };
}

/** The address of a project that was just copied to a connected computer. */
export function remoteCopyBinding(
  target: RemoteRuntimeTarget,
  copy: Extract<CopyOpenTarget, { kind: "remote" }>,
  originUrl: string,
): OpenProjectBinding {
  return {
    kind: "remote",
    key: remoteProjectBindingKey(target.id, copy.projectId),
    targetId: target.id,
    runtimeName: target.name?.trim() || target.hostname || target.id,
    transport: target.transport ?? "ssh",
    ...(target.hostname ? { hostname: target.hostname } : {}),
    projectId: copy.projectId,
    rootPath: copy.rootPath,
    displayName: copy.displayName,
    gitOriginUrl: originUrl,
  };
}

/**
 * Copies the project to the launch's computer first, as the card's first step,
 * then hands the launch over: its record and entry go on with that computer's
 * address, and `start` carries the finished step so the host's card keeps it.
 * Null when the launch was cancelled meanwhile.
 */
async function copyProjectFirst(
  launchId: string,
  record: ChatLaunchLocalRecord,
  copy: ChatLaunchCopyFirst,
): Promise<ChatLaunchLocalRecord | null> {
  const cancelled = () => cancelledBeforeStartLaunches.has(launchId) || !getChatLaunchEntry(launchId);
  const started = setChatLaunchCopyStep(launchId, { status: "running", detail: copyStepText(copy) });
  const target = await runCopyJob(copy.job);
  if (cancelled()) return null;
  const next = await copy.finish(target);
  if (cancelled()) return null;
  const step = setChatLaunchCopyStep(launchId, { status: "done", detail: copyStepText(copy, true), binding: next.binding });
  const moved: ChatLaunchLocalRecord = {
    ...record,
    pin: next.binding,
    cli: next.cli,
    copyFirst: null,
    args: {
      ...next.args,
      ...(step ? { priorStages: [step] } : {}),
      ...(started?.startedAt ? { setupStartedAt: started.startedAt } : {}),
    },
  };
  registerChatLaunchLocalRecord(launchId, moved);
  return moved;
}

/**
 * Send (or re-send) this window's `start` for a launch it registered. Never
 * awaited by the launching composer: the UI has already moved on. With
 * `onUnsupported`, a runtime that does not know the action drops the launch
 * (card and sidebar row) and hands it back to the caller instead of failing.
 */
export function startChatLaunch(
  launchId: string,
  options: { onUnsupported?: (() => void) | null } = {},
): Promise<StartChatLaunchOutcome> {
  const record = getChatLaunchLocalRecord(launchId);
  if (!record) return Promise.resolve("failed");
  cancelledBeforeStartLaunches.delete(launchId);
  const api = window.ade?.chatLaunch;
  const fail = (error: unknown): StartChatLaunchOutcome => {
    pendingPreStartLaunches.delete(launchId);
    if (cancelledBeforeStartLaunches.delete(launchId)) return "failed";
    if (options.onUnsupported && (!api || isChatLaunchUnsupportedError(error))) {
      const entry = getChatLaunchEntry(launchId) ?? null;
      removeChatLaunch(launchId);
      forgetChatLaunchLocalRecord(launchId);
      if (entry) announceChatLaunchClosed(closedNoticeFor(entry));
      options.onUnsupported();
      return "unsupported";
    }
    // The project was copied there first, so there is no older path to fall back to.
    const outdated = !record.args.cloud && record.args.priorStages?.length && isChatLaunchUnsupportedError(error);
    markChatLaunchStartFailed(launchId, outdated
      ? new Error(`Update ${BRAND.NAME} on ${record.pin?.kind === "remote" ? record.pin.runtimeName : "that computer"}, then retry.`)
      : error);
    return "failed";
  };
  if (!api) return Promise.resolve(fail(new Error("New-lane launches are not available in this window.")));
  const copy = record.copyFirst;
  if (copy) {
    pendingPreStartLaunches.add(launchId);
    return copyProjectFirst(launchId, record, copy).then(
      (moved): StartChatLaunchOutcome | Promise<StartChatLaunchOutcome> => {
        pendingPreStartLaunches.delete(launchId);
        if (!moved) {
          cancelledBeforeStartLaunches.delete(launchId);
          return "failed";
        }
        return startChatLaunch(launchId, options);
      },
      (error: unknown): StartChatLaunchOutcome => {
        pendingPreStartLaunches.delete(launchId);
        // The plan this try used is spent: Retry asks the computer again, and
        // goes only to the folder agreed to, or to the one this failure names.
        copy.job = afterFailedTry(copy.job, error);
        if (copy.job.destination) copy.found = copy.job.destination.placement !== "clone";
        if (!cancelledBeforeStartLaunches.delete(launchId)) {
          setChatLaunchCopyStep(launchId, { status: "failed", error: extractError(error) });
        }
        return "failed";
      },
    );
  }
  let request: Promise<ChatLaunchSnapshot | null>;
  try {
    const pin = requireChatPin(record.pin);
    const cloudAttachments = record.args.cloud
      ? [
        ...(record.args.attachments ?? []),
        ...(record.args.chat?.message?.attachments ?? []),
      ]
      : [];
    if (cloudAttachments.length > 0) {
      pendingPreStartLaunches.add(launchId);
      request = resolveCloudLaunchAttachmentSources(cloudAttachments, record.attachmentOwner ?? null).then((attachmentSources) => {
        pendingPreStartLaunches.delete(launchId);
        const current = getChatLaunchEntry(launchId);
        if (cancelledBeforeStartLaunches.delete(launchId) || !current || current.snapshot.phase === "cancelled") {
          return null;
        }
        return attachmentSources ? api.start(record.args, pin, attachmentSources) : api.start(record.args, pin);
      });
    } else {
      request = api.start(record.args, pin);
    }
  } catch (error) {
    return Promise.resolve(fail(error));
  }
  return Promise.resolve(request)
    // Refused by a computer going to sleep: the launch waits for its wake, it does not fail.
    .catch((error: unknown) => (refusedForSleep(error) ? startAfterCloudWake(launchId, record, api, error) : Promise.reject(error)))
    .then(
      (snapshot): StartChatLaunchOutcome => {
        if (!snapshot) return "failed";
        applyResult(launchId, snapshot);
        return "started";
      },
      fail,
    );
}

export async function retryChatLaunch(launchId: string): Promise<void> {
  const entry = getChatLaunchEntry(launchId);
  if (!entry) return;
  if (entry.startError != null && !entry.hostSeen) {
    resetChatLaunchStartFailure(launchId);
    await startChatLaunch(launchId);
    return;
  }
  applyResult(launchId, await window.ade.chatLaunch.retry({ launchId }, requireChatPin(pinFor(launchId))));
}

/** Start the agent now; also "Start anyway" after an environment failure. */
export async function startChatLaunchNow(launchId: string): Promise<void> {
  applyResult(launchId, await window.ade.chatLaunch.startNow({ launchId }, requireChatPin(pinFor(launchId))));
}

function launchOriginScope(
  launchId: string,
  entry: { bindingKey: string; binding: OpenProjectBinding | null },
): { bindingKey: string | null; projectRoot: string | null } {
  const localRecord = getChatLaunchLocalRecord(launchId);
  return {
    bindingKey: localRecord?.originBindingKey ?? (entry.bindingKey || null),
    projectRoot: localRecord?.originProjectRoot ?? entry.binding?.rootPath ?? null,
  };
}

function closedNoticeFor(entry: {
  snapshot: ChatLaunchSnapshot;
  bindingKey: string;
  binding: OpenProjectBinding | null;
}): ChatLaunchClosedNotice {
  const scope = launchOriginScope(entry.snapshot.launchId, entry);
  return {
    launchId: entry.snapshot.launchId,
    sessionId: entry.snapshot.sessionId,
    kind: entry.snapshot.kind,
    bindingKey: scope.bindingKey,
    projectRoot: scope.projectRoot,
  };
}

function restoreRequestFor(
  launchId: string,
  entry: { snapshot: ChatLaunchSnapshot; bindingKey: string; binding: OpenProjectBinding | null },
): ChatLaunchDraftRestoreRequest {
  const scope = launchOriginScope(launchId, entry);
  return {
    launchId,
    kind: entry.snapshot.kind,
    bindingKey: scope.bindingKey,
    projectRoot: scope.projectRoot,
    draftSnapshot: getChatLaunchLocalRecord(launchId)?.draftSnapshot ?? null,
    prompt: {
      text: entry.snapshot.prompt.text,
      attachments: entry.snapshot.prompt.attachments,
      contextAttachments: entry.snapshot.prompt.contextAttachments,
    },
  };
}

/** Takes a failed launch off this window and gives its prompt back: the send cleared the prompt box. */
export function hideChatLaunch(launchId: string): void {
  const entry = getChatLaunchEntry(launchId);
  if (entry) {
    const restore = restoreRequestFor(launchId, entry);
    noteChatLaunchPromptRestored(launchId);
    queueChatLaunchDraftRestore(restore);
    announceChatLaunchClosed(closedNoticeFor(entry), restore);
  }
  dismissChatLaunches([launchId]);
}

/** The host refuses because the agent is already running. The launch stays. */
function cancelWasRefused(error: unknown): boolean {
  return isChatLaunchAlreadyStartedMessage(extractError(error));
}

/**
 * Cancel (while running) or Delete (after a failure): the host removes the
 * lane it made — worktree, local and remote branch — and the chat. The tab
 * closes, Work shows the draft again, and the prompt goes back into it.
 */
export async function cancelChatLaunch(launchId: string, options: { restorePrompt?: boolean; deleteComputer?: boolean } = {}): Promise<void> {
  const entry = getChatLaunchEntry(launchId);
  if (!entry) return;
  const snapshot = entry.snapshot;
  const restorePrompt = options.restorePrompt ?? true;
  // An Upstream task's message goes back to its issue: no project's composer may take it.
  const upstreamTask = cloudAccountNow()?.upstream?.chats.find((chat) => chat.laneId === launchId) ?? null;
  const restore = restorePrompt && !upstreamTask ? restoreRequestFor(launchId, entry) : null;
  // The prompt goes back now. The host cancel waits out an in-flight fetch,
  // and the composer must not stay empty for that. The tab stays until the
  // host accepts: a refusal means the agent is already running, and closing
  // its tab would leave that prompt free to send a second time.
  if (restore) {
    noteChatLaunchPromptRestored(launchId, true);
    queueChatLaunchDraftRestore(restore);
  }
  const closeTab = () => {
    if (restorePrompt && upstreamTask) keepUpstreamMessage(upstreamTask, snapshot.prompt.text);
    announceChatLaunchClosed(closedNoticeFor(entry), restore);
  };
  try {
    // Waiting here for a sleeping DAEX Cloud computer (`startAfterCloudWake`) or resolving
    // cloud attachments before `api.start`: the host has not taken this launch yet.
    const resolvingAttachments = pendingPreStartLaunches.has(launchId);
    if (!entry.hostSeen && (entry.startError != null || entry.waitingForWake || resolvingAttachments)) {
      if (resolvingAttachments) cancelledBeforeStartLaunches.add(launchId);
      const copy = getChatLaunchLocalRecord(launchId)?.copyFirst;
      if (copy) cancelCopyJob(copy.job);
      // The host never accepted it. Cancel anyway in case a timed-out start did
      // land, but never let that block removing the card.
      if (entry.binding && !copy) void window.ade?.chatLaunch?.cancel({ launchId }, entry.binding).catch(() => undefined);
      removeChatLaunch(launchId, { keepHeldAttachments: restorePrompt });
      closeTab();
      return;
    }
    // The host's cancelled snapshot can land before this call answers: it is this window's cancel, not another device's.
    noteChatLaunchCancelHere(launchId);
    // `deleteComputer` only after the person saw that someone used its DAEX Cloud computer: without it, such a computer stays.
    const cancelled = await window.ade.chatLaunch.cancel({ launchId, ...(options.deleteComputer ? { deleteComputer: true } : {}) }, requireChatPin(entry.binding));
    applyResult(launchId, cancelled);
    closeTab();
    // Its DAEX Cloud computer is deleted with it: the machine lists stop naming it now. One the cancel kept
    // (someone used it) is still named on the answer, and stays listed.
    if (snapshot.cloud?.instanceId && !cancelled?.cloud?.instanceId) forgetCloudLaneComputer(snapshot.cloud.instanceId, snapshot.cloud.machineKey ?? null);
    // The card goes with the cancel: what a sign-in wait cost (the server's end note) shows here instead.
    const endNote = cancelled?.cloud?.endNote?.trim();
    if (endNote) showToast({ title: snapshot.kind === "lane" ? "Lane cancelled" : "Chat cancelled", message: endNote, tone: "info" });
  } catch (error) {
    noteChatLaunchCancelHere(launchId, true);
    if (cancelWasRefused(error)) {
      noteChatLaunchPromptRestored(launchId, false);
      consumeChatLaunchDraftRestore(launchId);
    }
    throw error;
  } finally {
    // Drop the local record only after the host has been told. Forgetting it
    // first would strand a CLI launch whose cancel never landed: the driver
    // would no longer have the command to start.
    if (!getChatLaunchEntry(launchId) || getChatLaunchEntry(launchId)?.snapshot.phase === "cancelled") {
      forgetChatLaunchLocalRecord(launchId);
      dropCopyDraft(launchId);
    }
  }
}

/* ── Queued messages ──────────────────────────────────────────────────────
   A message typed into a launching chat. The host cannot take it before it
   has accepted the launch (`queueMessage` answers "Launch not found"), so
   until the entry is host-seen it waits here — its bubble already in the
   thread — and goes out right after `start` lands. Every message of a launch
   goes through one chain, so they reach the host in the order they were
   typed whether or not they had to wait. */

const LAUNCH_GONE_MESSAGE = "This launch was cancelled before the message could be sent.";
const LAUNCH_NOT_FOUND_MESSAGE = "Launch not found.";

/** Tail of each launch's send chain. */
const queueChains = new Map<string, Promise<unknown>>();

/** Resolves once the host has accepted the launch; rejects if the launch goes away first. */
function whenHostAccepted(launchId: string): Promise<void> {
  const settled = (): boolean | null => {
    const entry = chatLaunchStore.getState().entries[launchId];
    if (!entry || entry.snapshot.phase === "cancelled") return false;
    return entry.hostSeen ? true : null;
  };
  const now = settled();
  if (now === true) return Promise.resolve();
  if (now === false) return Promise.reject(new Error(LAUNCH_GONE_MESSAGE));
  return new Promise((resolve, reject) => {
    const unsubscribe = chatLaunchStore.subscribe(() => {
      const next = settled();
      if (next == null) return;
      unsubscribe();
      if (next) resolve();
      else reject(new Error(LAUNCH_GONE_MESSAGE));
    });
  });
}

/**
 * Whether the host kept the issues a queued message carried. A current host
 * says so on every snapshot (`keepsIssueContext`) and forwards them on every
 * path, queued or sent straight to the chat. An older host drops them and
 * still takes the words, so the caller keeps the issues in the composer.
 */
export function hostKeptQueuedIssueContext(
  snapshot: Pick<ChatLaunchSnapshot, "keepsIssueContext">,
  sent: { contextAttachments?: AgentChatContextAttachment[] },
): boolean {
  return !sent.contextAttachments?.length || snapshot.keepsIssueContext === true;
}

/**
 * A message typed while the lane is still being set up (or while earlier
 * queued messages still wait for delivery); the host sends them in order once
 * the agent runs. Resolves when the host has the message, with whether it
 * kept the message's issues (`hostKeptQueuedIssueContext`). On rejection the
 * bubble is gone and the caller puts the text back in the composer.
 */
export function queueChatLaunchMessage(
  launchId: string,
  message: {
    text: string;
    displayText?: string | null;
    attachments?: AgentChatFileRef[];
    contextAttachments?: AgentChatContextAttachment[];
  },
  options: {
    attachmentOwner?: OpenProjectBinding | null;
    /** Per-file owners captured by the originating draft pane so warm projects cannot overwrite them before enqueue. */
    attachmentOwnersByPath?: ReadonlyMap<string, OpenProjectBinding>;
  } = {},
): Promise<{ issueContextKept: boolean }> {
  const clientSendId = newClientSendId();
  const optimisticId = `local:${clientSendId}`;
  const queued = toQueuedMessage(message, { id: optimisticId, createdAt: new Date().toISOString() });
  const localRecord = getChatLaunchLocalRecord(launchId);
  const capturedOwner = options.attachmentOwner ?? localRecord?.attachmentOwner ?? localRecord?.pin ?? null;
  // Capture per-file ownership once at enqueue time: prefer the originating
  // draft's per-file binding, then the file's recorded staging machine, then
  // the draft-wide fallback, and freeze it across async waits.
  const capturedOwnersByPath = new Map<string, OpenProjectBinding>();
  if (queued.attachments?.length) {
    const owners: Array<{ path: string; owner: OpenProjectBinding }> = [];
    for (const file of queued.attachments) {
      if (file.type === "image-url") continue;
      const owner = options.attachmentOwnersByPath?.get(file.path) ?? attachmentMachine(file.path) ?? capturedOwner;
      if (owner) {
        capturedOwnersByPath.set(file.path, owner);
        owners.push({ path: file.path, owner });
      }
    }
    if (localRecord?.args.cloud) setChatLaunchQueuedAttachmentOwners(launchId, optimisticId, owners);
  }
  appendOptimisticQueuedMessage(launchId, queued);
  const send = async (): Promise<{ issueContextKept: boolean }> => {
    await whenHostAccepted(launchId);
    const { id: _id, createdAt: _createdAt, ...fields } = queued;
    const pin = requireChatPin(pinFor(launchId));
    const entryBefore = getChatLaunchEntry(launchId);
    const isCloudLaunch = entryBefore?.snapshot.cloud != null;
    const knownHostIds = new Set(
      (entryBefore?.snapshot.queuedMessages ?? []).map((entry) => entry.id).filter((id) => !id.startsWith("local:")),
    );
    const attachmentSources = isCloudLaunch && fields.attachments?.length
      ? await resolveCloudLaunchAttachmentSources(fields.attachments, capturedOwner, {
        authoritativeOwnersByPath: capturedOwnersByPath,
      })
      : null;
    const snapshot = attachmentSources
      ? await window.ade.chatLaunch.queueMessage({ launchId, ...fields, clientSendId }, pin, attachmentSources)
      : await window.ade.chatLaunch.queueMessage({ launchId, ...fields, clientSendId }, pin);
    // An older host answers an unknown launch with null instead of throwing.
    if (!snapshot) throw new Error(LAUNCH_NOT_FOUND_MESSAGE);
    // The host's copy replaces the stand-in: correlate strictly by `clientSendId`
    // (or a single unambiguous newly added entry for older hosts); never fan out
    // our attachment owners onto concurrent sends from another window.
    const matchedHostId = snapshot.queuedMessages.some((entry) => entry.id === clientSendId)
      ? clientSendId
      : (() => {
        const added = snapshot.queuedMessages.filter(
          (entry) => !entry.id.startsWith("local:") && !knownHostIds.has(entry.id),
        );
        return added.length === 1 && added[0]!.text === queued.text ? added[0]!.id : null;
      })();
    if (matchedHostId) transferChatLaunchQueuedAttachmentOwners(launchId, optimisticId, matchedHostId);
    else removeChatLaunchQueuedAttachmentOwners(launchId, optimisticId);
    removeOptimisticQueuedMessage(launchId, optimisticId);
    if (isCloudLaunch && fields.attachments?.length) {
      recordChatLaunchAcceptedHeldPaths(launchId, fields.attachments);
    }
    applyResult(launchId, snapshot);
    return { issueContextKept: hostKeptQueuedIssueContext(snapshot, message) };
  };
  const previous = queueChains.get(launchId) ?? Promise.resolve();
  // An earlier message failing must not stop this one from being tried.
  const delivery = previous.catch(() => undefined).then(send);
  const tail = delivery.catch(() => undefined);
  queueChains.set(launchId, tail);
  void tail.then(() => {
    if (queueChains.get(launchId) === tail) queueChains.delete(launchId);
  });
  return delivery.catch((error: unknown) => {
    removeChatLaunchQueuedAttachmentOwners(launchId, optimisticId);
    removeOptimisticQueuedMessage(launchId, optimisticId);
    throw error;
  });
}
