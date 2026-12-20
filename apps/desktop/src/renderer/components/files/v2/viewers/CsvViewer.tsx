import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CaretDown, CaretUp, Code, MagnifyingGlass, Table } from "@phosphor-icons/react";
import { plainErrorText } from "../../../../lib/plainError";
import { COLORS, fgTint } from "../../../lanes/laneDesignTokens";
import { CodeViewer } from "./CodeViewer";
import { parseCsv, parseSmallCsvNow, type CsvParseResult } from "./csvParse";
import { streamFileRanges } from "../streamBytes";
import { formatBytes } from "../../../../../shared/formatting";
import type { ViewerProps } from "./types";
import { ViewerModeToggleButton } from "./ViewerModeToggle";
import { readViewerMode, rememberViewerMode } from "./viewerModeMemory";

const ROW_HEIGHT = 26;
const MAX_ROWS = 500_000;
/** Bytes a streamed CSV reads at most; a larger file shows its first rows and says so. */
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
/** Same order as `localeCompare`, without building a collator per comparison. */
const CELL_COLLATOR = new Intl.Collator();

type SortState = { col: number; dir: "asc" | "desc" } | null;
type Mode = "table" | "source";

/**
 * CSV/TSV viewer: a virtualized, sortable, filterable table with a frozen
 * header, plus a Source mode that mounts the full editable code editor.
 * Source is only offered when the payload round-trips as text (`!readOnly`):
 * an oversized streamed CSV keeps the table so a partial buffer can never be
 * saved back and truncate the file.
 */
