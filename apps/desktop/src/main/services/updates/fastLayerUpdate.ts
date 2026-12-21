import { addSentryBreadcrumb, captureError, sendSentryLog } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import {
  fetchTrafficCopLayerOffer,
  normalizeTrafficCopBaseUrl,
  trafficCopPlatformSlug,
  type TrafficCopAuthContext,
} from "../../../shared/trafficCopClient";
import type { AutoUpdateKind } from "../../../shared/types";
import type { ProductAnalyticsCapture } from "../../../shared/types/productAnalytics";
import type { UpdateTrack } from "../../../shared/updateTrack";
import {
  activateStagedLayerRelease,
  isFastLayerSupportedPlatform,
  parseLayerOffer,
  quarantineRevokedLayers,
  stageLayerOffer,
  type LayerApplierEvent,
  type LayerApplierStage,
  type LayerFetch,
  type LayerUpdateKind,
  type StagedLayerRelease,
} from "../shared/layers/layerApplier";
import type { ResolvedLayerRuntime } from "../shared/layers/layerRuntimeConfig";
import { compareLayerSemver } from "../shared/layers/layerVerifier";
import type { LayerComponent } from "../shared/layers/types";

/**
 * Host-agnostic fast-layer update client shared by Desktop
 * (`autoUpdateService.ts`) and the closed-app Brain
 * (`brainQuietAutoUpdater.ts`): asks Traffic Cop for a `layerOffer`, stages it
 * through the signed-layer applier, quarantines a revoked running layer, and
 * reports every fallback to Sentry (stable fingerprints, scrubbed) and PostHog
 * (closed `ade_feature_used` outcomes). No Electron imports.
 */

export type FastLayerSurface = "desktop" | "cli";

/** Snapshot-facing name of a staged layer: renderer-only or a fast (relaunch/kickstart) layer. */
export function snapshotKindForLayer(kind: LayerUpdateKind): Exclude<AutoUpdateKind, "full"> {
  return kind === "renderer_only" ? "layer_renderer_only" : "layer_fast";
}

export type FastLayerCheckOutcome =
  | { kind: "staged"; staged: StagedLayerRelease }
  | { kind: "no_offer" }
  /** An offer existed but failed a gate, download or verification: run the full update. */
  | { kind: "fallback"; stage: string; reason: string }
  /** The running layer was revoked or halted; it is quarantined for the next launch. */
  | { kind: "running_layer_reverted"; reason: "revoked" | "halted"; components: LayerComponent[] }
  | { kind: "halted" }
  | { kind: "unavailable"; reason: string };

export type FastLayerCheckDeps = {
  surface: FastLayerSurface;
  platform: NodeJS.Platform;
  trafficCopBaseUrl: string | null;
  auth: TrafficCopAuthContext | null;
  track: UpdateTrack;
  effectiveVersion: string;
  /**
   * Running Desktop process's own version when distinct from `effectiveVersion`
   * (e.g. when a newer `brain_only` layer raised `effectiveVersion`). Used to
   * decide whether Desktop itself is executing a revoked version.
   */
  desktopEffectiveVersion?: string;
  shellVersion: string;
  /** Active layer ids (null = built-in), sent so the server can answer 410 for a revoked layer. */
  activeLayerIds: { desktop: string | null; brain: string | null };
  layersRootDir: string;
  layerRuntime: ResolvedLayerRuntime;
  revokedVersions?: readonly string[];
  skippedVersions?: readonly string[];
  fetchOffer?: typeof fetchTrafficCopLayerOffer;
  fetchArtifact?: LayerFetch;
  onProgress?: (progress: { transferredBytes: number; totalBytes: number | null }) => void;
  captureAnalytics?: (capture: ProductAnalyticsCapture) => void;
  logger?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn: (event: string, data?: Record<string, unknown>) => void;
  };
};

const ANALYTICS_DEDUPE_MS = 60 * 60_000;

