import fs from "node:fs";
import path from "node:path";

import { normalizeSafeLayerRelativePath, resolveLayerEntryRelativePath } from "./layerVerifier";
import type { LayerComponent, VerifiedLayerReader } from "./types";

/**
 * Runtime metadata exposed by the permanent Brain boot stub
 * (`Resources/ade-cli/cli.cjs`) so forked worker helpers can route through
 * the immutable verified runner (`Resources/ade-cli/layer-exec.cjs`) instead
 * of executing writable sibling files inside an active layer directory.
 */
export type DaexBrainBootHandle = {
  readonly component?: LayerComponent;
  readonly layerId: string | null;
  readonly layerExecPath?: string | null;
  readonly builtinWorkerDirs?: readonly string[];
  readonly layersRootDir?: string | null;
  getVerifiedReader?: (layerName?: string) => VerifiedLayerReader | null;
  markHealthy: () => void;
  recordFailure: (reason: string) => void;
};

export type VerifiedWorkerForkTarget = {
  modulePath: string;
  args: string[];
  routedThroughLayerExec: boolean;
};

type BootContextCandidate = {
  component: LayerComponent;
  layerId: string | null;
  layerExecPath: string | null;
  builtinWorkerDirs: readonly string[];
  layersRootDir?: string | null;
  verifiedReader?: VerifiedLayerReader | null;
};

function readActiveBootContext(): BootContextCandidate | null {
  const g = globalThis as {
    __daexBrainBoot?: DaexBrainBootHandle;
    __daexBoot?: {
      component?: LayerComponent;
      layerId?: string | null;
      isBuiltin?: boolean;
      layerExecPath?: string | null;
      builtinWorkerDirs?: readonly string[];
      layersRootDir?: string | null;
      getVerifiedReader?: (layerName?: string) => VerifiedLayerReader | null;
    };
  };

  if (g.__daexBrainBoot && g.__daexBrainBoot.layerId) {
    return {
      component: g.__daexBrainBoot.component ?? "brain",
      layerId: g.__daexBrainBoot.layerId,
      layerExecPath: g.__daexBrainBoot.layerExecPath ?? null,
      builtinWorkerDirs: g.__daexBrainBoot.builtinWorkerDirs ?? [],
      layersRootDir: g.__daexBrainBoot.layersRootDir ?? null,
      verifiedReader: g.__daexBrainBoot.getVerifiedReader?.() ?? null,
    };
  }

  if (g.__daexBoot && !g.__daexBoot.isBuiltin && g.__daexBoot.layerId) {
    return {
      component: g.__daexBoot.component ?? "desktop",
      layerId: g.__daexBoot.layerId,
      layerExecPath: g.__daexBoot.layerExecPath ?? null,
      builtinWorkerDirs: g.__daexBoot.builtinWorkerDirs ?? [],
      layersRootDir: g.__daexBoot.layersRootDir ?? null,
      verifiedReader: g.__daexBoot.getVerifiedReader?.() ?? null,
    };
  }

  return null;
}

function resolveImmutableBuiltinWorkerPath(
  entryName: string,
  builtinWorkerDirs: readonly string[],
): string | null {
  const segments = entryName.split("/");
  for (const dir of builtinWorkerDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, ...segments);
    if (fs.existsSync(candidate)) return candidate;
  }
  const firstDir = builtinWorkerDirs.find((dir) => Boolean(dir));
  if (firstDir) return path.join(firstDir, ...segments);
  return null;
}

/**
 * Resolves the module path and argv for `child_process.fork()` when launching
 * a worker (`ptyHostWorker.cjs`, `droidSdkWorker.cjs`, etc.).
 *
 * - When running the built-in shell/CLI (no active layer): returns the direct
 *   `fallbackWorkerPath` unchanged with zero overhead.
 * - When running inside a verified signed layer: NEVER forks a writable sibling
 *   file from the layer directory (which would bypass SHA-256 verification and
 *   let unsigned code run if modified after activation). Instead routes through
 *   the immutable `layer-exec.cjs` runner with an immutable built-in fallback
 *   worker path.
 */
