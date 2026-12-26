import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  ArrowSquareOut,
  Checks,
  CircleNotch,
  Clipboard,
  CopySimple,
  DownloadSimple,
  FileCode,
} from "@phosphor-icons/react";

import { cn } from "../ui/cn";
import { ContextMenu, type ContextMenuEntry, type ContextMenuState } from "../ui/ContextMenu";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import { isLikelyHarnessArtifactPath } from "../../../shared/harnessArtifactPaths";
import { showToast } from "../app/toast/toastStore";
import { openCopyToResourceDialog } from "../files/v2/copyToResourceStore";
import { canCopyFile, formatTransferSourceLabel, runFileCopy, runWorkspaceDownload } from "../files/v2/fileTransfer";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import {
  resolveChatTransferTarget,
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

function showCopyPathFailureToast(): void {
  showToast({
    tone: "error",
    title: "Couldn't copy the path",
    message: "The clipboard didn't take it. Click the window and try again.",
    report: { surface: "chat_path_link_copy", code: "chat_path_link_copy_failed" },
  });
}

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
          if (!ok) showCopyPathFailureToast();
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
 * stays selectable text, its leading glyph copies the path, its trailing glyph
 * downloads without reflowing prose, and right-clicking opens Open / Download /
 * Copy to….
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
  /** Target path used by the download button and right-click menu. */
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
  const [menu, setMenu] = useState<ContextMenuState>(null);

  const actionTarget = workspacePath ?? (copyText && !lineRef ? copyText : null);
  const rawActionPath = typeof actionTarget === "string" ? actionTarget.trim() : actionTarget?.path.trim() ?? "";
  // Home-relative harness artifacts (e.g. `~/.claude/plans/notes.txt`) open via
  // the harness artifact preview rather than a workspace, so don't offer workspace
  // transfers that would probe a literal `~` directory.
  const isHomeHarnessArtifact =
    (rawActionPath.startsWith("~/") || rawActionPath.startsWith("~\\"))
    && isLikelyHarnessArtifactPath(rawActionPath);
  const canTransfer = Boolean(actionTarget && !isHomeHarnessArtifact && chatWorkspacePaths?.resolveWorkspacePath && !lineRef);

  const resolveTransfer = useCallback(async () => {
    if (!actionTarget || !chatWorkspacePaths?.resolveWorkspacePath) return null;
    const target = await resolveChatTransferTarget({
      target: actionTarget,
      resolveWorkspacePath: chatWorkspacePaths.resolveWorkspacePath,
      fallbackPin: chatBindingRef.current,
    });
    return target && {
      files: target.files,
      workspaceId: target.resolved.workspaceId,
      path: target.resolved.path,
      isDirectory: target.resolved.pathType === "directory",
      sourceLabel: formatTransferSourceLabel(target.pin, target.resolved.workspaceName),
    };
  }, [actionTarget, chatWorkspacePaths]);

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const target = await resolveTransfer();
      if (target) await runWorkspaceDownload(target);
    } catch (err) {
      showToast({
        tone: "error",
        title: "Could not download file",
        message: plainErrorText(err, `${BRAND.NAME} couldn't resolve that file.`),
      });
    } finally {
      setDownloading(false);
    }
  }, [downloading, resolveTransfer]);

  const handleCopyTo = useCallback(async () => {
    try {
      const target = await resolveTransfer();
      if (!target) return;
      openCopyToResourceDialog({
        sourcePin: target.files.pin,
        sourceWorkspaceId: target.workspaceId,
        sourcePath: target.path,
        isDirectory: target.isDirectory,
        sourceLabel: target.sourceLabel,
      });
    } catch (err) {
      showToast({
        tone: "error",
        title: "Could not copy file",
        message: plainErrorText(err, `${BRAND.NAME} couldn't resolve that file.`),
      });
    }
  }, [resolveTransfer]);

  const menuEntries = useMemo<ContextMenuEntry[]>(() => {
    const entries: ContextMenuEntry[] = [
      { kind: "item", key: "open", label: "Open in Files", icon: ArrowSquareOut, onSelect: onOpen },
    ];
    if (canTransfer) {
      if (canCopyFile()) {
        entries.push({ kind: "item", key: "copy-file", label: "Copy file", icon: Clipboard, onSelect: () => void runFileCopy(resolveTransfer) });
      }
      entries.push(
        { kind: "item", key: "download", label: "Download…", icon: DownloadSimple, onSelect: () => void handleDownload(), disabled: downloading },
        { kind: "item", key: "copy-to", label: "Copy to…", icon: CopySimple, onSelect: () => void handleCopyTo() },
      );
    }
    if (copyText) {
      entries.push(
        { kind: "separator", key: "sep-copy" },
        {
          kind: "item",
          key: "copy-path",
          label: "Copy path",
          icon: CopySimple,
          onSelect: () => {
            void copy(copyText).then((ok) => {
              if (!ok) showCopyPathFailureToast();
            });
          },
        },
      );
    }
    return entries;
  }, [canTransfer, copy, copyText, downloading, handleCopyTo, handleDownload, onOpen, resolveTransfer]);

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
          setMenu({ x: event.clientX, y: event.clientY });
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
              "-mr-0.5 inline-flex shrink-0 self-center rounded-sm px-0.5 text-current transition-opacity hover:bg-(color:--chat-ink)/[0.14] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-current",
              downloading ? "opacity-100" : "opacity-35 group-hover/path:opacity-100 group-focus-within/path:opacity-100",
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
      <ContextMenu menu={menu} entries={menuEntries} onClose={() => setMenu(null)} label="File" portal />
    </>
  );
}
