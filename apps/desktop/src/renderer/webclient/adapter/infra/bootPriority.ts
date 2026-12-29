/**
 * Chat first on a chat open.
 *
 * A page that opens on a chat (the Work tab, or a link to a chat or session)
 * sends about 70 reads at start. Before this gate, the chat's own reads (its
 * session row, then its history) waited behind usage totals, the model
 * catalog, provider status and the other heavy reads: a host runs a client's
 * reads a few at a time, and an older brain runs them one at a time. The
 * transcript then came last.
 *
 * On such a page, the reads in DEFERRED_READS wait until one of these:
 *  - the chat's history has arrived and the page has painted and gone idle;
 *  - the Work page has settled onto a blank New Thread draft (releases only
 *    `chat.modelCatalog`, `ai.getStatus`, and `chat.getSlashCommands`; other
 *    heavy reads and `whenBootPriorityOpen()` keep the original gate);
 *  - the Work page has its session list and no chat started to load its
 *    history within NO_CHAT_MS (the page shows a terminal, or no session);
 *  - the hard cap.
 * Every other read, and every write, goes at once. A deferred read goes once
 * the gate opens; nothing is sent twice and nothing is dropped.
 *
 * A "no read in flight" quiet rule does not work here: on a slow link the
 * page downloads the chat pane's code while no read is in flight, and the
 * gate opened before the chat asked for its history (measured at 150 ms RTT,
 * 5 Mbit/s).
 */

/** Reads that a chat does not need to paint. Matched by action, or by namespace with a trailing dot. */
const DEFERRED_READS: readonly string[] = [
  "usage.",
  "chat.modelCatalog",
  "chat.getSlashCommands",
  "chat.getParallelLaunchState",
  "modelPicker.",
  "ai.getStatus",
  "ai.listCursorCloudRepositories",
  "ai.cursorCloudFleet",
  "ai.getCursorCloudLaneSecretNames",
  "android.",
  "macDesktop.",
  "apple.",
  "computerUse.",
  "appControl.",
  "github.",
  "prs.",
  "jira.",
  "cto.",
  "archive.",
  "cloud.",
  "git.getOriginRemote",
  "git.getOpenPrForBranch",
];

/**
 * Deferred reads required immediately by a selected blank Work New Thread
 * draft (model catalog, provider auth status, slash commands). Every other
 * deferred read and `whenBootPriorityOpen()` remain under the original gate.
 */
const WORK_DRAFT_READS = new Set<string>([
  "chat.modelCatalog",
  "ai.getStatus",
  "chat.getSlashCommands",
]);

/**
 * After the Work page has its session list, this long without a chat history
 * read means no chat is on screen. It covers the download of the chat pane's
 * code on a slow link (about 280 KB compressed).
 */
const NO_CHAT_MS = 4_000;
/** The gate never holds a read longer than this after the first read. */
const HARD_CAP_MS = 12_000;
/** The read that tells the Work page what to show. */
const SESSION_LIST_READ = "work.listSessions";
/** The idle callback's own deadline, so a busy page still opens the gate. */
const IDLE_TIMEOUT_MS = 800;

export function isDeferredBootRead(action: string): boolean {
  return DEFERRED_READS.some((entry) => (entry.endsWith(".") ? action.startsWith(entry) : action === entry));
}

/** True when the page opened on a chat: the Work tab, or a link to a chat or session. */
function opensOnChat(): boolean {
  if (typeof window === "undefined" || !window.location) return false;
  const { pathname, search } = window.location;
  if (pathname === "/work" || pathname.startsWith("/work/")) return true;
  if (pathname === "/open") {
    const type = new URLSearchParams(search).get("type");
    return type === "session" || type === "chat";
  }
  return false;
}

type GateWaiter = {
  /** Null for `whenBootPriorityOpen()` (background work); action name for a deferred read. */
  action: string | null;
  resolve: () => void;
};

type Gate = {
  open: boolean;
  draftReadsOpen: boolean;
  /** Only an explicit draft selection takes priority over unfocused tiles. */
  draftHasPriority: boolean;
  waiters: GateWaiter[];
  historyStarted: boolean;
  historyGeneration: number;
  /** Last terminal-focused grid read that took over from the no-chat timer. */
  gridOwner: symbol | null;
  /** True while the latest active foreground chat effect is still focused (released on gate open). */
  activeHistoryStillFocused: (() => boolean) | null;
  noChatTimer: ReturnType<typeof setTimeout> | null;
  hardCapTimer: ReturnType<typeof setTimeout> | null;
  openingKind: "none" | "no_chat" | "history_settled" | "grid_settled";
};

