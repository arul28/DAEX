/**
 * Onboarding & activation facts for product analytics (`ade_feature_used`).
 *
 * - First-run cards (`onboarding_*`): at most one of each a day per install.
 * - Provider/model setup (`provider_setup`): shown, completed, failed with
 *   coarse `provider` and optional `reason`/`error_code` (never prompts/keys).
 * - Cloud computer create (`cloud_computer_create`): started (clicked) or
 *   failed with coarse `reason`/`error_code`.
 * - GitHub connect for the free credits (`free_plan_github_connect`):
 *   `started` (`entry_surface`, `connect_mode` when the click forced one),
 *   `returned` (GitHub sent the person back: `return_status`,
 *   `setup_action`, `connect_mode`), then `unlocked` | `held` | `connected`
 *   once the account and the repositories were read again
 *   (`repos_visible_count_bucket`), or `failed` with coarse `reason`.
 * - Other ways to connect GitHub (`github_connect_fallback_used`): `gh_cli`,
 *   `pat`, or `grant_repos_retry` (GitHub's install page again for repos).
 *
 * Reporting never blocks UI flows. On the hosted web client when no computer
 * is connected yet, events fall back to `captureWebPreConnectFeature` so
 * pre-connect funnel drop-offs are never lost.
 */
import { isWebClientMode } from "../lib/webClientMode";
import { captureWebPreConnectFeature } from "../webclient/preConnectAnalytics";

export type OnboardingAction =
  | "onboarding_welcome_shown"
  | "onboarding_sign_in_shown"
  | "onboarding_agents_shown"
  | "onboarding_agents_done"
  | "onboarding_projects_shown"
  | "onboarding_completed"
  | "onboarding_skipped"
  | "onboarding_tour_completed"
  | "onboarding_tour_skipped";

const KNOWN_ANALYTICS_PROVIDERS = new Set([
  "codex", "openai", "claude", "cursor", "droid", "opencode", "pi", "muse",
  "gemini", "lmstudio", "local", "other", "qwen", "kimi", "grok", "copilot",
  "devin", "antigravity",
]);

const KNOWN_FAILURE_REASONS = new Set([
  "cancelled", "timeout", "expired", "denied", "refused", "network", "auth",
  "permission", "rate_limited", "unavailable", "unsupported", "signed_out",
  "out_of_hours", "github_missing", "github_too_new", "github_used",
  "github_checking", "computer_limit", "tier_limit", "owner_limit",
  "over_plan_limits", "creates_paused", "free_cap", "missing_origin",
  "start_failed", "wrong_account", "cli_missing", "requested", "in_progress", "other",
]);

const SAFE_ERROR_CODE = /^[a-z][a-z0-9_-]{0,47}$/;
const FREE_PLAN_GITHUB_HOLD_STORAGE_KEY = "ade:free-plan-github-hold-flow";
const FREE_PLAN_GITHUB_HOLD_TTL_MS = 30 * 60_000;

function onboardingOutcome(action: OnboardingAction): "opened" | "completed" | "cancelled" {
  if (action === "onboarding_completed" || action === "onboarding_tour_completed" || action === "onboarding_agents_done") return "completed";
  return action === "onboarding_skipped" || action === "onboarding_tour_skipped" ? "cancelled" : "opened";
}

/** A count as PostHog's closed `count_bucket` labels. */
export type CountBucket = "0" | "1" | "2_5" | "6_plus";

/** How many agents were connected, bucketed like every other count. */
export function onboardingCountBucket(count: number): CountBucket {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  return count <= 5 ? "2_5" : "6_plus";
}

export function normalizeAnalyticsProvider(provider: string | null | undefined): string {
  const normalized = (provider ?? "").trim().toLowerCase();
  return KNOWN_ANALYTICS_PROVIDERS.has(normalized) ? normalized : "other";
}

function normalizeFailureReason(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  const normalized = reason.trim().toLowerCase();
  return KNOWN_FAILURE_REASONS.has(normalized) ? normalized : "other";
}

function normalizeErrorCode(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  const normalized = code.trim().toLowerCase();
  return SAFE_ERROR_CODE.test(normalized) ? normalized : undefined;
}

/** Closed GitHub-connect facts on `free_plan_github_connect` (the policy allowlists each value). */
type GithubConnectProps = {
  entry_surface?: GithubConnectEntrySurface;
  connect_mode?: GithubConnectMode;
  setup_action?: "install" | "update" | "request" | "none";
  return_status?: "ok" | "denied" | "error" | "expired" | "requested";
  repos_visible_count_bucket?: ReposVisibleBucket;
};

