#!/usr/bin/env node
// Apply DAEX_* -> ADE_* alias resolution (honoring DAEX_ENV_MIRROR) before
// reading ADE_HOME for layer discovery so the stub and CLI agree on the home.
import "../../desktop/src/shared/envAliasesInit";
import fs from "node:fs";
import path from "node:path";

import { buildPackagedRuntimeNodeModulePaths } from "../../desktop/src/main/services/runtime/packagedNodePath";
import { resolveMachineAdeDir } from "./services/projects/machineLayout";
// Direct submodule imports, never the layers barrel: every source file this
// entry bundles is part of the shell's `shellNativeHash`
// (scripts/release-tools/layers/shell-compat.mjs).
import { resolveActiveSkillsLayerRoot } from "../../desktop/src/main/services/shared/layers/activeLayers";
import { loadVerifiedModuleFromReader } from "../../desktop/src/main/services/shared/layers/bootShim";
import { runEntry } from "../../desktop/src/main/services/shared/layers/execStub";
import { resolveLayerRuntime, type ResolvedLayerRuntime } from "../../desktop/src/main/services/shared/layers/layerRuntimeConfig";
import { createLayerStore, resolveLayersRootDir } from "../../desktop/src/main/services/shared/layers/layerStore";
import { resolveLayerEntryRelativePath } from "../../desktop/src/main/services/shared/layers/layerVerifier";
import { LAYER_STATE_FILENAME } from "../../desktop/src/main/services/shared/layers/types";
import { needsSkillsLayer } from "./lib/skillsLayerGate";
import { computeRuntimeBuildHash } from "./services/runtime/runtimeBuildIdentity";

declare const __ADE_VERSION__: string | undefined;

type PackagedFastPathModule = {
  runPackagedFastPath?: (argv: string[]) => boolean | Promise<boolean>;
};

/**
 * Permanent Brain / CLI boot stub (`Resources/ade-cli/cli.cjs` in packaged apps).
 *
 * Keeps the launchd plist and Windows startup launcher path immutable across
 * updates (zero service-file churn). At startup:
 * 1. For lightweight fast-path commands (`--version`, read-only `apple`/`expo plan`,
 *    device actions, `chat note`, `ledger record`),
 *    resolves the active verified `brain` layer (or built-in) and runs the tiny
 *    `cli-fast.cjs` (~48 KB) before ever touching the ~18 MB `cli-impl.cjs` or
 *    skills layers. Any unhandled case falls back cleanly to the full path.
 * 2. Resolves active verified `brain` layer (fail-closed when signing keys are
 *    empty/unconfigured in Wave 2, falling back immediately to `cli-impl.cjs`).
 * 3. Sets `ADE_RUNTIME_BUILD_HASH` in-process (to active `layerId` or the
 *    SHA-256 of built-in `cli-impl.cjs`), clearing any stale `DAEX_RUNTIME_BUILD_HASH`
 *    inherited from pre-Wave-2 service definitions.
 * 4. Sets `ADE_AGENT_SKILLS_DIRS` in-process to the active verified `skills`
 *    layer root unless already explicitly set by the caller. Only for commands
 *    that use skills in this process (`needsSkillsLayer`).
 * 5. Executes the verified `brain` layer strictly from memory with `m.paths`
 *    locked to the shell's `app.asar/node_modules` (or requires `cli-impl.cjs`).
 */

/**
 * Check for file existence without triggering Electron's ASAR archive header
 * parser: a normal `fs.existsSync(".../app.asar")` under `ELECTRON_RUN_AS_NODE`
 * opens and parses the entire ~150 MB ASAR index (~8-10 ms on every CLI call).
 */
function existsNoAsar(filePath: string): boolean {
  const proc = process as NodeJS.Process & { noAsar?: boolean };
  const previous = proc.noAsar;
  proc.noAsar = true;
  try {
    return fs.existsSync(filePath);
  } finally {
    proc.noAsar = previous;
  }
}

