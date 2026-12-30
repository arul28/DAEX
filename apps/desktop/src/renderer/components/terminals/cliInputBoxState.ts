import { useCallback, useSyncExternalStore } from "react";
import type { AgentChatLocalFileRef, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isTrackedAgentCliToolType } from "../../../shared/types/sessions";
import { useAppStore } from "../../state/appStore";
import { sendAgentCliText } from "./agentCliTypeSend";
import { BRAND } from "../../../shared/brand";

/**
 * State behind the Work input box for a running agent CLI: the person's
 * "terminal or box" choice, each session's draft and sent history, and the
 * queue of texts waiting for the CLI's prompt.
 *
 * The queue lives in this module, not in the box, so a text keeps going out
 * after the person switches to another session or tab. It is kept in
 * localStorage so a reload or a dropped connection does not lose it, and its
 * runner only exists while there is something to send: an empty queue costs
 * nothing.
 *
 * Every send goes to the session's own machine (`route.pin`), and the host
 * types it only at a free prompt (`chat.typeIntoCli` through
 * `sendAgentCliText`). A busy CLI
 * answers `deferred` and nothing is typed; the runner asks again a little
 * later.
 */

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** False when storage is full or unavailable, so the value is not kept. */
function writeStorage(key: string, value: string | null): boolean {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn("[cliInputBox] storage write failed", { key, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function readJsonArray(key: string): unknown[] {
  const raw = readStorage(key);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function randomId(): string {
  try {
    return globalThis.crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
}

// ---------------------------------------------------------------------------
// Terminal or box (one choice per person, every CLI session)
// ---------------------------------------------------------------------------

export type CliInputMode = "terminal" | "box";

const DEFAULT_CLI_INPUT_MODE: CliInputMode = "box";
const INPUT_MODE_KEY = "ade.work.cliInputMode";
const modeListeners = new Set<() => void>();
let cachedMode: CliInputMode | null = null;

function readMode(): CliInputMode {
  if (cachedMode) return cachedMode;
  const stored = readStorage(INPUT_MODE_KEY);
  cachedMode = stored === "terminal" || stored === "box" ? stored : DEFAULT_CLI_INPUT_MODE;
  return cachedMode;
}

export function setCliInputMode(mode: CliInputMode): void {
  if (readMode() === mode) return;
  cachedMode = mode;
  writeStorage(INPUT_MODE_KEY, mode);
  for (const listener of modeListeners) listener();
}

function subscribeMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => modeListeners.delete(listener);
}

export function useCliInputMode(): CliInputMode {
  return useSyncExternalStore(subscribeMode, readMode, () => DEFAULT_CLI_INPUT_MODE);
}

// ---------------------------------------------------------------------------
// Draft and history (per session)
// ---------------------------------------------------------------------------

const DRAFT_KEY_PREFIX = "ade.work.cliInputDraft.";
const HISTORY_KEY_PREFIX = "ade.work.cliInputHistory.";
const HISTORY_MAX = 50;
/** The ended-session continue box's draft (`WorkCliContinuationComposer`); same key. */
const CONTINUE_DRAFT_KEY_PREFIX = "ade.work.cliContinueDraft.";
/** Tells a mounted continue box that its draft gained text. */
export const CLI_CONTINUE_DRAFT_CHANGED_EVENT = "ade:cli-continue-draft-changed";

// Include unflushed keystrokes in Put back, including when a wake replaces
// the saved box or a late cancel finishes after the live box mounted.
const unsavedDrafts = new Map<string, string>();
const draftListeners = new Map<string, Set<() => void>>();

export function readCliInputDraft(sessionId: string): string {
  return unsavedDrafts.get(sessionId) ?? readStorage(`${DRAFT_KEY_PREFIX}${sessionId}`) ?? "";
}

function notifyDraft(sessionId: string) {
  for (const listener of draftListeners.get(sessionId) ?? []) listener();
}

export function useCliInputDraft(sessionId: string) {
  const subscribe = useCallback((listener: () => void) => {
    const listeners = draftListeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    draftListeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) draftListeners.delete(sessionId);
    };
  }, [sessionId]);
  const draft = useSyncExternalStore(subscribe, () => readCliInputDraft(sessionId));
  const setDraft = useCallback((text: string) => {
    unsavedDrafts.set(sessionId, text);
    notifyDraft(sessionId);
  }, [sessionId]);
  return [draft, setDraft] as const;
}

/** Whether the draft reached storage (a full storage refuses it). */
export function writeCliInputDraft(sessionId: string, text: string): boolean {
  const saved = writeStorage(`${DRAFT_KEY_PREFIX}${sessionId}`, text || null);
  if (saved) unsavedDrafts.delete(sessionId);
  else unsavedDrafts.set(sessionId, text);
  notifyDraft(sessionId);
  return saved;
}

/** Staged paths belong to one machine. Never store file bytes in a draft. */
export function readCliInputFiles(key: string): AgentChatLocalFileRef[] {
  return readJsonArray(`ade.work.cliInputFiles.${key}`).filter(isCliInputFile);
}

function isCliInputFile(file: unknown): file is AgentChatLocalFileRef {
  return !!file && typeof file === "object" && "path" in file && typeof file.path === "string"
    && "type" in file && (file.type === "image" || file.type === "file");
}

export function writeCliInputFiles(key: string, files: AgentChatLocalFileRef[]): boolean {
  return writeStorage(`ade.work.cliInputFiles.${key}`, files.length ? JSON.stringify(files) : null);
}

/** Sent texts, oldest first. */
export function readCliInputHistory(sessionId: string): string[] {
  return readJsonArray(`${HISTORY_KEY_PREFIX}${sessionId}`)
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .slice(-HISTORY_MAX);
}

function appendCliInputHistory(sessionId: string, text: string): void {
  const history = readCliInputHistory(sessionId);
  if (history[history.length - 1] === text) return;
  history.push(text);
  writeStorage(`${HISTORY_KEY_PREFIX}${sessionId}`, JSON.stringify(history.slice(-HISTORY_MAX)));
  historyVersion.set(sessionId, (historyVersion.get(sessionId) ?? 0) + 1);
}

const historyVersion = new Map<string, number>();
export function cliInputHistoryVersion(sessionId: string): number {
  return historyVersion.get(sessionId) ?? 0;
}

type ContinueDraft = { text: string; attachments: AgentChatLocalFileRef[] };

// Only the third slot is eligible for automatic delivery. During a manual
// submission, keep its rows separately so late arrivals stay independent.
function readContinuation(sessionId: string) {
  const [text, files, rows, submission, pending] = readJsonArray(`${CONTINUE_DRAFT_KEY_PREFIX}v2.${sessionId}`);
  return {
    text: typeof text === "string" ? text : readStorage(`${CONTINUE_DRAFT_KEY_PREFIX}${sessionId}`) ?? "",
    attachments: Array.isArray(files) ? files.filter(isCliInputFile) : [],
    submission: typeof submission === "string" ? submission : undefined,
    pendingItems: parseQueueRows(pending),
    items: parseQueueRows(rows),
  };
}

function combinedDraft(draft: ContinueDraft, rows: CliInputQueueItem[]): ContinueDraft {
  return {
    text: [draft.text, ...rows.map((item) => item.text)].filter(Boolean).join("\n\n"),
    attachments: [...draft.attachments, ...rows.flatMap((item) => item.attachments ?? [])],
  };
}

export function readCliContinueDraft(sessionId: string): ContinueDraft {
  const draft = readContinuation(sessionId);
  return combinedDraft(draft, [...draft.pendingItems, ...draft.items]);
}

// An edit replaces the displayed whole. Never auto-send part of a user's edit.
export function writeCliContinueDraft(
  sessionId: string,
  draft: ContinueDraft & { submission?: string; pendingItems?: CliInputQueueItem[] },
  items: CliInputQueueItem[] = [],
): boolean {
  const key = `${CONTINUE_DRAFT_KEY_PREFIX}${sessionId}`;
  const next = draft.text.trim() || draft.attachments.length || items.length || draft.submission
    ? JSON.stringify([draft.text, draft.attachments, items, draft.submission, draft.pendingItems]) : null;
  if (!writeStorage(`${CONTINUE_DRAFT_KEY_PREFIX}v2.${sessionId}`, next)) return false;
  if (readStorage(key) !== null) writeStorage(key, null);
  return true;
}

// The lock keeps a second window from mistaking an active submission for
// an interrupted one. The set covers the same window without Web Locks.
const pendingSubmissions = new Set<string>();

export async function submitCliContinueDraft(
  sessionId: string,
  draft: ContinueDraft,
  send: () => Promise<void> | void,
): Promise<void> {
  await requestQueueLock(sessionId, async () => {
    const original = readContinuation(sessionId);
    const pendingItems = [...original.pendingItems, ...original.items];
    const displayed = combinedDraft(original, pendingItems);
    if (displayed.text !== draft.text || JSON.stringify(displayed.attachments) !== JSON.stringify(draft.attachments)) {
      throw new Error("The draft changed. Review it before sending.");
    }
    const submission = randomId();
    if (!writeCliContinueDraft(sessionId, { ...original, submission, pendingItems })) {
      throw new Error("Couldn’t save this draft. Free up storage and try again.");
    }
    pendingSubmissions.add(submission);
    let delivered = false;
    try {
      await send();
      delivered = true;
    } finally {
      pendingSubmissions.delete(submission);
      const current = readContinuation(sessionId);
      // An edit replaces the marker. Never undo it, even on rejection.
      if (current.submission === submission) {
        if (delivered) writeCliContinueDraft(sessionId, { text: "", attachments: [] }, current.items);
        else writeCliContinueDraft(sessionId, original, [...original.items, ...current.items]);
      }
    }
  });
}

function appendToContinueDraft(sessionId: string, items: CliInputQueueItem[]): boolean {
  const existing = readContinuation(sessionId);
  if (!writeCliContinueDraft(sessionId, existing, [...existing.items, ...items])) return false;
  try {
    window.dispatchEvent(new CustomEvent(CLI_CONTINUE_DRAFT_CHANGED_EVENT, { detail: { sessionId } }));
  } catch {
    // No window events (tests): the continue box reads storage when it mounts.
  }
  return true;
}

// ---------------------------------------------------------------------------
// The queue (per session)
// ---------------------------------------------------------------------------

/**
 * `queued`: waits for the CLI's prompt. `sending`: being typed now.
 * `offline`: the CLI's machine is not connected; goes out when it is.
 * `unconfirmed`: the connection dropped mid-send, so it may or may not have
 * been typed; only the person can say, so it is never retried by itself.
 * `failed`: the host refused it; the person edits, retries or discards it.
 */
export type CliInputQueueState = "queued" | "sending" | "offline" | "unconfirmed" | "failed";

export type CliInputQueueItem = {
  id: string;
  text: string;
  attachments?: AgentChatLocalFileRef[];
  steer?: boolean;
  createdAt: number;
  state: CliInputQueueState;
  error: string | null;
  /** The window typing it, so two windows on one session do not both send it. */
  claimedBy: string | null;
  claimedAt: number | null;
};

const QUEUE_KEY_PREFIX = "ade.work.cliInputQueue.";
const WINDOW_ID = randomId();
/** A claim older than this is a window that went away mid-send. */
const CLAIM_STALE_MS = 60_000;
const EMPTY_QUEUE: readonly CliInputQueueItem[] = Object.freeze([]);

const queues = new Map<string, readonly CliInputQueueItem[]>();
const unsavedQueues = new Set<string>();
const queueListeners = new Map<string, Set<() => void>>();

function parseQueueItem(value: unknown): CliInputQueueItem | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.text !== "string" || !record.text.trim()) return null;
  const state: CliInputQueueState = record.state === "offline"
    || record.state === "unconfirmed"
    || record.state === "failed"
    || record.state === "sending"
    ? record.state
    : "queued";
  return {
    id: record.id,
    text: record.text,
    steer: record.steer === true,
    attachments: Array.isArray(record.attachments) ? record.attachments.filter(isCliInputFile) : undefined,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
    state,
    error: typeof record.error === "string" ? record.error : null,
    claimedBy: typeof record.claimedBy === "string" ? record.claimedBy : null,
    claimedAt: typeof record.claimedAt === "number" ? record.claimedAt : null,
  };
}