let gate: Gate | null = null;

function getGate(): Gate {
  if (gate) return gate;
  const active = opensOnChat();
  gate = {
    open: !active,
    draftReadsOpen: !active,
    draftHasPriority: false,
    waiters: [],
    historyStarted: false,
    historyGeneration: 0,
    gridOwner: null,
    activeHistoryStillFocused: null,
    noChatTimer: null,
    hardCapTimer: null,
    openingKind: "none",
  };
  if (active) gate.hardCapTimer = setTimeout(openNow, HARD_CAP_MS);
  return gate;
}

function hasFocusedActiveHistory(current: Gate): boolean {
  return current.activeHistoryStillFocused !== null && current.activeHistoryStillFocused();
}

function clearNoChatTimer(current: Gate): void {
  if (current.noChatTimer) {
    clearTimeout(current.noChatTimer);
    current.noChatTimer = null;
  }
}

function openNow(): void {
  const current = getGate();
  if (current.open) return;
  current.open = true;
  current.draftReadsOpen = true;
  current.activeHistoryStillFocused = null;
  clearNoChatTimer(current);
  if (current.hardCapTimer) clearTimeout(current.hardCapTimer);
  current.hardCapTimer = null;
  for (const waiter of current.waiters.splice(0)) waiter.resolve();
}

function afterPaintThenIdle(run: () => void): void {
  const idle = () => {
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      window.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
    } else {
      setTimeout(run, 0);
    }
  };
  // Two frames: React commits the history, and the browser paints it.
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(idle));
  } else {
    idle();
  }
}

function openWhenSettled(
  kind: "no_chat" | "history_settled" | "grid_settled",
  expectedGeneration?: number,
): void {
  const current = getGate();
  if (current.open) return;
  if (kind === "no_chat") {
    if (current.openingKind !== "none" || current.historyStarted) return;
    current.openingKind = "no_chat";
    afterPaintThenIdle(() => {
      if (gate !== current || current.open) return;
      // Reject the stale no-chat idle callback once history starts or
      // openingKind changes — even if history already settled before this
      // callback runs — so history's own two-frame paint sequence owns opening.
      if (current.openingKind !== "no_chat" || current.historyStarted) return;
      openNow();
    });
    return;
  }
  const generation = expectedGeneration ?? current.historyGeneration;
  if (current.openingKind === "history_settled" || current.openingKind === kind) return;
  current.openingKind = kind;
  afterPaintThenIdle(() => {
    if (gate !== current || current.open) return;
    if (current.openingKind !== kind || current.historyGeneration !== generation) return;
    openNow();
  });
}

/**
 * Resolves when `action` may go. Resolves at once for a read the gate does not
 * hold, and for every read once the gate is open.
 */
export function waitForBootPriority(action: string): Promise<void> | null {
  const current = getGate();
  if (current.open || !isDeferredBootRead(action)) return null;
  // The person left the chat (for example, to Home or Bots) before it painted:
  // the page they look at now needs these reads, so open the full gate FIRST
  // before checking the draft-only shortcut.
  if (!opensOnChat()) {
    openNow();
    return null;
  }
  if (current.draftReadsOpen && WORK_DRAFT_READS.has(action)) return null;
  return new Promise<void>((resolve) => current.waiters.push({ action, resolve }));
}

/**
 * Resolves when the heavy reads may go: at once on a page that did not open on
 * a chat. For other startup work that must not compete with the chat, such as
 * the download of the other pages' code.
 */
export function whenBootPriorityOpen(): Promise<void> {
  const current = getGate();
  if (current.open) return Promise.resolve();
  return new Promise<void>((resolve) => current.waiters.push({ action: null, resolve }));
}

/**
 * Brackets a read the gate does not hold. When the Work page's session list
 * arrives and no chat has asked for its history, the no-chat timer starts.
 * Returns the end call.
 */
export function noteBootCriticalRead(action: string): () => void {
  const current = getGate();
  if (current.open || action !== SESSION_LIST_READ) return () => {};
  return () => {
    if (current.open || current.historyStarted || current.noChatTimer) return;
    current.noChatTimer = setTimeout(() => {
      current.noChatTimer = null;
      if (!current.historyStarted) openWhenSettled("no_chat");
    }, NO_CHAT_MS);
  };
}

