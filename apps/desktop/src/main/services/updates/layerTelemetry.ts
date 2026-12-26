import type { LayerGateFailure } from "../shared/layers/layerApplier";
import type { LayerTelemetryEvent } from "../shared/layers/types";
import { addSentryBreadcrumb, captureError, sendSentryLog } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import type { ProductAnalyticsService } from "../analytics/productAnalyticsService";

/**
 * Maps pure SDK `LayerTelemetryEvent`s to scrubbed Sentry captures (with stable
 * fingerprints and zero raw paths/PII) and bounded PostHog `ade_feature_used`
 * events (`layer_boot_fallback`, `layer_quarantined`).
 */

const CLOSED_LAYER_REASON_RE = /^[a-z0-9_]{1,64}$/;
/** Expected post-shell-upgrade retirement, not an actual boot failure. */
const NON_FAILURE_LAYER_REASONS = new Set(["layer_not_newer_than_shell"]);
/**
 * Shell-compatibility gates that permanently disqualify a specific offer/layer
 * for the currently installed shell binary. Shared across `layerTelemetry.ts`
 * and `fastLayerUpdate.ts` so expected declines stay identical everywhere.
 */
export const SHELL_INCOMPATIBLE_GATE_REASONS: ReadonlySet<string> = new Set<LayerGateFailure>([
  "shell_too_old",
  "shell_too_new",
  "shell_native_hash_mismatch",
  "abi_hash_mismatch",
  "schema_changed",
  "db_compat_changed",
  "sync_protocol_incompatible",
]);
/**
 * Verifier declines that are expected safety/compatibility gates doing their
 * job (anti-downgrade floor or a layer built for a newer/different shell).
 * The layer is still refused; it is a Sentry log and breadcrumb, never an issue.
 */
const EXPECTED_VERIFICATION_REASONS: ReadonlySet<string> = new Set([
  "seq_below_floor",
  ...SHELL_INCOMPATIBLE_GATE_REASONS,
]);
/**
 * Boot fallbacks that self-heal cleanly (e.g. a previously staged layer folder
 * was pruned/missing on disk or targets a newer shell): still recorded in
 * PostHog analytics and structured Sentry logs, never a Sentry error issue.
 */
const EXPECTED_BOOT_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  "manifest_missing",
  ...SHELL_INCOMPATIBLE_GATE_REASONS,
]);
const MAX_REPORTED_SENTRY_KEYS = 256;
const reportedSentryKeys = new Set<string>();

export function resetLayerTelemetryDedupeForTests(): void {
  reportedSentryKeys.clear();
}

export function safeLayerReason(reason: string): string {
  const normalized = reason.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return normalized && CLOSED_LAYER_REASON_RE.test(normalized) ? normalized : "unknown";
}

function mapLayerFallbackOutcome(event: LayerTelemetryEvent): string {
  if (event.fallbackTarget === "previous_good") return "to_previous_good";
  if (event.fallbackTarget === "builtin") return "to_builtin";
  return "fallback";
}

function mapLayerQuarantineOutcome(event: LayerTelemetryEvent): string {
  switch (safeLayerReason(event.reason)) {
    case "pre_window_boot_failure":
      return "pre_window_boot_failure";
    case "layer_compile_error":
    case "pre_healthy_uncaught_exception":
      return "boot_exception";
    case "native_crash":
      return "native_crash";
    default:
      return "quarantined";
  }
}

