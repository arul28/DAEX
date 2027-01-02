import { useRef, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type {
  AgentChatFileRef,
  ChatLaunchArgs,
  ChatLaunchEvent,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  LaneEnvInitStep,
  OpenProjectBinding,
  TerminalSessionSummary,
} from "../../shared/types";
import { chatLaunchErrorMessage, chatLaunchStatusLine, createChatLaunchSnapshot, isChatLaunchPending, isChatLaunchSucceeded, mergeChatLaunchSnapshot } from "../../shared/chatLaunch";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { unwrapParentSessionId } from "../../shared/sessionSpawnNesting";
import { summarizeBackgroundSetup } from "../../shared/laneSetupBackground";
import type { DraftLaunchSnapshot, NewDraftRequestMark } from "../lib/draftLaunchJobs";
import type { WorkPtyLaunchArgs } from "../components/terminals/cliLaunch";
import type { StartCopyJobInput } from "../components/projects/projectCopyJobs";
import type { CopyOpenTarget } from "../components/projects/projectCopies";
import { sameSessionWorkGroupValue } from "../lib/sessionListCache";
import { rootAppStoreApi, selectActiveProjectRoot } from "./appStore";
import { announceChatLaunchClosed } from "../components/chat/launch/chatLaunchDraftRestore";
import { isHeldAttachmentPath, releaseHeldAttachments } from "../components/chat/heldChatAttachments";
import { dismissToast, showToast, updateToast } from "../components/app/toast/toastStore";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";

/**
 * Renderer mirror of the brain's new-lane launches (`shared/types/chatLaunch.ts`).
 *
 * One store for the whole window: the thread's setup card, the Work sidebar
 * row, the Launches slide-out and the CLI driver all read the same snapshot.
 * Entries are keyed by launch id (a client-chosen UUID, unique across
 * machines) and remember which project binding they belong to, so hydrating
 * one binding never drops another binding's launches.
 *
 * The store is fed by exactly one subscription per binding
 * (`useChatLaunchSync`, mounted once in the app shell) — never per pane — and
 * by the optimistic inserts the launching composer makes before the host has
 * answered. Snapshots only move forward (`mergeChatLaunchSnapshot`).
 */

const UNBOUND_CHAT_LAUNCH_BINDING_KEY = "__unbound__";

export type ChatLaunchEntry = {
  launchId: string;
  bindingKey: string;
  binding: OpenProjectBinding | null;
  snapshot: ChatLaunchSnapshot;
  /** A snapshot for this launch has come from the host at least once. */
  hostSeen: boolean;
  /**
   * This window's acknowledgment count (`chatLaunchAckMark`) when it first had
   * a host snapshot for the launch. A host list sent before then may predate
   * the launch, so it cannot drop it (`hydrateChatLaunches`).
   */
  hostSeenOrder: number | null;
  /**
   * `chatLaunch.start` rejected before the host accepted the launch. The card
   * shows the failure; Retry re-sends `start` with the same launch id.
   */
  startError: string | null;
  /**
   * Local time this window first saw the launch stop being pending (its agent
   * started). The Work roster bridges a started chat's row from then — see
   * `chatLaunchAwaitsHostRow`. Local clock, so a host's skew cannot move it.
   */
  pendingEndedAtMs: number | null;
  /**
   * Reads of this launch's source that began after the bridge did and did not list
   * its chat (`noteChatLaunchSourceRead`). Two misses trigger a lookup by ID.
   */
  unlistedReads: number;
  /** Keep the last confirmed row across retries while it is outside the Work page. */
  unlistedCheck?: {
    startedAtMs: number;
    bindingKey: string;
    sessionId: string;
    row?: TerminalSessionSummary;
  };
  /**
   * Set while this window waits for a DAEX Cloud computer that refused the
   * start because it was going to sleep (`startAfterCloudWake`): the card's
   * status line ("Waking …"). Cancel then stops the wait here, without asking
   * the sleeping computer.
   */
  waitingForWake?: string | null;
};

/** "notice" closes only the slide-out. "person" also takes a CLI launch that never started out of Work. */
export type ChatLaunchDismissal = "person" | "notice" | "automatic";

type ChatLaunchState = {
  entries: Record<string, ChatLaunchEntry>;
  /**
   * Launches this window's slide-out was told to stop showing: by the person
   * (its close), or automatically (seen succeed in its chat, or a finished row
   * leaving). An automatic one ends when the launch fails, so its Retry comes back.
   */
  dismissed: Record<string, ChatLaunchDismissal>;
  /**
   * Launches whose stand-in no longer bridges: the Work roster has listed their real
   * chat, the chat was deleted (`retireChatLaunchBridgesForSession`), or reads ended
   * the bridge (`noteChatLaunchSourceRead`). Never bridges again
   * (`chatLaunchAwaitsHostRow`), so a chat deleted or archived later cannot come
   * back as a running row. Only kept while the launch's entry is (see `retiredWithin`).
   */
  bridgeRetired: Record<string, true>;
  /**
   * Workstream Group edits made in the Work sidebar while a launch's chat is
   * not yet listed on its host (rename, dissolve, drag-to-group, ungroup).
   * Shown on the stand-in row immediately and flushed once the real row lands.
   */
  pendingWorkGroups: Record<string, SessionWorkGroup | null>;
  /**
   * Launches whose setup a chat pane shows on screen now (`watchChatLaunch`),
   * with how many panes: the slide-out leaves these out, since the person is
   * looking at their setup already.
   */
  watched: Record<string, number>;
};

export const chatLaunchStore = createStore<ChatLaunchState>(() => ({
  entries: {},
  dismissed: {},
  bridgeRetired: {},
  pendingWorkGroups: {},
  watched: {},
}));

/**
 * Runs `taken` once the computer holds the chat `sessionId`. A chat with no
 * launch entry exists already. A launch only this window knows waits for its
 * computer's first answer; one that is dropped before that never runs it.
 */
export function whenChatLaunchTaken(sessionId: string, taken: () => void): void {
  const entryOf = (state: ChatLaunchState) => state.entries[sessionId]
    ?? Object.values(state.entries).find((entry) => entry.snapshot.sessionId === sessionId);
  const first = entryOf(chatLaunchStore.getState());
  if (!first || first.hostSeen) {
    taken();
    return;
  }
  const stop = chatLaunchStore.subscribe((state) => {
    const entry = state.entries[first.launchId];
    if (entry && !entry.hostSeen) return;
    stop();
    if (entry) taken();
  });
}

export function chatLaunchBindingKey(binding: OpenProjectBinding | null | undefined): string {
  return binding?.key ?? UNBOUND_CHAT_LAUNCH_BINDING_KEY;
}

/* ── Origin client id ─────────────────────────────────────────────────────
   Stable per renderer window (sessionStorage survives reloads of the same
   window, not new windows), so "my launches" means launches this window
   started. */

const ORIGIN_CLIENT_ID_STORAGE_KEY = "ade.chatLaunch.originClientId";
let cachedOriginClientId: string | null = null;

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getChatLaunchOriginClientId(): string {
  if (cachedOriginClientId) return cachedOriginClientId;
  let stored: string | null = null;
  try {
    stored = window.sessionStorage.getItem(ORIGIN_CLIENT_ID_STORAGE_KEY);
  } catch {
    stored = null;
  }
  const id = stored?.trim() || `desktop-window:${randomId()}`;
  if (!stored) {
    try {
      window.sessionStorage.setItem(ORIGIN_CLIENT_ID_STORAGE_KEY, id);
    } catch {
      // Storage can be unavailable (private contexts); the id still holds for this page.
    }
  }
  cachedOriginClientId = id;
  return id;
}

/* ── Window-local launch records ──────────────────────────────────────────
   What the host does not need to know but this window does: the args to
   re-send `start` with, the composer snapshot to restore on Delete/Cancel, and
   the prepared CLI launch the driver starts once the lane is ready. Not
   reactive and never persisted. */

export type ChatLaunchCliParams = Omit<WorkPtyLaunchArgs, "laneId" | "pin" | "disposition">;

/**
 * A launch on a computer that has no copy of the project yet: this window
 * copies the project there first, as the card's first step, then sends `start`
 * to that computer. Null once the copy is there.
 */
export type ChatLaunchCopyFirst = {
  /** Names the folder the person agreed to at Send (`destination`). */
  job: StartCopyJobInput;
  /** The folder is already there: nothing is copied. */
  found: boolean;
  /** What `start` needs once the copy is there: its address, and the args with the files saved on it. */
  finish: (copy: CopyOpenTarget) => Promise<{
    binding: OpenProjectBinding;
    args: ChatLaunchArgs;
    cli: ChatLaunchCliParams | null;
  }>;
};

export type ChatLaunchLocalRecord = {
  copyFirst?: ChatLaunchCopyFirst | null;
  args: ChatLaunchArgs;
  pin: OpenProjectBinding | null;
  /** The originating project surface that started this launch (may differ from `pin` for cross-machine launches). */
  originBindingKey?: string | null;
  originProjectRoot?: string | null;
  /** The machine that staged the draft's attachments, when different from `pin` (e.g. DAEX Cloud). */
  attachmentOwner?: OpenProjectBinding | null;
  /** Per-message attachment owners for queued cloud messages, keyed by queued message id. */
  queuedAttachmentOwners?: Record<string, Array<{ path: string; owner: OpenProjectBinding }>>;
  draftSnapshot: DraftLaunchSnapshot | null;
  cli: ChatLaunchCliParams | null;
  /** The new-chat box's mark at Send; a late CLI start does not take the screen after a new draft. */
  newDraftMarkAtSend?: NewDraftRequestMark;
};

const localRecords = new Map<string, ChatLaunchLocalRecord>();
/**
 * Original `ade-held:` paths owned by each cloud launch (from its opening
 * prompt and host-accepted queued follow-ups). Stored separately from the host
 * snapshot because cloud boot replaces attachment paths with remote paths.
 */
const launchOwnedHeldPaths = new Map<string, Set<string>>();
/** Launches cancelled in this window whose prompt was restored to a composer (which now owns their held bytes). */
const launchPromptRestored = new Set<string>();

function recordLaunchHeldPaths(launchId: string, attachments: readonly AgentChatFileRef[] | undefined): void {
  if (!attachments?.length) return;
  let set = launchOwnedHeldPaths.get(launchId);
  for (const attachment of attachments) {
    if (attachment.type === "image-url" || !isHeldAttachmentPath(attachment.path)) continue;
    if (!set) {
      set = new Set<string>();
      launchOwnedHeldPaths.set(launchId, set);
    }
    set.add(attachment.path);
  }
}

/** Records original `ade-held:` paths of a cloud launch follow-up once the host accepts it. */
export function recordChatLaunchAcceptedHeldPaths(
  launchId: string,
  attachments: readonly AgentChatFileRef[] | undefined,
): void {
  recordLaunchHeldPaths(launchId, attachments);
}

/** Marks whether this window's cancel restored the prompt back into a composer. */
export function noteChatLaunchPromptRestored(launchId: string, restored = true): void {
  if (restored) launchPromptRestored.add(launchId);
  else launchPromptRestored.delete(launchId);
}

export function registerChatLaunchLocalRecord(launchId: string, record: ChatLaunchLocalRecord): void {
  let originBindingKey = record.originBindingKey;
  let originProjectRoot = record.originProjectRoot;
  if (originBindingKey === undefined && originProjectRoot === undefined) {
    try {
      const rootState = rootAppStoreApi.getState();
      originBindingKey = rootState.projectBinding?.key?.trim() || null;
      originProjectRoot = selectActiveProjectRoot(rootState)?.trim() || null;
    } catch {
      originBindingKey = null;
      originProjectRoot = null;
    }
  }
  localRecords.set(launchId, {
    ...record,
    ...(originBindingKey !== undefined ? { originBindingKey } : {}),
    ...(originProjectRoot !== undefined ? { originProjectRoot } : {}),
  });
  if (record.args.cloud) {
    recordLaunchHeldPaths(launchId, record.args.attachments);
    recordLaunchHeldPaths(launchId, record.args.chat?.message?.attachments);
  }
}

/** Records per-message attachment owners for a queued cloud launch message. */
export function setChatLaunchQueuedAttachmentOwners(
  launchId: string,
  queuedMessageId: string,
  entries: ReadonlyArray<{ path: string; owner: OpenProjectBinding }>,
): void {
  if (!entries.length) return;
  const record = localRecords.get(launchId);
  if (!record) return;
  localRecords.set(launchId, {
    ...record,
    queuedAttachmentOwners: {
      ...(record.queuedAttachmentOwners ?? {}),
      [queuedMessageId]: [...entries],
    },
  });
}

/** Moves queued attachment owners from an optimistic id to the single correlated host message id. */
export function transferChatLaunchQueuedAttachmentOwners(
  launchId: string,
  fromMessageId: string,
  toMessageId: string,
): void {
  const record = localRecords.get(launchId);
  const existing = record?.queuedAttachmentOwners?.[fromMessageId];
  if (!record || !existing || !toMessageId) return;
  const next = { ...(record.queuedAttachmentOwners ?? {}) };
  delete next[fromMessageId];
  next[toMessageId] = existing;
  localRecords.set(launchId, { ...record, queuedAttachmentOwners: next });
}

/** Drops queued attachment owners for a rejected or cancelled optimistic message. */
export function removeChatLaunchQueuedAttachmentOwners(launchId: string, queuedMessageId: string): void {
  const record = localRecords.get(launchId);
  if (!record?.queuedAttachmentOwners || !(queuedMessageId in record.queuedAttachmentOwners)) return;
  const next = { ...record.queuedAttachmentOwners };
  delete next[queuedMessageId];
  localRecords.set(launchId, { ...record, queuedAttachmentOwners: next });
}

export function getChatLaunchLocalRecord(launchId: string): ChatLaunchLocalRecord | null {
  return localRecords.get(launchId) ?? null;
}

export function forgetChatLaunchLocalRecord(launchId: string): void {
  localRecords.delete(launchId);
}

/* ── Unsent queued messages ───────────────────────────────────────────────
   Messages this window queued that the host has not acknowledged yet (still
   waiting for the host to accept the launch, or mid-request). A host
   snapshot cannot carry them, so they are re-appended to every snapshot the
   entry takes until they are delivered or dropped — the bubble never
   flickers out while a message waits. */

type QueuedMessage = ChatLaunchSnapshot["queuedMessages"][number];

const unsentQueuedMessages = new Map<string, QueuedMessage[]>();

function withUnsentQueuedMessages(snapshot: ChatLaunchSnapshot): ChatLaunchSnapshot {
  const unsent = unsentQueuedMessages.get(snapshot.launchId);
  if (!unsent?.length) return snapshot;
  const present = new Set(snapshot.queuedMessages.map((message) => message.id));
  const missing = unsent.filter((message) => !present.has(message.id));
  return missing.length ? { ...snapshot, queuedMessages: [...snapshot.queuedMessages, ...missing] } : snapshot;
}

/* ── Structural sharing ─────────────────────────────────────────────────
   Every host snapshot arrives as fresh objects (it crossed IPC), yet during
   checkout only one number in one stage moves. Stages that did not change keep
   their previous object, and an unchanged stage list keeps its array, so the
   memoized stage rows and the progress rail skip their re-render. */

function sameEnvSteps(a: LaneEnvInitStep[] | undefined, b: LaneEnvInitStep[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((step, index) => {
    const other = b[index]!;
    return step.kind === other.kind
      && step.label === other.label
      && step.status === other.status
      && step.error === other.error
      && step.durationMs === other.durationMs;
  });
}

function sameStage(a: ChatLaunchStage, b: ChatLaunchStage): boolean {
  return a.id === b.id
    && a.status === b.status
    && a.startedAt === b.startedAt
    && a.endedAt === b.endedAt
    && a.percent === b.percent
    && a.detail === b.detail
    && a.error === b.error
    && sameEnvSteps(a.steps, b.steps);
}

/** `next` with every stage that is unchanged from `previous` swapped for the previous object. */
function shareChatLaunchStages(previous: ChatLaunchSnapshot | null | undefined, next: ChatLaunchSnapshot): ChatLaunchSnapshot {
  if (!previous || previous === next || previous.launchId !== next.launchId) return next;
  const prevStages = previous.stages;
  let changed = prevStages.length !== next.stages.length;
  const stages = next.stages.map((stage, index) => {
    const prev = prevStages[index];
    if (prev && sameStage(prev, stage)) return prev;
    changed = true;
    return stage;
  });
  return { ...next, stages: changed ? stages : prevStages };
}

/**
 * The snapshot an entry holds after a host snapshot arrives. An optimistic
 * snapshot never outranks the host's first answer, whatever sequence it
 * carries; after that, only newer host snapshots apply. Unchanged stages keep
 * their previous objects. Returns `current.snapshot` itself when nothing moved.
 */
function mergeEntrySnapshot(current: ChatLaunchEntry | undefined, incoming: ChatLaunchSnapshot): ChatLaunchSnapshot {
  const next = current?.hostSeen ? mergeChatLaunchSnapshot(current.snapshot, incoming) : incoming;
  return next === current?.snapshot ? next : withUnsentQueuedMessages(shareChatLaunchStages(current?.snapshot, next));
}

/** A host snapshot moved a launch this window already held to `cancelled` (here or on another device). */
function becameCancelled(current: ChatLaunchEntry | undefined, next: ChatLaunchSnapshot): boolean {
  return Boolean(current && current.snapshot.phase !== "cancelled" && next.phase === "cancelled");
}

/** Launches this window is cancelling (`cancelChatLaunch`): their cancel says its own words. */
const cancellingHere = new Set<string>();

/** This window sends the cancel (`done: false`), or it ended without one (`done: true`). */
export function noteChatLaunchCancelHere(launchId: string, done = false): void {
  if (done) cancellingHere.delete(launchId);
  else cancellingHere.add(launchId);
}

/**
 * Post the close notice for launches a host snapshot just cancelled, so Work
 * closes the tab wherever the cancel came from. The window that pressed
 * Cancel posts its own notice too (with the prompt to restore); a repeated
 * notice is harmless. A DAEX Cloud launch cancelled on another device (the
 * web, the phone, the CLI) says so here, with what its sign-in wait cost.
 */
type CancelledLaunchNotice = {
  snapshot: ChatLaunchSnapshot;
  bindingKey: string | null;
  projectRoot: string | null;
};

function announceCancelled(items: readonly CancelledLaunchNotice[]): void {
  for (const { snapshot, bindingKey, projectRoot } of items) {
    if (snapshot.cloud && !cancellingHere.has(snapshot.launchId)) {
      const endNote = snapshot.cloud.endNote?.trim();
      showToast({
        title: snapshot.kind === "lane" ? "Lane cancelled on another device" : "Chat cancelled on another device",
        ...(endNote ? { message: endNote } : {}),
        tone: "info",
      });
    }
    cancellingHere.delete(snapshot.launchId);
    const localRecord = localRecords.get(snapshot.launchId);
    announceChatLaunchClosed({
      launchId: snapshot.launchId,
      sessionId: snapshot.sessionId,
      kind: snapshot.kind,
      bindingKey: localRecord?.originBindingKey ?? bindingKey,
      projectRoot: localRecord?.originProjectRoot ?? projectRoot,
    });
  }
}

/**
 * Cancelled DAEX Cloud launches whose computer isn't deleted yet
 * (`cloud.computerLeft`): the notice stays until closed, and "Delete it now"
 * sends the cancel again, which tries the delete at once. `closed`: the person
 * closed it; it isn't shown again for that launch.
 */
const leftNotices = new Map<string, "shown" | "closed">();

const leftNoticeId = (launchId: string) => `cloud-computer-left:${launchId}`;

async function deleteLeftComputerNow(binding: OpenProjectBinding | null, launchId: string): Promise<void> {
  const stamp = accountReadStamp();
  const id = leftNoticeId(launchId);
  // The launch's own machine, as the card's Cancel sends it (`requireChatPin`).
  if (!binding) {
    updateToast(id, { message: "Open this launch's project, then try again." });
    return;
  }
  updateToast(id, { message: "Deleting…" });
  try {
    const result = await window.ade.chatLaunch.cancel({ launchId }, binding);
    if (!isAccountReadCurrent(stamp)) return;
    if (result?.cloud?.computerLeft) updateToast(id, { message: result.error ?? "It isn't deleted yet." });
    if (result) applyChatLaunchSnapshot(binding, result);
  } catch (error) {
    updateToast(id, { message: error instanceof Error ? error.message : String(error) });
  }
}

type LeftChange = { binding: OpenProjectBinding | null; previous: ChatLaunchSnapshot | undefined; next: ChatLaunchSnapshot };

function noticeComputersLeft(changes: readonly LeftChange[]): void {
  for (const { binding, previous, next } of changes) {
    if (!next.cloud) continue;
    const launchId = next.launchId;
    const id = leftNoticeId(launchId);
    const state = leftNotices.get(launchId);
    if (next.phase === "cancelled" && next.cloud.computerLeft === true) {
      if (state === "closed" || (state === "shown" && previous?.cloud?.computerLeft === true && previous.error === next.error)) continue;
      leftNotices.set(launchId, "shown");
      showToast({
        id,
        title: "Computer not deleted yet",
        message: next.error ?? "Its computer isn't deleted yet.",
        tone: "warning",
        durationMs: 0,
        onClose: () => leftNotices.set(launchId, "closed"),
        actions: [{ label: "Delete it now", keepOpen: true, onClick: () => void deleteLeftComputerNow(binding, launchId) }],
      });
      continue;
    }
    if (state == null) continue;
    leftNotices.delete(launchId);
    if (state === "shown") {
      dismissToast(id);
      showToast({ title: "Computer deleted", message: "The cancelled launch's computer is gone.", tone: "success" });
    }
  }
}

/* ── Mutations ──────────────────────────────────────────────────────────── */

/** `dismissed` less the automatic dismissals of launches that have failed since. */
function automaticDismissalsEndedByFailure(
  dismissed: Record<string, ChatLaunchDismissal>,
  entries: Record<string, ChatLaunchEntry>,
): Record<string, ChatLaunchDismissal> {
  let next: Record<string, ChatLaunchDismissal> | null = null;
  for (const [launchId, by] of Object.entries(dismissed)) {
    if (by !== "automatic" || entries[launchId]?.snapshot.phase !== "failed") continue;
    next ??= { ...dismissed };
    delete next[launchId];
  }
  return next ?? dismissed;
}

function setEntries(mutate: (entries: Record<string, ChatLaunchEntry>) => Record<string, ChatLaunchEntry> | null): void {
  chatLaunchStore.setState((state) => {
    const next = mutate(state.entries);
    if (!next || next === state.entries) return state;
    return {
      entries: next,
      bridgeRetired: retiredWithin(state.bridgeRetired, next),
      pendingWorkGroups: pendingWorkGroupsWithin(state.pendingWorkGroups, next),
      dismissed: automaticDismissalsEndedByFailure(state.dismissed, next),
    };
  });
}

function pendingWorkGroupsWithin(
  pending: Record<string, SessionWorkGroup | null>,
  entries: Record<string, ChatLaunchEntry>,
): Record<string, SessionWorkGroup | null> {
  const ids = Object.keys(pending);
  if (ids.every((id) => entries[id] && entries[id]!.snapshot.phase !== "cancelled")) return pending;
  const kept: Record<string, SessionWorkGroup | null> = {};
  for (const id of ids) {
    if (entries[id] && entries[id]!.snapshot.phase !== "cancelled") kept[id] = pending[id]!;
  }
  return kept;
}

/** Queues a Workstream Group edit for a launch whose real chat row is not listed yet. */
export function setChatLaunchPendingWorkGroup(launchId: string, workGroup: SessionWorkGroup | null): void {
  chatLaunchStore.setState((state) => {
    const entry = state.entries[launchId];
    if (!entry || entry.snapshot.phase === "cancelled") return state;
    return { pendingWorkGroups: { ...state.pendingWorkGroups, [launchId]: workGroup } };
  });
}

/** Clears a launch's deferred Workstream Group edit after it has been flushed or superseded. */
export function clearChatLaunchPendingWorkGroup(launchId: string): void {
  chatLaunchStore.setState((state) => {
    if (!Object.prototype.hasOwnProperty.call(state.pendingWorkGroups, launchId)) return state;
    const next = { ...state.pendingWorkGroups };
    delete next[launchId];
    return { pendingWorkGroups: next };
  });
}

/** Returns a launch's deferred Workstream Group edit, or `undefined` when none is queued. */
export function getChatLaunchPendingWorkGroup(launchId: string): { workGroup: SessionWorkGroup | null } | undefined {
  const state = chatLaunchStore.getState();
  return Object.prototype.hasOwnProperty.call(state.pendingWorkGroups, launchId)
    ? { workGroup: state.pendingWorkGroups[launchId]! }
    : undefined;
}

/** One send of a launch's deferred group edit to the host (`claimChatLaunchWorkGroupFlush`). */
export type ChatLaunchWorkGroupFlush = {
  launchId: string;
  workGroup: SessionWorkGroup | null;
  /** The group in the row kept from the by-id lookup, before this send. */
  keptRowGroup: SessionWorkGroup | null;
};

function keptRowWorkGroup(launchId: string): SessionWorkGroup | null {
  const entry = getChatLaunchEntry(launchId);
  return (entry && currentUnlistedCheck(entry)?.row?.workGroup) ?? null;
}

/**
 * The newest send of each launch's deferred group edit that has no answer yet.
 * Shared by every Work page of this window: two project tabs can show the same
 * launch, and only one of them may send its edit. It also outlives a page that
 * closes before the answer.
 */
const workGroupFlushes = new Map<string, ChatLaunchWorkGroupFlush>();

/**
 * Takes a launch's deferred group edit to send it, once its real row is known.
 * Null when there is nothing to send: no edit waits, a page already sends this
 * one, or the host's row (`hostGroup`) has the group already, which ends the edit.
 */
export function claimChatLaunchWorkGroupFlush(
  launchId: string,
  hostGroup: SessionWorkGroup | null,
): ChatLaunchWorkGroupFlush | null {
  const pending = getChatLaunchPendingWorkGroup(launchId);
  if (!pending) return null;
  const { workGroup } = pending;
  const sending = workGroupFlushes.get(launchId);
  // While an older edit is on its way, the host's row can still show the group
  // from before it. Then a return to that group must be sent too.
  if (sending ? sameSessionWorkGroupValue(sending.workGroup, workGroup) : sameSessionWorkGroupValue(hostGroup, workGroup)) {
    if (!sending) clearChatLaunchPendingWorkGroup(launchId);
    return null;
  }
  const flush = { launchId, workGroup, keptRowGroup: keptRowWorkGroup(launchId) };
  workGroupFlushes.set(launchId, flush);
  return flush;
}

/**
 * Ends a send. A landed one goes into the row kept from the by-id lookup, so
 * the edit no longer has to cover that row: an edit that stays would hide the
 * next change from another client, and overwrite it. A lookup during the send
 * that read another group read a newer change, so that group stays. A failed one
 * shows the last group the host confirmed. An edit made meanwhile stays.
 */
export function settleChatLaunchWorkGroupFlush(flush: ChatLaunchWorkGroupFlush, landed: boolean): void {
  const { launchId, workGroup } = flush;
  const sending = workGroupFlushes.get(launchId);
  const newest = sending === flush;
  if (newest) workGroupFlushes.delete(launchId);
  chatLaunchStore.setState((state) => {
    const entry = state.entries[launchId];
    const check = entry && currentUnlistedCheck(entry);
    const next: Partial<ChatLaunchState> = {};
    if (landed && entry && check?.row) {
      const row = sameSessionWorkGroupValue(check.row.workGroup, flush.keptRowGroup) ? { ...check.row, workGroup } : check.row;
      // A new check object: a lookup already on its way can predate this write, so its answer is dropped.
      next.entries = { ...state.entries, [launchId]: { ...entry, unlistedCheck: { ...check, row } } };
    }
    const waits = Object.prototype.hasOwnProperty.call(state.pendingWorkGroups, launchId);
    if (newest && waits && sameSessionWorkGroupValue(state.pendingWorkGroups[launchId], workGroup)) {
      next.pendingWorkGroups = { ...state.pendingWorkGroups };
      delete next.pendingWorkGroups[launchId];
    }
    return next.entries || next.pendingWorkGroups ? next : state;
  });
  // The newer send goes over what this one left.
  if (sending && !newest) sending.keptRowGroup = keptRowWorkGroup(launchId);
}

/**
 * `retired` without the launches `entries` no longer holds. A tombstone lives as
 * long as its entry: a launch leaves `entries` only when the host has dropped it
 * (a removal event, or its retention ran out), so there is no bridge left to
 * guard. Returns `retired` itself when nothing is dropped.
 */
function retiredWithin(retired: Record<string, true>, entries: Record<string, ChatLaunchEntry>): Record<string, true> {
  const ids = Object.keys(retired);
  if (ids.every((id) => entries[id])) return retired;
  const kept: Record<string, true> = {};
  for (const id of ids) {
    if (entries[id]) kept[id] = true;
  }
  return kept;
}

/**
 * How many launches this window has had a first host snapshot for. A counter,
 * not a clock: "acknowledged after this list was sent" stays exact within one
 * millisecond and across a clock change.
 */
let hostSeenCount = 0;

/** Read right before a host list is sent; pass it to `hydrateChatLaunches`. */
export function chatLaunchAckMark(): number {
  return hostSeenCount;
}

/**
 * The binding whose host lists a launch. A DAEX Cloud launch is listed by the
 * computer that started it. A launch whose project was copied to another
 * computer first keeps its place in the tab it started in (`bindingKey`), but
 * that other computer lists it.
 */
export function chatLaunchHostKey(entry: Pick<ChatLaunchEntry, "binding" | "bindingKey" | "snapshot">): string {
  return entry.snapshot.cloud || !entry.binding ? entry.bindingKey : chatLaunchBindingKey(entry.binding);
}

/** The project copy that runs in this window before the launch has a host. */
function chatLaunchCopyRuns(entry: ChatLaunchEntry): boolean {
  return !entry.hostSeen
    && !entry.snapshot.cloud
    && entry.snapshot.stages.some((stage) => stage.id === "clone" && stage.status === "running");
}

/**
 * Moves the copy step of a launch this window still owns. A failed copy fails
 * the launch, and its Retry copies again; `binding` is where the launch goes
 * on once the copy is there. Returns the step as it now stands.
 */
export function setChatLaunchCopyStep(
  launchId: string,
  step: { status: "running" | "done"; detail: string; binding?: OpenProjectBinding } | { status: "failed"; error: string },
): ChatLaunchStage | null {
  let result: ChatLaunchStage | null = null;
  setEntries((entries) => {
    const current = entries[launchId];
    const clone = current?.snapshot.stages.find((stage) => stage.id === "clone");
    if (!current || current.hostSeen || !clone) return null;
    const nowIso = new Date().toISOString();
    const running = step.status === "running";
    const error = step.status === "failed" ? chatLaunchErrorMessage(step.error) : null;
    result = {
      ...clone,
      status: step.status,
      startedAt: running ? nowIso : clone.startedAt,
      endedAt: running ? null : nowIso,
      ...(step.status === "failed" ? {} : { detail: step.detail }),
      error,
    };
    return {
      ...entries,
      [launchId]: {
        ...current,
        ...(step.status === "done" && step.binding ? { binding: step.binding } : {}),
        startError: error,
        snapshot: {
          ...current.snapshot,
          phase: error ? "failed" : "running",
          error,
          stages: current.snapshot.stages.map((stage) => (stage.id === "clone" ? result! : stage)),
          endedAt: error ? nowIso : null,
          updatedAt: nowIso,
        },
      },
    };
  });
  return result;
}

/** A launch this window is about to start, shown before the host answers. */
export function insertOptimisticChatLaunch(binding: OpenProjectBinding | null, snapshot: ChatLaunchSnapshot): void {
  if (snapshot.cloud) recordLaunchHeldPaths(snapshot.launchId, snapshot.prompt.attachments);
  setEntries((entries) => {
    if (entries[snapshot.launchId]?.hostSeen) return null;
    return {
      ...entries,
      [snapshot.launchId]: {
        launchId: snapshot.launchId,
        bindingKey: chatLaunchBindingKey(binding),
        binding,
        snapshot,
        hostSeen: false,
        hostSeenOrder: null,
        startError: null,
        pendingEndedAtMs: null,
        unlistedReads: 0,
      },
    };
  });
}

/**
 * The local time a launch first showed as no longer pending, carried forward once
 * set. Only a move this window watches from pending to not pending stamps it: a
 * launch first seen already started keeps none, so its row is never bridged.
 */
function pendingEndedAtFor(current: ChatLaunchEntry | undefined, merged: ChatLaunchSnapshot): number | null {
  if (current?.pendingEndedAtMs != null) return current.pendingEndedAtMs;
  return current && isChatLaunchPending(current.snapshot) && !isChatLaunchPending(merged) ? Date.now() : null;
}

/**
 * Collects device-held (`ade-held:`) paths that the host has accepted for a
 * cloud launch (its opening prompt and host-accepted queued messages).
 * Excludes optimistic unsent follow-up messages (`unsentIds` / `local:*`) so
 * their bytes stay intact until `queueChatLaunchMessage` finishes or restores them.
 */
function cloudLaunchHeldPaths(
  snapshot: ChatLaunchSnapshot | null | undefined,
  unsentIds?: ReadonlySet<string>,
): string[] {
  if (!snapshot?.cloud) return [];
  const paths: string[] = [];
  for (const attachment of snapshot.prompt.attachments ?? []) {
    if (attachment.type !== "image-url" && isHeldAttachmentPath(attachment.path)) paths.push(attachment.path);
  }
  const activeUnsent = unsentIds ?? new Set((unsentQueuedMessages.get(snapshot.launchId) ?? []).map((message) => message.id));
  for (const queued of snapshot.queuedMessages ?? []) {
    if (queued.id.startsWith("local:") || activeUnsent.has(queued.id)) continue;
    for (const attachment of queued.attachments ?? []) {
      if (attachment.type !== "image-url" && isHeldAttachmentPath(attachment.path)) paths.push(attachment.path);
    }
  }
  return paths;
}

function takeLaunchHeldPaths(
  launchId: string,
  snapshot?: ChatLaunchSnapshot | null,
  unsentIds?: ReadonlySet<string>,
): string[] {
  const paths = new Set<string>(cloudLaunchHeldPaths(snapshot, unsentIds));
  const tracked = launchOwnedHeldPaths.get(launchId);
  if (tracked) {
    for (const path of tracked) paths.add(path);
    launchOwnedHeldPaths.delete(launchId);
  }
  return Array.from(paths);
}

function collectTerminalLaunchHeldPaths(
  launchId: string,
  merged: ChatLaunchSnapshot,
  out: string[],
): void {
  if (merged.phase === "completed") {
    out.push(...takeLaunchHeldPaths(launchId, merged));
    return;
  }
  if (merged.phase === "cancelled") {
    if (launchPromptRestored.has(launchId)) {
      // Restored into a composer: that composer owns these held bytes now.
      launchOwnedHeldPaths.delete(launchId);
    } else {
      out.push(...takeLaunchHeldPaths(launchId, merged));
    }
  }
}

/** Host-authored snapshot (start/retry results, events, list hydration). */
export function applyChatLaunchSnapshot(binding: OpenProjectBinding | null, snapshot: ChatLaunchSnapshot): void {
  const cancelled: CancelledLaunchNotice[] = [];
  const left: LeftChange[] = [];
  const releasePaths: string[] = [];
  setEntries((entries) => {
    const current = entries[snapshot.launchId];
    const merged = mergeEntrySnapshot(current, snapshot);
    if (current?.hostSeen && merged === current.snapshot && current.startError == null) {
      collectTerminalLaunchHeldPaths(snapshot.launchId, merged, releasePaths);
      return null;
    }
    const resolvedBinding = current?.binding ?? binding;
    const resolvedBindingKey = current?.bindingKey ?? chatLaunchBindingKey(binding);
    if (becameCancelled(current, merged)) {
      cancelled.push({
        snapshot: merged,
        bindingKey: resolvedBindingKey || null,
        projectRoot: resolvedBinding?.rootPath ?? null,
      });
    }
    collectTerminalLaunchHeldPaths(snapshot.launchId, merged, releasePaths);
    left.push({ binding: resolvedBinding, previous: current?.snapshot, next: merged });
    return {
      ...entries,
      [snapshot.launchId]: {
        launchId: snapshot.launchId,
        bindingKey: resolvedBindingKey,
        binding: resolvedBinding,
        snapshot: merged,
        hostSeen: true,
        hostSeenOrder: current?.hostSeenOrder ?? ++hostSeenCount,
        startError: null,
        pendingEndedAtMs: pendingEndedAtFor(current, merged),
        unlistedReads: current?.unlistedReads ?? 0,
        unlistedCheck: current?.unlistedCheck,
      },
    };
  });
  if (releasePaths.length > 0) releaseHeldAttachments(releasePaths);
  announceCancelled(cancelled);
  noticeComputersLeft(left);
}

export function applyChatLaunchEvent(binding: OpenProjectBinding | null, event: ChatLaunchEvent): void {
  if (event.type === "launch-updated") {
    applyChatLaunchSnapshot(binding, event.launch);
    return;
  }
  if (event.type === "launch-removed") {
    removeChatLaunch(event.launchId);
  }
}

/**
 * Replace one binding's launches with the host's list. Launches the host has
 * never acknowledged (still starting, or `start` failed) are kept: the host
 * cannot list what it has not seen, and dropping them would lose the card.
 *
 * `sentAtAckMark` is `chatLaunchAckMark()` read when the list request went
 * out. A launch first acknowledged after it is kept too: the host may have
 * answered the list before it registered the launch, while the `start` reply
 * arrived first (a list to another machine that also waits on a cloud read).
 * Dropping it would take the new chat's row and open pane away until that
 * machine lists the chat.
 */
export function hydrateChatLaunches(
  binding: OpenProjectBinding | null,
  snapshots: readonly ChatLaunchSnapshot[],
  sentAtAckMark?: number,
): void {
  const bindingKey = chatLaunchBindingKey(binding);
  const cancelled: CancelledLaunchNotice[] = [];
  const left: LeftChange[] = [];
  const releasePaths: string[] = [];
  const listMayPredate = (entry: ChatLaunchEntry) => sentAtAckMark != null
    && (entry.hostSeenOrder == null || entry.hostSeenOrder > sentAtAckMark);
  setEntries((entries) => {
    const next: Record<string, ChatLaunchEntry> = {};
    for (const entry of Object.values(entries)) {
      if (chatLaunchHostKey(entry) !== bindingKey || !entry.hostSeen || listMayPredate(entry)) next[entry.launchId] = entry;
    }
    for (const snapshot of snapshots) {
      const current = entries[snapshot.launchId];
      const merged = mergeEntrySnapshot(current, snapshot);
      const resolvedBinding = current?.binding ?? binding;
      const resolvedBindingKey = current?.bindingKey ?? bindingKey;
      if (becameCancelled(current, merged)) {
        cancelled.push({
          snapshot: merged,
          bindingKey: resolvedBindingKey || null,
          projectRoot: resolvedBinding?.rootPath ?? null,
        });
      }
      collectTerminalLaunchHeldPaths(snapshot.launchId, merged, releasePaths);
      left.push({ binding: resolvedBinding, previous: current?.snapshot, next: merged });
      next[snapshot.launchId] = {
        launchId: snapshot.launchId,
        bindingKey: resolvedBindingKey,
        binding: resolvedBinding,
        snapshot: merged,
        hostSeen: true,
        hostSeenOrder: current?.hostSeenOrder ?? ++hostSeenCount,
        startError: null,
        pendingEndedAtMs: pendingEndedAtFor(current, merged),
        unlistedReads: current?.unlistedReads ?? 0,
        unlistedCheck: current?.unlistedCheck,
      };
    }
    for (const entry of Object.values(entries)) {
      if (next[entry.launchId]) continue;
      if (launchPromptRestored.delete(entry.launchId)) {
        launchOwnedHeldPaths.delete(entry.launchId);
      } else {
        releasePaths.push(...takeLaunchHeldPaths(entry.launchId, entry.snapshot));
      }
    }
    return next;
  });
  if (releasePaths.length > 0) releaseHeldAttachments(releasePaths);
  announceCancelled(cancelled);
  noticeComputersLeft(left);
}

/**
 * `start` rejected: the launch never reached the host, so nothing was made.
 * No step failed: every step goes back to waiting (no made-up "0ms" on the
 * first one) and the card shows the refusal's plain sentence
 * (`isChatLaunchRefused`). Retry sends the same start again.
 */
export function markChatLaunchStartFailed(launchId: string, error: unknown): void {
  const message = chatLaunchErrorMessage(error);
  setEntries((entries) => {
    const current = entries[launchId];
    if (!current || current.hostSeen) return null;
    const nowIso = new Date().toISOString();
    return {
      ...entries,
      [launchId]: {
        ...current,
        startError: message,
        snapshot: {
          ...current.snapshot,
          phase: "failed",
          error: message,
          // A step this window finished itself (the project copy) stays done.
          stages: current.snapshot.stages.map((stage) => (stage.status === "pending" || stage.status === "done"
            ? stage
            : { ...stage, status: "pending", error: null, startedAt: null, endedAt: null, percent: null })),
          // The clock stops at the refusal, not at whenever the card is next drawn.
          endedAt: nowIso,
          updatedAt: nowIso,
        },
      },
    };
  });
}

/** Shows (or clears, with null) the wait for a sleeping DAEX Cloud computer on the launch's card. */
export function setChatLaunchWakeWait(launchId: string, text: string | null): void {
  setEntries((entries) => {
    const current = entries[launchId];
    if (!current || (current.waitingForWake ?? null) === text) return null;
    return { ...entries, [launchId]: { ...current, waitingForWake: text } };
  });
}

/** Retry after a failed `start`: put the optimistic card back to running. */
export function resetChatLaunchStartFailure(launchId: string): void {
  setEntries((entries) => {
    const current = entries[launchId];
    if (!current || current.startError == null) return null;
    return {
      ...entries,
      [launchId]: {
        ...current,
        startError: null,
        snapshot: {
          ...current.snapshot,
          phase: "running",
          error: null,
          stages: current.snapshot.stages.map((stage) => (stage.status === "failed"
            ? { ...stage, status: "pending", error: null, startedAt: null, endedAt: null }
            : stage)),
          endedAt: null,
          updatedAt: new Date().toISOString(),
        },
      },
    };
  });
}

/**
 * Optimistic queued message while the lane is still being set up. It stays in
 * the entry's snapshot (across host snapshots) until
 * `removeOptimisticQueuedMessage` — on delivery or on failure.
 */
export function appendOptimisticQueuedMessage(
  launchId: string,
  message: QueuedMessage,
): void {
  setEntries((entries) => {
    const current = entries[launchId];
    if (!current) return null;
    const unsent = unsentQueuedMessages.get(launchId) ?? [];
    if (!unsent.some((entry) => entry.id === message.id)) unsentQueuedMessages.set(launchId, [...unsent, message]);
    if (current.snapshot.queuedMessages.some((entry) => entry.id === message.id)) return null;
    return {
      ...entries,
      [launchId]: {
        ...current,
        snapshot: { ...current.snapshot, queuedMessages: [...current.snapshot.queuedMessages, message] },
      },
    };
  });
}

export function removeOptimisticQueuedMessage(launchId: string, messageId: string): void {
  const unsent = unsentQueuedMessages.get(launchId);
  if (unsent) {
    const rest = unsent.filter((entry) => entry.id !== messageId);
    if (rest.length) unsentQueuedMessages.set(launchId, rest);
    else unsentQueuedMessages.delete(launchId);
  }
  setEntries((entries) => {
    const current = entries[launchId];
    if (!current || !current.snapshot.queuedMessages.some((entry) => entry.id === messageId)) return null;
    return {
      ...entries,
      [launchId]: {
        ...current,
        snapshot: {
          ...current.snapshot,
          queuedMessages: current.snapshot.queuedMessages.filter((entry) => entry.id !== messageId),
        },
      },
    };
  });
}

export function removeChatLaunch(launchId: string, options: { keepHeldAttachments?: boolean } = {}): void {
  const unsentIds = new Set((unsentQueuedMessages.get(launchId) ?? []).map((message) => message.id));
  unsentQueuedMessages.delete(launchId);
  const restored = launchPromptRestored.delete(launchId);
  const keepHeld = Boolean(options.keepHeldAttachments) || restored;
  let releasePaths: string[] = [];
  setEntries((entries) => {
    const current = entries[launchId];
    if (keepHeld) {
      launchOwnedHeldPaths.delete(launchId);
    } else {
      releasePaths = takeLaunchHeldPaths(launchId, current?.snapshot, unsentIds);
    }
    if (!current) return null;
    const next = { ...entries };
    delete next[launchId];
    return next;
  });
  if (releasePaths.length > 0) releaseHeldAttachments(releasePaths);
}

const refreshingLaunchIds = new Set<string>();

/**
 * Re-read one launch from its host and apply it. Used when something else
 * (the transcript's finished setup card, the chat's own messages) says the
 * held snapshot is behind — a lost live event must not freeze the card, the
 * Work row and the slide-out. At most one read per launch is in flight. A
 * host that no longer has the launch (its retention ran out) drops the entry,
 * the same as a list re-read would.
 */
export function refreshChatLaunch(launchId: string | null | undefined): void {
  const entry = launchId ? chatLaunchStore.getState().entries[launchId] : undefined;
  const api = typeof window !== "undefined" ? window.ade?.chatLaunch : undefined;
  if (!entry || !entry.hostSeen || !api?.get || refreshingLaunchIds.has(entry.launchId)) return;
  // A launch with no machine has nowhere to be read from.
  const pin = entry.binding;
  if (!pin) return;
  const id = entry.launchId;
  const stamp = accountReadStamp();
  refreshingLaunchIds.add(id);
  let request: Promise<ChatLaunchSnapshot | null>;
  try {
    request = api.get({ launchId: id }, pin);
  } catch {
    refreshingLaunchIds.delete(id);
    return;
  }
  void Promise.resolve(request).then((snapshot) => {
    if ((entry.snapshot.cloud || snapshot?.cloud) && !isAccountReadCurrent(stamp)) return;
    const current = chatLaunchStore.getState().entries[id];
    if (!current) return;
    if (snapshot) applyChatLaunchSnapshot(current.binding, snapshot);
    else if (current.hostSeen) removeChatLaunch(id);
  }).catch(() => {
    // The next list re-read (resync, visibility) corrects it instead.
  }).finally(() => {
    refreshingLaunchIds.delete(id);
  });
}

const hydratingLaunchIds = new Set<string>();
/** Last `get` attempt per launch, so an unreachable machine is retried, not hammered. */
const hydrateAttemptedAt = new Map<string, number>();
/** Minimum gap between `chat.getLaunch` asks for one launch (store and card both use it). */
export const CHAT_LAUNCH_HYDRATE_RETRY_MS = 20_000;

/**
 * Learn about a launch this window did not start — a chat opened from another
 * device, whose setup card arrived in the synced transcript with no snapshot
 * to drive it. Without this the transcript card is a dead end: a truncated
 * error and no Retry. The owning machine still holds the failed record (only
 * completed and cancelled launches expire), so one `chat.getLaunch` against
 * the chat's own binding turns the payload card back into the live one.
 *
 * Idempotent and bounded: at most one read in flight, no read while an entry
 * already exists, and a short cooldown after a failed read so a card that
 * re-renders while the machine is offline does not poll.
 */
export function hydrateChatLaunchFromHost(launchId: string | null | undefined, binding: OpenProjectBinding | null): void {
  if (!launchId || chatLaunchStore.getState().entries[launchId] || hydratingLaunchIds.has(launchId)) return;
  const api = typeof window !== "undefined" ? window.ade?.chatLaunch : undefined;
  if (!api?.get || !binding) return;
  const last = hydrateAttemptedAt.get(launchId);
  if (last != null && Date.now() - last < CHAT_LAUNCH_HYDRATE_RETRY_MS) return;
  hydratingLaunchIds.add(launchId);
  const stamp = accountReadStamp();
  hydrateAttemptedAt.set(launchId, Date.now());
  let request: Promise<ChatLaunchSnapshot | null>;
  try {
    request = api.get({ launchId }, binding);
  } catch {
    hydratingLaunchIds.delete(launchId);
    return;
  }
  void Promise.resolve(request).then((snapshot) => {
    if (snapshot?.cloud && !isAccountReadCurrent(stamp)) return;
    // A concurrent snapshot may have landed first; `applyChatLaunchSnapshot`
    // merges, so the host's copy still wins when it is newer.
    if (snapshot) applyChatLaunchSnapshot(binding, snapshot);
  }).catch(() => {
    // The chat's machine is unreachable, or predates `chat.getLaunch`: the
    // payload card keeps its place and the cooldown lets a later render retry.
  }).finally(() => {
    hydratingLaunchIds.delete(launchId);
  });
}

/** A person's dismissal is kept for good; an automatic one never replaces it. */
export function dismissChatLaunches(launchIds: readonly string[], by: ChatLaunchDismissal = "person"): void {
  if (launchIds.length === 0) return;
  chatLaunchStore.setState((state) => {
    const next = { ...state.dismissed };
    let changed = false;
    for (const id of launchIds) {
      if (next[id] === "person" || next[id] === by || (next[id] === "notice" && by === "automatic")) continue;
      next[id] = by;
      changed = true;
    }
    return changed ? { dismissed: next } : state;
  });
}

/**
 * A chat pane on screen shows this launch's setup: the slide-out leaves it out
 * until the returned release runs (the pane left the launch, went off screen,
 * or unmounted). Counted, so two panes on the same launch both hold it.
 */
export function watchChatLaunch(launchId: string): () => void {
  chatLaunchStore.setState((state) => ({ watched: { ...state.watched, [launchId]: (state.watched[launchId] ?? 0) + 1 } }));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    chatLaunchStore.setState((state) => {
      const next = { ...state.watched };
      const left = (next[launchId] ?? 1) - 1;
      if (left > 0) next[launchId] = left;
      else delete next[launchId];
      return { watched: next };
    });
  };
}

/**
 * These launches' real chats are listed or gone: their stand-ins never bridge
 * again. Store-held so every Work surface in this window agrees, and so a
 * remounted surface does not restart a bridge the first one retired.
 */
export function retireChatLaunchBridges(launchIds: readonly string[]): void {
  if (launchIds.length === 0) return;
  chatLaunchStore.setState((state) => {
    const next = { ...state.bridgeRetired };
    let entries = state.entries;
    let changed = false;
    for (const id of launchIds) {
      if (next[id]) continue;
      next[id] = true;
      const entry = entries[id];
      if (entry?.unlistedCheck) {
        if (entries === state.entries) entries = { ...entries };
        entries[id] = { ...entry, unlistedCheck: undefined };
      }
      changed = true;
    }
    return changed ? { entries, bridgeRetired: next } : state;
  });
}

/**
 * A chat was deleted: retire the bridge of the launch that owns it in this
 * window, whether or not this window's roster ever listed the chat. Called for
 * every window (`useChatLaunchSync`), so a delete seen in one window cannot
 * leave another window's bridge showing the chat.
 */
export function retireChatLaunchBridgesForSession(sessionId: string): void {
  const launchIds = Object.values(chatLaunchStore.getState().entries)
    .filter((entry) => entry.snapshot.sessionId === sessionId)
    .map((entry) => entry.launchId);
  retireChatLaunchBridges(launchIds);
}

/** Wait for two post-launch list misses before asking the host for the individual chat. */
export const CHAT_LAUNCH_BRIDGE_UNLISTED_READS = 2;

/**
 * Whether a launch's stand-in still waits for the host's own row: its agent started,
 * its chat exists, and its bridge has not ended. Nothing here reads the clock: only
 * the reads (`noteChatLaunchSourceRead`), the roster listing the chat, or its deletion
 * end a bridge.
 */
export function chatLaunchAwaitsHostRow(
  source: Pick<ChatLaunchRowSource, "snapshot" | "pendingEndedAtMs" | "bridgeRetired">,
): boolean {
  const { snapshot, pendingEndedAtMs, bridgeRetired } = source;
  return pendingEndedAtMs != null
    && !bridgeRetired
    && snapshot.kind !== "lane"
    && Boolean(snapshot.sessionId)
    && snapshot.sessionCreated
    // No host lists the chat of a deleted lane any more.
    && !snapshot.cloud?.computerGone
    && isChatLaunchSucceeded(snapshot);
}

/** Whether a started chat on `bindingKey` still waits for its host's row, so that host's next read must be fresh. */
export function chatLaunchAwaitingHostRowOn(bindingKey: string): boolean {
  return chatLaunchRowSourcesNow().some((source) => source.bindingKey === bindingKey && chatLaunchAwaitsHostRow(source));
}

function launchHost(entry: ChatLaunchEntry): OpenProjectBinding | null {
  return entry.snapshot.cloud ? entry.snapshot.cloud.binding : entry.binding;
}

function currentUnlistedCheck(entry: ChatLaunchEntry): ChatLaunchEntry["unlistedCheck"] {
  const check = entry.unlistedCheck;
  return check && check.sessionId === entry.snapshot.sessionId && check.bindingKey === launchHost(entry)?.key
    ? check
    : undefined;
}

/**
 * An activity-ranked Work page can omit even the newest launch. A miss on a
 * read begun after launch is a reason to check, never proof the chat is gone.
 * Check the chat's own computer (which can differ for Cloud launches) without
 * delaying the roster or treating an unreachable host as an empty response.
 */
export async function noteChatLaunchSourceRead(
  bindingKey: string,
  startedAtMs: number,
  listedSessionIds: ReadonlySet<string>,
): Promise<void> {
  const checks: ChatLaunchEntry[] = [];
  chatLaunchStore.setState((state) => {
    let entries: Record<string, ChatLaunchEntry> | null = null;
    for (const entry of Object.values(state.entries)) {
      const { pendingEndedAtMs, snapshot } = entry;
      const sessionId = snapshot.sessionId;
      if (entry.bindingKey !== bindingKey || !sessionId || listedSessionIds.has(sessionId)) continue;
      if (pendingEndedAtMs == null || pendingEndedAtMs >= startedAtMs) continue;
      if (!chatLaunchAwaitsHostRow({ snapshot, pendingEndedAtMs, bridgeRetired: state.bridgeRetired[entry.launchId] })) continue;
      const pin = launchHost(entry);
      if (!pin) continue;
      const prior = currentUnlistedCheck(entry);
      if (prior && startedAtMs - prior.startedAtMs < 30_000) continue;
      entries ??= { ...state.entries };
      const next = { ...entry, unlistedReads: entry.unlistedReads + 1 };
      entries[entry.launchId] = next;
      if (next.unlistedReads >= CHAT_LAUNCH_BRIDGE_UNLISTED_READS) {
        next.unlistedCheck = { startedAtMs, bindingKey: pin.key, sessionId, row: prior?.row };
        checks.push(next);
      }
    }
    return entries ? { entries } : state;
  });
  await Promise.all(checks.map(async (entry) => {
    const { launchId, snapshot } = entry;
    const pin = launchHost(entry);
    if (!pin || !snapshot.sessionId) return;
    try {
      const row = await window.ade.sessions.get(snapshot.sessionId, pin, { authoritative: true });
      if (row !== null && row?.id !== snapshot.sessionId) return;
      // A newer lookup, a replaced launch, or a change of computer supersedes this answer.
      const state = chatLaunchStore.getState();
      const current = state.entries[launchId];
      if (!current || state.bridgeRetired[launchId] || current.bindingKey !== bindingKey
        || current.pendingEndedAtMs !== entry.pendingEndedAtMs || !entry.unlistedCheck
        || currentUnlistedCheck(current) !== entry.unlistedCheck) return;
      if (!row || row.archivedAt) {
        retireChatLaunchBridges([launchId]);
        return;
      }
      // The page still owns the handoff. Until it lists this chat, show the
      // actual status from the single-session read instead of a running stub.
      const updated = { ...current, unlistedCheck: { ...entry.unlistedCheck, row } };
      chatLaunchStore.setState({ entries: { ...state.entries, [launchId]: updated } });
    } catch (error) {
      // A later successful roster refresh can retry the lookup.
      console.warn("[chat-launch] session lookup failed", error);
    }
  }));
}

export function getChatLaunchEntry(launchId: string | null | undefined): ChatLaunchEntry | null {
  if (!launchId) return null;
  return chatLaunchStore.getState().entries[launchId] ?? null;
}

/**
 * True when a new-lane launch this window knows about owns the lane. Its
 * creation and a cancel's deletion are already on screen (the thread card or
 * the Launches slide-out), so generic "Lane created" / "Lane deleted" toasts
 * would only repeat them.
 */
export function isChatLaunchLane(laneId: string | null | undefined): boolean {
  if (!laneId) return false;
  const { entries } = chatLaunchStore.getState();
  for (const entry of Object.values(entries)) {
    if (entry.snapshot.laneId === laneId) return true;
  }
  return false;
}

/** Drop the departing account's in-memory copies. Its machine and its pending work stay untouched. */
export function clearAccountCloudLaunches(): void {
  const ids = new Set<string>(leftNotices.keys());
  for (const { launchId, snapshot } of Object.values(chatLaunchStore.getState().entries)) {
    if (snapshot.cloud) ids.add(launchId);
  }
  for (const [id, record] of localRecords) if (record.args.cloud) ids.add(id);
  if (!ids.size) return;
  for (const id of ids) {
    if (leftNotices.delete(id)) dismissToast(leftNoticeId(id));
    localRecords.delete(id);
    workGroupFlushes.delete(id);
    launchOwnedHeldPaths.delete(id);
    launchPromptRestored.delete(id);
    cancellingHere.delete(id);
    unsentQueuedMessages.delete(id);
    refreshingLaunchIds.delete(id);
    hydratingLaunchIds.delete(id);
    hydrateAttemptedAt.delete(id);
  }
  chatLaunchStore.setState((state) => {
    const entries = { ...state.entries };
    const watched = { ...state.watched };
    const dismissed = { ...state.dismissed };
    for (const id of ids) {
      delete entries[id];
      delete watched[id];
      delete dismissed[id];
    }
    return { entries, watched, dismissed, bridgeRetired: retiredWithin(state.bridgeRetired, entries),
      pendingWorkGroups: pendingWorkGroupsWithin(state.pendingWorkGroups, entries) };
  });
}

export function resetChatLaunchStoreForTests(): void {
  chatLaunchStore.setState({ entries: {}, dismissed: {}, bridgeRetired: {}, pendingWorkGroups: {}, watched: {} });
  workGroupFlushes.clear();
  localRecords.clear();
  launchOwnedHeldPaths.clear();
  launchPromptRestored.clear();
  cancellingHere.clear();
  unsentQueuedMessages.clear();
  refreshingLaunchIds.clear();
  hydratingLaunchIds.clear();
  hydrateAttemptedAt.clear();
  cachedOriginClientId = null;
}

/* ── Optimistic snapshot ──────────────────────────────────────────────── */

export function buildOptimisticChatLaunchSnapshot(args: {
  launch: ChatLaunchArgs & { laneId: string; laneName: string };
  includeFetch: boolean;
  /** Steps this window runs before the host has the launch (the project copy). */
  priorStages?: ChatLaunchStage[];
  nowIso?: string;
}): ChatLaunchSnapshot {
  return createChatLaunchSnapshot({
    launch: args.launch,
    laneId: args.launch.laneId,
    laneName: args.launch.laneName,
    includeFetch: args.includeFetch,
    ...(args.priorStages?.length ? { priorStages: args.priorStages } : {}),
    // The client cannot know whether a template or environment config applies;
    // the host's first snapshot adds the stage when one does.
    includeEnvironment: false,
    nowIso: args.nowIso ?? new Date().toISOString(),
  });
}

/* ── Hooks ─────────────────────────────────────────────────────────────── */

/** Before the host answers, a launch has nothing to cancel yet, unless `start` itself failed or this window copies the project first. */
export function useChatLaunchHostReady(launchId: string | null | undefined): boolean {
  return useStore(chatLaunchStore, (state) => {
    const entry = launchId ? state.entries[launchId] : undefined;
    return entry ? entry.hostSeen || entry.startError != null || chatLaunchCopyRuns(entry) : true;
  });
}

/**
 * The computer a launch copies its project to, while the launch runs. The chat
 * has no pin to it until the copy is there, so its label comes from here.
 */
export function useChatLaunchCopyComputer(launchId: string | null | undefined): string | null {
  return useStore(chatLaunchStore, (state) => {
    const entry = launchId ? state.entries[launchId] : undefined;
    if (!entry || entry.snapshot.cloud || !entry.snapshot.stages.some((stage) => stage.id === "clone")) return null;
    if (entry.binding?.kind === "remote" && entry.hostSeen) return entry.binding.runtimeName;
    return localRecords.get(entry.launchId)?.copyFirst?.job.machine.name
      ?? (entry.binding?.kind === "remote" ? entry.binding.runtimeName : null);
  });
}

export function useChatLaunchSnapshot(launchId: string | null | undefined): ChatLaunchSnapshot | null {
  return useStore(chatLaunchStore, (state) => (launchId ? state.entries[launchId]?.snapshot ?? null : null));
}

/** The machine a launch's calls go to: the one it started from, then the lane's own computer. */
export function useChatLaunchBinding(launchId: string | null | undefined): OpenProjectBinding | null {
  return useStore(chatLaunchStore, (state) => (launchId ? state.entries[launchId]?.binding ?? null : null));
}

const EMPTY_LANE_ID_SET: ReadonlySet<string> = new Set();
let cachedLaneIdEntries: Record<string, ChatLaunchEntry> | null = null;
let cachedLaneIds: ReadonlySet<string> = EMPTY_LANE_ID_SET;

function pendingLaunchLaneIdsOf(entries: Record<string, ChatLaunchEntry>): ReadonlySet<string> {
  if (entries === cachedLaneIdEntries) return cachedLaneIds;
  const ids = new Set<string>();
  for (const entry of Object.values(entries)) {
    if (entry.snapshot.kind !== "lane" && entry.snapshot.phase !== "cancelled") ids.add(entry.snapshot.laneId);
  }
  cachedLaneIdEntries = entries;
  // Keep the previous set's identity when membership did not change, so
  // consumers do not re-render on every stage tick.
  const same = ids.size === cachedLaneIds.size && [...ids].every((id) => cachedLaneIds.has(id));
  if (!same) cachedLaneIds = ids.size ? ids : EMPTY_LANE_ID_SET;
  return cachedLaneIds;
}

/** Lane ids reserved by chat launches that have not been cancelled. */
export function usePendingChatLaunchLaneIds(): ReadonlySet<string> {
  return useStore(chatLaunchStore, (state) => pendingLaunchLaneIdsOf(state.entries));
}

/* ── Narrow subscriptions ──────────────────────────────────────────────────
   A launch snapshot changes many times a second while files check out. The
   Work roster and the chat pane only care about a few fields, so they read
   through an equality gate and re-render only when those fields move. The
   setup card and the sidebar status line subscribe to the full snapshot. */

export function useChatLaunchSelector<T>(select: (state: ChatLaunchState) => T, isEqual: (a: T, b: T) => boolean): T {
  const cacheRef = useRef<{ value: T } | null>(null);
  const getSnapshot = (): T => {
    const next = select(chatLaunchStore.getState());
    const previous = cacheRef.current;
    if (previous && isEqual(previous.value, next)) return previous.value;
    cacheRef.current = { value: next };
    return next;
  };
  return useSyncExternalStore(chatLaunchStore.subscribe, getSnapshot, getSnapshot);
}

export type ChatLaunchRowSource = {
  snapshot: ChatLaunchSnapshot;
  /**
   * Where the chat runs: the entry's binding, or for an ADE Cloud launch the
   * project on its new computer once it is cloned there (`cloud.binding`).
   * The chat's calls route by this.
   */
  binding: OpenProjectBinding | null;
  /** The binding the launch is listed under (the project tab it started in). */
  bindingKey: string;
  pendingEndedAtMs?: number | null;
  bridgeRetired?: boolean;
  hostRow?: TerminalSessionSummary;
  pendingWorkGroup?: { workGroup: SessionWorkGroup | null };
  /** The person hid a CLI launch that stopped before its session: its lane stays, its row goes. */
  hidden?: boolean;
};

/** Every launch in this window as row sources, in launch-id order. */
export function chatLaunchRowSourcesNow(state: ChatLaunchState = chatLaunchStore.getState()): ChatLaunchRowSource[] {
  return Object.values(state.entries)
    .map((entry) => ({
      snapshot: entry.snapshot,
      // An ADE Cloud launch is listed where it started, and its chat lives on
      // the new computer: route there as soon as the project is cloned.
      binding: entry.snapshot.cloud?.binding ?? entry.binding,
      bindingKey: entry.bindingKey,
      pendingEndedAtMs: entry.pendingEndedAtMs,
      bridgeRetired: Boolean(state.bridgeRetired[entry.launchId]),
      hostRow: state.bridgeRetired[entry.launchId] ? undefined : currentUnlistedCheck(entry)?.row,
      ...(Object.prototype.hasOwnProperty.call(state.pendingWorkGroups, entry.launchId)
        ? { pendingWorkGroup: { workGroup: state.pendingWorkGroups[entry.launchId]! } }
        : {}),
      ...(entry.snapshot.kind === "cli" && entry.snapshot.phase === "failed" && state.dismissed[entry.launchId] === "person"
        ? { hidden: true }
        : {}),
    }))
    .sort((a, b) => a.snapshot.launchId.localeCompare(b.snapshot.launchId));
}

function rowSignature(source: ChatLaunchRowSource): string {
  const s = source.snapshot;
  const wg = source.pendingWorkGroup ? source.pendingWorkGroup.workGroup : s.workGroup;
  return [
    s.launchId,
    s.kind,
    s.sessionId ?? "",
    s.laneId,
    s.laneName,
    s.title,
    s.modelId ?? "",
    wg ? `${wg.id}\u0002${wg.name}\u0002${wg.icon ?? ""}\u0002${wg.color ?? ""}` : "",
    source.pendingWorkGroup ? "pending-wg" : "",
    s.lead ? JSON.stringify(s.lead) : "",
    s.orchestrationParentSessionId ?? "",
    s.spawnKind ?? "",
    (s.orchestrationParentSessionId || s.kind === "cli") && (s.cloud?.signIn || s.cloud?.approvalUrl) ? "asks" : "",
    s.startedAt,
    // What decides whether the roster lists a stand-in row (`shouldListChatLaunchRow`,
    // `chatLaunchAwaitsHostRow`) and its failed vs running status.
    s.phase === "cancelled" ? "cancelled" : s.phase === "failed" ? "failed" : "live",
    s.sessionCreated ? "created" : "reserved",
    isChatLaunchPending(s) ? "pending" : "started",
    isChatLaunchSucceeded(s) ? "succeeded" : "unsucceeded",
    s.cloud?.computerGone ? "gone" : "",
    source.pendingEndedAtMs ?? "",
    source.bridgeRetired ? "retired" : "",
    source.hidden ? "hidden" : "",
    source.bindingKey,
    source.binding?.key ?? "",
  ].join("\u0001");
}

const NO_ROW_SOURCES: ChatLaunchRowSource[] = [];

function sameRowSources(a: ChatLaunchRowSource[], b: ChatLaunchRowSource[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.hostRow !== b[i]!.hostRow || rowSignature(a[i]!) !== rowSignature(b[i]!)) return false;
  }
  return true;
}