function emitActivationFeature(input: {
  feature: "onboarding" | "connections";
  action: "provider_setup" | "cloud_computer_create" | "free_plan_github_connect" | "github_connect_fallback_used";
  outcome: string;
  provider?: string;
  reason?: string;
  errorCode?: string;
  github?: GithubConnectProps;
  dedupeKey: string;
  minimumIntervalMs: number;
}): void {
  const github = Object.fromEntries(Object.entries(input.github ?? {}).filter(([, value]) => typeof value === "string" && value)) as Record<string, string>;
  const properties: Record<string, string> = {
    feature: input.feature,
    action: input.action,
    outcome: input.outcome,
    source: "renderer_route",
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.errorCode ? { error_code: input.errorCode } : {}),
    ...github,
  };
  const fallbackWeb = () => {
    if (!isWebClientMode()) return;
    captureWebPreConnectFeature({
      feature: input.feature,
      action: input.action,
      outcome: input.outcome,
      provider: input.provider,
      reason: input.reason,
      errorCode: input.errorCode,
      extra: github,
      dedupeKey: input.dedupeKey,
      dedupeMs: input.minimumIntervalMs,
    });
  };
  try {
    const capture = window.ade?.analytics?.capture;
    if (typeof capture !== "function") {
      fallbackWeb();
      return;
    }
    void capture({
      event: "ade_feature_used",
      properties,
      dedupeKey: input.dedupeKey,
      minimumIntervalMs: input.minimumIntervalMs,
    }).then((result) => {
      if (!result?.accepted && result?.reason === "not_configured") fallbackWeb();
    }, () => {
      fallbackWeb();
    });
  } catch {
    fallbackWeb();
  }
}

export function captureOnboarding(action: OnboardingAction, extra?: { count_bucket: CountBucket }): void {
  const reportFailed = () => console.warn("[onboarding] step could not be reported", action);
  try {
    void window.ade?.analytics?.capture({
      event: "ade_feature_used",
      properties: { feature: "onboarding", action, outcome: onboardingOutcome(action), source: "renderer_route", ...extra },
      dedupeKey: `onboarding:${action}`,
      minimumIntervalMs: 24 * 60 * 60_000,
    }).catch(reportFailed);
  } catch {
    // Reporting must never block onboarding.
    reportFailed();
  }
}

/** Provider/model setup shown, completed, or failed (closed provider + coarse reason/code only). */
export function captureProviderSetup(input: {
  provider: string;
  outcome: "shown" | "completed" | "failed";
  reason?: string | null;
  errorCode?: string | null;
}): void {
  const provider = normalizeAnalyticsProvider(input.provider);
  const reason = input.outcome === "failed" ? normalizeFailureReason(input.reason) ?? "other" : undefined;
  const errorCode = input.outcome === "failed" ? normalizeErrorCode(input.errorCode) : undefined;
  emitActivationFeature({
    feature: "onboarding",
    action: "provider_setup",
    outcome: input.outcome,
    provider,
    reason,
    errorCode,
    dedupeKey: `provider_setup:${provider}:${input.outcome}:${reason ?? ""}`,
    minimumIntervalMs: 5 * 60_000,
  });
}

/** Classifies a cloud computer create failure into a closed coarse reason + optional safe code. */
export function classifyCloudCreateFailure(error: unknown): { reason: string; errorCode?: string } {
  const record = error && typeof error === "object" ? error as { code?: unknown; status?: unknown; name?: unknown } : null;
  const rawCode = typeof record?.code === "string" ? record.code.trim().toLowerCase() : "";
  const errorCode = normalizeErrorCode(rawCode);
  if (rawCode && KNOWN_FAILURE_REASONS.has(rawCode)) {
    return { reason: rawCode, ...(errorCode ? { errorCode } : {}) };
  }
  if (rawCode === "no_github") return { reason: "github_missing", ...(errorCode ? { errorCode } : {}) };
  if (rawCode === "too_new") return { reason: "github_too_new", ...(errorCode ? { errorCode } : {}) };
  if (rawCode === "used") return { reason: "github_used", ...(errorCode ? { errorCode } : {}) };
  if (rawCode === "free_cap_refused" || rawCode === "free_cap") return { reason: "free_cap", ...(errorCode ? { errorCode } : {}) };
  if (rawCode === "rate_limit" || rawCode === "rate_limited") return { reason: "rate_limited", ...(errorCode ? { errorCode } : {}) };
  if (rawCode.includes("timeout")) return { reason: "timeout", ...(errorCode ? { errorCode } : {}) };
  if (rawCode.includes("cancel") || rawCode.includes("abort") || record?.name === "AbortError") {
    return { reason: "cancelled", ...(errorCode ? { errorCode } : {}) };
  }
  const status = typeof record?.status === "number" ? record.status : null;
  if (status === 0) return { reason: "network", ...(errorCode ? { errorCode } : {}) };
  if (status === 401 || status === 403) return { reason: "permission", ...(errorCode ? { errorCode } : {}) };
  if (status === 429) return { reason: "rate_limited", ...(errorCode ? { errorCode } : {}) };
  if (status != null && status >= 500) return { reason: "unavailable", ...(errorCode ? { errorCode } : {}) };
  return { reason: "other", ...(errorCode ? { errorCode } : {}) };
}

