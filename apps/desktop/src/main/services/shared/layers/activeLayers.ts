import fs from "node:fs";
import path from "node:path";

import { createLayerStore } from "./layerStore";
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

function normalizeCase(filePath: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? filePath.toLowerCase()
    : filePath;
}

function isStrictlyInsideBoundary(candidatePath: string, boundaryDir: string): string | null {
  try {
    const boundaryStat = fs.lstatSync(boundaryDir);
    if (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory()) return null;
    const stat = fs.lstatSync(candidatePath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const canonicalCandidate = fs.realpathSync(candidatePath);
    const canonicalBoundary = fs.realpathSync(boundaryDir);
    const rel = path.relative(normalizeCase(canonicalBoundary), normalizeCase(canonicalCandidate));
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