/**
 * Gates that only mean "this offer is not for this machine right now" (already
 * running it, skipped, quarantined, revoked, below the floor). They are normal
 * and repeat every check, so they are logged, not reported as fallbacks.
 */
const EXPECTED_GATE_REASONS = new Set(["not_newer", "skipped_version", "quarantined", "revoked", "seq_below_floor"]);

/**
 * Shell-compatibility gates that permanently disqualify a specific offer for
 * the currently installed shell binary (e.g. a Windows shell with a different
 * native addon hash). The safety gate stays intact, the caller falls back to
 * the full installer, and the same offer is cached so subsequent checks do not
 * re-download or spam Sentry.
 */
const SHELL_INCOMPATIBLE_GATE_REASONS = new Set([
  "shell_too_old",
  "shell_too_new",
  "shell_native_hash_mismatch",
  "abi_hash_mismatch",
  "schema_changed",
  "db_compat_changed",
  "sync_protocol_incompatible",
]);
/**
 * Expected patch-cache misses on first fast-layer stage or after skipping
 * releases outside the patch-base window. Still logged at info level, never
 * sent to Sentry as an error (real patch failures like `patch_failed` or
 * `tar_hash_mismatch` still report).
 */
const EXPECTED_PATCH_FALLBACK_REASONS = new Set(["no_cached_base", "no_matching_base"]);
const TRANSIENT_FAILURE_SENTRY_THRESHOLD = 3;
const MAX_TRANSIENT_FAILURE_KEYS = 64;
const consecutiveTransientFailures = new Map<string, number>();
const MAX_INCOMPATIBLE_OFFER_CACHE = 64;
const incompatibleOfferCache = new Map<string, string>();

export function resetIncompatibleOfferCacheForTests(): void {
  incompatibleOfferCache.clear();
  consecutiveTransientFailures.clear();
}

export function resetTransientLayerFailureStateForTests(): void {
  consecutiveTransientFailures.clear();
}

function isTransientLayerFailureReason(reason: string): boolean {
  return reason === "network"
    || reason === "timeout"
    || reason === "http_429"
    || reason === "http_408"
    || /^http_5(?:\d\d|xx)$/.test(reason);
}

function recordTransientLayerFailure(key: string): number {
  const next = (consecutiveTransientFailures.get(key) ?? 0) + 1;
  if (consecutiveTransientFailures.has(key)) {
    // Refresh insertion order so active keys stay at the back of the LRU map.
    consecutiveTransientFailures.delete(key);
  } else if (consecutiveTransientFailures.size >= MAX_TRANSIENT_FAILURE_KEYS) {
    const oldest = consecutiveTransientFailures.keys().next().value;
    if (oldest !== undefined) consecutiveTransientFailures.delete(oldest);
  }
  consecutiveTransientFailures.set(key, next);
  return next;
}

function clearTransientLayerFailuresForRoot(layersRootDir: string, surface: FastLayerSurface): void {
  const prefix = `${layersRootDir}\n${surface}\n`;
  for (const key of consecutiveTransientFailures.keys()) {
    if (key.startsWith(prefix)) consecutiveTransientFailures.delete(key);
  }
}

function incompatibleOfferCacheKey(
  layersRootDir: string,
  baseUrl: string,
  shellVersion: string,
  builtin: {
    shellNativeHash: string;
    abiHash: string;
    schemaFingerprint: string;
    dbCompat: number;
    syncProtocol: { version: number; minSupported: number };
  },
  offer: { version: string; seq: number; releaseUrl: string },
): string {
  return [
    layersRootDir,
    baseUrl,
    shellVersion,
    builtin.shellNativeHash,
    builtin.abiHash,
    builtin.schemaFingerprint,
    String(builtin.dbCompat),
    `${builtin.syncProtocol.version}:${builtin.syncProtocol.minSupported}`,
    offer.version,
    String(offer.seq),
    offer.releaseUrl,
  ].join("\n");
}

