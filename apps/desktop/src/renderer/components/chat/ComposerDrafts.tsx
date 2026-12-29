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
import { withChatPin } from "./chatMachinePin";
import { BRAND } from "../../../shared/brand";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { isReadStillOwned, useAccountOwnedReadEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp, sameReadStamp, type AccountReadStamp } from "../../state/accountScopedStorage";

const DRAFTS_MENU_MAX_WIDTH = 380;
const DRAFTS_MENU_VIEWPORT_MARGIN = 16;
const DRAFTS_MENU_GAP = 10;
const LOCAL_RUNTIME_PROJECT_UNAVAILABLE_MESSAGE =
  "Local runtime project is not available for this window.";

export type ComposerDraftsExpectedOwner = {
  bindingKey: string | null;
  draftScopeKey: string | null;
  accountStamp: AccountReadStamp;
};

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
  /** Draft scope key for the active composer; guards late save completion from clearing another chat's draft. */
  draftScopeKey?: string | null;
  buttonVisible: boolean;
  shortcutLabel: string;
  disabled?: boolean;
  onDraftChange: (value: string) => void;
  onAddAttachment: (attachment: AgentChatFileRef) => void;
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
  draftScopeKey = null,
  buttonVisible,
  shortcutLabel,
  disabled = false,
  onDraftChange,
  onAddAttachment,
  onRemoveAttachment,
  onRequestSchedule,
}, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const operationInFlightRef = useRef(false);
  const refreshSequenceRef = useRef(0);
  const latestDraftRef = useRef(draft ?? "");
  if (draft !== undefined) latestDraftRef.current = draft;
  const latestGetDraftRef = useRef(getDraft);
  latestGetDraftRef.current = getDraft;
  const readCurrentDraft = () => (latestGetDraftRef.current ? latestGetDraftRef.current() : latestDraftRef.current);
  const latestAttachmentsRef = useRef(attachments);
  latestAttachmentsRef.current = attachments;
  const pageShown = useProjectPageShown();
  const draftsVisible = pageShown && isVisible;
  const draftsVisibleRef = useRef(draftsVisible);
  draftsVisibleRef.current = draftsVisible;
  const latestDraftScopeKeyRef = useRef(draftScopeKey);
  latestDraftScopeKeyRef.current = draftScopeKey;
  const latestComposerMachineBindingRef = useRef(composerMachineBinding);
  latestComposerMachineBindingRef.current = composerMachineBinding;
  /** The machine each draft saved here went to, for `consume`. */
  const savedDraftBindingsRef = useRef(new Map<string, OpenProjectBinding | null>());
  const [draftSnapshot, setDraftSnapshot] = useState<{
    entries: DraftEntry[];
    ownerBinding: OpenProjectBinding | null;
  }>({
    entries: [],
    ownerBinding: null,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const [filter, setFilter] = useState<DraftFilter>("all");
  const [openEntry, setOpenEntry] = useState<DraftEntry | null>(null);
  const [editText, setEditText] = useState<string>("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const currentBindingKey = composerMachineBinding?.key ?? null;
  const accountReadEpoch = useAccountOwnedReadEpoch(currentBindingKey);
  const accountReadEpochRef = useRef(accountReadEpoch);
  accountReadEpochRef.current = accountReadEpoch;
  // Owner- and account-scoped error: never leaks to another project/account
  // and remains available on return without auto-opening a hidden portal.
  const [errorState, setErrorState] = useState<{
    ownerKey: string | null;
    accountEpoch: number;
    message: string;
  } | null>(null);
  const setError = useCallback((
    message: string | null,
    ownerKey: string | null = latestComposerMachineBindingRef.current?.key ?? null,
    epoch: number = accountReadEpochRef.current,
  ) => {
    setErrorState((prev) => {
      if (message == null) return prev === null ? prev : null;
      if (prev && prev.ownerKey === ownerKey && prev.accountEpoch === epoch && prev.message === message) return prev;
      return { ownerKey, accountEpoch: epoch, message };
    });
  }, []);
  const error = errorState && errorState.ownerKey === currentBindingKey && errorState.accountEpoch === accountReadEpoch
    ? errorState.message
    : null;
  const effectiveMenuOpen = draftsVisible && menuOpen;
  const [saveReceiptKey, setSaveReceiptKey] = useState(0);
  const [saveReceiptVisible, setSaveReceiptVisible] = useState(false);
  const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0 });
  const draftableComposerAttachments = useMemo(
    () => attachments.filter(isDraftableAttachment),
    [attachments],
  );
  const entriesOwnerBinding = draftSnapshot.ownerBinding;
  const entriesOwnerBindingKey = entriesOwnerBinding?.key ?? null;
  const entries = entriesOwnerBindingKey === currentBindingKey ? draftSnapshot.entries : [];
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
    const readEpoch = accountReadEpochRef.current;
    const sequence = ++refreshSequenceRef.current;
    try {
      const next = await withChatPin(capturedBinding, (chatPin) => window.ade.agentChat.drafts.list(chatPin));
      if (sequence !== refreshSequenceRef.current) return;
      if (!isReadStillOwned(capturedKey, readStamp)) return;
      setDraftSnapshot({
        entries: next,
        ownerBinding: capturedBinding,
      });
      setHighlightedId((current) => (
        current && next.some((entry) => entry.id === current)
          ? current
          : next[0]?.id ?? null
      ));
      setError(null);
    } catch (refreshError) {
      if (sequence !== refreshSequenceRef.current) return;
      if (!isReadStillOwned(capturedKey, readStamp)) return;
      if (await isStaleLocalDraftRequest(refreshError, capturedBinding)) {
        return;
      }
      if (sequence !== refreshSequenceRef.current || !isReadStillOwned(capturedKey, readStamp)) return;
      setError(draftErrorMessage(refreshError, "Could not load drafts."), capturedKey, readEpoch);
    }
  }, [setError]);

  // Dismiss body-portaled Drafts menu when parked so a hidden project never
  // keeps a portal or document listeners active over another project.
  useEffect(() => {
    if (draftsVisible) return;
    setMenuOpen(false);
    setOpenEntry(null);
  }, [draftsVisible]);

  // Drop account-owned drafts state on account switch or sign-out.
  useEffect(() => {
    refreshSequenceRef.current += 1;
    setDraftSnapshot({ entries: [], ownerBinding: null });
    setErrorState(null);
    setMenuOpen(false);
    setOpenEntry(null);
  }, [accountReadEpoch]);

  useEffect(() => {
    if (active && draftsVisible) void refresh();
  }, [active, accountReadEpoch, currentBindingKey, draftsVisible, refresh]);

  useEffect(() => {
    if (!saveReceiptVisible) return;
    const timer = window.setTimeout(() => setSaveReceiptVisible(false), 900);
    return () => window.clearTimeout(timer);
  }, [saveReceiptKey, saveReceiptVisible]);

  useEffect(() => {
    setError(null);
  }, [attachmentSignature, draft, hasDraft, setError]);

  useEffect(() => {
    if (!error || !subscribeDraftChange) return;
    return subscribeDraftChange(() => setError(null));
  }, [error, setError, subscribeDraftChange]);

  useEffect(() => {
    if (!effectiveMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node) || menuRef.current?.contains(event.target as Node)) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [effectiveMenuOpen]);

  useEffect(() => {
    if (menuOpen && hasComposerContent && !error) {
      setMenuOpen(false);
    }
  }, [error, hasComposerContent, menuOpen]);

  useEffect(() => {
    if (menuOpen && entries.length === 0 && !busy && !error) {
      setMenuOpen(false);
    }
  }, [busy, entries.length, error, menuOpen]);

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
   */
  const persistComposerDraft = useCallback(async (
    schedule: DraftScheduleInput | null,
    preserveDraft: boolean,
    expectedOwner?: ComposerDraftsExpectedOwner,
  ): Promise<DraftEntry | null> => {
    if (disabled || operationInFlightRef.current) return null;
    const operationBinding = composerMachineBinding;
    const operationBindingKey = operationBinding?.key ?? null;
    const savedDraftScopeKey = latestDraftScopeKeyRef.current;
    const opAccountStamp = accountReadStamp();
    const opAccountEpoch = accountReadEpochRef.current;
    if (expectedOwner) {
      if (
        expectedOwner.bindingKey !== operationBindingKey
        || expectedOwner.draftScopeKey !== savedDraftScopeKey
        || !sameReadStamp(expectedOwner.accountStamp, opAccountStamp)
        || !isReadStillOwned(operationBindingKey, expectedOwner.accountStamp)
      ) {
        return null;
      }
    }
    const savedText = readCurrentDraft();
    const savedComposerAttachments = [...latestAttachmentsRef.current];
    const savedAttachments = savedComposerAttachments.filter(isDraftableAttachment);
    if (savedAttachments.length > MAX_DRAFT_ATTACHMENTS) {
      const msg = `A draft can hold up to ${MAX_DRAFT_ATTACHMENTS} images.`;
      if (schedule !== null) throw new Error(msg);
      setError(msg, operationBindingKey, opAccountEpoch);
      if (draftsVisibleRef.current) setMenuOpen(true);
      return null;
    }
    if (!savedText.trim() && savedAttachments.length === 0) {
      if (schedule !== null) return null;
      if (!entries.length) {
        if (error && draftsVisibleRef.current) setMenuOpen(true);
        return null;
      }
      if (draftsVisibleRef.current) setMenuOpen(true);
      await refresh(operationBinding);
      return null;
    }

    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
    setError(null);
    try {
      const storedAttachments: AgentChatFileRef[] = [];
      for (const attachment of savedAttachments) {
        if (attachment.type === "image-url") {
          storedAttachments.push(attachment);
          continue;
        }
        const { dataUrl } = await readAttachmentImageDataUrl(attachment.path, operationBinding);
        const saved = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.saveTempAttachment({
          data: base64FromDataUrl(dataUrl),
          filename: attachmentName(attachment.path),
        }, chatPin));
        storedAttachments.push({ path: saved.path, type: "image" });
      }
      if (!isReadStillOwned(operationBindingKey, opAccountStamp)) {
        return null;
      }
      const created = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create({
        text: savedText,
        ...(storedAttachments.length ? { attachments: storedAttachments } : {}),
        provider,
        modelId,
        ...(schedule ? { schedule } : {}),
      }, chatPin));
      savedDraftBindingsRef.current.set(created.id, operationBinding);
      if (storedAttachments.length > 0) {
        const confirmedAttachments = draftAttachments(created);
        const runtimeConfirmedImages = storedAttachments.every((stored) => (
          confirmedAttachments.some((confirmed) => sameAttachment(confirmed, stored))
        ));
        if (!runtimeConfirmedImages) {
          try {
            await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.delete({ id: created.id }, chatPin));
          } catch {
            // The composer remains intact even if an older runtime cannot roll
            // back the text-only compatibility write.
          }
          throw new Error(`The connected ${BRAND.NAME} runtime could not preserve the attached images. They are still in your composer.`);
        }
      }
      const stillSameOwner = isReadStillOwned(operationBindingKey, opAccountStamp)
        && (latestComposerMachineBindingRef.current?.key ?? null) === operationBindingKey;
      if (stillSameOwner) {
        setDraftSnapshot((current) => ({
          entries: [
            created,
            ...((current.ownerBinding?.key ?? null) === operationBindingKey
              ? current.entries.filter((entry) => entry.id !== created.id)
              : []),
          ].slice(0, MAX_DRAFTS + MAX_SCHEDULED_DRAFTS),
          ownerBinding: operationBinding,
        }));
        setHighlightedId(created.id);
        setSaveReceiptKey((current) => current + 1);
        setSaveReceiptVisible(true);
        setMenuOpen(false);
      }
      // The runtime has durably accepted the draft. Only now is it safe to
      // clear the exact text that was saved — and only if this composer is
      // still on the same binding, draft scope, account, and unchanged text.
      const composerUnchanged = stillSameOwner
        && latestDraftScopeKeyRef.current === savedDraftScopeKey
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
      if (schedule !== null) {
        // Scheduled-send failures are owned by AgentChatComposer (inline banner
        // / popover) so a late failure never opens ComposerDrafts' body portal
        // over another project.
        throw saveError;
      }
      if (isReadStillOwned(operationBindingKey, opAccountStamp)) {
        setError(draftErrorMessage(saveError, "Could not save this draft."), operationBindingKey, opAccountEpoch);
        if (
          draftsVisibleRef.current
          && (latestComposerMachineBindingRef.current?.key ?? null) === operationBindingKey
        ) {
          setMenuOpen(true);
        }
      }
      return null;
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
    }
  }, [composerMachineBinding, disabled, entries.length, error, modelId, onDraftChange, onRemoveAttachment, provider, refresh, setError]);

  const save = useCallback(
    (preserveDraft = false) => persistComposerDraft(null, preserveDraft),
    [persistComposerDraft],
  );

  /**
   * One shape for every draft mutation: refuse while another is in flight,
   * mark busy, clear the error, and turn any throw into the row's message.
   * Five operations had copied this block, which is how one of them ends up
   * forgetting the `finally`.
   */
  const runDraftOperation = useCallback(async (
    fallback: string,
    operation: () => Promise<void>,
  ): Promise<void> => {
    if (operationInFlightRef.current) return;
    operationInFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (operationError) {
      setError(draftErrorMessage(operationError, fallback));
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
    }
  }, [setError]);

  /**
   * Claim a draft and put it in the composer.
   *
   * The claim — a delete on the runtime — happens BEFORE the composer is
   * filled, so the machine that loses the race never receives the text. The
   * old order filled first and deleted after, which left the same draft in two
   * composers and could send it twice.
   */
  const attach = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    if (draftAttachmentsUnavailable(entry)) {
      setError("These images live on the machine where this draft was made. Connect to that machine to use it.");
      return;
    }
    await runDraftOperation("Could not attach this draft.", async () => {
      refreshSequenceRef.current += 1;
      const claimed = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.claim({ id: entry.id }, chatPin));
      if (!claimed) {
        if ((latestComposerMachineBindingRef.current?.key ?? null) === (operationBinding?.key ?? null)) {
          await refresh(operationBinding);
        }
        setError("That draft was taken on another machine.");
        return;
      }
      const operationBindingKey = operationBinding?.key ?? null;
      setDraftSnapshot((current) => (
        (current.ownerBinding?.key ?? null) === operationBindingKey
          ? { ...current, entries: current.entries.filter((candidate) => candidate.id !== claimed.id) }
          : current
      ));
      setHighlightedId(null);
      setMenuOpen(false);
      setOpenEntry(null);
      onDraftChange(claimed.text);
      for (const attachment of draftAttachments(claimed)) {
        onAddAttachment(attachment);
      }
    });
  }, [entriesOwnerBinding, onAddAttachment, onDraftChange, refresh, runDraftOperation, setError]);

  const remove = useCallback(async (
    entry: DraftEntry,
    binding: OpenProjectBinding | null = entriesOwnerBinding,
  ): Promise<boolean> => {
    if (operationInFlightRef.current) return false;
    const operationBinding = binding;
    const operationBindingKey = operationBinding?.key ?? null;
    operationInFlightRef.current = true;
    refreshSequenceRef.current += 1;
    setBusy(true);
    setError(null);
    try {
      const deleted = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.delete({ id: entry.id }, chatPin));
      if (!deleted) {
        if ((latestComposerMachineBindingRef.current?.key ?? null) === operationBindingKey) {
          await refresh(operationBinding);
        }
        return false;
      }
      setDraftSnapshot((current) => (
        (current.ownerBinding?.key ?? null) === operationBindingKey
          ? { ...current, entries: current.entries.filter((candidate) => candidate.id !== entry.id) }
          : current
      ));
      setHighlightedId((current) => current === entry.id ? null : current);
      setOpenEntry((current) => current?.id === entry.id ? null : current);
      return true;
    } catch (deleteError) {
      setError(draftErrorMessage(deleteError, "Could not delete this draft."));
      return false;
    } finally {
      operationInFlightRef.current = false;
      setBusy(false);
    }
  }, [entriesOwnerBinding, refresh, setError]);

  const saveEdit = useCallback(async (entry: DraftEntry, text: string) => {
    const operationBinding = entriesOwnerBinding;
    await runDraftOperation("Could not save this draft.", async () => {
      const updated = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.update({ id: entry.id, text }, chatPin));
      if (!updated) {
        setError("That draft was taken on another machine.");
        await refresh(operationBinding);
        setOpenEntry(null);
        return;
      }
      setDraftSnapshot((current) => (
        (current.ownerBinding?.key ?? null) === (operationBinding?.key ?? null)
          ? { ...current, entries: current.entries.map((candidate) => (
            candidate.id === updated.id ? updated : candidate
          )) }
          : current
      ));
      setOpenEntry(updated);
    });
  }, [entriesOwnerBinding, refresh, runDraftOperation, setError]);

  /**
   * Deliver a draft immediately. The row keeps whatever schedule it had, so a
   * manual send that fails leaves the armed send alone rather than cancelling
   * it as a side effect.
   */
  const sendNow = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    await runDraftOperation("Could not send this draft.", async () => {
      const result = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.sendNow({ id: entry.id }, chatPin));
      if (!result.ok) {
        throw new Error(result.error?.trim() || "Could not send this draft.");
      }
      await refresh(operationBinding);
      setOpenEntry(null);
    });
  }, [entriesOwnerBinding, refresh, runDraftOperation]);

  /** Copy a draft to the top of the list; the copy is a plain draft. */
  const duplicate = useCallback(async (entry: DraftEntry) => {
    const operationBinding = entriesOwnerBinding;
    await runDraftOperation("Could not duplicate this draft.", async () => {
      const attachments = draftAttachments(entry);
      const created = await withChatPin(operationBinding, (chatPin) => window.ade.agentChat.drafts.create({
        text: entry.text,
        ...(attachments.length ? { attachments } : {}),
        provider: entry.provider,
        modelId: entry.modelId,
        originSessionId: entry.originSessionId ?? null,
      }, chatPin));
      await refresh(operationBinding);
      setOpenEntry(created);
    });
  }, [entriesOwnerBinding, refresh, runDraftOperation]);

  const handleMenuKeyDown = useCallback((event: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
  }): boolean => {
    if (!effectiveMenuOpen) return false;
    if (event.key === "Escape") {
      if (openEntry) {
        setOpenEntry(null);
        return true;
      }
      setMenuOpen(false);
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!visibleEntries.length) return true;
      const currentIndex = visibleEntries.findIndex((entry) => entry.id === highlightedEntry?.id);
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const base = currentIndex >= 0 ? currentIndex : direction > 0 ? -1 : 0;
      const nextIndex = (base + direction + visibleEntries.length) % visibleEntries.length;
      setHighlightedId(visibleEntries[nextIndex]?.id ?? null);
      return true;
    }
    if (event.key === "Enter" && highlightedEntry) {
      setOpenEntry(highlightedEntry);
      return true;
    }
    if (event.key === "Backspace" && (event.metaKey || event.ctrlKey) && highlightedEntry) {
      void remove(highlightedEntry);
      return true;
    }
    return false;
  }, [effectiveMenuOpen, highlightedEntry, openEntry, remove, visibleEntries]);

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
      return remove(entry, savedOn ?? latestComposerMachineBindingRef.current);
    },
    reload: () => {
      void refresh();
    },
    handleMenuKeyDown,
  }), [handleMenuKeyDown, persistComposerDraft, refresh, remove, save]);

  useEffect(() => {
    if (openEntry) setEditText(openEntry.text);
  }, [openEntry]);

  const openDetail = useCallback((entry: DraftEntry) => {
    setHighlightedId(entry.id);
    setOpenEntry(entry);
  }, []);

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
              onBack={() => setOpenEntry(null)}
              onClose={() => { setOpenEntry(null); setMenuOpen(false); }}
              onSaveEdit={(entry, text) => { void saveEdit(entry, text); }}
              onAttach={(entry) => { void attach(entry); }}
              onSendNow={(entry) => { void sendNow(entry); }}
              onDuplicate={(entry) => { void duplicate(entry); }}
              onSchedule={onRequestSchedule ? (entry) => {
                onRequestSchedule(entry);
                setOpenEntry(null);
                setMenuOpen(false);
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
                    onClick={() => setMenuOpen(false)}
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
                      onMouseMove={() => setHighlightedId(entry.id)}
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