export function resolveVerifiedWorkerForkTarget(options: {
  entryName: string;
  fallbackWorkerPath: string;
  workerArgs?: readonly string[];
  /** Test seam to inject boot context without mutating globalThis. */
  bootContext?: BootContextCandidate | null;
}): VerifiedWorkerForkTarget {
  const workerArgs = [...(options.workerArgs ?? [])];
  const ctx = options.bootContext !== undefined ? options.bootContext : readActiveBootContext();
  if (!ctx || !ctx.layerId) {
    return {
      modulePath: options.fallbackWorkerPath,
      args: workerArgs,
      routedThroughLayerExec: false,
    };
  }

  const safeEntryName = normalizeSafeLayerRelativePath(options.entryName);
  if (!safeEntryName) {
    throw new Error(
      `Refusing to fork worker with an unsafe entry name in layered boot (${ctx.component}:${ctx.layerId}).`,
    );
  }
  const builtinPath = resolveImmutableBuiltinWorkerPath(
    safeEntryName,
    ctx.builtinWorkerDirs,
  );
  if (!builtinPath) {
    throw new Error(
      `Refusing to fork worker "${safeEntryName}" in layered boot (${ctx.component}:${ctx.layerId}) without a trusted immutable built-in worker directory.`,
    );
  }
  const layerExecPath = ctx.layerExecPath?.trim() || null;

  if (layerExecPath && fs.existsSync(layerExecPath)) {
    const runnerFlags: string[] = [`--layer-id=${ctx.layerId}`];
    if (ctx.layersRootDir?.trim()) {
      runnerFlags.push(`--layers-root=${ctx.layersRootDir.trim()}`);
    }
    // Pass the exact manifest path of the signed worker: a desktop layer keeps
    // workers beside its entry (`dist/main/<worker>.cjs`), a brain layer keeps
    // them at the root. `layer-exec.cjs` ships with the shell, so an older
    // runner that only looks up its argument verbatim still finds the file.
    const layerEntryRelPath = ctx.verifiedReader
      ? resolveLayerEntryRelativePath(ctx.verifiedReader, safeEntryName) ?? safeEntryName
      : safeEntryName;
    return {
      modulePath: layerExecPath,
      args: [...runnerFlags, ctx.component, layerEntryRelPath, builtinPath, ...workerArgs],
      routedThroughLayerExec: true,
    };
  }

  // Fail closed when layer-exec.cjs is unavailable (e.g. unpackaged dev build):
  // execute the immutable built-in worker rather than an unverified file in the
  // writable layer directory.
  return {
    modulePath: builtinPath,
    args: workerArgs,
    routedThroughLayerExec: false,
  };
}

/**
 * The argv for `spawn(process.execPath, argv)` of a worker script. A `.ts`
 * source entry keeps the parent's `execArgv` (the dev loader). A bundled
 * worker with an `entryName` goes through {@link resolveVerifiedWorkerForkTarget},
 * so in a signed layer it runs the verified bytes. Pass a null `entryName` for
 * a caller-supplied worker path that must run as given.
 */
export function resolveVerifiedWorkerSpawnArgs(options: {
  entryName: string | null;
  workerPath: string;
}): string[] {
  if (options.workerPath.endsWith(".ts")) return [...process.execArgv, options.workerPath];
  if (!options.entryName) return [options.workerPath];
  const target = resolveVerifiedWorkerForkTarget({
    entryName: options.entryName,
    fallbackWorkerPath: options.workerPath,
    workerArgs: [],
  });
  return [target.modulePath, ...target.args];
}

/**
 * Reads an inline worker bundle (such as `providerInlineImageWorker.cjs` run
 * via `new Worker(source, { eval: true })`) safely:
 * - In built-in mode (no active layer): reads `path.join(fallbackDir, entryName)`.
 * - In an active signed layer: reads verified bytes through the active
 *   `VerifiedLayerReader` (SHA-256 checked) if the manifest declares the file
 *   beside the layer entry (`dist/main/<name>` in a desktop layer) or at the
 *   layer root (`<name>` in a brain layer), else
 *   reads strictly from an immutable `builtinWorkerDirs` path — NEVER from the
 *   writable layer directory!
 */
export function readVerifiedWorkerSourceSync(options: {
  entryName: string;
  fallbackDir: string | null;
  bootContext?: BootContextCandidate | null;
}): string | null {
  const ctx = options.bootContext !== undefined ? options.bootContext : readActiveBootContext();
  if (!ctx || !ctx.layerId) {
    if (!options.fallbackDir) return null;
    try {
      return fs.readFileSync(path.join(options.fallbackDir, options.entryName), "utf8");
    } catch {
      return null;
    }
  }

  const safeEntryName = normalizeSafeLayerRelativePath(options.entryName);
  if (!safeEntryName) return null;
  const layerEntryRelPath = ctx.verifiedReader
    ? resolveLayerEntryRelativePath(ctx.verifiedReader, safeEntryName)
    : null;
  if (ctx.verifiedReader && layerEntryRelPath) {
    try {
      return ctx.verifiedReader.readFile(layerEntryRelPath).toString("utf8");
    } catch {
      // Fail closed to immutable built-in fallback below.
    }
  }

  const builtinPath = resolveImmutableBuiltinWorkerPath(safeEntryName, ctx.builtinWorkerDirs);
  if (!builtinPath) return null;
  try {
    return fs.readFileSync(builtinPath, "utf8");
  } catch {
    return null;
  }
}
