/**
 * Settings → Usage.
 *
 * One scrolling page. This replaced a two-tab split ("Limits" and "Activity")
 * that divided the screen by where the numbers came from rather than by what
 * you wanted to know, so answering "am I spending a lot and am I about to be
 * cut off" meant visiting both halves and holding them in your head.
 *
 * Reading order is deliberate: the cost of the range, the other totals, the
 * limits that decide whether you can keep going, the month, then the shape of
 * the spend. What few people open (week over week, activity, which computers
 * reported, how the numbers are counted) is closed under More.
 */
import React from "react";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { setBounded } from "../../../shared/boundedMap";
import { ArrowClockwise, ArrowSquareOut, CaretRight, Desktop, HardDrives, Laptop, type Icon } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import type {
  AdeTurnUsageSummaryRow,
  AdeUsageCostBreakdownTotals,
  AdeUsageDailyPoint,
  AdeUsageMachineContribution,
  AdeUsageModelSummary,
  AdeUsageProviderSummary,
  AdeUsageRangePreset,
  AdeUsageScope,
  AdeUsageStats,
  GetTurnUsageSummaryArgs,
} from "../../../shared/types";
import { formatCompact, formatDayShort, formatSpend, formatTokens } from "../../lib/format";
import { useActiveProjectRoot, useAppStore } from "../../state/appStore";
import { ActivityModule, RANGE_OPTIONS } from "../usage/ActivityModule";
import { providerColor } from "../usage/providerColors";
import { ProviderLogo } from "../shared/ProviderLogos";
import {
  UsageChartLegend,
  UsageDailyChart,
  buildDayColumns,
  selectTopSeries,
} from "../usage/UsageDailyChart";
import { UsagePooledLimits } from "../usage/UsagePooledLimits";
import { CostSplitBars } from "../usage/UsageCostSplit";
import { DeltaTag, UsageDayStrip, UsageSparkline, periodDelta } from "../usage/UsageSparks";
import { UsageWeekCompare, dayMetric } from "../usage/UsageWeekCompare";
import { UsageLimitGauges } from "../usage/UsageLimitGauges";
import { humanizeProvider } from "../usage/usageProviderNames";
import { sumCostSplitsOrNull } from "../../../shared/usageCostSplit";
import { UsageBreakdown } from "./UsageBreakdown";
import { UsageFirstTime } from "./UsageFirstTime";
import { UsageModelDetailDialog } from "./UsageModelDetailDialog";
import { formatUpdatedAge } from "../usage/usageWindowFormat";
import { useUsageMachineName } from "../usage/usageMachineNames";
import {
  ModernSection,
  SettingsHeaderActions,
  SettingsLead,
  SettingsMore,
  SettingsMoreRow,
  SettingsSegmented,
  SettingsSelect,
  roveButtons,
} from "./primitives";
import { sectionHasAvailableEntries, settingsRouteFor } from "./settingsManifest";
import "../usage/usageSurfaces.css";
import { Banner } from "../ui/notice";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { isWebClientMode } from "../../lib/webClientMode";
import { cloudAccountComputers } from "../../../shared/adeCloud";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useProjectPageShown } from "../../lib/projectPageShown";
import { usePageKeydown } from "../app/usePageKeydown";
import { BRAND } from "../../../shared/brand";
import { UsageMonthCard } from "../usage/UsageMonthCard";
import { useRecentStats } from "../projects/ProjectWelcomeHome";
import {
  formatTurnUsageShare,
  turnUsageRowDetails,
  turnUsageRowNumbersTitle,
  useTurnUsageRowTargets,
  useTurnUsageSummary,
  type TurnUsageRowTarget,
} from "../usage/turnUsageRows";
import { TurnUsageCopyLink } from "../usage/TurnUsageCopyLink";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";

const SCOPE_STORAGE_KEY = "ade.stats.scope.v1";
const RANGE_STORAGE_KEY = "ade.stats.range.v1";
/*
 * Live quota is shown here as gauges, one per window, with where each window
 * is in its cycle. The top-bar meter answers "how much is left" at a glance;
 * this page answers it with pace and cycle beside it, next to the history
 * that explains it. The account scope shows the pooled, all-computers version.
 */

/** How often an age label ("2m ago") reads the clock again. */
const FRESHNESS_TICK_MS = 15_000;

/** Settings shown under "Spend cap" on this page. */
const SPEND_CAP_ENTRY_IDS = ["agents.budget"] as const;

/** How the range reads after its cost: "$142.10* in the last 30 days". */
const RANGE_PHRASES: Record<AdeUsageRangePreset, string> = {
  today: "today",
  "7d": "in the last 7 days",
  "30d": "in the last 30 days",
  year: "in the last year",
  all: "all time",
};

/** Stable identity so an absent `machines` field does not remount the list. */
const EMPTY_MACHINES: readonly AdeUsageMachineContribution[] = [];

/**
 * Last-rendered stats per scope/preset, so reopening the page paints instantly
 * instead of blanking for the ~50s a cold ledger scan can take.
 *
 * Deliberately in-memory only and deliberately un-invalidated: every read that
 * consults it also fires the real `getAdeStats` call and overwrites the entry
 * with the result, so an entry can only ever be shown *ahead of* fresh data,
 * never instead of it. Nothing here survives a renderer reload, so it cannot
 * carry stale numbers across an app restart — the persisted snapshot in the
 * main process is the only cache that can, and it is version-stamped.
 */
const MAX_USAGE_STATS_CACHE_ENTRIES = 48;
const usageStatsCache = new Map<string, AdeUsageStats>();

registerAccountOwnedCache("usage: settings usage stats cache", () => {
  usageStatsCache.clear();
});

function statsCacheKey(scope: string, sourceScope: AdeUsageScope, preset: AdeUsageRangePreset): string {
  return `${scope}:${sourceScope}:${preset}`;
}

function cacheScopeFromProject(project: { rootPath?: string | null } | null | undefined): string {
  return project?.rootPath?.trim() || "browser-preview";
}

const SCOPE_VALUES: readonly AdeUsageScope[] = ["account", "machine", "project"];

// Opens on "All computers": a stat about the user is the account's, and the
// narrower scopes are a choice the user makes (and that choice is remembered).
function readScope(): AdeUsageScope {
  if (typeof localStorage === "undefined") return "account";
  const value = localStorage.getItem(SCOPE_STORAGE_KEY);
  return SCOPE_VALUES.includes(value as AdeUsageScope) ? (value as AdeUsageScope) : "account";
}

function persistScope(scope: AdeUsageScope): void {
  try {
    localStorage.setItem(SCOPE_STORAGE_KEY, scope);
  } catch {
    // best-effort
  }
}

function readPreset(): AdeUsageRangePreset {
  if (typeof localStorage === "undefined") return "all";
  const value = localStorage.getItem(RANGE_STORAGE_KEY);
  return RANGE_OPTIONS.some((option) => option.preset === value)
    ? (value as AdeUsageRangePreset)
    : "all";
}

function persistPreset(preset: AdeUsageRangePreset): void {
  try {
    localStorage.setItem(RANGE_STORAGE_KEY, preset);
  } catch {
    // best-effort
  }
}

function formatWhole(value: number): string {
  return Math.max(0, Math.floor(value || 0)).toLocaleString();
}

function estimationNote(kind: AdeUsageProviderSummary["estimation"]): string | null {
  switch (kind) {
    case "chars":
      return "counted from text length, not reported token counts";
    case "distribution":
      return "daily split estimated across the range";
    case "mixed":
      return "partly estimated";
    default:
      return null;
  }
}

/**
 * Which rate card produced the figure above it.
 *
 * The cost is this page's headline and the rates behind it are not the user's
 * to guess: a machine pricing from the maintained public list and one pricing
 * from ADE's built-in fallback can report different numbers for identical
 * usage, and only this line says which one you are looking at.
 */