/** Launches as the Work roster needs them: identity, lane, title — not stage ticks. */
export function useChatLaunchRowSources(): ChatLaunchRowSource[] {
  return useChatLaunchSelector((state) => chatLaunchRowSourcesNow(state), sameRowSources);
}

/**
 * Launches a chat may show as its own threads in setup, as
 * {@link useChatLaunchRowSources} gives them: the ones that report to it, or
 * for a Lead every one an agent started (`crewOf` picks its crew from them).
 */
export function useManagedChatLaunchSources(sessionId: string | null | undefined, isLead: boolean): ChatLaunchRowSource[] {
  return useChatLaunchSelector((state) => {
    const mayShow = ({ snapshot }: { snapshot: ChatLaunchSnapshot }) => {
      const parentId = unwrapParentSessionId(snapshot.orchestrationParentSessionId);
      return isLead ? parentId != null : parentId === sessionId && snapshot.spawnKind === "subagent";
    };
    // Every open chat asks: most have no such launch, and build no rows.
    if (!sessionId || !Object.values(state.entries).some(mayShow)) return NO_ROW_SOURCES;
    return chatLaunchRowSourcesNow(state).filter(mayShow);
  }, sameRowSources);
}

function samePaneSnapshot(a: ChatLaunchSnapshot | null, b: ChatLaunchSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aAgent = a.stages.find((stage) => stage.id === "agent");
  const bAgent = b.stages.find((stage) => stage.id === "agent");
  return a.launchId === b.launchId
    && a.kind === b.kind
    && a.phase === b.phase
    && a.sessionId === b.sessionId
    && a.sessionCreated === b.sessionCreated
    && a.agentStarted === b.agentStarted
    && a.modelId === b.modelId
    && a.laneId === b.laneId
    && a.laneName === b.laneName
    && (a.cloud != null) === (b.cloud != null)
    && a.cloud?.computerGone === b.cloud?.computerGone
    && (a.cloud?.binding?.key ?? null) === (b.cloud?.binding?.key ?? null)
    && (aAgent?.endedAt ?? aAgent?.startedAt ?? null) === (bAgent?.endedAt ?? bAgent?.startedAt ?? null)
    && a.prompt.text === b.prompt.text
    && a.prompt.displayText === b.prompt.displayText
    && a.prompt.attachments.length === b.prompt.attachments.length
    && a.queuedMessages.length === b.queuedMessages.length
    && a.queuedMessages.every((message, index) => (
      message.id === b.queuedMessages[index]?.id
      && (message.deliveryError ?? null) === (b.queuedMessages[index]?.deliveryError ?? null)
    ));
}

