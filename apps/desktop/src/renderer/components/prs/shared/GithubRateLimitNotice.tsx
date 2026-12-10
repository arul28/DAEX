import { useEffect, useState, type CSSProperties } from "react";
import type { GitHubRequestBudget, OpenProjectBinding } from "../../../../shared/types";
import { BRAND } from "../../../../shared/brand";
import { Banner } from "../../ui/notice/Banner";

/**
 * "GitHub is rate limited, showing saved state", wherever PR data is shown.
 *
 * When GitHub refuses for a spent quota, or the brain holds its background
 * reads back to keep the last 500 requests for people, PR surfaces keep
 * showing what the brain read last (`prGithubReadCache.ts` answers refused
 * reads from saved). That used to be silent everywhere but a failed Refresh,
 * so a stale check or review state looked current.
 *
 * One read of the brain's request budget per machine (`github.getRequestBudget`,
 * no GitHub request: it reads the brain's own credential health) answers every
 * surface on screen: on the first one to mount, when the window comes back
 * into view, and once a minute while any is mounted. The PRs page's poll brake
 * publishes what it reads here too (`publishGithubRequestBudget`).
 */

const REFRESH_MS = 60_000;

type BudgetWatch = {
  pin: OpenProjectBinding | null;
  listeners: Set<() => void>;
  budget: GitHubRequestBudget | null;
  timer: number | null;
  reading: boolean;
};

const watches = new Map<string, BudgetWatch>();
const pinKeyOf = (pin: OpenProjectBinding | null | undefined): string => pin?.key ?? "";

function notify(watch: BudgetWatch): void {
  for (const listener of watch.listeners) listener();
}

async function readBudget(watch: BudgetWatch): Promise<void> {
  if (watch.reading) return;
  watch.reading = true;
  try {
    // Optional: an older brain has no budget read.
    const budget = await window.ade?.github?.getRequestBudget?.(watch.pin).catch(() => null);
    if (budget) {
      watch.budget = budget;
      notify(watch);
    }
  } finally {
    watch.reading = false;
  }
}

function onVisible(): void {
  if (document.visibilityState !== "visible") return;
  for (const watch of watches.values()) void readBudget(watch);
}

/** What the PRs page's poll brake read, so this does not read it again. */
export function publishGithubRequestBudget(pin: OpenProjectBinding | null, budget: GitHubRequestBudget): void {
  const watch = watches.get(pinKeyOf(pin));
  if (!watch) return;
  watch.budget = budget;
  notify(watch);
}

function subscribe(pin: OpenProjectBinding | null, listener: () => void): () => void {
  const key = pinKeyOf(pin);
  let watch = watches.get(key);
  if (!watch) {
    watch = { pin, listeners: new Set(), budget: null, timer: null, reading: false };
    watches.set(key, watch);
    if (watches.size === 1) document.addEventListener("visibilitychange", onVisible);
  }
  const current = watch;
  current.listeners.add(listener);
  if (current.listeners.size === 1) {
    void readBudget(current);
    current.timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void readBudget(current);
    }, REFRESH_MS);
  }
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;
    if (current.timer != null) window.clearInterval(current.timer);
    watches.delete(key);
    if (watches.size === 0) document.removeEventListener("visibilitychange", onVisible);
  };
}

function formatUntil(iso: string): string | null {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The sentence for `budget`, or null while GitHub reads go through. */
export function githubRateLimitNoticeText(budget: GitHubRequestBudget | null, nowMs = Date.now()): string | null {
  if (!budget) return null;
  const future = (iso: string | null): iso is string => Boolean(iso && Date.parse(iso) > nowMs);
  if (budget.failureKind === "rate_limited") {
    const until = future(budget.retryAt) ? formatUntil(budget.retryAt) : null;
    return `GitHub is rate limited${until ? ` until ${until}` : ""}. Showing what ${BRAND.NAME} read last.`;
  }
  if (future(budget.pausedUntil)) {
    const until = formatUntil(budget.pausedUntil);
    return `GitHub requests are almost used up${until ? ` until ${until}` : ""}, so ${BRAND.NAME} is not refreshing in the background. Showing what it read last.`;
  }
  return null;
}

/** The notice for the machine `pin` names (null: the window's own), or null. */
export function useGithubRateLimitNotice(pin: OpenProjectBinding | null | undefined, enabled = true): string | null {
  const key = pinKeyOf(pin);
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribe(pin ?? null, () => setVersion((value) => value + 1));
    // The pin object can be new on every render; its key is what names the machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return enabled ? githubRateLimitNoticeText(watches.get(key)?.budget ?? null) : null;
}

/** The notice as a quiet inline banner, or nothing while GitHub reads go through. */
export function GithubRateLimitNotice({
  pin,
  style,
}: {
  pin: OpenProjectBinding | null | undefined;
  style?: CSSProperties;
}): JSX.Element | null {
  const text = useGithubRateLimitNotice(pin);
  if (!text) return null;
  return (
    <Banner
      layout="inline"
      announce={false}
      style={style}
      model={{ id: "github-rate-limited", tone: "warning", title: text }}
    />
  );
}

/**
 * The notice as one quiet line, for hover cards and compact panes. Rendered
 * only while the card is open, so it reads the budget only when someone looks.
 */
export function GithubRateLimitLine({
  pin,
  className,
}: {
  pin: OpenProjectBinding | null | undefined;
  className?: string;
}): JSX.Element | null {
  const text = useGithubRateLimitNotice(pin);
  if (!text) return null;
  return (
    <span
      role="note"
      className={className ?? "block px-3 py-1.5 text-[11px] leading-snug"}
      style={{ color: "var(--color-warning)" }}
    >
      {text}
    </span>
  );
}