function rememberIncompatibleOffer(key: string, reason: string): void {
  if (incompatibleOfferCache.size >= MAX_INCOMPATIBLE_OFFER_CACHE && !incompatibleOfferCache.has(key)) {
    const oldest = incompatibleOfferCache.keys().next().value;
    if (oldest !== undefined) incompatibleOfferCache.delete(oldest);
  }
  incompatibleOfferCache.set(key, reason);
}

/** Closed `layer_fallback_to_full` outcomes. */
export type LayerFallbackOutcome = "gate_rejected" | "download_failed" | "verify_failed" | "stage_failed" | "apply_failed";

function fallbackOutcomeForStage(stage: LayerApplierStage): LayerFallbackOutcome {
  if (stage === "gate" || stage === "offer") return "gate_rejected";
  if (stage === "download") return "download_failed";
  if (stage === "release" || stage === "verify") return "verify_failed";
  return "stage_failed";
}

function safeReason(reason: string): string {
  const normalized = reason.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return /^[a-z0-9_]{1,64}$/.test(normalized) ? normalized : "unknown";
}

export function captureLayerAnalytics(
  capture: ((input: ProductAnalyticsCapture) => void) | undefined,
  surface: FastLayerSurface,
  action: "layer_staged" | "layer_applied" | "layer_fallback_to_full" | "layer_reverted",
  outcome: string,
  mode: "automatic" | "manual" = "automatic",
): void {
  capture?.({
    event: "ade_feature_used",
    surface,
    properties: { feature: "updates", action, outcome, mode },
    dedupeKey: `updates:${action}:${outcome}:${mode}`,
    minimumIntervalMs: ANALYTICS_DEDUPE_MS,
  });
}

/** Scrubbed Sentry capture with a stable fingerprint per fast-layer failure path. */
export function captureLayerFailure(
  step: "layer_offer_rejected" | "layer_download_failed" | "layer_patch_fallback" | "layer_verify_failed" | "layer_stage_failed" | "layer_apply_failed" | "layer_revoked_revert",
  surface: FastLayerSurface,
  reason: string,
  extra: Record<string, unknown> = {},
  platform: NodeJS.Platform = process.platform,
  layerKey?: string,
): void {
  const tagReason = safeReason(reason);
  // Safety-gate and shell-compatibility declines are expected across EVERY
  // fast-layer step (offer, verify, stage, apply) — not only offer_rejected.
  // Keep `layer_revoked_revert` (`revoked`/`halted`) reporting so emergency
  // remote revocations remain visible.
  const isExpectedDecline = SHELL_INCOMPATIBLE_GATE_REASONS.has(tagReason)
    || tagReason === "layer_not_newer_than_shell"
    || (step !== "layer_revoked_revert" && EXPECTED_GATE_REASONS.has(tagReason));
  if (isExpectedDecline) {
    const attributes = { area: "auto_update", surface, platform, step, reason: tagReason };
    addSentryBreadcrumb("auto_update", `Fast layer ${step} (${tagReason})`, attributes);
    sendSentryLog("info", "fastLayer.expected_decline", attributes);
    return;
  }

  let consecutiveFailures: number | undefined;
  if (isTransientLayerFailureReason(tagReason)) {
    // Patch fallback immediately tries the full-tar download in the same check;
    // only full-stage transient failures should count toward the alert streak.
    if (step === "layer_patch_fallback") {
      const attributes = { area: "auto_update", surface, platform, step, reason: tagReason };
      addSentryBreadcrumb("auto_update", `Fast layer ${step} (${tagReason})`, attributes);
      sendSentryLog("info", "fastLayer.transient_patch_fallback", attributes);
      return;
    }
    const streakKey = layerKey ?? `${surface}\n${step}\n${tagReason}`;
    consecutiveFailures = recordTransientLayerFailure(streakKey);
    const attributes = {
      area: "auto_update",
      surface,
      platform,
      step,
      reason: tagReason,
      consecutive_failures: consecutiveFailures,
    };
    addSentryBreadcrumb("auto_update", `Fast layer transient ${step} (${tagReason}, #${consecutiveFailures})`, attributes);
    sendSentryLog("warn", "fastLayer.transient_failure", attributes);
    if (consecutiveFailures < TRANSIENT_FAILURE_SENTRY_THRESHOLD) return;
  }

  const level: "warning" | "error" = step === "layer_verify_failed" || step === "layer_stage_failed" || step === "layer_apply_failed"
    ? "error"
    : "warning";
  const scrubbedExtra = Object.fromEntries(
    Object.entries(extra).map(([key, value]) => [key, typeof value === "string" ? scrubFreeTextThenCut(value, 200) : value]),
  );
  if (consecutiveFailures !== undefined) {
    scrubbedExtra.consecutiveFailures = consecutiveFailures;
  }
  captureError(new Error(`Fast layer ${step} (${tagReason})`), {
    handled: true,
    level,
    tags: {
      area: "auto_update",
      surface: surface === "desktop" ? "fast_layer_desktop" : "fast_layer_brain",
      // Matches the health check-in's update_kind; ring and shell_version come from the scope.
      update_kind: "layer_fast",
      platform,
      step,
      reason: tagReason,
    },
    fingerprint: ["auto_update", step, tagReason],
    extra: scrubbedExtra,
  });
}

