/**
 * Universal-search seam for the command palette: the debounced backend query
 * (`useUniversalSearch`), the pure highlight/icon/path helpers, and the entity
 * result rows. CommandPalette.tsx keeps the flat-index interleaving,
 * selection, and render loop.
 */
import { reportSearchFailure } from "../../../shared/searchDiagnostics";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Camera,
  Folder,
  Lightning,
  CaretDown,
  ChatCircle,
  Circle,
  FileText,
  GitCommit,
  GitPullRequest,
  Terminal,
} from "@phosphor-icons/react";
import { BranchIcon, LaneIcon } from "../ui/vcsIcons";
import { clipCaption, PaletteIconTile } from "./commandPaletteMarks";
import { usePaletteRowSelected, type PaletteSelection } from "./CommandPaletteRows";
import type { OpenProjectBinding } from "../../../shared/types/core";
import type {
  SearchDocKind,
  SearchMatchRange,
} from "../../../shared/types/search";
import { arePathsEqual } from "../../lib/pathUtils";
import { searchResultTier } from "../../../shared/searchTitleRank";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import type { OpenTabRow } from "./useOpenTabSearch";
import { parseDeeplink } from "../../../shared/deeplinks";
import { relativeTimeCompact } from "../../lib/format";
import { parseWorkSearchQuery } from "../../../shared/workSearch";
import { cn } from "../ui/cn";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { pinKeys, useOnlineCopyPins } from "../../state/repositoryScope";
import { onMachine, withMachineTimeout } from "../../state/projectMachines";
import { belongsToCopy, searchHitKey, searchMachine, type UniversalSearchHit } from "./paletteSearchScope";
import { useAppStore } from "../../state/appStore";
import { originUrlForBinding } from "../lanes/laneMachines";
import { laneMentionLabel, useLaneMentions, type LaneMention } from "../prs/state/accountLaneMentions";

// Debounce before hitting the universal search backend as the user types.
const SEARCH_DEBOUNCE_MS = 85;
// Rows rendered per entity section before a "Show N more" affordance appears.
export const ENTITY_SECTION_PREVIEW = 5;
// Batch of results requested per query; enough to fill several sections at once.
const SEARCH_QUERY_LIMIT = 60;

// Section order + labels for typed entity results, matching the task spec.
const ENTITY_KIND_ORDER: SearchDocKind[] = [
  "project",
  "chat",
  "terminal",
  "pr",
  "lane",
  "commit",
  "branch",
  "file",
  "linear",
  "artifact",
  "automation",
];

const ENTITY_KIND_LABEL: Record<SearchDocKind, string> = {
  project: "Projects",
  automation: "Automations",
  chat: "Chats",
  terminal: "Terminals",
  pr: "PRs",
  lane: "Lanes",
  commit: "Commits",
  branch: "Branches",
  file: "Files",
  linear: "Issues",
  artifact: "Proof",
};

const KIND_COLOR: Record<SearchDocKind, string> = {
  project: "var(--color-muted-fg)",
  automation: "var(--color-accent)",
  chat: "#c4b5fd",
  terminal: "#c4b5fd",
  pr: "#3fb950",
  lane: "#34d399",
  commit: "#fb923c",
  branch: "#34d399",
  file: "#fbbf24",
  linear: "#5e6ad2",
  artifact: "#f472b6",
};

function KindIcon({ kind }: { kind: SearchDocKind }) {
  const color = KIND_COLOR[kind];
  const icon = (() => {
    switch (kind) {
      case "project":
        return <Folder size={15} />;
      case "automation":
        return <Lightning size={15} />;
      case "chat":
        return <ChatCircle size={15} weight="fill" />;
      case "terminal":
        return <Terminal size={15} weight="fill" />;
      case "pr":
        return <GitPullRequest size={15} weight="fill" />;
      case "lane":
        return <LaneIcon size={14} weight="fill" />;
      case "commit":
        return <GitCommit size={15} weight="fill" />;
      case "branch":
        return <BranchIcon size={14} weight="fill" />;
      case "file":
        return <FileText size={15} weight="fill" />;
      case "linear":
        return <Circle size={13} weight="fill" />;
      case "artifact":
        return <Camera size={15} weight="fill" />;
      default: {
        const unreachable: never = kind;
        return unreachable;
      }
    }
  })();
  return <PaletteIconTile color={color}>{icon}</PaletteIconTile>;
}

