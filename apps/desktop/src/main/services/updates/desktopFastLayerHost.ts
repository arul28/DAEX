import fs from "node:fs";
import path from "node:path";

import type { UpdateInterruptedChat } from "../../../shared/types";
import type { ProductAnalyticsService } from "../analytics/productAnalyticsService";
import type { Logger } from "../logging/logger";
import { resolveActiveBrainLayer } from "../shared/layers/activeLayers";
import type { DaexBootHandle } from "../shared/layers/bootShim";
import { createLayerStore } from "../shared/layers/layerStore";
import type { ResolvedLayerRuntime } from "../shared/layers/layerRuntimeConfig";
import { compareLayerSemver } from "../shared/layers/layerVerifier";
import type { FastLayerHost } from "./autoUpdateService";
import { noteInPlaceLayerVersion } from "./effectiveAppVersion";
import {
  activateStagedFastLayer,
  captureLayerFailure,
  checkAndStageFastLayer,
} from "./fastLayerUpdate";

/**
 * Electron host for macOS & Windows fast signed-layer updates: stages through
 * the shared client, then applies in the fastest safe way:
 * - renderer-only: activate + swap the `daex-ui://` reader + reload windows
 *   (no quit, no Brain stop, terminals keep running);
 * - Brain layer: activate + immediate Brain service restart (graceful
 *   stop, then `launchctl kickstart` on macOS, supervised Brain swap on Windows);
 * - Desktop + Brain: the above, then release single-instance lock +
 *   `app.relaunch(); app.exit(0)` so the boot shim boots the verified layer
 *   (~2–3 s total).
 */