function describeRatesSource(
  providers: AdeUsageProviderSummary[],
  pricingUpdatedAt?: string | null,
): string | null {
  const sources = new Set(
    providers.flatMap((provider) => (provider.pricingSource ? [provider.pricingSource] : [])),
  );
  if (sources.size === 0) return null;
  const listAge = pricingUpdatedAt ? formatUpdatedAge(pricingUpdatedAt, Date.now()) : null;
  const fromList = listAge ? `priced from the public rate list, ${listAge}` : "priced from the public rate list";
  if (sources.has("mixed") || sources.size > 1) {
    return `Rates: ${fromList}, except a few models only ${BRAND.NAME}'s built-in list knows.`;
  }
  return sources.has("list")
    ? `Rates: ${fromList}.`
    : `Rates: priced from ${BRAND.NAME}'s built-in fallback list — the public rate list couldn't be reached.`;
}

const MS_PER_DAY = 86_400_000;

/**
 * The contiguous run of days at the end of the series.
 *
 * `makeDailySkeleton` emits a gap-free window (at most 365 days), but on the
 * `all` preset `mergeSnapshotDailyTokens` appends a point for every date the
 * ledger scan saw — reaching back as far as 3650 days — which then sorts to the
 * front. The chart spaces columns by index, so a sparse 18-month tail would be
 * drawn at the same pitch as the dense recent window and read as if those
 * months were equally busy. Cutting at the first gap keeps the axis honest.
 */
function contiguousTail(points: readonly AdeUsageDailyPoint[]): readonly AdeUsageDailyPoint[] {
  if (points.length < 2) return points;
  let start = points.length - 1;
  for (let index = points.length - 1; index > 0; index -= 1) {
    const current = Date.parse(`${points[index]!.date}T00:00:00Z`);
    const previous = Date.parse(`${points[index - 1]!.date}T00:00:00Z`);
    if (!Number.isFinite(current) || !Number.isFinite(previous)) break;
    if (current - previous !== MS_PER_DAY) break;
    start = index - 1;
  }
  return start === 0 ? points : points.slice(start);
}

/** A computer's picture, from the platform it reports. */
function platformIcon(platform: string | null | undefined): Icon {
  const normalized = (platform ?? "").toLowerCase();
  if (normalized.includes("darwin") || normalized.includes("mac")) return Laptop;
  if (normalized.includes("linux")) return HardDrives;
  return Desktop;
}

/** The current time, read again on a slow tick while the page shows, so an age label stays true. */
function useFreshnessClock(): number {
  const pageShown = useProjectPageShown();
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!pageShown) return undefined;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), FRESHNESS_TICK_MS);
    return () => window.clearInterval(timer);
  }, [pageShown]);
  return nowMs;
}

/** "Updated 2m ago." Its own component, so a tick never draws the chart again. */
function UpdatedAge({ at }: { at: string }) {
  const nowMs = useFreshnessClock();
  return <>{`Updated ${formatUpdatedAge(at, nowMs)}.`}</>;
}

/** A quiet block in the place of a number, a line or a chart that is still loading. */
function Skeleton({ width = "100%", height }: { width?: number | string; height: number }) {
  return <span aria-hidden className="usage-skeleton" style={{ width, height }} />;
}

/**
 * `range.since` / `range.until` are full ISO timestamps, not bare `YYYY-MM-DD`
 * days — `resolveAdeUsageRange` builds them from `startOfLocalDayOffsetIso` and
 * `toISOString()`. Appending a time to them yields `...ZT00:00:00`, which parses
 * as Invalid Date, so they are parsed directly.
 */
