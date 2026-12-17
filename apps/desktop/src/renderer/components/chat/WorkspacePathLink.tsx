import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut,
  Checks,
  CircleNotch,
  CopySimple,
  DownloadSimple,
  FileCode,
} from "@phosphor-icons/react";

import { cn } from "../ui/cn";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { showToast } from "../app/toast/toastStore";
import { ContextMenu, type ContextMenuItem } from "../files/v2/ContextMenu";
import { openCopyToResourceDialog } from "../files/v2/copyToResourceStore";
import {
  basenameOfPath,
  downloadWorkspaceFile,
  downloadWorkspaceFolderZip,
  showDownloadErrorToast,
  showDownloadSavedToast,
} from "../files/v2/fileTransfer";
import { createPinnedFilesApi } from "../files/v2/pinnedFilesApi";
import {
  useChatWorkspacePaths,
  type WorkspacePathLocation,
} from "./chatWorkspacePaths";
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
 * stays selectable text, its leading glyph copies the path, hovering reveals a
 * compact download action, and right-clicking opens Open / Download / Copy to….
 */
export function WorkspacePathLink({
  children,
  code,
  neutral,
  onOpen,
  copyText,
  workspacePath,
  lineRef = false,
  title = "Open file in Files",
}: {
  children: React.ReactNode;
  code: boolean;
  neutral: boolean;
  onOpen: () => void;
  /** What the glyph copies; a plain glyph without it. */
  copyText?: string;
  /** Target path used by the hover download button and right-click menu. */
  workspacePath?: string | WorkspacePathLocation;
  /** A bare `3461-3468` that refers back to the file before it: no glyph, tighter. */
  lineRef?: boolean;
  title?: string;
}) {
  const { onKeyDown, ...pointerHandlers } = useSelectionSafeOpen(onOpen);
  const chatWorkspacePaths = useChatWorkspacePaths();
  const chatScope = useChatRuntimeScope();
  const chatBindingRef = useRef(chatScope.binding);
  chatBindingRef.current = chatScope.binding;
  const { copy } = useCopyToClipboard();
  const [downloading, setDownloading] = useState(false);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  const actionTarget = workspacePath ?? (copyText && !lineRef ? copyText : null);
  const canTransfer = Boolean(actionTarget && chatWorkspacePaths?.resolveWorkspacePath && !lineRef);

  const resolveForTransfer = useCallback(async () => {
    if (!actionTarget || !chatWorkspacePaths?.resolveWorkspacePath) return null;
    const resolved = await chatWorkspacePaths.resolveWorkspacePath(actionTarget);
    if (resolved.kind !== "resolved") {
      if (resolved.kind === "ambiguous") {
        showToast({
          tone: "info",
          title: "Multiple matching files",
          message: `Click "${resolved.query}" to pick which copy to open first.`,
          report: false,
        });
      } else {
        showToast({
          tone: "error",
          title: "Can't find that file",
          message: resolved.kind === "outside"
            ? `${resolved.rawPath} isn't inside this project.`
            : `${resolved.path} doesn't exist in ${resolved.workspaceName ?? "this project"}.`,
        });
      }
      return null;
    }
    const effectivePin = resolved.pin ?? chatBindingRef.current ?? null;
    if (!effectivePin || !resolved.workspaceId) {
      showToast({
        tone: "error",
        title: "Can't access that file",
        message: "Open this project on a connected computer first.",
      });
      return null;
    }
    return {
      resolved,
      pin: effectivePin,
      files: createPinnedFilesApi(effectivePin),
    };
  }, [actionTarget, chatWorkspacePaths]);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const target = await resolveForTransfer();
      if (!target) return;
      const { resolved, files } = target;
      const name = basenameOfPath(resolved.path);
      const result = resolved.pathType === "directory"
        ? await downloadWorkspaceFolderZip({
            files,
            workspaceId: resolved.workspaceId,
            folderPath: resolved.path,
            folderName: name,
          })
        : await downloadWorkspaceFile({
            files,
            workspaceId: resolved.workspaceId,
            path: resolved.path,
            fileName: name,
          });
      if (!result.canceled) showDownloadSavedToast(result);
    } catch (err) {
      const fallbackName = typeof actionTarget === "string"
        ? basenameOfPath(actionTarget)
        : actionTarget ? basenameOfPath(actionTarget.path) : "file";
      showDownloadErrorToast(fallbackName, err);
    } finally {
      setDownloading(false);
    }
  }, [actionTarget, downloading, resolveForTransfer]);

  const handleCopyTo = useCallback(async () => {
    const target = await resolveForTransfer();
    if (!target) return;
    const { resolved, pin } = target;
    openCopyToResourceDialog({
      sourcePin: pin,
      sourceWorkspaceId: resolved.workspaceId,
      sourcePath: resolved.path,
      isDirectory: resolved.pathType === "directory",
      sourceLabel: [
        pin.kind === "remote" ? pin.runtimeName : null,
        resolved.workspaceName,
      ].filter(Boolean).join(" · ") || undefined,
    });
  }, [resolveForTransfer]);

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    const items: ContextMenuItem[] = [
      { type: "item", label: "Open in Files", icon: <ArrowSquareOut size={13} />, onClick: onOpen },
    ];
    if (canTransfer) {
      items.push(
        { type: "item", label: "Download…", icon: <DownloadSimple size={13} />, onClick: () => void handleDownload(), disabled: downloading },
        { type: "item", label: "Copy to…", icon: <CopySimple size={13} />, onClick: () => void handleCopyTo() },
      );
    }
    if (copyText) {
      items.push(
        { type: "separator" },
        { type: "item", label: "Copy path", icon: <CopySimple size={13} />, onClick: () => void copy(copyText) },
      );
    }
    return items;
  }, [canTransfer, copy, copyText, downloading, handleCopyTo, handleDownload, onOpen]);

  const className = cn(
    PATH_LINK_BASE,
    PATH_LINK_TONE[neutral ? "neutral" : "accent"],
    code || lineRef
      ? "px-1.5 py-px font-mono text-[length:calc(var(--chat-font-size)*11/14)]"
      : "px-1.5 py-px text-left font-sans text-[length:calc(var(--chat-font-size)*12/14)]",
    lineRef && "px-1",
  );

  return (
    <>
      <span
        className={className}
        title={title}
        onContextMenu={canTransfer || copyText ? (event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenuPos({ x: event.clientX, y: event.clientY });
        } : undefined}
        {...pointerHandlers}
      >
        {lineRef ? null : copyText ? (
          <PathGlyphCopyButton text={copyText} />
        ) : (
          <FileCode size={12} aria-hidden className="shrink-0 self-center opacity-75" />
        )}
        <span role="button" tabIndex={0} className="min-w-0 [overflow-wrap:anywhere] focus-visible:outline-none" onKeyDown={onKeyDown}>
          {children}
        </span>
        {canTransfer ? (
          <button
            type="button"
            data-thread-comment-ignore=""
            disabled={downloading}
            className={cn(
              "-mr-0.5 ml-0.5 shrink-0 self-center rounded-sm px-0.5 text-current hover:bg-(color:--chat-ink)/[0.14] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-current",
              downloading ? "inline-flex" : "hidden group-hover/path:inline-flex group-focus-within/path:inline-flex",
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              event.preventDefault();
              void handleDownload();
            }}
            title="Download…"
            aria-label="Download file"
          >
            {downloading ? <CircleNotch size={11} className="animate-spin" aria-hidden /> : <DownloadSimple size={11} aria-hidden />}
          </button>
        ) : null}
      </span>
      {menuPos ? (
        <ContextMenu x={menuPos.x} y={menuPos.y} items={menuItems} onClose={() => setMenuPos(null)} />
      ) : null}
    </>
  );
}
