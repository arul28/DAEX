import React, { useEffect, useState } from "react";
import { ArrowSquareOut, MusicNotes, VideoCamera } from "@phosphor-icons/react";
import { COLORS } from "../../../lanes/laneDesignTokens";
import { revealLabel } from "../../../../lib/platform";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { playableVideoMime } from "../../../../lib/playableMedia";
import { streamFileChunks } from "../streamBytes";
import { formatBytes } from "../../../../../shared/formatting";
import type { ViewerProps } from "./types";
import { runPathActionHere } from "../../pathOnThisComputer";
import { plainErrorText } from "../../../../lib/plainError";
import { BRAND } from "../../../../../shared/brand";

const MAX_MEDIA_STREAM_BYTES = 250 * 1024 * 1024;

export function MediaViewer({ files, workspaceId, rootPath, pathPin, tab, content, kind }: ViewerProps & { kind: "audio" | "video" }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(0);
  const Icon = kind === "video" ? VideoCamera : MusicNotes;
  const mimeType = content.mimeType ?? (kind === "video" ? "video/mp4" : "audio/mpeg");

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setSrc(null);
    setError(null);
    setLoaded(0);
    if (content.size > MAX_MEDIA_STREAM_BYTES) {
      setError(`File is too large for inline playback (${formatBytes(content.size)}).`);
      return;
    }
    (async () => {
      try {
        const { parts } = await streamFileChunks(files, workspaceId, tab.path, {
          isCancelled: () => cancelled,
          maxBytes: MAX_MEDIA_STREAM_BYTES,
          onProgress: (bytes) => {
            if (!cancelled) setLoaded(bytes);
          },
        });
        if (cancelled) return;
        // The Blob takes the slices as they are: no joined copy in between.
        const blob = new Blob(parts, { type: playableVideoMime(mimeType) });
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      } catch (err) {
        if (!cancelled) setError(plainErrorText(err, `${BRAND.NAME} couldn't open the file.`));
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [files, workspaceId, tab.path, content.size, mimeType]);

  const openExternally = () => {
    runPathActionHere(
      pathPin,
      () => window.ade.app.openPathInEditor({ rootPath, relativePath: tab.path, target: "finder" }, pathPin),
      { failTitle: `Could not reveal "${tab.title}"` },
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs" style={{ borderColor: COLORS.border }}>
        <Icon size={15} color={COLORS.accent} />
        <span className="truncate" style={{ color: COLORS.textMuted }}>{mimeType}</span>
        <span className="ml-auto" style={{ color: COLORS.textDim }}>{formatBytes(content.size)}</span>
        {/* Only reveal locally when the file actually lives on this computer. */}
        {isWebClientMode() || pathPin.kind === "remote" ? null : (
          <button type="button" onClick={openExternally} title={revealLabel} className="rounded p-1 hover:bg-fg/5" style={{ color: COLORS.textMuted }}>
            <ArrowSquareOut size={14} />
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        {error ? (
          <div className="max-w-md text-center text-sm" style={{ color: COLORS.textDim }}>{error}</div>
        ) : src && kind === "video" ? (
          <video src={src} controls preload="metadata" className="max-h-full max-w-full" onError={() => setError("This video codec is not supported by Chromium playback.")} />
        ) : src ? (
          <audio src={src} controls preload="metadata" className="w-full max-w-xl" onError={() => setError("This audio codec is not supported by Chromium playback.")} />
        ) : (
          <div className="text-sm tabular-nums" style={{ color: COLORS.textDim }}>
            Loading {kind}…{loaded > 0 && content.size > 0 ? ` ${formatBytes(loaded)} of ${formatBytes(content.size)}` : ""}
          </div>
        )}
      </div>
    </div>
  );
}