function stepForStage(stage: LayerApplierStage): "layer_offer_rejected" | "layer_download_failed" | "layer_verify_failed" | "layer_stage_failed" {
  if (stage === "gate" || stage === "offer") return "layer_offer_rejected";
  if (stage === "download") return "layer_download_failed";
  if (stage === "stage") return "layer_stage_failed";
  return "layer_verify_failed";
}

/**
 * One fast-layer check: offer → gates → download → verify → stage. Never
 * activates. Any failure returns a `fallback`/`no_offer` outcome so the
 * caller continues with the untouched full update path.
 */
export async function checkAndStageFastLayer(deps: FastLayerCheckDeps): Promise<FastLayerCheckOutcome> {
  if (!isFastLayerSupportedPlatform(deps.platform)) return { kind: "unavailable", reason: "platform_unsupported" };
  if (!deps.layerRuntime.builtinShellCompat || !deps.layerRuntime.keySet) {
    return { kind: "unavailable", reason: "shell_compat_missing" };
  }
  const baseUrl = normalizeTrafficCopBaseUrl(deps.trafficCopBaseUrl);
  if (!baseUrl || !deps.auth?.accessToken) return { kind: "unavailable", reason: "signed_out" };

  // The policy already lists the version this machine runs as revoked.
  if ((deps.revokedVersions ?? []).some((version) => compareLayerSemver(version, deps.effectiveVersion) === 0)) {
    const reverted = revertRevokedLayers(deps, "revoked", { version: deps.effectiveVersion, layerId: null });
    if (reverted) return reverted;
  }

  let answer: Awaited<ReturnType<typeof fetchTrafficCopLayerOffer>>;
  try {
    answer = await (deps.fetchOffer ?? fetchTrafficCopLayerOffer)({
      baseUrl,
      track: deps.track,
      auth: deps.auth,
      currentVersion: deps.effectiveVersion,
      shellVersion: deps.shellVersion,
      layerId: deps.activeLayerIds.desktop ?? deps.activeLayerIds.brain,
      platform: trafficCopPlatformSlug(deps.platform),
    });
  } catch (error) {
    // The manifest endpoint is optional: an outage only means "no layer now".
    deps.logger?.warn("fastLayer.offer_fetch_failed", {
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
    });
    return { kind: "unavailable", reason: "offer_fetch_failed" };
  }

  if (answer.kind === "revoked" || answer.kind === "halted") {
    // A bare 410 for this request is about what this machine runs now.
    const revoked = {
      version: answer.version ?? (answer.kind === "revoked" && !answer.layerId ? deps.effectiveVersion : null),
      layerId: answer.layerId,
    };
    const reverted = revoked.version || revoked.layerId ? revertRevokedLayers(deps, answer.kind, revoked) : null;
    if (reverted) return reverted;
    return answer.kind === "halted" ? { kind: "halted" } : { kind: "no_offer" };
  }
  if (answer.kind === "not_found") return { kind: "no_offer" };

  const offer = parseLayerOffer(answer.layerOffer);
  if (!offer) {
    if (answer.layerOffer != null) {
      captureLayerFailure("layer_offer_rejected", deps.surface, "malformed_offer", {}, deps.platform);
      captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_fallback_to_full", "gate_rejected");
      return { kind: "fallback", stage: "offer", reason: "malformed_offer" };
    }
    return { kind: "no_offer" };
  }

  const offerCacheKey = incompatibleOfferCacheKey(
    deps.layersRootDir,
    baseUrl,
    deps.layerRuntime.runtimeEnv.shellVersion,
    deps.layerRuntime.builtinShellCompat,
    offer,
  );
  const cachedIncompatibleReason = incompatibleOfferCache.get(offerCacheKey);
  if (cachedIncompatibleReason) {
    deps.logger?.info("fastLayer.offer_skipped_cached_incompatible", {
      gate: cachedIncompatibleReason,
      kind: offer.kind,
      version: offer.version,
      platform: deps.platform,
    });
    return { kind: "fallback", stage: "gate", reason: cachedIncompatibleReason };
  }

  const onApplierEvent = (event: LayerApplierEvent): void => {
    if (event.kind === "patch_fallback") {
      deps.logger?.info("fastLayer.patch_fallback", { component: event.component, reason: event.reason });
      if (!EXPECTED_PATCH_FALLBACK_REASONS.has(event.reason)) {
        captureLayerFailure("layer_patch_fallback", deps.surface, event.reason, { component: event.component }, deps.platform);
      }
    } else if (event.kind === "cache_write_failed") {
      deps.logger?.warn("fastLayer.cache_write_failed", { what: event.what });
    }
  };
  const result = await stageLayerOffer({
    offer,
    offerBaseUrl: baseUrl,
    layersRootDir: deps.layersRootDir,
    keySet: deps.layerRuntime.keySet,
    runtimeEnv: deps.layerRuntime.runtimeEnv,
    builtinCompat: deps.layerRuntime.builtinShellCompat,
    effectiveVersion: deps.effectiveVersion,
    platform: deps.platform,
    revokedVersions: deps.revokedVersions,
    skippedVersions: deps.skippedVersions,
    fetchImpl: deps.fetchArtifact,
    onProgress: deps.onProgress,
    onApplierEvent,
  });
  if (!result.ok && result.stage === "gate" && EXPECTED_GATE_REASONS.has(result.reason)) {
    deps.logger?.info("fastLayer.offer_skipped", { gate: result.reason, kind: offer.kind });
    return { kind: "no_offer" };
  }
  if (!result.ok && (result.stage === "gate" || result.stage === "verify") && SHELL_INCOMPATIBLE_GATE_REASONS.has(result.reason)) {
    rememberIncompatibleOffer(offerCacheKey, result.reason);
    deps.logger?.info("fastLayer.offer_incompatible_shell", {
      gate: result.reason,
      kind: offer.kind,
      version: offer.version,
      platform: deps.platform,
    });
    captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_fallback_to_full", "gate_rejected");
    return { kind: "fallback", stage: result.stage, reason: result.reason };
  }
  if (!result.ok) {
    const outcome = fallbackOutcomeForStage(result.stage);
    const transientLayerKey = `${deps.layersRootDir}\n${deps.surface}\n${offer.version}\n${offer.seq}`;
    deps.logger?.warn("fastLayer.fallback_to_full", { stage: result.stage, reason: result.reason, kind: offer.kind, platform: deps.platform });
    captureLayerFailure(
      stepForStage(result.stage),
      deps.surface,
      result.reason,
      { stage: result.stage, kind: offer.kind },
      deps.platform,
      transientLayerKey,
    );
    captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_fallback_to_full", outcome);
    return { kind: "fallback", stage: result.stage, reason: result.reason };
  }
  clearTransientLayerFailuresForRoot(deps.layersRootDir, deps.surface);
  deps.logger?.info("fastLayer.staged", {
    kind: result.staged.kind,
    version: result.staged.version,
    downloadBytes: result.staged.downloadBytes,
    usedPatch: result.staged.usedPatch,
    mediaCacheHit: result.staged.mediaCacheHit,
  });
  captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_staged", result.staged.kind);
  return { kind: "staged", staged: result.staged };
}

