import type { GitHubCredentialSource, GitHubRateLimitState } from "../../../shared/types/git";
import type { Logger } from "../logging/logger";
import { readGitHubRateLimitState } from "./githubRateLimit";

/**
 * In-process accounting for every GitHub request ADE spends.
 *
 * ADE has always logged the requests that *failed*, which is exactly the wrong
 * half: an incident that burns thousands of requests is made of successful ones,
 * and the logs could not attribute a single one of them. This module counts all
 * of them — success included — and summarizes the counts periodically so a burn
 * can be attributed after the fact without re-running anything.
 *
 * It is deliberately a plain `Map` of integers with no external dependency, no
 * persistence, and no per-request allocation beyond one string key: it sits on
 * the hot path of every REST and GraphQL call.
 *
 * These are local operational logs (see `docs/logging.md`) and never product
 * analytics — a per-request counter is precisely the high-frequency mechanic
 * that document says to aggregate locally instead of capturing.
 *
 * The summary is MACHINE-subject, not project-subject: a GitHub quota belongs
 * to a credential on this computer, and every project runtime spends the same
 * one. `docs/logging.md` is explicit that such events go to the machine sink —
 * `desktop-main.jsonl` on desktop, `brain.jsonl` in the daemon — so each owner
 * registers a resolver for its own machine logger rather than handing over
 * whichever project logger it happens to hold.
 */

export const GITHUB_REQUEST_USAGE_SUMMARY_INTERVAL_MS = 10 * 60_000;
/** Bounds one log line. The counts are long-tailed; the tail is noise. */
const GITHUB_REQUEST_USAGE_SUMMARY_MAX_BUCKETS = 40;

/**
 * `304` is counted apart from `2xx` on purpose: conditional responses are free
 * against GitHub's quota, so their share is the measure of how well ADE's ETag
 * caching is working.
 */
export type GithubRequestOutcome =
  | "2xx"
  | "304"
  | "3xx"
  | "4xx_rate_limit"
  | "4xx_other"
  | "5xx"
  | "transport_error";

export type GithubRequestTokenSource = GitHubCredentialSource | "unknown";

export type GithubRequestAccountingContext = {
  /** Caller purpose, when the caller has one. Otherwise derived from the URL. */
  component?: string | null;
  tokenSource?: GithubRequestTokenSource | null;
};

/**
 * The key space must stay bounded no matter what a caller passes, because every
 * distinct component becomes a `Map` entry that lives for the life of the
 * process. A tag that is not a short lower-case identifier is not a purpose
 * name — it is a path, an id, or an error string — and is refused.
 */
const COMPONENT_TAG_PATTERN = /^[a-z0-9_]{1,40}$/;

function sanitizeComponent(component: string | null | undefined): string | null {
  const trimmed = component?.trim();
  if (!trimmed) return null;
  return COMPONENT_TAG_PATTERN.test(trimmed) ? trimmed : "unknown";
}

type LatestRateLimit = {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  resource: string | null;
  observedAt: string;
};

const KEY_SEPARATOR = "\u0000";

let resolveMachineLogger: (() => Logger) | null = null;
let summaryTimer: NodeJS.Timeout | null = null;
let exitHookInstalled = false;
let windowCounts = new Map<string, number>();
let cumulativeCounts = new Map<string, number>();
let windowStartedAtMs = Date.now();
let startedAtMs = Date.now();
const latestRateLimitByTokenSource = new Map<GithubRequestTokenSource, LatestRateLimit>();

/**
 * Repository sub-resources worth naming. Anything else collapses into
 * `repo_other` so a path segment ADE does not know about — a numeric id, a
 * branch name — can never widen the key space.
 */
const REPOSITORY_COMPONENT_SEGMENTS: ReadonlySet<string> = new Set([
  "actions",
  "branches",
  "check-runs",
  "check-suites",
  "collaborators",
  "commits",
  "compare",
  "contents",
  "git",
  "hooks",
  "issues",
  "labels",
  "merges",
  "pulls",
  "releases",
  "statuses",
]);

export function githubRequestComponentForPath(pathname: string): string {
  const path = (pathname.split("?")[0] ?? "").trim();
  if (path === "/graphql") return "graphql";
  if (path === "/rate_limit") return "rate_limit";
  if (path === "/user" || path.startsWith("/user/")) return "user";
  if (path.startsWith("/users/")) return "users";
  if (path.startsWith("/search/")) return "search";
  if (path.startsWith("/orgs/")) return "orgs";
  if (path.startsWith("/notifications")) return "notifications";
  if (path.startsWith("/login/")) return "oauth";
  if (path.startsWith("/app") || path.startsWith("/installation")) return "app";
  const repository = /^\/repos\/[^/]+\/[^/]+(?:\/([^/]+))?/.exec(path);
  if (repository) {
    const segment = repository[1];
    if (!segment) return "repo";
    return REPOSITORY_COMPONENT_SEGMENTS.has(segment)
      ? `repo_${segment.replace(/-/g, "_")}`
      : "repo_other";
  }
  return "other";
}

function componentForUrl(url: string): string {
  try {
    return githubRequestComponentForPath(new URL(url).pathname);
  } catch {
    return "other";
  }
}

/**
 * GitHub reports a spent quota two ways: `429`, and `403` with either an
 * exhausted `x-ratelimit-remaining` (primary limit) or a `retry-after`
 * (secondary limit). All three are the same fact for accounting.
 */
