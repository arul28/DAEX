import { app } from "electron";
import os from "node:os";
import path from "node:path";

import {
  resolveLayersRootDir,
  resolveLayerSigningConfig,
  runBootShim,
  type DaexBootHandle,
} from "./services/shared/layers";
import { resolveDefaultAdeHome } from "../shared/adeDirNames";
import { captureError } from "../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../shared/sentry/scrub";
import type { Logger } from "./services/logging/logger";
import { buildPackagedRuntimeNodeModulePaths } from "./services/runtime/packagedNodePath";
import { resolveOsBootTimeMs, type BeginBootDecision } from "./services/updates/crashReferee";
import {
  createDesktopCrashReferee,
  type CrashRefereeTelemetryEvent,
  type DesktopCrashReferee,
} from "./services/updates/desktopCrashReferee";
import { reportLayerTelemetryToSentry } from "./services/updates/layerTelemetry";

export type DesktopBootHandle = DaexBootHandle & {
  /**
   * Initializes/evaluates the unified pre-window native crash referee owned by
   * the boot shim. Late hooks (`stopService`, `logger`, `previousVersion`,
   * `onTelemetry`) are injected from `main.ts` before awaiting the check so
   * there is strictly one launch marker and zero double-counting.
   */
  beginUnifiedCrashReferee?: (args: {
    previousVersion: string | null;
    crashDumpsDir: string | null;
    logger: Logger;
    stopService: () => Promise<{ ok: boolean; message?: string }>;
    onTelemetry?: (event: CrashRefereeTelemetryEvent) => void;
  }) => Promise<BeginBootDecision | null>;
  desktopCrashReferee?: DesktopCrashReferee | null;
};

function computeLockedNodeModulesPaths(appDir: string): string[] {
  if (app.isPackaged && process.resourcesPath) {
    return buildPackagedRuntimeNodeModulePaths({ resourcesPath: process.resourcesPath });
  }
  return [path.join(appDir, "node_modules")];
}

function resolveDesktopAdeHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ADE_HOME?.trim() || env.DAEX_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  const rawChannel = env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() ?? "";
  const channel = rawChannel === "alpha" ? "alpha" : null;
  return resolveDefaultAdeHome(channel, os.homedir());
}

