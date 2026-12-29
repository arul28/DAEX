import {
  BookmarkSimple,
  Check,
  MagnifyingGlass,
  SpinnerGap,
  X,
} from "@phosphor-icons/react";
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AgentChatFileRef,
  type DraftEntry,
  type DraftScheduleInput,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFTS,
  MAX_SCHEDULED_DRAFTS,
  type OpenProjectBinding,
} from "../../../shared/types";
import { cn } from "../ui/cn";
import { readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import { SmartTooltip } from "../ui/SmartTooltip";
import { ViewportOverlayPortal } from "../ui/ViewportOverlayHost";
import { Banner } from "../ui/notice/Banner";
import { DraftDetailPanel, type DraftBusyAction, type DraftLiveState } from "./DraftDetailPanel";
import { DetachedEditRow, DraftListRow } from "./DraftListRow";
import {
  attachmentName,
  base64FromDataUrl,
  draftAttachments,
  draftAttachmentsUnavailable,
  draftEntrySignature,
  draftMatchesQuery,
  groupDraftEntries,
  isAttachableEntry,
  isDraftableAttachment,
  isPendingSchedule,
  isScheduledEntry,
  needsAttention,
  sameAttachment,
} from "./draftsFormat";
import {
  NO_CHAT_MACHINE_MESSAGE,
  noChatMachineError,
  withChatPin,
} from "./chatMachinePin";
import { BRAND } from "../../../shared/brand";
import { useProjectPageShown } from "../../lib/projectPageShown";
import {
  isAccountOwnedCopyKey,
  isReadStillOwned,
  useAccountOwnedDropEpoch,
  useAccountOwnedReadEpoch,
} from "../../state/accountOwnedCaches";
import {
  accountReadStamp,
  isAccountReadCurrent,
  type AccountReadStamp,
} from "../../state/accountScopedStorage";

const DRAFTS_MENU_MAX_WIDTH = 380;
const DRAFTS_MENU_VIEWPORT_MARGIN = 16;
const DRAFTS_MENU_GAP = 10;
const MAX_SCOPED_ERRORS = 16;
/** Above this many rows the list offers a search field. */
const DRAFTS_SEARCH_MIN_ENTRIES = 7;

/** Held edits kept in memory at most; the oldest goes first. */
const MAX_HELD_EDITS = 32;

/** An unsaved detail edit of a row that is not open now. */
type HeldDraftEdit = {
  /** The row as it was when the edit started; a conflict compares to it. */
  base: DraftEntry;
  text: string;
  /** The full composer owner (machine, chat, scope, lane) the edit belongs to. */
  ownerKey: string;
  ownerBindingKey: string | null;
  accountStamp: AccountReadStamp;
};

/**
 * Held edits are kept by composer owner AND draft id: two chats can each hold
 * their own edit of the same draft, and neither replaces the other.
 */
function heldEditKey(ownerKey: string, draftId: string): string {
  return `${ownerKey}\u0001${draftId}`;
}

function withoutHeldEdit(held: Record<string, HeldDraftEdit>, key: string): Record<string, HeldDraftEdit> {
  if (!(key in held)) return held;
  const { [key]: _removed, ...rest } = held;
  return rest;
}

function withHeldEdit(held: Record<string, HeldDraftEdit>, key: string, value: HeldDraftEdit): Record<string, HeldDraftEdit> {
  const next = { ...withoutHeldEdit(held, key), [key]: value };
  const ids = Object.keys(next);
  while (ids.length > MAX_HELD_EDITS) {
    const oldest = ids.shift();
    if (oldest !== undefined) delete next[oldest];
  }
  return next;
}
/** The same saved version of a row: same text, same last write. */
function sameDraftVersion(a: DraftEntry, b: DraftEntry): boolean {
  return a.text === b.text && (a.updatedAt ?? a.createdAt) === (b.updatedAt ?? b.createdAt);
}

const COMPOSER_NOT_EMPTY_MESSAGE =
  "Your composer already has text or images. Send, save or clear them first, so nothing is replaced.";
const SAVE_EDIT_FIRST_MESSAGE = "Save your changes to this draft first. That action uses the saved text.";
const ARMED_SEND_MESSAGE = "A scheduled send stays armed until it goes out. Use Duplicate for an editable copy.";
const IMAGES_ELSEWHERE_MESSAGE =
  "These images live on the machine where this draft was made. Connect to that machine to use it.";
const CHANGED_ELSEWHERE_MESSAGE =
  "This draft changed on another device, so nothing was saved. Your text is still here. Check its new version, then save again.";
const LOCAL_RUNTIME_PROJECT_UNAVAILABLE_MESSAGE =
  "Local runtime project is not available for this window.";

export class DraftOperationSupersededError extends Error {
  readonly code = "draft_operation_superseded";
  constructor() {
    super("Draft operation was superseded by a newer owner or edit.");
    this.name = "DraftOperationSupersededError";
  }
}

export function isDraftOperationSupersededError(error: unknown): boolean {
  return error instanceof DraftOperationSupersededError
    || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "draft_operation_superseded");
}

export type ComposerDraftsExpectedOwner = {
  sessionId?: string | null;
  draftScopeKey: string | null;
  laneId?: string | null;
  bindingKey: string | null;
  accountStamp: AccountReadStamp;
  contentEditRev?: number;
};

type DraftsFullOwner = {
  sessionId: string | null;
  draftScopeKey: string | null;
  laneId: string | null;
  bindingKey: string | null;
  accountStamp: AccountReadStamp;
};

/**
 * Whether state or work bound to `bindingKey` under `stamp` is still owned by
 * the current account. Remote and unpinned (`null`) keys require the account
 * stamp to remain current (`isAccountReadCurrent`); this computer's own
 * (`local:`) copies stay across sign-out and across `local <-> remote` switches.
 */
function isDraftBindingStillOwned(bindingKey: string | null, stamp: AccountReadStamp): boolean {
  if (!bindingKey) return isAccountReadCurrent(stamp);
  return isReadStillOwned(bindingKey, stamp);
}

function sameAttachmentRefs(a: readonly AgentChatFileRef[], b: readonly AgentChatFileRef[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function draftsOwnerStorageKey(owner: Pick<DraftsFullOwner, "bindingKey" | "sessionId" | "draftScopeKey" | "laneId">): string {
  return `${owner.bindingKey ?? ""}\0${owner.sessionId ?? ""}\0${owner.draftScopeKey ?? ""}\0${owner.laneId ?? ""}`;
}

function sameDraftsFullOwner(a: DraftsFullOwner, b: DraftsFullOwner): boolean {
  return a.sessionId === b.sessionId
    && a.draftScopeKey === b.draftScopeKey
    && a.laneId === b.laneId
    && a.bindingKey === b.bindingKey
    && isDraftBindingStillOwned(a.bindingKey, a.accountStamp)
    && isDraftBindingStillOwned(b.bindingKey, b.accountStamp);
}

function withBoundedErrorEntry<T>(
  current: Record<string, T>,
  key: string,
  value: T | null,
): Record<string, T> {
  if (value === null) {
    if (!(key in current)) return current;
    const next = { ...current };
    delete next[key];
    return next;
  }
  const next = { ...current };
  delete next[key];
  next[key] = value;
  const keys = Object.keys(next);
  while (keys.length > MAX_SCOPED_ERRORS) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete next[oldest];
  }
  return next;
}

export type ComposerDraftsHandle = {
  activate: () => void;
  /** Save without clearing the active draft; used by keyboard history recall. */
  activatePreservingDraft: () => Promise<DraftEntry | null>;
  /** Save the composer as a scheduled draft, with its attachments staged. */
  activateScheduled: (
    input: DraftScheduleInput,
    expectedOwner?: ComposerDraftsExpectedOwner,
  ) => Promise<DraftEntry | null>;
  /** Consume the auto-saved entry when keyboard history restores its draft. */
  consume: (entry: DraftEntry) => Promise<boolean>;
  /** Re-read the list from the runtime (after an edit made elsewhere). */
  reload: () => void;
  handleMenuKeyDown: (event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
  }) => boolean;
};

export type DraftFilter = "all" | "drafts" | "scheduled" | "needs-you";

function normalizedProjectRoot(rootPath: string): string {
  return rootPath.trim().replace(/[\\/]+$/, "");
}

function hasLocalProjectRoot(
  session: Awaited<ReturnType<typeof window.ade.app.getWindowSession>>,
  rootPath: string,
): boolean {
  const expectedRoot = normalizedProjectRoot(rootPath);
  const sessionRoots = [
    session.binding?.kind === "local" ? session.binding.rootPath : null,
    session.project?.rootPath,
    ...session.openProjectTabs.map((project) => project.rootPath),
  ];
  return sessionRoots.some(
    (candidate) => candidate != null && normalizedProjectRoot(candidate) === expectedRoot,
  );
}

async function isStaleLocalDraftRequest(
  error: unknown,
  binding: OpenProjectBinding | null,
): Promise<boolean> {
  if (
    binding?.kind !== "local" ||
    !(error instanceof Error) ||
    !error.message.includes(LOCAL_RUNTIME_PROJECT_UNAVAILABLE_MESSAGE)
  ) {
    return false;
  }
  try {
    const session = await window.ade.app.getWindowSession();
    return !hasLocalProjectRoot(session, binding.rootPath);
  } catch {
    // Preserve the original runtime error when the window session cannot be read.
    return false;
  }
}

function draftErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message.trim() : "";
  if (!raw) return fallback;
  if (/requires elevated role|(?:list|create|delete|update|claim)Drafts?/i.test(raw)) {
    return "Drafts are temporarily unavailable on this computer.";
  }
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim() || fallback;
}

export type ComposerDraftsProps = {
  /** Raw draft text (used by direct callers/tests when `hasDraftText`/`getDraft` are omitted). */
  draft?: string;
  /** Boolean presence of non-whitespace draft text; decouples re-renders from per-keystroke edits. */
  hasDraftText?: boolean;
  /** Imperative reader for the latest draft text when saving. */
  getDraft?: () => string;
  /** Optional change subscription used only while an error banner is visible. */
  subscribeDraftChange?: (listener: () => void) => () => void;
  attachments?: AgentChatFileRef[];
  composerMachineBinding?: OpenProjectBinding | null;
  provider?: string | null;
  modelId?: string | null;
  active: boolean;
  /** False while the owning composer is parked behind another project or chat. */
  isVisible?: boolean;
  /** Active chat session id (or null for a new-thread draft) for full composer ownership. */
  sessionId?: string | null;
  /** Draft scope key for the active composer; guards late save completion from clearing another chat's draft. */
  draftScopeKey?: string | null;
  /** Active lane id for full composer ownership. */
  laneId?: string | null;
  /** Monotonic content edit revision reader (detects same-text retypes and replaced files). */
  getContentEditRev?: () => number;
  buttonVisible: boolean;
  shortcutLabel: string;
  disabled?: boolean;
  /** False while the composer cannot accept new attachments (e.g. machine transfer in flight). */
  canAcceptAttachments?: boolean;
  /** Human-readable reason shown when attachments cannot be accepted right now. */
  attachBlockedReason?: string | null;
  onDraftChange: (value: string) => void;
  onAddAttachment: (attachment: AgentChatFileRef) => boolean | void;
  onRemoveAttachment: (path: string) => void;
  /** Opens the schedule form for a draft the user picked out of the list. */
  onRequestSchedule?: ((entry: DraftEntry) => void) | undefined;
};

