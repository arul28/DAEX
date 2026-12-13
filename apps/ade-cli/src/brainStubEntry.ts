#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { buildPackagedRuntimeNodeModulePaths } from "../../desktop/src/main/services/runtime/packagedNodePath";
import { resolveMachineAdeDir } from "./services/projects/machineLayout";
// Direct submodule imports, never the layers barrel: every source file this
// entry bundles is part of the shell's `shellNativeHash`
// (scripts/release-tools/layers/shell-compat.mjs).
import { resolveActiveSkillsLayerRoot } from "../../desktop/src/main/services/shared/layers/activeLayers";
import { runEntry } from "../../desktop/src/main/services/shared/layers/execStub";
import { resolveLayerRuntime } from "../../desktop/src/main/services/shared/layers/layerRuntimeConfig";
import { resolveLayersRootDir } from "../../desktop/src/main/services/shared/layers/layerStore";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";

declare const __ADE_VERSION__: string | undefined;

/**
 * Permanent Brain / CLI boot stub (`Resources/ade-cli/cli.cjs` in packaged apps).
 *
 * Keeps the launchd plist and Windows startup launcher path immutable across
 * updates (zero service-file churn). At startup:
 * 1. Resolves active verified `brain` layer (fail-closed when signing keys are
 *    empty/unconfigured in Wave 2, falling back immediately to `cli-impl.cjs`).
 * 2. Sets `ADE_RUNTIME_BUILD_HASH` in-process (to active `layerId` or the
 *    SHA-256 of built-in `cli-impl.cjs`), clearing any stale `DAEX_RUNTIME_BUILD_HASH`
 *    inherited from pre-Wave-2 service definitions.
 * 3. Sets `ADE_AGENT_SKILLS_DIRS` in-process to the active verified `skills`
 *    layer root unless already explicitly set by the caller.
 * 4. Executes the verified `brain` layer strictly from memory with `m.paths`
 *    locked to the shell's `app.asar/node_modules` (or requires `cli-impl.cjs`).
 */

function isPackagedCliDir(stubDir: string): boolean {
  // Never allow an env var to downgrade packaged detection (would expose
  // unpackaged-only `ADE_LAYER_TEST_PUBLIC_KEY` inside a signed app bundle).
  if (path.basename(stubDir).toLowerCase() !== "ade-cli") return false;
  const resourcesDir = path.dirname(stubDir);
  return (
    fs.existsSync(path.join(resourcesDir, "app.asar"))
    || fs.existsSync(path.join(resourcesDir, "app-arm64.asar"))
    || fs.existsSync(path.join(resourcesDir, "app-x64.asar"))
  );
}

function resolveLockedNodeModules(stubDir: string, isPackaged: boolean): string[] {
  const resourcesDir = path.dirname(stubDir);
  if (isPackaged) {
    return buildPackagedRuntimeNodeModulePaths({ resourcesPath: resourcesDir });
  }
  const fallback = path.join(resourcesDir, "node_modules");
  return fs.existsSync(fallback) ? [fallback] : [];
}

function runBrainStub(): void {
  const stubDir = __dirname;
  const builtinCliPath = path.join(stubDir, "cli-impl.cjs");
  const shellVersion = typeof __ADE_VERSION__ === "string" && __ADE_VERSION__.trim()
    ? __ADE_VERSION__.trim()
    : "0.0.0";
  const packaged = isPackagedCliDir(stubDir);
  const adeHome = resolveMachineAdeDir(process.env);
  const layersRootDir = resolveLayersRootDir(adeHome);
  // Baked keys + the shell's native/ABI contract. Missing `shell-compat.json`
  // (dev or pre-Wave-3 builds) means no layer can prove it fits this shell:
  // refuse layers and run `cli-impl.cjs`. Plain Node can not read inside
  // `app.asar`, so the unpacked mirror and `Resources/ade-cli/` copy count too.
  const layerRuntime = resolveLayerRuntime({
    isPackaged: packaged,
    env: process.env,
    shellVersion,
    resourcesDir: packaged ? path.dirname(stubDir) : null,
  });
  const { keySet, runtimeEnv } = layerRuntime;

  // Set ADE_AGENT_SKILLS_DIRS in-process to active verified skills layer root
  // unless already explicitly provided by the user/caller.
  if (!process.env.ADE_AGENT_SKILLS_DIRS?.trim() && !process.env.DAEX_AGENT_SKILLS_DIRS?.trim()) {
    try {
      const activeSkills = resolveActiveSkillsLayerRoot({
        layersRootDir,
        keySet,
        runtimeEnv,
      });
      if (activeSkills) {
        process.env.ADE_AGENT_SKILLS_DIRS = activeSkills.dir;
      }
    } catch {
      // Fail-closed: leave bundled skills discovery intact.
    }
  }

  runEntry("brain", "cli.cjs", {
    layersRootDir,
    keySet,
    runtimeEnv,
    allowedNodeModulesPaths: resolveLockedNodeModules(stubDir, packaged),
    builtinPath: builtinCliPath,
    recordStartupStrike: true,
    onResolved: ({ kind, layerId, reader, markHealthy, recordFailure }) => {
      // Expose explicit readiness & startup-failure hooks so `daex serve`
      // clears strikes and ratchets floor/minSeq ONLY once the RPC socket is
      // bound and serving, and records startup strikes ONLY on real startup
      // failures (excluding `socket_owned_by_other` duplicate-start refusals
      // and usage errors).
      (globalThis as {
        __daexBrainBoot?: {
          component: "brain";
          layerId: string | null;
          shellVersion: string;
          layerRuntime: typeof layerRuntime;
          layerExecPath: string;
          builtinWorkerDirs: readonly string[];
          layersRootDir: string;
          getVerifiedReader: (layerName?: string) => typeof reader;
          markHealthy: () => void;
          recordFailure: (reason: string) => void;
        };
      }).__daexBrainBoot = {
        component: "brain",
        layerId,
        shellVersion,
        layerRuntime,
        layerExecPath: path.join(stubDir, "layer-exec.cjs"),
        builtinWorkerDirs: [stubDir],
        layersRootDir,
        getVerifiedReader: (layerName?: string) => (layerName && layerName !== "brain" ? null : reader),
        markHealthy,
        recordFailure,
      };
      // Observe fatal uncaught exceptions during `serve` startup (without
      // interfering with default Node crash handling or Sentry). Automatically
      // a no-op after `markHealthy()` or for handled refusals (`socket_owned_by_other`,
      // `CliUsageError`, or storage-wait errors).
      if (kind === "layer" && layerId && process.argv.slice(2).includes("serve")) {
        process.on("uncaughtExceptionMonitor", (error: unknown) => {
          const err = error as { code?: unknown; name?: unknown } | null;
          if (
            err?.name === "StorageNotAnsweringError"
            || err?.code === "storage_read_failed"
            || err?.code === "socket_owned_by_other"
          ) {
            return;
          }
          recordFailure("serve_uncaught_exception");
        });
      }
      if (kind === "layer" && layerId) {
        process.env.ADE_RUNTIME_BUILD_HASH = layerId;
        delete process.env.DAEX_RUNTIME_BUILD_HASH;
      } else {
        const builtinHash = computeRuntimeBuildHash(builtinCliPath);
        if (builtinHash) {
          process.env.ADE_RUNTIME_BUILD_HASH = builtinHash;
          delete process.env.DAEX_RUNTIME_BUILD_HASH;
        }
      }
    },
  });
}

runBrainStub();
