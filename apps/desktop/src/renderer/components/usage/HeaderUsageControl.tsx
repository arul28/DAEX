import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Gauge } from "@phosphor-icons/react";
import type {
  AiProviderConnections,
  UsageProvider,
  UsageSnapshot,
} from "../../../shared/types";
import { subscribeUsagePopoverRequests } from "../../lib/usagePopover";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { cn } from "../ui/cn";
import { HeaderSheet } from "../app/HeaderSheet";
import {
  type LimitCard,
  type UsageAccountView,
  buildAccountRows,
  buildLimitCards,
  headerUsageProviders,
  orderLimitCards,
  poolAccounts,
  quotaPopoverProviders,
  selectPrimaryAndSecondaryCards,
} from "./usageLimitModel";
import {
  USAGE_HAIRLINE_CLASS,
  USAGE_NUMERIC_CLASS,
  USAGE_OVERLAY_BG_CLASS,
  USAGE_TEXT,
  usageHeadroomTone,
  usageLeftLevel,
  usageLeftLevelColor,
} from "./usageDesign";
import { providerColor } from "./providerColors";
import { formatUpdatedAge } from "./usageWindowFormat";
import { useAppStore } from "../../state/appStore";
import {
  ADE_BROWSER_VIEW_OCCLUSION_END_EVENT,
  ADE_BROWSER_VIEW_OCCLUSION_START_EVENT,
} from "../../lib/workSidebarBrowserResize";
import { useUsageSnapshot } from "./useUsageSnapshot";
import { useUsageHeaderPreferences } from "./usageHeaderPreferences";
import { humanizeProvider } from "./usageProviderNames";
import { HeaderCloudRing, headerCloudTitle } from "./HeaderCloudMeter";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { LazyUsageProviderLogo as ProviderLogo } from "./LazyUsageProviderLogo";

const HeaderUsagePopoverContent = lazy(() =>
  import("./HeaderUsagePopoverContent").then((m) => ({ default: m.HeaderUsagePopoverContent })),
);

const WARNING_COLOR = "var(--color-warning)";

const HEADER_USAGE_PROVIDER_STATUS_REFRESH_MS = 300_000;

type HeaderUsageWindowSummary = {
  /** False until the first snapshot lands; a missing window then reads "…". */
  loaded: boolean;
  fiveHourPercent: number | null;
  planPercent: number | null;
  planLabel: "wk" | "mo" | "5h";
  /** A split bucket's group ("Gemini"), for the title; null for one window per type. */
  planGroup: string | null;
  fiveHourGroup: string | null;
  /** Other independent model pools (e.g. Antigravity's Claude & GPT beside Gemini) for the tooltip. */
  otherPools: Array<{ group: string; percentLeft: number }>;
  /** Account rows the tile counts for this provider ("2 accounts"). */
  accountCount: number;
};

/**
 * A split bucket's group name for the chip's title ("Gemini" from "Weekly ·
 * Gemini"); null for an account-wide window, which needs none. The chip itself
 * shows only "wk 10%", and with two independent weeklies that number alone
 * would not say which allowance it is.
 */
function cardGroup(card: LimitCard | null | undefined): string | null {
  // The window's own label, not the card's: an account-wide window has none,
  // while the card names it "Weekly".
  const label = card?.segments[0]?.window.label?.trim();
  if (!label) return null;
  const separator = label.indexOf(" · ");
  return separator >= 0 ? label.slice(separator + 3).trim() || null : label;
}

/**
 * The chip's numbers, read from the same cards as the popover's bento tile:
 * `buildLimitCards` pools every account (an exhausted login and a fresh one
 * read 50% left, not whichever window the provider listed first), and
 * `selectPrimaryAndSecondaryCards` picks the window the tile's hero shows —
 * the account-wide weekly, else the tightest weekly bucket (Antigravity's
 * Gemini or Claude & GPT), else the monthly. The ring and the tile can then
 * never disagree about one provider.
 */