/**
 * A visible chat pane started loading its history. Returns a one-shot
 * completion closure bound to the current gate and logical foreground open.
 *
 * Active tiles (`active !== false`) claim the latest `historyGeneration` and
 * retain ownership through paint+idle until superseded by a newer generation.
 * Their `isCurrent` predicate tracks current focus for unfocused precedence
 * (so demoting an active tile to terminal focus lets a visible unfocused tile
 * settle the gate), without blocking an unmounted/hidden active open from
 * releasing heavy reads once its RPC finishes when no newer chat took over.
 *
 * Unfocused visible tiles (`active: false`) yield to any currently focused
 * active chat or deliberate draft, but retain boot priority and can settle the
 * gate if no active chat owns focus (e.g. terminal focused or after demotion).
 */
export function noteChatHistoryStarted(
  options?: { active?: boolean; isCurrent?: () => boolean },
): () => void {
  const current = getGate();
  if (current.open) return () => {};
  const isActive = options?.active !== false;
  const isCurrent = options?.isCurrent;
  const stillCurrent = () => !isCurrent || isCurrent();

  if (isActive) {
    current.draftHasPriority = false;
    current.gridOwner = null;
    current.historyStarted = true;
    current.historyGeneration += 1;
    const generation = current.historyGeneration;
    current.activeHistoryStillFocused = () => (
      gate === current && !current.open && current.historyGeneration === generation && stillCurrent()
    );
    clearNoChatTimer(current);
    if (current.openingKind !== "none") current.openingKind = "none";
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      if (gate !== current || current.open) return;
      if (current.historyGeneration !== generation) return;
      openWhenSettled("history_settled", generation);
    };
  }

  const tile = Symbol();
  if (!hasFocusedActiveHistory(current) && !current.draftHasPriority) {
    current.gridOwner = tile;
    current.historyStarted = true;
    clearNoChatTimer(current);
    if (current.openingKind === "no_chat") current.openingKind = "none";
  }
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    if (gate !== current || current.open) return;
    if (hasFocusedActiveHistory(current) || current.draftHasPriority) return;
    // The grid can close while Work stays on a terminal. Its last owning
    // read still has to settle the gate, even after the tile unmounts.
    if (!stillCurrent() && current.gridOwner !== tile) return;
    // Grid idle is provisional. Keep the last active read eligible to
    // settle if New takes priority before the grid gets to paint.
    openWhenSettled("grid_settled");
  };
}

/**
 * Release only the three draft-essential reads (`chat.modelCatalog`,
 * `ai.getStatus`, `chat.getSlashCommands`) — both already queued and future
 * reads — once Work is on an actual selected blank New Thread draft.
 *
 * `whenBootPriorityOpen()` (background chunk downloads) and all other heavy
 * deferred reads (`prs.`, `github.`, `usage.`, `git.*`, `cloud.`, etc.) stay
 * under the original `NO_CHAT_MS` / `openWhenSettled` / `HARD_CAP_MS` gate.
 *
 * Without `{ deliberate: true }`, this is a no-op if a chat already started
 * loading its history (preserving chat-first priority for remembered or linked
 * chats). With `{ deliberate: true }` (explicit `+ New` / `Cmd+Shift+N` /
 * typing to claim the draft), draft reads are released even if an abandoned
 * chat's history read is still pending.
 */
export function noteWorkDraftVisible(options?: { deliberate?: boolean }): void {
  const current = getGate();
  if (current.open || current.draftHasPriority) return;
  if (current.historyStarted && !options?.deliberate) return;
  if (options?.deliberate) {
    current.draftHasPriority = true;
    if (current.openingKind === "grid_settled") current.openingKind = "none";
  }
  if (current.draftReadsOpen) return;
  current.draftReadsOpen = true;
  const remaining: GateWaiter[] = [];
  const released: GateWaiter[] = [];
  for (const waiter of current.waiters) {
    if (waiter.action != null && WORK_DRAFT_READS.has(waiter.action)) {
      released.push(waiter);
    } else {
      remaining.push(waiter);
    }
  }
  current.waiters = remaining;
  for (const waiter of released) waiter.resolve();
}

/**
 * Called when the Work view deactivates or unmounts. If the browser has left
 * chat routes (`!opensOnChat()`), opens the full gate immediately so queued or
 * coalesced heavy waiters (`prs.*`, `github.*`, `usage.*`, `whenBootPriorityOpen`)
 * unblock even if the destination route makes no new deferred read.
 */
export function noteLeftWorkSurface(): void {
  const current = getGate();
  if (!current.open && !opensOnChat()) openNow();
}

/** Test-only reset for unit tests covering the boot priority state machine. */
export function resetBootPriorityForTests(): void {
  if (gate?.noChatTimer) clearTimeout(gate.noChatTimer);
  if (gate?.hardCapTimer) clearTimeout(gate.hardCapTimer);
  gate = null;
}
