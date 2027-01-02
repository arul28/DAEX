import { useCallback, useMemo, type CSSProperties } from "react";
import { ArrowSquareOut, CaretDown, Eye, EyeSlash, GearSix } from "@phosphor-icons/react";
import type {
  AiProviderConnectionStatus,
  UsageProvider,
  UsageProviderStatus,
  UsageWindow,
} from "../../../shared/types";
import { USAGE_READ_ELSEWHERE, usageProviderAccountUrl } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import type { ThemeId } from "../../state/appStore";
import { cn } from "../ui/cn";
import { providerColor } from "./providerColors";
import { ProviderMark } from "./UsageAccountRow";
import { USAGE_NUMERIC_CLASS, usageLeftLevel, usageLeftLevelColor } from "./usageDesign";
import { setUsageProviderVisible, useUsageHeaderPreferences } from "./usageHeaderPreferences";
import {
  type AccountLimitRow,
  type UsageAccountView,
  buildAccountRows,
  buildLimitCards,
  orderLimitCards,
  partialPoolLimitLabel,
  selectPrimaryAndSecondaryCards,
  soonestRestoreMs,
  summarizeAccountLimit,
  windowPoolName,
} from "./usageLimitModel";
import { useUsageMachineName } from "./usageMachineNames";
import { humanizeProvider } from "./usageProviderNames";
import { resetGroupsOf } from "./UsageResetCredits";
import { formatCountdown, formatUpdatedAge, paceVisual } from "./usageWindowFormat";
import { UsageWindowMarks, usageWindowFamily, usageWindowFamilyName, usageWindowShortKind } from "./usageWindowMarks";

export function openProviderSettings(provider: UsageProvider, onNavigate?: () => void): void {
  onNavigate?.();
  navigateToAppTarget({
    kind: "settings",
    entryId: `agents.provider.${provider}`,
    tab: "agents",
    anchor: `ai-provider-${provider}`,
  });
}

function providerSourceLabel(status: UsageProviderStatus | null): string {
  if (status?.source === "oauth") return "OAuth";
  if (status?.source === "http") return "HTTP";
  if (status?.source === "cli") return "CLI";
  return "Waiting";
}

/** "OAuth · 2m ago" — where the reading came from and how old it is. Tooltip only. */
export function providerSourceLine(status: UsageProviderStatus | null, nowMs: number): string {
  return `${providerSourceLabel(status)} · ${formatUpdatedAge(status?.updatedAt ?? status?.lastSuccessAt, nowMs)}`;
}

const TILE_RING_SIZE = 38;
const TILE_RING_STROKE = 3.5;