// Cache the last parsed query terms so rendering a full list of result rows
// does not re-parse the same query string on every row.
let lastHighlightQuery = "";
let lastHighlightTerms: readonly string[] = [];
function cachedHighlightTerms(query: string): readonly string[] {
  if (query !== lastHighlightQuery) {
    lastHighlightQuery = query;
    lastHighlightTerms = parseWorkSearchQuery(query).terms;
  }
  return lastHighlightTerms;
}

// Bold every bare word/phrase hit in a title. A full multi-word query is not a
// contiguous substring when the user types the words in a different order.
export function highlightTitle(
  title: string,
  query: string,
): React.ReactNode {
  const terms = cachedHighlightTerms(query);
  if (terms.length === 0) return title;
  const lowerTitle = title.toLowerCase();
  const ranges: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    const index = lowerTitle.indexOf(term);
    if (index < 0) continue;
    ranges.push({ start: index, end: index + term.length });
  }
  if (ranges.length === 0) return title;
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((range, index) => {
    const start = Math.max(cursor, range.start);
    if (range.end <= cursor) return;
    if (start > cursor) nodes.push(title.slice(cursor, start));
    nodes.push(
      <span
        key={`${range.start}:${index}`}
        className="font-semibold text-[var(--color-fg)]"
      >
        {title.slice(start, range.end)}
      </span>,
    );
    cursor = range.end;
  });
  if (cursor < title.length) nodes.push(title.slice(cursor));
  return nodes;
}

// Accent the backend-provided match offsets inside a snippet (no heavy box).
export function highlightRanges(
  snippet: string,
  ranges: SearchMatchRange[],
): React.ReactNode {
  if (!ranges || ranges.length === 0) return snippet;
  const sorted = ranges
    .filter((range) => range.end > range.start && range.start >= 0)
    .slice()
    .sort((a, b) => a.start - b.start);
  if (sorted.length === 0) return snippet;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  sorted.forEach((range, i) => {
    const start = Math.max(cursor, Math.min(range.start, snippet.length));
    const end = Math.max(start, Math.min(range.end, snippet.length));
    if (start > cursor) nodes.push(snippet.slice(cursor, start));
    if (end > start) {
      nodes.push(
        <span key={i} className="text-[var(--color-accent)]">
          {snippet.slice(start, end)}
        </span>,
      );
    }
    cursor = end;
  });
  if (cursor < snippet.length) nodes.push(snippet.slice(cursor));
  return nodes;
}

export type { UniversalSearchHit } from "./paletteSearchScope";

export type EntitySection = {
  kind: SearchDocKind;
  label: string;
  rows: UniversalSearchHit[];
  total: number;
};

export type FlatEntity =
  | { type: "result"; item: UniversalSearchHit }
  | { type: "showMore"; kind: SearchDocKind; hiddenCount: number };

