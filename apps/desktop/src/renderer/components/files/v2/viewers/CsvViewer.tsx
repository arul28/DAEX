import React, { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CaretDown, CaretUp, Code, MagnifyingGlass, Table } from "@phosphor-icons/react";
import { plainErrorText } from "../../../../lib/plainError";
import { COLORS, fgTint } from "../../../lanes/laneDesignTokens";
import { InlineErrorNotice } from "../../../ui/notice";
import { SourceCodeViewer } from "./CodeViewer";
import { parseCsv, parseSmallCsvNow, type CsvParseResult } from "./csvParse";
import { streamFileText } from "../streamBytes";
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
/** The table and the status lines the effect's parse sets. */
type ParseView = CsvParseResult & {
  parsing: boolean;
  byteCapped: boolean;
  streamError: string | null;
  parseError: string | null;
};
const NO_STATUS = { parsing: false, byteCapped: false, streamError: null, parseError: null } as const;
const FIRST_PARSE: ParseView = { rows: [], truncated: false, ...NO_STATUS, parsing: true };
type Mode = "table" | "source";

/**
 * CSV/TSV viewer: a virtualized, sortable, filterable table with a frozen
 * header, plus a Source mode that mounts the full editable code editor.
 * Source is only offered when the payload round-trips as text (`!readOnly`):
 * an oversized streamed CSV keeps the table so a partial buffer can never be
 * saved back and truncate the file.
 *
 * `revision` is the reload `content` was read under: a large file whose first
 * chunk is unchanged can still have changed after it, so a new revision reads
 * the rest again (keeping the table on screen meanwhile).
 */
export function CsvViewer(props: ViewerProps & { revision?: number }) {
  const { files, workspaceId, tab, content, registry, readOnly, revision } = props;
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
  // The text to show: the dirty Monaco buffer when Source mode holds unsaved
  // edits, else the readFile payload (plus streamed ranges when it is partial).
  // A clean model is deliberately ignored: external edits reload `content`,
  // not the parked model, so a clean model may be stale. Read per render so a
  // table reparses when the same tab's Source buffer changes in a split group.
  const liveText = registry.isDirty(tab.id) ? registry.getValue(tab.id) : null;
  const baseText = liveText ?? content.content;
  const streams = liveText == null && content.isPartial === true;
  // Small, complete text parses during render, so the table paints at once.
  const inlineParse = useMemo(
    () => (mode === "table" && !streams ? parseSmallCsvNow(baseText, delimiter, MAX_ROWS) : null),
    [mode, streams, baseText, delimiter],
  );
  // Larger or streamed text: parsed by the effect below (`parseCsv`: a bundled
  // worker, and every outcome ends the loading state).
  const [effectView, setEffectView] = useState<ParseView>(FIRST_PARSE);
  // The last table parsed inline: a file that grows past the inline size
  // keeps it on screen while its first effect parse runs.
  const lastInlineRef = useRef<CsvParseResult | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<SortState>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // A layout effect: the table on screen is swapped for the right one before
  // the browser paints, never after a frame of an older table or none.
  useLayoutEffect(() => {
    if (inlineParse) {
      lastInlineRef.current = inlineParse;
      return;
    }
    if (mode !== "table") return;
    const lastInline = lastInlineRef.current;
    lastInlineRef.current = null;
    const controller = new AbortController();
    const { signal } = controller;
    // A re-parse keeps the last table on screen until the new one is ready.
    setEffectView((prev) => ({ ...(lastInline ?? prev), ...NO_STATUS, parsing: true }));
    (async () => {
      let text = baseText;
      let byteCapped = false;
      let streamError: string | null = null;
      if (streams && content.nextOffset != null) {
        const result = await streamFileText(files, workspaceId, tab.path, {
          prefix: baseText,
          startOffset: content.nextOffset,
          endOffset: MAX_STREAM_BYTES,
          isCancelled: () => signal.aborted,
        });
        if (signal.aborted || result.cancelled) return;
        text = result.text;
        if (result.error) {
          streamError = plainErrorText(result.error, "Could not load the rest of this CSV.");
        } else if (result.truncated) {
          // Cut at the last whole line so the final row is not a fragment.
          const lastNewline = text.lastIndexOf("\n");
          if (lastNewline > 0) text = text.slice(0, lastNewline);
          byteCapped = true;
        }
      }
      if (signal.aborted) return;
      try {
        const result = await parseCsv({ text, delimiter, maxRows: MAX_ROWS, cutAtCap: byteCapped }, signal);
        if (signal.aborted) return;
        setEffectView({ ...result, parsing: false, byteCapped, streamError, parseError: null });
      } catch (err) {
        if (signal.aborted) return;
        const parseError = plainErrorText(err, "This CSV could not be parsed.");
        setEffectView({ rows: [], truncated: false, parsing: false, byteCapped, streamError, parseError });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [files, workspaceId, tab.path, baseText, streams, content.nextOffset, delimiter, inlineParse, mode, retryNonce, revision]);

  const { rows, truncated, parsing, byteCapped, streamError, parseError } = inlineParse ? { ...inlineParse, ...NO_STATUS } : effectView;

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
          <SourceCodeViewer {...props} />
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
          {parseError ? <InlineErrorNotice id="files-csv-parse" message={parseError} maxWidth={320} /> : null}
          {streamError ? (
            <>
              <InlineErrorNotice id="files-csv-stream" message={streamError} maxWidth={320} />
              <button
                type="button"
                onClick={() => setRetryNonce((n) => n + 1)}
                className="underline hover:opacity-80"
                style={{ color: COLORS.textPrimary }}
              >
                Try again
              </button>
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