function headerUsageFor(
  snapshot: UsageSnapshot | null,
  accounts: UsageAccountView[],
  provider: UsageProvider,
  nowMs = Date.now(),
): HeaderUsageWindowSummary {
  if (!snapshot) {
    return {
      loaded: false,
      fiveHourPercent: null,
      planPercent: null,
      planLabel: "wk",
      planGroup: null,
      fiveHourGroup: null,
      otherPools: [],
      accountCount: 0,
    };
  }
  const cards = orderLimitCards(buildLimitCards(provider, snapshot.windows, accounts, nowMs));
  const { primary } = selectPrimaryAndSecondaryCards(cards);
  const typeOf = (card: LimitCard) => card.segments[0]?.window.windowType;
  const primaryType = primary ? typeOf(primary) : null;
  const planGroup = cardGroup(primary);
  // Account-wide short window when present; for a named pool (Antigravity),
  // stay scoped to that pool's short window because `otherPools` already
  // summarizes sibling pools (avoiding duplicate tooltip entries).
  const shortCards = cards.filter((card) => card !== primary && typeOf(card) === "five_hour");
  const fiveHour = shortCards.find((card) => !cardGroup(card))
    ?? (planGroup
      ? shortCards.find((card) => cardGroup(card) === planGroup) ?? null
      : shortCards.reduce<LimitCard | null>(
          (tightest, card) => (!tightest || card.percentLeft < tightest.percentLeft ? card : tightest),
          null,
        ));
  const otherPoolMin = new Map<string, number>();
  if (planGroup) {
    for (const card of cards) {
      const group = cardGroup(card);
      if (!group || group === planGroup) continue;
      const current = otherPoolMin.get(group);
      if (current === undefined || card.percentLeft < current) otherPoolMin.set(group, card.percentLeft);
    }
  }
  const otherPools = [...otherPoolMin.entries()].map(([group, percentLeft]) => ({
    group,
    percentLeft: Math.max(0, Math.min(100, Math.round(percentLeft))),
  }));
  return {
    loaded: true,
    fiveHourPercent: fiveHour ? fiveHour.percentUsed : null,
    planPercent: primary ? primary.percentUsed : null,
    planLabel: primaryType === "monthly" ? "mo" : primaryType === "five_hour" ? "5h" : "wk",
    planGroup,
    fiveHourGroup: cardGroup(fiveHour),
    otherPools,
    accountCount: buildAccountRows(provider, snapshot.windows, accounts, nowMs).length,
  };
}

/**
 * Headroom, matching the popup ("19% left"). The ring and the accessible name
 * both use this number. The bar used to print the consumed share, so the same
 * window read "wk 81%" in the top bar and "wk 19% left" one click later.
 */
function headroomPercent(percentUsed: number | null): number | null {
  if (percentUsed == null) return null;
  return Math.max(0, Math.min(100, Math.round(100 - percentUsed)));
}

function headroomLabel(percentUsed: number | null): string {
  const left = headroomPercent(percentUsed);
  return left == null ? "…" : `${left}% left`;
}

function formatUsageTitle(provider: UsageProvider, usage: HeaderUsageWindowSummary): string {
  const group = (name: string | null) => (name ? ` · ${name}` : "");
  const plan = `${usage.planLabel} ${headroomLabel(usage.planPercent)}${group(usage.planGroup)}`;
  // Only the windows the provider reports. Before the first snapshot Claude and
  // Codex hold a "5h …" slot; once it lands, an account with no five-hour
  // window (idle, or a plan without one) does not get a phantom one.
  const fiveHourPending = !usage.loaded && (provider === "claude" || provider === "codex");
  const other = usage.otherPools.map((pool) => `${pool.group} ${pool.percentLeft}% left`).join(" · ");
  const otherSuffix = other ? ` · ${other}` : "";
  const accounts = usage.accountCount > 1 ? ` · ${usage.accountCount} accounts` : "";
  if (usage.fiveHourPercent != null || fiveHourPending) {
    return `${plan}, 5h ${headroomLabel(usage.fiveHourPercent)}${group(usage.fiveHourGroup)}${otherSuffix}${accounts}`;
  }
  return `${plan}${otherSuffix}${accounts}`;
}

function formatUpdatedAgo(snapshot: UsageSnapshot | null, nowMs: number): string {
  const age = formatUpdatedAge(snapshot?.lastPolledAt, nowMs);
  return age === "not updated" ? "" : `updated ${age}`;
}

// A quiet, non-destructive warning: data is being shown, but the last refresh
// failed, needs re-authentication, or has nothing yet — scoped to providers
// actually visible in the popover so hidden stale unauthed extras never raise a
// phantom warning dot.
function usageWarning(
  snapshot: UsageSnapshot | null,
  visibleProviders: readonly UsageProvider[],
): { warn: boolean; detail: string | null } {
  const issues: string[] = [];
  if (snapshot?.spendControlReached === true) {
    issues.push("Codex spending cap reached");
  }
  const statuses = snapshot?.providerStatus;
  if (statuses) {
    const visible = new Set<string>(visibleProviders);
    for (const [provider, status] of Object.entries(statuses)) {
      if (status && status.state !== "ok" && visible.has(provider)) {
        issues.push(status.message ?? `${humanizeProvider(provider)} unavailable`);
      }
    }
  }
  return { warn: issues.length > 0, detail: issues.length > 0 ? issues.join(" · ") : null };
}