export const SearchResultRow = React.memo(function SearchResultRow({
  item,
  query,
  index,
  selection,
  onActivate,
}: {
  item: UniversalSearchHit;
  query: string;
  index: number;
  /** The palette's highlight; the row re-renders only when it gains or loses it. */
  selection: PaletteSelection;
  onActivate: (item: UniversalSearchHit, newWindow?: boolean) => void;
}) {
  const isSelected = usePaletteRowSelected(selection, index);
  const time = item.updatedAt ? relativeTimeCompact(item.updatedAt) : null;
  const context = [
    item.kind === "project" ? null : item.projectName ?? item.sourcePin?.displayName,
    item.laneName,
    item.sourcePin?.kind === "remote" ? item.sourcePin.runtimeName : null,
  ].filter(Boolean).join(" · ");
  const rawSnippet = item.snippet?.trim() && item.snippet.trim() !== item.title.trim() ? item.snippet : "";
  const clipped = rawSnippet ? clipCaption(rawSnippet) : null;
  const snippet = clipped?.text ?? "";
  const snippetRanges = clipped
    ? item.matchRanges
        .filter((range) => range.start < clipped.end)
        .map((range) => ({
          start: range.start,
          end: Math.min(range.end, clipped.end),
        }))
    : [];
  return (
    <li>
      <button
        type="button"
        data-cmd-item
        className={cn(
          "mx-2 flex w-[calc(100%-1rem)] items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors",
          isSelected ? "bg-fg/[0.06]" : "hover:bg-fg/[0.04]",
        )}
        onPointerMove={() => selection.pick(index)}
        onClick={(event) => onActivate(item, event.metaKey || event.ctrlKey)}
      >
        <KindIcon kind={item.kind} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-[var(--color-fg)]">
            {highlightTitle(item.title, query)}
          </div>
          {snippet ? (
            <div className="mt-0.5 truncate text-xs text-[var(--color-muted-fg)]">
              {highlightRanges(snippet, snippetRanges)}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {context ? (
            <span title={context} className="max-w-[min(30vw,200px)] truncate text-[11px] text-muted-fg">
              {context}
            </span>
          ) : null}
          {time ? (
            <span className="text-[10px] tabular-nums text-[var(--color-muted-fg)]">
              {time}
            </span>
          ) : null}
        </div>
      </button>
    </li>
  );
});

export const ShowMoreRow = React.memo(function ShowMoreRow({
  kind,
  hiddenCount,
  index,
  selection,
  onToggle,
}: {
  kind: SearchDocKind;
  hiddenCount: number;
  index: number;
  selection: PaletteSelection;
  onToggle: (kind: SearchDocKind) => void;
}) {
  const isSelected = usePaletteRowSelected(selection, index);
  return (
    <li>
      <button
        type="button"
        data-cmd-item
        className={cn(
          "mx-2 flex w-[calc(100%-1rem)] items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-2 text-left text-xs transition-colors",
          isSelected
            ? "bg-fg/[0.06] text-[var(--color-fg)]"
            : "text-[var(--color-muted-fg)] hover:bg-fg/[0.04]",
        )}
        onPointerMove={() => selection.pick(index)}
        onClick={() => onToggle(kind)}
      >
        <PaletteIconTile color="#a78bfa">
          <CaretDown size={14} weight="bold" />
        </PaletteIconTile>
        Show {hiddenCount} more
      </button>
    </li>
  );
});

export type UseUniversalSearchResult = {
  loading: boolean;
  /** Chat/terminal content hits are promoted into the Work-first result group. */
  sessionResults: UniversalSearchHit[];
  partial: boolean;
  truncated: boolean;
  sections: EntitySection[];
  flatEntities: FlatEntity[];
  expandedKinds: Set<SearchDocKind>;
  toggleExpandKind: (kind: SearchDocKind) => void;
};

/**
 * A result the searching machine left without a lane name, named from the
 * account lane index: its own lane id first, else the lanes of its PR (which
 * may be on another machine, so the label names the machine).
 */
function withIndexedLaneName(
  item: UniversalSearchHit,
  byLaneId: ReadonlyMap<string, LaneMention>,
  byPr: ReadonlyMap<number, readonly LaneMention[]>,
): UniversalSearchHit {
  if (item.laneName || (byLaneId.size === 0 && byPr.size === 0)) return item;
  const own = item.laneId ? byLaneId.get(item.laneId) : undefined;
  if (own) return { ...item, laneName: own.laneName };
  if (item.kind !== "pr") return item;
  const parsed = parseDeeplink(item.deepLink);
  const prNumber = parsed.ok && parsed.target.kind === "pr" ? parsed.target.prNumber : null;
  const lane = prNumber != null ? byPr.get(prNumber)?.[0] : undefined;
  return lane ? { ...item, laneName: laneMentionLabel(lane) } : item;
}

export function useUniversalSearch(
  query: string,
  enabled: boolean,
  /** Read the repository's copies while true (the palette is open), so the first query already knows them. */
  copiesActive: boolean = enabled,
  projectFilter?: string,
  visibleTabs?: readonly OpenTabRow[],
): UseUniversalSearchResult {
  const [loading, setLoading] = useState(false);
  const [expandedKinds, setExpandedKinds] = useState<Set<SearchDocKind>>(
    () => new Set(),
  );
  // Main knows the other windows and can supply a registered local reader
  // even on Home. One machine query already covers every project on that host.
  const desktop = isAdeAvailable(window.ade.app.listSearchPins);
  const [windowPins, setWindowPins] = useState<OpenProjectBinding[]>([]);
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [partial, setPartial] = useState(false);
  const [truncated, setTruncated] = useState(false);
  useEffect(() => {
    const discover = window.ade.app.listSearchPins;
    if (!copiesActive || !isAdeAvailable(discover)) return;
    let active = true;
    setDiscoveryFailed(false);
    void discover().then((pins) => {
      if (active) setWindowPins(pins);
    }).catch(() => {
      if (active) {
        reportSearchFailure("list_pins");
        setDiscoveryFailed(true);
      }
    });
    return () => { active = false; setWindowPins([]); };
  }, [copiesActive]);
  const copies = useOnlineCopyPins(!desktop && copiesActive);
  const pins = useMemo(() => {
    const unique = new Map<string, OpenProjectBinding>();
    for (const pin of desktop ? windowPins : copies) {
      if (!unique.has(searchMachine(pin))) unique.set(searchMachine(pin), pin);
    }
    return [...unique.values()].sort((a, b) => Number(a.kind === "remote") - Number(b.kind === "remote"));
  }, [copies, desktop, windowPins]);
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const scopeKey = JSON.stringify([query, projectFilter, pinKeys(pins)]);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const laneMentions = useLaneMentions(originUrlForBinding(projectBinding), copiesActive);
  const [page, setPage] = useState<{ key: string; rows: UniversalSearchHit[] } | null>(null);
  // Never leave the last query's destinations actionable while typing.
  const results = enabled && page?.key === scopeKey ? page.rows : null;

  useEffect(() => {
    setExpandedKinds(new Set());
    setPartial(false);
    setTruncated(false);
    const sources = pinsRef.current;
    if (!enabled || !sources.length || !isAdeAvailable(window.ade.search?.query)) {
      setLoading(false);
      setPage(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      const liveAfter = performance.now() + 110;
      const batches = new Map<number, UniversalSearchHit[]>();
      const seen = new Set<string>();
      const parsed = parseWorkSearchQuery(query);
      const workOnly = parsed.tracked != null || parsed.filterTokens.some((t) => t.key !== "lane" && !/^kind:/i.test(t.raw));
      const explicit = parsed.filterTokens.filter((t) => /^kind:/i.test(t.raw)).flatMap((t) => t.value.toLowerCase().split("|"));
      const needsLive = !workOnly && (!explicit.length || explicit.some((kind) =>
        ["lane", "file", "linear", "issue", "issues", "artifact", "automation"].includes(kind)));
      const passes = !desktop ? [undefined] : needsLive ? ["index", "live"] as const : ["index"] as const;
      const queries = passes.flatMap((paletteSource) => parsed.backendQueries.map((backendQuery) => ({
        query: backendQuery, limit: SEARCH_QUERY_LIMIT,
        ...(workOnly ? { kinds: ["chat", "terminal"] as SearchDocKind[] } : {}),
        ...(desktop ? { allProjects: true, projectFilter, paletteSource } : {}),
      })));
      let cursor = 0;
      // Limit in-flight machines and serialize multiple lane filters on a host.
      // Each response paints independently, including while a remote is slow.
      const worker = async () => {
        while (!cancelled && cursor < sources.length) {
          const index = cursor++;
          const pin = sources[index]!;
          const rows: UniversalSearchHit[] = [];
          batches.set(index, rows);
          let firstLive = true;
          for (const args of queries) {
            if (cancelled) return;
            if (args.paletteSource === "live" && firstLive) {
              firstLive = false;
              // Let a burst of typing settle before asking for file contents.
              const remaining = liveAfter - performance.now();
              if (remaining > 0) await new Promise<void>((resume) => window.setTimeout(resume, remaining));
              if (cancelled) return;
            }
            try {
              const pending = window.ade.search.query(args, pin);
              const result = await (pin.kind === "remote"
                ? onMachine(pending, { pin, machineName: pin.runtimeName, isActiveBinding: false })
                : withMachineTimeout(pending, pin.displayName, 15_000));
              if (cancelled) return;
              if (!result) break;
              if (result.projectsUnavailable?.length) setPartial(true);
              if (result.resultsTruncated || result.nextCursor) setTruncated(true);
              for (const item of result.results) {
                if (projectFilter) {
                  const id = item.projectId ?? (pin.kind === "remote" ? pin.projectId : null);
                  if (id !== projectFilter && !(item.projectName ?? pin.displayName).toLowerCase().includes(projectFilter.toLowerCase())) continue;
                }
                const hit = { ...item, sourcePin: pin };
                const key = searchHitKey(hit);
                if (seen.has(key)) continue;
                seen.add(key);
                rows.push(hit);
              }
              setPage({ key: scopeKey, rows: sources.flatMap((_, i) => batches.get(i) ?? []) });
            } catch {
              if (!cancelled) {
                if (pin.kind === "local") reportSearchFailure("query");
                setPartial(true);
              }
            }
          }
        }
      };
      void Promise.all(Array.from({ length: Math.min(4, sources.length) }, worker))
        .finally(() => { if (!cancelled) setLoading(false); });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [desktop, enabled, projectFilter, query, scopeKey]);

  // Group results by kind (preserving backend order within each kind) into the
  // fixed section order. Counts cover only rows available to expand.
  const sections = useMemo<EntitySection[]>(() => {
    if (!results || results.length === 0) return [];
    const byLaneId = new Map<string, LaneMention>();
    for (const mention of laneMentions.mentions) {
      if (!byLaneId.has(mention.laneId)) byLaneId.set(mention.laneId, mention);
    }
    const byKind = new Map<SearchDocKind, UniversalSearchHit[]>();
    const text = parseWorkSearchQuery(query).terms.join(" ").toLowerCase();
    const tiers = new Map<UniversalSearchHit, number>();
    for (const found of results) {
      // An already visible tab covers this exact checkout. Keep other
      // machines and checkouts with the same display name.
      if (found.kind === "project" && visibleTabs?.length) {
        const key = found.sourcePin?.kind === "remote" && found.projectId
          ? remoteProjectBindingKey(found.sourcePin.targetId, found.projectId) : found.projectRoot;
        if (key && visibleTabs.some((row) => row.copyKey && (
          found.sourcePin?.kind === "remote" ? row.copyKey === key : arePathsEqual(row.copyKey, key)
        ))) continue;
      }
      const item = belongsToCopy(found, projectBinding) ? withIndexedLaneName(found, byLaneId, laneMentions.byPr) : found;
      // Work owns chat/terminal result presentation. Keeping these rows in the
      // generic entity sections made content hits appear below commands and
      // created a second copy of a cached Work row.
      if (item.kind === "chat" || item.kind === "terminal") continue;
      if (text) tiers.set(item, searchResultTier(item, text));
      const bucket = byKind.get(item.kind);
      if (bucket) bucket.push(item);
      else byKind.set(item.kind, [item]);
    }
    const next: EntitySection[] = [];
    for (const kind of ENTITY_KIND_ORDER) {
      const rows = byKind.get(kind);
      if (!rows || rows.length === 0) continue;
      next.push({
        kind,
        label: ENTITY_KIND_LABEL[kind],
        rows,
        total: rows.length,
      });
    }
    if (!text) return next;
    const score = (row: UniversalSearchHit) => tiers.get(row)!;
    for (const section of next) section.rows.sort((a, b) => score(b) - score(a));
    return next.sort((a, b) => score(b.rows[0]!) - score(a.rows[0]!));
  }, [laneMentions.byPr, laneMentions.mentions, results, projectBinding, query, visibleTabs]);

  // Flattened, keyboard-navigable sequence of entity rows + show-more rows,
  // continuing after the command items in the shared flat index.
  const flatEntities = useMemo<FlatEntity[]>(() => {
    const out: FlatEntity[] = [];
    for (const section of sections) {
      const expanded = expandedKinds.has(section.kind);
      const visible = expanded
        ? section.rows
        : section.rows.slice(0, ENTITY_SECTION_PREVIEW);
      for (const item of visible) out.push({ type: "result", item });
      if (!expanded && section.rows.length > ENTITY_SECTION_PREVIEW) {
        out.push({
          type: "showMore",
          kind: section.kind,
          // Expanding only reveals already-fetched rows, so never promise more
          // than the fetched page actually holds for this kind.
          hiddenCount: Math.min(
            section.total - ENTITY_SECTION_PREVIEW,
            section.rows.length - ENTITY_SECTION_PREVIEW,
          ),
        });
      }
    }
    return out;
  }, [sections, expandedKinds]);

  const toggleExpandKind = useCallback((kind: SearchDocKind) => {
    setExpandedKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  }, []);

  const sessionResults = useMemo(
    () => (results ?? []).filter((item) => item.kind === "chat" || item.kind === "terminal"),
    [results],
  );

  return {
    loading,
    partial: partial || discoveryFailed,
    truncated,
    sessionResults,
    sections,
    flatEntities,
    expandedKinds,
    toggleExpandKind,
  };
}