function parseQueueRows(rows: unknown): CliInputQueueItem[] {
  return Array.isArray(rows) ? rows.map(parseQueueItem).filter((item): item is CliInputQueueItem => !!item) : [];
}

function loadQueue(sessionId: string): readonly CliInputQueueItem[] {
  const rows = parseQueueRows(readJsonArray(`${QUEUE_KEY_PREFIX}${sessionId}`));
  if (!rows.length) return EMPTY_QUEUE;
  // A crash or a failed rollback can leave both copies on disk. Until the
  // continuation releases a row, its live copy cannot be claimed here.
  const draft = readContinuation(sessionId);
  const parked = new Set([...draft.items, ...draft.pendingItems].map((item) => item.id));
  const items = rows
    .filter((item) => (item.state !== "queued" && item.state !== "offline") || !parked.has(item.id))
    .map((item) => {
      // A send this window started before a reload, or one a window that went
      // away started: nobody can say whether it was typed.
      if (item.state !== "sending" || (item.claimedBy === WINDOW_ID && runners.get(sessionId)?.inFlight)) return item;
      const otherWindowStillOnIt = item.claimedBy !== WINDOW_ID
        && item.claimedAt != null
        && Date.now() - item.claimedAt < CLAIM_STALE_MS;
      if (otherWindowStillOnIt) return item;
      return {
        ...item,
        state: "unconfirmed" as const,
        error: `${BRAND.NAME} was interrupted while typing this. Check the terminal before sending it again.`,
        claimedBy: null,
        claimedAt: null,
      };
    });
  return items.length > 0 ? Object.freeze(items) : EMPTY_QUEUE;
}

