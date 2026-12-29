import {
  BookmarkSimple,
  CalendarBlank,
  Check,
  File,
  Image,
  SpinnerGap,
  Trash,
  WarningCircle,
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
import { DraftDetailPanel } from "./DraftDetailPanel";
import {
  attachmentName,
  base64FromDataUrl,
  draftAttachmentCount,
  draftAttachments,
  draftAttachmentsUnavailable,
  draftEntryLabel,
  draftMetaLine,
  isDraftableAttachment,
  isPendingSchedule,
  isScheduledEntry,
  needsAttention,
  providerLabel,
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
 * Whether local display/storage state bound to `bindingKey` under `stamp` is
 * still owned. Remote and unpinned (`null`) keys require the account stamp to
 * remain current (`isAccountReadCurrent`); this computer's own (`local:`)
 * copies stay visible across sign-out and across `local <-> remote` switches.
 */
function isDraftBindingStillOwned(bindingKey: string | null, stamp: AccountReadStamp): boolean {
  if (!bindingKey) return isAccountReadCurrent(stamp);
  return isReadStillOwned(bindingKey, stamp);
}

/**
 * Whether initiating or continuing a NEW draft mutation (staging, create,
 * claim, delete, update, sendNow) or acknowledging user input (clearing the
 * composer, showing a save receipt, surfacing a mutation error) is still valid
 * under the real account stamp — including for `local:` projects.
 *
 * Stays true across same-account chat/computer switches (including
 * `local <-> remote`) and initial account resolution (`undefined -> userId`),
 * and turns false after any sign-out or account change (including A -> B -> A).
 */
function isDraftMutationAccountCurrent(stamp: AccountReadStamp): boolean {
  return isAccountReadCurrent(stamp);
}

/**
 * Whether a narrowly scoped COMPENSATING write on an already-mutated row may
 * run on `bindingKey`:
 * - Restoring a draft that `drafts.claim` already destructively deleted from
 *   this computer's exact original local project (preventing lost claimed drafts).
 * - Deleting a newly-created local row whose attached images were not preserved
 *   by the runtime (preventing broken text-only drafts or scheduled sends).
 *
 * Remote and unpinned bindings still require `isAccountReadCurrent(stamp)` so
 * no cross-account remote write can ever occur.
 */
function canRunCompensatingDraftWrite(bindingKey: string | null, stamp: AccountReadStamp): boolean {
  if (!bindingKey || isAccountOwnedCopyKey(bindingKey)) {
    return isAccountReadCurrent(stamp);
  }
  return true;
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
    && isDraftMutationAccountCurrent(a.accountStamp)
    && isDraftMutationAccountCurrent(b.accountStamp);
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

export type DraftFilter = "all" | "scheduled" | "needs-you";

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

function DraftImageThumbnail({
  attachment,
  composerMachineBinding,
}: {
  attachment: AgentChatFileRef;
  composerMachineBinding: OpenProjectBinding | null;
}) {
  const directUrl = attachment.type === "image-url" ? attachment.url : null;
  const [src, setSrc] = useState<string | null>(directUrl);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const capturedBinding = composerMachineBinding;
    let cancelled = false;
    setSrc(directUrl);
    setFailed(false);
    if (directUrl || attachment.type !== "image") return () => { cancelled = true; };
    void readAttachmentImageDataUrl(attachment.path, capturedBinding)
      .then(({ dataUrl }) => {
        if (!cancelled) setSrc(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
  }, [attachment, composerMachineBinding, directUrl]);

  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-fg/[0.08] bg-black/25 text-muted-fg/35">
      {src && !failed ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-cover"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <Image size={15} aria-hidden />
      )}
    </span>
  );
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
    ownerBindingKey: string | null;
    accountStamp: AccountReadStamp;
  } | null>(null);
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
    Record<string, { bindingKey: string | null; accountStamp: AccountReadStamp; message: string }>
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
  ) => {
    const key = draftsOwnerStorageKey(owner);
    setMutationErrorsByOwner((prev) => withBoundedErrorEntry(
      prev,
      key,
      message == null ? null : { bindingKey: owner.bindingKey, accountStamp: stamp, message },
    ));
  }, []);
  const listErrorEntry = listErrorsByBinding[currentBindingKey ?? ""];
  const currentListError = listErrorEntry && isDraftBindingStillOwned(listErrorEntry.bindingKey, listErrorEntry.accountStamp)
    ? listErrorEntry.message
    : null;
  const mutationErrorEntry = mutationErrorsByOwner[currentOwnerKey];
  const currentMutationError = mutationErrorEntry && isDraftMutationAccountCurrent(mutationErrorEntry.accountStamp)
    ? mutationErrorEntry.message
    : null;
  const error = currentMutationError ?? currentListError;
  const openEntry = openEntryState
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
    && isDraftMutationAccountCurrent(saveReceiptState.accountStamp);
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
  const nothingToShow = !hasComposerContent && entries.length === 0;
  const attachmentSignature = attachments.map((attachment) => (
    `${attachment.type}:${attachment.path}`
  )).join("\n");

  const scheduledCount = entries.filter((entry) => isScheduledEntry(entry) && isPendingSchedule(entry)).length;
  const needsYouCount = entries.filter(needsAttention).length;
  const visibleEntries = useMemo(() => {
    if (filter === "scheduled") return entries.filter(isScheduledEntry);
    if (filter === "needs-you") return entries.filter(needsAttention);
    return entries;
  }, [entries, filter]);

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
      setHighlightedIdForBinding(capturedKey, readStamp, (current) => (
        current && next.some((entry) => entry.id === current)
          ? current
          : next[0]?.id ?? null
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
    updateMenuOpen(false);
    setOpenEntryState(null);
    setEditTextState(null);
  }, [draftsVisible, updateMenuOpen]);

  useEffect(() => {
    updateMenuOpen(false);
    setOpenEntryState(null);
    setEditTextState(null);
    setSaveReceiptState((prev) => (prev && prev.ownerKey === currentOwnerKey ? prev : null));
  }, [currentOwnerKey, updateMenuOpen]);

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
        if (isDraftMutationAccountCurrent(entry.accountStamp)) next[key] = entry;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setSaveReceiptState((prev) => (
      prev && isDraftMutationAccountCurrent(prev.accountStamp) ? prev : null
    ));
    setOpenEntryState((prev) => (
      prev && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp) ? prev : null
    ));
    setEditTextState((prev) => (
      prev && isDraftBindingStillOwned(prev.ownerBindingKey, prev.accountStamp) ? prev : null
    ));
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
  }, [attachmentSignature, currentOwnerKey, draft, hasDraft, readCurrentOwner, setMutationError]);

  useEffect(() => {
    if (!subscribeDraftChange) return undefined;
    return subscribeDraftChange(() => {
      localContentEditRevRef.current += 1;
      setMutationError(readCurrentOwner(), null);
      if (menuOpenRef.current && readCurrentDraft().trim().length > 0) {
        updateMenuOpen(false);
      }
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

  useEffect(() => {
    // Dismiss the drafts menu when the user types even if a `drafts.list` error
    // is shown alongside older cached entries (so pressing Enter sends instead
    // of opening a draft). Keep it open only for an active mutation error.
    if (menuOpen && hasComposerContent && !currentMutationError) {
      updateMenuOpen(false);
    }
  }, [currentMutationError, hasComposerContent, menuOpen, updateMenuOpen]);

  useEffect(() => {
    if (menuOpen && entries.length === 0 && !busy && !error) {
      updateMenuOpen(false);
    }
  }, [busy, entries.length, error, menuOpen, updateMenuOpen]);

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
        || !isDraftMutationAccountCurrent(expectedOwner.accountStamp)
        || !isDraftMutationAccountCurrent(opAccountStamp)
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
      if (!entries.length) {
        if (error && draftsVisibleRef.current) updateMenuOpen(true);
        return null;
      }
      if (draftsVisibleRef.current) updateMenuOpen(true);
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
      && isDraftMutationAccountCurrent(opAccountStamp)
    );
    const abortIfAccountDropped = () => {
      if (isOperationStillAccountOwned()) return false;
      if (schedule !== null) throw new DraftOperationSupersededError();
      return true;
    };

    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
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
          // Narrow compensating cleanup: remove a newly-created local row that
          // failed to preserve its images so no broken draft or scheduled send
          // is left behind; never issue a cross-account remote delete.
          if (canRunCompensatingDraftWrite(operationBindingKey, opAccountStamp)) {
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
        && isDraftMutationAccountCurrent(opAccountStamp)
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
    }
  }, [disabled, entries.length, error, isBindingOwnerCurrent, modelId, onDraftChange, onRemoveAttachment, provider, readCurrentOwner, refresh, setHighlightedIdForBinding, setMutationError, updateMenuOpen]);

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
    operation: (ctx: { opOwner: DraftsFullOwner; opSeq: number }) => Promise<void>,
  ): Promise<void> => {
    if (operationInFlightRef.current) return;
    const opOwner = readCurrentOwner();
    const opSeq = ++operationSeqRef.current;
    operationInFlightRef.current = true;
    setBusy(true);
    setMutationError(opOwner, null, opOwner.accountStamp);
    try {
      await operation({ opOwner, opSeq });
    } catch (operationError) {
      if (
        operationSeqRef.current === opSeq
        && isDraftMutationAccountCurrent(opOwner.accountStamp)
      ) {
        setMutationError(opOwner, draftErrorMessage(operationError, fallback), opOwner.accountStamp);
      }
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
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
    if (draftAttachmentsUnavailable(entry)) {
      setMutationError(
        opOwnerAtClick,
        "These images live on the machine where this draft was made. Connect to that machine to use it.",
        opOwnerAtClick.accountStamp,
      );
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
    await runDraftOperation("Could not attach this draft.", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isDraftMutationAccountCurrent(opOwner.accountStamp)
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
      if (!canRunCompensatingDraftWrite(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      if (!claimed) {
        if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
          await refresh(operationBinding);
        }
        if (operationSeqRef.current === opSeq && isDraftMutationAccountCurrent(opOwner.accountStamp)) {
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
      // Narrow compensating restore: put ONLY plain unscheduled content back
      // onto the exact original local project (or same-account remote project)
      // when `drafts.claim` already destructively deleted the row; never re-arm
      // a schedule, never retry on ambiguous error, and never write cross-account
      // to a remote runtime.
      const restorePlainClaimedDraft = async (reasonForUser?: string): Promise<void> => {
        if (!canRunCompensatingDraftWrite(operationBindingKey, opOwner.accountStamp)) {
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
          if (reasonForUser && isDraftMutationAccountCurrent(opOwner.accountStamp)) {
            setMutationError(opOwner, reasonForUser, opOwner.accountStamp);
          }
        } catch (restoreError) {
          if (isDraftMutationAccountCurrent(opOwner.accountStamp)) {
            const detail = draftErrorMessage(restoreError, "Could not put the draft back.");
            setMutationError(
              opOwner,
              `Your draft was opened while the composer changed and could not be restored: ${detail}`,
              opOwner.accountStamp,
            );
          }
        }
      };
      const safeToApplyToComposer = operationSeqRef.current === opSeq
        && draftsVisibleRef.current
        && sameDraftsFullOwner(opOwner, readCurrentOwner())
        && (claimedAttachments.length === 0 || (!disabled && latestCanAcceptAttachmentsRef.current))
        && readContentEditRev() === editRevAtStart
        && readCurrentDraft() === textAtStart
        && latestAttachmentsRef.current.length === attachmentsAtStart.length
        && latestAttachmentsRef.current.every((current, index) => (
          Boolean(attachmentsAtStart[index] && sameAttachment(current, attachmentsAtStart[index]!))
        ));
      if (!safeToApplyToComposer) {
        await restorePlainClaimedDraft(
          claimedAttachments.length > 0 && !latestCanAcceptAttachmentsRef.current
            ? (latestAttachBlockedReasonRef.current ?? "Wait for attachments to finish copying before opening this draft.")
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
      onDraftChange(claimed.text);
    });
  }, [disabled, entriesOwnerBinding, isBindingOwnerCurrent, onAddAttachment, onDraftChange, onRemoveAttachment, readCurrentOwner, refresh, runDraftOperation, setHighlightedIdForBinding, setMutationError, updateMenuOpen]);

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
    if (!isDraftMutationAccountCurrent(opAccountStamp) || !isDraftBindingStillOwned(operationBindingKey, opAccountStamp)) {
      return false;
    }
    if (!allowDetachedConsume && !isBindingOwnerCurrent(operationBindingKey, opAccountStamp)) {
      return false;
    }
    const opSeq = ++operationSeqRef.current;
    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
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
        setOpenEntryState((current) => (
          current
          && current.entry.id === entry.id
          && current.ownerBindingKey === operationBindingKey
          && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
            ? null
            : current
        ));
      }
      return true;
    } catch (deleteError) {
      if (
        operationSeqRef.current === opSeq
        && isDraftMutationAccountCurrent(opAccountStamp)
      ) {
        setMutationError(opOwner, draftErrorMessage(deleteError, "Could not delete this draft."), opAccountStamp);
      }
      return false;
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
    }
  }, [entriesOwnerBinding, isBindingOwnerCurrent, readCurrentOwner, refresh, setHighlightedIdForBinding, setMutationError]);

  const saveEdit = useCallback(async (entry: DraftEntry, text: string) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    await runDraftOperation("Could not save this draft.", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isDraftMutationAccountCurrent(opOwner.accountStamp)
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
      ) {
        return;
      }
      const updated = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.update({ id: entry.id, text }, chatPin));
      if (!isDraftBindingStillOwned(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      if (!updated) {
        if (operationSeqRef.current === opSeq && isDraftMutationAccountCurrent(opOwner.accountStamp)) {
          setMutationError(opOwner, "That draft was taken on another machine.", opOwner.accountStamp);
        }
        if (isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
          await refresh(operationBinding);
          setOpenEntryState((current) => (
            current
            && current.entry.id === entry.id
            && current.ownerBindingKey === operationBindingKey
            && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
              ? null
              : current
          ));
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
      if (!isDraftMutationAccountCurrent(opOwner.accountStamp)) return;
      setOpenEntryState((current) => (
        current
        && current.entry.id === entry.id
        && current.ownerBindingKey === operationBindingKey
        && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
          ? { entry: updated, ownerBindingKey: operationBindingKey, accountStamp: opOwner.accountStamp }
          : current
      ));
      setEditTextState((current) => (
        current
        && current.entryId === entry.id
        && current.ownerBindingKey === operationBindingKey
        && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
          ? { ...current, text: updated.text }
          : current
      ));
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
    await runDraftOperation("Could not send this draft.", async ({ opOwner }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isDraftMutationAccountCurrent(opOwner.accountStamp)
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
        if (isDraftMutationAccountCurrent(opOwner.accountStamp)) {
          setOpenEntryState((current) => (
            current
            && current.entry.id === entry.id
            && current.ownerBindingKey === operationBindingKey
            && isDraftBindingStillOwned(current.ownerBindingKey, current.accountStamp)
              ? null
              : current
          ));
        }
      }
    });
  }, [entriesOwnerBinding, isBindingOwnerCurrent, refresh, runDraftOperation]);

  /** Copy a draft to the top of the list; the copy is a plain draft. */
  const duplicate = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    await runDraftOperation("Could not duplicate this draft.", async ({ opOwner, opSeq }) => {
      if (
        operationBindingKey !== opOwner.bindingKey
        || !isDraftMutationAccountCurrent(opOwner.accountStamp)
        || !isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)
      ) {
        return;
      }
      const entryAttachments = draftAttachments(entry);
      const created = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create({
        text: entry.text,
        ...(entryAttachments.length ? { attachments: entryAttachments } : {}),
        provider: entry.provider,
        modelId: entry.modelId,
        originSessionId: entry.originSessionId ?? null,
      }, chatPin));
      if (!isBindingOwnerCurrent(operationBindingKey, opOwner.accountStamp)) {
        return;
      }
      await refresh(operationBinding);
      if (
        operationSeqRef.current === opSeq
        && draftsVisibleRef.current
        && menuOpenRef.current
        && sameDraftsFullOwner(opOwner, readCurrentOwner())
      ) {
        setOpenEntryState({ entry: created, ownerBindingKey: operationBindingKey, accountStamp: opOwner.accountStamp });
        setEditTextState({ entryId: created.id, ownerBindingKey: operationBindingKey, accountStamp: opOwner.accountStamp, text: created.text });
      }
    });
  }, [entriesOwnerBinding, isBindingOwnerCurrent, readCurrentOwner, refresh, runDraftOperation]);

  const handleMenuKeyDown = useCallback((event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
  }): boolean => {
    if (!effectiveMenuOpen || !menuOpenRef.current) return false;
    if (event.key === "Escape") {
      if (openEntry) {
        setOpenEntryState(null);
        setEditTextState(null);
        return true;
      }
      updateMenuOpen(false);
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!visibleEntries.length) return true;
      const currentIndex = visibleEntries.findIndex((entry) => entry.id === highlightedEntry?.id);
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const base = currentIndex >= 0 ? currentIndex : direction > 0 ? -1 : 0;
      const nextIndex = (base + direction + visibleEntries.length) % visibleEntries.length;
      setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), visibleEntries[nextIndex]?.id ?? null);
      return true;
    }
    if (event.key === "Enter" && highlightedEntry) {
      const stamp = accountReadStamp();
      setOpenEntryState({ entry: highlightedEntry, ownerBindingKey: currentBindingKey, accountStamp: stamp });
      setEditTextState({ entryId: highlightedEntry.id, ownerBindingKey: currentBindingKey, accountStamp: stamp, text: highlightedEntry.text });
      return true;
    }
    if (event.key === "Backspace" && (event.metaKey || event.ctrlKey) && highlightedEntry) {
      void remove(highlightedEntry);
      return true;
    }
    return false;
  }, [currentBindingKey, effectiveMenuOpen, highlightedEntry, openEntry, remove, setHighlightedIdForBinding, updateMenuOpen, visibleEntries]);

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

  const openDetail = useCallback((entry: DraftEntry) => {
    const stamp = accountReadStamp();
    setHighlightedIdForBinding(currentBindingKey, stamp, entry.id);
    setOpenEntryState({ entry, ownerBindingKey: currentBindingKey, accountStamp: stamp });
    setEditTextState({ entryId: entry.id, ownerBindingKey: currentBindingKey, accountStamp: stamp, text: entry.text });
  }, [currentBindingKey, setHighlightedIdForBinding]);

  // The button reads only facts about the draft (empty or not), so it skips
  // the keystrokes that do not change them.
  const saveButton = useMemo(() => (renderButton ? (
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
          aria-expanded={effectiveMenuOpen}
          disabled={disabled || busy || (nothingToShow && !error)}
          className={cn(
            "relative inline-flex h-7 w-7 items-center justify-center rounded-lg transition-[color,background-color,transform] duration-150",
            "text-muted-fg/38 hover:bg-violet-500/[0.07] hover:text-violet-200/75",
            effectiveMenuOpen && "bg-violet-500/[0.09] text-violet-100/80",
            error && !effectiveMenuOpen && "text-red-300/80",
            saveReceiptVisible && "text-emerald-200/80",
            "disabled:cursor-not-allowed disabled:opacity-35",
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
          {entries.length > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 inline-flex min-w-3.5 items-center justify-center rounded-full border border-[color:var(--chat-panel-border)] bg-[var(--chat-panel-bg)] px-1 font-mono text-[8px] font-bold leading-3.5 tabular-nums text-fg/68">
              {entries.length}
            </span>
          ) : null}
        </button>
      </SmartTooltip>
  ) : null), [busy, disabled, effectiveMenuOpen, entries.length, error, hasComposerContent, nothingToShow, renderButton, save, saveReceiptKey, saveReceiptVisible, shortcutLabel]);

  return (
    <div
      ref={rootRef}
      className={cn("relative shrink-0", renderButton ? "w-7" : "w-0")}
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
          className="pointer-events-auto absolute flex max-h-[calc(100vh-32px)] w-[min(380px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-fg/[0.09] bg-(color:--work-popover-bg) shadow-[0_24px_72px_-28px_rgba(0,0,0,0.95)] backdrop-blur-2xl"
          style={{ left: menuPosition.left, top: menuPosition.top }}
        >
          {openEntry ? (
            <DraftDetailPanel
              entry={openEntry}
              text={editText}
              onTextChange={setEditText}
              busy={busy}
              composerMachineBinding={entriesOwnerBinding}
              onBack={() => { setOpenEntryState(null); setEditTextState(null); }}
              onClose={() => { setOpenEntryState(null); setEditTextState(null); updateMenuOpen(false); }}
              onSaveEdit={(entry, text) => { void saveEdit(entry, text); }}
              onAttach={(entry) => { void attach(entry); }}
              onSendNow={(entry) => { void sendNow(entry); }}
              onDuplicate={(entry) => { void duplicate(entry); }}
              onSchedule={onRequestSchedule ? (entry) => {
                onRequestSchedule(entry);
                setOpenEntryState(null);
                setEditTextState(null);
                updateMenuOpen(false);
              } : undefined}
            />
          ) : (
            <>
              <div className="border-b border-fg/[0.06] px-3.5 pt-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-sans text-[11px] font-semibold text-fg/82">Drafts</div>
                    <div className="mt-0.5 font-sans text-[9.5px] text-muted-fg/42">Shared through this project’s {BRAND.NAME} runtime</div>
                  </div>
                  <button
                    type="button"
                    className="rounded-md px-1.5 py-1 font-sans text-[10px] text-muted-fg/45 transition-colors hover:bg-fg/[0.05] hover:text-fg/70"
                    onClick={() => updateMenuOpen(false)}
                  >
                    Close
                  </button>
                </div>
                <div className="mt-2 flex items-center gap-1 pb-2">
                  {([
                    ["all", "All", entries.length],
                    ["scheduled", "Scheduled", scheduledCount],
                    ["needs-you", "Needs you", needsYouCount],
                  ] as const).map(([value, label, count]) => (
                    <button
                      key={value}
                      type="button"
                      className={cn(
                        "rounded-full px-2 py-1 font-sans text-[10px] transition-colors",
                        filter === value
                          ? "bg-fg/[0.09] text-fg/85"
                          : "text-muted-fg/48 hover:bg-fg/[0.04] hover:text-fg/70",
                        value === "needs-you" && count > 0 && filter !== value && "text-amber-200/70",
                      )}
                      onClick={() => setFilter(value)}
                    >
                      {label}
                      {count > 0 ? <span className="ml-1 font-mono text-[9px] tabular-nums opacity-70">{count}</span> : null}
                    </button>
                  ))}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                {visibleEntries.length ? visibleEntries.map((entry) => {
                  const highlighted = highlightedEntry?.id === entry.id;
                  const source = providerLabel(entry);
                  const entryAttachments = draftAttachments(entry);
                  const attachmentCount = draftAttachmentCount(entry);
                  const attachmentsUnavailable = draftAttachmentsUnavailable(entry);
                  const imageAttachment = entryAttachments.find((attachment) => (
                    attachment.type === "image" || attachment.type === "image-url"
                  ));
                  const attention = needsAttention(entry);
                  const scheduled = isScheduledEntry(entry);
                  return (
                    <div
                      key={entry.id}
                      className={cn(
                        "group flex cursor-default items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors",
                        highlighted ? "bg-fg/[0.075]" : "hover:bg-fg/[0.04]",
                      )}
                      onMouseMove={() => setHighlightedIdForBinding(currentBindingKey, accountReadStamp(), entry.id)}
                    >
                      {imageAttachment ? (
                        <DraftImageThumbnail
                          attachment={imageAttachment}
                          composerMachineBinding={entriesOwnerBinding}
                        />
                      ) : attachmentCount ? (
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-fg/[0.08] bg-black/25 text-muted-fg/35">
                          {attachmentsUnavailable ? <Image size={15} aria-hidden /> : <File size={15} aria-hidden />}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={() => openDetail(entry)}
                        title={attachmentsUnavailable ? "Images unavailable on this machine" : undefined}
                      >
                        <div className="flex items-center gap-1.5">
                          {attention ? (
                            <WarningCircle size={12} className="shrink-0 text-amber-300/85" aria-hidden />
                          ) : scheduled ? (
                            <CalendarBlank size={12} className="shrink-0 text-violet-300/70" aria-hidden />
                          ) : null}
                          <span className="truncate font-sans text-[11.5px] leading-5 text-fg/78">
                            {draftEntryLabel(entry, entryAttachments)}
                          </span>
                        </div>
                        <div className={cn(
                          "mt-0.5 flex items-center gap-1.5 font-mono text-[9px]",
                          attention ? "text-amber-200/60" : "text-muted-fg/38",
                        )}>
                          <span className="truncate">{draftMetaLine(entry)}</span>
                          {attachmentCount ? (
                            <>
                              <span aria-hidden>·</span>
                              <span>
                                {attachmentCount} image{attachmentCount === 1 ? "" : "s"}
                                {attachmentsUnavailable ? " elsewhere" : ""}
                              </span>
                            </>
                          ) : null}
                          {source ? <span aria-hidden>·</span> : null}
                          {source ? <span>{source}</span> : null}
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label="Delete draft"
                        disabled={busy}
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-fg/28 opacity-0 transition-[opacity,color,background-color] hover:bg-red-500/10 hover:text-red-300/75 focus:opacity-100 group-hover:opacity-100 disabled:opacity-30"
                        onClick={() => void remove(entry)}
                      >
                        <Trash size={12} aria-hidden />
                      </button>
                    </div>
                  );
                }) : (
                  <div className="px-3 py-6 text-center">
                    <BookmarkSimple size={18} className="mx-auto text-muted-fg/24" aria-hidden />
                    <div className="mt-2 font-sans text-[11px] text-fg/55">
                      {filter === "all"
                        ? "No drafts yet"
                        : filter === "scheduled"
                          ? "Nothing scheduled"
                          : "Nothing needs you"}
                    </div>
                    <div className="mt-1 font-sans text-[10px] leading-4 text-muted-fg/38">
                      {filter === "all"
                        ? `Type a prompt and press ${shortcutLabel}.`
                        : filter === "scheduled"
                          ? "Use Scheduled send from the send menu to arm one."
                          : "Blocked and missed sends show up here."}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {error ? (
            <Banner
              layout="inline"
              style={{ margin: 6 }}
              model={{ id: "draft-error", tone: "error", title: error }}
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
