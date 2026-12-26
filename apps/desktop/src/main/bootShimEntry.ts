import { app } from "electron";
import path from "node:path";

// Direct submodule imports, never the `./services/shared/layers` barrel or a
// broad helper module: every source file this entry bundles is part of the
// shell's `shellNativeHash` (scripts/release-tools/layers/shell-compat.mjs), so
// an unrelated import here blocks fast layers on the next release.
import { runBootShim, type DaexBootHandle } from "./services/shared/layers/bootShim";
import { resolveLayerRuntime } from "./services/shared/layers/layerRuntimeConfig";
import { resolveLayersRootDir } from "./services/shared/layers/layerStore";
import { desktopShellCompatCandidates } from "./services/shared/layers/shellCompatFile";
import { resolveDesktopBootAdeHome } from "./services/runtime/desktopBootHome";
import { captureError } from "../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../shared/sentry/scrub";
import type { Logger } from "./services/logging/logger";
import { buildPackagedRuntimeNodeModulePaths } from "./services/runtime/packagedNodePath";
import {
  createNodeCrashEvidenceScanner,
  resolveOsBootTimeMs,
  type BeginBootDecision,
} from "./services/updates/crashReferee";
import {
  createDesktopCrashReferee,
  type CrashRefereeTelemetryEvent,
  type DesktopCrashReferee,
} from "./services/updates/desktopCrashReferee";
import { recordWentBackInUpdatePolicy } from "./services/startupRecovery/updatePolicyCore";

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

/** On in the dev launcher's build only, and written out where it is used: see the same name in `main.ts`. */
declare const __ADE_DEV_HARNESS__: boolean | undefined;

function computeLockedNodeModulesPaths(appDir: string): string[] {
  if (app.isPackaged && process.resourcesPath) {
    return buildPackagedRuntimeNodeModulePaths({ resourcesPath: process.resourcesPath });
  }
  return [path.join(appDir, "node_modules")];
}

