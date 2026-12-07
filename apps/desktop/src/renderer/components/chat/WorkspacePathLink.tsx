import React from "react";
import { Checks, CopySimple, FileCode } from "@phosphor-icons/react";

import { cn } from "../ui/cn";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { showToast } from "../app/toast/toastStore";
import { useSelectionSafeOpen } from "./useSelectionSafeOpen";

// File links read as code that happens to be clickable: the file glyph, and
// a tint and underline only on hover, like the chips (`chipStyles.css`). A
// border plus an underline plus a glyph on every path looked like a form.
// The focus ring follows the label inside, which is the focusable part.
const PATH_LINK_BASE =
  "group/path inline-flex max-w-full cursor-pointer select-text items-baseline gap-1 whitespace-normal [overflow-wrap:anywhere] rounded-md align-baseline"
  + " decoration-1 underline-offset-[3px] transition-colors hover:underline has-[[role=button]:focus-visible]:ring-1";
const PATH_LINK_TONE = {
  neutral: "text-(color:--chat-ink)/88 decoration-(color:--chat-ink)/40 hover:bg-(color:--chat-ink)/[0.1] hover:text-(color:--chat-ink) has-[[role=button]:focus-visible]:ring-(color:--chat-ink)/30",
  accent: "text-sky-200/95 decoration-sky-300/45 hover:bg-sky-400/[0.14] hover:text-sky-100 has-[[role=button]:focus-visible]:ring-sky-300/40 [[data-theme=light]_&]:text-fg [[data-theme=light]_&]:hover:text-fg",
} as const;

/**
 * The link's file glyph, which turns into a copy button while the link is
 * hovered or focused: copying needs no room beside the path and covers none of
 * the reply's text. A sibling of the label, not inside it, so a screen reader
 * reaches both.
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
  /** What the glyph copies; a plain glyph without it. */
  copyText?: string;
  /** A bare `3461-3468` that refers back to the file before it: no glyph, tighter. */
  lineRef?: boolean;
  title?: string;
}) {
  const { onKeyDown, ...pointerHandlers } = useSelectionSafeOpen(onOpen);
  const className = cn(
    PATH_LINK_BASE,
    PATH_LINK_TONE[neutral ? "neutral" : "accent"],
    code || lineRef
      ? "px-1.5 py-px font-mono text-[length:calc(var(--chat-font-size)*11/14)]"
      : "px-1.5 py-px text-left font-sans text-[length:calc(var(--chat-font-size)*12/14)]",
    lineRef && "px-1",
  );

  return (
    <span className={className} title={title} {...pointerHandlers}>
      {lineRef ? null : copyText ? (
        <PathGlyphCopyButton text={copyText} />
      ) : (
        <FileCode size={12} aria-hidden className="shrink-0 self-center opacity-75" />
      )}
      <span role="button" tabIndex={0} className="min-w-0 [overflow-wrap:anywhere] focus-visible:outline-none" onKeyDown={onKeyDown}>
        {children}
      </span>
    </span>
  );
}