/**
 * Quarantines the layers a remote revocation names (by id or version). Null
 * when none matched — already quarantined on an earlier check and not running
 * in this process, or the machine runs the built-in — so repeated `410`
 * answers report nothing new. If Desktop is still executing the revoked layer
 * in memory (e.g. Brain already quarantined it on disk), still returns
 * `running_layer_reverted` for `["desktop"]` so Desktop relaunches off it.
 */
function revertRevokedLayers(
  deps: FastLayerCheckDeps,
  reason: "revoked" | "halted",
  revoked: { version: string | null; layerId: string | null },
): FastLayerCheckOutcome | null {
  const reverted = quarantineRevokedLayers({
    layersRootDir: deps.layersRootDir,
    components: ["desktop", "brain"],
    revoked,
    reason: reason === "revoked" ? "remote_revoked" : "remote_halted",
  });
  const desktopVersion = deps.desktopEffectiveVersion ?? deps.effectiveVersion;
  const runningDesktopMatches = Boolean(
    deps.surface === "desktop"
    && deps.activeLayerIds.desktop
    && (
      (revoked.layerId && revoked.layerId === deps.activeLayerIds.desktop)
      || (revoked.version && compareLayerSemver(revoked.version, desktopVersion) === 0)
    ),
  );
  if (reverted.length === 0 && !runningDesktopMatches) return null;
  const components: LayerComponent[] = [
    ...new Set([
      ...reverted.map((entry) => entry.component),
      ...(runningDesktopMatches ? (["desktop"] as const) : []),
    ]),
  ];
  deps.logger?.warn("fastLayer.running_layer_reverted", {
    reason,
    components,
    nextCurrent: reverted.map((entry) => entry.nextCurrent ?? "builtin"),
    alreadyQuarantinedOnDisk: reverted.length === 0,
  });
  if (reverted.length > 0) {
    captureLayerFailure("layer_revoked_revert", deps.surface, reason, { components: components.join(",") }, deps.platform);
    captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_reverted", reason);
  }
  return { kind: "running_layer_reverted", reason, components };
}