/** Cloud computer create clicked (`started`) or failed (`failed` with coarse reason). */
export function captureCloudComputerCreate(input: {
  outcome: "started" | "failed";
  reason?: string | null;
  errorCode?: string | null;
}): void {
  const reason = input.outcome === "failed" ? normalizeFailureReason(input.reason) ?? "other" : undefined;
  const errorCode = input.outcome === "failed" ? normalizeErrorCode(input.errorCode) : undefined;
  emitActivationFeature({
    feature: "connections",
    action: "cloud_computer_create",
    outcome: input.outcome,
    reason,
    errorCode,
    dedupeKey: `cloud_computer_create:${input.outcome}:${reason ?? ""}`,
    minimumIntervalMs: 60_000,
  });
}

/** Where a "Connect GitHub" click came from (closed; the policy allowlists each). */
export type GithubConnectEntrySurface =
  | "header_meter" | "home_composer" | "new_chat" | "onboarding" | "free_models" | "cloud_dashboard"
  | "ios" | "home_card" | "settings" | "repo_picker" | "first_run" | "tool_gate";
/** Which GitHub page the connect opened: the one-screen Install & Authorize, or the sign-in alone. */
export type GithubConnectMode = "install_and_auth" | "oauth_reauth";
/** How many repositories the account's GitHub sign-in sees after a connect. */
export type ReposVisibleBucket = "0" | "1_5" | "6_plus";

export function reposVisibleBucket(count: number): ReposVisibleBucket {
  if (count <= 0) return "0";
  return count <= 5 ? "1_5" : "6_plus";
}

const ENTRY_SURFACES = new Set<GithubConnectEntrySurface>([
  "header_meter", "home_composer", "new_chat", "onboarding", "free_models", "cloud_dashboard",
  "ios", "home_card", "settings", "repo_picker", "first_run", "tool_gate",
]);

type FreePlanGithubHoldFlow = {
  startedAt: number;
  signInId?: string;
  entry?: GithubConnectEntrySurface;
  connectMode?: GithubConnectMode;
};

function readFreePlanGithubHoldFlow(): FreePlanGithubHoldFlow | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.sessionStorage.getItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FreePlanGithubHoldFlow> | null;
    if (!parsed || typeof parsed.startedAt !== "number" || Date.now() - parsed.startedAt > FREE_PLAN_GITHUB_HOLD_TTL_MS) {
      window.sessionStorage.removeItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
      return null;
    }
    return {
      startedAt: parsed.startedAt,
      ...(typeof parsed.signInId === "string" && /^gs_[0-9a-f]{32}$/.test(parsed.signInId) ? { signInId: parsed.signInId } : {}),
      ...(parsed.entry && ENTRY_SURFACES.has(parsed.entry) ? { entry: parsed.entry } : {}),
      ...(parsed.connectMode === "install_and_auth" || parsed.connectMode === "oauth_reauth" ? { connectMode: parsed.connectMode } : {}),
    };
  } catch {
    return null;
  }
}

function writeFreePlanGithubHoldFlow(flow: FreePlanGithubHoldFlow | null): void {
  try {
    if (typeof window === "undefined") return;
    if (!flow) window.sessionStorage.removeItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
    else window.sessionStorage.setItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY, JSON.stringify(flow));
  } catch {
    // Session storage unavailable: skip cross-redirect persistence.
  }
}

/** Records a "Connect GitHub" click: where it came from, and the GitHub page when the click forced one. */
export function markFreePlanGithubHoldStarted(entry: GithubConnectEntrySurface, connectMode?: GithubConnectMode): void {
  writeFreePlanGithubHoldFlow({ startedAt: Date.now(), entry, ...(connectMode ? { connectMode } : {}) });
  emitActivationFeature({
    feature: "onboarding",
    action: "free_plan_github_connect",
    outcome: "started",
    github: { entry_surface: entry, connect_mode: connectMode },
    dedupeKey: `free_plan_github_connect:started:${entry}`,
    minimumIntervalMs: 60_000,
  });
}

