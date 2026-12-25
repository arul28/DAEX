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
import type { GitHubAccountAppConnectMode, GitHubAccountAppSetupAction } from "../../shared/types";
import type { TourTrigger } from "../../shared/types/productAnalytics";
import { isGithubAppConnectMode } from "../../../../account-directory/src/githubApp/contract";
import {
  isGithubConnectEntrySurface,
  type GithubConnectEntrySurface,
  type GithubConnectRepoBucket,
  type GithubConnectReturnStatus,
} from "../../shared/githubConnectFunnel";

export type OnboardingAction =
  | "onboarding_welcome_shown"
  | "onboarding_sign_in_shown"
  | "onboarding_agents_shown"
  | "onboarding_agents_done"
  | "onboarding_projects_shown"
  | "onboarding_completed"
  | "onboarding_skipped"
  | "onboarding_tour_started"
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
  "github_checking", "computer_limit", "disk_limit", "tier_limit", "owner_limit",
  "over_plan_limits", "creates_paused", "free_cap", "missing_origin",
  "start_failed", "wrong_account", "cli_missing", "requested", "in_progress", "other",
]);

const SAFE_ERROR_CODE = /^[a-z][a-z0-9_-]{0,47}$/;
const FREE_PLAN_GITHUB_HOLD_STORAGE_KEY = "ade:free-plan-github-hold-flow";
const FREE_PLAN_GITHUB_HOLD_TTL_MS = 30 * 60_000;

