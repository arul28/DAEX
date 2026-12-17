import React, { useState } from "react";
import { ArrowSquareOut, CircleNotch, Copy, DownloadSimple, FileText } from "@phosphor-icons/react";
import { COLORS } from "../../../lanes/laneDesignTokens";
import { joinDisplayPath } from "../pathDisplay";
import { formatBytes } from "../../../../../shared/formatting";
import { isWebClientMode } from "../../../../lib/webClientMode";
import type { OpenProjectBinding } from "../../../../../shared/types/core";
import { runPathActionHere } from "../../pathOnThisComputer";
import type { PinnedFilesApi } from "../pinnedFilesApi";
import {
  basenameOfPath,
  downloadWorkspaceFile,
  showDownloadErrorToast,
  showDownloadSavedToast,
} from "../fileTransfer";

/**
 * The honest "no in-app preview" card, shared by every viewer that cannot (or
 * chose not to) draw its file: the Office formats without a renderer, and the
 * new spreadsheet/presentation viewers when the bytes turn out to be
 * something their parser refuses.
 *
 * Before this existed, each failure grew its own card, which is how a preview
 * panel ends up with three different "open externally" buttons. One surface,
 * one set of actions, one place the copy lives.
 */
export function DocumentSurface({
  files,
  workspaceId,
  rootPath,
  pathPin,
  relativePath,
  title,
  mimeType,
  size,
  /** One line about why the preview is not shown; omitted for plain falls. */
  notice = null,
  /** Extra buttons before the shared ones (e.g. a viewer's "try again"). */
  extraActions = null,
}: {
  files?: PinnedFilesApi;
  workspaceId?: string;
  rootPath: string;
  /** The copy "Open externally" names; a file on another computer is refused with its name. */
  pathPin: OpenProjectBinding;
  relativePath: string;
  title: string;
  mimeType: string | null;
  size: number;
  notice?: string | null;
  extraActions?: React.ReactNode;
}) {
  const [downloading, setDownloading] = useState(false);
  const absolutePath = joinDisplayPath(rootPath, relativePath);
  const canOpenExternallyHere = !isWebClientMode() && pathPin.kind !== "remote";
  const openExternally = () => {
    runPathActionHere(
      pathPin,
      () => window.ade.app.openPathInEditor({ rootPath, relativePath, target: "default" }, pathPin),
      { failTitle: `Could not open "${title}"` },
    );
  };
  const copyPath = () => {
    void window.ade.app.writeClipboardText?.(absolutePath);
  };
  const downloadFile = async () => {
    if (!files || !workspaceId || downloading) return;
    const fileName = basenameOfPath(relativePath, title);
    setDownloading(true);
    try {
      const result = await downloadWorkspaceFile({ files, workspaceId, path: relativePath, fileName });
      if (!result.canceled) showDownloadSavedToast(result);
    } catch (error) {
      showDownloadErrorToast(fileName, error);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <FileText size={42} color={COLORS.textDim} weight="thin" />
      <div className="text-sm" style={{ color: COLORS.textMuted }}>
        {title}
      </div>
      <div className="max-w-xl text-xs leading-5" style={{ color: COLORS.textDim }}>
        {mimeType ?? "document"} · {formatBytes(size)}
      </div>
      {notice ? (
        <div className="max-w-xl text-xs leading-5" style={{ color: COLORS.textMuted }}>
          {notice}
        </div>
      ) : null}
      <div className="max-w-xl truncate text-xs" title={absolutePath} style={{ color: COLORS.textDim }}>
        {absolutePath}
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {extraActions}
        {files && workspaceId ? (
          <button
            type="button"
            disabled={downloading}
            onClick={() => void downloadFile()}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs disabled:opacity-50"
            style={{ border: `1px solid ${COLORS.border}`, color: COLORS.textPrimary }}
          >
            {downloading ? <CircleNotch size={14} className="animate-spin" /> : <DownloadSimple size={14} />}
            {downloading ? "Downloading…" : "Download…"}
          </button>
        ) : null}
        <button
          type="button"
          onClick={copyPath}
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs"
          style={{ border: `1px solid ${COLORS.border}`, color: COLORS.textPrimary }}
        >
          <Copy size={14} /> Copy full path
        </button>
        {canOpenExternallyHere ? (
          <button
            type="button"
            onClick={openExternally}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs"
            style={{ border: `1px solid ${COLORS.border}`, color: COLORS.textPrimary }}
          >
            <ArrowSquareOut size={14} /> Open externally
          </button>
        ) : null}
      </div>
    </div>
  );
}
