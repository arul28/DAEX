import { useStreamerMode } from "../../lib/streamerMode";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ViewportOverlayHost } from "../ui/ViewportOverlayHost";
import { AnimatePresence, motion } from "motion/react";
import {
  At,
  CaretDown,
  ChatCircleDots,
  Check,
  Cloud,
  Command,
  Desktop,
  File,
  GearSix,
  GitBranch,
  GitPullRequest,
  GithubLogo,
  Globe,
  Key,
  MagnifyingGlass,
  Plus,
  Sparkle,
  SpinnerGap,
  Terminal as TerminalIcon,
  User,
  UserCircle,
  type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { BotsFrontFaceIcon } from "../bots/BotsCluster";
import { composerFileSearchQuery, type ComposerTrigger } from "../../../shared/composerTriggers";
import {
  CHAT_MENTION_KINDS,
  CHAT_MENTION_MAX_PER_KIND,
  compareChatMentionRanks,
  parseChatMentionKindFilter,
  personMentionSourceLabel,
  scoreChatMentionCandidate,
} from "../../../shared/chatMentions";
import { LinearMark } from "../lanes/linearBrand";
import { modelMentionHarnessLabel } from "../../../shared/modelMentions";
import { isBoundMentionConnection, isMentionConnection } from "../../../shared/mentionConnection";
import { useLatestCallback } from "../../lib/stableIdentity";
import type { ModelPickerConnections } from "../shared/ModelPicker/pickerConnections";
import {
  displayPayerLabel,
  groupComposerModelSuggestions,
  isRedundantSoloAccountLabel,
  modelMakerLogoProps,
  shortPayerHandle,
  suggestionBadge,
  type ComposerModelSuggestion,
  type GroupedComposerModelRow,
} from "./composerModelChip";
import { formatCrossMachineTooltip } from "../../hooks/useCrossMachineModelAvailability";
import {
  classifySlashCommand,
  scoreSlashCommand,
  slashCommandSectionKey,
  type ClassifiableSlashCommand,
} from "../../../shared/slashCommandSections";
import { composerAtFileRankFields } from "../../../shared/composerAtMenuRanking";
import type { ChatMentionKind, ChatMentionSuggestion } from "../../../shared/types/chatMentions";
import { cn } from "../ui/cn";
import { MenuSettingsFooter } from "../ui/MenuSettingsFooter";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { prStateTone } from "../../../shared/prChatScope";
import { ModelRowLogo, ProviderLogo } from "../shared/ProviderLogos";
import type { PrChecksStatus, PrSummary } from "../../../shared/types";
import { fixedFrameOf, fixedPoint, fixedViewport } from "../../lib/webZoom";
import { ipcErrorMessage } from "../../lib/format";
import { BRAND } from "../../../shared/brand";
import { normalizeBotLook } from "../../../shared/botRegistry";
import { BotAvatar } from "../bots/avatar/BotAvatar";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ChatCommandMenuItem =
  | { type: "file"; path: string; isDirectory?: boolean }
  | { type: "command"; name: string }
  | { type: "mention"; mention: ChatMentionSuggestion }
  | { type: "pr"; pr: ComposerPrSuggestion }
  | { type: "model"; model: ComposerModelSuggestion }
  | { type: "model-group"; group: GroupedComposerModelRow }
  | { type: "cloud" }
  | { type: "more"; sectionKey: string; count: number; label: string };

/** One row in the `#` pull-request menu. */
export type ComposerPrSuggestion = {
  number: number;
  title: string;
  state: PrSummary["state"];
  url: string;
  repo?: string;
};

export type ChatCommandMenuHandle = {
  moveUp(): void;
  moveDown(): void;
  /** Cycle the active source/account on a highlighted multi-option model row. */
  cycleRight?(): boolean;
  cycleLeft?(): boolean;
  /** True if the menu consumed the key, including recovery from a stale choice. */
  selectCurrent(): boolean;
};

type SlashCommand = ClassifiableSlashCommand & { source?: "sdk" | "local" };

type AtFilterKey = "all" | "model" | "file" | ChatMentionKind;

type ChatCommandMenuProps = {
  /** The current trigger character and query. */
  trigger: ComposerTrigger | null;
  /** Available slash commands. */
  slashCommands: SlashCommand[];
  /** File search callback. Only invoked on explicit `@file ` prefix or Files tab. */
  onFileSearch?: (query: string) => Promise<Array<{ path: string; isDirectory?: boolean }>>;
  /** Entity mention search (chats / lanes / machines / scouts / etc.). */
  onMentionSearch?: (query: string) => Promise<ChatMentionSuggestion[]>;
  /** Pull-request search for the `#` trigger. */
  onPrSearch?: (query: string) => Promise<ComposerPrSuggestion[]>;
  /** Models (ready here, on other connected DAEX machines, or sign-in needed). */
  modelOptions?: ComposerModelSuggestion[];
  /** This machine's model list is being read; the @ menu says so in a quiet row. */
  modelsLoading?: boolean;
  /** Present after a failed preferences read. Retry at most once per @ menu. */
  retryConnections?: () => void;
  machineRead?: ModelPickerConnections["machineRead"];
  supportsConnectionRoutes?: ModelPickerConnections["supportsConnectionRoutes"];
  /** Why the model list may lack some of the computer's models; the @ menu says it in a quiet row. */
  modelsPartialNote?: string | null;
  /** Model ids picked recently, newest first; matching ones lead the Models section. */
  recentModelIds?: readonly string[];
  /** Present when DAEX Cloud is available: adds one `DAEX Cloud` row to Machines that inserts a segmented `@cloud:` chip. */
  cloudOption?: { subtitle: string } | null;
  /** Opens the full Model Picker directly in tag mode from the `@` / `@@` menu footer. */
  onBrowseAllModels?: (query?: string) => void;
  /** Anchor position in viewport coordinates. */
  anchor: { top: number; left: number; bottom?: number } | null;
  /** Called when user selects an item. */
  onSelect: (item: ChatCommandMenuItem) => void;
  /** Called when menu should close. */
  onClose: () => void;
  /** Called once when a non-empty @ query settles with nothing to show. */
  onNoMatches?: (trigger: ComposerTrigger) => void;
};

type FileResult = { path: string; isDirectory?: boolean };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Split a file path into dirname and basename for display. */
function splitPath(filePath: string): { dir: string; base: string } {
  const fields = composerAtFileRankFields(filePath);
  return { dir: fields.subtitle, base: fields.title };
}

/** Weaker than any real hit so an index-returned file is never dropped. */
const UNMATCHED_FILE_SCORE = 50;

/** Section accents: one colour per group, on the header icon and label. */
const SECTION_ACCENT: Record<string, string> = {
  models: "text-violet-300/80",
  chats: "text-sky-300/80",
  lanes: "text-emerald-300/80",
  files: "text-amber-300/80",
  terminals: "text-cyan-300/80",
  commands: "text-violet-300/80",
  skills: "text-emerald-300/80",
  mcp: "text-teal-300/80",
  persons: "text-rose-300/80",
  bots: "text-orange-300/80",
  machines: "text-sky-300/80",
  prs: "text-amber-300/80",
};

/** High-signal entity kinds included in bare `@` / `All` view. */
const HIGH_SIGNAL_MENTION_KINDS: readonly ChatMentionKind[] = ["chat", "lane", "machine", "bot"];
const HIGH_SIGNAL_SET = new Set<ChatMentionKind>(HIGH_SIGNAL_MENTION_KINDS);

/** Parse explicit `@file`, `@model`, or entity-kind prefix (`@term`, `@mcp`, `@person`, `@pr`, …). */
function parseAtPrefixFilter(query: string): { kind: Exclude<AtFilterKey, "all"> | null; rest: string } {
  const trimmed = query.trimStart();
  const fileMatch = /^files?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (fileMatch) return { kind: "file", rest: (fileMatch[1] ?? "").trim() };
  const modelMatch = /^models?(?:[:\s]+([\s\S]*))?$/i.exec(trimmed);
  if (modelMatch) return { kind: "model", rest: (modelMatch[1] ?? "").trim() };
  const entity = parseChatMentionKindFilter(query);
  if (entity.kind) return { kind: entity.kind, rest: entity.rest };
  return { kind: null, rest: query.trim() };
}

/** Strict contiguous / word-prefix matcher for model fields (zero scattered subsequence noise). */
function matchContiguousText(field: string, queryLower: string, queryWords: readonly string[]): { score: number; prefixLen: number } | null {
  const value = field.trim().toLowerCase();
  if (!value) return null;
  if (value === queryLower) return { score: 0, prefixLen: value.length };
  const words = value.split(/[\s/._-]+/).filter(Boolean);
  if (queryWords.length > 0 && queryWords.every((qw) => words.some((w) => w.startsWith(qw)))) {
    const leadingPrefix = value.startsWith(queryLower) ? queryLower.length : 0;
    return { score: 1, prefixLen: leadingPrefix };
  }
  if (queryLower.length >= 2 && value.includes(queryLower)) {
    return { score: 2, prefixLen: value.startsWith(queryLower) ? queryLower.length : 0 };
  }
  return null;
}

/** Rank grouped `(Model × Harness)` rows:
 * - Empty query: Ready here -> Other connected machine(s) -> Sign-in needed (recents first).
 * - Non-empty query: Best contiguous/word-prefix match FIRST, then availability, then recency. */
function rankGroupedModelRows(
  groups: readonly GroupedComposerModelRow[],
  rawQuery: string,
  options: { recentModelIds?: readonly string[]; includeNotSignedInOnEmpty?: boolean },
): Array<{ group: GroupedComposerModelRow; score: number }> {
  const query = rawQuery.trim();
  const lowered = query.toLowerCase();
  const queryWords = lowered.split(/[\s/._-]+/).filter(Boolean);
  const recentRank = new Map<string, number>();
  options.recentModelIds?.forEach((id, idx) => {
    if (!recentRank.has(id)) recentRank.set(id, idx);
  });

  const availabilityRank = (availability: GroupedComposerModelRow["availability"]): number =>
    availability === "ready" ? 0 : availability === "other-machine" ? 1 : 2;

  const scored: Array<{
    group: GroupedComposerModelRow;
    avail: number;
    matchScore: number;
    recent: number;
    titlePrefixLen: number;
  }> = [];

  for (const group of groups) {
    const avail = availabilityRank(group.availability);
    // Keep bare `@` fast and high-signal: omit not-signed-in models until the user types a query
    // (or explicitly browses `@@` / Models tab).
    if (!lowered && avail === 2 && !options.includeNotSignedInOnEmpty) continue;

    const recent = recentRank.get(group.canonicalModelId) ?? recentRank.size;

    if (!lowered) {
      scored.push({
        group,
        avail,
        matchScore: avail === 0 ? 0 : avail === 1 ? 2 : 4,
        recent,
        titlePrefixLen: 0,
      });
      continue;
    }

    const titleHit = matchContiguousText(group.title, lowered, queryWords);
    const idHit = !titleHit && !isMentionConnection(group.canonicalModelId)
      ? matchContiguousText(group.canonicalModelId, lowered, queryWords)
      : null;

    let hit: { score: number; prefixLen: number } | null = titleHit
      ?? (idHit ? { score: idHit.score + 0.5, prefixLen: idHit.prefixLen } : null);

    if (!hit) {
      const harnessLabel = modelMentionHarnessLabel(group.harness);
      const optionTerms = group.allOptions
        .flatMap((o) => [o.sourceLabel, o.connectionLabel, ...(o.otherMachines?.map((m) => m.name) ?? [])])
        .filter(Boolean)
        .join(" ");
      const subtitleHit = matchContiguousText(`${harnessLabel} ${optionTerms}`, lowered, queryWords);
      // Subtitle hits (e.g. `@@opencode`, `@@openrouter`, `@@mac`) require 2+ chars (or exact word prefix on harness)
      // and rank strictly below any model title or ID match.
      if (subtitleHit && (lowered.length >= 2 || (subtitleHit.score <= 1 && harnessLabel.toLowerCase().startsWith(lowered)))) {
        hit = { score: subtitleHit.score + 4, prefixLen: 0 };
      }
    }

    if (!hit) continue;

    scored.push({
      group,
      avail,
      matchScore: hit.score,
      recent,
      titlePrefixLen: hit.prefixLen,
    });
  }

  scored.sort((a, b) => {
    if (lowered) {
      // Non-empty query: best match FIRST (so `@@opus` ranks Claude Opus #1 even if on another machine),
      // then Ready -> Other machine -> Sign in, then recents.
      if (a.matchScore !== b.matchScore) return a.matchScore - b.matchScore;
      if (a.avail !== b.avail) return a.avail - b.avail;
    } else {
      // Empty query: Ready -> Other machine -> Sign in first.
      if (a.avail !== b.avail) return a.avail - b.avail;
      if (a.matchScore !== b.matchScore) return a.matchScore - b.matchScore;
    }
    if (a.recent !== b.recent) return a.recent - b.recent;
    if (a.titlePrefixLen !== b.titlePrefixLen) return b.titlePrefixLen - a.titlePrefixLen;
    const byTitle = a.group.title.localeCompare(b.group.title);
    if (byTitle !== 0) return byTitle;
    return a.group.groupKey.localeCompare(b.group.groupKey);
  });

  // Convert to unified section score so exact/prefix model matches lead `@` search.
  return scored.map((entry) => ({
    group: entry.group,
    score: lowered ? entry.matchScore : entry.matchScore + entry.avail * 3,
  }));
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FILE_RESULTS = 16;
const MAX_SLASH_RESULTS = 60;
const MENU_WIDTH = 500;
/** The menu grows to this share of the window before it scrolls. */
const MENU_MAX_HEIGHT_RATIO = 0.62;
const MENU_MAX_HEIGHT_CAP = 640;
const SECTION_DEFAULT_LIMIT = 3;
/** The section holding the overall best match (and Models) shows this many rows. */
const SECTION_BEST_LIMIT = 6;
const VIEWPORT_GUTTER = 8;
const MENU_GAP = 8;
const DEBOUNCE_MS = 40;
const QUERY_CACHE_MAX = 40;

// ---------------------------------------------------------------------------
// Async suggestion source (short debounce, provider-scoped cache, stale guard)
// ---------------------------------------------------------------------------

type SuggestionSource<T> = ((query: string) => Promise<T[]>) | undefined;
type SuggestionState<T> = { search: SuggestionSource<T>; query: string | null; results: T[]; error: string | null };

function useDebouncedSuggestions<T>(
  enabled: boolean,
  query: string,
  search: SuggestionSource<T>,
  max: number,
  cacheKey: string | null,
): { results: T[]; loading: boolean; error: string | null } {
  const [state, setState] = useState<SuggestionState<T>>({ search: undefined, query: null, results: [], error: null });
  const [loading, setLoading] = useState(false);
  const cacheRef = useRef<{ search: SuggestionSource<T>; map: Map<string, T[]> }>({
    search: undefined,
    map: new Map(),
  });
  const seqRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (cacheKey == null) {
      cacheRef.current.map.clear();
      seqRef.current += 1;
    }
  }, [cacheKey]);

  useEffect(() => {
    if (!enabled || !search) {
      seqRef.current += 1;
      setState({ search, query, results: [], error: null });
      setLoading(false);
      return;
    }

    if (cacheRef.current.search !== search) {
      cacheRef.current = { search, map: new Map() };
    }
    const cached = cacheRef.current.map.get(query);
    if (cached) {
      setState({ search, query, results: cached.slice(0, max), error: null });
      setLoading(false);
    } else {
      setState({ search, query, results: [], error: null });
      setLoading(true);
    }

    const seq = ++seqRef.current;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      try {
        const results = await search(query);
        if (seqRef.current !== seq) return;
        const { map } = cacheRef.current;
        map.delete(query);
        map.set(query, results);
        if (map.size > QUERY_CACHE_MAX) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
        setState({ search, query, results: results.slice(0, max), error: null });
      } catch (error) {
        if (seqRef.current === seq && !cached) {
          setState({ search, query, results: [], error: ipcErrorMessage(error) || `${BRAND.NAME} couldn't search right now. Try again.` });
        }
      } finally {
        if (seqRef.current === seq) setLoading(false);
      }
    }, cached ? 0 : DEBOUNCE_MS);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [enabled, query, search, max, cacheKey]);

  const stale = enabled && Boolean(search) && (state.search !== search || state.query !== query);
  return { results: stale ? [] : state.results, loading: loading || stale, error: stale ? null : state.error };
}