export function githubRequestOutcomeForStatus(
  status: number,
  headers?: Pick<Headers, "get">,
): GithubRequestOutcome {
  if (status === 304) return "304";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 500) return "5xx";
  if (status === 429) return "4xx_rate_limit";
  if (status === 403 && headers) {
    const remaining = headers.get("x-ratelimit-remaining")?.trim();
    if (remaining === "0") return "4xx_rate_limit";
    if ((headers.get("retry-after")?.trim() ?? "") !== "") return "4xx_rate_limit";
  }
  return "4xx_other";
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function record(args: {
  component: string;
  tokenSource: GithubRequestTokenSource;
  outcome: GithubRequestOutcome;
}): void {
  const key = `${args.component}${KEY_SEPARATOR}${args.tokenSource}${KEY_SEPARATOR}${args.outcome}`;
  bump(windowCounts, key);
  bump(cumulativeCounts, key);
}

function noteRateLimit(
  tokenSource: GithubRequestTokenSource,
  rateLimit: GitHubRateLimitState | null,
): void {
  if (!rateLimit) return;
  if (rateLimit.remaining == null && rateLimit.resetAt == null) return;
  latestRateLimitByTokenSource.set(tokenSource, {
    limit: rateLimit.limit,
    remaining: rateLimit.remaining,
    resetAt: rateLimit.resetAt,
    resource: rateLimit.resource,
    observedAt: new Date().toISOString(),
  });
}

export function recordGithubRequestResponse(args: {
  url: string | URL;
  context?: GithubRequestAccountingContext | null;
  status: number;
  /** The response headers, already parsed nearby — never a second request. */
  headers: Pick<Headers, "get">;
}): void {
  const tokenSource = args.context?.tokenSource ?? "unknown";
  record({
    component: sanitizeComponent(args.context?.component) ?? componentForUrl(String(args.url)),
    tokenSource,
    outcome: githubRequestOutcomeForStatus(args.status, args.headers),
  });
  noteRateLimit(tokenSource, readGitHubRateLimitState(args.headers));
}

export function recordGithubRequestTransportFailure(args: {
  url: string | URL;
  context?: GithubRequestAccountingContext | null;
}): void {
  record({
    component: sanitizeComponent(args.context?.component) ?? componentForUrl(String(args.url)),
    tokenSource: args.context?.tokenSource ?? "unknown",
    outcome: "transport_error",
  });
}

function totalOf(map: Map<string, number>): number {
  let total = 0;
  for (const count of map.values()) total += count;
  return total;
}

function byOutcome(map: Map<string, number>): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const [key, count] of map) {
    const outcome = key.split(KEY_SEPARATOR)[2] ?? "unknown";
    totals[outcome] = (totals[outcome] ?? 0) + count;
  }
  return totals;
}

export function emitGithubRequestUsageSummary(
  reason: "interval" | "shutdown" | "manual",
): void {
  if (!resolveMachineLogger) return;
  const windowTotal = totalOf(windowCounts);
  // A window in which ADE spent nothing carries no information, and an idle
  // desktop would otherwise write this line forever.
  if (windowTotal === 0) return;
  // Resolved here rather than at configure time: the machine sink opens a file,
  // and a process that never spends a GitHub request should never open it.
  let activeLogger: Logger;
  try {
    activeLogger = resolveMachineLogger();
  } catch {
    // A log sink is never worth failing a request path over.
    return;
  }

  const sorted = Array.from(windowCounts.entries()).sort((a, b) => b[1] - a[1]);
  const buckets = sorted.slice(0, GITHUB_REQUEST_USAGE_SUMMARY_MAX_BUCKETS).map(([key, count]) => {
    const [component, tokenSource, outcome] = key.split(KEY_SEPARATOR);
    return { component, tokenSource, outcome, count };
  });
  const nowMs = Date.now();
  activeLogger.info("github.request_usage_summary", {
    reason,
    windowMs: nowMs - windowStartedAtMs,
    windowStartedAt: new Date(windowStartedAtMs).toISOString(),
    windowTotal,
    windowByOutcome: byOutcome(windowCounts),
    buckets,
    truncatedBuckets: Math.max(0, sorted.length - buckets.length),
    cumulativeTotal: totalOf(cumulativeCounts),
    cumulativeByOutcome: byOutcome(cumulativeCounts),
    cumulativeSince: new Date(startedAtMs).toISOString(),
    rateLimits: Object.fromEntries(latestRateLimitByTokenSource),
  });
  if (reason === "shutdown") activeLogger.flushSync?.();
  windowCounts = new Map();
  windowStartedAtMs = nowMs;
}

/**
 * Binds the machine-scoped summary sink and arms the ten-minute emitter.
 *
 * Takes a resolver, not a logger: the GitHub service is constructed once per
 * project, and the logger it holds is project-scoped or (in the multi-project
 * RPC server) a no-op. A resolver lets each app name its machine sink
 * (`GithubServiceHost.machineLogger`) without opening it until there is
 * something to write.
 *
 * Idempotent: a second construction must not stack timers.
 */
export function configureGithubRequestAccounting(nextLogger: () => Logger): void {
  resolveMachineLogger = nextLogger;
  if (!summaryTimer) {
    summaryTimer = setInterval(() => {
      emitGithubRequestUsageSummary("interval");
    }, GITHUB_REQUEST_USAGE_SUMMARY_INTERVAL_MS);
    summaryTimer.unref?.();
  }
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // The window that explains a burn is the one still in memory when the process
  // ends, so flush it on the way out rather than losing up to ten minutes.
  process.once("exit", () => {
    emitGithubRequestUsageSummary("shutdown");
  });
}

/** Test seam: drops counters, the timer, and the bound sink resolver. */
export function resetGithubRequestAccounting(): void {
  if (summaryTimer) {
    clearInterval(summaryTimer);
    summaryTimer = null;
  }
  resolveMachineLogger = null;
  windowCounts = new Map();
  cumulativeCounts = new Map();
  latestRateLimitByTokenSource.clear();
  windowStartedAtMs = Date.now();
  startedAtMs = windowStartedAtMs;
}
