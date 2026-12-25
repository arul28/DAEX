import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { motion } from "motion/react";
import { ArrowSquareOut, ChatTeardropText, FilmStrip, Image as ImageIcon, PencilSimple, Trash, WarningCircle } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { threadCommentQuoteText, threadReviewCountLabel, type ChatThreadComment } from "../../../shared/threadComments";
import { fixedMenuAboveAnchorStyle } from "../../lib/fixedMenuPlacement";
import { useOnSurfaceHidden } from "../../lib/parkedSurface";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { ViewportOverlayPortal } from "../ui/ViewportOverlayHost";
import { SmartTooltip } from "../ui/SmartTooltip";
import { parseMessageAuthor } from "../../../shared/messageAuthor";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { threadCommentError, type ThreadCommentError } from "./threadCommentErrors";
import { isDeviceHeldThreadComment, threadCommentChangeHeldOnDevice } from "./threadCommentsHeldOnDevice";
import { countCommentsForNextSend, countFailedThreadComments } from "./threadCommentsSend";
import { threadCommentKey } from "./threadCommentsState";
import {
  changeThreadComment,
  deleteThreadComment,
  discardFailedThreadComment,
  retryFailedThreadComment,
  threadCommentSaveState,
  type ThreadCommentReach,
} from "./threadCommentsSync";

/** Connection trouble is not ADE's failure to hear about: no "Report…" for it. */
function threadCommentErrorReport(error: ThreadCommentError, surface: string) {
  return error.connection ? false : { surface };
}

/**
 * Comment writes for one chat, plus the one comment being edited (by its
 * `threadCommentKey`, which stays the same when the host saves it). Every
 * write shows at once and is saved in the background; one the host refuses
 * says so on its comment. `itemProps` wires a `ThreadCommentListItem` to all of it.
 */
export function useThreadCommentActions(
  sessionId: string | null | undefined,
  pin: OpenProjectBinding | null | undefined,
) {
  const [error, setError] = useState<ThreadCommentError | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const stopEditing = useCallback(() => setEditingKey(null), []);
  const { machineRests } = useChatRuntimeScope();
  // An edit belongs to the chat it started in; another chat starts clean.
  const pinKey = pin?.key ?? null;
  useEffect(() => {
    setEditingKey(null);
    setError(null);
  }, [pinKey, sessionId]);
  /** True when the write was taken; its sentence shows when it wasn't. */
  const write = (action: (sessionId: string, reach: ThreadCommentReach) => void): boolean => {
    if (!sessionId) return false;
    setError(null);
    try {
      action(sessionId, { pin, machineRests });
      return true;
    } catch (cause) {
      setError(threadCommentError(cause));
      return false;
    }
  };
  return {
    error,
    editingKey,
    stopEditing,
    itemProps: (comment: ChatThreadComment) => {
      const key = threadCommentKey(comment);
      const editing = editingKey === key;
      return {
        comment,
        editing,
        error: editing ? error : null,
        onStartEdit: () => {
          setError(null);
          setEditingKey(key);
        },
        onCancelEdit: stopEditing,
        onSaveEdit: (body: string) => {
          if (write((chat, reach) => changeThreadComment(chat, comment.id, { body }, reach))) stopEditing();
        },
        onToggleSend: (next: boolean) => {
          write((chat, reach) => changeThreadComment(chat, comment.id, { includeInNextSend: next }, reach));
        },
        onDelete: () => {
          write((chat, reach) => deleteThreadComment(chat, comment.id, reach));
        },
        onRetrySave: () => {
          write((chat, reach) => retryFailedThreadComment(chat, comment.id, reach));
        },
        onDiscardFailed: () => {
          write((chat, reach) => discardFailedThreadComment(chat, comment.id, reach));
        },
      };
    },
  };
}

