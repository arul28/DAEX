import React, { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { CaretLeft, CaretRight, MagnifyingGlassMinus, MagnifyingGlassPlus } from "@phosphor-icons/react";
import { COLORS } from "../../../lanes/laneDesignTokens";
import { Banner } from "../../../ui/notice";
import { streamFileBytes } from "../streamBytes";
import { destroyPdfDocument, openPdfDocument, preloadPdfjs } from "./pdfLoader";
import type { ViewerProps } from "./types";
import { extractError } from "../../../../lib/format";

const MAX_PDF_STREAM_BYTES = 25 * 1024 * 1024;

/** In-app PDF viewer: pdf.js → canvas, with page navigation and zoom. */
export function PdfViewer({ files, workspaceId, tab }: ViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<{ cancel: () => void } | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [page, setPage] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [error, setError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Load the document once.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        // pdf.js loads while the bytes stream; `openPdfDocument` reuses it.
        preloadPdfjs();
        // `maxBytes` refuses from the first range's size, before the rest of
        // an oversized file crosses the wire.
        const bytes = await streamFileBytes(files, workspaceId, tab.path, {
          isCancelled: () => cancelled,
          maxBytes: MAX_PDF_STREAM_BYTES,
        });
        if (cancelled) return;
        const doc = await openPdfDocument(bytes);
        if (cancelled) {
          destroyPdfDocument(doc);
          return;
        }
        docRef.current = doc;
        setPageCount(doc.numPages);
        setPage(1);
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          setError(extractError(err));
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      if (docRef.current) destroyPdfDocument(docRef.current);
      docRef.current = null;
    };
  }, [files, workspaceId, tab.path]);

  // Render the active page at the current zoom.
  useEffect(() => {
    const doc = docRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || loading) return;
    let cancelled = false;
    setPageError(null);
    (async () => {
      try {
        const pdfPage = await doc.getPage(page);
        if (cancelled) return;
        const dpr = window.devicePixelRatio || 1;
        const viewport = pdfPage.getViewport({ scale: scale * dpr });
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        canvas.style.width = `${viewport.width / dpr}px`;
        canvas.style.height = `${viewport.height / dpr}px`;
        renderTaskRef.current?.cancel();
        const task = pdfPage.render({ canvasContext: ctx, viewport });
        renderTaskRef.current = task;
        await task.promise;
      } catch (err) {
        // A newer page/zoom request cancels this render; anything else (a
        // damaged page, a canvas too large to allocate) is said, not left blank.
        if (cancelled || (err as { name?: string } | null)?.name === "RenderingCancelledException") return;
        setPageError(extractError(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [page, scale, loading]);

  const onWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setScale((s) => Math.min(5, Math.max(0.3, s * (e.deltaY < 0 ? 1.1 : 1 / 1.1))));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5" style={{ borderColor: COLORS.border }}>
        <button type="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} className="rounded p-1 hover:bg-fg/5 disabled:opacity-40">
          <CaretLeft size={14} />
        </button>
        <span className="text-xs tabular-nums" style={{ color: COLORS.textMuted }}>
          {pageCount ? `${page} / ${pageCount}` : "—"}
        </span>
        <button type="button" onClick={() => setPage((p) => Math.min(pageCount, p + 1))} disabled={page >= pageCount} className="rounded p-1 hover:bg-fg/5 disabled:opacity-40">
          <CaretRight size={14} />
        </button>
        <div className="mx-2 h-4 w-px" style={{ background: COLORS.border }} />
        <button type="button" onClick={() => setScale((s) => Math.max(0.3, s / 1.2))} className="rounded p-1 hover:bg-fg/5">
          <MagnifyingGlassMinus size={14} />
        </button>
        <span className="w-10 text-center text-xs tabular-nums" style={{ color: COLORS.textMuted }}>{Math.round(scale * 100)}%</span>
        <button type="button" onClick={() => setScale((s) => Math.min(5, s * 1.2))} className="rounded p-1 hover:bg-fg/5">
          <MagnifyingGlassPlus size={14} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto p-4" onWheel={onWheel}>
        {error ? (
          <Banner
            layout="inline"
            style={{ marginTop: 32, maxWidth: 480 }}
            model={{
              id: "files-pdf-render-error",
              tone: "error",
              title: "Failed to render PDF",
              detail: error,
              report: { surface: "files_pdf_render", technicalDetail: error },
            }}
          />
        ) : loading ? (
          <div className="mt-8 text-sm" style={{ color: COLORS.textDim }}>Loading PDF…</div>
        ) : (
          <div className="flex flex-col items-center gap-2">
            {pageError ? (
              <Banner
                layout="inline"
                style={{ maxWidth: 480 }}
                model={{
                  id: "files-pdf-page-error",
                  tone: "error",
                  title: `Page ${page} couldn’t be drawn`,
                  detail: pageError,
                  report: { surface: "files_pdf_page_render", technicalDetail: pageError },
                }}
              />
            ) : null}
            <canvas ref={canvasRef} className="shadow-lg" />
          </div>
        )}
      </div>
    </div>
  );
}
