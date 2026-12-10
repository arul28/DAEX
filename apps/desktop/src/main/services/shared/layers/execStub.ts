import path from "node:path";

import { loadVerifiedModuleFromReader } from "./bootShim";
import { createLayerStore } from "./layerStore";
import { LayerVerificationError, normalizeSafeLayerRelativePath } from "./layerVerifier";
import {
  DEFAULT_LAYER_STRIKE_THRESHOLD,
  type LayerComponent,
  type LayerEventSink,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
} from "./types";

/**
 * Pure Node built-ins verified entry runner for forked workers (`ptyHostWorker`,
 * SDK workers) and Brain/CLI execution.
 *
 * Enforces the exact same verified-buffer `_compile` + locked `m.paths`
 * isolation as `bootShim.ts`, falling back cleanly to the immutable built-in
 * sibling entry when no signed layer is active or when the active layer does
 * not override `entryName`.
 */

export type RunEntryOptions = {
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  /** Strictly locked shell `node_modules` directories (ONLY `app.asar/node_modules` & `.unpacked/node_modules`). */
  allowedNodeModulesPaths: readonly string[];
  /** Absolute path to the immutable built-in entry file (e.g. `Resources/ade-cli/cli-impl.cjs`). */
  builtinPath: string;
  /** Optional custom loader for built-in fallback (defaults to `require(builtinPath)`). */
  loadBuiltin?: (builtinPath: string) => unknown;
  /** Optional hook called after resolving active layer/builtin and before executing the entry. */
  onResolved?: (info: {
    kind: "layer" | "builtin";
    layerId: string | null;
    effectiveVersion: string;
    layerDir: string | null;
  }) => void;
  hostRequire?: NodeRequire;
  onEvent?: LayerEventSink;
  /** Number of entry compile/startup failures before quarantining the layer (defaults to 2). */
  strikeThreshold?: number;
};

export type RunEntryResult = {
  kind: "layer" | "builtin";
  layerId: string | null;
  effectiveVersion: string;
  exports: unknown;
};

export function runEntry(
  component: LayerComponent,
  entryName: string,
  options: RunEntryOptions,
): RunEntryResult {
  const safeEntry = normalizeSafeLayerRelativePath(entryName);
  const loadBuiltin = options.loadBuiltin ?? ((targetPath: string) => require(targetPath));

  if (!safeEntry) {
    options.onResolved?.({
      kind: "builtin",
      layerId: null,
      effectiveVersion: options.runtimeEnv.shellVersion,
      layerDir: null,
    });
    return {
      kind: "builtin",
      layerId: null,
      effectiveVersion: options.runtimeEnv.shellVersion,
      exports: loadBuiltin(options.builtinPath),
    };
  }

  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component,
    onEvent: options.onEvent,
  });

  const resolved = store.resolveActive({
    keySet: options.keySet,
    runtimeEnv: options.runtimeEnv,
  });

  if (resolved.kind === "layer" && resolved.reader.hasFile(safeEntry)) {
    // Pre-verify entry buffer before emitting `onResolved` or compiling any layer
    // JS so a tampered entry file falls back cleanly to the immutable built-in.
    let entryVerified = false;
    try {
      resolved.reader.readFile(safeEntry);
      entryVerified = true;
    } catch (error) {
      const reason = error instanceof LayerVerificationError ? error.reason : "entry_read_failed";
      options.onEvent?.({
        kind: "layer_boot_fallback",
        component,
        layerId: resolved.layerId,
        reason,
        fallbackTarget: "builtin",
      });
    }
    if (entryVerified) {
      options.onResolved?.({
        kind: "layer",
        layerId: resolved.layerId,
        effectiveVersion: resolved.manifest.version,
        layerDir: resolved.dir,
      });
      try {
        const loaded = loadVerifiedModuleFromReader({
          reader: resolved.reader,
          entryRelPath: safeEntry,
          allowedNodeModulesPaths: options.allowedNodeModulesPaths,
          virtualBaseDir: resolved.dir,
          hostRequire: options.hostRequire,
        });
        // Ratchet floor / newestAcceptedMinSeq once the verified entry compiles
        // cleanly (idempotent no-op write when already up to date).
        try {
          store.markHealthy(resolved.layerId, resolved.manifest.seq, resolved.manifest.minSeq);
        } catch {
          // Best-effort floor ratchet (e.g. read-only filesystem).
        }
        return {
          kind: "layer",
          layerId: resolved.layerId,
          effectiveVersion: resolved.manifest.version,
          exports: loaded.exports,
        };
      } catch (error) {
        const strikeThreshold = Math.max(
          1,
          Math.trunc(options.strikeThreshold ?? DEFAULT_LAYER_STRIKE_THRESHOLD),
        );
        const outcome = store.recordStrike(resolved.layerId, "layer_entry_error", { strikeThreshold });
        options.onEvent?.({
          kind: "layer_boot_fallback",
          component,
          layerId: resolved.layerId,
          reason: "layer_entry_error",
          strikes: outcome.strikes,
          fallbackTarget: outcome.quarantined
            ? (outcome.nextCurrent ? "previous_good" : "builtin")
            : null,
        });
        throw error;
      }
    }
  }

  options.onResolved?.({
    kind: "builtin",
    layerId: null,
    effectiveVersion: options.runtimeEnv.shellVersion,
    layerDir: null,
  });
  return {
    kind: "builtin",
    layerId: null,
    effectiveVersion: options.runtimeEnv.shellVersion,
    exports: loadBuiltin(path.resolve(options.builtinPath)),
  };
}