export function createDesktopFastLayerHost(deps: {
  logger: Logger;
  platform: NodeJS.Platform;
  shellVersion: string;
  /** Effective version this process runs now (renderer-only applies raise it in place). */
  effectiveVersion: () => string;
  bootHandle: DaexBootHandle | null;
  layersRootDir: string;
  layerRuntime: ResolvedLayerRuntime;
  trafficCopBaseUrl: () => string | null;
  productAnalyticsService?: Pick<ProductAnalyticsService, "captureInternal">;
  /** True when a managed background service (launchd on macOS, supervisor on Windows) currently runs the Brain. */
  brainIsManagedService: boolean | (() => boolean);
  /** Saves drafts, flushes storage, persists the update workspace and lists live chats. */
  prepareRelaunch: (args: { resumeChats: boolean; automatic: boolean; requestedRemotely?: boolean }) => Promise<UpdateInterruptedChat[]>;
  /**
   * Marks the coming Brain stop as an accepted update (chats continue on the
   * next start) and opens the pool's update window so it does not "repair"
   * the restarting service. `clearBrainUpdateStop` undoes it after a failure.
   */
  noteBrainUpdateStop: () => void;
  clearBrainUpdateStop: () => void;
  /** Reloads every app window ignoring the HTTP cache. */
  reloadWindows: () => void;
  /** True when at least one non-minimized DAEX window is currently visible. */
  hasVisibleWindow?: () => boolean;
  /** Marks `restoreUpdateWorkspaceOnLaunch` so a revocation relaunch reopens all saved windows. */
  markRestoreWorkspaceOnLaunch?: () => void;
  /** `reportCleanQuit` + `releaseSingleInstanceLock` + `app.relaunch()` + `app.exit(0)`. */
  relaunchApp: (options?: { foreground?: boolean }) => void;
  /** Immediate Brain service restart (graceful stop, then `launchctl kickstart` on macOS, supervised swap on Windows). */
  kickstartBrain: () => Promise<{ ok: boolean; error: string | null }>;
}): FastLayerHost {
  const isBrainManagedService = (): boolean =>
    typeof deps.brainIsManagedService === "function"
      ? deps.brainIsManagedService()
      : deps.brainIsManagedService;
  const captureAnalytics = deps.productAnalyticsService
    ? (capture: Parameters<ProductAnalyticsService["captureInternal"]>[0]) => deps.productAnalyticsService?.captureInternal(capture)
    : undefined;

  const activeBrainLayer = (): { layerId: string; version: string } | null => {
    try {
      return resolveActiveBrainLayer({
        layersRootDir: deps.layersRootDir,
        keySet: deps.layerRuntime.keySet,
        runtimeEnv: deps.layerRuntime.runtimeEnv,
      });
    } catch {
      return null;
    }
  };

  const restartBrain = async (): Promise<{ ok: boolean; reason?: string }> => {
    deps.noteBrainUpdateStop();
    const result = await deps.kickstartBrain();
    if (!result.ok) {
      deps.clearBrainUpdateStop();
      deps.logger.warn("autoUpdate.fast_layer_brain_kickstart_failed", { error: result.error ?? null });
      return { ok: false, reason: "brain_kickstart_failed" };
    }
    return { ok: true };
  };

  // A renderer-only layer applied in place is what the windows show until relaunch.
  let appliedInPlace: { version: string; layerId: string; appliedAt: number } | null = null;
  // The booted layer's apply time never changes during this launch, so a
  // time the state file recorded is read once per layer, not on every snapshot.
  let bootedAppliedAt: { layerId: string; appliedAt: number } | null = null;
  let warnedUnreadableFor: string | null = null;

  /**
   * When the booted layer was applied: the activation the store recorded, or,
   * for a state file written before it recorded one, the last state write
   * while that layer was current. The layer folder's own times say when it
   * was staged (often hours before the person applied it), so they are only
   * the last resort, and never cached: the next read may reach the state file.
   */
  const readBootedAppliedAt = (handle: DaexBootHandle): number | null => {
    const layerId = handle.layerId;
    if (!layerId) return null;
    if (bootedAppliedAt?.layerId === layerId) return bootedAppliedAt.appliedAt;
    try {
      const state = handle.store.readState();
      let recorded: number | null = null;
      if (state.activated) {
        if (state.activated.layerId === layerId) recorded = state.activated.atMs;
      } else if (state.current === layerId) {
        recorded = Math.trunc(state.updatedAtMs);
      }
      if (recorded !== null) {
        bootedAppliedAt = { layerId, appliedAt: recorded };
        return recorded;
      }
    } catch (error) {
      if (warnedUnreadableFor !== layerId) {
        warnedUnreadableFor = layerId;
        deps.logger.warn("autoUpdate.fast_layer_applied_at_unreadable", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    try {
      return Math.trunc(fs.statSync(path.join(handle.store.componentDir, layerId)).mtimeMs);
    } catch {
      // No folder either: the time is unknown, which the status line omits.
      return null;
    }
  };

  return {
    countdownMs: 5_000,
    activeLayer: () => {
      if (appliedInPlace) return { version: appliedInPlace.version, appliedAt: appliedInPlace.appliedAt };
      const handle = deps.bootHandle;
      if (!handle || handle.isBuiltin || !handle.layerId) return null;
      return { version: handle.effectiveVersion, appliedAt: readBootedAppliedAt(handle) };
    },
    checkAndStage: async (ctx) => {
      const brain = activeBrainLayer();
      const desktopVersion = deps.effectiveVersion();
      // A Brain-only release is newer than what runs only if it beats BOTH the
      // Desktop and the active Brain layer; otherwise it would be offered again.
      const effectiveVersion = brain && (compareLayerSemver(brain.version, desktopVersion) ?? 0) > 0
        ? brain.version
        : desktopVersion;
      return await checkAndStageFastLayer({
        surface: "desktop",
        platform: deps.platform,
        trafficCopBaseUrl: deps.trafficCopBaseUrl(),
        auth: ctx.auth,
        track: ctx.track,
        effectiveVersion,
        desktopEffectiveVersion: desktopVersion,
        shellVersion: deps.shellVersion,
        activeLayerIds: {
          // The renderer layer swapped in place is what the windows run now.
          desktop: appliedInPlace?.layerId ?? (deps.bootHandle && !deps.bootHandle.isBuiltin ? deps.bootHandle.layerId : null),
          brain: brain?.layerId ?? null,
        },
        layersRootDir: deps.layersRootDir,
        layerRuntime: deps.layerRuntime,
        revokedVersions: ctx.revokedVersions,
        skippedVersions: ctx.skippedVersions,
        onProgress: ctx.onProgress,
        captureAnalytics,
        logger: deps.logger,
      });
    },
    prepare: (args) => deps.prepareRelaunch(args),
    apply: async ({ staged, automatic, onQuit }) => {
      const mode = automatic ? "automatic" : "manual";
      // A Brain this app owns as a child (no managed background service) has no
      // instant restart: stopping it ends the pool for this launch. Such
      // machines take Brain layers through the full update (or on quit), never
      // in place.
      if (staged.brainLayerId && !isBrainManagedService() && !onQuit) {
        captureLayerFailure("layer_apply_failed", "desktop", "brain_not_managed_service", {}, deps.platform);
        return { ok: false, reason: "brain_not_managed_service" };
      }
      // Renderer-only: prove the new reader (and the boot handle that serves
      // it) BEFORE activating, so a refusal leaves the store untouched.
      let rendererSwap: (() => void) | null = null;
      if (staged.kind === "renderer_only" && !onQuit) {
        const handle = deps.bootHandle;
        if (!handle || !staged.desktopLayerId) {
          captureLayerFailure("layer_apply_failed", "desktop", "no_boot_handle", {}, deps.platform);
          return { ok: false, reason: "no_boot_handle" };
        }
        const resolved = createLayerStore({ layersRootDir: deps.layersRootDir, component: "desktop" })
          .resolveLayerById(staged.desktopLayerId, {
            keySet: deps.layerRuntime.keySet,
            runtimeEnv: deps.layerRuntime.runtimeEnv,
            verifyAllFiles: true,
            rejectUndeclaredFiles: true,
          });
        if (resolved.kind !== "layer") {
          captureLayerFailure("layer_apply_failed", "desktop", resolved.reason, {}, deps.platform);
          return { ok: false, reason: "renderer_reader_unverified" };
        }
        const layerId = staged.desktopLayerId;
        rendererSwap = () => {
          handle.setRendererReader(resolved.reader);
          appliedInPlace = { version: staged.version, layerId, appliedAt: Date.now() };
          noteInPlaceLayerVersion(staged.version);
        };
      }

      const activated = activateStagedFastLayer({
        surface: "desktop",
        platform: deps.platform,
        staged,
        layersRootDir: deps.layersRootDir,
        layerRuntime: deps.layerRuntime,
        mode,
        captureAnalytics,
      });
      if (!activated.ok) return { ok: false, reason: activated.reason };

      if (onQuit) {
        // The app is quitting: the next launch boots the activated layers. A
        // managed Brain restarts now so the service never lags behind the app.
        if (staged.brainLayerId && isBrainManagedService()) await restartBrain();
        return { ok: true };
      }
      if (rendererSwap) {
        // Serve the new verified renderer bytes from memory, then reload.
        rendererSwap();
        deps.logger.info("autoUpdate.fast_layer_renderer_swapped", { version: staged.version });
        deps.reloadWindows();
        return { ok: true };
      }

      if (staged.brainLayerId) {
        const restarted = await restartBrain();
        if (!restarted.ok) {
          // The Brain layer is active and boots on the next service start; the
          // apply still counts as done so nothing reverts half-way.
          captureLayerFailure("layer_apply_failed", "desktop", restarted.reason ?? "brain_restart_failed", {}, deps.platform);
        }
      }
      if (staged.kind === "desktop_and_brain") {
        const foreground = !automatic;
        deps.logger.info("autoUpdate.fast_layer_relaunch", { version: staged.version, foreground });
        deps.relaunchApp({ foreground });
      }
      return { ok: true };
    },
    revertRunningLayer: async ({ components, reason, userInitiated }) => {
      const hasBrain = components.includes("brain");
      const hasDesktop = components.includes("desktop");
      const runningDesktopLayer = Boolean(appliedInPlace || (deps.bootHandle && !deps.bootHandle.isBuiltin));
      const shouldRelaunchDesktop = hasDesktop && runningDesktopLayer;
      if (shouldRelaunchDesktop) {
        try {
          await deps.prepareRelaunch({ resumeChats: false, automatic: !userInitiated });
          deps.markRestoreWorkspaceOnLaunch?.();
        } catch (error) {
          deps.logger.warn("autoUpdate.fast_layer_revert_prepare_failed", {
            reason,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if ((hasBrain || shouldRelaunchDesktop) && isBrainManagedService()) {
        const restarted = await restartBrain();
        if (!restarted.ok) {
          captureLayerFailure("layer_apply_failed", "desktop", restarted.reason ?? "brain_restart_failed", {}, deps.platform);
        }
      }
      if (shouldRelaunchDesktop) {
        const foreground = userInitiated || (deps.hasVisibleWindow?.() ?? false);
        deps.logger.info("autoUpdate.fast_layer_revert_relaunch", { reason, foreground });
        deps.relaunchApp({ foreground });
      }
    },
  };
}