export function reportLayerTelemetryToSentry(event: LayerTelemetryEvent): void {
  const reason = safeLayerReason(event.reason);
  if (NON_FAILURE_LAYER_REASONS.has(reason)) return;
  const component = event.component;
  if (event.kind === "verification_failed" && EXPECTED_VERIFICATION_REASONS.has(reason)) {
    const attributes = { area: "auto_update", component, layer_event: event.kind, reason };
    addSentryBreadcrumb("auto_update", `Layer ${event.kind} (${component}: ${reason})`, attributes);
    sendSentryLog("info", "layer.expected_decline", attributes);
    return;
  }
  if (event.kind === "layer_boot_fallback" && EXPECTED_BOOT_FALLBACK_REASONS.has(reason)) {
    const attributes = {
      area: "auto_update",
      component,
      layer_event: event.kind,
      reason,
      ...(event.fallbackTarget ? { fallback_target: event.fallbackTarget } : {}),
    };
    addSentryBreadcrumb("auto_update", `Layer ${event.kind} (${component}: ${reason})`, attributes);
    sendSentryLog("info", "layer.expected_boot_fallback", attributes);
    return;
  }
  const dedupeKey = `${event.kind}:${component}:${event.layerId ?? ""}:${reason}`;
  if (reportedSentryKeys.has(dedupeKey)) return;
  if (reportedSentryKeys.size >= MAX_REPORTED_SENTRY_KEYS) {
    const oldest = reportedSentryKeys.values().next().value;
    if (oldest !== undefined) reportedSentryKeys.delete(oldest);
  }
  reportedSentryKeys.add(dedupeKey);
  const level: "warning" | "error" = event.kind === "signature_failed"
    || event.kind === "hash_mismatch"
    || event.kind === "shim_relaunch"
    ? "error"
    : "warning";

  const detail = event.detail ? scrubFreeTextThenCut(event.detail, 240) : null;
  const message = `Layer ${event.kind} (${component}: ${reason})`;

  captureError(new Error(message), {
    handled: true,
    level,
    tags: {
      area: "auto_update",
      surface: "layer_sdk",
      update_kind: "layer_fast",
      platform: process.platform,
      component,
      layer_event: event.kind,
      reason,
      ...(event.fallbackTarget ? { fallback_target: event.fallbackTarget } : {}),
    },
    fingerprint: ["auto_update", "layer_sdk", event.kind, component, reason],
    extra: {
      component,
      reason,
      fallbackTarget: event.fallbackTarget ?? null,
      strikes: event.strikes ?? null,
      ...(detail ? { detail } : {}),
    },
  });
}

export function reportLayerTelemetryToAnalytics(
  analytics: Pick<ProductAnalyticsService, "captureInternal">,
  event: LayerTelemetryEvent,
  surface: "desktop" | "cli" = "desktop",
): void {
  if (NON_FAILURE_LAYER_REASONS.has(safeLayerReason(event.reason))) return;
  if (event.kind === "layer_boot_fallback" || event.kind === "shim_relaunch") {
    const outcome = mapLayerFallbackOutcome(event);
    analytics.captureInternal({
      event: "ade_feature_used",
      surface,
      properties: {
        feature: "updates",
        action: "layer_boot_fallback",
        outcome,
        mode: "automatic",
      },
      dedupeKey: `updates:layer_boot_fallback:${event.component}:${outcome}:${safeLayerReason(event.reason)}`,
      minimumIntervalMs: 60 * 60_000,
    });
    return;
  }

  if (event.kind === "layer_quarantined") {
    const outcome = mapLayerQuarantineOutcome(event);
    analytics.captureInternal({
      event: "ade_feature_used",
      surface,
      properties: {
        feature: "updates",
        action: "layer_quarantined",
        outcome,
        mode: "automatic",
      },
      dedupeKey: `updates:layer_quarantined:${event.component}:${outcome}:${event.layerId ?? "unknown"}`,
      minimumIntervalMs: 60 * 60_000,
    });
  }
}

export function flushLayerBootTelemetry(args: {
  events: readonly LayerTelemetryEvent[];
  analytics?: Pick<ProductAnalyticsService, "captureInternal"> | null;
  surface?: "desktop" | "cli";
}): void {
  for (const event of args.events) {
    reportLayerTelemetryToSentry(event);
    if (args.analytics) {
      reportLayerTelemetryToAnalytics(args.analytics, event, args.surface ?? "desktop");
    }
  }
}