function onboardingOutcome(action: OnboardingAction): "opened" | "started" | "completed" | "cancelled" {
  if (action === "onboarding_tour_started") return "started";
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
  setup_action?: GithubSetupAction | "none";
  return_status?: GithubConnectReturnStatus;
  repos_visible_count_bucket?: GithubConnectRepoBucket;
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

export function captureOnboarding(
  action: OnboardingAction,
  extra?: { count_bucket?: CountBucket; trigger?: TourTrigger },
): void {
  const reportFailed = () => console.warn("[onboarding] step could not be reported", action);
  const properties: Record<string, string> = {
    feature: "onboarding",
    action,
    outcome: onboardingOutcome(action),
    source: "renderer_route",
    ...(extra?.count_bucket ? { count_bucket: extra.count_bucket } : {}),
    ...(extra?.trigger ? { trigger: extra.trigger } : {}),
  };
  const dedupeKey = extra?.trigger ? `onboarding:${action}:${extra.trigger}` : `onboarding:${action}`;
  try {
    void window.ade?.analytics?.capture({
      event: "ade_feature_used",
      properties,
      dedupeKey,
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

/** Which GitHub page the connect opened: the one-screen Install & Authorize, or the sign-in alone. */
type GithubConnectMode = GitHubAccountAppConnectMode;
type GithubSetupAction = GitHubAccountAppSetupAction;

export function reposVisibleBucket(count: number): GithubConnectRepoBucket {
  if (count <= 0) return "0";
  return count <= 5 ? "1_5" : "6_plus";
}

type GithubConnectFlow = {
  startedAt: number;
  signInId?: string;
  entry?: GithubConnectEntrySurface;
  connectMode?: GithubConnectMode;
};

function readGithubConnectFlow(): GithubConnectFlow | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.sessionStorage.getItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GithubConnectFlow> | null;
    if (!parsed || typeof parsed.startedAt !== "number" || Date.now() - parsed.startedAt > FREE_PLAN_GITHUB_HOLD_TTL_MS) {
      window.sessionStorage.removeItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
      return null;
    }
    return {
      startedAt: parsed.startedAt,
      ...(typeof parsed.signInId === "string" && /^gs_[0-9a-f]{32}$/.test(parsed.signInId) ? { signInId: parsed.signInId } : {}),
      ...(isGithubConnectEntrySurface(parsed.entry) ? { entry: parsed.entry } : {}),
      ...(isGithubAppConnectMode(parsed.connectMode) ? { connectMode: parsed.connectMode } : {}),
    };
  } catch {
    return null;
  }
}

function writeGithubConnectFlow(flow: GithubConnectFlow | null): void {
  try {
    if (typeof window === "undefined") return;
    if (!flow) window.sessionStorage.removeItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY);
    else window.sessionStorage.setItem(FREE_PLAN_GITHUB_HOLD_STORAGE_KEY, JSON.stringify(flow));
  } catch {
    // Session storage unavailable: skip cross-redirect persistence.
  }
}

/** Records a "Connect GitHub" click and where it came from. */
export function markGithubConnectStarted(entry: GithubConnectEntrySurface): void {
  writeGithubConnectFlow({ startedAt: Date.now(), entry });
  emitActivationFeature({
    feature: "onboarding",
    action: "free_plan_github_connect",
    outcome: "started",
    github: { entry_surface: entry },
    dedupeKey: `free_plan_github_connect:started:${entry}`,
    minimumIntervalMs: 60_000,
  });
}

/** Attaches the server `signInId` (and the page it opened) to an active connect so the return can settle it. */
export function recordGithubConnectSignInId(signInId: string, connectMode?: GithubConnectMode | null): void {
  const active = readGithubConnectFlow();
  if (!active || !/^gs_[0-9a-f]{32}$/.test(signInId)) return;
  writeGithubConnectFlow({ ...active, signInId, ...(connectMode ? { connectMode } : {}) });
}

/** The active connect, or null if none is active/fresh. */
export function peekGithubConnectFlow(): GithubConnectFlow | null {
  return readGithubConnectFlow();
}

/** What a settled connect knew, for the follow-up event after the reads (`captureGithubConnectResult`). */
export type SettledGithubConnect = { entry?: GithubConnectEntrySurface; connectMode?: GithubConnectMode };

/** The last connect settled with a sign-in id: the web's return page and the status read may both settle it. */
let lastSettled: { signInId: string; settled: SettledGithubConnect } | null = null;

/**
 * Settles the active connect. `returnStatus`: GitHub sent the person back,
 * and how (`returned`). `failure`: it ended without a grant (`failed`, coarse
 * reason); a cancel, a refusal, a link that ran out or an org approval is a
 * return first, then a failure. No-op outside a connect or when superseded
 * (`signInId`). Returns what the flow knew; settling the same sign-in again
 * returns the same, with no second event.
 */
export function settleGithubConnect(input: {
  signInId?: string | null;
  returnStatus?: GithubConnectReturnStatus;
  failure?: string;
  setupAction?: GithubSetupAction | null;
  connectMode?: GithubConnectMode | null;
}): SettledGithubConnect | null {
  const active = readGithubConnectFlow();
  if (!active) return input.signInId && lastSettled?.signInId === input.signInId ? lastSettled.settled : null;
  if (input.signInId && active.signInId !== input.signInId) return null;
  writeGithubConnectFlow(null);
  const connectMode = input.connectMode ?? active.connectMode;
  const github: GithubConnectProps = { entry_surface: active.entry, connect_mode: connectMode };
  if (input.returnStatus) {
    emitActivationFeature({
      feature: "onboarding",
      action: "free_plan_github_connect",
      outcome: "returned",
      github: { ...github, return_status: input.returnStatus, setup_action: input.setupAction ?? "none" },
      dedupeKey: `free_plan_github_connect:returned:${input.returnStatus}`,
      minimumIntervalMs: 60_000,
    });
  }
  if (input.failure) {
    const reason = normalizeFailureReason(input.failure) ?? "other";
    emitActivationFeature({
      feature: "onboarding",
      action: "free_plan_github_connect",
      outcome: "failed",
      reason,
      github,
      dedupeKey: `free_plan_github_connect:failed:${reason}`,
      minimumIntervalMs: 60_000,
    });
  }
  const settled: SettledGithubConnect = { entry: active.entry, connectMode: connectMode ?? undefined };
  lastSettled = active.signInId ? { signInId: active.signInId, settled } : null;
  return settled;
}

/**
 * After a connect returned and the account and repositories were read again:
 * `unlocked` (a GitHub hold on the free credits lifted), `held` (a GitHub rule
 * still holds them: `reason`), or `connected` (nothing was held). With how
 * many repositories the sign-in sees.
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