function formatRangeLabel(stats: AdeUsageStats | null): string {
  if (!stats) return "";
  const { since, until } = stats.range;
  const pretty = (iso: string): string | null => {
    const parsed = new Date(iso);
    return Number.isFinite(parsed.getTime())
      ? parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" })
      : null;
  };
  const end = pretty(until);
  if (!end) return "";
  const start = since ? pretty(since) : null;
  return start ? `${start} – ${end}` : `Through ${end}`;
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

/**
 * Where a metric's number actually came from.
 *
 * The strip used to put provider-ledger tokens, ADE's own git bookkeeping and
 * GitHub's pull-request counts side by side with nothing to tell them apart, so
 * two adjacent tiles could disagree about the same week and both be right.
 * `shared/types/usage.ts` keeps the two activity sources deliberately unmerged
 * (`localActivity` / `githubActivity`); this is the label that makes that split
 * visible instead of leaving the reader to guess.
 */
type MetricSource = "Providers" | "GitHub" | "Local git";

/**
 * One cell of the totals strip: a quiet label, a number, one muted line of
 * context. The source stays beside the label so provider-ledger tokens and
 * GitHub's pull-request counts never read as the same kind of number.
 */
function Metric({
  label,
  value,
  detail,
  source,
  tag,
  trend,
  pending,
}: {
  label: string;
  value: string;
  detail: string;
  source?: MetricSource;
  tag?: { text: string; tone?: "ok" | "warn" | "crit"; title?: string } | null;
  /** A tiny trend under the number (sparkline or day strip). */
  trend?: React.ReactNode;
  /** The first load is still running: no number is known. */
  pending: boolean;
}) {
  return (
    <div className="usage-stat">
      <span className="usage-stat-head">
        <span className="usage-stat-label">{label}</span>
        {source ? <span className="usage-stat-source">{source}</span> : null}
      </span>
      {pending ? (
        <>
          <Skeleton width="55%" height={20} />
          <Skeleton width="80%" height={10} />
        </>
      ) : (
        <>
          <span className="usage-stat-value">
            <span className="kit-stat">{value}</span>
            {tag ? <span className="kit-tag" data-tone={tag.tone} title={tag.title}>{tag.text}</span> : null}
          </span>
          {trend ? <span className="usage-stat-trend">{trend}</span> : null}
          {detail ? <span className="usage-stat-detail">{detail}</span> : null}
        </>
      )}
    </div>
  );
}

/**
 * The code-movement tile, resolved against whichever source actually measured
 * anything.
 *
 * It used to read `summary.insertions + summary.deletions`, which is ADE's own
 * `session_deltas` table and nothing else. On a machine whose deltas stopped
 * being written — 15 rows, all zero, on a repo with 33 commits that week — the
 * tile was a permanent 0 sitting next to live GitHub numbers. `prAdditions` /
 * `prDeletions` were already computed and never rendered anywhere, so the tile
 * now prefers them and says so; local deltas remain the fallback for a project
 * with no GitHub data; and when neither source has anything it shows an em dash
 * rather than a confident zero.
 */
function codeMovementMetric(stats: AdeUsageStats | null): {
  value: string;
  detail: string;
  source?: MetricSource;
} {
  const summary = stats?.summary;
  if (!summary) return { value: "—", detail: "" };

  const githubAdditions = stats?.githubActivity?.prAdditions ?? summary.prAdditions;
  const githubDeletions = stats?.githubActivity?.prDeletions ?? summary.prDeletions;
  if (githubAdditions + githubDeletions > 0) {
    return {
      value: formatWhole(githubAdditions + githubDeletions),
      detail: `+${formatWhole(githubAdditions)} / −${formatWhole(githubDeletions)} in pull requests`,
      source: "GitHub",
    };
  }

  const insertions = stats?.localActivity?.insertions ?? summary.insertions;
  const deletions = stats?.localActivity?.deletions ?? summary.deletions;
  if (insertions + deletions > 0) {
    const filesChanged = stats?.localActivity?.filesChanged ?? summary.filesChanged;
    return {
      value: formatWhole(insertions + deletions),
      detail: `+${formatWhole(insertions)} / −${formatWhole(deletions)} across ${formatWhole(filesChanged)} files`,
      source: "Local git",
    };
  }

  return { value: "—", detail: "no code changes recorded in this range" };
}

/**
 * What the asterisk after the cost means, one sentence each.
 *
 * It is a real explanation, not decoration: unlike tools that read exact token
 * counts out of provider transcripts, some of our ledgers estimate tokens from
 * character counts, so the figure has two independent sources of softness and
 * the reader deserves to know which apply.
 */
function costNotes(providers: AdeUsageProviderSummary[], pricingUpdatedAt?: string | null): string[] {
  const estimated = providers.flatMap((provider) => {
    const note = estimationNote(provider.estimation);
    return note ? [`${humanizeProvider(provider.provider)}: ${note}.`] : [];
  });
  const ratesNote = describeRatesSource(providers, pricingUpdatedAt);
  return [
    "Cost is what these tokens would cost at API list prices. It is not money spent: subscriptions bill separately.",
    ...(estimated.length > 0 ? estimated : providers.length > 0 ? ["Providers reported these token counts themselves."] : []),
    ...(ratesNote ? [ratesNote] : []),
  ];
}

/** What the range's cost went to, by token type and speed, plus ADE's own billing. */
function CostComposition({
  providers,
  billing,
  theme,
  facts,
}: {
  facts: Array<{ label: string; value: string; detail?: string }>;
  providers: AdeUsageProviderSummary[];
  /** ADE chats' billed dollars and plan value, from the per-turn ledger. */
  billing: AdeUsageCostBreakdownTotals | null;
  theme: "dark" | "light";
}) {
  // The page total's split is the providers' splits added up, shown only when
  // every provider with a cost sent one: a partial split would mislead.
  const split = sumCostSplitsOrNull(providers.filter((provider) => provider.rangeCostUsd > 0).map((provider) => provider.costSplit));
  return (
    <div className="flex flex-col gap-4">
      {facts.length > 0 ? (
        <>
          <div className="usage-facts">
            {facts.map((fact) => (
              <div key={fact.label} className="usage-fact">
                <span className="kit-eyebrow">{fact.label}</span>
                <span className="usage-fact-value">{fact.value}</span>
                {fact.detail ? <span className="usage-stat-detail">{fact.detail}</span> : null}
              </div>
            ))}
          </div>
          <hr className="kit-rule" />
        </>
      ) : null}
      <CostSplitBars split={split} theme={theme} />
      {!split ? <span className="usage-footnote">No per-type cost split reported for this range.</span> : null}
      {billing && billing.turns > 0 ? (
        <>
          <hr className="kit-rule" />
          <div
            className="flex flex-col gap-2"
            title={`From ${BRAND.NAME}'s per-turn ledger: chats ${BRAND.NAME} ran on this computer. Billed is what API keys and routed accounts were charged; plan value is what subscription turns would have cost at list prices.`}
          >
            <span className="kit-eyebrow">{BRAND.NAME} chats</span>
            <div className="usage-split-legend">
              <span className="usage-split-legend-item">Billed to API keys<b>{formatSpend(billing.billedUsd)}</b></span>
              <span className="usage-split-legend-item">Plan value<b>{formatSpend(billing.planValueUsd)}</b></span>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

const DONUT_SIZE = 148;
const DONUT_STROKE = 14;

/**
 * Per-provider share of the range's cost: a donut with the total in its centre
 * and a ranked legend beside it — logo, name, thin share bar, mono value.
 */
function ProviderCostSplit({
  providers,
  theme,
  totalCostUsd,
  highlightedMembers,
  onHighlight,
}: {
  providers: AdeUsageProviderSummary[];
  theme: "dark" | "light";
  totalCostUsd: number;
  /**
   * The provider ids currently lit, or `null` for "nothing is". A set rather
   * than a single id because hovering the chart's merged "Other" band lights
   * every provider folded into it.
   */
  highlightedMembers: ReadonlySet<string> | null;
  onHighlight: (provider: string | null) => void;
}) {
  const total = providers.reduce((sum, provider) => sum + Math.max(0, provider.rangeCostUsd), 0);
  const ranked = [...providers]
    .filter((provider) => provider.totalTokens > 0 || provider.rangeCostUsd > 0)
    .sort((a, b) => b.rangeCostUsd - a.rangeCostUsd);

  const radius = (DONUT_SIZE - DONUT_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const gap = ranked.filter((provider) => provider.rangeCostUsd > 0).length > 1 ? 2 : 0;
  let offset = 0;

  return (
    <div className="usage-donut-layout">
      <div className="usage-donut">
        <svg width={DONUT_SIZE} height={DONUT_SIZE} viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`} aria-hidden>
          <circle
            cx={DONUT_SIZE / 2}
            cy={DONUT_SIZE / 2}
            r={radius}
            fill="none"
            stroke="var(--kit-track)"
            strokeWidth={DONUT_STROKE}
          />
          {total > 0
            ? ranked.map((provider) => {
                const share = Math.max(0, provider.rangeCostUsd) / total;
                const length = Math.max(0, share * circumference - gap);
                const dash = `${length} ${circumference - length}`;
                const segment = (
                  <circle
                    key={provider.provider}
                    cx={DONUT_SIZE / 2}
                    cy={DONUT_SIZE / 2}
                    r={radius}
                    fill="none"
                    stroke={providerColor(provider.provider, theme)}
                    strokeWidth={DONUT_STROKE}
                    strokeDasharray={dash}
                    strokeDashoffset={-offset}
                    style={{
                      opacity: highlightedMembers && !highlightedMembers.has(provider.provider) ? 0.25 : 1,
                      transition: "opacity 140ms ease",
                    }}
                    onMouseEnter={() => onHighlight(provider.provider)}
                    onMouseLeave={() => onHighlight(null)}
                  />
                );
                offset += share * circumference;
                return segment;
              })
            : null}
        </svg>
        <div className="usage-donut-center">
          <span className="kit-eyebrow">Total</span>
          <span className="usage-donut-total">{formatSpend(totalCostUsd)}</span>
        </div>
      </div>
      {ranked.length === 0 ? (
        <span className="usage-footnote">No provider spend in this range.</span>
      ) : (
        // ADE tracks nine providers. The list scrolls inside its own bounds
        // instead of growing past the donut; the four or five a typical machine
        // reports never scroll at all.
        <ul className="usage-rank">
          {ranked.map((provider) => {
            const share = total > 0 ? provider.rangeCostUsd / total : 0;
            const color = providerColor(provider.provider, theme);
            const focused = highlightedMembers?.has(provider.provider) ?? false;
            const dimmed = highlightedMembers !== null && !focused;
            return (
              <li
                key={provider.provider}
                className="usage-rank-row"
                data-dimmed={dimmed ? "true" : undefined}
                // The hovered provider tints in its own brand colour, so the
                // row, its slice and its band in the chart read as one thing.
                style={focused ? { background: `color-mix(in srgb, ${color} 10%, transparent)` } : undefined}
                onMouseEnter={() => onHighlight(provider.provider)}
                onMouseLeave={() => onHighlight(null)}
                title={`${formatTokens(provider.totalTokens)} tokens`}
              >
                <span aria-hidden className="usage-rank-mark" style={{ boxShadow: `0 0 0 1.5px ${color}` }}>
                  <ProviderLogo family={provider.provider} size={12} />
                </span>
                <span className="usage-rank-name">
                  {humanizeProvider(provider.provider)}
                  <span className="usage-rank-share">{`${Math.round(share * 100)}%`}</span>
                </span>
                <span className="usage-rank-value">{formatSpend(provider.rangeCostUsd)}</span>
                <span aria-hidden className="usage-rank-bar">
                  <span style={{ width: `${(share * 100).toFixed(1)}%`, background: color }} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/**
 * What to say when the chart cannot draw cost.
 *
 * The old string, "Daily cost needs a newer host", named the wrong cause. The
 * chart falls back to tokens whenever no day in the range carries a
 * per-provider split — and the commonest way that happens on a perfectly
 * current machine is the default "This project" scope: `buildCostSnapshots`
 * drops every ledger that cannot attribute a row to a project root (Cursor,
 * Droid, Copilot, Gemini, OpenCode…), and the days that remain get their token
 * totals gap-filled from ADE's own database, which carries no provider or cost
 * attribution. So the reader is told what is actually true, and — where there
 * is one — given the move that fixes it.
 */
function ChartCostUnavailable({
  scope,
  onShowMachine,
}: {
  scope: AdeUsageScope;
  onShowMachine: () => void;
}) {
  if (scope === "project") {
    return (
      <span className="usage-card-sub flex flex-wrap items-center gap-2">
        Cost isn&apos;t tracked per project
        <button type="button" onClick={onShowMachine} className="ade-modern-btn" data-size="sm">
          Show this computer
        </button>
      </span>
    );
  }
  return (
    <span
      className="usage-card-sub"
      title="Your providers reported day-by-day tokens for this range but no day-by-day cost."
    >
      No cost by day in this range
    </span>
  );
}

/**
 * The computers behind a merged total, with how fresh each one is.
 *
 * A merged total silently under-reports when a computer has not checked in,
 * and that failure looks exactly like a genuine drop in usage. Listing who
 * reported and when is what keeps the total honest.
 */
function ComputerList({ machines }: { machines: readonly AdeUsageMachineContribution[] }) {
  // The same computer names the usage rows show.
  const machineName = useUsageMachineName();
  // The clock lives here, not on the page, so ageing one relative timestamp
  // re-renders only these rows — never the 365-column chart above them.
  const nowMs = useFreshnessClock();
  const nameOf = (machine: AdeUsageMachineContribution) => machineName(machine.machineKey, machine.label.trim() || machine.machineKey);
  return (
    <dl className="usage-computers">
      {machines.map((machine) => {
        const PlatformIcon = platformIcon(machine.platform);
        const twin = machine.state === "deduped" && machine.dedupedAgainstMachineKey
          ? machines.find((entry) => entry.machineKey === machine.dedupedAgainstMachineKey) ?? null
          : null;
        return (
          <div key={machine.machineKey} className="usage-computer">
            <dt>
              <PlatformIcon size={14} aria-hidden />
              <span className="usage-computer-name" title={nameOf(machine)}>{nameOf(machine)}</span>
              {machine.state === "deduped" ? (
                <span className="usage-card-sub">
                  {twin ? `counted once with ${nameOf(twin)}` : "counted once with another computer"}
                </span>
              ) : null}
            </dt>
            {/* The merge writes a plain-language reason for failed and stale
                computers; prefer it over a generic label. */}
            <dd data-failed={machine.state === "failed" ? "true" : undefined}>
              {machine.state === "failed"
                ? machine.message?.trim() || "did not report"
                : formatUpdatedAge(machine.lastReportedAt, nowMs)}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Top sessions
// ---------------------------------------------------------------------------

const TOP_SESSIONS_LIMIT = 10;
/** The per-turn ledger keeps three months; a longer range reads what it holds. */
const TURN_LEDGER_DAYS = 90;

/** The page's range as a ledger window: today from local midnight, the long presets capped at the ledger's three months. */
function turnUsageWindow(preset: AdeUsageRangePreset): Pick<GetTurnUsageSummaryArgs, "days" | "sinceMs"> {
  if (preset === "today") {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    return { sinceMs: midnight.getTime() };
  }
  if (preset === "7d") return { days: 7 };
  if (preset === "30d") return { days: 30 };
  return { days: TURN_LEDGER_DAYS };
}

/**
 * One session in Top sessions: its name, what it is and where it ran, and its
 * share of the value. Everything else (who started it, turns, tokens, helper
 * calls, model) opens under it, with Open and Copy link.
 */
function TopSessionRow({
  row,
  target,
  expanded,
  onToggle,
}: {
  row: AdeTurnUsageSummaryRow;
  target: TurnUsageRowTarget;
  expanded: boolean;
  onToggle: () => void;
}) {
  const share = Math.max(0, Math.min(1, row.shareOfUsd ?? 0));
  const details = turnUsageRowDetails(row, target);
  const warn = details.some((detail) => detail.tone === "warn");
  return (
    <li className="group border-b border-[color:var(--kit-rule)] last:border-b-0">
      <button
        type="button"
        className="usage-session-row"
        aria-expanded={expanded}
        title={turnUsageRowNumbersTitle(row)}
        onClick={onToggle}
      >
        <ProviderLogo family={row.provider} size={14} />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-[12.5px] text-fg" title={target.label}>{target.label}</span>
            {warn ? (
              <span
                className="size-1.5 flex-none rounded-full bg-[color:var(--kit-warn)]"
                role="img"
                title="Many turns ran past the long-context tier, where input costs about twice as much"
                aria-label="Ran past the long-context tier"
              />
            ) : null}
          </span>
          <span className="truncate text-[11px] text-muted-fg">{target.kind}</span>
        </span>
        <span className="usage-share" title={`${formatTurnUsageShare(share)} of the value`}>
          <span className="usage-share-bar">
            <span style={{ width: `${Math.max(2, share * 100)}%` }} />
          </span>
          <span className="usage-share-num">{formatTurnUsageShare(share)}</span>
        </span>
        <span className="usage-session-value">
          {row.pricedTurns > 0 ? formatSpend(row.apiEquivalentUsd) : "—"}
        </span>
        <CaretRight
          size={11}
          weight="bold"
          className={cn("text-muted-fg/60 transition-transform duration-150", expanded && "rotate-90 text-fg/80")}
          aria-hidden
        />
      </button>
      {expanded ? (
        <div className="mb-2.5 ml-[38px] mr-2 flex flex-col gap-2.5 rounded-md bg-fg/[0.03] px-3 py-2.5">
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[11.5px]">
            {details.map((detail) => (
              <React.Fragment key={detail.key}>
                <dt className="text-muted-fg">{detail.label}</dt>
                <dd className={cn("min-w-0 break-words", detail.tone === "warn" ? "text-[color:var(--kit-warn)]" : "text-fg/85")}>{detail.value}</dd>
              </React.Fragment>
            ))}
          </dl>
          {target.open || target.link ? (
            <div className="flex items-center gap-1.5">
              {target.open ? (
                <Button size="sm" variant="outline" casing="sentence" onClick={() => target.open?.()}>
                  <ArrowSquareOut size={12} className="mr-1.5" />
                  {target.opensScout ? `Open ${BRAND.BOT_NOUN}` : "Open chat"}
                </Button>
              ) : null}
              {target.link ? <TurnUsageCopyLink link={target.link} label={target.label} className="opacity-100" /> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * The chats, scouts, subagents and automations that used the most, from this
 * computer's per-turn ledger, with a note when another computer did most of it.
 */
function TopSessionsCard({
  preset,
  providers,
  reloadKey,
}: {
  preset: AdeUsageRangePreset;
  providers: readonly AdeUsageProviderSummary[];
  reloadKey: unknown;
}) {
  const machineName = useUsageMachineName();
  const targetOf = useTurnUsageRowTargets();
  const [provider, setProvider] = React.useState<string>("all");
  const [ledgerProviders, setLedgerProviders] = React.useState<string[]>([]);
  const [expandedKey, setExpandedKey] = React.useState<string | null>(null);

  const providerOptions = React.useMemo(() => {
    const seen = new Set<string>();
    const merged: Array<{ value: string; label: string }> = [];
    const add = (id: string) => {
      if (!id || seen.has(id) || merged.length >= 8) return;
      seen.add(id);
      merged.push({ value: id, label: humanizeProvider(id) });
    };
    for (const id of ledgerProviders) add(id);
    const scanned = [...providers]
      .filter((entry) => entry.totalTokens > 0)
      .sort((a, b) => b.totalTokens - a.totalTokens);
    for (const entry of scanned) add(entry.provider);
    return [{ value: "all", label: "All providers" }, ...merged];
  }, [ledgerProviders, providers]);
  const activeProvider = providerOptions.some((option) => option.value === provider) ? provider : "all";
  const windowArgs = turnUsageWindow(preset);
  const [attempt, setAttempt] = React.useState(0);
  const readKey = React.useMemo(() => ({ reloadKey, attempt }), [reloadKey, attempt]);
  const { canRead, summary, loading, failed } = useTurnUsageSummary({
    ...windowArgs,
    groupBy: "session",
    limit: TOP_SESSIONS_LIMIT,
    ...(activeProvider !== "all" ? { provider: activeProvider } : {}),
  }, readKey);

  React.useEffect(() => {
    if (summary?.available) {
      setLedgerProviders(summary.providers ?? []);
    }
  }, [summary]);

  if (!canRead) return null;
  const rows = summary?.available ? summary.rows : [];
  const elsewhere = (summary?.machines ?? []).find((machine) => !machine.isLocal && machine.shareOfTokens >= 0.5) ?? null;
  const providerLabel = activeProvider === "all" ? "usage" : `${humanizeProvider(activeProvider)} usage`;

  return (
    <ModernSection
      group="Usage"
      title="Top sessions"
      hint={`Chats, ${BRAND.BOT_NOUN}s, subagents and automations on this computer.`}
      actions={providerOptions.length > 1 ? (
        <SettingsSelect ariaLabel="Provider" options={providerOptions} value={activeProvider} onChange={setProvider} />
      ) : null}
    >
      <div className="usage-panel flex flex-col gap-3">
        {elsewhere ? (
          <p className="usage-footnote">
            {`Most ${providerLabel} in this range ran on ${machineName(elsewhere.machineKey, elsewhere.machineName)} (${formatTurnUsageShare(elsewhere.shareOfTokens)}). The chats below are this computer's.`}
          </p>
        ) : null}
        {rows.length === 0 && (loading || (!summary && !failed)) ? (
          <div className="usage-skeleton-rows" role="status" aria-label="Loading top sessions">
            <Skeleton height={30} /><Skeleton height={30} /><Skeleton height={30} />
          </div>
        ) : failed ? (
          <Banner
            layout="inline"
            model={{
              id: "ade-usage-top-sessions-error",
              tone: "warning",
              title: "Couldn't load top sessions.",
              actions: [{ label: "Try again", onClick: () => setAttempt((value) => value + 1) }],
            }}
          />
        ) : summary && !summary.available ? (
          <p className="usage-footnote py-6 text-center">This computer keeps no record of single turns.</p>
        ) : rows.length === 0 ? (
          <p className="usage-footnote py-6 text-center">{`No ${BRAND.NAME} chat turns in this range.`}</p>
        ) : (
          <ul className="flex flex-col" aria-label="Sessions by value">
            {rows.map((row) => {
              const target = targetOf(row);
              const key = row.sessionId ?? target.label;
              return (
                <TopSessionRow
                  key={key}
                  row={row}
                  target={target}
                  expanded={expandedKey === key}
                  onToggle={() => setExpandedKey((current) => (current === key ? null : key))}
                />
              );
            })}
          </ul>
        )}
        {(preset === "year" || preset === "all") && rows.length > 0 ? (
          <p className="usage-footnote">Sessions go back three months.</p>
        ) : null}
      </div>
    </ModernSection>
  );
}

// ---------------------------------------------------------------------------
// Header controls
// ---------------------------------------------------------------------------

const NO_PROJECT_REASON = "Open a project first";

/** Whether a scope reads through the open project. In the browser, "This computer" is the project's. */
function scopeNeedsProject(scope: AdeUsageScope): boolean {
  return scope === "project" || (scope === "machine" && isWebClientMode());
}

/**
 * Whose usage the page shows. The settings segmented control, with options
 * that can be out of reach: one that needs a project stays visible, dimmed,
 * with the reason, while none is open.
 */
function ScopeControl({
  value,
  projectOpen,
  onChange,
}: {
  value: AdeUsageScope;
  projectOpen: boolean;
  onChange: (next: AdeUsageScope) => void;
}) {
  const options: Array<{ value: AdeUsageScope; label: string }> = [
    { value: "account", label: "All computers" },
    { value: "machine", label: "This computer" },
    { value: "project", label: "This project" },
  ];
  return (
    <div
      role="radiogroup"
      aria-label="Usage scope"
      className="ade-settings-segmented"
      onKeyDown={(event) => roveButtons(event, "radio")}
    >
      {options.map((option) => {
        const active = option.value === value;
        const blocked = !projectOpen && scopeNeedsProject(option.value);
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={blocked ? `${option.label}. ${NO_PROJECT_REASON}.` : undefined}
            title={blocked ? NO_PROJECT_REASON : undefined}
            tabIndex={active ? 0 : -1}
            disabled={blocked}
            onClick={() => { if (!active) onChange(option.value); }}
            className="ade-settings-segmented-option"
            style={{
              alignItems: "center",
              minHeight: 26,
              padding: "0 12px",
              cursor: blocked ? "not-allowed" : "pointer",
              opacity: blocked ? 0.5 : 1,
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const RANGE_SEGMENTS = RANGE_OPTIONS.map((option) => ({ value: option.preset, label: option.label }));
const METRIC_SEGMENTS = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
] as const;

/** The change between two weeks, in words for a closed line. */
function weekChangeLabel(values: readonly number[]): string {
  if (values.length < 14) return "Needs 14 days";
  const delta = periodDelta(values);
  if (delta == null) return "Nothing the week before";
  if (delta === 0) return "No change";
  return `${delta > 0 ? "Up" : "Down"} ${Math.abs(delta)}%`;
}

// ---------------------------------------------------------------------------
// Section
// ---------------------------------------------------------------------------

export function AdeUsageSection() {
  const theme = useAppStore((state) => state.theme);
  const [preset, setPreset] = React.useState<AdeUsageRangePreset>(() => readPreset());
  const [savedScope, setSavedScope] = React.useState<AdeUsageScope>(() => readScope());
  // With no project open, a saved choice that needs one shows the account
  // instead. The saved choice itself stays.
  const projectOpen = useActiveProjectRoot() !== null;
  const scope: AdeUsageScope = !projectOpen && scopeNeedsProject(savedScope) ? "account" : savedScope;
  const navigate = useNavigate();
  const [cacheScope, setCacheScope] = React.useState<string | null>(null);
  const [stats, setStats] = React.useState<AdeUsageStats | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [metric, setMetric] = React.useState<"cost" | "tokens">("cost");
  const [highlighted, setHighlighted] = React.useState<string | null>(null);
  const [detailModel, setDetailModel] = React.useState<AdeUsageModelSummary | null>(null);
  const [billing, setBilling] = React.useState<AdeUsageCostBreakdownTotals | null>(null);
  const loadSeqRef = React.useRef(0);

  const loadStats = React.useCallback(
    async (nextPreset: AdeUsageRangePreset, sourceScope: AdeUsageScope, scopeKey: string, force = false) => {
      const loadSeq = loadSeqRef.current + 1;
      loadSeqRef.current = loadSeq;
      const key = statsCacheKey(scopeKey, sourceScope, nextPreset);
      const cached = usageStatsCache.get(key);
      if (cached) {
        setStats(cached);
        setLoading(false);
      } else {
        setStats(null);
        setLoading(true);
      }

      try {
        setError(null);
        if (force) {
          setRefreshing(true);
          // The web client has no history poller to nudge; the read below is the refresh.
          if (isAdeAvailable(window.ade?.usage?.refreshHistory)) await window.ade.usage.refreshHistory();
        }
        // `force` must reach the read itself, not just `refreshHistory()`.
        // Without it the cross-machine fan-out is indistinguishable from the
        // page's own mount read and gets suppressed by the 30s floor — which
        // the mount read always just tripped, so Refresh would never actually
        // re-poll the other machines.
        const result = await window.ade?.usage?.getAdeStats?.({
          preset: nextPreset,
          scope: sourceScope,
          ...(force ? { force: true } : {}),
        });
        if (!result) throw new Error("Stats are unavailable.");
        if (loadSeqRef.current === loadSeq) {
          setBounded(usageStatsCache, key, result, MAX_USAGE_STATS_CACHE_ENTRIES);
          setStats(result);
        }
      } catch (err) {
        if (loadSeqRef.current === loadSeq) {
          // A refresh that fails must never cost the user the numbers they were
          // already reading. A full ledger scan can outrun any budget in front
          // of it, and the old code answered that by deleting the cache and
          // rendering the raw rejection — so a slow machine's Refresh blanked
          // the page and printed an internal IPC timeout at the user.
          console.warn("usage.stats_load_failed", err);
          if (cached) {
            setStats(cached);
            // Even a background load has to say something when it fails. The
            // cache has no TTL, so staying silent here left a permanently
            // broken backend rendering a fully-populated page — complete with
            // a freshness badge read off the stale object — that is
            // indistinguishable from a healthy one. Quiet, not alarming, and
            // never at the cost of the numbers already on screen.
            setError(
              force
                ? "Couldn't refresh. Showing the last numbers."
                : "Couldn't check for new usage. Showing the last numbers.",
            );
          } else {
            usageStatsCache.delete(key);
            setStats(null);
            setError("Couldn't load usage.");
          }
        }
      } finally {
        if (loadSeqRef.current === loadSeq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  React.useEffect(() => {
    let mounted = true;
    let currentScope: string | null = null;
    const applyProject = (project: { rootPath?: string | null } | null) => {
      if (!mounted) return;
      const nextScope = cacheScopeFromProject(project);
      // Ignore duplicate project events for the same folder so we never cancel
      // the in-flight load or blank the page when `cacheScope` won't change.
      if (currentScope === nextScope) return;
      currentScope = nextScope;
      loadSeqRef.current += 1;
      setCacheScope(nextScope);
      setStats(null);
      setLoading(true);
      setError(null);
    };

    if (!window.ade?.app?.getProject) {
      applyProject(null);
      return () => {
        mounted = false;
      };
    }

    void window.ade.app.getProject().then(applyProject).catch(() => applyProject(null));
    const unsubscribe = window.ade.app.onProjectChanged?.(applyProject);
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  // The page is now a single scroll, so stats load whenever it is mounted —
  // there is no longer an "activity tab" to gate the fetch behind.
  React.useEffect(() => {
    if (!cacheScope) return;
    void loadStats(preset, scope, cacheScope, false);
  }, [cacheScope, loadStats, preset, scope]);

  React.useEffect(() => {
    if (!cacheScope) return;
    const unsubscribe = window.ade?.usage?.onUpdate?.(() => {
      void loadStats(preset, scope, cacheScope, false);
    });
    return () => unsubscribe?.();
  }, [cacheScope, loadStats, preset, scope]);

  // Billed vs plan value for ADE's own chats rides the per-turn ledger, read
  // per range whenever the stats reload. A host without the action shows none.
  React.useEffect(() => {
    if (!stats || typeof window.ade?.usage?.getCostBreakdown !== "function") {
      setBilling(null);
      return;
    }
    let cancelled = false;
    // "This project" reads its own chats (grouped by lane); the machine and
    // account views read every ADE chat on the machine (grouped by account).
    void window.ade.usage.getCostBreakdown({ by: scope === "project" ? "lane" : "account", preset, limit: 1 })
      .then((result) => {
        if (!cancelled) setBilling(result?.available ? result.totals : null);
      })
      .catch(() => {
        if (!cancelled) setBilling(null);
      });
    return () => {
      cancelled = true;
    };
  }, [preset, scope, stats]);

  // C and T switch the metric, the way the segmented control does, unless a
  // field or a dialog has the keyboard.
  usePageKeydown((event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || detailModel) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog']")) return;
    const key = event.key.toLowerCase();
    if (key === "c") setMetric("cost");
    else if (key === "t") setMetric("tokens");
  }, { enabled: !detailModel });

  const knownModels = React.useMemo(
    () => Array.from(new Set((stats?.models ?? []).map((model) => model.model))).sort(),
    [stats?.models],
  );

  const changeScope = React.useCallback((next: AdeUsageScope) => {
    setSavedScope(next);
    persistScope(next);
  }, []);

  const changePreset = React.useCallback((next: AdeUsageRangePreset) => {
    setPreset(next);
    persistPreset(next);
  }, []);

  const summary = stats?.summary;
  // The x axis comes from the days the main process emitted, cut at the first
  // gap. Re-deriving it from `range.since`→`until` (as an earlier version did)
  // both stretched the axis past main's per-preset day budget and mis-parsed
  // the ISO bounds; taking the emitted days wholesale instead let the `all`
  // preset's sparse multi-year tail through. The contiguous tail is the window
  // that is actually gap-free, which is what the chart's index-spaced columns
  // assume.
  const daily = React.useMemo(() => contiguousTail(stats?.daily ?? []), [stats?.daily]);
  const days = React.useMemo(() => daily.map((point) => point.date), [daily]);

  // Chart series are derived here as well as inside the chart so the legend can
  // key the same bands. Both calls are memoized on the same inputs, so the work
  // happens once per data change rather than once per render.
  const { chartSeries, chartIsCombined } = React.useMemo(() => {
    if (days.length === 0) return { chartSeries: [], chartIsCombined: false };
    const columns = buildDayColumns(days, daily, metric);
    return {
      chartSeries: selectTopSeries(columns.columns, columns.providers),
      chartIsCombined: columns.combined,
    };
  }, [daily, days, metric]);

  // One highlight travels across two surfaces that do not share an id space:
  // the cost split speaks provider ids, while the chart draws at most four of
  // them plus a merged "Other". Resolving the hovered id to the chart series
  // that owns it — and then back to that series' members — is what makes
  // hovering "Other" light every provider inside it, and hovering a provider
  // the chart does not draw light only its own row instead of dimming the
  // entire page.
  const highlightedMembers = React.useMemo(() => {
    if (!highlighted) return null;
    const owner = chartSeries.find(
      (entry) => entry.id === highlighted || entry.members.includes(highlighted),
    );
    return new Set(owner ? owner.members : [highlighted]);
  }, [chartSeries, highlighted]);

  // No day in the range carries a per-provider split, so there is no daily cost
  // to plot — only daily tokens. Plotting "cost" would draw a flat zero line
  // under a non-zero hero, which reads as a bug rather than as missing data, so
  // the toggle drops to tokens and `ChartCostUnavailable` says why.
  const costChartUnavailable = chartIsCombined;
  const effectiveMetric = costChartUnavailable ? "tokens" : metric;

  const machines = stats?.machines ?? EMPTY_MACHINES;
  const sourceNotes = React.useMemo(() => {
    // One word for a computer on the whole page, also in a note an older host wrote.
    const notes = (stats?.sourceNotes ?? []).map((note) => note.trim().replace(/\bmachine/g, "computer")).filter(Boolean);

    // Some ledger rows are aggregates carrying totals but no usable timestamp.
    // They count toward the range total but cannot land on a day, so on the
    // "all" preset the chart can sum to less than the hero above it. Placing
    // them on the chart would mean inventing a date — either a fake spike on one
    // day or a smooth curve over data nobody measured — so the drift stays and
    // is disclosed instead. Derived here because it is a statement about two
    // numbers this page renders, not a property of the ledger.
    const rangeCost = stats?.summary.observedProviderCostRangeUsd ?? 0;
    // Two conditions are deliberately excluded, because in both the gap has a
    // different cause and calling it "no date" would be a lie:
    //  - `chartIsCombined`: the host reports no per-provider daily split, so
    //    charted cost is zero and this would claim the whole total is undated —
    //    a case the chart already explains in its own words three lines up.
    //  - `account` scope: remote rows outside the local day skeleton are
    //    dropped from `daily` but still counted in the range total. Those rows
    //    have perfectly good dates; they are simply off the end of the window.
    if (preset === "all" && scope !== "account" && rangeCost > 0 && !chartIsCombined) {
      const chartedCost = daily.reduce(
        (sum, point) =>
          sum +
          Object.values(point.byProvider ?? {}).reduce(
            (inner, entry) => inner + (entry.costUsd || 0),
            0,
          ),
        0,
      );
      const undated = rangeCost - chartedCost;
      if (undated > 0.01 && undated / rangeCost > 0.01) {
        notes.push(
          `${formatSpend(undated)} of this total comes from records with no date and isn't on the daily chart.`,
        );
      }
    }
    return notes;
  }, [
    chartIsCombined,
    daily,
    preset,
    scope,
    stats?.sourceNotes,
    stats?.summary.observedProviderCostRangeUsd,
  ]);
  // No stats: the first load either still runs, or failed. No data is never zero.
  const pending = !stats;
  const loadFailed = pending && !loading && error !== null;
  const isEmpty = !pending && (summary?.totalTokens ?? 0) === 0 && daily.length === 0;
  // A new account: no project, and nothing used on any day. On the web with no
  // computer at all the read has nobody to answer it, which is the same thing.
  const account = useCloudAccount(!projectOpen);
  const noComputers = isWebClientMode() && cloudAccountComputers(account)?.total === 0;
  const firstTime = !projectOpen && scope === "account" && (noComputers ? !stats || isEmpty : isEmpty && preset === "all");

  // Both PR figures come from GitHub, so they are read from the labeled
  // `githubActivity` group when the host publishes it rather than from the
  // legacy flat summary fields that sit beside ADE-DB numbers.
  const codeMovement = React.useMemo(() => codeMovementMetric(stats), [stats]);
  const prsTracked = stats?.githubActivity?.prsTracked ?? summary?.prsTracked ?? 0;
  const prsMerged = stats?.githubActivity?.prsMerged ?? summary?.prsMerged ?? 0;

  const updatedAt = stats ? stats.freshness?.providerUpdatedAt ?? stats.generatedAt : null;
  const rangeLabel = formatRangeLabel(stats);
  const rangePhrase = RANGE_PHRASES[stats?.range.preset ?? preset] ?? "";

  const chartActions = costChartUnavailable ? (
    <ChartCostUnavailable scope={scope} onShowMachine={() => changeScope("machine")} />
  ) : (
    <span title="Press C for cost, T for tokens">
      <SettingsSegmented ariaLabel="Chart metric" options={METRIC_SEGMENTS} value={metric} onChange={setMetric} />
    </span>
  );

  const priceNotes = costNotes(stats?.providers ?? [], stats?.pricingUpdatedAt);
  // On the account scope the host leaves both fields out when no machine
  // reports its counts, and the card says so instead of showing 0. When some
  // machine runs a version too old to report them, the count is a floor ("12+").
  const sessionsKnown = summary != null && (summary.chatSessions != null || summary.terminalSessions != null);
  const sessionsPartial = sessionsKnown && summary?.sessionCountsPartial === true;
  const sessions = (summary?.chatSessions ?? 0) + (summary?.terminalSessions ?? 0);
  // Some ledgers count cache reads inside input, others beside it (Anthropic
  // reports them separately, so cached can exceed "input" many times over).
  // When cached outgrows input it cannot be a subset, so it joins the base.
  const cachedShare = (() => {
    if (!summary) return null;
    const cached = summary.observedProviderCachedTokens;
    const input = summary.observedProviderInputTokens;
    const base = cached > input ? input + cached : input;
    return base > 0 ? Math.min(100, Math.round((cached / base) * 100)) : null;
  })();
  const streak = summary?.currentStreakDays ?? 0;
  const rangeDays = daily.length;

  // The last two weeks of the plotted days, for the strip's sparklines and
  // their week-over-week deltas.
  const recent = React.useMemo(() => daily.slice(-14), [daily]);
  const trendTokens = React.useMemo(() => recent.map((point) => point.totalTokens || 0), [recent]);
  const trendCost = React.useMemo(() => recent.map((point) => dayMetric(point, "cost")), [recent]);
  const trendSessions = React.useMemo(() => recent.map((point) => point.sessions || 0), [recent]);
  const trendActive = React.useMemo(
    () => recent.map((point) => (point.totalTokens || 0) > 0 || (point.sessions || 0) > 0),
    [recent],
  );
  const trendTitle = "Last 7 days against the 7 before";

  // Three quick reads of the same spend: the typical day, the worst day, and
  // what a million tokens cost on average. Derived from the plotted days so
  // they agree with the chart above them.
  const costFacts = React.useMemo(() => {
    if (!summary || daily.length === 0) return [];
    const dayCost = (point: AdeUsageDailyPoint) =>
      Object.values(point.byProvider ?? {}).reduce((sum, entry) => sum + (entry.costUsd || 0), 0);
    const active = daily.filter((point) => point.totalTokens > 0);
    const facts: Array<{ label: string; value: string; detail?: string }> = [];
    const charted = daily.reduce((sum, point) => sum + dayCost(point), 0);
    if (charted > 0 && active.length > 0) {
      facts.push({ label: "Avg / day", value: formatSpend(charted / active.length), detail: `over ${active.length} active days` });
      const peak = daily.reduce((best, point) => (dayCost(point) > dayCost(best) ? point : best), daily[0]!);
      facts.push({ label: "Peak", value: formatSpend(dayCost(peak)), detail: formatDayShort(peak.date) });
    }
    if (summary.totalTokens > 0 && summary.observedProviderCostRangeUsd > 0) {
      facts.push({
        label: "Per 1M",
        value: formatSpend(summary.observedProviderCostRangeUsd / (summary.totalTokens / 1_000_000)),
        detail: "tokens, blended",
      });
    }
    return facts;
  }, [daily, summary]);

  const reportedComputers = machines.filter((machine) => machine.state !== "failed").length;
  const activeProviderCount = (stats?.providers ?? []).filter((provider) => provider.rangeCostUsd > 0 || provider.totalTokens > 0).length;
  const spendCapAvailable = sectionHasAvailableEntries(SPEND_CAP_ENTRY_IDS);
  const reload = (force: boolean) => {
    if (cacheScope) void loadStats(preset, scope, cacheScope, force);
  };
  const tryAgain = { label: "Try again", onClick: () => reload(false) };

  return (
    // `#ade-usage` is the anchor the manifest, ⌘K and the header usage control
    // all link to, so the page root carries it. The shell's wide column is
    // around it: the CSS here asks that column for its width.
    <div id="ade-usage" data-settings-anchor="ade-usage" data-settings-whole-page="" className="usage-page" aria-busy={pending && loading}>
      {firstTime ? null : <SettingsHeaderActions>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ScopeControl value={scope} projectOpen={projectOpen} onChange={changeScope} />
          <SettingsSegmented ariaLabel="Date range" options={RANGE_SEGMENTS} value={preset} onChange={changePreset} />
        </div>
      </SettingsHeaderActions>}

      {firstTime ? (
        <UsageFirstTime account={account} />
      ) : loadFailed ? (
        <>
          <Banner layout="inline" model={{ id: "ade-usage-error", tone: "warning", title: error, actions: [tryAgain] }} />
          {scope !== "account" ? (
            <ModernSection group="Usage" title="Limits" hint="Live on this computer. The number is what is left, and the tick is a steady pace.">
              <div className="usage-panel">
                <UsageLimitGauges />
              </div>
            </ModernSection>
          ) : null}
        </>
      ) : (
        <>
          {error ? (
            <Banner layout="inline" model={{ id: "ade-usage-error", tone: "warning", title: error, actions: [tryAgain] }} />
          ) : null}

          <SettingsLead
            fact={pending ? (
              <Skeleton width={260} height={26} />
            ) : isEmpty ? (
              preset === "all" ? "Nothing here yet" : `Nothing ${rangePhrase} yet`
            ) : (
              <span className="usage-lead-fact">
                <span className="usage-lead-cost" title={priceNotes.join("\n\n")}>
                  {`${formatSpend(summary?.observedProviderCostRangeUsd ?? 0)}*`}
                </span>
                <span>{rangePhrase}</span>
              </span>
            )}
            sub={pending ? (
              "Reading your usage…"
            ) : (
              <>
                {isEmpty
                  ? "Your first Claude or Codex turn shows up within a minute."
                  : "*Estimated from API prices, not a bill."}
                {updatedAt ? <>{" "}<UpdatedAge at={updatedAt} /></> : null}
              </>
            )}
            action={(
              <>
                <button
                  type="button"
                  className="ade-modern-btn"
                  onClick={() => reload(true)}
                  disabled={refreshing || !cacheScope}
                  aria-label="Refresh usage"
                >
                  <ArrowClockwise size={13} className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} />
                  Refresh
                </button>
                {spendCapAvailable ? (
                  <button type="button" className="ade-modern-btn" onClick={() => navigate(settingsRouteFor("agents.budget"))}>
                    Spend cap
                  </button>
                ) : null}
              </>
            )}
          >
            {summary && trendCost.some((value) => value > 0) ? (
              <div className="usage-lead-trend">
                <UsageSparkline values={trendCost} label="Daily cost, last 14 days" color="var(--color-accent)" />
                <DeltaTag delta={periodDelta(trendCost)} title={trendTitle} suffix="vs prev 7d" />
                {preset !== "today" ? (
                  <span className="usage-delta">{`${formatSpend(summary.observedProviderCostTodayUsd)} today`}</span>
                ) : null}
              </div>
            ) : null}
          </SettingsLead>

          {/* The other totals: how much moved, how often. The cost is above. */}
          {isEmpty ? null : (
            <section className="usage-panel usage-stats" aria-label="Totals">
              <Metric
                label="Tokens"
                source="Providers"
                pending={pending}
                value={formatTokens(summary?.totalTokens ?? 0)}
                detail={summary
                  ? `${formatTokens(summary.observedProviderInputTokens)} in · ${formatTokens(summary.observedProviderOutputTokens)} out · ${formatTokens(summary.observedProviderCachedTokens)} from cache`
                  : ""}
                tag={cachedShare != null && cachedShare > 0 ? { text: `${cachedShare}% cached`, title: "Share of input served from cache" } : null}
                trend={trendTokens.some((value) => value > 0) ? (
                  <>
                    <UsageSparkline values={trendTokens} label="Daily tokens, last 14 days" />
                    <DeltaTag delta={periodDelta(trendTokens)} title={trendTitle} />
                  </>
                ) : null}
              />
              <Metric
                label="Sessions"
                pending={pending}
                value={sessionsKnown ? `${formatWhole(sessions)}${sessionsPartial ? "+" : ""}` : "—"}
                detail={sessionsKnown
                  ? `${formatCompact(summary?.chatSessions ?? 0)} chats · ${formatCompact(summary?.terminalSessions ?? 0)} shells${sessionsPartial ? ". Some computers did not report." : ""}`
                  : "Not counted for all computers"}
                trend={sessionsKnown && trendSessions.some((value) => value > 0) ? (
                  <>
                    <UsageSparkline values={trendSessions} label="Daily sessions, last 14 days" />
                    <DeltaTag delta={periodDelta(trendSessions)} title={trendTitle} />
                  </>
                ) : null}
              />
              <Metric
                label="Active days"
                pending={pending}
                value={summary?.activeDays != null ? formatWhole(summary.activeDays) : "—"}
                detail={summary?.activeDays != null && rangeDays > 0
                  ? `of ${formatWhole(rangeDays)} · best run ${formatWhole(summary.longestStreakDays ?? 0)}d`
                  : ""}
                tag={streak >= 3 ? { text: `${streak}-day streak`, tone: "ok" } : null}
                trend={trendActive.length > 1 ? (
                  <>
                    <UsageDayStrip days={trendActive} label="Active days, last 14 days" />
                    <span className="usage-delta">{`${trendActive.filter(Boolean).length}/${trendActive.length}`}</span>
                  </>
                ) : null}
              />
              <Metric label="Lines changed" pending={pending} {...codeMovement} />
              <Metric
                label="Pull requests"
                source="GitHub"
                pending={pending}
                value={formatWhole(prsTracked)}
                detail={`${formatWhole(prsMerged)} merged`}
              />
            </section>
          )}

          {/* Whether you can keep going. Live quota is a current reading, so an
              empty date range never hides it. "This computer" and "This
              project" show this computer's windows; the account scope pools
              every signed-in computer. */}
          {scope !== "account" ? (
            <ModernSection group="Usage" title="Limits" hint="Live on this computer. The number is what is left, and the tick is a steady pace.">
              <div className="usage-panel">
                <UsageLimitGauges />
              </div>
            </ModernSection>
          ) : stats?.liveQuota ? (
            <ModernSection group="Usage" title="Limits" hint="Live from every signed-in computer, added up. The top bar shows this computer's.">
              <div className="usage-panel">
                <UsagePooledLimits environments={stats.liveQuota.environments} />
              </div>
            </ModernSection>
          ) : null}

          {/* This month on every computer (its own all-time account read, the
              one Home makes), so a quiet "Today" does not hide it. */}
          {scope === "account" && !(isEmpty && preset === "all") ? <SettingsMonthRecap /> : null}

          {isEmpty ? null : (
            <>
              {/* The shape of the spend. Shares the metric switch with the
                  breakdown so every number below reads in the same units. */}
              <ModernSection
                group="Usage"
                title={effectiveMetric === "tokens" ? "Tokens by day" : "Spend by day"}
                hint={rangeLabel ? `${rangeLabel}, by provider.` : "By provider."}
                actions={chartActions}
              >
                <div className="usage-panel flex flex-col gap-3">
                  {pending ? (
                    <Skeleton height={220} />
                  ) : (
                    <>
                      <UsageChartLegend
                        series={chartSeries}
                        metric={effectiveMetric}
                        theme={theme}
                        highlightedProvider={highlighted}
                        onHighlight={setHighlighted}
                      />
                      <UsageDailyChart
                        days={days}
                        daily={daily}
                        metric={effectiveMetric}
                        theme={theme}
                        highlightedProvider={highlighted}
                      />
                    </>
                  )}
                </div>
              </ModernSection>

              <ModernSection
                group="Usage"
                title="Where it went"
                hint={pending ? undefined : `${activeProviderCount} provider${activeProviderCount === 1 ? "" : "s"} in this range.`}
              >
                <div className="usage-grid" data-cols="2">
                  <div className="usage-panel">
                    {pending ? (
                      <Skeleton height={148} />
                    ) : (
                      <ProviderCostSplit
                        providers={stats.providers}
                        theme={theme}
                        totalCostUsd={summary?.observedProviderCostRangeUsd ?? 0}
                        highlightedMembers={highlightedMembers}
                        onHighlight={setHighlighted}
                      />
                    )}
                  </div>
                  <div className="usage-panel">
                    {pending ? (
                      <Skeleton height={148} />
                    ) : (
                      <CostComposition providers={stats.providers} billing={billing} theme={theme} facts={costFacts} />
                    )}
                  </div>
                </div>
              </ModernSection>

              <ModernSection group="Usage" title="Breakdown" hint="Select a model to see its detail and its price.">
                <div className="usage-panel">
                  <UsageBreakdown
                    models={stats?.models ?? []}
                    pending={pending}
                    preset={preset}
                    scope={scope}
                    metric={effectiveMetric}
                    reloadKey={stats}
                    onOpenModel={setDetailModel}
                  />
                </div>
              </ModernSection>

              <TopSessionsCard preset={preset} providers={stats?.providers ?? []} reloadKey={stats} />

              {pending ? null : (
                <SettingsMore>
                  <SettingsMoreRow title="Week over week" value={weekChangeLabel(daily.map((point) => dayMetric(point, effectiveMetric)))}>
                    <div className="usage-week-card">
                      <UsageWeekCompare daily={daily} metric={effectiveMetric} />
                    </div>
                  </SettingsMoreRow>
                  <SettingsMoreRow
                    title="Activity"
                    value={summary?.activeDays != null ? `${formatWhole(summary.activeDays)} active day${summary.activeDays === 1 ? "" : "s"}` : undefined}
                  >
                    <ActivityModule stats={stats} variant="full" preset={preset} showRangeControl={false} fillSlot />
                  </SettingsMoreRow>
                  {machines.length > 0 ? (
                    <SettingsMoreRow title="Computers that reported" value={`${reportedComputers} of ${machines.length}`}>
                      <ComputerList machines={machines} />
                    </SettingsMoreRow>
                  ) : null}
                  {/* The host's own caveats about how these numbers were
                      gathered, in its words rather than summarised away. */}
                  <SettingsMoreRow title="How these numbers are counted" value="API list prices">
                    <ul className="usage-notes">
                      {[...priceNotes, ...sourceNotes].map((note) => <li key={note}>{note}</li>)}
                    </ul>
                  </SettingsMoreRow>
                </SettingsMore>
              )}
            </>
          )}
        </>
      )}

      <UsageModelDetailDialog
        model={detailModel}
        preset={preset}
        scope={scope}
        theme={theme}
        knownModels={knownModels}
        onClose={() => setDetailModel(null)}
      />
    </div>
  );
}

function SettingsMonthRecap() {
  const stats = useRecentStats();
  if (!stats || stats === "unavailable") return null;
  return (
    <ModernSection group="Usage" title="Your month">
      <UsageMonthCard stats={stats} />
    </ModernSection>
  );
}