function isPackagedCliDir(stubDir: string): boolean {
  // Never allow an env var to downgrade packaged detection (would expose
  // unpackaged-only `ADE_LAYER_TEST_PUBLIC_KEY` inside a signed app bundle).
  if (path.basename(stubDir).toLowerCase() !== "ade-cli") return false;
  const resourcesDir = path.dirname(stubDir);
  return (
    existsNoAsar(path.join(resourcesDir, "app.asar"))
    || existsNoAsar(path.join(resourcesDir, "app-arm64.asar"))
    || existsNoAsar(path.join(resourcesDir, "app-x64.asar"))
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

function isFastPathCandidateArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const first = argv[0]!;
  if (first === "--version" || first === "-v" || first === "version") return true;
  if (first.startsWith("-") && (argv.includes("--version") || argv.includes("-v") || argv.includes("version"))) {
    return true;
  }
  if (argv[0] === "runtime" && argv[1] === "status") return true;
  let i = 0;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) i += 1;
  if (argv[i] === "--socket" && typeof argv[i + 1] === "string") i += 2;
  else if (argv[i]?.startsWith("--socket=")) i += 1;
  while (i < argv.length && (argv[i] === "--text" || argv[i] === "--json")) i += 1;
  if (["apple", "android", "screen", "browser", "app-control", "screen-control", "copilot"].includes(argv[i] ?? "")) {
    let j = i + 1;
    while (j < argv.length && (argv[j] === "--text" || argv[j] === "--json")) j += 1;
    if ([
      "observe", "snapshot", "click", "tap", "tap-element", "fill-element", "fill", "type", "press", "key",
      "scroll", "scroll-to", "swipe", "drag", "wait", "watch", "settle", "frame", "text", "tabs", "close",
      "open", "look", "status", "batch", "do",
    ].includes(argv[j] ?? "")) return true;
  }
  if (argv[i] === "chat" && argv[i + 1] === "note") return true;
  if (argv[i] === "ledger" && ["record", "log", "add", "update"].includes(argv[i + 1] ?? "")) return true;
  return argv.includes("plan") && (argv.includes("apple") || argv.includes("expo"));
}