/**
 * The launch behind a chat pane, re-rendering only on what the pane acts on
 * (phase, session created, agent started, queued messages). The live setup
 * card reads the full snapshot on its own.
 */
export function useChatLaunchForPane(sessionId: string | null | undefined): ChatLaunchSnapshot | null {
  return useChatLaunchSelector(
    (state) => (sessionId ? state.entries[sessionId]?.snapshot ?? null : null),
    samePaneSnapshot,
  );
}

export type ChatLaunchRowState = {
  startedAt: string;
  /** A launch that still owns its chat's or CLI's first moments (see `isChatLaunchPending`). */
  pending: boolean;
  failed: boolean;
};

function sameRowState(a: ChatLaunchRowState | null, b: ChatLaunchRowState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.startedAt === b.startedAt && a.pending === b.pending && a.failed === b.failed;
}

/**
 * What a Work sidebar row needs from its launch: whether it is still being set
 * up and whether that failed. Changes a handful of times per launch, so a row
 * never re-renders on checkout progress; the moving status text subscribes on
 * its own through {@link useChatLaunchStatusLine}.
 */
export function useChatLaunchRowState(sessionId: string | null | undefined): ChatLaunchRowState | null {
  return useChatLaunchSelector((state) => {
    const snapshot = sessionId ? state.entries[sessionId]?.snapshot : undefined;
    if (!snapshot) return null;
    const pending = snapshot.kind !== "lane" && isChatLaunchPending(snapshot);
    return { startedAt: snapshot.startedAt, pending, failed: pending && snapshot.phase === "failed" };
  }, sameRowState);
}

