import path from "node:path";

import { loadVerifiedModuleFromReader } from "./bootShim";
import { createLayerStore } from "./layerStore";
import {
  LayerVerificationError,
  normalizeSafeLayerRelativePath,
  resolveLayerEntryRelativePath,
} from "./layerVerifier";
import {
  DEFAULT_LAYER_STRIKE_THRESHOLD,
  type LayerComponent,
  type LayerEventSink,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
  type VerifiedLayerReader,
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
    reader: VerifiedLayerReader | null;
    /**
     * Explicit readiness callback for long-lived services (e.g. `daex serve`
     * after binding its RPC socket). Clears startup strikes and ratchets
     * `floor`/`newestAcceptedMinSeq`; never invoked automatically for helper
     * invocations (`--help`, workers) so unrelated helpers cannot mask crashes.
     */
    markHealthy: () => void;
    /** Records an asynchronous startup failure before `markHealthy()` (e.g. `daex serve` exiting non-zero before binding its socket). */
    recordFailure: (reason: string) => void;
  }) => void;
  hostRequire?: NodeRequire;
  onEvent?: LayerEventSink;
  /** Number of entry compile/startup failures before quarantining the layer (defaults to 2). */
  strikeThreshold?: number;
  /**
   * Pin execution to a specific parent layer ID (used by `layer-exec.cjs` for
   * forked workers so a worker stays bound to its parent process's release
   * instead of silently loading a newer layer activated after parent boot).
   */
  expectedLayerId?: string | null;
  /**
   * Whether an entry evaluation error records a component startup strike.
   * Defaults to `true` only when `entryName` is the layer's primary entry
   * (`manifest.entry`, e.g. `cli.cjs`); auxiliary worker entries default to
   * `false` so worker errors propagate without quarantining the whole Brain layer.
   */
  recordStartupStrike?: boolean;
};

export type RunEntryResult = {
  kind: "layer" | "builtin";
  layerId: string | null;
  effectiveVersion: string;
  exports: unknown;
  /** Explicit readiness callback; call only when a Brain daemon is actually ready to serve. */
  markHealthy: () => void;
};

export function runEntry(
  component: LayerComponent,
  entryName: string,
  options: RunEntryOptions,
): RunEntryResult {
  const safeEntry = normalizeSafeLayerRelativePath(entryName);
  const loadBuiltin = options.loadBuiltin ?? ((targetPath: string) => require(targetPath));

  const noopMarkHealthy = (): void => {};
  const noopRecordFailure = (): void => {};

  if (!safeEntry) {
    options.onResolved?.({
      kind: "builtin",
      layerId: null,
      effectiveVersion: options.runtimeEnv.shellVersion,
      layerDir: null,
      reader: null,
      markHealthy: noopMarkHealthy,
      recordFailure: noopRecordFailure,
    });
    return {
      kind: "builtin",
      layerId: null,
      effectiveVersion: options.runtimeEnv.shellVersion,
      exports: loadBuiltin(options.builtinPath),
      markHealthy: noopMarkHealthy,
    };
  }

  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component,
    onEvent: options.onEvent,
  });

  const resolved = options.expectedLayerId
    ? store.resolveLayerById(options.expectedLayerId, {
        keySet: options.keySet,
        runtimeEnv: options.runtimeEnv,
      })
    : store.resolveActive({
        keySet: options.keySet,
        runtimeEnv: options.runtimeEnv,
      });

  // A desktop layer keeps workers beside its entry (`dist/main/<worker>.cjs`)
  // and a brain layer keeps them at the root, so a bare worker name resolves
  // to the exact signed manifest path before it runs.
  const layerEntry = resolved.kind === "layer"
    ? resolveLayerEntryRelativePath(resolved.reader, safeEntry)
    : null;
  if (resolved.kind === "layer" && layerEntry) {
    // Pre-verify entry buffer before emitting `onResolved` or compiling any layer
    // JS so a tampered entry file falls back cleanly to the immutable built-in.
    let entryVerified = false;
    try {
      resolved.reader.readFile(layerEntry);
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
      let healthyMarked = false;
      let floorPersisted = false;
      let failureRecorded = false;
      const strikeThreshold = Math.max(
        1,
        Math.trunc(options.strikeThreshold ?? DEFAULT_LAYER_STRIKE_THRESHOLD),
      );
      const shouldRecordStartupStrike = options.recordStartupStrike ?? (layerEntry === resolved.manifest.entry);
      const recordFailure = (reason: string): void => {
        if (!shouldRecordStartupStrike || healthyMarked || failureRecorded) return;
        failureRecorded = true;
        try {
          const outcome = store.recordStrike(resolved.layerId, reason, { strikeThreshold });
          options.onEvent?.({
            kind: "layer_boot_fallback",
            component,
            layerId: resolved.layerId,
            reason,
            strikes: outcome.strikes,
            fallbackTarget: outcome.quarantined
              ? (outcome.nextCurrent ? "previous_good" : "builtin")
              : null,
          });
        } catch {
          // Best-effort strike recording.
        }
      };
      const markHealthy = (): void => {
        healthyMarked = true;
        if (floorPersisted) return;
        try {
          store.markHealthy(resolved.layerId, resolved.manifest.seq, resolved.manifest.minSeq);
          floorPersisted = true;
        } catch {
          // Will retry if markHealthy() is invoked again after transient lock contention.
        }
      };
      options.onResolved?.({
        kind: "layer",
        layerId: resolved.layerId,
        effectiveVersion: resolved.manifest.version,
        layerDir: resolved.dir,
        reader: resolved.reader,
        markHealthy,
        recordFailure,
      });
      try {
        const loaded = loadVerifiedModuleFromReader({
          reader: resolved.reader,
          entryRelPath: layerEntry,
          allowedNodeModulesPaths: options.allowedNodeModulesPaths,
          virtualBaseDir: resolved.dir,
          hostRequire: options.hostRequire,
        });
        // Do NOT automatically call `markHealthy()` here: helper CLI commands
        // (`--help`, `status`, forked workers) returning cleanly must NEVER
        // clear startup strikes or raise floors for a crashing `daex serve`.
        // The Brain daemon invokes `markHealthy()` explicitly once its RPC
        // socket is bound and ready.
        return {
          kind: "layer",
          layerId: resolved.layerId,
          effectiveVersion: resolved.manifest.version,
          exports: loaded.exports,
          markHealthy,
        };
      } catch (error) {
        recordFailure("layer_entry_error");
        throw error;
      }
    }
  }

  options.onResolved?.({
    kind: "builtin",
    layerId: null,
    effectiveVersion: options.runtimeEnv.shellVersion,
    layerDir: null,
    reader: null,
    markHealthy: noopMarkHealthy,
    recordFailure: noopRecordFailure,
  });
  return {
    kind: "builtin",
    layerId: null,
    effectiveVersion: options.runtimeEnv.shellVersion,
    exports: loadBuiltin(path.resolve(options.builtinPath)),
    markHealthy: noopMarkHealthy,
  };
}