function runFullBrainStub(context: {
  stubDir: string;
  builtinCliPath: string;
  shellVersion: string;
  packaged: boolean;
  layersRootDir: string;
  layerRuntime?: ResolvedLayerRuntime;
}): void {
  const { stubDir, builtinCliPath, shellVersion, packaged, layersRootDir } = context;
  // Baked keys + the shell's native/ABI contract. Missing `shell-compat.json`
  // (dev or pre-Wave-3 builds) means no layer can prove it fits this shell:
  // refuse layers and run `cli-impl.cjs`. Plain Node can not read inside
  // `app.asar`, so the unpacked mirror and `Resources/ade-cli/` copy count too.
  const layerRuntime = context.layerRuntime ?? resolveLayerRuntime({
    isPackaged: packaged,
    env: process.env,
    shellVersion,
    resourcesDir: packaged ? path.dirname(stubDir) : null,
  });
  const { keySet, runtimeEnv } = layerRuntime;

  // Set ADE_AGENT_SKILLS_DIRS in-process to active verified skills layer root
  // unless already explicitly provided by the user/caller.
  if (
    !process.env.ADE_AGENT_SKILLS_DIRS?.trim()
    && !process.env.DAEX_AGENT_SKILLS_DIRS?.trim()
    && needsSkillsLayer(process.argv.slice(2), layersRootDir)
  ) {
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
          layerRuntime: ResolvedLayerRuntime;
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

/**
 * Invokes `mod.runPackagedFastPath(argv)` and calls `fallback()` at most once
 * when the fast path declines or throws — never catching exceptions thrown by
 * `fallback()` itself (which would re-enter full layer boot and burn strikes).
 */
function invokeFastPathModule(
  mod: PackagedFastPathModule,
  argv: string[],
  fallback: () => void,
): void {
  if (typeof mod?.runPackagedFastPath !== "function") {
    fallback();
    return;
  }
  let outcome: boolean | Promise<boolean>;
  try {
    outcome = mod.runPackagedFastPath(argv);
  } catch {
    fallback();
    return;
  }
  if (outcome && typeof (outcome as Promise<boolean>).then === "function") {
    void (outcome as Promise<boolean>).then(
      (handled) => {
        if (!handled) fallback();
      },
      () => {
        fallback();
      },
    );
    return;
  }
  if (!outcome) {
    fallback();
  }
}

function loadBuiltinFastModule(builtinFastPath: string): PackagedFastPathModule | null {
  if (!fs.existsSync(builtinFastPath)) return null;
  try {
    return require(builtinFastPath) as PackagedFastPathModule;
  } catch {
    return null;
  }
}

function runBrainStub(): void {
  const stubDir = __dirname;
  const builtinCliPath = path.join(stubDir, "cli-impl.cjs");
  const builtinFastPath = path.join(stubDir, "cli-fast.cjs");
  const shellVersion = typeof __ADE_VERSION__ === "string" && __ADE_VERSION__.trim()
    ? __ADE_VERSION__.trim()
    : "0.0.0";
  const packaged = isPackagedCliDir(stubDir);
  const adeHome = resolveMachineAdeDir(process.env);
  const layersRootDir = resolveLayersRootDir(adeHome);
  const argv = process.argv.slice(2);

  if (isFastPathCandidateArgv(argv)) {
    const brainStatePath = path.join(layersRootDir, "brain", LAYER_STATE_FILENAME);
    const hasBrainLayerState = fs.existsSync(brainStatePath) || fs.existsSync(`${brainStatePath}.lkg`);
    if (!hasBrainLayerState) {
      const fastMod = loadBuiltinFastModule(builtinFastPath);
      if (fastMod) {
        invokeFastPathModule(fastMod, argv, () => (
          runFullBrainStub({ stubDir, builtinCliPath, shellVersion, packaged, layersRootDir })
        ));
        return;
      }
    } else {
      const layerRuntime = resolveLayerRuntime({
        isPackaged: packaged,
        env: process.env,
        shellVersion,
        resourcesDir: packaged ? path.dirname(stubDir) : null,
      });
      const fallback = () => runFullBrainStub({
        stubDir,
        builtinCliPath,
        shellVersion,
        packaged,
        layersRootDir,
        layerRuntime,
      });
      const store = createLayerStore({ layersRootDir, component: "brain" });
      const resolved = store.resolveActive({
        keySet: layerRuntime.keySet,
        runtimeEnv: layerRuntime.runtimeEnv,
      });
      if (resolved.kind === "layer") {
        // Match `activeLayers.ts`: verify the layer's primary `cli.cjs` entry
        // as well as `cli-fast.cjs` so a damaged update cannot report a version
        // that normal execution would reject and fall back to built-in.
        const primaryEntry = resolveLayerEntryRelativePath(resolved.reader, "cli.cjs");
        const fastEntry = primaryEntry
          ? resolveLayerEntryRelativePath(resolved.reader, "cli-fast.cjs")
          : null;
        let fastMod: PackagedFastPathModule | null = null;
        if (primaryEntry && fastEntry) {
          try {
            resolved.reader.readFile(primaryEntry);
            resolved.reader.readFile(fastEntry);
            (globalThis as { __daexBrainBoot?: { component: "brain"; layerId: string } }).__daexBrainBoot = {
              component: "brain",
              layerId: resolved.layerId,
            };
            process.env.ADE_RUNTIME_BUILD_HASH = resolved.layerId;
            delete process.env.DAEX_RUNTIME_BUILD_HASH;
            const loaded = loadVerifiedModuleFromReader({
              reader: resolved.reader,
              entryRelPath: fastEntry,
              allowedNodeModulesPaths: resolveLockedNodeModules(stubDir, packaged),
              virtualBaseDir: resolved.dir,
            });
            fastMod = loaded.exports as PackagedFastPathModule;
          } catch {
            fastMod = null;
          }
        }
        if (fastMod) {
          invokeFastPathModule(fastMod, argv, fallback);
          return;
        }
        fallback();
        return;
      }
      const fastMod = loadBuiltinFastModule(builtinFastPath);
      if (fastMod) {
        invokeFastPathModule(fastMod, argv, fallback);
        return;
      }
      fallback();
      return;
    }
  }

  runFullBrainStub({ stubDir, builtinCliPath, shellVersion, packaged, layersRootDir });
}

runBrainStub();
