import React, { useState } from "react";
import { ArrowSquareOut, CircleNotch, DownloadSimple, FileX } from "@phosphor-icons/react";
import { COLORS } from "../../../lanes/laneDesignTokens";
import type { ViewerProps } from "./types";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { formatBytes } from "../../../../../shared/formatting";
import { runPathActionHere } from "../../pathOnThisComputer";
import {
  basenameOfPath,
  downloadWorkspaceFile,
  showDownloadErrorToast,
  showDownloadSavedToast,
} from "../fileTransfer";

/** Fallback for unpreviewable binary files — offers Download (everywhere) and Reveal (local). */
export function BinaryViewer({ files, workspaceId, rootPath, pathPin, tab, content }: ViewerProps) {
  const [downloading, setDownloading] = useState(false);
  const canOpenExternallyHere = !isWebClientMode() && pathPin.kind !== "remote";
  const openExternally = () => {
    runPathActionHere(
      pathPin,
      () => window.ade.app.openPathInEditor({ rootPath, relativePath: tab.path, target: "finder" }, pathPin),
      { failTitle: `Could not open "${tab.title}"` },
    );
  };
  const downloadFile = async () => {
    if (downloading) return;
    const fileName = basenameOfPath(tab.path, tab.title);
    setDownloading(true);
    try {
      const result = await downloadWorkspaceFile({ files, workspaceId, path: tab.path, fileName });
      if (!result.canceled) showDownloadSavedToast(result);
    } catch (error) {
      showDownloadErrorToast(fileName, error);
    } finally {
      setDownloading(false);
    }
  };
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <FileX size={40} color={COLORS.textDim} weight="thin" />
      <div className="text-sm" style={{ color: COLORS.textMuted }}>
        {tab.title} can't be previewed here
      </div>
      <div className="text-xs" style={{ color: COLORS.textDim }}>
        {formatBytes(content.size)} · {content.mimeType ?? "binary"}
      </div>
      <div className="mt-1 flex items-center gap-2">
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