function getQueue(sessionId: string): readonly CliInputQueueItem[] {
  let queue = queues.get(sessionId);
  if (!queue) {
    queue = loadQueue(sessionId);
    queues.set(sessionId, queue);
  }
  return queue;
}

function persistQueue(sessionId: string, items: readonly CliInputQueueItem[]): boolean {
  return writeStorage(`${QUEUE_KEY_PREFIX}${sessionId}`, items.length ? JSON.stringify(items) : null);
}

function publishQueue(sessionId: string, items: readonly CliInputQueueItem[]): void {
  queues.set(sessionId, items.length ? Object.freeze(items) : EMPTY_QUEUE);
  for (const listener of queueListeners.get(sessionId) ?? []) listener();
}

/** False when the queue could not be saved: it lives in this window only. */
function setQueue(sessionId: string, items: readonly CliInputQueueItem[]): boolean {
  const saved = persistQueue(sessionId, items);
  if (saved) unsavedQueues.delete(sessionId);
  else unsavedQueues.add(sessionId);
  publishQueue(sessionId, items);
  return saved;
}

function updateItem(sessionId: string, itemId: string, patch: Partial<CliInputQueueItem>): void {
  const queue = getQueue(sessionId);
  if (!queue.some((item) => item.id === itemId)) return;
  setQueue(sessionId, queue.map((item) => (item.id === itemId ? { ...item, ...patch } : item)));
}

