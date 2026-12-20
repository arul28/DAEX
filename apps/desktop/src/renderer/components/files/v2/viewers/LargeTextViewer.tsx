import React, { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Lock } from "@phosphor-icons/react";
import { plainErrorText } from "../../../../lib/plainError";
import { COLORS, MONO_FONT } from "../../../lanes/laneDesignTokens";
import { streamFileRanges } from "../streamBytes";
import type { ViewerProps } from "./types";
import { formatBytes } from "../../../../../shared/formatting";

const LINE_HEIGHT = 18;
// Cap streamed text so a multi-GB file can't exhaust renderer memory.
const MAX_STREAM_BYTES = 25 * 1024 * 1024;
/** Show what has arrived every few ranges, rather than only once all of it has. */
const RANGES_PER_PAINT = 8;

/** Read-only, virtualized viewer for oversized text streamed via readFileRange. */
export function LargeTextViewer({ files, workspaceId, tab, content }: ViewerProps) {
  const [text, setText] = useState(content.content);
  const [streaming, setStreaming] = useState(content.isPartial === true);
  const [capped, setCapped] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setText(content.content);
    setCapped(false);
    setStreamError(null);
    if (!content.isPartial || content.nextOffset == null) {
      setStreaming(false);
      return;
    }
    setStreaming(true);
    (async () => {
      const parts: string[] = [content.content];
      // One decoder across ranges: a character split between two ranges
      // still decodes whole.
      const decoder = new TextDecoder();
      let sincePaint = 0;
      try {
        const result = await streamFileRanges(files, workspaceId, tab.path, {
          startOffset: content.nextOffset ?? 0,
          endOffset: MAX_STREAM_BYTES,
          isCancelled: () => cancelled,
          onChunk: (bytes) => {
            parts.push(decoder.decode(bytes, { stream: true }));
            if (++sincePaint >= RANGES_PER_PAINT) {
              sincePaint = 0;
              setText(parts.join(""));
            }
          },
        });
        if (cancelled || result.cancelled) return;
        parts.push(decoder.decode());
        setText(parts.join(""));
        setCapped(result.truncated);
        setStreaming(false);
      } catch (err) {
        if (!cancelled) {
          parts.push(decoder.decode());
          setText(parts.join(""));
          setStreamError(plainErrorText(err, "Could not load the rest of this file."));
          setStreaming(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [files, workspaceId, tab.path, content.content, content.isPartial, content.nextOffset, retryNonce]);

  const lines = useMemo(() => text.split("\n"), [text]);

  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => LINE_HEIGHT,
    overscan: 30,
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs"
        style={{ borderColor: COLORS.border, color: COLORS.textMuted }}
      >
        <Lock size={12} /> Read-only — too large for inline editing
        <span style={{ color: COLORS.textDim }}>· {formatBytes(content.totalSize ?? content.size)}</span>
        {streaming ? <span style={{ color: COLORS.textDim }}>· loading…</span> : null}
        {capped ? <span style={{ color: COLORS.warning }}>· showing first {formatBytes(MAX_STREAM_BYTES)}</span> : null}
        {streamError ? (
          <span className="ml-auto flex items-center gap-2" style={{ color: COLORS.danger }}>
            <span>{streamError}</span>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="underline hover:opacity-80"
              style={{ color: COLORS.textPrimary }}
            >
              Retry
            </button>
          </span>
        ) : null}
      </div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto" style={{ fontFamily: MONO_FONT, fontSize: 12 }}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualizer.getVirtualItems().map((vItem) => (
            <div
              key={vItem.key}
              className="absolute left-0 flex w-full whitespace-pre"
              style={{ top: vItem.start, height: LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px` }}
            >
              <span
                className="select-none pr-3 text-right tabular-nums"
                style={{ minWidth: 56, color: COLORS.textDim }}
              >
                {vItem.index + 1}
              </span>
              <span style={{ color: COLORS.textPrimary }}>{lines[vItem.index]}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