/** Activates a staged release (Brain before Desktop); reports failures to Sentry and PostHog. */
export function activateStagedFastLayer(args: {
  surface: FastLayerSurface;
  platform?: NodeJS.Platform;
  staged: Pick<StagedLayerRelease, "kind" | "desktopLayerId" | "brainLayerId">;
  layersRootDir: string;
  layerRuntime: ResolvedLayerRuntime;
  mode: "automatic" | "manual";
  captureAnalytics?: (capture: ProductAnalyticsCapture) => void;
}): { ok: true } | { ok: false; reason: string } {
  const result = activateStagedLayerRelease({
    layersRootDir: args.layersRootDir,
    keySet: args.layerRuntime.keySet,
    runtimeEnv: args.layerRuntime.runtimeEnv,
    desktopLayerId: args.staged.desktopLayerId,
    brainLayerId: args.staged.brainLayerId,
  });
  if (!result.ok) {
    captureLayerFailure(
      "layer_apply_failed",
      args.surface,
      result.reason,
      { component: result.component, kind: args.staged.kind },
      args.platform ?? process.platform,
    );
    captureLayerAnalytics(args.captureAnalytics, args.surface, "layer_fallback_to_full", "apply_failed", args.mode);
    return { ok: false, reason: result.reason };
  }
  captureLayerAnalytics(args.captureAnalytics, args.surface, "layer_applied", args.staged.kind, args.mode);
  return { ok: true };
}