function TileHeadroomRing({
  percentLeft,
  brandColor,
}: {
  percentLeft: number | null;
  brandColor: string;
}) {
  const level = percentLeft == null ? undefined : usageLeftLevel(percentLeft);
  const stroke = percentLeft == null
    ? "var(--kit-track)"
    : usageLeftLevelColor(level, brandColor);
  const clamped = percentLeft == null ? 0 : Math.max(0, Math.min(100, percentLeft));
  const c = TILE_RING_SIZE / 2;
  const r = (TILE_RING_SIZE - TILE_RING_STROKE) / 2;
  const circ = 2 * Math.PI * r;
  const dash = (clamped / 100) * circ;
  return (
    <svg
      className="usage-bento-ring"
      width={TILE_RING_SIZE}
      height={TILE_RING_SIZE}
      viewBox={`0 0 ${TILE_RING_SIZE} ${TILE_RING_SIZE}`}
      aria-hidden="true"
    >
      <circle
        cx={c}
        cy={c}
        r={r}
        fill="none"
        stroke="var(--kit-track)"
        strokeWidth={TILE_RING_STROKE}
      />
      {percentLeft != null && clamped > 0 ? (
        <circle
          cx={c}
          cy={c}
          r={r}
          fill="none"
          stroke={stroke}
          strokeWidth={TILE_RING_STROKE}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circ}`}
          transform={`rotate(-90 ${c} ${c})`}
        />
      ) : null}
    </svg>
  );
}

type TileStatusPill = { label: string; tone: "hot" | "warn"; title?: string };

function summarizeRows(
  rows: readonly AccountLimitRow[],
  machineName: (machineKey: string, label: string) => string,
) {
  let totalResets = 0;
  let readyResets = 0;
  let hotPaceLabel: string | null = null;
  let remoteMachineLabel: string | null = null;
  // Accounts with a reading that can be read as headroom, and how many of
  // them are completely out. "Limit hit" is only when every pool of every
  // account is out; one exhausted login beside one with room reads "1 of 2 at
  // limit" in amber, and one exhausted model pool (e.g. Antigravity's Claude &
  // GPT while Gemini still has room) reads "<Pool> at limit" in amber.
  let activeCount = 0;
  let atLimitCount = 0;
  // Track per-pool availability across every active account so a provider-level
  // "<Pool> at limit" pill only fires when every active account reporting that
  // pool is at 0% (avoiding a false "at limit" pill beside a 50% pooled chip
  // when a second login still has room in that pool).
  const poolActiveCount = new Map<string, number>();
  const poolExhaustedCount = new Map<string, number>();
  let maxPoolCount = 1;

  for (const row of rows) {
    const groups = resetGroupsOf(row.account?.resetCredits);
    totalResets += groups.reduce((sum, group) => sum + group.count, 0);
    if (!remoteMachineLabel && (row.account?.notSignedInHere || row.account?.readingFrom) && row.cells.length > 0) {
      const name = row.account.readingFrom
        ? machineName(row.account.readingFrom.machineKey, row.account.readingFrom.label)
        : "";
      remoteMachineLabel = name ? `On ${name}` : "Other machine";
    }
    if (row.account?.login === "signed_out") continue;
    const summary = summarizeAccountLimit(row.cells);
    if (!summary.effectiveCell) continue;
    activeCount += 1;
    maxPoolCount = Math.max(maxPoolCount, summary.poolCount);
    // Count every named pool reported by each active account — including an
    // account that only reported one named pool — so a single-pool reading
    // with headroom prevents a false provider-level "<Pool> at limit" pill.
    for (const pool of summary.usablePools) {
      poolActiveCount.set(pool, (poolActiveCount.get(pool) ?? 0) + 1);
    }
    for (const pool of summary.exhaustedPools) {
      poolActiveCount.set(pool, (poolActiveCount.get(pool) ?? 0) + 1);
      poolExhaustedCount.set(pool, (poolExhaustedCount.get(pool) ?? 0) + 1);
    }
    if (summary.allAtLimit) {
      atLimitCount += 1;
      if (groups.some((group) => !group.blocked)) readyResets += 1;
    } else if (!hotPaceLabel) {
      const pace = paceVisual(summary.effectiveCell.segment.window.pacing);
      if (pace?.tone === "hot") hotPaceLabel = pace.label;
    }
  }

  const globallyExhaustedPools = [...poolExhaustedCount.entries()]
    .filter(([pool, exhausted]) => exhausted >= (poolActiveCount.get(pool) ?? 0))
    .map(([pool]) => pool);

  let statusPill: TileStatusPill | null = null;
  if (atLimitCount > 0 && atLimitCount >= activeCount) {
    statusPill = { label: "Limit hit", tone: "hot" };
  } else if (atLimitCount > 0) {
    statusPill = { label: `${atLimitCount} of ${activeCount} at limit`, tone: "warn" };
  } else if (globallyExhaustedPools.length > 0) {
    const label = partialPoolLimitLabel(globallyExhaustedPools, maxPoolCount);
    statusPill = {
      label,
      tone: "warn",
      title: `${globallyExhaustedPools.join(", ")} limit used up · other models still available`,
    };
  } else if (hotPaceLabel) {
    statusPill = { label: hotPaceLabel, tone: "hot" };
  }

  // True when the partial-limit pill already names the full row count, so the footer can skip "N accounts".
  const pillNamesEveryRow = atLimitCount > 0 && atLimitCount < activeCount && activeCount === rows.length;
  return { totalResets, readyResets, statusPill, pillNamesEveryRow, remoteMachineLabel };
}

function renderEmptyStat(dim: boolean, status: UsageProviderStatus | null) {
  if (dim) return <div className="usage-bento-empty" data-tone="warn">Sign-in needed</div>;
  if (status?.state === "error") return <div className="usage-bento-empty" data-tone="warn">Couldn't refresh</div>;
  return <div className="usage-bento-empty">Waiting…</div>;
}

export function ProviderBentoTile({
  provider,
  trayId,
  windows,
  accounts,
  connection,
  status,
  hasAlert,
  expanded,
  wide,
  theme,
  nowMs,
  onToggle,
  onNavigate,
}: {
  provider: UsageProvider;
  trayId: string;
  windows: UsageWindow[];
  accounts: UsageAccountView[];
  connection: AiProviderConnectionStatus | null;
  status: UsageProviderStatus | null;
  hasAlert: boolean;
  expanded: boolean;
  wide: boolean;
  theme: ThemeId;
  nowMs: number;
  onToggle: () => void;
  onNavigate?: () => void;
}) {
  const providerLabel = humanizeProvider(provider);
  const brandColor = providerColor(provider, theme);
  const headerPreferences = useUsageHeaderPreferences();
  const shownInHeader = headerPreferences.providers[provider];
  const machineName = useUsageMachineName();

  const isAuthed = connection?.authAvailable !== false;
  const isUsageUnauthed = status?.state === "unauthed";
  const dim = windows.length === 0 && (!isAuthed || isUsageUnauthed);
  const usageUrl = status?.accountUrl ?? usageProviderAccountUrl(provider);
  const sourceLine = providerSourceLine(status, nowMs);

  const cards = useMemo(
    () => orderLimitCards(buildLimitCards(provider, windows, accounts, nowMs)),
    [provider, windows, accounts, nowMs],
  );
  const rows = useMemo(
    () => buildAccountRows(provider, windows, accounts, nowMs),
    [provider, windows, accounts, nowMs],
  );

  const { primary } = selectPrimaryAndSecondaryCards(cards);
  const left = primary ? Math.round(primary.percentLeft) : null;
  const level = primary ? usageLeftLevel(primary.percentLeft) : undefined;
  // The reset that gives something back first: an unused account's 100%
  // bucket reports a placeholder reset that would otherwise beat the
  // exhausted account's real one. Any reset when nothing restores.
  const soonestResetMs = soonestRestoreMs(primary);

  /**
   * The windows the hero does not show, at a glance: the 5-hour of the hero's
   * own family (the hourly the user asked to see without opening the tile),
   * then another family's weekly (Antigravity's Claude & GPT beside Gemini),
   * then a monthly. Two fit on a half-width tile; a third would wrap.
   */
  const secondaryWindows = useMemo(() => {
    if (!primary) return [];
    const others = cards.filter((card) => card !== primary);
    const familyOf = (card: (typeof cards)[number]) => usageWindowFamily({ label: card.label });
    const primaryFamily = familyOf(primary);
    const tightest = (pick: (card: (typeof cards)[number]) => boolean) =>
      others.filter(pick).sort((a, b) => a.percentLeft - b.percentLeft)[0];
    // Select by the stored window type, not the display label: a short window
    // with its own duration reads "1-hour" or "1.5-hour", not "5-hour".
    const typeOf = (card: (typeof cards)[number]) => card.segments[0]?.window.windowType;
    const isShort = (card: (typeof cards)[number]) => typeOf(card) === "five_hour";
    const isWeekly = (card: (typeof cards)[number]) => typeOf(card) === "weekly";
    const isMonthly = (card: (typeof cards)[number]) => typeOf(card) === "monthly";
    const sameFamilyShort = primaryFamily ? tightest((card) => isShort(card) && familyOf(card) === primaryFamily) : undefined;
    const short = sameFamilyShort ?? tightest(isShort);
    // For split-pool providers, pair the hero pool's 5h with the other pool's
    // tightest window (preferring Weekly on ties so an exhausted weekly pool
    // reads `wk 0%`, while a 5h-only hit reads `5h 0%`).
    const otherFamilyCard = primaryFamily
      ? others
          .filter((card) => familyOf(card) !== primaryFamily)
          .sort((a, b) => a.percentLeft - b.percentLeft || Number(isWeekly(b)) - Number(isWeekly(a)))[0]
      : undefined;
    const weekly = otherFamilyCard ?? tightest(isWeekly);
    const monthly = tightest(isMonthly);
    return [short, weekly, monthly]
      .filter((card, index, list): card is (typeof cards)[number] => Boolean(card) && list.indexOf(card) === index)
      .slice(0, 2);
  }, [cards, primary]);

  const { totalResets, readyResets, statusPill, pillNamesEveryRow, remoteMachineLabel } = useMemo(
    () => summarizeRows(rows, machineName),
    [rows, machineName],
  );

  const footerBits: string[] = [];
  if (rows.length > 1) {
    // "1 of 2 at limit" already says how many accounts there are.
    if (!pillNamesEveryRow || readyResets > 0) footerBits.push(`${rows.length} accounts`);
  } else if (remoteMachineLabel) {
    footerBits.push(remoteMachineLabel);
  } else if (totalResets > 0 && readyResets === 0) {
    footerBits.push(`${totalResets} ${totalResets === 1 ? "reset" : "resets"}`);
  }

  const handleOpenSettings = useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation();
      openProviderSettings(provider, onNavigate);
    },
    [onNavigate, provider],
  );

  return (
    <section
      data-provider-limits={provider}
      data-expanded={expanded || undefined}
      data-wide={wide || undefined}
      data-level={level}
      data-alert={hasAlert || undefined}
      className="usage-bento-tile"
      style={{ "--tile-brand": brandColor } as CSSProperties}
    >
      <div className="usage-bento-head" title={sourceLine}>
        <span className="usage-bento-title">
          <ProviderMark provider={provider} size={15} dim={dim} />
          <span className="usage-bento-name">{providerLabel}</span>
        </span>
        <span className="usage-provider-actions">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setUsageProviderVisible(provider, !shownInHeader);
            }}
            aria-label={`${shownInHeader ? "Hide" : "Show"} ${providerLabel} in usage bar`}
            aria-pressed={shownInHeader}
            title={`${shownInHeader ? "Hide" : "Show"} ${providerLabel} in usage bar`}
          >
            {shownInHeader ? <Eye size={12} weight="regular" /> : <EyeSlash size={12} weight="regular" />}
          </button>
          <button
            type="button"
            onClick={handleOpenSettings}
            aria-label={`Open ${providerLabel} settings`}
            title={`${providerLabel} settings`}
          >
            <GearSix size={12} weight="regular" />
          </button>
          {usageUrl ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                openExternalUrl(usageUrl);
              }}
              aria-label={`Open ${providerLabel} limits in browser`}
              title={`Open ${providerLabel} limits in browser`}
            >
              <ArrowSquareOut size={12} weight="regular" />
            </button>
          ) : null}
        </span>
      </div>

      <button
        type="button"
        className="usage-bento-hit"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={expanded ? trayId : undefined}
        aria-label={`${expanded ? "Collapse" : "Expand"} ${providerLabel} details${left != null ? ` · ${left}% left` : ""}${
          secondaryWindows.length > 0
            ? ` · ${secondaryWindows
              .map((card) => {
                const family = windowPoolName({ label: card.label }) ?? usageWindowFamilyName({ label: card.label });
                return `${usageWindowShortKind({ label: card.label })}${family ? ` ${family}` : ""} ${Math.round(card.percentLeft)}%`;
              })
              .join(" · ")}`
            : ""
        }`}
      >
        <div className="usage-bento-hero">
          <div className="usage-bento-stat">
            {left != null ? (
              <>
                <div className={cn("usage-bento-pct", USAGE_NUMERIC_CLASS)} data-level={level}>
                  <span>{left}%</span>
                  <small>left</small>
                </div>
                <div className={cn("usage-bento-win", USAGE_NUMERIC_CLASS)}>
                  {primary?.label}
                  {Number.isFinite(soonestResetMs) ? ` · ${formatCountdown(soonestResetMs)}` : ""}
                </div>
              </>
            ) : (
              renderEmptyStat(dim, status)
            )}
          </div>
          <TileHeadroomRing percentLeft={primary?.percentLeft ?? null} brandColor={brandColor} />
        </div>

        {!wide || secondaryWindows.length > 0 ? (
          <div className="usage-bento-windows">
            {secondaryWindows.length > 0 ? (
              secondaryWindows.map((card) => {
                const kindLabel = usageWindowShortKind({ label: card.label });
                const familyName = windowPoolName({ label: card.label }) ?? usageWindowFamilyName({ label: card.label });
                const pct = Math.round(card.percentLeft);
                return (
                  <span
                    key={card.key}
                    className="usage-bento-window"
                    data-level={usageLeftLevel(card.percentLeft) ?? undefined}
                    title={`${kindLabel}${familyName ? ` · ${familyName}` : ""} · ${pct}% left`}
                  >
                    <UsageWindowMarks window={{ label: card.label }} size={11} />
                    <span className="usage-bento-window-kind">{kindLabel}</span>
                    <b>{pct}%</b>
                  </span>
                );
              })
            ) : left != null ? (
              // Only claim a single window when it is really the only one:
              // `cards` also holds windows the strip does not pick (another
              // app's weekly, cowork), and the tray still lists those.
              <span className="usage-bento-windows-quiet">
                {cards.length === 1
                  ? "Single window"
                  : `${cards.length - 1} more ${cards.length === 2 ? "window" : "windows"}`}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="usage-bento-foot">
          <span className="usage-bento-meta">
            {readyResets > 0 ? (
              <span className="usage-bento-pill" data-tone="ok">Reset ready</span>
            ) : statusPill ? (
              <span className="usage-bento-pill" data-tone={statusPill.tone} title={statusPill.title ?? statusPill.label}>
                <i aria-hidden="true" />
                <span className="truncate">{statusPill.label}</span>
              </span>
            ) : null}
            {footerBits.length > 0 ? (
              <span className={cn("truncate", USAGE_NUMERIC_CLASS)}>{footerBits.join(" · ")}</span>
            ) : left != null && !statusPill && readyResets === 0 ? (
              <span className="truncate">
                {rows[0]?.account?.email ?? status?.accountEmail ?? "This machine"}
              </span>
            ) : null}
          </span>
          <CaretDown
            size={11}
            weight="bold"
            className="usage-bento-caret"
            data-open={expanded || undefined}
            aria-hidden="true"
          />
        </div>
      </button>
    </section>
  );
}

/** A provider with no reading here (`USAGE_READ_ELSEWHERE`): its logo, one line, and the provider's page. */
export function ReadElsewhereRow({
  provider,
  theme,
  onNavigate,
}: {
  provider: UsageProvider;
  theme: ThemeId;
  onNavigate?: () => void;
}) {
  const providerLabel = humanizeProvider(provider);
  const brandColor = providerColor(provider, theme);
  const url = usageProviderAccountUrl(provider);
  const elsewhere = USAGE_READ_ELSEWHERE[provider];
  return (
    <section
      data-provider-limits={provider}
      data-wide="true"
      className="usage-bento-tile"
      style={{ "--tile-brand": brandColor } as CSSProperties}
    >
      <div className="usage-bento-head">
        <span className="usage-bento-title">
          <ProviderMark provider={provider} size={15} />
          <span className="usage-bento-name">{providerLabel}</span>
        </span>
        <span className="usage-provider-actions">
          <button
            type="button"
            onClick={() => openProviderSettings(provider, onNavigate)}
            aria-label={`Open ${providerLabel} settings`}
            title={`${providerLabel} settings`}
          >
            <GearSix size={12} weight="regular" />
          </button>
          {url ? (
            <button
              type="button"
              onClick={() => openExternalUrl(url)}
              aria-label={`Open ${providerLabel} limits in browser`}
              title={`Open ${providerLabel} limits in browser`}
            >
              <ArrowSquareOut size={12} weight="regular" />
            </button>
          ) : null}
        </span>
      </div>
      <div className="usage-footnote px-2.5 pb-2.5">
        {`${BRAND.NAME} has no ${providerLabel} reading on this machine. ${elsewhere?.where ?? ""}`}
        {(elsewhere?.links ?? []).map((link) => (
          <span key={link.url}>
            {" "}
            <button
              type="button"
              onClick={() => openExternalUrl(link.url)}
              className="underline underline-offset-2 hover:text-fg"
            >
              {link.label}
            </button>
          </span>
        ))}
      </div>
    </section>
  );
}
