import { captureError } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import {
  fetchTrafficCopLayerOffer,
  normalizeTrafficCopBaseUrl,
  type TrafficCopAuthContext,
} from "../../../shared/trafficCopClient";
import type { ProductAnalyticsCapture } from "../../../shared/types/productAnalytics";
import type { UpdateTrack } from "../../../shared/updateTrack";
import {
  activateStagedLayerRelease,
  parseLayerOffer,
  quarantineActiveLayers,
  stageLayerOffer,
  type LayerApplierEvent,
  type LayerFetch,
  type LayerUpdateKind,
  type StagedLayerRelease,
} from "../shared/layers/layerApplier";
import type { ResolvedLayerRuntime } from "../shared/layers/layerRuntimeConfig";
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

/** Snapshot-facing name of an update: a renderer-only layer, a fast layer, or a full update. */
export type FastLayerSnapshotKind = "layer_renderer_only" | "layer_fast";

export function snapshotKindForLayer(kind: LayerUpdateKind): FastLayerSnapshotKind {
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

/** Closed `layer_fallback_to_full` outcomes. */
export type LayerFallbackOutcome = "gate_rejected" | "download_failed" | "verify_failed" | "stage_failed" | "apply_failed";

function fallbackOutcomeForStage(stage: string): LayerFallbackOutcome {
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
  step: "layer_offer_rejected" | "layer_download_failed" | "layer_patch_fallback" | "layer_verify_failed" | "layer_apply_failed" | "layer_revoked_revert",
  surface: FastLayerSurface,
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  const tagReason = safeReason(reason);
  const level: "warning" | "error" = step === "layer_verify_failed" || step === "layer_apply_failed" ? "error" : "warning";
  captureError(new Error(`Fast layer ${step} (${tagReason})`), {
    handled: true,
    level,
    tags: { area: "auto_update", surface: surface === "desktop" ? "fast_layer_desktop" : "fast_layer_brain", step, reason: tagReason },
    fingerprint: ["auto_update", step, tagReason],
    extra: Object.fromEntries(
      Object.entries(extra).map(([key, value]) => [key, typeof value === "string" ? scrubFreeTextThenCut(value, 200) : value]),
    ),
  });
}

function stepForStage(stage: string): "layer_offer_rejected" | "layer_download_failed" | "layer_verify_failed" {
  if (stage === "gate" || stage === "offer") return "layer_offer_rejected";
  if (stage === "download") return "layer_download_failed";
  return "layer_verify_failed";
}

/**
 * One fast-layer check: offer → gates → download → verify → stage. Never
 * activates. Any failure returns a `fallback`/`no_offer` outcome so the
 * caller continues with the untouched full update path.
 */
export async function checkAndStageFastLayer(deps: FastLayerCheckDeps): Promise<FastLayerCheckOutcome> {
  if (deps.platform !== "darwin") return { kind: "unavailable", reason: "platform_unsupported" };
  if (!deps.layerRuntime.builtinShellCompat || !deps.layerRuntime.keySet) {
    return { kind: "unavailable", reason: "shell_compat_missing" };
  }
  const baseUrl = normalizeTrafficCopBaseUrl(deps.trafficCopBaseUrl);
  if (!baseUrl || !deps.auth?.accessToken) return { kind: "unavailable", reason: "signed_out" };

  let answer: Awaited<ReturnType<typeof fetchTrafficCopLayerOffer>>;
  try {
    answer = await (deps.fetchOffer ?? fetchTrafficCopLayerOffer)({
      baseUrl,
      track: deps.track,
      auth: deps.auth,
      currentVersion: deps.effectiveVersion,
      shellVersion: deps.shellVersion,
      layerId: deps.activeLayerIds.desktop ?? deps.activeLayerIds.brain,
      platform: "darwin",
    });
  } catch (error) {
    // The manifest endpoint is optional: an outage only means "no layer now".
    deps.logger?.warn("fastLayer.offer_fetch_failed", {
      error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
    });
    return { kind: "no_offer" };
  }

  if (answer.kind === "revoked" || answer.kind === "halted") {
    const runningLayer = deps.activeLayerIds.desktop ?? deps.activeLayerIds.brain;
    const namesRunning = Boolean(
      runningLayer
      && (
        (answer.layerId && (answer.layerId === deps.activeLayerIds.desktop || answer.layerId === deps.activeLayerIds.brain))
        || (answer.version && answer.version === deps.effectiveVersion)
        // A bare 410 for this request is about what this machine runs now.
        || (answer.kind === "revoked" && !answer.layerId && !answer.version)
      ),
    );
    if (!namesRunning) return answer.kind === "halted" ? { kind: "halted" } : { kind: "no_offer" };
    return revertRunningLayers(deps, answer.kind);
  }
  if (answer.kind === "not_found") return { kind: "no_offer" };

  const offer = parseLayerOffer(answer.layerOffer);
  if (!offer) {
    if (answer.layerOffer != null) {
      captureLayerFailure("layer_offer_rejected", deps.surface, "malformed_offer");
      captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_fallback_to_full", "gate_rejected");
      return { kind: "fallback", stage: "offer", reason: "malformed_offer" };
    }
    return { kind: "no_offer" };
  }

  const onApplierEvent = (event: LayerApplierEvent): void => {
    if (event.kind === "patch_fallback") {
      deps.logger?.info("fastLayer.patch_fallback", { component: event.component, reason: event.reason });
      captureLayerFailure("layer_patch_fallback", deps.surface, event.reason, { component: event.component });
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
  if (!result.ok) {
    const outcome = fallbackOutcomeForStage(result.stage);
    deps.logger?.warn("fastLayer.fallback_to_full", { stage: result.stage, reason: result.reason, kind: offer.kind });
    captureLayerFailure(stepForStage(result.stage), deps.surface, result.reason, { stage: result.stage, kind: offer.kind });
    captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_fallback_to_full", outcome);
    return { kind: "fallback", stage: result.stage, reason: result.reason };
  }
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

function revertRunningLayers(deps: FastLayerCheckDeps, reason: "revoked" | "halted"): FastLayerCheckOutcome {
  const components: LayerComponent[] = [];
  if (deps.activeLayerIds.desktop) components.push("desktop");
  if (deps.activeLayerIds.brain) components.push("brain");
  const reverted = quarantineActiveLayers({
    layersRootDir: deps.layersRootDir,
    components,
    reason: reason === "revoked" ? "remote_revoked" : "remote_halted",
  });
  deps.logger?.warn("fastLayer.running_layer_reverted", {
    reason,
    components: reverted.map((entry) => entry.component),
    nextCurrent: reverted.map((entry) => entry.nextCurrent ?? "builtin"),
  });
  captureLayerFailure("layer_revoked_revert", deps.surface, reason, {
    components: reverted.map((entry) => entry.component).join(","),
  });
  captureLayerAnalytics(deps.captureAnalytics, deps.surface, "layer_reverted", reason);
  return { kind: "running_layer_reverted", reason, components: reverted.map((entry) => entry.component) };
}

/** Activates a staged release (Brain before Desktop); reports failures to Sentry and PostHog. */
export function activateStagedFastLayer(args: {
  surface: FastLayerSurface;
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
    captureLayerFailure("layer_apply_failed", args.surface, result.reason, { component: result.component, kind: args.staged.kind });
    captureLayerAnalytics(args.captureAnalytics, args.surface, "layer_fallback_to_full", "apply_failed", args.mode);
    return { ok: false, reason: result.reason };
  }
  captureLayerAnalytics(args.captureAnalytics, args.surface, "layer_applied", args.staged.kind, args.mode);
  return { ok: true };
}