export type LaneBackgroundSetupState = {
  launchId: string;
  laneId: string;
  state: "running" | "failed";
  done: number;
  total: number;
  currentLabel: string | null;
  /** When the step running now (else the background phase) began, ISO; the pill ticks from it. */
  since: string | null;
  failedLabel: string | null;
  error: string | null;
};

function sameBackgroundSetup(a: LaneBackgroundSetupState | null, b: LaneBackgroundSetupState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.launchId === b.launchId && a.state === b.state && a.done === b.done && a.total === b.total
    && a.currentLabel === b.currentLabel && a.since === b.since && a.failedLabel === b.failedLabel && a.error === b.error;
}

/**
 * A launch's background setup once its agent runs: still running, or failed.
 * Covers both template `phase: "background"` steps and blocking steps that
 * continue in the background after the user clicks Start now. Null before the
 * agent starts (the row's own "Setting up" covers that), and once they all
 * completed (success stays quiet).
 */
export function launchBackgroundSetup(snapshot: ChatLaunchSnapshot): LaneBackgroundSetupState | null {
  if (!snapshot.agentStarted && snapshot.phase !== "awaiting-client") return null;
  if (snapshot.phase === "cancelled") return null;
  const stage = snapshot.stages.find((entry) => entry.id === "environment");
  if (!stage) return null;
  const steps = stage.steps ?? [];
  const summary = steps.length ? summarizeBackgroundSetup(steps) : null;
  if (summary) {
    if (summary.state === "completed") return null;
    // The stage ended without a failed background step (cancelled, interrupted): nothing runs.
    if (summary.state === "running" && stage.status !== "running") return null;
    return {
      launchId: snapshot.launchId,
      laneId: snapshot.laneId,
      state: summary.state,
      done: summary.done,
      total: summary.total,
      currentLabel: summary.current?.label ?? null,
      since: summary.current?.startedAt ?? summary.startedAt,
      failedLabel: summary.failed?.label ?? null,
      error: summary.failed?.error ?? null,
    };
  }
  // Start now started the agent while blocking environment steps still run in
  // the background (no explicit `phase: "background"` steps on the template).
  if (snapshot.agentStarted && stage.status === "running") {
    const finished = new Set<LaneEnvInitStep["status"]>(["completed", "failed", "skipped"]);
    const runningStep = steps.find((step) => step.status === "running") ?? null;
    const done = steps.filter((step) => finished.has(step.status)).length;
    const total = Math.max(steps.length, 1);
    return {
      launchId: snapshot.launchId,
      laneId: snapshot.laneId,
      state: "running",
      done,
      total,
      currentLabel: runningStep?.label ?? stage.detail?.trim() ?? snapshot.templateName ?? null,
      since: runningStep?.startedAt ?? stage.startedAt,
      failedLabel: null,
      error: null,
    };
  }
  return null;
}