const MENTION_SECTION_ICON: Record<ChatMentionKind, PhosphorIcon> = {
  chat: ChatCircleDots,
  lane: GitBranch,
  terminal: TerminalIcon,
  pr: GitPullRequest,
  machine: Desktop,
  mcp: GearSix,
  person: User,
  bot: BotsFrontFaceIcon,
};

const MENTION_SECTION_LABEL: Record<ChatMentionKind, string> = {
  chat: "Chats",
  lane: "Lanes",
  terminal: "Terminals",
  pr: "Pull requests",
  machine: "Machines",
  mcp: "MCP servers",
  person: "People",
  bot: BRAND.BOTS_TAB_LABEL,
};

const AT_FILTER_LABELS: Record<AtFilterKey, string> = {
  all: "All",
  model: "Models",
  chat: "Chats",
  lane: "Lanes",
  machine: "Machines",
  bot: BRAND.BOTS_TAB_LABEL,
  file: "Files",
  terminal: "Terminals",
  mcp: "MCP",
  person: "People",
  pr: "PRs",
};

/** Default `@` section order: Models lead, then high-signal entities. */
const AT_SECTION_ORDER = ["models", "chats", "lanes", "machines", "bots", "files", "terminals", "prs", "persons", "mcp"];

function prChecksGlyph(checks: PrChecksStatus): { glyph: string; className: string; label: string } | null {
  switch (checks) {
    case "passing": return { glyph: "✓", className: "text-emerald-400/80", label: "Checks passing" };
    case "pending": return { glyph: "…", className: "text-amber-400/80", label: "Checks pending" };
    case "failing": return { glyph: "✕", className: "text-red-400/80", label: "Checks failing" };
    default: return null;
  }
}

