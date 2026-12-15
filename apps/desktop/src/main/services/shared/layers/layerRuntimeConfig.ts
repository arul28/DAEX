import path from "node:path";

import { resolveLayerSigningConfig } from "./layerSigningKeys";
import { readBuiltinShellCompat, SHELL_COMPAT_FILENAME, type BuiltinShellCompat } from "./shellCompatFile";
import type { LayerPublicKeySet, LayerRuntimeEnv } from "./types";

/**
 * One answer to "which keys and which shell contract apply to layers here":
 * the baked signing keys plus the built-in `shell-compat.json` hashes. When
 * the file is missing (dev and pre-Wave-3 builds) `keySet` is null, so every
 * layer is refused and the built-in bundle runs (fail closed).
 */
export type ResolvedLayerRuntime = {
  keySet: LayerPublicKeySet | null;
  runtimeEnv: LayerRuntimeEnv;
  builtinShellCompat: BuiltinShellCompat | null;
};

const compatCache = new Map<string, BuiltinShellCompat>();

/** `shell-compat.json` candidates under a packaged `Resources` directory. */
export function resourcesShellCompatCandidates(resourcesDir: string): string[] {
  // Prefer the unpacked plain-file mirror before `app.asar` so Electron-as-node
  // CLI invocations do not pay ~8-10 ms parsing the full 150 MB ASAR index.
  return [
    path.join(resourcesDir, "app.asar.unpacked", "dist", SHELL_COMPAT_FILENAME),
    path.join(resourcesDir, "ade-cli", SHELL_COMPAT_FILENAME),
    path.join(resourcesDir, "app.asar", "dist", SHELL_COMPAT_FILENAME),
  ];
}

export function resolveLayerRuntime(options: {
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
  shellVersion: string;
  /** Packaged `Resources` directory, or null (dev): null means no shell-compat. */
  resourcesDir: string | null;
  candidatePaths?: readonly string[];
}): ResolvedLayerRuntime {
  const signing = resolveLayerSigningConfig({ isPackaged: options.isPackaged, env: options.env });
  const candidates = options.candidatePaths
    ?? (options.resourcesDir ? resourcesShellCompatCandidates(options.resourcesDir) : []);
  const cacheKey = `${options.shellVersion}\n${candidates.join("\n")}`;
  let builtinShellCompat = compatCache.get(cacheKey) ?? null;
  if (!builtinShellCompat && candidates.length > 0) {
    builtinShellCompat = readBuiltinShellCompat({ candidatePaths: candidates, expectedShellVersion: options.shellVersion });
    // Only a found contract is kept: a miss (a file briefly locked or being
    // replaced by an update) is read again next time.
    if (builtinShellCompat) compatCache.set(cacheKey, builtinShellCompat);
  }
  return {
    keySet: builtinShellCompat ? signing.keySet : null,
    runtimeEnv: {
      shellVersion: options.shellVersion,
      bakedFloor: signing.bakedFloor,
      shellNativeHash: builtinShellCompat?.shellNativeHash ?? null,
      abiHash: builtinShellCompat?.abiHash ?? null,
      requireShellCompatHashes: true,
    },
    builtinShellCompat,
  };
}

/** The layer runtime the permanent Brain stub resolved at boot, when running under it. */
export function brainBootLayerRuntime(): ResolvedLayerRuntime | null {
  const boot = (globalThis as { __daexBrainBoot?: { layerRuntime?: ResolvedLayerRuntime } }).__daexBrainBoot;
  return boot?.layerRuntime ?? null;
}
