import fs from "node:fs";
import path from "node:path";

import { createLayerStore } from "./layerStore";
import type { LayerEventSink, LayerPublicKeySet, LayerRuntimeEnv } from "./types";

/**
 * Pure Node built-ins resolvers for active verified `brain` and `skills` layers.
 * Shared cleanly by Desktop (`localRuntimeConnectionPool.ts`, `adeCliService.ts`)
 * and Brain (`brainStubEntry.ts`) so both sides agree on active layer identity
 * with strict directory containment and fail-closed verification.
 */

function isStrictlyInsideBoundary(candidatePath: string, boundaryDir: string): string | null {
  try {
    const stat = fs.lstatSync(candidatePath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const canonicalCandidate = fs.realpathSync(candidatePath);
    const canonicalBoundary = fs.realpathSync(boundaryDir);
    const rel = path.relative(canonicalBoundary, canonicalCandidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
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
}): { dir: string; layerId: string; version: string } | null {
  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component: "skills",
    onEvent: options.onEvent,
  });
  const resolved = store.resolveActive({
    keySet: options.keySet,
    runtimeEnv: options.runtimeEnv,
  });
  if (resolved.kind !== "layer") return null;
  const containedDir = isStrictlyInsideBoundary(resolved.dir, store.componentDir);
  if (!containedDir) return null;
  return {
    dir: containedDir,
    layerId: resolved.layerId,
    version: resolved.manifest.version,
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
  return {
    layerId: resolved.layerId,
    version: resolved.manifest.version,
    dir: resolved.dir,
  };
}