type MenuRowEntry = { item: ChatCommandMenuItem; index: number };

type MenuSection = {
  key: string;
  label: string;
  Icon: PhosphorIcon;
  accent: string;
  rows: MenuRowEntry[];
};

type RawSection = {
  key: string;
  label: string;
  Icon: PhosphorIcon;
  accent: string;
  rows: Array<{ item: ChatCommandMenuItem; score: number }>;
  moreLabel: string;
};

function layoutSections(
  raw: RawSection[],
  options: {
    bestKey: string | null;
    bestFirst: boolean;
    fixedOrder: string[];
    expanded: Set<string>;
    singleFilter: boolean;
  },
): MenuSection[] {
  const present = raw.filter((section) => section.rows.length > 0);
  if (!present.length) return [];
  const order = new Map(options.fixedOrder.map((key, index) => [key, index]));
  const ordered = [...present].sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99));
  if (options.bestFirst && options.bestKey) {
    const best = ordered.find((section) => section.key === options.bestKey);
    if (best) {
      const rest = ordered.filter((section) => section !== best);
      rest.unshift(best);
      ordered.length = 0;
      ordered.push(...rest);
    }
  }
  let nextIndex = 0;
  return ordered.map((section) => {
    const limit = options.expanded.has(section.key) || options.singleFilter
      ? Number.POSITIVE_INFINITY
      : section.key === "models" || section.key === options.bestKey
        ? SECTION_BEST_LIMIT
        : SECTION_DEFAULT_LIMIT;
    const taken = section.rows.slice(0, limit);
    const rows: MenuRowEntry[] = taken.map((row) => ({ item: row.item, index: nextIndex++ }));
    const remaining = section.rows.length - taken.length;
    if (remaining > 0) {
      rows.push({
        item: { type: "more", sectionKey: section.key, count: remaining, label: section.moreLabel },
        index: nextIndex++,
      });
    }
    return { key: section.key, label: section.label, Icon: section.Icon, accent: section.accent, rows };
  });
}

function lowestScore(sections: RawSection[]): string | null {
  let bestKey: string | null = null;
  let best = Number.POSITIVE_INFINITY;
  for (const section of sections) {
    const score = section.rows[0]?.score;
    if (score === undefined) continue;
    if (score < best) {
      best = score;
      bestKey = section.key;
    }
  }
  return bestKey;
}

function MenuRow({
  index,
  selected,
  label,
  onHover,
  onSelect,
  children,
}: {
  index: number;
  selected: boolean;
  label?: string;
  onHover: (index: number) => void;
  onSelect: (index: number) => void;
  children: React.ReactNode;
}) {
  return (
    <div
      data-active={selected}
      data-menu-index={index}
      role="option"
      aria-selected={selected}
      aria-label={label}
      title={label}
      className={cn(
        "ade-chat-drawer-row mx-1 flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[11px]",
        selected ? "text-fg/88" : "text-fg/60",
      )}
      onMouseMove={selected ? undefined : () => onHover(index)}
      onClick={() => onSelect(index)}
    >
      {children}
    </div>
  );
}

