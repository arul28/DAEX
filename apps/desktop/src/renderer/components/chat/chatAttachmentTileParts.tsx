import { Suspense, lazy, useState, type KeyboardEvent, type ReactNode } from "react";
import type { OpenProjectBinding } from "../../../shared/types/core";
import type { ChatAttachmentAnnotateCallbacks } from "./chatAttachmentAnnotationTypes";

/**
 * Pieces every composer attachment tile shares: the preview popup, the
 * linked-hover ring, arrow-key focus moves, and the tile's frame.
 */

/**
 * The preview popup pulls in the whole Files viewer platform — Monaco, the PDF
 * and document renderers, the CSV grid. That is a large amount of code for a
 * surface most chats never open, and the composer is on the app's hottest
 * render path, so it loads on first open rather than with the tray.
 */
export const ChatAttachmentPreviewModal = lazy(() => import("./ChatAttachmentPreviewModal")
  .then((module) => ({ default: module.ChatAttachmentPreviewModal })));

/**
 * The open-on-demand preview popup every attachment chip shares, so one popup
 * renders the whole set rather than each chip growing its own.
 *
 * `fallbackImageDataUrl` is the only thing the two callers differ on: an image
 * thumbnail has already loaded bytes, and those are the only way to render an
 * attachment that lives outside every workspace, where the Files viewers
 * cannot reach it. A file chip has no such bytes and passes nothing.
 *
 * `annotation` is set for a staged image the user may still change; the popup
 * then offers Annotate, and `openAnnotate` opens straight into it.
 */
export function useAttachmentPreview(args: {
  path: string;
  title: string;
  pin: OpenProjectBinding | null;
  fallbackImageDataUrl?: string | null;
  annotation?: ChatAttachmentAnnotateCallbacks | null;
}): { open: () => void; openAnnotate: () => void; element: ReactNode } {
  const [expanded, setExpanded] = useState<null | { annotate: boolean }>(null);
  return {
    open: () => setExpanded({ annotate: false }),
    openAnnotate: () => setExpanded({ annotate: true }),
    element: expanded ? (
      <Suspense fallback={null}>
        <ChatAttachmentPreviewModal
          attachmentPath={args.path}
          title={args.title}
          pin={args.pin}
          fallbackImageDataUrl={args.fallbackImageDataUrl}
          annotation={args.annotation}
          initialAnnotate={expanded.annotate}
          onClose={() => setExpanded(null)}
        />
      </Suspense>
    ) : null,
  };
}

export function attachmentName(path: string): string {
  // Split on both POSIX and Windows separators so a Windows path
  // like "C:\\Users\\foo\\bar.png" yields "bar.png" instead of the
  // full path.
  const segments = path.split(/[/\\]/);
  return segments.pop() || path;
}

/**
 * The linked-hover ring: a tray item lit while its inline `[Image #k]` chip in
 * the composer is hovered, and the reverse. Accent-tinted like the tray tone.
 */
export const LINKED_HOVER_CLASS =
  "ring-1 ring-[color:color-mix(in_srgb,var(--chat-accent)_60%,transparent)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--chat-accent)_18%,transparent)]";

export type LinkedHoverProps = {
  /** True while this item's inline chip is hovered. */
  highlighted?: boolean;
  /** Reports pointer enter/leave so the matching inline chip can light up. */
  onHoverChange?: (hovered: boolean) => void;
};

export function linkedHoverHandlers(onHoverChange: LinkedHoverProps["onHoverChange"]) {
  if (!onHoverChange) return {};
  return {
    onMouseEnter: () => onHoverChange(true),
    onMouseLeave: () => onHoverChange(false),
  };
}

export const CHAT_IMAGE_ATTACHMENT_FOCUS_SELECTOR = "[data-chat-image-attachment-focus-target='true']";

function focusAdjacentImageAttachment(currentTarget: HTMLElement, delta: -1 | 1): boolean {
  const root = currentTarget.closest("[data-chat-attachment-tray='true']");
  if (!(root instanceof HTMLElement)) return false;
  const targets = Array.from(root.querySelectorAll<HTMLElement>(CHAT_IMAGE_ATTACHMENT_FOCUS_SELECTOR));
  const currentIndex = targets.findIndex((target) => target === currentTarget || target.contains(currentTarget));
  if (currentIndex < 0) return false;
  const next = targets[currentIndex + delta];
  if (!next) return false;
  next.focus({ preventScroll: true });
  return true;
}

export function handleImageAttachmentKeyDown(
  event: KeyboardEvent<HTMLElement>,
  args: {
    onRemove?: () => void;
    onFocusPrompt?: () => void;
  },
): void {
  if (event.key === "ArrowDown") {
    if (!args.onFocusPrompt) return;
    event.preventDefault();
    event.stopPropagation();
    args.onFocusPrompt();
    return;
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    if (!focusAdjacentImageAttachment(event.currentTarget, event.key === "ArrowLeft" ? -1 : 1)) return;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key !== "Backspace" && event.key !== "Delete") return;
  if (!args.onRemove) return;
  event.preventDefault();
  event.stopPropagation();
  args.onRemove();
  args.onFocusPrompt?.();
}

/** The 56 px square frame of an image or media tile; add the tone and hover classes. */
export const ATTACHMENT_TILE_CLASS =
  "group/image relative h-14 w-14 shrink-0 overflow-hidden rounded-md border p-0 text-left transition-[color,background-color,box-shadow] focus:outline-none focus:ring-1 focus:ring-white/25";

/** A small dark button shown over a tile on hover (copy, annotate, remove). */
export const ATTACHMENT_TILE_ACTION_CLASS =
  "pointer-events-auto inline-flex h-5 w-5 items-center justify-center rounded border border-fg/10 bg-black/70 text-white/80 transition-colors hover:bg-black hover:text-white";