export function bootDesktop(options: {
  appDir: string;
  builtinMainPath: string;
}): void {
  // Before the shim notes this launch under ADE_HOME. `main.ts`, which turns the
  // mode on, asks again; it also folds `DAEX_*` names into `ADE_*`, which has not
  // happened yet here. The rule is loaded by path because an import would put its
  // files in `shellNativeHash`, though no shipped shell holds them, and `fs` here
  // because an import would change the shipped bundle.
  if (typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__ && !app.isPackaged
    && (process.env.ADE_DEV_HARNESS === "1" || process.env.DAEX_DEV_HARNESS === "1")) {
    try {
      const { assertHarnessIsolationPaths } = require(path.join(__dirname, "harnessIsolation.cjs")) as typeof import("./harnessIsolation");
      assertHarnessIsolationPaths({
        env: process.env,
        appDataPath: app.getPath("appData"),
        checkoutRoot: path.resolve(options.appDir, "..", ".."),
      });
    } catch (error) {
      (require("node:fs") as typeof import("node:fs")).writeSync(2, `[ade] ${error instanceof Error ? error.message : String(error)}\n`);
      app.exit(1);
      throw error;
    }
  }
  const shellVersion = app.getVersion();
  const { adeHome, channel: bootChannel } = resolveDesktopBootAdeHome({
    appDir: options.appDir,
    appName: app.getName(),
    env: process.env,
  });
  // Baked keys + the shell's native/ABI contract (`dist/shell-compat.json`).
  // Without the contract no layer can prove it was built for this shell, so
  // layers are refused (null keys) and the built-in boots.
  const layerRuntime = resolveLayerRuntime({
    isPackaged: app.isPackaged,
    env: process.env,
    shellVersion,
    resourcesDir: null,
    candidatePaths: desktopShellCompatCandidates(options.appDir),
  });
  const allowedNodeModulesPaths = computeLockedNodeModulesPaths(options.appDir);
  const layerExecPath = app.isPackaged && process.resourcesPath
    ? path.join(process.resourcesPath, "ade-cli", "layer-exec.cjs")
    : null;
  const builtinWorkerDirs = [
    path.dirname(options.builtinMainPath),
    ...(app.isPackaged && process.resourcesPath
      ? [
          path.join(process.resourcesPath, "app.asar.unpacked", "dist", "main"),
          path.join(process.resourcesPath, "ade-cli"),
        ]
      : []),
  ];

  const relaunchAndExit = (code: number): void => {
    // Release the single-instance lock before spawning the replacement so Windows
    // does not hit a lock-loss race during quarantine relaunch.
    try {
      app.releaseSingleInstanceLock();
    } catch {
      // Best-effort lock release before relaunch.
    }
    try {
      app.relaunch();
    } catch {
      // Best-effort relaunch onto previousGood/builtin.
    }
    app.exit(code);
  };

  const result = runBootShim({
    component: "desktop",
    layersRootDir: resolveLayersRootDir(adeHome),
    keySet: layerRuntime.keySet,
    runtimeEnv: layerRuntime.runtimeEnv,
    defaultEntryRelPath: "main.cjs",
    allowedNodeModulesPaths,
    layerExecPath,
    builtinWorkerDirs,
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
      relaunchAndExit(1);
    },
    getOsBootTimeMs: () => resolveOsBootTimeMs(),
  });

  if (result.relaunched) return;

  const desktopHandle = result.handle as DesktopBootHandle;

  // Ensure only genuine, non-cancelled quits before first window render mark
  // `cleanQuit` (a cancelled `before-quit` must never clear crash strikes!).
  app.on("will-quit", (event) => {
    if (!event.defaultPrevented) {
      desktopHandle.reportCleanQuit();
    }
  });
  app.once("quit", () => {
    desktopHandle.reportCleanQuit();
  });

  let crashRefereeChecked = false;
  desktopHandle.beginUnifiedCrashReferee = async (args): Promise<BeginBootDecision | null> => {
    if (crashRefereeChecked) return null;
    crashRefereeChecked = true;
    desktopHandle.setRuntimeHooks({ stopService: args.stopService });

    const rawChannel = process.env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase() ?? "";
    const channel = rawChannel === "alpha" ? "alpha" : bootChannel;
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

    // If Step 1 of the boot shim just quarantined the previous launch's layer
    // before `beginUnifiedCrashReferee` ran, inspect native crash dumps for
    // that failed launch so matching native crashes across 2+ distinct layers
    // still escalate to full-shell rollback instead of being hidden by the
    // replacement layer's marker key.
    if (desktopHandle.priorQuarantinedBoot) {
      const prior = desktopHandle.priorQuarantinedBoot;
      try {
        const scanner = createNodeCrashEvidenceScanner({
          platform: process.platform,
          crashpadDirs: args.crashDumpsDir ? [args.crashDumpsDir] : [],
          appProcessNames: ["ADE", "DAEX"],
          logger: args.logger,
        });
        const evidence = await scanner.scanSince(prior.startedAtMs);
        if (evidence.length > 0) {
          const crashSignature = evidence[0]?.kind
            ? `${evidence[0].kind}:${evidence[0].processName ?? "main"}`
            : "native_crash:main";
          const { distinctLayerCount } = desktopHandle.store.recordNativeCrashSignature(
            crashSignature,
            prior.layerId,
          );
          if (distinctLayerCount >= 2) {
            args.logger.warn("bootShim.prior_quarantined_layer_native_crash_escalating_to_shell_rollback", {
              layerId: prior.layerId,
              crashSignature,
              distinctLayerCount,
            });
            try {
              recordWentBackInUpdatePolicy({
                fromVersion: desktopHandle.shellVersion,
                toVersion: args.previousVersion ?? desktopHandle.shellVersion,
                reason: "matching_native_crash_across_layers",
                env: process.env,
                logger: args.logger,
              });
            } catch (policyError) {
              args.logger.error("bootShim.prior_quarantined_shell_quarantine_write_failed", {
                version: desktopHandle.shellVersion,
                error: scrubFreeTextThenCut(policyError instanceof Error ? policyError.message : String(policyError), 200),
              });
            }
            const rollbackResult = await desktopReferee.externalRescue.executeRollback({
              brokenVersion: desktopHandle.shellVersion,
              fallbackVersion: args.previousVersion,
              strikeCount: distinctLayerCount,
              evidence,
            });
            return {
              action: rollbackResult.rolledBack ? "rolled_back" : "rollback_failed",
              evaluation: {
                outcome: "threshold_reached",
                previousMarker: null,
                evaluatedVersion: desktopHandle.shellVersion,
                strikes: distinctLayerCount,
                threshold: 2,
                evidence,
                quarantined: true,
                shouldRollback: true,
              },
              marker: null,
              rollbackResult,
            };
          }
        }
      } catch (error) {
        args.logger.warn("bootShim.prior_quarantined_layer_native_scan_failed", {
          layerId: prior.layerId,
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
      }
    }

    const decision = await desktopReferee.beginBoot(process.pid);
    if (decision.action === "rolled_back" && decision.rollbackResult?.reason === "layer_quarantined_relaunch") {
      desktopHandle.reportCleanQuit();
      args.logger.flushSync?.();
      relaunchAndExit(1);
    }
    return decision;
  };
}