export function bootDesktop(options: {
  appDir: string;
  builtinMainPath: string;
}): void {
  const shellVersion = app.getVersion();
  const adeHome = resolveDesktopAdeHome(process.env);
  const signingConfig = resolveLayerSigningConfig({
    isPackaged: app.isPackaged,
    env: process.env,
  });
  const allowedNodeModulesPaths = computeLockedNodeModulesPaths(options.appDir);

  const result = runBootShim({
    component: "desktop",
    layersRootDir: resolveLayersRootDir(adeHome),
    keySet: signingConfig.keySet,
    runtimeEnv: {
      shellVersion,
      bakedFloor: signingConfig.bakedFloor,
    },
    defaultEntryRelPath: "main.cjs",
    allowedNodeModulesPaths,
    loadBuiltin: () => require(options.builtinMainPath),
    relaunchAndExit: ({ layerId, strikes, quarantined, error }) => {
      try {
        captureError(error instanceof Error ? error : new Error(String(error ?? "layer boot error")), {
          handled: true,
          level: "error",
          tags: {
            area: "auto_update",
            surface: "boot_shim",
            step: "relaunch",
            quarantined: String(quarantined),
          },
          fingerprint: ["auto_update", "boot_shim_relaunch", quarantined ? "quarantined" : "strike"],
          extra: {
            layerId,
            strikes,
            quarantined,
            error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 240),
          },
        });
      } catch {
        // Sentry may not be initialized before main.cjs compiles.
      }
      // NEVER fall back in the same process: ipcMain.handle and protocol.registerSchemesAsPrivileged are single-shot.
      try {
        app.relaunch();
      } catch {
        // Best-effort relaunch.
      }
      app.exit(1);
    },
    getOsBootTimeMs: () => resolveOsBootTimeMs(),
    onEvent: (event) => {
      // Buffered on handle.drainBootEvents() for PostHog + Sentry once main initializes;
      // also emit immediately to Sentry if already initialized.
      if (event.kind === "shim_relaunch") {
        try {
          reportLayerTelemetryToSentry(event);
        } catch {
          // Best-effort early capture.
        }
      }
    },
  });

  if (result.relaunched) return;

  const desktopHandle = result.handle as DesktopBootHandle;

  // Ensure clean quits before first window render never count as JS layer crash strikes.
  app.once("before-quit", () => {
    desktopHandle.reportCleanQuit();
  });

  let crashRefereeChecked = false;
  desktopHandle.beginUnifiedCrashReferee = async (args): Promise<BeginBootDecision | null> => {
    if (crashRefereeChecked) return null;
    crashRefereeChecked = true;
    desktopHandle.setRuntimeHooks({ stopService: args.stopService });

    const rawChannel = process.env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() ?? "";
    const channel = rawChannel === "alpha" ? "alpha" : null;
    if (!app.isPackaged || channel) return null;

    // Key the native crash referee by `shellVersion#layerId` when running on a
    // layer, and plain `shellVersion` when running built-in (preserving backward
    // compatibility with existing shell rescue manifests and rollback markers).
    const refereeVersionKey = desktopHandle.isBuiltin
      ? desktopHandle.shellVersion
      : desktopHandle.markerKey;

    const desktopReferee = createDesktopCrashReferee({
      version: refereeVersionKey,
      previousVersion: args.previousVersion,
      adeHome,
      channel,
      execPath: process.execPath,
      crashDumpsDir: args.crashDumpsDir,
      logger: args.logger,
      stopService: async () => {
        const hook = desktopHandle.getRuntimeHooks().stopService;
        if (hook) return await hook();
        return await args.stopService();
      },
      onTelemetry: args.onTelemetry,
      onBeforeNativeRollback: async (request) => {
        if (desktopHandle.isBuiltin) {
          return { handledByLayerQuarantine: false };
        }
        const crashSignature = request.evidence[0]?.kind
          ? `${request.evidence[0].kind}:${request.evidence[0].processName ?? "main"}`
          : null;
        const escalation = desktopHandle.evaluateNativeCrashEscalation({
          layerId: desktopHandle.layerId,
          crashSignature,
        });
        if (!escalation.escalateToShellRollback) {
          args.logger.warn("bootShim.native_crash_layer_quarantined", {
            layerId: escalation.quarantinedLayerId,
            reason: escalation.reason,
          });
          return { handledByLayerQuarantine: true };
        }
        args.logger.warn("bootShim.native_crash_escalating_to_shell_rollback", {
          layerId: escalation.quarantinedLayerId,
          reason: escalation.reason,
        });
        return { handledByLayerQuarantine: false };
      },
    });

    if (!desktopReferee) return null;
    desktopHandle.desktopCrashReferee = desktopReferee;
    desktopHandle.crashReferee = desktopReferee.crashReferee;
    desktopHandle.externalRescue = desktopReferee.externalRescue;

    // Tie `markHealthy()` on the boot handle directly to `crashReferee.markBootHealthy`
    // so there is one unified health transition and zero double-counting.
    desktopHandle.setRuntimeHooks({
      onMarkHealthy: () => {
        desktopReferee.markBootHealthy(process.pid);
      },
    });

    const decision = await desktopReferee.beginBoot(process.pid);
    if (decision.action === "rolled_back" && decision.rollbackResult?.reason === "layer_quarantined_relaunch") {
      try {
        app.relaunch();
      } catch {
        // Best-effort relaunch onto previousGood/builtin.
      }
      app.exit(1);
    }
    return decision;
  };
}