export function CsvViewer(props: ViewerProps) {
  const { files, workspaceId, tab, content, registry, readOnly } = props;
  const [storedMode, setModeState] = useState<Mode>(() => readViewerMode<Mode>(tab.id, "table"));
  const setMode = (next: Mode) => {
    rememberViewerMode(tab.id, next);
    setModeState(next);
  };
  // A remembered Source mode must not survive a payload that can no longer be
  // edited (e.g. the file grew past the inline limit): normalize to the table
  // so the parse effect and the render agree on one mode.
  const mode: Mode = readOnly ? "table" : storedMode;
  const delimiter = tab.path.toLowerCase().endsWith(".tsv") ? "\t" : ",";
  // A small, complete file parses during the first render so the table paints
  // at once; anything larger (or streamed, or dirty) goes through the effect.
  const [initialParse] = useState<CsvParseResult | null>(() => (
    mode === "table" && !content.isPartial && !registry.isDirty(tab.id)
      ? parseSmallCsvNow(content.content, delimiter, MAX_ROWS)
      : null
  ));
  const [rows, setRows] = useState<string[][]>(() => initialParse?.rows ?? []);
  const [parsing, setParsing] = useState(initialParse == null);
  const [truncated, setTruncated] = useState(initialParse?.truncated ?? false);
  const [byteCapped, setByteCapped] = useState(false);
  /** The complete text the table currently shows, so an unchanged input is not parsed twice. */
  const parsedTextRef = useRef<string | null>(initialParse ? content.content : null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<SortState>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Assemble the full text (the dirty Monaco buffer when Source mode holds
  // unsaved edits, else the authoritative readFile payload plus streamed
  // ranges when the first chunk is partial) then parse it (`parseCsv`: inline
  // for small files, a bundled worker for large ones, and every outcome ends
  // the loading state). A clean model is deliberately ignored: external
  // edits reload `content`, not the parked model, so a clean model may be
  // stale. `liveText` is computed per render and included in the effect deps
  // so a table view reparses when the same tab's Source buffer changes in a
  // split editor group (dirty-change notifications re-render the workbench).
  const liveText = registry.isDirty(tab.id) ? registry.getValue(tab.id) : null;
  useEffect(() => {
    if (mode !== "table") return;
    const live = liveText;
    const base = live ?? content.content;
    const streams = live == null && content.isPartial;
    // Already on screen (the first-render parse, or a return from Source
    // mode with nothing changed).
    if (!streams && parsedTextRef.current === base) return;
    parsedTextRef.current = null;
    const controller = new AbortController();
    const { signal } = controller;
    setParsing(true);
    setTruncated(false);
    setByteCapped(false);
    setStreamError(null);
    setParseError(null);
    (async () => {
      let text = base;
      if (streams && content.nextOffset != null) {
        const parts: string[] = [base];
        // One decoder across ranges: a character split between two ranges
        // still decodes whole.
        const decoder = new TextDecoder();
        try {
          const result = await streamFileRanges(files, workspaceId, tab.path, {
            startOffset: content.nextOffset,
            endOffset: MAX_STREAM_BYTES,
            isCancelled: () => signal.aborted,
            onChunk: (bytes) => {
              parts.push(decoder.decode(bytes, { stream: true }));
            },
          });
          if (signal.aborted || result.cancelled) return;
          parts.push(decoder.decode());
          text = parts.join("");
          if (result.truncated) {
            // Cut at the last whole line so the final row is not a fragment.
            const lastNewline = text.lastIndexOf("\n");
            if (lastNewline > 0) text = text.slice(0, lastNewline);
            setByteCapped(true);
          }
        } catch (err) {
          if (signal.aborted) return;
          parts.push(decoder.decode());
          text = parts.join("");
          setStreamError(plainErrorText(err, "Could not load the rest of this CSV."));
        }
      }
      if (signal.aborted) return;
      try {
        const result = await parseCsv(text, delimiter, MAX_ROWS, signal);
        if (signal.aborted) return;
        setRows(result.rows);
        setTruncated(result.truncated);
        if (!streams) parsedTextRef.current = base;
      } catch (err) {
        if (signal.aborted) return;
        setRows([]);
        setParseError(plainErrorText(err, "This CSV could not be parsed."));
      }
      setParsing(false);
    })();
    return () => {
      controller.abort();
    };
  }, [files, workspaceId, tab.id, tab.path, content.content, content.isPartial, content.nextOffset, delimiter, liveText, mode, registry, retryNonce]);

  const header = rows[0] ?? [];
  const bodyRows = useMemo(() => rows.slice(1), [rows]);

  // Index-based filter + sort so we never copy row data. The filter input
  // stays responsive on large tables: React renders the keystroke first and
  // re-filters with the deferred value.
  const deferredFilter = useDeferredValue(filter);
  const visibleIndexes = useMemo(() => {
    const needle = deferredFilter.trim().toLowerCase();
    let indexes = bodyRows.map((_, i) => i);
    if (needle) {
      indexes = indexes.filter((i) => bodyRows[i]!.some((cell) => cell.toLowerCase().includes(needle)));
    }
    if (sort) {
      const { col, dir } = sort;
      const sign = dir === "asc" ? 1 : -1;
      // Numbers sort numerically when both cells are numbers; parse each
      // cell once rather than twice per comparison.
      const numeric = new Float64Array(bodyRows.length);
      for (const i of indexes) {
        const cell = bodyRows[i]![col] ?? "";
        numeric[i] = cell === "" ? Number.NaN : Number(cell);
      }
      indexes.sort((a, b) => {
        const an = numeric[a]!;
        const bn = numeric[b]!;
        const cmp = Number.isFinite(an) && Number.isFinite(bn)
          ? an - bn
          : CELL_COLLATOR.compare(bodyRows[a]![col] ?? "", bodyRows[b]![col] ?? "");
        return sign * cmp;
      });
    }
    return indexes;
  }, [bodyRows, deferredFilter, sort]);

  const virtualizer = useVirtualizer({
    count: visibleIndexes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
  });

  const toggleSort = (col: number) =>
    setSort((prev) =>
      prev?.col === col ? (prev.dir === "asc" ? { col, dir: "desc" } : null) : { col, dir: "asc" },
    );

  const gridTemplate = header.length ? `repeat(${header.length}, minmax(120px, 1fr))` : "1fr";

  const modeToggle = !readOnly ? (
    <div className="flex items-center gap-1">
      <ViewerModeToggleButton active={mode === "table"} onClick={() => setMode("table")} icon={<Table size={14} />} label="Table" />
      <ViewerModeToggleButton active={mode === "source"} onClick={() => setMode("source")} icon={<Code size={14} />} label="Source" />
    </div>
  ) : null;

  if (mode === "source") {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col">
        <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" style={{ borderColor: COLORS.border }}>
          {modeToggle}
        </div>
        <div className="min-h-0 min-w-0 flex-1">
          <CodeViewer {...props} />
        </div>
      </div>
    );
  }

  // A re-parse (the file changed on disk, or Source edits) keeps the last
  // table on screen until the new one is ready.
  if (parsing && rows.length === 0) {
    return <div className="flex h-full items-center justify-center text-sm" style={{ color: COLORS.textDim }}>Parsing CSV…</div>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5" style={{ borderColor: COLORS.border }}>
        {modeToggle}
        <div className="relative flex items-center">
          <MagnifyingGlass size={13} style={{ position: "absolute", left: 6, color: COLORS.textDim }} />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter rows…"
            className="rounded border bg-transparent py-0.5 pl-6 pr-2 text-xs outline-none"
            style={{ borderColor: COLORS.border, color: COLORS.textPrimary, minWidth: 180 }}
          />
        </div>
        <span className="ml-auto flex items-center gap-2 text-xs" style={{ color: COLORS.textDim }}>
          {parsing ? <span>Updating…</span> : null}
          {parseError ? (
            <>
              <span style={{ color: COLORS.danger }}>{parseError}</span>
              <span>·</span>
            </>
          ) : null}
          {streamError ? (
            <>
              <span style={{ color: COLORS.danger }}>{streamError}</span>
              <button
                type="button"
                onClick={() => setRetryNonce((n) => n + 1)}
                className="underline hover:opacity-80"
                style={{ color: COLORS.textPrimary }}
              >
                Retry
              </button>
              <span>·</span>
            </>
          ) : null}
          <span>
            {visibleIndexes.length.toLocaleString()} / {bodyRows.length.toLocaleString()} rows
            {truncated ? ` · capped at ${MAX_ROWS.toLocaleString()}` : ""}
            {byteCapped ? ` · first ${formatBytes(MAX_STREAM_BYTES)} of the file` : ""}
          </span>
        </span>
      </div>

      {/* Frozen header */}
      <div
        className="grid shrink-0 border-b text-xs font-semibold"
        style={{ gridTemplateColumns: gridTemplate, borderColor: COLORS.border, background: COLORS.cardBg }}
      >
        {header.map((cell, col) => (
          <button
            key={col}
            type="button"
            onClick={() => toggleSort(col)}
            className="flex items-center gap-1 truncate px-2 py-1 text-left"
            style={{ color: COLORS.textPrimary }}
            title={cell}
          >
            <span className="truncate">{cell || `col ${col + 1}`}</span>
            {sort?.col === col ? (sort.dir === "asc" ? <CaretUp size={11} /> : <CaretDown size={11} />) : null}
          </button>
        ))}
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualizer.getVirtualItems().map((vItem) => {
            const rowIdx = visibleIndexes[vItem.index]!;
            const row = bodyRows[rowIdx]!;
            return (
              <div
                key={vItem.key}
                className="absolute left-0 grid w-full border-b text-xs"
                style={{
                  top: vItem.start,
                  height: ROW_HEIGHT,
                  gridTemplateColumns: gridTemplate,
                  borderColor: fgTint(4),
                }}
              >
                {header.map((_, col) => (
                  <div key={col} className="truncate px-2 py-1" style={{ color: COLORS.textMuted }} title={row[col] ?? ""}>
                    {row[col] ?? ""}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