/**
 * Background setup of every launch whose agent runs, by session id and by lane
 * id: built once per store change (keyed on the entries' identity), so each
 * row's hook is a lookup instead of a scan of every launch.
 */
type BackgroundSetupIndex = {
  bySession: ReadonlyMap<string, LaneBackgroundSetupState>;
  byLane: ReadonlyMap<string, LaneBackgroundSetupState>;
};
const EMPTY_BACKGROUND_SETUP_INDEX: BackgroundSetupIndex = { bySession: new Map(), byLane: new Map() };
let cachedBackgroundSetupEntries: Record<string, ChatLaunchEntry> | null = null;
let cachedBackgroundSetupIndex: BackgroundSetupIndex = EMPTY_BACKGROUND_SETUP_INDEX;

function backgroundSetupIndexOf(entries: Record<string, ChatLaunchEntry>): BackgroundSetupIndex {
  if (entries === cachedBackgroundSetupEntries) return cachedBackgroundSetupIndex;
  const bySession = new Map<string, LaneBackgroundSetupState>();
  const byLane = new Map<string, LaneBackgroundSetupState>();
  for (const entry of Object.values(entries)) {
    const setup = launchBackgroundSetup(entry.snapshot);
    if (!setup) continue;
    // A chat's session id is its launch id; a CLI's is the session it reported.
    bySession.set(entry.launchId, setup);
    if (entry.snapshot.sessionId) bySession.set(entry.snapshot.sessionId, setup);
    if (!byLane.has(setup.laneId)) byLane.set(setup.laneId, setup);
  }
  cachedBackgroundSetupEntries = entries;
  cachedBackgroundSetupIndex = bySession.size ? { bySession, byLane } : EMPTY_BACKGROUND_SETUP_INDEX;
  return cachedBackgroundSetupIndex;
}