function refreshQueue(sessionId: string): void {
  if (unsavedQueues.has(sessionId)) return;
  publishQueue(sessionId, loadQueue(sessionId));
}

// Live rosters also cover a queue first created by another window after load.
const liveRosters = new Set<Map<string, CliInputRoute>>();

if (typeof window !== "undefined") {
  window.addEventListener?.("storage", (event) => {
    if (event.key === null) {
      for (const id of queues.keys()) {
        refreshQueue(id);
        kickCliInputQueue(id);
      }
      return;
    }
    if (event.key.startsWith(`${CONTINUE_DRAFT_KEY_PREFIX}v2.`)) {
      const sessionId = event.key.slice(`${CONTINUE_DRAFT_KEY_PREFIX}v2.`.length);
      window.dispatchEvent(new CustomEvent(CLI_CONTINUE_DRAFT_CHANGED_EVENT, { detail: { sessionId } }));
      return;
    }
    if (!event.key.startsWith(QUEUE_KEY_PREFIX)) return;
    const sessionId = event.key.slice(QUEUE_KEY_PREFIX.length);
    const previous = queues.get(sessionId);
    if (previous) refreshQueue(sessionId);
    const runner = runners.get(sessionId);
    if (runner) {
      // Another window released a busy prompt. Keep its retry delay instead
      // of bouncing that row straight back and forth between two windows.
      const claim = previous?.find((item) => item.state === "sending");
      if (claim && event.oldValue && getQueue(sessionId).some((item) => item.id === claim.id && item.state === "queued")) {
        runner.busySince ??= Date.now();
        schedule(sessionId, runner, busyRetryDelayMs(runner.busySince));
        return;
      }
      kickCliInputQueue(sessionId);
      return;
    }
    for (const roster of liveRosters) {
      const route = roster.get(sessionId);
      if (route && getQueue(sessionId).length) {
        setCliInputRoute(sessionId, route);
        break;
      }
    }
  });
}