const USAGE_RING_SIZE = 22;
const USAGE_RING_STROKE = 1.5;
const USAGE_RING_LOGO = 16;

/**
 * One provider mark, drawn tight around the logo.
 *
 * The pale arc is what has been used. It starts at 12 o'clock and grows
 * clockwise as usage goes up. What is left is drawn in the provider's colour,
 * turning amber at 20% left and red at 5% (`usageLeftLevel`) — the same rule
 * as the home screen's rings. The pale tint is opaque and much lighter, so a small
 * change in the week is visible. A provider with no week uses its month.
 */
function HeaderProviderUsageRing({
  provider,
  usage,
}: {
  provider: UsageProvider;
  usage: HeaderUsageWindowSummary;
}) {
  const theme = useAppStore((state) => state.theme);
  const left = headroomPercent(usage.planPercent);
  // Same rule as the home rings: the provider's colour, amber at 20% left, red at 5%.
  const color = left == null
    ? "var(--color-muted-fg)"
    : usageLeftLevelColor(usageLeftLevel(left), providerColor(provider, theme));
  const used = left == null ? null : 100 - left;
  const center = USAGE_RING_SIZE / 2;
  const radius = (USAGE_RING_SIZE - USAGE_RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const usedDash = used == null ? 0 : (used / 100) * circumference;
  // Pale and opaque, far from the headroom colour. On a dark header that is almost
  // white; on a light header a near-white arc would vanish, so the light
  // theme stays a pale tint of the page instead.
  const unshaded = theme === "light"
    ? `color-mix(in srgb, ${color} 14%, #eceae6)`
    : `color-mix(in srgb, ${color} 8%, white)`;
  const title = `${humanizeProvider(provider)} ${formatUsageTitle(provider, usage)}`;
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: USAGE_RING_SIZE, height: USAGE_RING_SIZE }}
      title={title}
      data-usage-provider={provider}
      data-usage-window={usage.planLabel}
      data-usage-left={left == null ? "" : String(left)}
      data-usage-tone={left == null ? "" : usageHeadroomTone(left)}
      data-usage-unshaded={used == null ? "" : String(used)}
    >
      <svg
        width={USAGE_RING_SIZE}
        height={USAGE_RING_SIZE}
        viewBox={`0 0 ${USAGE_RING_SIZE} ${USAGE_RING_SIZE}`}
        aria-hidden="true"
      >
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          stroke={left == null ? unshaded : color}
          strokeWidth={USAGE_RING_STROKE}
        />
        {used != null && used > 0 ? (
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke={unshaded}
            strokeWidth={USAGE_RING_STROKE}
            strokeDasharray={used >= 100 ? undefined : `${usedDash} ${circumference - usedDash}`}
            transform={`rotate(-90 ${center} ${center})`}
            data-ring-unshaded="true"
          />
        ) : null}
      </svg>
      <span className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
        <ProviderLogo provider={provider} size={USAGE_RING_LOGO} />
      </span>
    </span>
  );
}