/** The background setup of the launch behind a Work row or chat (by its session id). */
export function useSessionBackgroundSetup(sessionId: string | null | undefined): LaneBackgroundSetupState | null {
  return useChatLaunchSelector(
    (state) => (sessionId ? backgroundSetupIndexOf(state.entries).bySession.get(sessionId) ?? null : null),
    sameBackgroundSetup,
  );
}

function sameBackgroundSetupMap(
  a: ReadonlyMap<string, LaneBackgroundSetupState>,
  b: ReadonlyMap<string, LaneBackgroundSetupState>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [laneId, setup] of a) {
    if (!sameBackgroundSetup(setup, b.get(laneId) ?? null)) return false;
  }
  return true;
}

/**
 * Every lane's background setup, for the Lanes sidebar. Empty while `enabled`
 * is false, so a parked Lanes page renders no pill and runs no ticker.
 */
export function useLaneBackgroundSetups(enabled: boolean): ReadonlyMap<string, LaneBackgroundSetupState> {
  return useChatLaunchSelector(
    (state) => (enabled ? backgroundSetupIndexOf(state.entries).byLane : EMPTY_BACKGROUND_SETUP_INDEX.byLane),
    sameBackgroundSetupMap,
  );
}

/** The background setup of a lane, from the launch that made it, for the Lanes tab. */
export function useLaneBackgroundSetup(laneId: string | null | undefined): LaneBackgroundSetupState | null {
  return useChatLaunchSelector(
    (state) => (laneId ? backgroundSetupIndexOf(state.entries).byLane.get(laneId) ?? null : null),
    sameBackgroundSetup,
  );
}