export function useCliInputQueue(sessionId: string): readonly CliInputQueueItem[] {
  return useSyncExternalStore(
    (listener) => {
      let listeners = queueListeners.get(sessionId);
      if (!listeners) {
        listeners = new Set();
        queueListeners.set(sessionId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners!.delete(listener);
      };
    },
    () => getQueue(sessionId),
    () => EMPTY_QUEUE,
  );
}

/**
 * Queue a text. False when it could not be saved (storage full): it still
 * sends from this window, but a reload before then loses it.
 */
export function enqueueCliInput(sessionId: string, text: string, attachments: AgentChatLocalFileRef[], steer = false): boolean {
  const item: CliInputQueueItem = {
    id: randomId(),
    text,
    ...(attachments.length ? { attachments } : {}),
    steer,
    createdAt: Date.now(),
    state: "queued",
    error: null,
    claimedBy: null,
    claimedAt: null,
  };
  const saved = setQueue(sessionId, [...getQueue(sessionId), item]);
  kickCliInputQueue(sessionId);
  return saved;
}

/** Persist the choice before dispatch. Inline sends share the session's one
 * runner with prompt sends, so an idle event cannot start a second write. */
export function steerCliInput(sessionId: string, itemId: string): void {
  const item = getQueue(sessionId).find((entry) => entry.id === itemId);
  if (item?.state !== "queued") return;
  updateItem(sessionId, itemId, { steer: true });
  kickCliInputQueue(sessionId);
}

/** Take a waiting text out of the queue (cancel or edit). A text being typed stays. */
export function removeCliInput(sessionId: string, itemId: string): CliInputQueueItem | null {
  const queue = getQueue(sessionId);
  const item = queue.find((entry) => entry.id === itemId) ?? null;
  if (!item || item.state === "sending") return null;
  setQueue(sessionId, queue.filter((entry) => entry.id !== itemId));
  kickCliInputQueue(sessionId);
  return item;
}

/** The person says send it (again): a failed or unconfirmed text goes back in line. */
export function retryCliInput(sessionId: string, itemId: string): void {
  updateItem(sessionId, itemId, { state: "queued", error: null, claimedBy: null, claimedAt: null });
  kickCliInputQueue(sessionId);
}

/**
 * The CLI has ended: whatever was still waiting moves into its continue box,
 * where sending it continues the session, instead of sitting here unseen.
 */
export function moveCliInputQueueToContinueDraft(sessionId: string): void {
  refreshQueue(sessionId);
  const queue = getQueue(sessionId);
  const waiting = queue.filter((item) => item.state !== "sending");
  if (waiting.length === 0) return;
  if (!appendToContinueDraft(sessionId, waiting)) return;
  setQueue(sessionId, queue.filter((item) => item.state === "sending"));
}

// The continuation and the live queue share a lock. Read both inside it:
// another window may have claimed a row while this window was waiting.
async function requestQueueLock(sessionId: string, run: () => void | Promise<void>): Promise<void> {
  const locks = window.navigator?.locks;
  if (!locks) return run();
  await locks.request(`${QUEUE_KEY_PREFIX}${sessionId}`, run);
}

function withQueueLock(sessionId: string, run: () => void): void {
  void requestQueueLock(sessionId, run).catch((error: unknown) => {
    console.warn("[cliInputBox] queue lock failed", { sessionId, error });
  });
}

// Resume the original queue, ahead of anything added during the restart.
// A draft typed in the ended box remains separate until the live box mounts.
function restoreContinuedQueue(sessionId: string): void {
  const draft = readContinuation(sessionId);
  if (!draft.items.length) return;
  const queue = getQueue(sessionId);
  const ids = new Set(queue.map((item) => item.id));
  const restored = draft.items.filter((item) => !ids.has(item.id));
  // Ordinary enqueue can send from memory. A transfer must first save the
  // destination and retire the source, or a later resume could send it again.
  const merged = [...restored, ...queue];
  if (!persistQueue(sessionId, merged)) return;
  if (!writeCliContinueDraft(sessionId, draft)) {
    persistQueue(sessionId, queue);
    return;
  }
  unsavedQueues.delete(sessionId);
  publishQueue(sessionId, merged);
}

/** Bring the person's own edits back as unsent text and machine-local files. */
export function restoreCliContinueDraft(
  sessionId: string,
  fileKey: string,
  onRestored?: (files: AgentChatLocalFileRef[]) => void,
): () => void {
  let cancelled = false;
  withQueueLock(sessionId, () => {
    if (cancelled) return;
    const stored = readContinuation(sessionId);
    if (stored.submission && pendingSubmissions.has(stored.submission)) return;
    // After a reload the host outcome is unknown. Recover the submitted
    // portion for manual review, never as an automatic retry.
    const draft = combinedDraft(stored, stored.pendingItems);
    if (!draft.text && !draft.attachments.length) return;
    // Either destination may already have been updated on a partial write.
    // A failed text write also leaves its merged value in unsavedDrafts.
    const files = readCliInputFiles(fileKey);
    for (const file of draft.attachments) {
      if (!files.some((existing) => existing.path === file.path)) files.push(file);
    }
    if (draft.attachments.length && !writeCliInputFiles(fileKey, files)) return;
    const before = readCliInputDraft(sessionId);
    const text = before === draft.text || before.endsWith(`\n\n${draft.text}`)
      ? before : [before, draft.text].filter(Boolean).join("\n\n");
    if (!draft.text || writeCliInputDraft(sessionId, text)) {
      writeCliContinueDraft(sessionId, { text: "", attachments: [] }, stored.items);
    }
    onRestored?.(files);
  });
  return () => { cancelled = true; };
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

export type CliInputRoute = {
  /** The CLI's machine. Null: the tab's own machine (unpinned route). */
  pin: OpenProjectBinding | null;
  /** The CLI's machine is known to be disconnected. */
  offline: boolean;
  busy?: boolean;
  blocked?: boolean;
  onDelivered?: (text: string) => void;
  /**
   * With no pin: the key of the project tab the CLI belongs to. An unpinned
   * call goes to whichever project is active, so a send waits while another
   * project is.
   */
  projectKey?: string | null;
};

type Runner = {
  route: CliInputRoute;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  /** When the CLI first answered "busy" for the text at the head, for backoff. */
  busySince: number | null;
};

const runners = new Map<string, Runner>();

/** Follow one machine's unfiltered roster, without opening any of its tabs. */
export function hydrateSavedCliInputQueues(
  sessions: readonly Pick<TerminalSessionSummary, "id" | "tracked" | "toolType" | "status" | "ptyId">[],
  pin: OpenProjectBinding,
  offline: boolean,
): () => void {
  const live = new Map<string, CliInputRoute>();
  const route = { pin, offline };
  liveRosters.add(live);
  for (const session of sessions) {
    if (!session.tracked || session.status !== "running" || !session.ptyId || !isTrackedAgentCliToolType(session.toolType)) continue;
    const id = session.id;
    live.set(id, route);
    const runner = runners.get(id);
    // A fresh roster must not override a mounted composer's holds or
    // continually restart the backoff on a busy prompt.
    if (runner?.route.pin && runner.route.pin.key !== pin.key) continue;
    const parked = readStorage(`${CONTINUE_DRAFT_KEY_PREFIX}v2.${id}`) && readContinuation(id).items.length > 0;
    if (!parked && runner?.route.pin && runner.route.offline === offline) continue;
    if (!parked && !queues.has(id) && !readStorage(`${QUEUE_KEY_PREFIX}${id}`)) continue;
    if (!parked && !getQueue(id).length) continue;
    setCliInputRoute(id, route);
  }
  return () => { liveRosters.delete(live); };
}

/** Busy CLI: ask often at first, then less, so a long turn is not polled hard. */
function busyRetryDelayMs(busySince: number): number {
  const waited = Date.now() - busySince;
  if (waited < 30_000) return 1_500;
  if (waited < 5 * 60_000) return 4_000;
  return 10_000;
}

const OFFLINE_RETRY_MS = 5_000;

/**
 * Where this session's texts go, and whether that machine is connected. The
 * box sets it while it is shown; the route stays after the box goes away, so
 * a queued text still reaches the CLI it was written for.
 */
export function setCliInputRoute(sessionId: string, route: CliInputRoute): void {
  const runner = runners.get(sessionId);
  if (runner) {
    // The Tools pane supplies only a pin and connectivity. Keep the live
    // composer's turn/card holds and delivery callback on that same machine.
    runner.route = route.pin && route.pin.key === runner.route.pin?.key
      ? { ...runner.route, ...route }
      : route;
  } else {
    runners.set(sessionId, { route, timer: null, inFlight: false, busySince: null });
  }
  kickCliInputQueue(sessionId, true);
}

// The host checks both the free prompt and native cards inside its delivery
// lock. Detached windows must not keep a stale snapshot of either condition.
export function detachCliInputBox(sessionId: string): void {
  const runner = runners.get(sessionId);
  if (!runner || (!runner.route.busy && !runner.route.blocked)) return;
  runner.route = { ...runner.route, busy: false, blocked: false };
  schedule(sessionId, runner, 1_500);
}

function schedule(sessionId: string, runner: Runner, delayMs: number): void {
  if (runner.timer) clearTimeout(runner.timer);
  runner.timer = setTimeout(() => {
    runner.timer = null;
    kickCliInputQueue(sessionId);
  }, delayMs);
}

/** Try the text at the head of the queue now (a send, a CLI that went idle, a reconnect). */
export function kickCliInputQueue(sessionId: string, liveRoute = false): void {
  const runner = runners.get(sessionId);
  if (!runner || (runner.inFlight && !liveRoute)) return;
  if (runner.timer) {
    clearTimeout(runner.timer);
    runner.timer = null;
  }
  const parked = liveRoute && readStorage(`${CONTINUE_DRAFT_KEY_PREFIX}v2.${sessionId}`) !== null;
  if (!parked && !getQueue(sessionId).length) return;
  // Only a live route can unpark rows. A retry timer or storage event may
  // still fire while the ended composer owns the draft.
  withQueueLock(sessionId, () => {
    refreshQueue(sessionId);
    if (liveRoute) {
      if (parked) restoreContinuedQueue(sessionId);
      const queue = getQueue(sessionId);
      if (!runner.route.offline && queue.some((item) => item.state === "offline")) {
        setQueue(sessionId, queue.map((item) => (item.state === "offline" ? { ...item, state: "queued" as const, error: null } : item)));
      }
    }
    // Claim synchronously, then release the lock during the host RPC.
    void step(sessionId);
  });
}

async function step(sessionId: string): Promise<void> {
  const runner = runners.get(sessionId);
  if (!runner || runner.inFlight) return;
  const queue = getQueue(sessionId);
  // Respect any other window's claim. An explicit steer can pass waiting
  // prompt sends, but cannot overtake an actual write or a blocking card.
  const head = queue.find((item) => item.state === "sending")
    ?? queue.find((item) => item.steer && (item.state === "queued" || item.state === "offline"))
    ?? queue[0];
  if (!head) {
    runner.busySince = null;
    return;
  }
  // These wait for the person: they may already have been typed, or the host refused them.
  if (head.state === "unconfirmed" || head.state === "failed") return;
  if (head.state === "sending") {
    // Another window is typing it; look again once its claim would be stale.
    const claimAge = head.claimedAt != null ? Date.now() - head.claimedAt : CLAIM_STALE_MS;
    if (claimAge < CLAIM_STALE_MS) {
      schedule(sessionId, runner, CLAIM_STALE_MS - claimAge + 500);
    } else {
      updateItem(sessionId, head.id, {
        state: "unconfirmed", claimedAt: null, claimedBy: null,
        error: "Check the terminal before sending this again.",
      });
    }
    return;
  }
  if (runner.route.offline) {
    // Nothing to ask while the machine is gone. A shown input box kicks the
    // queue when it reconnects; with the box hidden nothing follows the
    // connection, so look again on a timer too.
    if (head.state !== "offline") updateItem(sessionId, head.id, { state: "offline", error: null });
    // A roster follows this machine even with no mounted box. Its next
    // connected snapshot kicks the queue without a speculative offline send.
    for (const roster of liveRosters) {
      if (roster.get(sessionId)?.offline) return;
    }
    runner.route = { ...runner.route, offline: false };
    schedule(sessionId, runner, OFFLINE_RETRY_MS);
    return;
  }
  // Keep rows available for edit, removal and Steer during the active turn.
  // The mounted composer kicks the queue on idle. A detached queue falls back
  // to the host's own free-prompt check.
  if (runner.route.blocked || (runner.route.busy && !head.steer)) return;
  const appState = useAppStore.getState();
  if (!runner.route.pin && runner.route.projectKey
    && (appState.projectTransition != null || appState.projectBinding?.key !== runner.route.projectKey)) {
    // Another project is active: an unpinned send would reach that one.
    schedule(sessionId, runner, OFFLINE_RETRY_MS);
    return;
  }
  runner.inFlight = true;
  // In flight is always `sending`, even a retry while the machine looked
  // offline: Edit and Remove are off while a send may still reach the CLI.
  updateItem(sessionId, head.id, { state: "sending", error: null, claimedBy: WINDOW_ID, claimedAt: Date.now() });
  try {
    // Prompt sends use the host dedupe key. An uncertain steer requires a manual retry.
    const route = runner.route;
    const sent = await sendAgentCliText({
      sessionId,
      text: head.text,
      steer: head.steer,
      attachments: head.attachments,
      clientMessageId: head.id,
      pin: route.pin,
    });
    refreshQueue(sessionId);
    if (sent.kind === "typed") {
      setQueue(sessionId, getQueue(sessionId).filter((item) => item.id !== head.id));
      appendCliInputHistory(sessionId, head.text);
      route.onDelivered?.(head.text);
      runner.busySince = null;
      runner.inFlight = false;
      // The next text waits for the turn this one started to end; give the
      // CLI a moment to show it is busy before asking.
      if (getQueue(sessionId).length > 0) schedule(sessionId, runner, 1_500);
      return;
    }
    if (sent.kind === "ended") {
      updateItem(sessionId, head.id, { state: "queued", claimedBy: null, claimedAt: null });
      // The old PTY's answer can arrive after the live route was replaced.
      if (runner.route === route) moveCliInputQueueToContinueDraft(sessionId);
      runner.busySince = null;
      return;
    }
    if (sent.kind === "busy") {
      // Nothing was typed. Back in line, ask again shortly.
      updateItem(sessionId, head.id, { state: "queued", claimedBy: null, claimedAt: null });
      runner.busySince ??= Date.now();
      runner.inFlight = false;
      schedule(sessionId, runner, busyRetryDelayMs(runner.busySince));
      return;
    }
    if (sent.kind === "unconfirmed") {
      updateItem(sessionId, head.id, {
        state: "unconfirmed",
        error: "The connection dropped while this was being typed. Check the terminal before sending it again.",
        claimedBy: null,
        claimedAt: null,
      });
      return;
    }
    if (sent.kind === "switching") {
      // The window was mid project switch: nothing was typed. Back in line.
      updateItem(sessionId, head.id, { state: "queued", error: null, claimedBy: null, claimedAt: null });
      runner.inFlight = false;
      schedule(sessionId, runner, OFFLINE_RETRY_MS);
      return;
    }
    if (sent.kind === "offline") {
      updateItem(sessionId, head.id, { state: "offline", error: null, claimedBy: null, claimedAt: null });
      runner.inFlight = false;
      // The connection snapshot may not say so yet: look again on a timer too.
      schedule(sessionId, runner, OFFLINE_RETRY_MS);
      return;
    }
    updateItem(sessionId, head.id, {
      state: "failed",
      error: sent.error,
      claimedBy: null,
      claimedAt: null,
    });
  } finally {
    runner.inFlight = false;
    // A failed steer behind a queued row must not strand that row if the
    // turn ended during the write. Failed rows themselves require a retry.
    if (!runner.timer && getQueue(sessionId).some((item) => item.state === "queued")) {
      schedule(sessionId, runner, 1_500);
    }
  }
}

/** An `offline` item is retried by the runner itself; this is only for display. */
export function cliInputQueueSummary(items: readonly CliInputQueueItem[]): {
  waiting: number;
  needsAttention: boolean;
} {
  return {
    waiting: items.length,
    needsAttention: items.some((item) => item.state === "failed" || item.state === "unconfirmed"),
  };
}
