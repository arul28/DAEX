import fs from "node:fs";

import { resolveLayerRuntime } from "./layerRuntimeConfig";
import { createLayerStore, resolvedLayerVersion } from "./layerStore";
import { isPathStrictlyUnderRoot } from "./layerVerifier";
import type {
  LayerEventSink,
  LayerManifest,
  LayerPublicKeySet,
  LayerRuntimeEnv,
  VerifiedLayerReader,
} from "./types";

/**
 * Pure Node built-ins resolvers for active verified `brain` and `skills` layers.
 * Shared cleanly by Desktop (`localRuntimeConnectionPool.ts`, `adeCliService.ts`)
 * and Brain (`brainStubEntry.ts`) so both sides agree on active layer identity
 * with strict directory containment and fail-closed verification.
 */

function isStrictlyInsideBoundary(candidatePath: string, boundaryDir: string): string | null {
  try {
    const boundaryStat = fs.lstatSync(boundaryDir);
    if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) return null;
    const stat = fs.lstatSync(candidatePath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const canonicalCandidate = fs.realpathSync(candidatePath);
    const canonicalBoundary = fs.realpathSync(boundaryDir);
    if (!isPathStrictlyUnderRoot(canonicalCandidate, canonicalBoundary)) {
      return null;
    }
    return canonicalCandidate;
  } catch {
    return null;
  }
}

export function resolveActiveSkillsLayerRoot(options: {
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  onEvent?: LayerEventSink;
}): { dir: string; layerId: string; version: string; manifest: LayerManifest; reader: VerifiedLayerReader } | null {
  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component: "skills",
    onEvent: options.onEvent,
  });
  // Skills files (SKILL.md, scripts) are read directly by downstream consumers;
  // verify every manifest file digest AND reject any undeclared/unsigned file
  // present in the directory before exposing it.
  const resolved = store.resolveActive({
    keySet: options.keySet,
    runtimeEnv: options.runtimeEnv,
    verifyAllFiles: true,
    rejectUndeclaredFiles: true,
  });
  if (resolved.kind !== "layer") return null;
  const containedDir = isStrictlyInsideBoundary(resolved.dir, store.componentDir);
  if (!containedDir) return null;
  // Skills layers have no separate post-window health hook; ratchet floor and
  // `newestAcceptedMinSeq` once full-tree verification succeeds (no-op write
  // when already up to date).
  try {
    store.markHealthy(resolved.layerId, resolved.manifest.seq, resolved.manifest.minSeq);
  } catch {
    // Best-effort floor ratchet.
  }
  return {
    dir: containedDir,
    layerId: resolved.layerId,
    version: resolved.manifest.version,
    manifest: resolved.manifest,
    reader: resolved.reader,
  };
}

export function resolveActiveBrainLayer(options: {
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  onEvent?: LayerEventSink;
}): { layerId: string; version: string; dir: string } | null {
  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component: "brain",
    onEvent: options.onEvent,
  });
  const resolved = store.resolveActive({
    keySet: options.keySet,
    runtimeEnv: options.runtimeEnv,
  });
  if (resolved.kind !== "layer") return null;
  // Match `brainStubEntry.ts` / `execStub.ts`: only report the Brain layer ID
  // when `cli.cjs` is actually present in the layer and passes SHA-256
  // verification (otherwise the stub falls back to built-in `cli-impl.cjs`).
  if (!resolved.reader.hasFile("cli.cjs")) return null;
  try {
    resolved.reader.readFile("cli.cjs");
  } catch {
    return null;
  }
  return {
    layerId: resolved.layerId,
    version: resolved.manifest.version,
    dir: resolved.dir,
  };
}

const desktopLayerVersionCache = new Map<string, { stamp: string; version: string; expiresAtMs: number }>();
/** How long an answer other than "the current layer" is kept: it may come from a passing lock or read. */
const DESKTOP_LAYER_FALLBACK_TTL_MS = 30_000;

/**
 * The version an installed desktop shell runs, read from outside that shell
 * (the brain reports it as `desktopAppVersion`). A fast update swaps the
 * desktop layer and leaves the shell binary at its old version. This asks the
 * desktop layer store with the shell's own `shell-compat.json` (under
 * `resourcesDir`) and baked keys, exactly as `bootShimEntry.ts` does, so it
 * names the layer's version only when the boot shim loads that layer:
 * signature, floor, quarantine, shell compat, and strictly newer than the
 * shell. Otherwise it returns `shellVersion`.
 *
 * Read-only: superseded layers are not retired here (the shell does that at
 * boot), so it never waits on the store's state lock. The current layer's
 * answer is cached against `state.json`, which every activation, strike and
 * quarantine rewrites by rename (new inode). Any other answer, which a
 * locked or half-written file can cause, is kept for 30 s at most.
 */
export function resolveDesktopLayerVersionForShell(options: {
  layersRootDir: string;
  /** The shell's packaged `Resources` directory. */
  resourcesDir: string;
  shellVersion: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam: the layer signing keys. The baked keys otherwise. */
  keySet?: LayerPublicKeySet | null;
}): string {
  const { shellVersion } = options;
  const nowMs = Date.now();
  const store = createLayerStore({ layersRootDir: options.layersRootDir, component: "desktop" });
  let stamp: string;
  try {
    const stat = fs.statSync(store.statePath);
    stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    // No desktop layer was ever activated (or the state is unreadable): the
    // boot shim then runs the shell's own bundle.
    return shellVersion;
  }
  const cacheKey = `${options.resourcesDir}\0${shellVersion}\0${store.componentDir}`;
  const cached = desktopLayerVersionCache.get(cacheKey);
  if (cached?.stamp === stamp && nowMs < cached.expiresAtMs) return cached.version;
  try {
    const runtime = resolveLayerRuntime({
      isPackaged: true,
      env: options.env,
      shellVersion,
      resourcesDir: options.resourcesDir,
    });
    // No `shell-compat.json` for this shell: the boot shim refuses every layer.
    const keySet = runtime.builtinShellCompat ? (options.keySet ?? runtime.keySet) : null;
    const resolved = store.resolveActive({ keySet, runtimeEnv: runtime.runtimeEnv, retireSuperseded: false });
    const version = resolvedLayerVersion(resolved, shellVersion);
    const settled = resolved.kind === "layer" && resolved.source === "current";
    desktopLayerVersionCache.set(cacheKey, {
      stamp,
      version,
      expiresAtMs: settled ? Number.POSITIVE_INFINITY : nowMs + DESKTOP_LAYER_FALLBACK_TTL_MS,
    });
    return version;
  } catch {
    // A store read raced a write: report the shell and try again next time.
    return shellVersion;
  }
}