/** Inline interactive Source / Account dropdowns inside one `(Model × Harness)` row. */
function GroupedModelMenuRow({
  group,
  selectedOption,
  index,
  isSelected,
  privateMode,
  onHover,
  onSelectRow,
  onChangeOption,
}: {
  group: GroupedComposerModelRow;
  selectedOption: ComposerModelSuggestion;
  index: number;
  isSelected: boolean;
  privateMode: boolean;
  onHover: (index: number) => void;
  onSelectRow: (index: number) => void;
  onChangeOption: (groupKey: string, option: ComposerModelSuggestion) => void;
}) {
  const activeSource = group.sources.find((s) =>
    s.options.some((o) => o.modelId === selectedOption.modelId),
  ) ?? group.sources[0]!;
  const hasMultipleSources = group.sources.length > 1;
  const hasMultipleAccounts = activeSource.options.length > 1;
  const isReady = group.availability === "ready";
  const badge = suggestionBadge(selectedOption);
  const harnessLabel = modelMentionHarnessLabel(group.harness);
  const redundantSolo = isRedundantSoloAccountLabel(
    selectedOption,
    activeSource.options.length,
    group.sources.length,
  );
  const accountHandle = privateMode && (selectedOption.sourceKind === "key" || selectedOption.sourceKind === "api")
    ? activeSource.sourceLabel
    : shortPayerHandle(
        selectedOption.connectionLabel,
        privateMode,
        selectedOption.sourceKind,
      );
  const showSoloAccountText = isReady
    && !hasMultipleAccounts
    && !redundantSolo
    && Boolean(accountHandle)
    && !(hasMultipleSources && accountHandle?.toLowerCase() === activeSource.sourceLabel.toLowerCase());
  const tail = privateMode ? undefined : selectedOption.maskedKeyTail;
  const machineTooltip = group.availability === "other-machine"
    ? formatCrossMachineTooltip(group.otherMachines ?? [])
    : null;
  const rowAriaLabel = [
    group.title,
    isReady && !redundantSolo ? displayPayerLabel(selectedOption.connectionLabel, privateMode, selectedOption.sourceKind) : null,
    tail,
    machineTooltip,
    harnessLabel,
    badge?.text,
  ].filter(Boolean).join(" · ");

  const labelClass = isSelected ? "text-violet-200/95 font-medium" : "text-fg/80 font-medium";
  const logoProps = modelMakerLogoProps({
    modelFamily: group.modelFamily,
    cliCommand: group.cliCommand,
    modelId: group.canonicalModelId,
    providerModelId: group.providerModelId,
    openCodeProviderId: group.openCodeProviderId,
    title: group.title,
  });

  return (
    <MenuRow
      index={index}
      selected={isSelected}
      label={rowAriaLabel}
      onHover={onHover}
      onSelect={onSelectRow}
    >
      <ModelRowLogo
        {...logoProps}
        size={14}
        className="shrink-0"
      />

      {/* Model name */}
      <span className={cn("min-w-0 shrink truncate", labelClass)}>{group.title}</span>

      {/* Interactive Source & Account selectors (when ready and non-redundant) */}
      {isReady ? (
        <span
          className="flex min-w-0 shrink items-center gap-1"
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {hasMultipleSources ? (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger
                type="button"
                data-at-model-source-trigger={group.groupKey}
                aria-label={`Choose source for ${group.title} (current: ${activeSource.sourceLabel})`}
                onKeyDown={(e) => e.stopPropagation()}
                className="inline-flex h-5 max-w-[104px] shrink-0 items-center gap-1 rounded border border-fg/[0.10] bg-fg/[0.04] px-1.5 text-[10px] font-medium text-fg/75 transition-colors hover:border-fg/[0.18] hover:bg-fg/[0.08] hover:text-fg"
              >
                <span className="truncate">{activeSource.sourceLabel}</span>
                <CaretDown size={8} weight="bold" className="shrink-0 text-fg/45" aria-hidden />
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="start"
                  sideOffset={4}
                  collisionPadding={8}
                  className={MENU_CONTENT_CLASS}
                  style={{ zIndex: Z_LAYERS.contextMenu }}
                  onCloseAutoFocus={(e) => e.preventDefault()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <DropdownMenu.RadioGroup
                    value={activeSource.sourceId}
                    onValueChange={(nextSourceId) => {
                      const nextSource = group.sources.find((s) => s.sourceId === nextSourceId);
                      const nextOpt = nextSource?.options[0];
                      if (nextOpt) onChangeOption(group.groupKey, nextOpt);
                    }}
                  >
                    {group.sources.map((src) => (
                      <DropdownMenu.RadioItem
                        key={src.sourceId}
                        value={src.sourceId}
                        className={MENU_ITEM_CLASS}
                      >
                        {src.sourceKind === "account"
                          ? <UserCircle size={12} weight="duotone" className="shrink-0 text-fg/55" aria-hidden />
                          : <Key size={12} weight="duotone" className="shrink-0 text-fg/55" aria-hidden />}
                        <span className="min-w-0 flex-1 truncate">{src.sourceLabel}</span>
                        <DropdownMenu.ItemIndicator className="shrink-0">
                          <Check size={11} weight="bold" aria-hidden />
                        </DropdownMenu.ItemIndicator>
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : null}

          {hasMultipleAccounts ? (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger
                type="button"
                data-at-model-account-trigger={group.groupKey}
                aria-label={`Choose account or key for ${group.title}`}
                onKeyDown={(e) => e.stopPropagation()}
                className="inline-flex h-5 max-w-[128px] shrink items-center gap-1 rounded border border-fg/[0.10] bg-fg/[0.04] px-1.5 text-[10px] font-medium text-fg/80 transition-colors hover:border-fg/[0.18] hover:bg-fg/[0.08] hover:text-fg"
              >
                <span className="truncate">
                  {accountHandle ?? activeSource.sourceLabel}
                </span>
                <CaretDown size={8} weight="bold" className="shrink-0 text-fg/45" aria-hidden />
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="start"
                  sideOffset={4}
                  collisionPadding={8}
                  className={MENU_CONTENT_CLASS}
                  style={{ zIndex: Z_LAYERS.contextMenu }}
                  onCloseAutoFocus={(e) => e.preventDefault()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <DropdownMenu.RadioGroup
                    value={selectedOption.modelId}
                    onValueChange={(nextModelId) => {
                      const nextOpt = activeSource.options.find((o) => o.modelId === nextModelId);
                      if (nextOpt) onChangeOption(group.groupKey, nextOpt);
                    }}
                  >
                    {activeSource.options.map((opt) => {
                      const optLabel = privateMode && (opt.sourceKind === "key" || opt.sourceKind === "api")
                        ? activeSource.sourceLabel
                        : (displayPayerLabel(opt.connectionLabel, privateMode, opt.sourceKind)
                          ?? activeSource.sourceLabel);
                      const optTail = privateMode ? undefined : opt.maskedKeyTail;
                      return (
                        <DropdownMenu.RadioItem
                          key={opt.modelId}
                          value={opt.modelId}
                          className={MENU_ITEM_CLASS}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-1">
                            <span className="truncate">
                              {optLabel}
                            </span>
                            {optTail ? (
                              <span data-streamer-private="" className="shrink-0 text-[10px] tabular-nums text-fg/50">
                                · {optTail}
                              </span>
                            ) : null}
                          </span>
                          <DropdownMenu.ItemIndicator className="shrink-0">
                            <Check size={11} weight="bold" aria-hidden />
                          </DropdownMenu.ItemIndicator>
                        </DropdownMenu.RadioItem>
                      );
                    })}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          ) : showSoloAccountText ? (
            <span className="max-w-[120px] truncate text-[10px] text-fg/50">
              {accountHandle}
              {tail ? <span data-streamer-private="" className="ml-1 tabular-nums text-fg/40">{tail}</span> : null}
            </span>
          ) : null}
        </span>
      ) : null}

      {/* Right side: Harness label + subtle availability badge */}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        <span className="text-[10px] text-fg/45">{harnessLabel}</span>
        {badge ? (
          <span
            title={machineTooltip ?? undefined}
            className={cn(
              "inline-flex max-w-[140px] shrink-0 items-center gap-0.5 truncate rounded px-1.5 py-px text-[9.5px] font-medium leading-tight",
              badge.tone === "api" && "bg-fg/[0.07] text-fg/65",
              badge.tone === "machine" && "bg-sky-500/15 text-sky-200/85",
              badge.tone === "signin" && "border border-amber-400/30 bg-amber-500/[0.08] text-amber-200/80",
            )}
          >
            {badge.tone === "machine" ? <Desktop size={9} aria-hidden className="shrink-0" /> : null}
            <span className="truncate">{badge.text}</span>
          </span>
        ) : null}
      </span>
    </MenuRow>
  );
}

function getViewportMenuStyle(anchor: NonNullable<ChatCommandMenuProps["anchor"]>): CSSProperties {
  const frame = fixedFrameOf(null);
  const viewport = fixedViewport(frame);
  const viewportWidth = viewport.width;
  const viewportHeight = viewport.height;
  const width = Math.max(300, Math.min(MENU_WIDTH, viewportWidth - VIEWPORT_GUTTER * 2));
  const maxHeight = Math.max(220, Math.min(MENU_MAX_HEIGHT_CAP, viewportHeight * MENU_MAX_HEIGHT_RATIO));
  const maxLeft = Math.max(VIEWPORT_GUTTER, viewportWidth - width - VIEWPORT_GUTTER);
  const anchorLeft = fixedPoint(frame, anchor.left, anchor.top).left;
  const anchorTop = fixedPoint(frame, anchor.left, anchor.top).top;
  const left = Math.min(Math.max(VIEWPORT_GUTTER, anchorLeft), maxLeft);
  const anchorBottom = fixedPoint(frame, anchor.left, typeof anchor.bottom === "number" ? anchor.bottom : anchor.top).top;
  const roomAbove = Math.max(0, anchorTop - VIEWPORT_GUTTER);
  const roomBelow = Math.max(0, viewportHeight - anchorBottom - VIEWPORT_GUTTER);

  if (roomAbove >= maxHeight || roomAbove >= roomBelow) {
    return {
      left,
      width,
      bottom: Math.max(VIEWPORT_GUTTER, viewportHeight - anchorTop + MENU_GAP),
      maxHeight: Math.max(160, Math.min(maxHeight, roomAbove - MENU_GAP)),
    };
  }

  return {
    left,
    width,
    top: Math.min(viewportHeight - VIEWPORT_GUTTER, anchorBottom + MENU_GAP),
    maxHeight: Math.max(160, Math.min(maxHeight, roomBelow - MENU_GAP)),
  };
}

export const ChatCommandMenu = forwardRef<ChatCommandMenuHandle, ChatCommandMenuProps>(
  function ChatCommandMenu(
    {
      trigger,
      slashCommands,
      onFileSearch,
      onMentionSearch,
      onPrSearch,
      modelOptions,
      modelsLoading = false,
      modelsPartialNote = null,
      retryConnections,
      machineRead,
      supportsConnectionRoutes,
      recentModelIds,
      cloudOption = null,
      onBrowseAllModels,
      anchor,
      onSelect,
      onClose,
      onNoMatches,
    },
    ref,
  ) {
    const [highlight, setHighlight] = useState<number | string>(0);
    const [expandedSections, setExpandedSections] = useState<Set<string>>(() => new Set());
    const [manualAtFilter, setManualAtFilter] = useState<AtFilterKey>("all");
    const [rowSelectionByGroup, setRowSelectionByGroup] = useState<Record<string, string>>({});
    const listRef = useRef<HTMLDivElement | null>(null);

    const triggerType = trigger?.type ?? null;
    const triggerQuery = trigger?.query ?? "";
    const atActive = triggerType === "at";
    const isModelsOnlyTrigger = atActive && Boolean(trigger?.modelsOnly);
    const privateMode = useStreamerMode();

    // Reset manual tab & per-row choices whenever the menu closes.
    useEffect(() => {
      if (!atActive) {
        setManualAtFilter("all");
        setRowSelectionByGroup({});
      }
    }, [atActive]);

    // ---- `/` ranking ----
    const rankedCommands = useMemo(() => {
      if (!trigger || trigger.type !== "slash") return [];
      const scored = slashCommands
        .map((command) => ({ command, score: scoreSlashCommand(command, trigger.query) }))
        .filter((row): row is { command: SlashCommand; score: number } => row.score !== null);
      const best = scored.reduce<number | null>((min, row) => (min === null || row.score < min ? row.score : min), null);
      const keepScattered = best !== null && best >= 3;
      const kept = scored.filter((row) => keepScattered || row.score < 3);
      kept.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return a.command.name < b.command.name ? -1 : a.command.name > b.command.name ? 1 : 0;
      });
      return kept.slice(0, MAX_SLASH_RESULTS);
    }, [trigger, slashCommands]);

    // ---- `@` / `@@` prefix filter + manual filter pill ----
    const atQuery = atActive ? triggerQuery.trim() : "";
    const prefixFilter = useMemo(
      () => (atActive && !isModelsOnlyTrigger ? parseAtPrefixFilter(triggerQuery) : { kind: null, rest: "" }),
      [atActive, isModelsOnlyTrigger, triggerQuery],
    );
    const effectiveFilter: AtFilterKey = isModelsOnlyTrigger
      ? "model"
      : (prefixFilter.kind ?? manualAtFilter);
    const atSearchQuery = isModelsOnlyTrigger
      ? atQuery
      : (prefixFilter.kind ? prefixFilter.rest : atQuery);

    const retriedConnections = useRef(false);
    useEffect(() => {
      if (!atActive) retriedConnections.current = false;
      else if (retryConnections && !retriedConnections.current) {
        retriedConnections.current = true;
        retryConnections();
      }
    }, [atActive, retryConnections]);
    const retryMachineOnOpen = useLatestCallback(() => {
      if (machineRead?.status === "partial") machineRead.retry();
    });
    useEffect(() => {
      if (atActive) retryMachineOnOpen();
    }, [atActive, retryMachineOnOpen]);

    // Files ONLY search on explicit `@file ` prefix OR when the user clicked the Files tab (never in `@@`).
    const fileSearchEnabled = atActive && !isModelsOnlyTrigger && effectiveFilter === "file";
    const fileQuery = fileSearchEnabled ? composerFileSearchQuery(atSearchQuery) : "";
    const { results: fileResults, loading: fileLoading, error: fileError } = useDebouncedSuggestions<FileResult>(
      fileSearchEnabled,
      fileQuery,
      onFileSearch,
      MAX_FILE_RESULTS,
      triggerType,
    );

    // Entity mentions skip search entirely in `@@` mode or when filtered strictly to Models or Files.
    const mentionSearchEnabled = atActive && !isModelsOnlyTrigger && effectiveFilter !== "model" && effectiveFilter !== "file";
    const mentionQuery = effectiveFilter !== "all" && effectiveFilter !== "model" && effectiveFilter !== "file" && !prefixFilter.kind
      ? `${effectiveFilter} ${atSearchQuery}`.trim()
      : atQuery;
    const { results: mentionResults, loading: mentionLoading } =
      useDebouncedSuggestions<ChatMentionSuggestion>(
        mentionSearchEnabled,
        mentionQuery,
        onMentionSearch,
        CHAT_MENTION_MAX_PER_KIND * CHAT_MENTION_KINDS.length,
        triggerType,
      );

    // ---- `#` source: pull requests in this project ----
    const hashActive = triggerType === "hash";
    const hashQuery = hashActive ? triggerQuery.trim() : "";
    const { results: prResults, loading: prLoading } = useDebouncedSuggestions<ComposerPrSuggestion>(
      hashActive,
      hashQuery,
      onPrSearch,
      MAX_FILE_RESULTS,
      triggerType,
    );

    // ---- Group model suggestions into 1 clean row per `(Model × Harness)` ----
    const groupedModels = useMemo(
      () => (atActive ? groupComposerModelSuggestions(modelOptions ?? []) : []),
      [atActive, modelOptions],
    );

    const resolveGroupOption = useCallback((group: GroupedComposerModelRow): ComposerModelSuggestion => {
      const pickedId = rowSelectionByGroup[group.groupKey];
      if (pickedId) {
        const found = group.allOptions.find((o) => o.modelId === pickedId);
        if (found) return found;
      }
      return group.defaultOption;
    }, [rowSelectionByGroup]);

    const handleGroupOptionChange = useCallback((groupKey: string, option: ComposerModelSuggestion) => {
      setRowSelectionByGroup((current) => ({ ...current, [groupKey]: option.modelId }));
      // Keep the row highlighted on the newly picked connection so Enter inserts
      // it cleanly instead of treating the changed bound token as stale.
      if (isBoundMentionConnection(option.modelId)) {
        setHighlight(`${groupKey}::${option.modelId}`);
      }
    }, []);

    // ---- Description lookup for commands ----
    const commandMap = useMemo(() => {
      const map = new Map<string, SlashCommand>();
      for (const cmd of slashCommands) map.set(cmd.name, cmd);
      return map;
    }, [slashCommands]);

    // ---- Raw sections (ranked, uncapped) ----
    const rawSections = useMemo((): { sections: RawSection[]; bestFirst: boolean; fixedOrder: string[] } => {
      if (!trigger) return { sections: [], bestFirst: false, fixedOrder: [] };

      if (trigger.type === "hash") {
        if (!prResults.length) return { sections: [], bestFirst: false, fixedOrder: ["prs"] };
        return {
          bestFirst: false,
          fixedOrder: ["prs"],
          sections: [{
            key: "prs",
            label: "Pull requests",
            Icon: MagnifyingGlass,
            accent: SECTION_ACCENT.files,
            moreLabel: "pull requests",
            rows: prResults.map((pr) => ({ item: { type: "pr" as const, pr }, score: 0 })),
          }],
        };
      }

      if (trigger.type === "slash") {
        const bySection = new Map<string, { label: string; Icon: PhosphorIcon; accent: string; rows: Array<{ item: ChatCommandMenuItem; score: number }>; moreLabel: string }>();
        for (const { command, score } of rankedCommands) {
          const key = slashCommandSectionKey(command);
          const classification = classifySlashCommand(command);
          const sectionKey = key === "mcp" && classification.server ? `mcp:${classification.server}` : key;
          const label = key === "commands"
            ? "Commands"
            : key === "skills"
              ? "Skills"
              : classification.server ?? "MCP prompts";
          const Icon = key === "skills" ? Sparkle : key === "mcp" ? Globe : Command;
          const accent = SECTION_ACCENT[key] ?? SECTION_ACCENT.commands;
          const entry = bySection.get(sectionKey) ?? { label, Icon, accent, rows: [], moreLabel: key === "skills" ? "skills" : key === "mcp" ? "prompts" : "commands" };
          entry.rows.push({ item: { type: "command" as const, name: command.name }, score });
          bySection.set(sectionKey, entry);
        }
        const sections: RawSection[] = [...bySection.entries()].map(([key, value]) => ({ key, ...value }));
        return { sections, bestFirst: false, fixedOrder: ["commands", "skills", ...sections.filter((s) => s.key.startsWith("mcp:")).map((s) => s.key)] };
      }

      const sections: RawSection[] = [];

      // 1. Models (instant in-memory, leads bare `@` and `All` / `Models` views).
      if (effectiveFilter === "all" || effectiveFilter === "model") {
        const rankedModels = rankGroupedModelRows(groupedModels, atSearchQuery, {
          recentModelIds,
          includeNotSignedInOnEmpty: effectiveFilter === "model",
        });
        sections.push({
          key: "models",
          label: "Models",
          Icon: Sparkle,
          accent: SECTION_ACCENT.models,
          moreLabel: "models",
          rows: rankedModels.map((entry) => ({
            item: { type: "model-group" as const, group: entry.group },
            score: entry.score,
          })),
        });
      }

      // 2. Entity mentions: high-signal kinds on `all`, or the specifically requested kind.
      if (effectiveFilter !== "model" && effectiveFilter !== "file") {
        const kindsToShow: readonly ChatMentionKind[] = effectiveFilter === "all"
          ? HIGH_SIGNAL_MENTION_KINDS
          : [effectiveFilter];
        for (const kind of kindsToShow) {
          if (effectiveFilter === "all" && !HIGH_SIGNAL_SET.has(kind)) continue;
          const rows = mentionResults
            .filter((mention) => mention.kind === kind)
            .map((mention) => ({
              mention,
              match: scoreChatMentionCandidate({ title: mention.title, subtitle: mention.subtitle }, atSearchQuery),
            }))
            .filter((row): row is { mention: ChatMentionSuggestion; match: { score: number; titlePrefixLength: number } } => row.match !== null)
            .sort((a, b) => compareChatMentionRanks(
              { item: a.mention, score: a.match.score, titlePrefixLength: a.match.titlePrefixLength },
              { item: b.mention, score: b.match.score, titlePrefixLength: b.match.titlePrefixLength },
            ));
          const sectionRows: Array<{ item: ChatCommandMenuItem; score: number }> = rows.map((row) => ({
            item: { type: "mention" as const, mention: row.mention },
            score: row.match.score,
          }));
          if (kind === "machine" && cloudOption) {
            const cloudMatch = scoreChatMentionCandidate(
              { title: BRAND.CLOUD_NAME, subtitle: `cloud ${cloudOption.subtitle}` },
              atSearchQuery,
            );
            if (cloudMatch) {
              if (!atSearchQuery.trim()) {
                sectionRows.unshift({ item: { type: "cloud" as const }, score: cloudMatch.score });
              } else {
                sectionRows.push({ item: { type: "cloud" as const }, score: cloudMatch.score });
                sectionRows.sort((a, b) => a.score - b.score);
              }
            }
          }
          sections.push({
            key: `${kind}s`,
            label: MENTION_SECTION_LABEL[kind],
            Icon: MENTION_SECTION_ICON[kind],
            accent: SECTION_ACCENT[`${kind}s`] ?? SECTION_ACCENT.chats,
            moreLabel: MENTION_SECTION_LABEL[kind].toLowerCase(),
            rows: sectionRows,
          });
        }
      }

      // 3. Files: ONLY when explicitly requested via `@file ` prefix or Files tab.
      if (effectiveFilter === "file") {
        sections.push({
          key: "files",
          label: "Files",
          Icon: File,
          accent: SECTION_ACCENT.files,
          moreLabel: "files",
          rows: fileResults.map((file) => {
            const fields = composerAtFileRankFields(file.path);
            const match = scoreChatMentionCandidate({ title: file.path, subtitle: fields.title }, atSearchQuery)
              ?? { score: UNMATCHED_FILE_SCORE, titlePrefixLength: 0 };
            return {
              item: { type: "file" as const, path: file.path, ...(file.isDirectory ? { isDirectory: true as const } : {}) },
              score: match.score,
            };
          }).sort((a, b) => (a.score - b.score) || (a.item.type === "file" && b.item.type === "file" && a.item.path < b.item.path ? -1 : 1)),
        });
      }

      return {
        sections,
        // On bare `@` (empty query), keep fixed order so Models always lead cleanly.
        bestFirst: Boolean(atSearchQuery.trim()),
        fixedOrder: AT_SECTION_ORDER,
      };
    }, [trigger, rankedCommands, mentionResults, prResults, effectiveFilter, atSearchQuery, fileResults, groupedModels, recentModelIds, cloudOption]);

    const bestKey = useMemo(() => lowestScore(rawSections.sections), [rawSections]);

    const sections = useMemo((): MenuSection[] => layoutSections(rawSections.sections, {
      bestKey,
      bestFirst: rawSections.bestFirst,
      fixedOrder: rawSections.fixedOrder,
      expanded: expandedSections,
      singleFilter: effectiveFilter !== "all",
    }), [rawSections, bestKey, expandedSections, effectiveFilter]);

    const items: ChatCommandMenuItem[] = useMemo(
      () => sections.flatMap((section) => section.rows.map((row) => row.item)),
      [sections],
    );
    const showsMcp = sections.some((section) => section.key === "mcp" || section.key.startsWith("mcp:"));

    // Pin bound payer selection by token identity so an async refresh never accepts a different payer.
    const highlightKeyForItem = useCallback((item: ChatCommandMenuItem | undefined): string | null => {
      if (!item) return null;
      if (item.type === "model-group") {
        const opt = resolveGroupOption(item.group);
        return isBoundMentionConnection(opt.modelId) ? `${item.group.groupKey}::${opt.modelId}` : null;
      }
      if (item.type === "model" && isBoundMentionConnection(item.model.modelId)) {
        return item.model.modelId;
      }
      return null;
    }, [resolveGroupOption]);

    const index = typeof highlight === "number"
      ? Math.max(0, Math.min(highlight, items.length - 1))
      : items.findIndex((item) => highlightKeyForItem(item) === highlight);
    const candidate = items[index];
    const needsChoice = typeof highlight === "number" && highlightKeyForItem(candidate) !== null;
    const selectedIndex = needsChoice ? -1 : index;
    const selectedItem = items[selectedIndex];

    const setSelectedIndex = useCallback((nextIndex: number) => {
      const item = items[nextIndex];
      const key = highlightKeyForItem(item);
      setHighlight(key ?? nextIndex);
    }, [highlightKeyForItem, items]);

    const selectFirst = useLatestCallback(() => setSelectedIndex(0));
    useLayoutEffect(() => {
      selectFirst();
      setExpandedSections(new Set());
    }, [selectFirst, triggerQuery, triggerType, effectiveFilter]);

    // ---- Scroll selected item into view ----
    useEffect(() => {
      const container = listRef.current;
      if (!container) return;
      const el = container.querySelector<HTMLElement>(`[data-menu-index="${selectedIndex}"]`);
      if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    }, [selectedIndex, sections]);

    // ---- Selection & inline keyboard cycling ----
    const handleSelect = useCallback(
      (idx: number): boolean => {
        const item = items[idx];
        if (!item) return false;
        if (item.type === "more") {
          setExpandedSections((current) => {
            const next = new Set(current);
            next.add(item.sectionKey);
            return next;
          });
          return true;
        }
        if (item.type === "model-group") {
          const chosen = resolveGroupOption(item.group);
          onSelect({ type: "model", model: chosen });
          onClose();
          return true;
        }
        onSelect(item);
        onClose();
        return true;
      },
      [items, onClose, onSelect, resolveGroupOption],
    );

    const cycleGroupOption = useCallback((delta: 1 | -1): boolean => {
      if (selectedIndex < 0) return false;
      const item = items[selectedIndex];
      if (!item || item.type !== "model-group") return false;
      const { allOptions, groupKey } = item.group;
      if (allOptions.length <= 1) return false;
      const current = resolveGroupOption(item.group);
      const curIdx = Math.max(0, allOptions.findIndex((o) => o.modelId === current.modelId));
      const next = allOptions[(curIdx + delta + allOptions.length) % allOptions.length]!;
      setRowSelectionByGroup((prev) => ({ ...prev, [groupKey]: next.modelId }));
      if (isBoundMentionConnection(next.modelId)) {
        setHighlight(`${groupKey}::${next.modelId}`);
      }
      return true;
    }, [items, resolveGroupOption, selectedIndex]);

    useImperativeHandle(
      ref,
      () => ({
        moveUp() {
          if (!items.length) return;
          setSelectedIndex(selectedIndex <= 0 ? items.length - 1 : selectedIndex - 1);
        },
        moveDown() {
          if (!items.length) return;
          setSelectedIndex(selectedIndex >= items.length - 1 ? 0 : selectedIndex + 1);
        },
        cycleRight() {
          return cycleGroupOption(1);
        },
        cycleLeft() {
          return cycleGroupOption(-1);
        },
        selectCurrent() {
          if (selectedIndex >= 0) return handleSelect(selectedIndex);
          if (items.length) setSelectedIndex(0);
          else onClose();
          return true;
        },
      }),
      [items.length, selectedIndex, setSelectedIndex, cycleGroupOption, handleSelect, onClose],
    );

    // ---- Visibility ----
    const hashUnsupported = trigger?.type === "hash" && !onPrSearch;
    const visible = trigger !== null && anchor !== null && !hashUnsupported;

    const query = trigger?.query.trim() ?? "";
    const isAtTrigger = trigger?.type === "at";
    const isHashTrigger = trigger?.type === "hash";
    const canSearchAt = Boolean(onFileSearch || onMentionSearch || modelOptions?.length);
    const loading = fileLoading || mentionLoading || prLoading;
    const atModels = isAtTrigger && (effectiveFilter === "all" || effectiveFilter === "model");
    const checkingRoutes = atModels && supportsConnectionRoutes === null;
    const needsUpdate = atModels && supportsConnectionRoutes === false;
    const atModelsLoading = atModels && (checkingRoutes || modelsLoading || machineRead?.status === "pending");
    const partialMachine = atModels && machineRead?.status === "partial";
    const atModelsNote = !atModels ? null
      : needsUpdate ? `Update ${BRAND.NAME} on this computer to mention a model with an account or API key.`
      : checkingRoutes ? null
      : retryConnections ? "Couldn’t refresh connections. Reopen @ to try again."
      : partialMachine ? "Some accounts or keys couldn’t be checked on this computer. Reopen @ to retry."
      : !atModelsLoading && query.length > 0 && !/\s/.test(query) ? modelsPartialNote : null;

    // ---- Dead-query dismissal ----
    const reportedEmptyQueryRef = useRef<string | null>(null);
    useEffect(() => {
      const dismissable = trigger
        && ((trigger.type === "at" && !trigger.modelsOnly && canSearchAt && manualAtFilter === "all") || (trigger.type === "hash" && Boolean(onPrSearch)));
      if (!trigger || !dismissable) {
        reportedEmptyQueryRef.current = null;
        return;
      }
      const effectiveQuery = trigger.type === "at" ? atSearchQuery : trigger.query;
      if (selectedIndex < 0 || !effectiveQuery.trim() || loading || atModelsLoading || atModelsNote || items.length > 0 || (trigger.type === "at" && fileError)) return;
      if (reportedEmptyQueryRef.current === trigger.query) return;
      reportedEmptyQueryRef.current = trigger.query;
      onNoMatches?.(trigger);
    }, [trigger, atSearchQuery, canSearchAt, manualAtFilter, loading, atModelsLoading, atModelsNote, items.length, onNoMatches, onPrSearch, fileError, selectedIndex]);

    // Filter pills available in `@` mode.
    const atFilterPills = useMemo<AtFilterKey[]>(() => {
      if (!isAtTrigger) return [];
      const pills: AtFilterKey[] = ["all", "model"];
      if (onMentionSearch) {
        pills.push("chat", "lane", "machine", "bot");
      }
      if (onFileSearch) {
        pills.push("file");
      }
      if (onMentionSearch) {
        pills.push("terminal", "mcp", "person", "pr");
      }
      return pills;
    }, [isAtTrigger, onFileSearch, onMentionSearch]);

    const emptyMessage = !trigger || loading || ((atModelsLoading || ((partialMachine || needsUpdate) && !fileError)) && items.length === 0)
      ? null
      : isAtTrigger && !canSearchAt
        ? "Search unavailable for this session"
        : isAtTrigger && fileError && items.length === 0
          ? fileError
        : !atSearchQuery.length
          ? (isAtTrigger
              ? (items.length === 0
                  ? (effectiveFilter === "file"
                      ? "Type a filename after @file to search project files"
                      : effectiveFilter !== "all"
                        ? `No ${AT_FILTER_LABELS[effectiveFilter].toLowerCase()} to mention`
                        : "Type to search models, chats, lanes, machines, or use @file / @term / @mcp / @person")
                  : null)
              : isHashTrigger
                ? (items.length === 0 ? "No pull requests to browse — type to search" : null)
                : "Type to search commands")
          : items.length === 0
            ? (isModelsOnlyTrigger
                ? `No models match "${atSearchQuery}"`
                : isAtTrigger
                  ? `No matches for "${atSearchQuery}"`
                  : isHashTrigger
                    ? `No pull requests match "${query}"`
                    : `No commands match "${query}"`)
            : null;
    const menuStyle = anchor ? getViewportMenuStyle(anchor) : undefined;

    const selectedModelHasMultipleOptions = selectedItem?.type === "model-group"
      && selectedItem.group.allOptions.length > 1;

    const menu = (
      <AnimatePresence>
        {visible && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.12, ease: "easeOut" }}
            className="ade-chat-drawer-glass ade-chat-drawer-solid pointer-events-auto absolute flex flex-col overflow-hidden"
            style={menuStyle}
          >
            {/* Header & category filter strip (`@@` shows crisp Models header, zero entity pills) */}
            {isModelsOnlyTrigger ? (
              <div
                data-at-models-only-header="true"
                className="flex items-center gap-1.5 border-b border-fg/[0.06] px-3 py-2"
                onMouseDown={(e) => e.preventDefault()}
              >
                <Sparkle size={12} weight="bold" className="shrink-0 text-violet-300/80" aria-hidden />
                <span className="truncate text-[11px] font-semibold tracking-tight text-fg/85">Models</span>
                <span className="inline-flex shrink-0 items-center rounded border border-violet-400/25 bg-violet-500/[0.12] px-1.5 py-px font-mono text-[9.5px] font-medium leading-tight text-violet-200/90">
                  @@
                </span>
              </div>
            ) : trigger!.type === "at" ? (
              <div className="flex flex-col gap-1.5 border-b border-fg/[0.06] px-2.5 py-2">
                <div
                  role="tablist"
                  aria-label="Filter @ mentions"
                  className="flex items-center gap-1 overflow-x-auto pr-6 [mask-image:linear-gradient(to_right,black_calc(100%-24px),transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {atFilterPills.map((key) => {
                    const active = effectiveFilter === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-at-filter={key}
                        disabled={Boolean(prefixFilter.kind && prefixFilter.kind !== key)}
                        onClick={() => setManualAtFilter(key)}
                        className={cn(
                          "inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-[10px] font-medium leading-none transition-colors",
                          active
                            ? "border-violet-400/35 bg-violet-500/[0.15] text-violet-100"
                            : "border-fg/[0.07] bg-fg/[0.02] text-fg/50 hover:border-fg/[0.14] hover:text-fg/80",
                          prefixFilter.kind && prefixFilter.kind !== key && "cursor-default opacity-35",
                        )}
                      >
                        {AT_FILTER_LABELS[key]}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : isHashTrigger ? (
              <div className="flex items-center gap-2 border-b border-fg/[0.06] px-3.5 py-2.5">
                <MagnifyingGlass size={12} weight="bold" className="text-violet-400/60" />
                <span className="text-[10px] font-medium tracking-wide text-fg/46">Pull requests</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 border-b border-fg/[0.06] px-3.5 py-2.5">
                <Command size={12} weight="bold" className="text-violet-400/60" />
                <span className="text-[10px] font-medium tracking-wide text-fg/46">Commands, skills, MCP prompts</span>
              </div>
            )}

            {/* Live region for screen readers / async payer change guard */}
            <div role="status" className={selectedIndex < 0 ? "px-3 py-2 text-[11px] text-fg/70" : "sr-only"}>
              {needsChoice ? "Choose a model to continue."
                : selectedIndex < 0 ? "This connection changed. Choose a model again."
                : selectedItem?.type === "model-group"
                  ? `${selectedItem.group.title} · ${modelMentionHarnessLabel(selectedItem.group.harness)}`
                  : selectedItem?.type === "model"
                    ? `${selectedItem.model.title} · ${selectedItem.model.subtitle}`
                    : null}
            </div>

            {/* Results list */}
            <div ref={listRef} role="listbox" aria-label="Suggestions" className="min-h-0 flex-1 overflow-y-auto py-1">
              {loading && (trigger!.type === "at" || trigger!.type === "hash") && items.length === 0 && (
                <div className="flex items-center gap-2 px-3 py-2">
                  <SpinnerGap size={12} weight="bold" className="animate-spin text-violet-400/50" />
                  <span className="text-[11px] text-fg/30">Searching...</span>
                </div>
              )}

              {atModelsLoading && !(loading && items.length === 0) && (
                <div className="flex items-center gap-2 px-3 py-2">
                  <SpinnerGap size={12} weight="bold" className="animate-spin text-violet-400/50" />
                  <span role="status" className="text-[11px] text-fg/70">
                    {checkingRoutes ? "Checking which connections this computer supports…" : "Loading models…"}
                  </span>
                </div>
              )}

              {atModelsNote && <div role="status" className="px-3 py-2 text-[11px] text-fg/70">{atModelsNote}</div>}

              {emptyMessage && <div className="px-3 py-2 text-[11px] text-fg/40">{emptyMessage}</div>}

              {sections.map((section) => (
                <div key={section.key}>
                  {!(isModelsOnlyTrigger && section.key === "models") ? (
                    <div className="flex items-center gap-1.5 px-3 pb-1 pt-2">
                      <section.Icon size={10} weight="bold" className={section.accent} />
                      <span className={cn("text-[9px] font-semibold uppercase tracking-[0.08em]", section.accent)}>
                        {section.label}
                      </span>
                    </div>
                  ) : null}
                  {section.rows.map(({ item, index }) => {
                    const isSelected = index === selectedIndex;
                    const iconClass = cn("shrink-0", isSelected ? "text-violet-400/80" : "text-fg/30");
                    const labelClass = isSelected ? "text-violet-200/90 font-medium" : "text-fg/70";

                    if (item.type === "more") {
                      return (
                        <MenuRow
                          key={`more:${item.sectionKey}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <Plus size={12} weight="bold" className={iconClass} />
                          <span className="truncate text-fg/50">
                            {item.count} more {item.label}
                          </span>
                          <span className="ml-auto shrink-0 text-[10px] text-fg/30 max-[500px]:hidden [@media(pointer:coarse)]:hidden">Tab to expand</span>
                        </MenuRow>
                      );
                    }

                    if (item.type === "model-group") {
                      const activeOption = resolveGroupOption(item.group);
                      return (
                        <GroupedModelMenuRow
                          key={`model-group:${item.group.groupKey}`}
                          group={item.group}
                          selectedOption={activeOption}
                          index={index}
                          isSelected={isSelected}
                          privateMode={privateMode}
                          onHover={setSelectedIndex}
                          onSelectRow={handleSelect}
                          onChangeOption={handleGroupOptionChange}
                        />
                      );
                    }

                    if (item.type === "file") {
                      const { dir, base } = splitPath(item.path);
                      return (
                        <MenuRow
                          key={item.path}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <File size={13} weight="duotone" className={iconClass} />
                          <span className="truncate">
                            {dir && <span className="text-fg/30">{dir}</span>}
                            <span className={labelClass}>{base}</span>
                          </span>
                        </MenuRow>
                      );
                    }

                    if (item.type === "pr") {
                      const stateDot = prStateTone(item.pr.state).dot;
                      return (
                        <MenuRow
                          key={`pr:${item.pr.repo ?? ""}#${item.pr.number}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", stateDot)} aria-hidden />
                          <span className={cn("shrink-0 font-medium", labelClass)}>#{item.pr.number}</span>
                          <span className="truncate text-fg/60">{item.pr.title}</span>
                          {item.pr.repo ? (
                            <span className="ml-auto max-w-[40%] shrink-0 truncate text-fg/34">{item.pr.repo}</span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "mention" && item.mention.kind === "pr" && item.mention.pr) {
                      const prMeta = item.mention.pr;
                      const checks = prChecksGlyph(prMeta.checks);
                      const number = `#${prMeta.number}`;
                      const titleText = item.mention.title.startsWith(`${number} `)
                        ? item.mention.title.slice(number.length + 1)
                        : item.mention.title;
                      return (
                        <MenuRow
                          key={`pr-mention:${item.mention.id}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <span
                            className={cn("h-1.5 w-1.5 shrink-0 rounded-full", prStateTone(prMeta.state).dot)}
                            role="img"
                            aria-label={prStateTone(prMeta.state).label}
                          />
                          <span className={cn("shrink-0 font-medium", labelClass)}>{number}</span>
                          <span className="truncate text-fg/60">{titleText}</span>
                          {checks ? (
                            <span className={cn("shrink-0", checks.className)} title={checks.label} role="img" aria-label={checks.label}>
                              {checks.glyph}
                            </span>
                          ) : null}
                          {item.mention.subtitle ? (
                            <span className="ml-auto max-w-[40%] shrink-0 truncate text-fg/34">
                              {item.mention.subtitle}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "cloud") {
                      return (
                        <MenuRow
                          key="machine:daex-cloud"
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <Cloud size={13} weight="duotone" className={cn("shrink-0", isSelected ? "text-sky-300" : "text-sky-400/75")} />
                          <span className={cn("truncate", labelClass)}>{BRAND.CLOUD_NAME}</span>
                          {cloudOption?.subtitle ? (
                            <span className="ml-auto max-w-[55%] shrink-0 truncate text-fg/34">
                              {cloudOption.subtitle}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "mention" && item.mention.kind === "machine") {
                      const online = item.mention.machine?.online === true;
                      return (
                        <MenuRow
                          key={`machine:${item.mention.id}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <Desktop size={13} weight="duotone" className={iconClass} />
                          <span
                            className={cn("h-1.5 w-1.5 shrink-0 rounded-full", online ? "bg-emerald-400" : "bg-fg/20")}
                            role="img"
                            aria-label={online ? "Online" : "Offline"}
                          />
                          <span className={cn("truncate", labelClass)}>{item.mention.title}</span>
                          {item.mention.subtitle ? (
                            <span className="ml-auto max-w-[55%] shrink-0 truncate text-fg/34">
                              {item.mention.subtitle}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "mention" && item.mention.kind === "person" && item.mention.person) {
                      const source = item.mention.person.source;
                      return (
                        <MenuRow
                          key={`person:${item.mention.id}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          {source === "linear"
                            ? <LinearMark size={12} className={iconClass} />
                            : <GithubLogo size={13} weight="fill" className={iconClass} />}
                          <span className={cn("truncate", labelClass)}>{item.mention.title}</span>
                          {item.mention.person.handle && item.mention.person.handle !== item.mention.title ? (
                            <span className="truncate text-fg/40">{item.mention.person.handle}</span>
                          ) : null}
                          <span className="ml-auto shrink-0 rounded-sm bg-fg/[0.05] px-1 py-px text-[9px] text-fg/40">
                            {personMentionSourceLabel(source)}
                          </span>
                        </MenuRow>
                      );
                    }

                    if (item.type === "mention" && item.mention.kind === "bot" && item.mention.bot) {
                      return (
                        <MenuRow
                          key={`bot:${item.mention.id}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <BotAvatar look={normalizeBotLook(item.mention.bot.look, item.mention.id)} size={16} />
                          <span className={cn("truncate", labelClass)}>{item.mention.title}</span>
                          {item.mention.subtitle ? (
                            <span className="ml-auto max-w-[45%] shrink-0 truncate text-fg/34">
                              {item.mention.subtitle}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "model") {
                      const fallbackLogoProps = modelMakerLogoProps({
                        modelFamily: item.model.modelFamily ?? "",
                        cliCommand: item.model.cliCommand,
                        modelId: item.model.searchModelId ?? item.model.modelId,
                        providerModelId: item.model.providerModelId,
                        openCodeProviderId: item.model.openCodeProviderId,
                        title: item.model.title,
                      });
                      return (
                        <MenuRow
                          key={`model:${item.model.modelId}`}
                          label={[item.model.title, item.model.subtitle].filter(Boolean).join(" · ")}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <ModelRowLogo
                            {...fallbackLogoProps}
                            size={13}
                          />
                          <span className={cn("min-w-0 truncate", labelClass)}>{item.model.title}</span>
                          {item.model.provider ? (
                            <span className="ml-auto shrink-0 text-[10px] text-fg/45">
                              {modelMentionHarnessLabel(item.model.provider)}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    if (item.type === "mention") {
                      const MentionIcon = MENTION_SECTION_ICON[item.mention.kind];
                      return (
                        <MenuRow
                          key={`${item.mention.kind}:${item.mention.id}`}
                          index={index}
                          selected={isSelected}
                          onHover={setSelectedIndex}
                          onSelect={handleSelect}
                        >
                          <MentionIcon size={13} weight="duotone" className={iconClass} />
                          <span className={cn("truncate", labelClass)}>{item.mention.title}</span>
                          {item.mention.subtitle ? (
                            <span className="ml-auto max-w-[45%] shrink-0 truncate text-fg/34">
                              {item.mention.subtitle}
                            </span>
                          ) : null}
                        </MenuRow>
                      );
                    }

                    const command = commandMap.get(item.name);
                    const classification = command ? classifySlashCommand(command) : null;
                    const sourceMark = classification?.kind === "mcp"
                      ? (classification.server ? <ProviderLogo family={classification.server} size={11} /> : <Globe size={11} weight="duotone" className={iconClass} />)
                      : classification?.kind === "skill"
                        ? <Sparkle size={12} weight="duotone" className={iconClass} />
                        : <Command size={13} weight="duotone" className={iconClass} />;
                    const sourceLabel = classification?.kind === "mcp"
                      ? classification.server ?? "mcp"
                      : classification?.kind === "skill"
                        ? classification.origin
                        : classification?.origin === "provider" ? "provider" : null;
                    return (
                      <MenuRow
                        key={item.name}
                        index={index}
                        selected={isSelected}
                        onHover={setSelectedIndex}
                        onSelect={handleSelect}
                      >
                        {sourceMark}
                        <span className={cn(
                          "w-[180px] max-w-[44%] shrink-0 truncate whitespace-nowrap",
                          labelClass,
                        )}>/{item.name}</span>
                        {command?.argumentHint ? (
                          <span className="shrink-0 text-fg/32">{command.argumentHint}</span>
                        ) : null}
                        {command?.description && (
                          <span className="ml-auto truncate text-fg/40">{command.description}</span>
                        )}
                        {sourceLabel ? (
                          <span className="ml-auto shrink-0 rounded-sm bg-fg/[0.05] px-1 py-px text-[9px] text-fg/40">
                            {sourceLabel}
                          </span>
                        ) : null}
                      </MenuRow>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* "Browse all models…" footer row opens the main Model Picker in tag mode (hidden on non-model filters like @file) */}
            {isAtTrigger && onBrowseAllModels && (effectiveFilter === "all" || effectiveFilter === "model") ? (
              <button
                type="button"
                data-at-browse-all-models="true"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  const q = atSearchQuery;
                  onClose();
                  onBrowseAllModels(q || undefined);
                }}
                className="flex items-center gap-2 border-t border-fg/[0.06] px-3 py-2 text-left text-[11px] font-medium text-violet-200/80 transition-colors hover:bg-violet-500/[0.08] hover:text-violet-100"
              >
                <Sparkle size={12} weight="duotone" className="shrink-0 text-violet-300/80" aria-hidden />
                <span className="truncate">Browse all models…</span>
                <At size={11} weight="bold" className="ml-auto shrink-0 text-violet-300/55" aria-hidden />
              </button>
            ) : null}

            {/* Key hints, and a way to the servers while their rows are listed */}
            <div className={cn("flex items-center gap-2 border-t border-fg/[0.06] px-3 py-1.5 text-[10px] text-fg/34",
              !showsMcp && "max-[500px]:hidden [@media(pointer:coarse)]:hidden")}>
              <span className="min-w-0 truncate max-[500px]:hidden [@media(pointer:coarse)]:hidden">
                {selectedModelHasMultipleOptions
                  ? "↑↓ move · ←→ switch account · ↵ insert · Esc close"
                  : isModelsOnlyTrigger
                    ? "↑↓ move · ↵ insert · Esc close"
                    : isAtTrigger
                      ? "↑↓ move · ↵ insert · @file @term @mcp @person · Esc close"
                      : "↑↓ move · Tab insert · Esc close"}
              </span>
              {showsMcp ? (
                <MenuSettingsFooter
                  variant="inline"
                  entryId="mcp.servers"
                  label="Manage MCP servers…"
                  onBeforeNavigate={onClose}
                  className="ml-auto shrink-0 font-normal text-fg/45 no-underline hover:text-fg/85"
                />
              ) : null}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    );

    return typeof document === "undefined"
      ? menu
      : createPortal(<ViewportOverlayHost layer="composerMenu">{menu}</ViewportOverlayHost>, document.body);
  },
);

ChatCommandMenu.displayName = "ChatCommandMenu";

// ---------------------------------------------------------------------------
// Keyboard helper
// ---------------------------------------------------------------------------

/**
 * Forwards relevant keyboard events to the command menu.
 * Returns `true` if the event was consumed and should not propagate.
 */
export function handleCommandMenuKeyDown(
  e: React.KeyboardEvent,
  menuRef: React.RefObject<ChatCommandMenuHandle | null>,
  onClose?: () => void,
): boolean {
  const handle = menuRef.current;
  if (!handle) return false;

  switch (e.key) {
    case "ArrowUp": {
      e.preventDefault();
      handle.moveUp();
      return true;
    }
    case "ArrowDown": {
      e.preventDefault();
      handle.moveDown();
      return true;
    }
    case "ArrowRight": {
      if (handle.cycleRight?.()) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    case "ArrowLeft": {
      if (handle.cycleLeft?.()) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    case "Enter":
    case "Tab": {
      if (!handle.selectCurrent()) return false;
      e.preventDefault();
      return true;
    }
    case "Escape": {
      e.preventDefault();
      onClose?.();
      return true;
    }
    default:
      return false;
  }
}