export function HeaderUsageControl({
  variant = "chip",
  onMenuActivate,
  deferInitialRead = false,
}: {
  variant?: "chip" | "menu-row";
  onMenuActivate?: () => void;
  deferInitialRead?: boolean;
} = {}) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  useEffect(() => {
    if (open) setHasOpened(true);
  }, [open]);
  // Other surfaces (the welcome page's usage summary) ask the chip to open.
  // Only the chip answers: the menu-row copy lives inside a closed menu.
  useEffect(() => {
    if (variant !== "chip") return undefined;
    return subscribeUsagePopoverRequests(() => setOpen(true));
  }, [variant]);
  const [providerConnections, setProviderConnections] =
    useState<AiProviderConnections | null | undefined>(undefined);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const headerPreferences = useUsageHeaderPreferences();

  // The single subscription behind this surface. The band inside the popover
  // used to own a second one — its own ordering guard, binding generation and
  // refresh path — and hand its snapshot back up through `onSnapshotChange`,
  // so the copy here was only ever overwritten by the copy down there.
  const usage = useUsageSnapshot({
    readSnapshot: !deferInitialRead || open,
    // Demand is raised only while the popover is actually on screen: it tells
    // the adaptive scheduler this surface is being watched, which is not true
    // of a closed popover behind a chip.
    noteDemand: open,
  });
  const { snapshot, refreshing, bindingRevision, refreshNow } = usage;

  // Tick the "updated Xs ago" label only while the popup is open — it is the
  // only place the label is drawn.
  //
  // `snapshot` is a dependency so the clock is re-seeded when one arrives
  // rather than only when the popover opened. Two windows handed the same
  // snapshot then measure its age from the same instant, instead of each from
  // whenever its own popover happened to open.
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [open, snapshot]);

  // A snapshot can arrive while the chip is closed; measure it from the moment
  // it landed, not from when the chip mounted or the popover last opened. The
  // reset timer below then skips only resets that are still ahead.
  useEffect(() => {
    setNowMs(Date.now());
  }, [snapshot]);

  // The header chip is always visible and its pick can change when a named
  // bucket resets, so wake once at the next reset instead of running a clock
  // for a ring. `nowMs` is a dependency so the timer re-arms after it fires.
  useEffect(() => {
    if (!snapshot) return undefined;
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const window of snapshot.windows) {
      const at = Date.parse(window.resetsAt);
      if (Number.isFinite(at) && at > now && at < next) next = at;
    }
    if (!Number.isFinite(next)) return undefined;
    const timer = window.setTimeout(
      () => setNowMs(Date.now()),
      Math.min(6 * 60 * 60_000, Math.max(1_000, next - now + 1_000)),
    );
    return () => window.clearTimeout(timer);
  }, [snapshot, nowMs]);

  // Drop the previous runtime's answer the moment the binding changes, so the
  // old project's meters are not drawn for the fraction of a second the new
  // answer is in flight. Keyed off a ref rather than folded into the fetch
  // effect below, which also re-runs when the popover opens — clearing there
  // would flicker the chips on every open.
  const clearedBindingRef = useRef(bindingRevision);
  useEffect(() => {
    if (clearedBindingRef.current === bindingRevision) return;
    clearedBindingRef.current = bindingRevision;
    setProviderConnections(undefined);
  }, [bindingRevision]);

  const documentVisible = useDocumentVisible();

  const shouldReadProviderStatus = !deferInitialRead || hasOpened;

  // Fetch provider connection status so the header only shows configured
  // Claude/Codex usage meters. Latched on `hasOpened` when deferred so closing
  // the popover never triggers an extra `ai.getStatus()` IPC or restarts the timer.
  useEffect(() => {
    if (!window.ade?.ai?.getStatus) return;
    if (!shouldReadProviderStatus) {
      setProviderConnections(undefined);
      return;
    }
    if (!documentVisible) return;
    // `bindingRevision` is a dependency, not a value: provider connections are
    // resolved by whichever runtime the project is bound to, so a rebind (open
    // a project, connect a remote) has to re-ask. The bare `void` is what keeps
    // it in the dependency array — nothing reads it, and without the reference
    // it reads as an unused dep and gets removed, which silently pins the chips
    // to the previous runtime's answer.
    void bindingRevision;
    const aiBridge = window.ade.ai;
    let cancelled = false;
    const loadProviderStatus = () => {
      aiBridge.getStatus()
        .then((status) => {
          if (!cancelled) setProviderConnections(status.providerConnections ?? null);
        })
        .catch(() => {
          if (!cancelled) setProviderConnections(null);
        });
    };
    loadProviderStatus();
    const interval = window.setInterval(loadProviderStatus, HEADER_USAGE_PROVIDER_STATUS_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [bindingRevision, documentVisible, shouldReadProviderStatus]);

  const detectedProviders = useMemo<UsageProvider[]>(() => headerUsageProviders({
    connections: providerConnections,
    windows: snapshot?.windows,
    statuses: snapshot?.providerStatus,
  }), [providerConnections, snapshot?.windows, snapshot?.providerStatus]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return undefined;
    window.dispatchEvent(new Event(ADE_BROWSER_VIEW_OCCLUSION_START_EVENT));
    return () => {
      window.dispatchEvent(new Event(ADE_BROWSER_VIEW_OCCLUSION_END_EVENT));
    };
  }, [open]);

  // Pooled the same way as the popover's band, so a login read on two
  // machines is one account and the chip's count matches the tile's.
  const pooledAccounts = useMemo(() => poolAccounts(snapshot?.accounts), [snapshot?.accounts]);
  const providersWithUsage = useMemo(
    () => detectedProviders.filter((provider) => headerPreferences.providers[provider]).map((provider) => ({
      provider,
      usage: headerUsageFor(snapshot, pooledAccounts, provider, nowMs),
    })),
    [detectedProviders, headerPreferences.providers, snapshot, pooledAccounts, nowMs],
  );
  const popoverProviders = useMemo<UsageProvider[]>(() => quotaPopoverProviders({
    connections: providerConnections,
    windows: snapshot?.windows,
    statuses: snapshot?.providerStatus,
  }), [providerConnections, snapshot?.windows, snapshot?.providerStatus]);
  const warning = useMemo(() => usageWarning(snapshot, popoverProviders), [snapshot, popoverProviders]);
  const hasErrors = warning.warn;
  const updatedAgo = formatUpdatedAgo(snapshot, nowMs);

  // ADE Cloud's hours come first, for an account ADE Cloud lets in.
  const cloudAccount = useCloudAccount();
  const titleParts = [
    ...(cloudAccount ? [headerCloudTitle(cloudAccount)] : []),
    ...providersWithUsage.map(
      ({ provider, usage }) => `${humanizeProvider(provider)} ${formatUsageTitle(provider, usage)}`,
    ),
  ];
  let buttonTitle: string;
  if (titleParts.length > 0) {
    buttonTitle = `Usage · ${titleParts.join(" · ")}${hasErrors ? " · warnings" : ""}`;
  } else if (hasErrors) {
    buttonTitle = "Usage · warnings";
  } else {
    buttonTitle = "Usage";
  }

  const openUsage = () => {
    setOpen(true);
    onMenuActivate?.();
  };

  const trigger = variant === "menu-row" ? (
    <button
      type="button"
      role="menuitem"
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left font-medium text-muted-fg transition-colors duration-150 hover:bg-muted hover:text-fg",
        USAGE_TEXT.micro,
      )}
      onClick={openUsage}
      title={buttonTitle}
      aria-label={buttonTitle}
      aria-expanded={open}
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      <Gauge
        size={12}
        weight="regular"
        className={cn("shrink-0", hasErrors && "animate-pulse ade-rests-when-idle")}
        style={{ color: hasErrors ? WARNING_COLOR : "var(--color-accent)" }}
      />
      <span className="min-w-0 flex-1 truncate">Usage</span>
      {providersWithUsage.length > 0 ? (
        <span className={cn("shrink-0 text-muted-fg", USAGE_TEXT.micro, USAGE_NUMERIC_CLASS)}>
          {providersWithUsage.map(({ provider, usage }) => (
            `${humanizeProvider(provider)} ${headroomLabel(usage.planPercent)}`
          )).join(" · ")}
        </span>
      ) : null}
    </button>
  ) : (
    <button
      type="button"
      className={cn(
        "ade-shell-control shrink-0 inline-flex items-center gap-0.5 rounded-md px-0.5 py-0.5",
        "font-medium transition-colors duration-150",
        USAGE_TEXT.micro,
      )}
      data-variant="ghost"
      onClick={() => setOpen((value) => !value)}
      title={buttonTitle}
      aria-label={buttonTitle}
      aria-expanded={open}
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      {providersWithUsage.length > 0 || cloudAccount ? (
        <div className="flex flex-nowrap items-center justify-end gap-0.5">
          {cloudAccount ? <HeaderCloudRing state={cloudAccount} /> : null}
          {providersWithUsage.map(({ provider, usage }) => (
            <HeaderProviderUsageRing key={provider} provider={provider} usage={usage} />
          ))}
        </div>
      ) : (
        <Gauge
          size={18}
          weight="regular"
          className={cn(hasErrors && "animate-pulse ade-rests-when-idle")}
          style={{ color: hasErrors ? WARNING_COLOR : "var(--color-accent)" }}
        />
      )}
    </button>
  );

  return (
    <>
      {trigger}

      <HeaderSheet
        open={open}
        panelRef={panelRef}
        bare
        title="Usage"
        width="w-[min(452px,calc(100vw_/_var(--ade-web-zoom-factor,1)_-_24px))]"
        // Bare shell: the cockpit draws its own lightweight integrated rail
        // instead of a heavy modal title bar. Still reads the shell surface
        // token with theme-safe raised fallback for dark and light themes.
        surfaceClassName={cn(
          "overflow-y-auto rounded-2xl border shadow-float",
          USAGE_HAIRLINE_CLASS,
          USAGE_OVERLAY_BG_CLASS,
        )}
        onClose={() => setOpen(false)}
      >
        {open ? (
          <Suspense fallback={null}>
            <HeaderUsagePopoverContent
              cloudAccount={cloudAccount}
              providerConnections={providerConnections}
              nowMs={nowMs}
              usage={usage}
              updatedAgo={updatedAgo}
              warning={warning}
              refreshing={refreshing}
              onRefresh={() => void refreshNow()}
              onClose={() => setOpen(false)}
            />
          </Suspense>
        ) : null}
      </HeaderSheet>
    </>
  );
}