const ComposerDraftsInner = forwardRef<ComposerDraftsHandle, ComposerDraftsProps>(function ComposerDrafts({
  draft,
  hasDraftText,
  getDraft,
  subscribeDraftChange,
  attachments = [],
  composerMachineBinding = null,
  provider,
  modelId,
  active,
  isVisible = true,
  sessionId = null,
  draftScopeKey = null,
  laneId = null,
  getContentEditRev,
  buttonVisible,
  shortcutLabel,
  disabled = false,
  canAcceptAttachments = true,
  attachBlockedReason = null,
  onDraftChange,
  onAddAttachment,
  onRemoveAttachment,
  onRequestSchedule,
}, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Keyboard focus is in the menu, or was lost to the page when a part of it went away. */
  const focusIsInMenu = useCallback((): boolean => {
    if (typeof document === "undefined") return false;
    const active = document.activeElement;
    return !active || active === document.body || (menuRef.current?.contains(active) ?? false);
  }, []);
  /** The row whose detail just closed, to take focus back once the list shows. */
  const focusRowAfterDetailRef = useRef<string | null>(null);
  /** The detail that just opened takes focus (it was in the menu before). */
  const focusDetailOnOpenRef = useRef(false);
  /** Where focus was when the menu opened; it goes back there on close. */
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const operationInFlightRef = useRef(false);
  const operationSeqRef = useRef(0);
  const refreshSequenceRef = useRef(0);
  const latestDraftRef = useRef(draft ?? "");
  if (draft !== undefined) latestDraftRef.current = draft;
  const latestGetDraftRef = useRef(getDraft);
  latestGetDraftRef.current = getDraft;
  const readCurrentDraft = () => (latestGetDraftRef.current ? latestGetDraftRef.current() : latestDraftRef.current);
  const latestAttachmentsRef = useRef(attachments);
  latestAttachmentsRef.current = attachments;
  const latestGetContentEditRevRef = useRef(getContentEditRev);
  latestGetContentEditRevRef.current = getContentEditRev;
  // Local fallback edit counter for callers that don't supply `getContentEditRev`:
  // bumps on every draft prop change (only when not driven by `subscribeDraftChange`),
  // attachment entry change, or `subscribeDraftChange` notification.
  const localContentEditRevRef = useRef(0);
  const prevLocalDraftRef = useRef(draft);
  const prevLocalAttachmentsRef = useRef(attachments);
  if (!subscribeDraftChange) {
    if (prevLocalDraftRef.current !== draft) {
      prevLocalDraftRef.current = draft;
      localContentEditRevRef.current += 1;
    }
  } else {
    prevLocalDraftRef.current = draft;
  }
  if (!sameAttachmentRefs(prevLocalAttachmentsRef.current, attachments)) {
    prevLocalAttachmentsRef.current = attachments;
    localContentEditRevRef.current += 1;
  }
  const readContentEditRev = () => (
    latestGetContentEditRevRef.current ? latestGetContentEditRevRef.current() : localContentEditRevRef.current
  );
  const pageShown = useProjectPageShown();
  const draftsVisible = pageShown && isVisible;
  const draftsVisibleRef = useRef(draftsVisible);
  draftsVisibleRef.current = draftsVisible;
  const latestSessionIdRef = useRef(sessionId);
  latestSessionIdRef.current = sessionId;
  const latestDraftScopeKeyRef = useRef(draftScopeKey);
  latestDraftScopeKeyRef.current = draftScopeKey;
  const latestLaneIdRef = useRef(laneId);
  latestLaneIdRef.current = laneId;
  const latestCanAcceptAttachmentsRef = useRef(canAcceptAttachments);
  latestCanAcceptAttachmentsRef.current = canAcceptAttachments;
  const latestAttachBlockedReasonRef = useRef(attachBlockedReason);
  latestAttachBlockedReasonRef.current = attachBlockedReason;
  const latestComposerMachineBindingRef = useRef(composerMachineBinding);
  latestComposerMachineBindingRef.current = composerMachineBinding;
  /** The machine each draft saved here went to, for `consume`. */
  const savedDraftBindingsRef = useRef(new Map<string, OpenProjectBinding | null>());
  const [draftSnapshot, setDraftSnapshot] = useState<{
    entries: DraftEntry[];
    ownerBinding: OpenProjectBinding | null;
    accountStamp: AccountReadStamp;
  }>(() => ({
    entries: [],
    ownerBinding: null,
    accountStamp: accountReadStamp(),
  }));
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const updateMenuOpen = useCallback((next: boolean) => {
    menuOpenRef.current = next;
    setMenuOpen(next);
  }, []);
  const [filter, setFilter] = useState<DraftFilter>("all");
  const [openEntryState, setOpenEntryState] = useState<{
    entry: DraftEntry;
    /** The full composer owner that opened the row. */
    ownerKey: string;
    ownerBindingKey: string | null;
    accountStamp: AccountReadStamp;
  } | null>(null);
  /**
   * Unsaved detail edits of rows that are not open now, by composer owner and
   * draft id (`heldEditKey`), with the row each edit started from. Opening the row again brings its edit back.
   * They live only in memory, in this pane, and each shows only for the
   * composer owner that made it (back in the same chat, it is there again).
   * An account change clears them all.
   */
  const [heldEdits, setHeldEdits] = useState<Record<string, HeldDraftEdit>>({});
  const [editTextState, setEditTextState] = useState<{
    entryId: string;
    ownerBindingKey: string | null;
    accountStamp: AccountReadStamp;
    text: string;
  } | null>(null);
  const [highlightedState, setHighlightedState] = useState<{
    id: string | null;
    ownerBindingKey: string | null;
    accountStamp: AccountReadStamp;
  }>(() => ({ id: null, ownerBindingKey: null, accountStamp: accountReadStamp() }));
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<DraftBusyAction | null>(null);
  const [query, setQuery] = useState("");
  /** A row the runtime said is gone while it was open (an update found nothing). */
  const [missingEntryId, setMissingEntryId] = useState<string | null>(null);
  const latestEditTextStateRef = useRef(editTextState);
  latestEditTextStateRef.current = editTextState;
  const currentBindingKey = composerMachineBinding?.key ?? null;
  // Global account-drop counter (identical for local & remote bindings, so
  // switching local <-> remote on the same account never looks like a drop).
  const globalAccountDropEpoch = useAccountOwnedDropEpoch(true);
  // Per-copy read epoch used ONLY to trigger re-fetches for remote bindings
  // after an account drop (stays 0 for local copies).
  const remoteAccountReadEpoch = useAccountOwnedReadEpoch(currentBindingKey);
  const readCurrentOwner = useCallback((): DraftsFullOwner => ({
    sessionId: latestSessionIdRef.current ?? null,
    draftScopeKey: latestDraftScopeKeyRef.current ?? null,
    laneId: latestLaneIdRef.current ?? null,
    bindingKey: latestComposerMachineBindingRef.current?.key ?? null,
    accountStamp: accountReadStamp(),
  }), []);
  const currentOwnerKey = draftsOwnerStorageKey({
    bindingKey: currentBindingKey,
    sessionId,
    draftScopeKey,
    laneId,
  });
  const isBindingOwnerCurrent = useCallback((
    bindingKey: string | null,
    stamp: AccountReadStamp,
  ): boolean => (
    isDraftBindingStillOwned(bindingKey, stamp)
    && (latestComposerMachineBindingRef.current?.key ?? null) === bindingKey
  ), []);
  // Separate list-load errors (per binding) from mutation errors (per full
  // composer owner) so a list refresh never wipes a mutation error and errors
  // on one chat/project never overwrite or leak into another.
  const [listErrorsByBinding, setListErrorsByBinding] = useState<
    Record<string, { bindingKey: string | null; accountStamp: AccountReadStamp; message: string }>
  >({});
  const [mutationErrorsByOwner, setMutationErrorsByOwner] = useState<
    Record<string, { bindingKey: string | null; accountStamp: AccountReadStamp; message: string; guidance?: boolean }>
  >({});
  const setListError = useCallback((
    bindingKey: string | null,
    message: string | null,
    stamp: AccountReadStamp = accountReadStamp(),
  ) => {
    const key = bindingKey ?? "";
    setListErrorsByBinding((prev) => withBoundedErrorEntry(
      prev,
      key,
      message == null ? null : { bindingKey, accountStamp: stamp, message },
    ));
  }, []);
  const setMutationError = useCallback((
    owner: Pick<DraftsFullOwner, "bindingKey" | "sessionId" | "draftScopeKey" | "laneId">,
    message: string | null,
    stamp: AccountReadStamp = accountReadStamp(),
    /** A step the person takes (not a failure): shown as a hint, never reported. */
    guidance = false,
  ) => {
    const key = draftsOwnerStorageKey(owner);
    setMutationErrorsByOwner((prev) => withBoundedErrorEntry(
      prev,
      key,
      message == null ? null : { bindingKey: owner.bindingKey, accountStamp: stamp, message, ...(guidance ? { guidance } : {}) },
    ));
  }, []);
  const listErrorEntry = listErrorsByBinding[currentBindingKey ?? ""];
  const currentListError = listErrorEntry && isDraftBindingStillOwned(listErrorEntry.bindingKey, listErrorEntry.accountStamp)
    ? listErrorEntry.message
    : null;
  const mutationErrorEntry = mutationErrorsByOwner[currentOwnerKey];
  const currentMutationError = mutationErrorEntry && isDraftBindingStillOwned(mutationErrorEntry.bindingKey, mutationErrorEntry.accountStamp)
    ? mutationErrorEntry.message
    : null;
  const currentMutationIsGuidance = currentMutationError !== null && mutationErrorEntry?.guidance === true;
  const error = currentMutationError ?? currentListError;
  const openEntry = openEntryState
    && openEntryState.ownerKey === currentOwnerKey
    && openEntryState.ownerBindingKey === currentBindingKey
    && isDraftBindingStillOwned(openEntryState.ownerBindingKey, openEntryState.accountStamp)
    ? openEntryState.entry
    : null;
  const editText = openEntry
    && editTextState
    && editTextState.entryId === openEntry.id
    && editTextState.ownerBindingKey === currentBindingKey
    && isDraftBindingStillOwned(editTextState.ownerBindingKey, editTextState.accountStamp)
    ? editTextState.text
    : openEntry?.text ?? "";
  const setEditText = useCallback((nextText: string) => {
    if (!openEntry) return;
    setEditTextState({
      entryId: openEntry.id,
      ownerBindingKey: currentBindingKey,
      accountStamp: accountReadStamp(),
      text: nextText,
    });
  }, [currentBindingKey, openEntry]);
  const highlightedId = highlightedState.ownerBindingKey === currentBindingKey
    && isDraftBindingStillOwned(highlightedState.ownerBindingKey, highlightedState.accountStamp)
    ? highlightedState.id
    : null;
  const setHighlightedIdForBinding = useCallback((
    bindingKey: string | null,
    stamp: AccountReadStamp,
    updater: string | null | ((current: string | null) => string | null),
  ) => {
    setHighlightedState((prev) => {
      const current = prev.ownerBindingKey === bindingKey && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp)
        ? prev.id
        : null;
      const nextId = typeof updater === "function" ? updater(current) : updater;
      if (
        prev.ownerBindingKey === bindingKey
        && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp)
        && prev.id === nextId
      ) {
        return prev;
      }
      return { id: nextId, ownerBindingKey: bindingKey, accountStamp: stamp };
    });
  }, []);
  const effectiveMenuOpen = draftsVisible && menuOpen;
  const [saveReceiptState, setSaveReceiptState] = useState<{
    ownerKey: string;
    ownerBindingKey: string | null;
    accountStamp: AccountReadStamp;
    seq: number;
  } | null>(null);
  const saveReceiptVisible = saveReceiptState != null
    && saveReceiptState.ownerKey === currentOwnerKey
    && isDraftBindingStillOwned(saveReceiptState.ownerBindingKey, saveReceiptState.accountStamp);
  const saveReceiptKey = saveReceiptState?.seq ?? 0;
  const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0 });
  const draftableComposerAttachments = useMemo(
    () => attachments.filter(isDraftableAttachment),
    [attachments],
  );
  const entriesOwnerBinding = draftSnapshot.ownerBinding
    && isDraftBindingStillOwned(draftSnapshot.ownerBinding.key, draftSnapshot.accountStamp)
    ? draftSnapshot.ownerBinding
    : null;
  const entriesOwnerBindingKey = entriesOwnerBinding?.key ?? null;
  const entries = entriesOwnerBindingKey === currentBindingKey && entriesOwnerBinding != null
    ? draftSnapshot.entries
    : [];
  const hasDraft = hasDraftText !== undefined ? hasDraftText : (draft ?? "").trim().length > 0;
  const hasComposerContent = hasDraft || draftableComposerAttachments.length > 0;
  // The slot is always held, so the icons beside it never jump while typing;
  // with nothing to save and nothing saved, the button sits there inactive.
  const renderButton = buttonVisible;
  const attachmentSignature = attachments.map((attachment) => (
    `${attachment.type}:${attachment.path}`
  )).join("\n");

  const scheduledCount = entries.filter((entry) => isScheduledEntry(entry) && isPendingSchedule(entry) && !needsAttention(entry)).length;
  const needsYouCount = entries.filter(needsAttention).length;
  const plainDraftCount = entries.filter((entry) => !isScheduledEntry(entry)).length;
  const searchAvailable = entries.length >= DRAFTS_SEARCH_MIN_ENTRIES;
  const activeQuery = searchAvailable ? query.trim() : "";
  const visibleSections = useMemo(() => {
    const byFilter = filter === "drafts"
      ? entries.filter((entry) => !isScheduledEntry(entry))
      : filter === "scheduled"
        ? entries.filter((entry) => isScheduledEntry(entry) && !needsAttention(entry))
        : filter === "needs-you"
          ? entries.filter(needsAttention)
          : entries;
    return groupDraftEntries(activeQuery ? byFilter.filter((entry) => draftMatchesQuery(entry, activeQuery)) : byFilter);
  }, [activeQuery, entries, filter]);
  // Keyboard order follows the order on screen.
  const visibleEntries = useMemo(
    () => visibleSections.flatMap((section) => section.entries),
    [visibleSections],
  );
  const composerOccupied = hasDraft || attachments.length > 0;
  // Held edits whose row is not in a list that loaded for this owner: another
  // device (or a delete here) took the row, and the typed text is still here.
  const listLoadedForOwner = entriesOwnerBinding != null && currentListError === null;
  const detachedEdits = useMemo(() => {
    if (!listLoadedForOwner) return [];
    const liveIds = new Set(entries.map((entry) => entry.id));
    return Object.values(heldEdits).filter((held) => (
      held.ownerKey === currentOwnerKey
      && held.ownerBindingKey === currentBindingKey
      && isDraftBindingStillOwned(held.ownerBindingKey, held.accountStamp)
      && held.text !== held.base.text
      && !liveIds.has(held.base.id)
    ));
  }, [currentBindingKey, currentOwnerKey, entries, heldEdits, listLoadedForOwner]);
  // Unsaved text without its row still needs the list, so it counts as content.
  const nothingToShow = !hasComposerContent && entries.length === 0 && detachedEdits.length === 0;
  // A failed list read with no rows says nothing about what is saved, so the
  // panel must not claim "No drafts yet".
  const listUnavailable = entries.length === 0 && currentListError !== null;

  const detachedEditCount = detachedEdits.length;

  // The opened row against the list the runtime last sent: another device may
  // have edited, sent or taken it while it was open here.
  const liveOpenEntry = openEntry ? entries.find((entry) => entry.id === openEntry.id) ?? null : null;
  const openEditDirty = openEntry != null && editText !== openEntry.text;
  const openLiveState: DraftLiveState = !openEntry
    ? "current"
    : missingEntryId === openEntry.id || (!liveOpenEntry && !busy)
      ? "gone"
      : liveOpenEntry && liveOpenEntry.text !== openEntry.text
        ? "changed"
        : "current";
  // Another device changed the opened row: take its copy when nothing here is
  // unsaved, or when only its status moved. A text change over an unsaved edit
  // stays a conflict the panel shows; the edit is never overwritten.
  const liveOpenSignature = liveOpenEntry ? draftEntrySignature(liveOpenEntry) : null;
  const openEntrySignature = openEntry ? draftEntrySignature(openEntry) : null;
  useEffect(() => {
    if (!openEntry || !liveOpenEntry || liveOpenSignature === openEntrySignature) return;
    if (openEditDirty && liveOpenEntry.text !== openEntry.text) return;
    setOpenEntryState((current) => (
      current && current.entry.id === liveOpenEntry.id ? { ...current, entry: liveOpenEntry } : current
    ));
    if (!openEditDirty) {
      setEditTextState((current) => (
        current && current.entryId === liveOpenEntry.id ? { ...current, text: liveOpenEntry.text } : current
      ));
    }
    // Signatures stand for the two rows; their objects change on every refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveOpenSignature, openEntry?.id, openEntrySignature, openEditDirty]);

  const heldEditsRef = useRef(heldEdits);
  heldEditsRef.current = heldEdits;
  const latestOpenEntryStateRef = useRef(openEntryState);
  latestOpenEntryStateRef.current = openEntryState;
  const latestOwnerKeyRef = useRef(currentOwnerKey);
  latestOwnerKeyRef.current = currentOwnerKey;
  /** The held edit of a row, when it belongs to the owner shown now. */
  const readHeldEdit = useCallback((entryId: string): HeldDraftEdit | null => {
    const held = heldEditsRef.current[heldEditKey(latestOwnerKeyRef.current, entryId)];
    return held
      && held.ownerKey === latestOwnerKeyRef.current
      && held.ownerBindingKey === (latestComposerMachineBindingRef.current?.key ?? null)
      && isDraftBindingStillOwned(held.ownerBindingKey, held.accountStamp)
      ? held
      : null;
  }, []);
  /** Whether the person has typed into this row's copy without saving. */
  const hasUnsavedEdit = useCallback((entryId: string): boolean => {
    const current = latestEditTextStateRef.current;
    const open = latestOpenEntryStateRef.current;
    if (current && open && current.entryId === entryId && open.entry.id === entryId && open.ownerKey === latestOwnerKeyRef.current) {
      return current.text !== open.entry.text;
    }
    const held = readHeldEdit(entryId);
    return held != null && held.text !== held.base.text;
  }, [readHeldEdit]);
  /** Keep the open row's unsaved edit in memory before the detail closes. */
  const holdOpenEdit = useCallback(() => {
    const open = latestOpenEntryStateRef.current;
    const edit = latestEditTextStateRef.current;
    if (!open || !edit || edit.entryId !== open.entry.id || edit.text === open.entry.text) return;
    if (edit.ownerBindingKey !== open.ownerBindingKey) return;
    if (!isDraftBindingStillOwned(open.ownerBindingKey, open.accountStamp)) return;
    const held: HeldDraftEdit = {
      base: open.entry,
      text: edit.text,
      ownerKey: open.ownerKey,
      ownerBindingKey: open.ownerBindingKey,
      accountStamp: open.accountStamp,
    };
    setHeldEdits((current) => withHeldEdit(current, heldEditKey(open.ownerKey, open.entry.id), held));
  }, []);

  const latestEntriesRef = useRef(entries);
  latestEntriesRef.current = entries;
  const highlightedEntry = useMemo(
    () => visibleEntries.find((entry) => entry.id === highlightedId) ?? visibleEntries[0] ?? null,
    [visibleEntries, highlightedId],
  );

  const refresh = useCallback(async (
    bindingOverride?: OpenProjectBinding | null,
  ) => {
    const capturedBinding = bindingOverride === undefined
      ? latestComposerMachineBindingRef.current
      : bindingOverride;
    const capturedKey = capturedBinding?.key ?? null;
    const readStamp = accountReadStamp();
    const sequence = ++refreshSequenceRef.current;
    try {
      const next = await withChatPin(capturedBinding, (chatPin) => window.ade.agentChat.drafts.list(chatPin));
      if (sequence !== refreshSequenceRef.current) return;
      if (!isBindingOwnerCurrent(capturedKey, readStamp)) return;
      setDraftSnapshot({
        entries: next,
        ownerBinding: capturedBinding,
        accountStamp: readStamp,
      });
      // No pick falls back to the first row on screen (`highlightedEntry`).
      setHighlightedIdForBinding(capturedKey, readStamp, (current) => (
        current && next.some((entry) => entry.id === current)
          ? current
          : null
      ));
      setListError(capturedKey, null, readStamp);
    } catch (refreshError) {
      if (sequence !== refreshSequenceRef.current) return;
      if (!isDraftBindingStillOwned(capturedKey, readStamp)) return;
      if (await isStaleLocalDraftRequest(refreshError, capturedBinding)) {
        return;
      }
      if (sequence !== refreshSequenceRef.current || !isDraftBindingStillOwned(capturedKey, readStamp)) return;
      setListError(capturedKey, draftErrorMessage(refreshError, "Could not load drafts."), readStamp);
    }
  }, [isBindingOwnerCurrent, setHighlightedIdForBinding, setListError]);

  // Dismiss body-portaled Drafts menu when parked or when composer ownership
  // changes so a hidden project or another chat never sees a stale detail sheet.
  useEffect(() => {
    if (draftsVisible) return;
    // The pane keeps its owner while hidden: an open edit waits in memory.
    holdOpenEdit();
    updateMenuOpen(false);
    setOpenEntryState(null);
    setEditTextState(null);
    setQuery("");
  }, [draftsVisible, holdOpenEdit, updateMenuOpen]);

  useEffect(() => {
    // An open edit stays in memory under the owner that made it, so it comes
    // back when this composer shows that chat again.
    holdOpenEdit();
    updateMenuOpen(false);
    setOpenEntryState(null);
    setEditTextState(null);
    setMissingEntryId(null);
    setQuery("");
    setSaveReceiptState((prev) => (prev && prev.ownerKey === currentOwnerKey ? prev : null));
  }, [currentOwnerKey, holdOpenEdit, updateMenuOpen]);

  // Drop ONLY account-owned (remote/unpinned) drafts state on a real account
  // switch or sign-out. Switching local <-> remote on the same account never
  // bumps `globalAccountDropEpoch`, so local claims and errors stay intact.
  const prevGlobalAccountDropEpochRef = useRef(globalAccountDropEpoch);
  useEffect(() => {
    if (prevGlobalAccountDropEpochRef.current === globalAccountDropEpoch) return;
    prevGlobalAccountDropEpochRef.current = globalAccountDropEpoch;
    for (const [id, binding] of savedDraftBindingsRef.current) {
      if (!binding || isAccountOwnedCopyKey(binding.key)) {
        savedDraftBindingsRef.current.delete(id);
      }
    }
    setDraftSnapshot((current) => (
      isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
        ? current
        : { entries: [], ownerBinding: null, accountStamp: accountReadStamp() }
    ));
    setListErrorsByBinding((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, entry] of Object.entries(prev)) {
        if (isDraftBindingStillOwned(entry.bindingKey, entry.accountStamp)) next[key] = entry;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setMutationErrorsByOwner((prev) => {
      let changed = false;
      const next: typeof prev = {};
      for (const [key, entry] of Object.entries(prev)) {
        if (isDraftBindingStillOwned(entry.bindingKey, entry.accountStamp)) next[key] = entry;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setSaveReceiptState((prev) => (
      prev && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp) ? prev : null
    ));
    setOpenEntryState((prev) => (
      prev && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp) ? prev : null
    ));
    setEditTextState((prev) => (
      prev && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp) ? prev : null
    ));
    // Held edits are typed text of the last account: none of them stays.
    setHeldEdits({});
    setHighlightedState((prev) => (
      isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp)
        ? prev
        : { id: null, ownerBindingKey: null, accountStamp: accountReadStamp() }
    ));
    const liveBindingKey = latestComposerMachineBindingRef.current?.key ?? null;
    if (!liveBindingKey || isAccountOwnedCopyKey(liveBindingKey)) {
      refreshSequenceRef.current += 1;
      operationSeqRef.current += 1;
      updateMenuOpen(false);
    }
  }, [globalAccountDropEpoch, updateMenuOpen]);

  useEffect(() => {
    if (active && draftsVisible) void refresh();
  }, [active, remoteAccountReadEpoch, currentBindingKey, draftsVisible, refresh]);

  useEffect(() => {
    if (!saveReceiptVisible) return;
    const timer = window.setTimeout(() => setSaveReceiptState(null), 900);
    return () => window.clearTimeout(timer);
  }, [saveReceiptKey, saveReceiptVisible]);

  // Clear ONLY the current owner's mutation error when that owner edits its
  // composer text/attachments (never touching another owner's error or list errors).
  const prevEditClearRef = useRef<{ ownerKey: string; attachmentSig: string; draft: string | undefined; hasDraft: boolean }>({
    ownerKey: currentOwnerKey,
    attachmentSig: attachmentSignature,
    draft,
    hasDraft,
  });
  useEffect(() => {
    const prev = prevEditClearRef.current;
    prevEditClearRef.current = { ownerKey: currentOwnerKey, attachmentSig: attachmentSignature, draft, hasDraft };
    if (prev.ownerKey !== currentOwnerKey) return;
    if (prev.attachmentSig === attachmentSignature && prev.draft === draft && prev.hasDraft === hasDraft) return;
    setMutationError(readCurrentOwner(), null);
    // Without a change subscription, a text edit closes the list here.
    if (!subscribeDraftChange && prev.draft !== draft && menuOpenRef.current) updateMenuOpen(false);
  }, [attachmentSignature, currentOwnerKey, draft, hasDraft, readCurrentOwner, setMutationError, subscribeDraftChange, updateMenuOpen]);

  useEffect(() => {
    if (!subscribeDraftChange) return undefined;
    return subscribeDraftChange(() => {
      localContentEditRevRef.current += 1;
      setMutationError(readCurrentOwner(), null);
      // Any edit of the composer text (also one that empties it) gives the keys
      // back to the composer: a key that edited the text never acts on a row next.
      if (menuOpenRef.current) updateMenuOpen(false);
    });
  }, [readCurrentOwner, setMutationError, subscribeDraftChange, updateMenuOpen]);

  useEffect(() => {
    if (!effectiveMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node) || menuRef.current?.contains(event.target as Node)) return;
      updateMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [effectiveMenuOpen, updateMenuOpen]);

  // Dismiss the drafts menu when the user starts typing (or attaches a file)
  // even if a `drafts.list` error is shown alongside older cached entries, so
  // the composer's keys are the composer's again. The list may still be opened
  // on purpose over a composer that already has content (the count button);
  // only a change from empty to not empty closes it. Keep it open for an
  // active mutation error.
  const prevHasComposerContentRef = useRef(hasComposerContent);
  useEffect(() => {
    const wasEmpty = !prevHasComposerContentRef.current;
    prevHasComposerContentRef.current = hasComposerContent;
    if (menuOpen && hasComposerContent && wasEmpty && !currentMutationError) {
      updateMenuOpen(false);
    }
  }, [currentMutationError, hasComposerContent, menuOpen, updateMenuOpen]);

  // An empty list closes, unless it still holds unsaved text (an open row or
  // an edit whose row went away), so that text always stays in reach.
  const listHoldsUnsavedText = openEntry != null || detachedEdits.length > 0;
  useEffect(() => {
    if (menuOpen && entries.length === 0 && !busy && !error && !listHoldsUnsavedText) {
      updateMenuOpen(false);
    }
  }, [busy, entries.length, error, listHoldsUnsavedText, menuOpen, updateMenuOpen]);

  useLayoutEffect(() => {
    if (!effectiveMenuOpen) return;
    const updatePosition = () => {
      const anchor = rootRef.current?.getBoundingClientRect();
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const width = Math.min(DRAFTS_MENU_MAX_WIDTH, window.innerWidth - (DRAFTS_MENU_VIEWPORT_MARGIN * 2));
      const maxLeft = Math.max(DRAFTS_MENU_VIEWPORT_MARGIN, window.innerWidth - width - DRAFTS_MENU_VIEWPORT_MARGIN);
      const menuHeight = menu.getBoundingClientRect().height;
      const above = anchor.top - DRAFTS_MENU_GAP - menuHeight;
      const below = anchor.bottom + DRAFTS_MENU_GAP;
      const maxTop = Math.max(DRAFTS_MENU_VIEWPORT_MARGIN, window.innerHeight - menuHeight - DRAFTS_MENU_VIEWPORT_MARGIN);
      let top = above;
      if (above < DRAFTS_MENU_VIEWPORT_MARGIN) {
        top = below + menuHeight <= window.innerHeight - DRAFTS_MENU_VIEWPORT_MARGIN
          ? below
          : Math.min(Math.max(DRAFTS_MENU_VIEWPORT_MARGIN, above), maxTop);
      }
      setMenuPosition({
        left: Math.min(Math.max(DRAFTS_MENU_VIEWPORT_MARGIN, anchor.right - width), maxLeft),
        top,
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(updatePosition);
    if (resizeObserver && menuRef.current) {
      resizeObserver.observe(menuRef.current);
    }
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [effectiveMenuOpen, entries.length, error]);

  useEffect(() => {
    if (!draftsVisible) return undefined;
    const handleFocus = () => {
      if ((active || effectiveMenuOpen) && draftsVisibleRef.current && document.visibilityState === "visible") {
        void refresh();
      }
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleFocus);
    };
  }, [active, draftsVisible, effectiveMenuOpen, refresh]);

  /**
   * Persist the composer as a draft. Shared by the plain save and the
   * scheduled save: the only difference is whether a schedule rides along.
   *
   * Once an explicit Save or Schedule begins on a pinned runtime, the captured
   * text/attachments/config are immutable and finish on that original pinned
   * runtime across same-account chat switches or newer typing — preserving
   * newer composer input and skipping stale UI — while still enforcing real
   * account checks between reads, uploads, create, and rollback.
   */
  const persistComposerDraft = useCallback(async (
    schedule: DraftScheduleInput | null,
    preserveDraft: boolean,
    expectedOwner?: ComposerDraftsExpectedOwner,
  ): Promise<DraftEntry | null> => {
    if (disabled) {
      if (schedule !== null) {
        throw new Error(latestAttachBlockedReasonRef.current ?? "Finish attaching files before scheduling this send.");
      }
      return null;
    }
    if (operationInFlightRef.current) {
      if (schedule !== null) {
        throw new Error("Another draft action is already in progress. Try again in a moment.");
      }
      return null;
    }
    const operationBinding = latestComposerMachineBindingRef.current;
    const opOwner = readCurrentOwner();
    const operationBindingKey = opOwner.bindingKey;
    const opAccountStamp = opOwner.accountStamp;
    const savedContentRev = readContentEditRev();
    if (expectedOwner) {
      if (
        expectedOwner.bindingKey !== operationBindingKey
        || expectedOwner.draftScopeKey !== opOwner.draftScopeKey
        || (expectedOwner.sessionId !== undefined && expectedOwner.sessionId !== opOwner.sessionId)
        || (expectedOwner.laneId !== undefined && expectedOwner.laneId !== opOwner.laneId)
        || (expectedOwner.contentEditRev !== undefined && expectedOwner.contentEditRev !== savedContentRev)
        || !isDraftBindingStillOwned(operationBindingKey, expectedOwner.accountStamp)
        || !isDraftBindingStillOwned(operationBindingKey, opAccountStamp)
      ) {
        if (schedule !== null) throw new DraftOperationSupersededError();
        return null;
      }
    }
    const savedText = readCurrentDraft();
    const savedComposerAttachments = [...latestAttachmentsRef.current];
    const savedAttachments = savedComposerAttachments.filter(isDraftableAttachment);
    const savedProvider = provider;
    const savedModelId = modelId;
    if (savedAttachments.length > MAX_DRAFT_ATTACHMENTS) {
      const msg = `A draft can hold up to ${MAX_DRAFT_ATTACHMENTS} images.`;
      if (schedule !== null) throw new Error(msg);
      setMutationError(opOwner, msg, opAccountStamp);
      if (draftsVisibleRef.current && sameDraftsFullOwner(opOwner, readCurrentOwner())) updateMenuOpen(true);
      return null;
    }
    if (!savedText.trim() && savedAttachments.length === 0) {
      if (schedule !== null) return null;
      if (!entries.length && !detachedEditCount) {
        if (error && draftsVisibleRef.current) updateMenuOpen(true);
        return null;
      }
      if (draftsVisibleRef.current) {
        // A fresh open starts at the top row.
        if (!menuOpenRef.current) setHighlightedIdForBinding(operationBindingKey, opAccountStamp, null);
        updateMenuOpen(true);
      }
      await refresh(operationBinding);
      return null;
    }
    // Fail closed BEFORE any attachment read or upload if no explicit machine
    // binding is available, so staging can never route through an ambiguous
    // global `projectBinding`.
    if (!operationBinding) {
      const unavailable = noChatMachineError();
      if (schedule !== null) throw unavailable;
      setMutationError(opOwner, draftErrorMessage(unavailable, NO_CHAT_MACHINE_MESSAGE), opAccountStamp);
      if (draftsVisibleRef.current && sameDraftsFullOwner(opOwner, readCurrentOwner())) updateMenuOpen(true);
      return null;
    }

    const opSeq = ++operationSeqRef.current;
    const isOperationStillAccountOwned = (): boolean => (
      operationSeqRef.current === opSeq
      && isDraftBindingStillOwned(operationBindingKey, opAccountStamp)
    );
    const abortIfAccountDropped = () => {
      if (isOperationStillAccountOwned()) return false;
      if (schedule !== null) throw new DraftOperationSupersededError();
      return true;
    };

    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
    setBusyAction("save-composer");
    setMutationError(opOwner, null, opAccountStamp);
    try {
      const storedAttachments: AgentChatFileRef[] = [];
      for (const attachment of savedAttachments) {
        if (abortIfAccountDropped()) return null;
        if (attachment.type === "image-url") {
          storedAttachments.push(attachment);
          continue;
        }
        const { dataUrl } = await readAttachmentImageDataUrl(attachment.path, operationBinding);
        if (abortIfAccountDropped()) return null;
        const saved = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.saveTempAttachment({
          data: base64FromDataUrl(dataUrl),
          filename: attachmentName(attachment.path),
        }, chatPin));
        if (abortIfAccountDropped()) return null;
        storedAttachments.push({ path: saved.path, type: "image" });
      }
      if (abortIfAccountDropped()) return null;
      const created = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create({
        text: savedText,
        ...(storedAttachments.length ? { attachments: storedAttachments } : {}),
        provider: savedProvider,
        modelId: savedModelId,
        ...(schedule ? { schedule } : {}),
      }, chatPin));
      if (isDraftBindingStillOwned(operationBindingKey, opAccountStamp)) {
        savedDraftBindingsRef.current.set(created.id, operationBinding);
      }
      if (storedAttachments.length > 0) {
        const confirmedAttachments = draftAttachments(created);
        const runtimeConfirmedImages = storedAttachments.every((stored) => (
          confirmedAttachments.some((confirmed) => sameAttachment(confirmed, stored))
        ));
        if (!runtimeConfirmedImages) {
          if (isDraftBindingStillOwned(operationBindingKey, opAccountStamp)) {
            try {
              await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.delete({ id: created.id }, chatPin));
            } catch {
              // The composer remains intact even if an older runtime cannot roll
              // back the text-only compatibility write.
            }
          }
          throw new Error(`The connected ${BRAND.NAME} runtime could not preserve the attached images. They are still in your composer.`);
        }
      }
      const stillSameBinding = isBindingOwnerCurrent(operationBindingKey, opAccountStamp);
      const stillSameFullOwner = stillSameBinding && sameDraftsFullOwner(opOwner, readCurrentOwner());
      if (stillSameBinding) {
        setDraftSnapshot((current) => ({
          entries: [
            created,
            ...(isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
              && (current.ownerBinding?.key ?? null) === operationBindingKey
              ? current.entries.filter((entry) => entry.id !== created.id)
              : []),
          ].slice(0, MAX_DRAFTS + MAX_SCHEDULED_DRAFTS),
          ownerBinding: operationBinding,
          accountStamp: opAccountStamp,
        }));
        setHighlightedIdForBinding(operationBindingKey, opAccountStamp, created.id);
      }
      if (stillSameFullOwner && draftsVisibleRef.current && operationSeqRef.current === opSeq) {
        setSaveReceiptState((current) => ({
          ownerKey: draftsOwnerStorageKey(opOwner),
          ownerBindingKey: operationBindingKey,
          accountStamp: opAccountStamp,
          seq: (current?.seq ?? 0) + 1,
        }));
        updateMenuOpen(false);
      }
      // The runtime has durably accepted the draft. Only now is it safe to
      // clear the exact text/attachments that were saved — and only if this
      // composer is still on the exact same full owner (incl. lane & account)
      // AND zero edits occurred (catching same-text retypes & replaced files).
      const composerUnchanged = stillSameFullOwner
        && operationSeqRef.current === opSeq
        && readContentEditRev() === savedContentRev
        && readCurrentDraft() === savedText
        && latestAttachmentsRef.current.length === savedComposerAttachments.length
        && latestAttachmentsRef.current.every((current, index) => (
          Boolean(savedComposerAttachments[index] && sameAttachment(current, savedComposerAttachments[index]!))
        ));
      if (composerUnchanged && !preserveDraft) {
        onDraftChange("");
        for (const savedAttachment of savedAttachments) {
          onRemoveAttachment(savedAttachment.path);
        }
      }
      return created;
    } catch (saveError) {
      if (isDraftOperationSupersededError(saveError)) {
        if (schedule !== null) throw saveError;
        return null;
      }
      if (schedule !== null) {
        // Scheduled-send failures are owned by AgentChatComposer (inline banner
        // / popover) so a late failure never opens ComposerDrafts' body portal
        // over another project.
        throw saveError;
      }
      if (
        operationSeqRef.current === opSeq
        && isDraftBindingStillOwned(operationBindingKey, opAccountStamp)
      ) {
        setMutationError(opOwner, draftErrorMessage(saveError, "Could not save this draft."), opAccountStamp);
        if (
          draftsVisibleRef.current
          && sameDraftsFullOwner(opOwner, readCurrentOwner())
        ) {
          updateMenuOpen(true);
        }
      }
      return null;
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
      setBusyAction(null);
    }
  }, [detachedEditCount, disabled, entries.length, error, isBindingOwnerCurrent, modelId, onDraftChange, onRemoveAttachment, provider, readCurrentOwner, refresh, setHighlightedIdForBinding, setMutationError, updateMenuOpen]);

  const save = useCallback(
    (preserveDraft = false) => persistComposerDraft(null, preserveDraft),
    [persistComposerDraft],
  );

  /**
   * One shape for every draft mutation: refuse while another is in flight,
   * mark busy, clear the owner's mutation error, and scope any error back to
   * the initiating owner without letting a superseded or cross-account attempt
   * overwrite another owner's state.
   */
  const runDraftOperation = useCallback(async (
    fallback: string,
    action: DraftBusyAction,
    operation: (ctx: { opOwner: DraftsFullOwner; opSeq: number }) => Promise<void>,
  ): Promise<void> => {
    if (operationInFlightRef.current) return;
    const opOwner = readCurrentOwner();
    const opSeq = ++operationSeqRef.current;
    operationInFlightRef.current = true;
    setBusy(true);
    setBusyAction(action);
    setMutationError(opOwner, null, opOwner.accountStamp);
    try {
      await operation({ opOwner, opSeq });
    } catch (operationError) {
      if (
        operationSeqRef.current === opSeq
        && isDraftBindingStillOwned(opOwner.bindingKey, opOwner.accountStamp)
      ) {
        setMutationError(opOwner, draftErrorMessage(operationError, fallback), opOwner.accountStamp);
      }
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
      setBusyAction(null);
    }
  }, [readCurrentOwner, setMutationError]);

  /**
   * Claim a draft and put it in the composer.
   *
   * The claim — a delete on the runtime — happens BEFORE the composer is
   * filled, so the machine that loses the race never receives the text. If the
   * user switched chats/projects or edited this composer while `claim` was in
   * flight, never overwrite or leak into the new composer: restore the claimed
   * draft back onto its originating runtime instead.
   */
  const attach = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    const opOwnerAtClick = readCurrentOwner();
    const entryAttachments = draftAttachments(entry);
    const refuse = (message: string) => {
      setMutationError(opOwnerAtClick, message, opOwnerAtClick.accountStamp, true);
    };
    if (operationInFlightRef.current) return;
    // The runtime refuses an armed, blocked or missed send (`claimDraft`).
    if (!isAttachableEntry(entry)) {
      refuse(ARMED_SEND_MESSAGE);
      return;
    }
    // The open copy has edits the claim would drop: the row holds the old text.
    if (hasUnsavedEdit(entry.id)) {
      refuse(SAVE_EDIT_FIRST_MESSAGE);
      return;
    }
    // Never replace what is in the composer, text or any attachment.
    if (readCurrentDraft().trim().length > 0 || latestAttachmentsRef.current.length > 0) {
      refuse(COMPOSER_NOT_EMPTY_MESSAGE);
      return;
    }
    if (draftAttachmentsUnavailable(entry)) {
      refuse(IMAGES_ELSEWHERE_MESSAGE);
      return;
    }
    if (entryAttachments.length > 0 && (disabled || !latestCanAcceptAttachmentsRef.current)) {
      setMutationError(
        opOwnerAtClick,
        latestAttachBlockedReasonRef.current ?? "Wait for attachments to finish copying before opening this draft.",
        opOwnerAtClick.accountStamp,
      );
      return;
    }
    const editRevAtStart = readContentEditRev();
    const textAtStart = readCurrentDraft();
    const attachmentsAtStart = [...latestAttachmentsRef.current];
    await runDraftOperation("Could not attach this draft.", "attach", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
        || !draftsVisibleRef.current
      ) {
        return;
      }
      if (entryAttachments.length > 0 && (disabled || !latestCanAcceptAttachmentsRef.current)) {
        setMutationError(
          opOwner,
          latestAttachBlockedReasonRef.current ?? "Wait for attachments to finish copying before opening this draft.",
          opOwner.accountStamp,
        );
        return;
      }
      refreshSequenceRef.current += 1;
      const claimed = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.claim({ id: entry.id }, chatPin));
      if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      if (!claimed) {
        if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
          await refresh(operationBinding);
        }
        if (operationSeqRef.current === opSeq) {
          setMutationError(opOwner, "That draft was taken on another machine.", opOwner.accountStamp);
        }
        return;
      }
      setDraftSnapshot((current) => (
        isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
        && (current.ownerBinding?.key ?? null) === operationBindingKey
          ? { ...current, entries: current.entries.filter((candidate) => candidate.id !== claimed.id) }
          : current
      ));
      const claimedAttachments = draftAttachments(claimed);
      // Restore ONLY plain unscheduled content (never re-arm a schedule on a
      // sent/cancelled row, and never issue a duplicate retry on ambiguous error).
      const restorePlainClaimedDraft = async (reasonForUser?: string): Promise<void> => {
        if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
          return;
        }
        const restorePayload = {
          text: claimed.text,
          ...(claimedAttachments.length ? { attachments: claimedAttachments } : {}),
          provider: claimed.provider,
          modelId: claimed.modelId,
          ...(claimed.model !== undefined ? { model: claimed.model } : {}),
          originSessionId: claimed.originSessionId ?? null,
        };
        try {
          const restored = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create(
            restorePayload,
            chatPin,
          ));
          if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
            setDraftSnapshot((current) => ({
              entries: [
                restored,
                ...(isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
                  && (current.ownerBinding?.key ?? null) === operationBindingKey
                  ? current.entries.filter((candidate) => candidate.id !== restored.id)
                  : []),
              ].slice(0, MAX_DRAFTS + MAX_SCHEDULED_DRAFTS),
              ownerBinding: operationBinding,
              accountStamp: opOwner.accountStamp,
            }));
          }
          if (isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
            // The row came back under a new id. Every edit of it on this
            // machine (the open one and the held ones of any chat) moves to
            // that id. An edit that started from the claimed version now
            // starts from the restored row; one that started from an older
            // version keeps that version, so its conflict still shows.
            const retargetBase = (base: DraftEntry): DraftEntry => (
              sameDraftVersion(base, claimed) ? restored : { ...base, id: restored.id }
            );
            setOpenEntryState((current) => (
              current && current.entry.id === claimed.id && current.ownerBindingKey === operationBindingKey
                ? { ...current, entry: retargetBase(current.entry) }
                : current
            ));
            setEditTextState((current) => (
              current && current.entryId === claimed.id && current.ownerBindingKey === operationBindingKey
                ? { ...current, entryId: restored.id }
                : current
            ));
            setHeldEdits((current) => {
              let next = current;
              for (const [key, held] of Object.entries(current)) {
                if (held.base.id !== claimed.id || held.ownerBindingKey !== operationBindingKey) continue;
                next = withHeldEdit(
                  withoutHeldEdit(next, key),
                  heldEditKey(held.ownerKey, restored.id),
                  { ...held, base: retargetBase(held.base) },
                );
              }
              return next;
            });
          }
          if (reasonForUser && isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
            setMutationError(opOwner, reasonForUser, opOwner.accountStamp, true);
          }
        } catch (restoreError) {
          if (isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
            const detail = draftErrorMessage(restoreError, "Could not put the draft back.");
            setMutationError(
              opOwner,
              `Your draft was opened while the composer changed and could not be restored: ${detail}`,
              opOwner.accountStamp,
            );
          }
        }
      };
      const sameOwnerStillShown = operationSeqRef.current === opSeq
        && draftsVisibleRef.current
        && sameDraftsFullOwner(opOwner, readCurrentOwner());
      const composerUnchanged = readContentEditRev() === editRevAtStart
        && readCurrentDraft() === textAtStart
        && latestAttachmentsRef.current.length === attachmentsAtStart.length
        && latestAttachmentsRef.current.every((current, index) => (
          Boolean(attachmentsAtStart[index] && sameAttachment(current, attachmentsAtStart[index]!))
        ));
      const editStartedMeanwhile = hasUnsavedEdit(entry.id);
      const safeToApplyToComposer = sameOwnerStillShown
        && (claimedAttachments.length === 0 || (!disabled && latestCanAcceptAttachmentsRef.current))
        && composerUnchanged
        && !editStartedMeanwhile;
      if (!safeToApplyToComposer) {
        await restorePlainClaimedDraft(
          claimedAttachments.length > 0 && !latestCanAcceptAttachmentsRef.current
            ? (latestAttachBlockedReasonRef.current ?? "Wait for attachments to finish copying before opening this draft.")
            : sameOwnerStillShown && !composerUnchanged
              ? "The composer changed while this draft was opening, so the draft went back to Drafts. Nothing was replaced."
              : sameOwnerStillShown && editStartedMeanwhile
                ? SAVE_EDIT_FIRST_MESSAGE
                : undefined,
        );
        return;
      }
      // Attach images BEFORE replacing text so an `onAddAttachment` refusal
      // (e.g. machine transfer started mid-claim) rolls back cleanly without
      // overwriting composer text, removing pre-existing files, or dropping
      // the claimed draft.
      const existingAttachmentPaths = new Set(attachmentsAtStart.map((attachment) => attachment.path));
      const addedAttachmentPaths: string[] = [];
      const addedAttachmentPathSet = new Set<string>();
      let attachmentRefused = false;
      for (const attachment of claimedAttachments) {
        if (existingAttachmentPaths.has(attachment.path) || addedAttachmentPathSet.has(attachment.path)) {
          continue;
        }
        if (onAddAttachment(attachment) === false) {
          attachmentRefused = true;
          break;
        }
        addedAttachmentPathSet.add(attachment.path);
        addedAttachmentPaths.push(attachment.path);
      }
      if (attachmentRefused) {
        for (const addedPath of addedAttachmentPaths) {
          onRemoveAttachment(addedPath);
        }
        await restorePlainClaimedDraft(
          latestAttachBlockedReasonRef.current ?? "Could not add the draft's attachments right now; the draft was returned to Drafts.",
        );
        return;
      }
      setHighlightedIdForBinding(operationBindingKey, opOwner.accountStamp, null);
      updateMenuOpen(false);
      setOpenEntryState((current) => (
        current
        && current.entry.id === entry.id
        && current.ownerBindingKey === operationBindingKey
        && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
          ? null
          : current
      ));
      setEditTextState(null);
      setHeldEdits((current) => withoutHeldEdit(current, heldEditKey(draftsOwnerStorageKey(opOwner), entry.id)));
      onDraftChange(claimed.text);
    });
  }, [disabled, entriesOwnerBinding, hasUnsavedEdit, isBindingOwnerCurrent, onAddAttachment, onDraftChange, onRemoveAttachment, readCurrentOwner, refresh, runDraftOperation, setHighlightedIdForBinding, setMutationError, updateMenuOpen]);

  const remove = useCallback(async (
    entry: DraftEntry,
    binding: OpenProjectBinding | null = entriesOwnerBinding,
    allowDetachedConsume = false,
  ): Promise<boolean> => {
    if (operationInFlightRef.current) return false;
    const operationBinding = binding;
    const operationBindingKey = operationBinding?.key ?? null;
    const opOwner = readCurrentOwner();
    const opAccountStamp = opOwner.accountStamp;
    if (!isDraftBindingStillOwned(operationBindingKey, opAccountStamp)) {
      return false;
    }
    if (!allowDetachedConsume && !isBindingOwnerCurrent(operationBindingKey, opAccountStamp)) {
      return false;
    }
    const opSeq = ++operationSeqRef.current;
    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
    setBusyAction("delete");
    setMutationError(opOwner, null, opAccountStamp);
    try {
      const deleted = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.delete({ id: entry.id }, chatPin));
      if (!isDraftBindingStillOwned(operationBindingKey, opAccountStamp)) {
        return false;
      }
      if (!deleted) {
        if (isBindingOwnerCurrent(operationBindingKey, opAccountStamp)) {
          await refresh(operationBinding);
        }
        return false;
      }
      if (isBindingOwnerCurrent(operationBindingKey, opAccountStamp)) {
        setDraftSnapshot((current) => (
          isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
          && (current.ownerBinding?.key ?? null) === operationBindingKey
            ? { ...current, entries: current.entries.filter((candidate) => candidate.id !== entry.id) }
            : current
        ));
        setHighlightedIdForBinding(operationBindingKey, opAccountStamp, (current) => current === entry.id ? null : current);
        // An unsaved edit of the removed row stays in memory and shows as
        // "Unsaved edit" without its draft, so the text is never lost here.
        if (latestOpenEntryStateRef.current?.entry.id === entry.id) holdOpenEdit();
        setOpenEntryState((current) => (
          current
          && current.entry.id === entry.id
          && current.ownerBindingKey === operationBindingKey
          && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
            ? null
            : current
        ));
        setEditTextState((current) => (current?.entryId === entry.id ? null : current));
      }
      return true;
    } catch (deleteError) {
      if (
        operationSeqRef.current === opSeq
        && isDraftBindingStillOwned(operationBindingKey, opAccountStamp)
      ) {
        setMutationError(opOwner, draftErrorMessage(deleteError, "Could not delete this draft."), opAccountStamp);
      }
      return false;
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
      setBusyAction(null);
    }
  }, [entriesOwnerBinding, holdOpenEdit, isBindingOwnerCurrent, readCurrentOwner, refresh, setHighlightedIdForBinding, setMutationError]);

  /**
   * Save an edit over `entry`: the version of the row the person saw (the
   * opened copy, or with "Replace with mine" the newer version shown). A write
   * never replaces a version the person did not see: the list is read first,
   * and a row that moved on since `entry` stays as it is, with the typed text
   * kept and the new version shown.
   */
  const saveEdit = useCallback(async (entry: DraftEntry, text: string) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    await runDraftOperation("Could not save this draft.", "save-edit", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
      ) {
        return;
      }
      refreshSequenceRef.current += 1;
      const latest = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.list(chatPin));
      if (!isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) return;
      const latestRow = latest.find((candidate) => candidate.id === entry.id) ?? null;
      if (!latestRow || draftEntrySignature(latestRow) !== draftEntrySignature(entry)) {
        refreshSequenceRef.current += 1;
        setDraftSnapshot({ entries: latest, ownerBinding: operationBinding, accountStamp: opOwner.accountStamp });
        if (!latestRow) setMissingEntryId(entry.id);
        else if (operationSeqRef.current === opSeq) setMutationError(opOwner, CHANGED_ELSEWHERE_MESSAGE, opOwner.accountStamp, true);
        return;
      }
      // draftVersionGuard: `entry` is the version this write may replace
      // (compare `entry.updatedAt`, or the full row, on the runtime).
      let updated: DraftEntry | null;
      try {
        updated = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.update({ id: entry.id, text }, chatPin));
      } catch (updateError) {
        // A refused write (for example a newer version on the runtime) reads
        // the list once, so the newer version shows with this first failure.
        // No write is tried again.
        if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) await refresh(operationBinding);
        throw updateError;
      }
      // A list read that started before this write ended has the old row.
      refreshSequenceRef.current += 1;
      if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      if (!updated) {
        // The row went away elsewhere. Keep the opened copy and its text: the
        // panel says what happened and offers to copy the text.
        if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
          setMissingEntryId(entry.id);
          await refresh(operationBinding);
        }
        return;
      }
      if (!isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) return;
      setDraftSnapshot((current) => (
        isDraftBindingStillOwned(current.ownerBinding?.key ?? null, current.accountStamp)
        && (current.ownerBinding?.key ?? null) === operationBindingKey
          ? {
              ...current,
              entries: current.entries.map((candidate) => (
                candidate.id === updated.id ? updated : candidate
              )),
            }
          : current
      ));
      setOpenEntryState((current) => (
        current
        && current.entry.id === entry.id
        && current.ownerBindingKey === operationBindingKey
        && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
          ? { ...current, entry: updated, accountStamp: opOwner.accountStamp }
          : current
      ));
      // Typing that went on during a slow save stays: only text that still
      // matches what was saved takes the runtime's copy.
      setEditTextState((current) => (
        current
        && current.entryId === entry.id
        && current.ownerBindingKey === operationBindingKey
        && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
        && current.text === text
          ? { ...current, text: updated.text }
          : current
      ));
      // The person left the row while it saved: its held edit now starts from
      // the saved copy, and goes when nothing newer was typed. Only the edit
      // of the chat that saved moves: another chat's edit keeps the version it
      // saw, so its conflict still shows.
      const savedKey = heldEditKey(draftsOwnerStorageKey(opOwner), entry.id);
      setHeldEdits((current) => {
        const held = current[savedKey];
        if (!held || held.ownerBindingKey !== operationBindingKey) return current;
        if (held.text === updated.text) return withoutHeldEdit(current, savedKey);
        return { ...current, [savedKey]: { ...held, base: updated } };
      });
    });
  }, [entriesOwnerBinding, isBindingOwnerCurrent, refresh, runDraftOperation, setMutationError]);

  /**
   * Deliver a draft immediately. The row keeps whatever schedule it had, so a
   * manual send that fails leaves the armed send alone rather than cancelling
   * it as a side effect.
   */
  const sendNow = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    if (operationInFlightRef.current) return;
    if (hasUnsavedEdit(entry.id)) {
      const owner = readCurrentOwner();
      setMutationError(owner, SAVE_EDIT_FIRST_MESSAGE, owner.accountStamp, true);
      return;
    }
    await runDraftOperation("Could not send this draft.", "send", async ({ opOwner }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
      ) {
        return;
      }
      const result = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.sendNow({ id: entry.id }, chatPin));
      if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      if (!result.ok) {
        throw new Error(result.error?.trim() || "Could not send this draft.");
      }
      if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
        await refresh(operationBinding);
        // Text typed into the open copy while the send was on its way stays
        // open (nothing more is sent); an untouched copy closes.
        const open = latestOpenEntryStateRef.current;
        const edit = latestEditTextStateRef.current;
        const typedMeanwhile = open != null
          && edit != null
          && open.entry.id === entry.id
          && edit.entryId === entry.id
          && edit.text !== open.entry.text;
        if (typedMeanwhile) return;
        setOpenEntryState((current) => (
          current
          && current.entry.id === entry.id
          && current.ownerBindingKey === operationBindingKey
          && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
            ? null
            : current
        ));
      }
    });
  }, [entriesOwnerBinding, hasUnsavedEdit, isBindingOwnerCurrent, readCurrentOwner, refresh, runDraftOperation, setMutationError]);

  /**
   * Copy a draft to the top of the list; the copy is a plain draft. With
   * `text`, the copy takes that text: an edit whose row went away elsewhere
   * becomes a new draft.
   */
  const duplicate = useCallback(async (entry: DraftEntry, text?: string) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    if (operationInFlightRef.current) return;
    if (text === undefined && hasUnsavedEdit(entry.id)) {
      const owner = readCurrentOwner();
      setMutationError(owner, SAVE_EDIT_FIRST_MESSAGE, owner.accountStamp, true);
      return;
    }
    // The copy would point at image files this computer does not have.
    if (draftAttachmentsUnavailable(entry)) {
      const owner = readCurrentOwner();
      setMutationError(owner, IMAGES_ELSEWHERE_MESSAGE, owner.accountStamp, true);
      return;
    }
    await runDraftOperation("Could not duplicate this draft.", "duplicate", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
      ) {
        return;
      }
      const entryAttachments = draftAttachments(entry);
      const created = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create({
        text: text ?? entry.text,
        ...(entryAttachments.length ? { attachments: entryAttachments } : {}),
        provider: entry.provider,
        modelId: entry.modelId,
        originSessionId: entry.originSessionId ?? null,
      }, chatPin));
      if (!isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      await refresh(operationBinding);
      if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) return;
      const ownerKey = draftsOwnerStorageKey(opOwner);
      const stillShown = operationSeqRef.current === opSeq
        && draftsVisibleRef.current
        && menuOpenRef.current
        && sameDraftsFullOwner(opOwner, readCurrentOwner());
      if (text !== undefined) {
        // Save as new: settle the old edit only now, after both waits. The
        // new draft holds exactly `text`; typing that came after the press
        // stays, now as an unsaved edit of the new draft. Other rows' edits
        // and a row the person moved to stay as they are.
        const oldKey = heldEditKey(ownerKey, entry.id);
        const newKey = heldEditKey(ownerKey, created.id);
        const heldAfter = (base: HeldDraftEdit, typed: string): HeldDraftEdit => ({ ...base, base: created, text: typed });
        setHeldEdits((current) => {
          const held = current[oldKey];
          if (!held) return current;
          const rest = withoutHeldEdit(current, oldKey);
          return held.text === text ? rest : withHeldEdit(rest, newKey, heldAfter(held, held.text));
        });
        const open = latestOpenEntryStateRef.current;
        const edit = latestEditTextStateRef.current;
        if (!open || open.ownerKey !== ownerKey || open.entry.id !== entry.id) return;
        const typed = edit && edit.entryId === entry.id ? edit.text : text;
        setMissingEntryId((current) => (current === entry.id ? null : current));
        if (stillShown) {
          if (focusIsInMenu()) focusDetailOnOpenRef.current = true;
          setOpenEntryState({ entry: created, ownerKey, ownerBindingKey: operationBindingKey, accountStamp: opOwner.accountStamp });
          setEditTextState({
            entryId: created.id,
            ownerBindingKey: operationBindingKey,
            accountStamp: opOwner.accountStamp,
            text: typed === text ? created.text : typed,
          });
          return;
        }
        if (typed !== text) {
          setHeldEdits((current) => withHeldEdit(current, newKey, {
            base: created,
            text: typed,
            ownerKey,
            ownerBindingKey: operationBindingKey,
            accountStamp: opOwner.accountStamp,
          }));
        }
        setOpenEntryState((current) => (current?.entry.id === entry.id && current.ownerKey === ownerKey ? null : current));
        setEditTextState((current) => (current?.entryId === entry.id ? null : current));
        return;
      }
      if (stillShown) {
        // Another row's unsaved edit stays in memory while the copy opens.
        holdOpenEdit();
        // The old panel goes away with the button that had focus: the copy takes it.
        if (focusIsInMenu()) focusDetailOnOpenRef.current = true;
        setOpenEntryState({
          entry: created,
          ownerKey: draftsOwnerStorageKey(opOwner),
          ownerBindingKey: operationBindingKey,
          accountStamp: opOwner.accountStamp,
        });
        setEditTextState({ entryId: created.id, ownerBindingKey: operationBindingKey, accountStamp: opOwner.accountStamp, text: created.text });
      }
    });
  }, [entriesOwnerBinding, focusIsInMenu, hasUnsavedEdit, holdOpenEdit, isBindingOwnerCurrent, readCurrentOwner, refresh, runDraftOperation, setMutationError]);

  /**
   * Open a row's detail. Reopening the row whose edit was left unsaved brings
   * that edit back; any other row starts from its saved text.
   */
  const openDetail = useCallback((entry: DraftEntry) => {
    const stamp = accountReadStamp();
    setHighlightedIdForBinding(currentBindingKey, stamp, entry.id);
    const open = latestOpenEntryStateRef.current;
    if (open?.entry.id === entry.id && open.ownerKey === currentOwnerKey) return;
    // Focus that was in the menu moves into the detail; focus in the composer stays.
    if (focusIsInMenu()) focusDetailOnOpenRef.current = true;
    holdOpenEdit();
    setMissingEntryId(null);
    const held = readHeldEdit(entry.id);
    if (held) {
      setOpenEntryState({ entry: held.base, ownerKey: held.ownerKey, ownerBindingKey: held.ownerBindingKey, accountStamp: held.accountStamp });
      setEditTextState({ entryId: entry.id, ownerBindingKey: held.ownerBindingKey, accountStamp: held.accountStamp, text: held.text });
      setHeldEdits((current) => withoutHeldEdit(current, heldEditKey(held.ownerKey, entry.id)));
      return;
    }
    setOpenEntryState({ entry, ownerKey: currentOwnerKey, ownerBindingKey: currentBindingKey, accountStamp: stamp });
    setEditTextState({ entryId: entry.id, ownerBindingKey: currentBindingKey, accountStamp: stamp, text: entry.text });
  }, [currentBindingKey, currentOwnerKey, focusIsInMenu, holdOpenEdit, readHeldEdit, setHighlightedIdForBinding]);

  /** Leave the detail; an unsaved edit is kept for when the row opens again. */
  const leaveDetail = useCallback(() => {
    const current = latestOpenEntryStateRef.current;
    // Focus that was in the detail goes back to the row it showed.
    if (current && focusIsInMenu()) focusRowAfterDetailRef.current = current.entry.id;
    holdOpenEdit();
    setEditTextState(null);
    setOpenEntryState(null);
  }, [focusIsInMenu, holdOpenEdit]);

  /**
   * Keys from the composer while the menu is open. Escape always dismisses
   * (the detail first, then the menu). The list keys act only while the list
   * shows and the composer is empty: in a composer with text, arrows, Enter
   * and Cmd/Ctrl+Backspace edit that text, and with a draft opened they never
   * act on another row that happens to be highlighted.
   */
  const handleMenuKeyDown = useCallback((event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    repeat?: boolean;
  }): boolean => {
    if (!effectiveMenuOpen || !menuOpenRef.current) return false;
    if (event.key === "Escape") {
      if (openEntry) {
        leaveDetail();
        return true;
      }
      updateMenuOpen(false);
      return true;
    }
    if (openEntry) return false;
    if (readCurrentDraft().length > 0 || latestAttachmentsRef.current.length > 0) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!visibleEntries.length) return true;
      const currentIndex = visibleEntries.findIndex((entry) => entry.id === highlightedEntry?.id);
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const base = currentIndex >= 0 ? currentIndex : direction > 0 ? -1 : 0;
      const nextIndex = (base + direction + visibleEntries.length) % visibleEntries.length;
      setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), visibleEntries[nextIndex]?.id ?? null);
      return true;
    }
    const rowKey = event.key === "Enter" || (event.key === "Backspace" && (event.metaKey || event.ctrlKey));
    if (!rowKey || !highlightedEntry) return false;
    // A held key repeats: only the first press acts, so one press never
    // deletes or opens a second row.
    if (event.repeat) return true;
    // The row must still be the highlighted one on screen and in the list.
    const shown = menuRef.current?.querySelector(`[data-draft-row="${CSS.escape(highlightedEntry.id)}"]`);
    if (!shown || !latestEntriesRef.current.some((entry) => entry.id === highlightedEntry.id)) return true;
    if (event.key === "Backspace") {
      void remove(highlightedEntry);
      return true;
    }
    if (event.metaKey || event.ctrlKey) {
      void attach(highlightedEntry);
      return true;
    }
    openDetail(highlightedEntry);
    return true;
  }, [attach, currentBindingKey, effectiveMenuOpen, highlightedEntry, leaveDetail, openDetail, openEntry, remove, setHighlightedIdForBinding, updateMenuOpen, visibleEntries]);

  useImperativeHandle(ref, () => ({
    activate: () => {
      void save();
    },
    activatePreservingDraft: () => save(true),
    activateScheduled: (input: DraftScheduleInput, expectedOwner?: ComposerDraftsExpectedOwner) =>
      persistComposerDraft(input, false, expectedOwner),
    // A history stash is consumed after its save resolves, maybe after the
    // composer moved on or unmounted: delete it on the machine that saved it.
    consume: (entry: DraftEntry) => {
      const savedOn = savedDraftBindingsRef.current.get(entry.id);
      savedDraftBindingsRef.current.delete(entry.id);
      return remove(entry, savedOn ?? latestComposerMachineBindingRef.current, true);
    },
    reload: () => {
      void refresh();
    },
    handleMenuKeyDown,
  }), [handleMenuKeyDown, persistComposerDraft, refresh, remove, save]);

  const toggleList = useCallback(() => {
    if (menuOpenRef.current) {
      updateMenuOpen(false);
      return;
    }
    setQuery("");
    setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), null);
    updateMenuOpen(true);
    void refresh();
  }, [currentBindingKey, refresh, setHighlightedIdForBinding, updateMenuOpen]);

  // Keep the highlighted row on screen as the arrow keys move it.
  const highlightedRowId = effectiveMenuOpen && !openEntry ? highlightedEntry?.id ?? null : null;
  useEffect(() => {
    if (!highlightedRowId) return;
    const row = menuRef.current?.querySelector<HTMLElement>(`[data-draft-row="${CSS.escape(highlightedRowId)}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [highlightedRowId]);

  // Focus follows the panel: into the detail it opened, back to the row it
  // left (else the highlighted row, the first row, the search, the menu).
  const openEntryId = openEntry?.id ?? null;
  useEffect(() => {
    const menu = menuRef.current;
    if (!effectiveMenuOpen || !menu) return;
    if (openEntryId) {
      if (!focusDetailOnOpenRef.current) return;
      focusDetailOnOpenRef.current = false;
      const field = menu.querySelector<HTMLTextAreaElement>("[data-draft-detail] textarea");
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
      return;
    }
    const rowId = focusRowAfterDetailRef.current;
    if (!rowId) return;
    focusRowAfterDetailRef.current = null;
    const previewOf = (id: string | null | undefined) => (
      id ? menu.querySelector<HTMLElement>(`[data-draft-row="${CSS.escape(id)}"] [data-draft-preview]`) : null
    );
    const target = previewOf(rowId)
      ?? previewOf(highlightedRowId)
      ?? menu.querySelector<HTMLElement>("[data-draft-preview]")
      ?? menu.querySelector<HTMLElement>("input[type=search]")
      ?? menu;
    target.focus();
  }, [effectiveMenuOpen, highlightedRowId, openEntryId]);

  // A button that had focus can go away after its action (a save hides
  // "Save changes"): focus then falls to the page, where Escape and the
  // arrows do nothing. It goes back into the menu: the opened draft's text,
  // else the highlighted row.
  const focusInMenuRef = useRef(false);
  const openSaveDirty = openEntry != null && editText !== openEntry.text;
  useEffect(() => {
    const menu = menuRef.current;
    if (!effectiveMenuOpen || !menu || !focusInMenuRef.current) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const target = menu.querySelector<HTMLElement>("[data-draft-detail] textarea")
      ?? (highlightedRowId
        ? menu.querySelector<HTMLElement>(`[data-draft-row="${CSS.escape(highlightedRowId)}"] [data-draft-preview]`)
        : null)
      ?? menu.querySelector<HTMLElement>("[data-draft-preview]")
      ?? menu;
    target.focus();
  }, [busy, effectiveMenuOpen, highlightedRowId, openEntryId, openLiveState, openSaveDirty, detachedEditCount, entries.length]);
  useEffect(() => {
    if (!effectiveMenuOpen) focusInMenuRef.current = false;
  }, [effectiveMenuOpen]);

  // Closing the menu gives focus back to where it was when the menu opened,
  // when the close left it nowhere (it was inside the menu).
  const menuWasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = menuWasOpenRef.current;
    menuWasOpenRef.current = effectiveMenuOpen;
    if (effectiveMenuOpen && !wasOpen) {
      const active = document.activeElement;
      focusReturnRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
      return;
    }
    if (effectiveMenuOpen || !wasOpen) return;
    const target = focusReturnRef.current;
    focusReturnRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    if (!draftsVisibleRef.current) return;
    const fallback = rootRef.current?.querySelector<HTMLElement>("[data-drafts-count-button]")
      ?? rootRef.current?.querySelector<HTMLElement>("button:not(:disabled)")
      ?? null;
    (target?.isConnected ? target : fallback)?.focus();
  }, [effectiveMenuOpen]);

  // The buttons read only facts about the draft (empty or not), so they skip
  // the keystrokes that do not change them. The bookmark saves (or, with an
  // empty composer, opens the list); the count beside it always opens the
  // list, also while the composer holds text.
  const saveButton = useMemo(() => (renderButton ? (
    <div className="flex items-center">
      <SmartTooltip
        forceEnabled
        content={{
          label: hasComposerContent || nothingToShow ? "Save draft" : "Open drafts",
          description: hasComposerContent || nothingToShow
            ? "Save this prompt and its images across connected machines."
            : `Open your drafts and scheduled sends. Press ${shortcutLabel} with text to save one.`,
          shortcut: shortcutLabel,
        }}
      >
        <button
          type="button"
          aria-label={hasComposerContent
            ? "Save draft"
            : `Open ${entries.length} draft${entries.length === 1 ? "" : "s"}`}
          aria-expanded={hasComposerContent ? undefined : effectiveMenuOpen}
          disabled={disabled || busy || (nothingToShow && !error)}
          className={cn(
            "relative inline-flex h-7 w-7 items-center justify-center rounded-lg transition-[color,background-color,transform] duration-150",
            "text-muted-fg/38 hover:bg-violet-500/[0.07] hover:text-violet-200/75",
            effectiveMenuOpen && !hasComposerContent && "bg-violet-500/[0.09] text-violet-100/80",
            error && !effectiveMenuOpen && "text-red-300/80",
            saveReceiptVisible && "text-emerald-200/80",
            "disabled:cursor-not-allowed disabled:opacity-35",
            // A save in flight stays easy to see: a second press waits on it.
            busy && "disabled:cursor-wait disabled:opacity-90",
          )}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => void save()}
        >
          {busy ? (
            <SpinnerGap size={14} className="animate-spin" aria-hidden />
          ) : saveReceiptVisible && !effectiveMenuOpen ? (
            <Check key={saveReceiptKey} size={14} weight="bold" className="animate-in zoom-in-75 fade-in duration-150" aria-hidden />
          ) : (
            <BookmarkSimple size={14} weight={entries.length ? "fill" : "regular"} aria-hidden />
          )}
        </button>
      </SmartTooltip>
      {entries.length + detachedEditCount > 0 ? (
        <SmartTooltip
          forceEnabled
          content={{
            label: "Open drafts",
            description: detachedEditCount > 0
              ? `${detachedEditCount} unsaved edit${detachedEditCount === 1 ? " waits" : "s wait"} for you.`
              : needsYouCount > 0
                ? `${needsYouCount} send${needsYouCount === 1 ? " needs" : "s need"} you.`
                : "Find, preview and reopen saved drafts and scheduled sends.",
          }}
        >
          <button
            type="button"
            aria-label={`Open drafts (${entries.length}${needsYouCount > 0 ? `, ${needsYouCount} need you` : ""}${detachedEditCount > 0 ? `, ${detachedEditCount} unsaved` : ""})`}
            aria-expanded={effectiveMenuOpen}
            aria-haspopup="dialog"
            data-drafts-count-button=""
            className={cn(
              "-ml-0.5 inline-flex h-7 min-w-[22px] items-center justify-center rounded-lg px-1 font-mono text-[10px] font-semibold tabular-nums transition-colors",
              needsYouCount > 0 || detachedEditCount > 0
                ? "text-amber-200/80 hover:bg-amber-400/[0.10]"
                : "text-muted-fg/55 hover:bg-violet-500/[0.07] hover:text-violet-100/80",
              effectiveMenuOpen && "bg-violet-500/[0.09] text-violet-100/85",
            )}
            onPointerDown={(event) => event.preventDefault()}
            onClick={toggleList}
          >
            {entries.length + detachedEditCount}
          </button>
        </SmartTooltip>
      ) : null}
    </div>
  ) : null), [busy, detachedEditCount, disabled, effectiveMenuOpen, entries.length, error, hasComposerContent, needsYouCount, nothingToShow, renderButton, save, saveReceiptKey, saveReceiptVisible, shortcutLabel, toggleList]);

  const modLabel = shortcutLabel.replace(/\+?S$/i, "").replace(/\+$/, "") || "Ctrl";
  const rowOpenBlock = (entry: DraftEntry): string | null => {
    if (composerOccupied) return COMPOSER_NOT_EMPTY_MESSAGE;
    if (draftAttachmentsUnavailable(entry)) return IMAGES_ELSEWHERE_MESSAGE;
    if (hasUnsavedEdit(entry.id)) return SAVE_EDIT_FIRST_MESSAGE;
    return null;
  };
  const filterChips = [
    ["all", "All", entries.length],
    ["drafts", "Drafts", plainDraftCount],
    ["scheduled", "Scheduled", scheduledCount],
    ["needs-you", "Needs you", needsYouCount],
  ] as const;
  const summaryParts = [
    plainDraftCount ? `${plainDraftCount} unsent` : null,
    scheduledCount ? `${scheduledCount} scheduled` : null,
    needsYouCount ? `${needsYouCount} need${needsYouCount === 1 ? "s" : ""} you` : null,
  ].filter(Boolean);

  return (
    <div
      ref={rootRef}
      className={cn("relative shrink-0", renderButton ? "min-w-7" : "w-0")}
      data-composer-drafts-idle={renderButton && nothingToShow && !effectiveMenuOpen && !error ? "" : undefined}
    >
      {saveButton}

      {effectiveMenuOpen ? (
        // The composer's other menus anchor inside the named popover layer
        // rather than carrying their own fixed positioning and stacking
        // number; matching that keeps one idiom for the pane instead of two.
        <ViewportOverlayPortal layer="popover">
        <div
          ref={menuRef}
          data-drafts-menu=""
          role="dialog"
          aria-label="Drafts"
          tabIndex={-1}
          onFocus={() => { focusInMenuRef.current = true; }}
          onBlur={(event) => {
            // Focus that moves out of the menu (not one that just disappears) is gone.
            const next = event.relatedTarget as Node | null;
            if (next && !menuRef.current?.contains(next)) focusInMenuRef.current = false;
          }}
          onKeyDown={(event) => {
            // The detail and the search handle their own keys first.
            if (event.defaultPrevented) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              updateMenuOpen(false);
              return;
            }
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            const target = event.target as HTMLElement | null;
            if (!target?.hasAttribute("data-draft-preview")) return;
            const previews = Array.from(menuRef.current?.querySelectorAll<HTMLElement>("[data-draft-preview]") ?? []);
            const next = previews[previews.indexOf(target) + (event.key === "ArrowDown" ? 1 : -1)];
            if (!next) return;
            event.preventDefault();
            next.focus();
          }}
          className="pointer-events-auto absolute flex max-h-[min(560px,calc(100vh-32px))] w-[min(380px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-fg/[0.09] bg-(color:--work-popover-bg) shadow-[0_24px_72px_-28px_rgba(0,0,0,0.95)] backdrop-blur-2xl"
          style={{ left: menuPosition.left, top: menuPosition.top }}
        >
          {openEntry ? (
            <DraftDetailPanel
              key={openEntry.id}
              entry={openEntry}
              text={editText}
              onTextChange={setEditText}
              busy={busy}
              busyAction={busyAction}
              liveState={openLiveState}
              latestEntry={openLiveState === "changed" && liveOpenEntry ? liveOpenEntry : null}
              openBlockedReason={composerOccupied
                ? COMPOSER_NOT_EMPTY_MESSAGE
                : draftAttachmentsUnavailable(openEntry)
                  ? IMAGES_ELSEWHERE_MESSAGE
                  : null}
              composerMachineBinding={entriesOwnerBinding}
              shortcutLabel={shortcutLabel}
              onBack={leaveDetail}
              onClose={() => { leaveDetail(); updateMenuOpen(false); }}
              onSaveEdit={(entry, text) => { void saveEdit(entry, text); }}
              onDiscardEdit={() => setEditText(openEntry.text)}
              onLoadLatest={() => {
                if (!liveOpenEntry) return;
                setOpenEntryState((current) => (
                  current && current.entry.id === liveOpenEntry.id ? { ...current, entry: liveOpenEntry } : current
                ));
                setEditTextState((current) => (
                  current && current.entryId === liveOpenEntry.id ? { ...current, text: liveOpenEntry.text } : current
                ));
              }}
              onAttach={(entry) => { void attach(entry); }}
              onSendNow={(entry) => { void sendNow(entry); }}
              onDuplicate={(entry) => { void duplicate(entry); }}
              onSaveAsNew={(entry, text) => { void duplicate(entry, text); }}
              onSchedule={onRequestSchedule ? (entry) => {
                if (hasUnsavedEdit(entry.id)) return;
                // A send from here cannot read images that live on another computer.
                if (draftAttachmentsUnavailable(entry)) {
                  const owner = readCurrentOwner();
                  setMutationError(owner, IMAGES_ELSEWHERE_MESSAGE, owner.accountStamp, true);
                  return;
                }
                onRequestSchedule(entry);
                setOpenEntryState(null);
                setEditTextState(null);
                updateMenuOpen(false);
              } : undefined}
            />
          ) : (
            <>
              <div className="border-b border-fg/[0.06] px-3 pb-2 pt-2.5">
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-sans text-[11.5px] font-semibold text-fg/85">
                      Drafts
                      {busy ? <SpinnerGap size={11} className="animate-spin text-muted-fg/50" aria-label="Working" /> : null}
                    </div>
                    <div className="mt-0.5 truncate font-sans text-[9.5px] text-muted-fg/45">
                      {summaryParts.length ? summaryParts.join(" · ") : `Shared through this project’s ${BRAND.NAME} runtime`}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Close drafts"
                    title="Close"
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-fg/50 transition-colors hover:bg-fg/[0.05] hover:text-fg/75"
                    onClick={() => updateMenuOpen(false)}
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
                {searchAvailable ? (
                  <label className="mt-2 flex h-7 items-center gap-1.5 rounded-lg border border-fg/[0.08] bg-black/20 px-2 focus-within:border-violet-400/40">
                    <MagnifyingGlass size={11} className="shrink-0 text-muted-fg/45" aria-hidden />
                    <input
                      type="search"
                      value={query}
                      placeholder="Find a draft"
                      aria-label="Find a draft"
                      className="min-w-0 flex-1 appearance-none bg-transparent font-sans text-[11px] text-fg/85 outline-none placeholder:text-muted-fg/40"
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => {
                        // Only list movement and Escape here: Backspace and
                        // the other keys edit the search text.
                        if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter") {
                          if (event.metaKey || event.ctrlKey) return;
                          event.preventDefault();
                          if (event.key === "Enter") {
                            if (highlightedEntry) openDetail(highlightedEntry);
                            return;
                          }
                          if (!visibleEntries.length) return;
                          const currentIndex = visibleEntries.findIndex((entry) => entry.id === highlightedEntry?.id);
                          const direction = event.key === "ArrowDown" ? 1 : -1;
                          const base = currentIndex >= 0 ? currentIndex : direction > 0 ? -1 : 0;
                          const nextIndex = (base + direction + visibleEntries.length) % visibleEntries.length;
                          setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), visibleEntries[nextIndex]?.id ?? null);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          if (query) setQuery("");
                          else updateMenuOpen(false);
                        }
                      }}
                    />
                  </label>
                ) : null}
                {listUnavailable ? null : <div className="mt-2 flex flex-wrap items-center gap-1" role="group" aria-label="Show">
                  {filterChips.map(([value, label, count]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={filter === value}
                      className={cn(
                        "rounded-full px-2 py-1 font-sans text-[10px] transition-colors",
                        filter === value
                          ? "bg-fg/[0.09] text-fg/85"
                          : "text-muted-fg/55 hover:bg-fg/[0.04] hover:text-fg/75",
                        value === "needs-you" && count > 0 && filter !== value && "text-amber-200/75",
                      )}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                      {count > 0 ? <span className="ml-1 font-mono text-[9px] tabular-nums opacity-70">{count}</span> : null}
                    </button>
                  ))}
                </div>}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
                {detachedEdits.length ? (
                  <div role="group" aria-label="Unsaved edits">
                    <div className="sticky top-0 z-[1] bg-(color:--work-popover-bg) px-2 pb-1 pt-2 font-sans text-[9.5px] font-semibold uppercase tracking-wide text-amber-200/60">
                      Unsaved edits
                      <span className="ml-1.5 font-mono tabular-nums opacity-70">{detachedEdits.length}</span>
                    </div>
                    {detachedEdits.map((held) => (
                      <DetachedEditRow
                        key={held.base.id}
                        id={held.base.id}
                        text={held.text}
                        onPreview={() => openDetail(held.base)}
                        onDiscard={() => setHeldEdits((current) => withoutHeldEdit(current, heldEditKey(held.ownerKey, held.base.id)))}
                      />
                    ))}
                  </div>
                ) : null}
                {visibleSections.length ? visibleSections.map((section) => (
                  <div key={section.key} role="group" aria-label={section.label}>
                    <div className="sticky top-0 z-[1] bg-(color:--work-popover-bg) px-2 pb-1 pt-2 font-sans text-[9.5px] font-semibold uppercase tracking-wide text-muted-fg/45">
                      {section.label}
                      <span className="ml-1.5 font-mono tabular-nums opacity-70">{section.entries.length}</span>
                    </div>
                    {section.entries.map((entry) => (
                      <DraftListRow
                        key={entry.id}
                        entry={entry}
                        highlighted={highlightedEntry?.id === entry.id}
                        busy={busy}
                        binding={entriesOwnerBinding}
                        unsavedEdit={hasUnsavedEdit(entry.id)}
                        openBlock={{ reason: rowOpenBlock(entry) }}
                        onHighlight={() => setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), entry.id)}
                        onPreview={() => openDetail(entry)}
                        onOpen={() => { void attach(entry); }}
                        onDelete={() => { void remove(entry); }}
                      />
                    ))}
                  </div>
                )) : listUnavailable ? (
                  <div className="px-3 py-7 text-center">
                    <div className="font-sans text-[11px] text-fg/60">Drafts did not load</div>
                    <div className="mt-1 font-sans text-[10px] leading-4 text-muted-fg/45">
                      The list could not be read. Check the connection, then try again.
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      className="mt-2.5 inline-flex h-7 items-center gap-1.5 rounded-lg bg-fg/[0.07] px-2.5 font-sans text-[11px] font-semibold text-fg/80 transition-colors hover:bg-fg/[0.11] disabled:cursor-default disabled:opacity-50"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => { void refresh(); }}
                    >
                      {busy ? <SpinnerGap size={12} className="animate-spin" aria-hidden /> : null}
                      {busy ? "Loading…" : "Try again"}
                    </button>
                  </div>
                ) : detachedEdits.length ? null : (
                  <div className="px-3 py-7 text-center">
                    <BookmarkSimple size={18} className="mx-auto text-muted-fg/28" aria-hidden />
                    <div className="mt-2 font-sans text-[11px] text-fg/60">
                      {activeQuery
                        ? "No draft matches"
                        : filter === "all"
                          ? "No drafts yet"
                          : filter === "drafts"
                            ? "No unsent drafts"
                            : filter === "scheduled"
                              ? "Nothing scheduled"
                              : "Nothing needs you"}
                    </div>
                    <div className="mt-1 font-sans text-[10px] leading-4 text-muted-fg/45">
                      {activeQuery
                        ? "Try other words, or clear the search."
                        : filter === "all" || filter === "drafts"
                          ? `Type a prompt and press ${shortcutLabel} to keep it here.`
                          : filter === "scheduled"
                            ? "Use Schedule send in the send menu to set one up."
                            : "Blocked and missed sends show up here."}
                    </div>
                  </div>
                )}
              </div>
              {visibleEntries.length ? (
                <div className="truncate border-t border-fg/[0.06] px-3 py-1.5 font-sans text-[9.5px] text-muted-fg/45">
                  {composerOccupied
                    ? "Your composer has text, so Open waits until you send, save or clear it."
                    : `↑↓ choose · Enter preview · ${modLabel}+Enter open · ${modLabel}+Backspace delete · Esc close`}
                </div>
              ) : null}
            </>
          )}

          {error ? (
            <Banner
              layout="inline"
              style={{ margin: 6 }}
              model={currentMutationIsGuidance
                ? { id: "draft-guidance", tone: "warning", title: error, report: false }
                : { id: "draft-error", tone: "error", title: error }}
            />
          ) : null}
        </div>
        </ViewportOverlayPortal>
      ) : null}
    </div>
  );
});

ComposerDraftsInner.displayName = "ComposerDrafts";

export const ComposerDrafts = React.memo(ComposerDraftsInner);
ComposerDrafts.displayName = "ComposerDrafts";
