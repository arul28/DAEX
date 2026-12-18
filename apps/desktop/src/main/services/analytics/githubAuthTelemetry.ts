import {
  GITHUB_AUTH_METHOD_VALUES,
  GITHUB_WRITE_METHOD_VALUES,
  type GithubAuthConnectModeValue,
  type GithubAuthMethodValue,
  type GithubGhExpiringValue,
  type GithubWriteMethodValue,
  type ProductAnalyticsCapture,
  type ProductAnalyticsSurface,
} from "../../../shared/types/productAnalytics";

const GITHUB_AUTH_METHOD_SET: ReadonlySet<string> = new Set(GITHUB_AUTH_METHOD_VALUES);
const GITHUB_WRITE_METHOD_SET: ReadonlySet<string> = new Set(GITHUB_WRITE_METHOD_VALUES);

/**
 * Service-level backstop against alternating multi-repo polls while still
 * allowing deliberate user credential changes to emit within a session.
 */
const GITHUB_AUTH_DEDUPE_INTERVAL_MS = 5 * 60_000;

export type GithubAuthTelemetryCapture =
  | ((input: ProductAnalyticsCapture) => unknown)
  | { captureInternal(input: ProductAnalyticsCapture): unknown };

export type GithubAuthMethodSnapshot = {
  authMethod?: string | null;
  writeMethod?: string | null;
  /** Whether the active `gh` CLI token is expiring (`gh` 2.108+), or unknown. */
  ghExpiring?: boolean | GithubGhExpiringValue | null;
  /** Active connect mode (`"app_or_token"` / `"default"` maps to `"default"`). */
  connectMode?: GithubAuthConnectModeValue | "app_or_token" | null;
  /** Defaults to `"api"` for background main/brain GitHub status resolution. */
  surface?: ProductAnalyticsSurface;
};

let lastEmittedFingerprint: string | null = null;

export function normalizeGithubAuthMethod(value: unknown): GithubAuthMethodValue {
  if (typeof value !== "string") return "none";
  const normalized = value.trim().toLowerCase();
  return GITHUB_AUTH_METHOD_SET.has(normalized)
    ? (normalized as GithubAuthMethodValue)
    : "none";
}

export function normalizeGithubWriteMethod(value: unknown): GithubWriteMethodValue {
  if (typeof value !== "string") return "none";
  const normalized = value.trim().toLowerCase();
  return GITHUB_WRITE_METHOD_SET.has(normalized)
    ? (normalized as GithubWriteMethodValue)
    : "none";
}

export function normalizeGithubGhExpiring(value: unknown): GithubGhExpiringValue {
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return "true";
    if (normalized === "false") return "false";
  }
  return "unknown";
}

export function normalizeGithubAuthConnectMode(value: unknown): GithubAuthConnectModeValue {
  if (typeof value === "string" && value.trim().toLowerCase() === "cli_only") {
    return "cli_only";
  }
  return "default";
}

/**
 * Reports the active GitHub auth method tuple once per process on first
 * resolved GitHub status, and again only when one of the four closed fields
 * (`auth_method`, `write_method`, `gh_expiring`, `connect_mode`) changes.
 *
 * Carries closed-list enums only: never tokens, repository names, usernames,
 * file paths, or error strings. Never throws.
 */
export function reportGithubAuthMethodSnapshot(
  capture: GithubAuthTelemetryCapture | null | undefined,
  snapshot: GithubAuthMethodSnapshot,
): boolean {
  if (!capture) return false;
  const authMethod = normalizeGithubAuthMethod(snapshot.authMethod);
  const writeMethod = normalizeGithubWriteMethod(snapshot.writeMethod);
  const ghExpiring = normalizeGithubGhExpiring(snapshot.ghExpiring);
  const connectMode = normalizeGithubAuthConnectMode(snapshot.connectMode);
  const fingerprint = `${authMethod}|${writeMethod}|${ghExpiring}|${connectMode}`;
  if (fingerprint === lastEmittedFingerprint) return false;

  const payload: ProductAnalyticsCapture = {
    event: "ade_github_auth_resolved",
    surface: snapshot.surface ?? "api",
    properties: {
      auth_method: authMethod,
      write_method: writeMethod,
      gh_expiring: ghExpiring,
      connect_mode: connectMode,
    },
    dedupeKey: `github_auth_resolved:${lastEmittedFingerprint ?? "init"}->${fingerprint}`,
    minimumIntervalMs: GITHUB_AUTH_DEDUPE_INTERVAL_MS,
  };

  try {
    const result = typeof capture === "function"
      ? capture(payload)
      : capture.captureInternal(payload);
    if (result && typeof result === "object" && "accepted" in result && (result as { accepted?: unknown }).accepted === false) {
      return false;
    }
    lastEmittedFingerprint = fingerprint;
    return true;
  } catch {
    // Telemetry must never interfere with GitHub status resolution.
    return false;
  }
}

/** Resets process-local deduplication state. Intended for unit tests only. */
export function resetGithubAuthTelemetryForTests(): void {
  lastEmittedFingerprint = null;
}
