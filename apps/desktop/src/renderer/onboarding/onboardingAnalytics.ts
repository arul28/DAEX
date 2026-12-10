/**
 * Onboarding & activation facts for product analytics (`ade_feature_used`).
 *
 * - First-run cards (`onboarding_*`): at most one of each a day per install.
 * - Provider/model setup (`provider_setup`): shown, completed, failed with
 *   coarse `provider` and optional `reason`/`error_code` (never prompts/keys).
 * - Cloud computer create (`cloud_computer_create`): started (clicked) or
 *   failed with coarse `reason`/`error_code`.
 * - Free-plan hold GitHub connect (`free_plan_github_connect`): started,
 *   returned, or failed from the free-plan hold flow with coarse `reason`.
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
  "start_failed", "wrong_account", "cli_missing", "other",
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

function emitActivationFeature(input: {
  feature: "onboarding" | "connections";
  action: "provider_setup" | "cloud_computer_create" | "free_plan_github_connect";
  outcome: string;
  provider?: string;
  reason?: string;
  errorCode?: string;
  dedupeKey: string;
  minimumIntervalMs: number;
}): void {
  const properties: Record<string, string> = {
    feature: input.feature,
    action: input.action,
    outcome: input.outcome,
    source: "renderer_route",
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.errorCode ? { error_code: input.errorCode } : {}),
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

type FreePlanGithubHoldFlow = { startedAt: number; signInId?: string };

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

/** Records that the user clicked Connect GitHub from a free-plan hold notice. */
export function markFreePlanGithubHoldStarted(): void {
  writeFreePlanGithubHoldFlow({ startedAt: Date.now() });
  emitActivationFeature({
    feature: "onboarding",
    action: "free_plan_github_connect",
    outcome: "started",
    dedupeKey: "free_plan_github_connect:started",
    minimumIntervalMs: 60_000,
  });
}

/** Attaches the server `signInId` to an active free-plan hold GitHub connect so web OAuth return can settle it. */
export function recordFreePlanGithubHoldSignInId(signInId: string): void {
  const active = readFreePlanGithubHoldFlow();
  if (!active || !/^gs_[0-9a-f]{32}$/.test(signInId)) return;
  writeFreePlanGithubHoldFlow({ ...active, signInId });
}

/** Returns the active free-plan hold GitHub connect flow, or null if none is active/fresh. */
export function peekFreePlanGithubHoldFlow(): FreePlanGithubHoldFlow | null {
  return readFreePlanGithubHoldFlow();
}

/** Settles an active free-plan hold GitHub connect as returned or failed. No-op outside the hold flow or if superseded. */
export function settleFreePlanGithubHold(
  outcome: "returned" | "failed",
  reason?: string | null,
  expectedSignInId?: string | null,
): void {
  const active = readFreePlanGithubHoldFlow();
  if (!active) return;
  if (expectedSignInId && active.signInId !== expectedSignInId) return;
  writeFreePlanGithubHoldFlow(null);
  const safeReason = outcome === "failed" ? normalizeFailureReason(reason) ?? "other" : undefined;
  emitActivationFeature({
    feature: "onboarding",
    action: "free_plan_github_connect",
    outcome,
    reason: safeReason,
    dedupeKey: `free_plan_github_connect:${outcome}:${safeReason ?? ""}`,
    minimumIntervalMs: 60_000,
  });
}