/** A small comment box. Cmd/Ctrl+Enter saves, Escape cancels. */
export function ThreadCommentEditor({
  initialBody = "",
  placeholder = "Add a comment",
  saveLabel = "Comment",
  busy = false,
  error = null,
  onSave,
  onCancel,
  onBodyChange,
}: {
  initialBody?: string;
  placeholder?: string;
  saveLabel?: string;
  busy?: boolean;
  error?: ThreadCommentError | null;
  onSave: (body: string) => void;
  onCancel: () => void;
  /** Every edit of the text, for a caller that keeps unsaved text. */
  onBodyChange?: (body: string) => void;
}) {
  const [body, setBody] = useState(initialBody);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 180)}px`;
  }, [body]);
  const canSave = body.trim().length > 0 && !busy;
  return (
    <div className="flex flex-col gap-1.5" data-thread-comment-ignore="">
      <textarea
        ref={ref}
        value={body}
        placeholder={placeholder}
        rows={2}
        onChange={(event) => {
          setBody(event.target.value);
          onBodyChange?.(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
            return;
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            if (canSave) onSave(body.trim());
          }
        }}
        className="w-full resize-none rounded-md border border-fg/[0.08] bg-black/25 px-2 py-1.5 font-sans text-[12px] leading-[1.5] text-fg/90 outline-none placeholder:text-fg/35 focus:border-[color:color-mix(in_srgb,var(--chat-accent)_45%,transparent)]"
      />
      {error ? (
        <Banner
          layout="inline"
          model={{
            id: "thread-comment-save-error",
            tone: "error",
            title: error.text,
            report: threadCommentErrorReport(error, "thread_comment_save"),
          }}
        />
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-2 py-0.5 font-sans text-[11px] text-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg/85"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!canSave}
          onClick={() => onSave(body.trim())}
          className={cn(
            "rounded-md px-2 py-0.5 font-sans text-[11px] font-medium transition-colors",
            canSave
              ? "bg-[var(--chat-accent)] text-white hover:brightness-110"
              : "cursor-not-allowed bg-fg/[0.06] text-fg/30",
          )}
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}

/** Under a comment, or a change to one, that waits on this device for a send while the chat's computer rests. */
function HeldOnDeviceNote({ held }: { held: "comment" | "change" }) {
  return (
    <div
      className="truncate pl-[11px] font-sans text-[10.5px] text-fg/45"
      data-testid={held === "comment" ? "thread-comment-held-on-device" : "thread-comment-change-held-on-device"}
      title={`The chat's computer is asleep, so this ${held} stays on this device and doesn't wake it. It reaches the computer with a message you send.`}
    >
      {held === "comment" ? "On this device until you send" : "Change on this device until you send"}
    </div>
  );
}

/** One comment in a list: the quote it hangs off, the note, and its controls. */
export function ThreadCommentListItem({
  comment,
  editing,
  error,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onToggleSend,
  onDelete,
  onRetrySave,
  onDiscardFailed,
  onJump,
}: {
  comment: ChatThreadComment;
  editing: boolean;
  error?: ThreadCommentError | null;
  onStartEdit: () => void;
  onSaveEdit: (body: string) => void;
  onCancelEdit: () => void;
  onToggleSend?: (next: boolean) => void;
  onDelete: () => void;
  /** Saves a comment the host refused again (`threadCommentSaveState`). */
  onRetrySave?: () => void;
  onDiscardFailed?: () => void;
  onJump?: () => void;
}) {
  // A comment whose save failed: the note stays, with one quiet line and Retry / Discard.
  const save = threadCommentSaveState(comment.sessionId, comment.id);
  const failed = save?.kind === "failed" ? save : null;
  const quote = threadCommentQuoteText(comment.anchor);
  // An image or video reads as its caption, not as the bracketed line the agent gets.
  const media = comment.anchor.kind === "media" ? comment.anchor : null;
  const MediaIcon = media?.mediaKind === "video" ? FilmStrip : ImageIcon;
  // Lane sharing: a guest's comment names its author (set by the host).
  const author = parseMessageAuthor(comment.author);
  const guestName = author?.kind === "guest" ? (author.name?.trim() || "A guest") : null;
  return (
    <div
      className={cn(
        "group/comment flex flex-col gap-1 rounded-lg px-2.5 py-2 transition-colors hover:bg-fg/[0.035]",
        !comment.includeInNextSend && "opacity-60",
      )}
      data-testid="thread-comment-item"
    >
      <div className="flex items-start gap-2">
        <span aria-hidden className="mt-[3px] h-3 w-[3px] shrink-0 rounded-full bg-[var(--chat-accent)] opacity-80" />
        <div className="line-clamp-2 min-w-0 flex-1 font-sans text-[11px] italic leading-[1.45] text-fg/50" title={quote}>
          {media ? (
            <>
              <MediaIcon size={11} weight="fill" className="mr-1 inline-block -translate-y-px not-italic" aria-label={media.mediaKind} />
              {media.label || media.source}
            </>
          ) : quote}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/comment:opacity-100 focus-within:opacity-100">
          {onJump ? (
            <button type="button" aria-label="Show in thread" title="Show in thread" onClick={onJump} className="rounded p-1 text-fg/45 hover:bg-fg/[0.06] hover:text-fg/85">
              <ArrowSquareOut size={12} />
            </button>
          ) : null}
          {failed ? null : (
            <>
              <button type="button" aria-label="Edit comment" title="Edit" onClick={onStartEdit} className="rounded p-1 text-fg/45 hover:bg-fg/[0.06] hover:text-fg/85">
                <PencilSimple size={12} />
              </button>
              <button type="button" aria-label="Delete comment" title="Delete" onClick={onDelete} className="rounded p-1 text-fg/45 hover:bg-red-500/15 hover:text-red-200">
                <Trash size={12} />
              </button>
            </>
          )}
        </div>
      </div>
      {guestName ? (
        <div className="truncate pl-[11px] font-sans text-[10.5px] text-fg/50" data-testid="thread-comment-author" title={guestName}>
          From {guestName}
        </div>
      ) : null}
      {isDeviceHeldThreadComment(comment.id) ? (
        <HeldOnDeviceNote held="comment" />
      ) : threadCommentChangeHeldOnDevice(comment.sessionId, comment.id) ? (
        <HeldOnDeviceNote held="change" />
      ) : save?.kind === "syncing" ? (
        <div
          className="truncate pl-[11px] font-sans text-[10.5px] text-fg/45"
          data-testid="thread-comment-syncing"
          title="Connection is slow or offline. This comment is saved on this device and will finish syncing automatically."
        >
          Syncing when connected…
        </div>
      ) : save?.kind === "refused" ? (
        <div
          className="flex min-w-0 items-center gap-1 pl-[11px] font-sans text-[10.5px] text-amber-200/80"
          data-testid="thread-comment-change-refused"
          title={save.error}
        >
          <WarningCircle size={11} weight="fill" className="shrink-0" aria-hidden />
          <span className="truncate">Your last change wasn't saved.</span>
        </div>
      ) : null}
      {editing && !failed ? (
        <ThreadCommentEditor initialBody={comment.body} saveLabel="Save" error={error} onSave={onSaveEdit} onCancel={onCancelEdit} />
      ) : failed ? (
        <div className="whitespace-pre-wrap break-words pl-[11px] font-sans text-[12px] leading-[1.5] text-fg/60">{comment.body}</div>
      ) : (
        <button
          type="button"
          onClick={onStartEdit}
          className="whitespace-pre-wrap break-words pl-[11px] text-left font-sans text-[12px] leading-[1.5] text-fg/88"
        >
          {comment.body}
        </button>
      )}
      {failed ? (
        <div className="flex items-center gap-1.5 pl-[11px] font-sans text-[10.5px]" data-testid="thread-comment-save-failed">
          <span className="inline-flex min-w-0 items-center gap-1 text-amber-200/80" title={failed.error}>
            <WarningCircle size={11} weight="fill" className="shrink-0" aria-hidden />
            <span className="truncate">{failed.discard ? "Couldn't discard." : "Couldn't save."}</span>
          </span>
          {onRetrySave && !failed.discard ? (
            <button type="button" onClick={onRetrySave} className="rounded px-1 py-px font-medium text-fg/70 hover:bg-fg/[0.06] hover:text-fg/90">
              Retry
            </button>
          ) : null}
          {onDiscardFailed ? (
            <button type="button" onClick={onDiscardFailed} className="rounded px-1 py-px text-fg/45 hover:bg-fg/[0.06] hover:text-fg/80">
              Discard
            </button>
          ) : null}
        </div>
      ) : onToggleSend ? (
        <label className="flex cursor-pointer items-center gap-1.5 pl-[11px] font-sans text-[10.5px] text-fg/50 select-none">
          <input
            type="checkbox"
            checked={comment.includeInNextSend}
            onChange={(event) => onToggleSend(event.target.checked)}
            className="h-3 w-3 cursor-pointer accent-[var(--chat-accent)]"
          />
          Send with next message
        </label>
      ) : null}
    </div>
  );
}

/** Places the list above its button, in the viewport frame (see `fixedFrameOf`). */
function menuStyleAbove(rect: DOMRect) {
  return fixedMenuAboveAnchorStyle(rect, { width: 340, align: "end" });
}

/**
 * The comments button that sits left of Send. Hidden when the chat has no
 * comments; the badge counts the ones the next send carries. Its list is the
 * only way to reach comments when the thread is too narrow for margin cards.
 */
export function ComposerThreadCommentsButton({
  sessionId,
  pin,
  comments,
  onJumpToComment,
  children,
}: {
  sessionId: string | null;
  pin: OpenProjectBinding | null | undefined;
  comments: readonly ChatThreadComment[];
  onJumpToComment?: (comment: ChatThreadComment) => void;
  /** The Send control. While comments ride the next send, the two merge into one pill. */
  children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const actions = useThreadCommentActions(sessionId, pin);
  const sendCount = countCommentsForNextSend(comments);
  const failedCount = countFailedThreadComments(comments);

  useEffect(() => {
    if (!comments.length) setOpen(false);
  }, [comments.length]);

  // Measure the anchor button after commit instead of forcing layout during render.
  useLayoutEffect(() => {
    if (!open) {
      setMenuRect(null);
      return undefined;
    }
    const updateRect = () => {
      const btn = buttonRef.current;
      setMenuRect(btn ? btn.getBoundingClientRect() : null);
    };
    updateRect();
    window.addEventListener("resize", updateRect);
    return () => window.removeEventListener("resize", updateRect);
  }, [open, comments.length, sendCount]);

  // The list belongs to one chat: switching chat, machine or tab closes it.
  const pinKey = pin?.key ?? null;
  useEffect(() => setOpen(false), [pinKey, sessionId]);
  const close = useCallback(() => setOpen(false), []);
  useOnSurfaceHidden(buttonRef, open, close);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || buttonRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !actions.editingKey) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [actions.editingKey, open]);

  if (!sessionId || comments.length === 0) return <>{children}</>;
  const carrying = sendCount > 0;

  const label = sendCount === comments.length
    ? threadReviewCountLabel(comments.length)
    : `${sendCount} of ${comments.length} comments`;

  const commentsHalf = (
    <SmartTooltip
      forceEnabled
      content={{
        label,
        description: `${carrying
          ? `Your next message carries ${sendCount === 1 ? "this comment" : `these ${sendCount} comments`} to the agent. Click to review them.`
          : "Every comment is held back. Open the list to choose which ones to send."}${failedCount
          ? ` ${failedCount === 1 ? "One comment" : `${failedCount} comments`} couldn't be saved and won't be sent until you retry.`
          : ""}`,
      }}
    >
      <motion.button
        ref={buttonRef}
        type="button"
        data-testid="composer-thread-comments-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${label}.${failedCount ? ` ${failedCount} couldn't be saved.` : ""} Open the comment list.`}
        onClick={() => setOpen((value) => !value)}
        initial={{ width: 0, opacity: 0 }}
        animate={{ width: "auto", opacity: 1 }}
        transition={{ type: "spring", stiffness: 520, damping: 34 }}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1 overflow-hidden whitespace-nowrap font-sans text-[11px] font-semibold tabular-nums transition-colors",
          carrying
            ? "rounded-l-full border-r border-black/15 bg-[var(--chat-accent)] pl-2.5 pr-2 text-white hover:brightness-110"
            : "rounded-full bg-fg/[0.05] px-2 text-fg/50 hover:bg-fg/[0.08]",
        )}
      >
        <ChatTeardropText size={14} weight={carrying ? "fill" : "regular"} aria-hidden />
        {carrying ? sendCount : comments.length}
        {failedCount ? (
          <span
            aria-hidden
            data-testid="composer-thread-comments-failed"
            className={cn(
              "inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-[9px] font-bold leading-none",
              carrying ? "bg-white text-amber-700" : "bg-amber-400 text-black/80",
            )}
          >
            !
          </span>
        ) : null}
      </motion.button>
    </SmartTooltip>
  );

  return (
    <>
      {carrying ? (
        // One pill: the comments half, then Send. `data-carrying-comments`
        // recolors the Send half and squares its left edge (index.css).
        <div
          className="ade-send-cluster inline-flex shrink-0 items-center overflow-hidden rounded-full shadow-[0_0_0_1px_color-mix(in_srgb,var(--chat-accent)_45%,transparent),0_4px_16px_color-mix(in_srgb,var(--chat-accent)_28%,transparent)]"
          data-carrying-comments="true"
        >
          {commentsHalf}
          {children}
        </div>
      ) : (
        <>
          {commentsHalf}
          {children}
        </>
      )}
      {open && menuRect
        ? (
          <ViewportOverlayPortal layer="popover">
            <div
              ref={menuRef}
              role="dialog"
              aria-label="Thread comments"
              data-testid="composer-thread-comments-menu"
              className={cn("pointer-events-auto absolute flex max-h-[min(60vh,520px)] flex-col overflow-hidden", POPOVER_SURFACE_CLASS)}
              style={menuStyleAbove(menuRect)}
            >
              <div className="flex items-center justify-between border-b border-fg/[0.06] px-3 py-2">
                <span className="font-sans text-[12px] font-semibold text-fg/85">Comments</span>
                <span className="font-sans text-[10.5px] text-fg/45">
                  {sendCount > 0 ? `${sendCount} go with your next message` : "None go with your next message"}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-1">
                {comments.map((comment) => (
                  <ThreadCommentListItem
                    key={threadCommentKey(comment)}
                    {...actions.itemProps(comment)}
                    onJump={onJumpToComment ? () => {
                      setOpen(false);
                      onJumpToComment(comment);
                    } : undefined}
                  />
                ))}
              </div>
              {actions.error && !actions.editingKey ? (
                <Banner
                  layout="inline"
                  style={{ margin: "6px 12px" }}
                  model={{
                    id: "thread-comment-action-error",
                    tone: "error",
                    title: actions.error.text,
                    report: threadCommentErrorReport(actions.error, "thread_comment_action"),
                  }}
                />
              ) : null}
            </div>
          </ViewportOverlayPortal>
        )
        : null}
    </>
  );
}