/** Attaches the server `signInId` (and the page it opened) to an active connect so the return can settle it. */
export function recordFreePlanGithubHoldSignInId(signInId: string, connectMode?: GithubConnectMode | null): void {
  const active = readFreePlanGithubHoldFlow();
  if (!active || !/^gs_[0-9a-f]{32}$/.test(signInId)) return;
  writeFreePlanGithubHoldFlow({ ...active, signInId, ...(connectMode ? { connectMode } : {}) });
}

/** Returns the active free-plan hold GitHub connect flow, or null if none is active/fresh. */
export function peekFreePlanGithubHoldFlow(): FreePlanGithubHoldFlow | null {
  return readFreePlanGithubHoldFlow();
}

/** What a settled connect knew, for the follow-up event after the reads (`captureGithubConnectResult`). */
export type SettledGithubConnect = { entry?: GithubConnectEntrySurface; connectMode?: GithubConnectMode };

type GithubReturnStatus = "ok" | "denied" | "error" | "expired" | "requested";

function returnStatusOf(outcome: "returned" | "failed", reason: string | null | undefined): GithubReturnStatus | undefined {
  if (outcome === "returned") return "ok";
  switch (reason) {
    case "denied": return "denied";
    case "expired": return "expired";
    case "requested": return "requested";
    case "refused": return "error";
    default: return undefined;
  }
}

/**
 * Settles an active connect: `returned` when GitHub sent the person back
 * (with how; a cancel, a refusal, a link that ran out or an org approval is
 * a return too, then `failed`), `failed` alone when it never got to GitHub.
 * No-op outside a connect flow or if superseded. Returns what the flow knew.
 */
export function settleFreePlanGithubHold(
  outcome: "returned" | "failed",
  reason?: string | null,
  expectedSignInId?: string | null,
  details: { setupAction?: "install" | "update" | "request" | null; connectMode?: GithubConnectMode | null } = {},
): SettledGithubConnect | null {
  const active = readFreePlanGithubHoldFlow();
  if (!active) return null;
  if (expectedSignInId && active.signInId !== expectedSignInId) return null;
  writeFreePlanGithubHoldFlow(null);
  const connectMode = details.connectMode ?? active.connectMode;
  const github: GithubConnectProps = { entry_surface: active.entry, connect_mode: connectMode };
  const returnStatus = returnStatusOf(outcome, reason);
  if (returnStatus) {
    emitActivationFeature({
      feature: "onboarding",
      action: "free_plan_github_connect",
      outcome: "returned",
      github: { ...github, return_status: returnStatus, setup_action: details.setupAction ?? "none" },
      dedupeKey: `free_plan_github_connect:returned:${returnStatus}`,
      minimumIntervalMs: 60_000,
    });
  }
  if (outcome === "failed") {
    const safeReason = normalizeFailureReason(reason) ?? "other";
    emitActivationFeature({
      feature: "onboarding",
      action: "free_plan_github_connect",
      outcome: "failed",
      reason: safeReason,
      github,
      dedupeKey: `free_plan_github_connect:failed:${safeReason}`,
      minimumIntervalMs: 60_000,
    });
  }
  return { entry: active.entry, connectMode: connectMode ?? undefined };
}

/**
 * After a connect returned and the account and repositories were read again:
 * `unlocked` (the free credits are on), `held` (a GitHub rule still holds
 * them: `reason`), or `connected` (not on the free rules). With how many
 * repositories the sign-in sees.
 */
export function captureGithubConnectResult(input: {
  settled: SettledGithubConnect | null;
  result: "unlocked" | "held" | "connected";
  heldReason?: "github_missing" | "github_too_new" | "github_used" | "github_checking";
  reposCount: number | null;
}): void {
  emitActivationFeature({
    feature: "onboarding",
    action: "free_plan_github_connect",
    outcome: input.result,
    ...(input.result === "held" && input.heldReason ? { reason: input.heldReason } : {}),
    github: {
      entry_surface: input.settled?.entry,
      connect_mode: input.settled?.connectMode,
      ...(input.reposCount != null ? { repos_visible_count_bucket: reposVisibleBucket(input.reposCount) } : {}),
    },
    dedupeKey: `free_plan_github_connect:${input.result}`,
    minimumIntervalMs: 60_000,
  });
}

/** Someone used another way to connect GitHub: the `gh` CLI, a pasted token, or GitHub's install page again for repositories. */
export function captureGithubConnectFallback(kind: "gh_cli" | "pat" | "grant_repos_retry", entry?: GithubConnectEntrySurface): void {
  emitActivationFeature({
    feature: "onboarding",
    action: "github_connect_fallback_used",
    outcome: kind,
    github: { entry_surface: entry },
    dedupeKey: `github_connect_fallback_used:${kind}:${entry ?? ""}`,
    minimumIntervalMs: 60_000,
  });
}