export type ChatLaunchQueuedState = {
  /** Messages still waiting to reach the chat. */
  count: number;
  /** At least one is being delivered right now (agent started, none failed). */
  sending: boolean;
  /** At least one failed its last delivery attempt. */
  failed: boolean;
};

function sameQueuedState(a: ChatLaunchQueuedState, b: ChatLaunchQueuedState): boolean {
  return a.count === b.count && a.sending === b.sending && a.failed === b.failed;
}

/**
 * The outbox state a session row shows: how many messages a launch still owes
 * this chat, whether delivery is in flight, and whether it failed. Structurally
 * shared, so a row re-renders only when one of those three changes — not on
 * every stage tick.
 */
export function useChatLaunchQueuedState(sessionId: string | null | undefined): ChatLaunchQueuedState {
  return useChatLaunchSelector((state) => {
    const snapshot = sessionId ? state.entries[sessionId]?.snapshot : undefined;
    const queued = snapshot?.queuedMessages ?? [];
    return {
      count: queued.length,
      sending: queued.length > 0
        && queued.every((message) => !message.deliveryError)
        && snapshot?.agentStarted === true,
      failed: queued.some((message) => Boolean(message.deliveryError)),
    };
  }, sameQueuedState);
}

/** The launch's one-line status ("Checking out files · 62%"); re-renders only when the text changes. */
export function useChatLaunchStatusLine(launchId: string | null | undefined): string | null {
  return useStore(chatLaunchStore, (state) => {
    const entry = launchId ? state.entries[launchId] : undefined;
    if (entry?.waitingForWake && entry.snapshot.phase === "running") return entry.waitingForWake;
    return entry ? chatLaunchStatusLine(entry.snapshot) : null;
  });
}

/**
 * A lane's setup now, as its launch words it ("Cloning repository · 62%"),
 * while a launch this window knows still sets the lane up; null once its
 * agent started, or with no such launch. For the cloud lane menu, so a
 * computer that is on but still cloning never reads as plainly ready.
 * Re-renders only when the text changes.
 */
export function useLaneSetupStatusLine(laneId: string | null | undefined): string | null {
  return useStore(chatLaunchStore, (state) => {
    if (!laneId) return null;
    for (const entry of Object.values(state.entries)) {
      const snapshot = entry.snapshot;
      if (snapshot.laneId !== laneId) continue;
      if (snapshot.phase !== "running" && snapshot.phase !== "awaiting-client") continue;
      if (isChatLaunchSucceeded(snapshot)) continue;
      if (entry.waitingForWake) return entry.waitingForWake;
      return chatLaunchStatusLine(snapshot);
    }
    return null;
  });
}
