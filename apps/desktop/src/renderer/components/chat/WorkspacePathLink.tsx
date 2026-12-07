import React, { useCallback, useRef } from "react";
import { Checks, CopySimple, FileCode } from "@phosphor-icons/react";

import { cn } from "../ui/cn";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { showToast } from "../app/toast/toastStore";

/** How far the pointer may travel between press and release and still be a click. */
const CLICK_SLOP_PX = 4;

/**
 * Click handlers for a path link whose text the reader can also select. A drag
 * that selects part of the label, a double or triple click that selects a word,
 * and a shift-click that extends a selection all keep the selection and do not
 * open Files; only a plain click does.
 */
export function useSelectionSafeOpen(onOpen: () => void): {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
} {
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>) => {
    pressRef.current = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  }, []);
  const onClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    const press = pressRef.current;
    pressRef.current = null;
    if (event.detail > 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP_PX) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim() && selection.containsNode(event.currentTarget, true)) return;
    event.preventDefault();
    onOpen();
  }, [onOpen]);
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen();
    }
  }, [onOpen]);
  return { onPointerDown, onClick, onKeyDown };
}

// File links read as code that happens to be clickable: the file glyph, and
// a tint and underline only on hover, like the chips (`chipStyles.css`). A
// border plus an underline plus a glyph on every path looked like a form.
const PATH_LINK_BASE =
  "group/path inline-flex max-w-full cursor-pointer select-text items-baseline gap-1 whitespace-normal [overflow-wrap:anywhere] rounded-md align-baseline"
  + " decoration-1 underline-offset-[3px] transition-colors hover:underline focus-visible:outline-none focus-visible:ring-1";
const PATH_LINK_TONE = {
  neutral: "text-(color:--chat-ink)/88 decoration-(color:--chat-ink)/40 hover:bg-(color:--chat-ink)/[0.1] hover:text-(color:--chat-ink) focus-visible:ring-(color:--chat-ink)/30",
  accent: "text-sky-200/95 decoration-sky-300/45 hover:bg-sky-400/[0.14] hover:text-sky-100 focus-visible:ring-sky-300/40 [[data-theme=light]_&]:text-fg [[data-theme=light]_&]:hover:text-fg",
} as const;

/**
 * The chip's file glyph, which turns into a copy button while the link is
 * hovered or focused: copying needs no extra room beside the path and covers
 * none of the reply's text.
 */
function PathGlyphCopyButton({ text }: { text: string }) {
  const { copy, copied } = useCopyToClipboard();
  const label = copied ? "Copied" : "Copy path";
  return (
    <button
      type="button"
      data-thread-comment-ignore=""
      className="-mx-0.5 inline-flex shrink-0 cursor-copy self-center rounded-sm px-0.5 text-current hover:bg-(color:--chat-ink)/[0.14] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-current"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        void copy(text).then((ok) => {
          if (ok) return;
          showToast({
            tone: "error",
            title: "Couldn't copy the path",
            message: "The clipboard didn't take it. Click the window and try again.",
            report: { surface: "chat_path_link_copy", code: "chat_path_link_copy_failed" },
          });
        });
      }}
      title={label}
      aria-label={label}
    >
      {copied ? (
        <Checks size={12} weight="bold" aria-hidden />
      ) : (
        <>
          <FileCode size={12} aria-hidden className="opacity-75 group-hover/path:hidden group-focus-within/path:hidden" />
          <CopySimple size={12} aria-hidden className="hidden group-hover/path:block group-focus-within/path:block" />
        </>
      )}
    </button>
  );
}

/**
 * A workspace file named in a reply. A plain click opens it in Files; the label
 * stays selectable text, and its glyph copies the path.
 */
export function WorkspacePathLink({
  children,
  code,
  neutral,
  onOpen,
  copyText,
  lineRef = false,
  title = "Open file in Files",
}: {
  children: React.ReactNode;
  code: boolean;
  neutral: boolean;
  onOpen: () => void;
  /** What the copy button copies; no copy button without it. */
  copyText?: string;
  /** A bare `3461-3468` that refers back to the file before it: no glyph, tighter. */
  lineRef?: boolean;
  title?: string;
}) {
  const handlers = useSelectionSafeOpen(onOpen);
  const className = cn(
    PATH_LINK_BASE,
    PATH_LINK_TONE[neutral ? "neutral" : "accent"],
    code || lineRef
      ? "px-1.5 py-px font-mono text-[length:calc(var(--chat-font-size)*11/14)]"
      : "px-1.5 py-px text-left font-sans text-[length:calc(var(--chat-font-size)*12/14)]",
    lineRef && "px-1",
  );

  return (
    <span
      role="button"
      tabIndex={0}
      className={className}
      title={title}
      {...handlers}
    >
      {lineRef ? null : copyText ? (
        <PathGlyphCopyButton text={copyText} />
      ) : (
        <FileCode size={12} aria-hidden className="shrink-0 self-center opacity-75" />
      )}
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}
