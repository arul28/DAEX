import crypto from "node:crypto";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";

import { pathIsWithinRoot, samePathOnPlatform } from "../../../../shared/pathContainment";
import { errorCodeOf } from "./layerFileIo";
import {
  createLayerStore,
  resolvedLayerVersion,
  resolveLayersRootDir,
  writeFileAtomicDurableSync,
  type LayerStore,
} from "./layerStore";
import { normalizeSafeLayerRelativePath } from "./layerVerifier";
import {
  DEFAULT_LAYER_STRIKE_THRESHOLD,
  LAYER_LAUNCH_MARKER_FILENAME,
  LAYER_MARKER_SCHEMA_VERSION,
  type LayerComponent,
  type LayerEventSink,
  type LayerLaunchMarker,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
  type LayerTelemetryEvent,
  type VerifiedLayerReader,
} from "./types";

/**
 * Pure Node built-ins boot shim for signed JS layers.
 *
 * Security & reliability invariants:
 * - Zero Electron or DAEX-specific imports; platform hooks (`relaunchAndExit`,
 *   `getOsBootTimeMs`, `crashReferee`, `externalRescue`) are injected.
 * - Loads verified JS bytes strictly from memory via `Module._compile(buf.toString("utf8"), filename)`
 *   with `m.paths` locked ONLY to the shell's `app.asar/node_modules` (and
 *   `app.asar.unpacked/node_modules`), never searching `~/.daex/node_modules`
 *   or `~/node_modules` or `NODE_PATH`.
 * - Relative `require("./...")` inside a layer resolves exclusively through the
 *   signed `VerifiedLayerReader` (eliminating TOCTOU and symlink attacks).
 * - A `brain` layer's compiled bytecode may be reused from `<adeHome>/cache/layer-v8`
 *   (see `openLayerCodeCache`), only after the source bytes passed SHA-256
 *   verification and only when Node's own on-disk compile cache is already on
 *   in that same home.
 * - Owns 2-strike pre-window JS layer health via one unified launch marker keyed
 *   by `${shellVersion}#${layerId ?? "builtin"}`. No native crash dump is
 *   required for JS layer strikes; OS reboots and `cleanQuit` are ignored.
 * - Never falls back to built-in inside the same process after compiling a layer
 *   throws: records a strike and invokes `relaunchAndExit()`.
 */

export type BootRuntimeHooks = {
  stopService?: () => Promise<{ ok: boolean; message?: string }>;
  onMarkHealthy?: () => void;
  onCleanQuit?: () => void;
};

export type DaexBootHandle = {
  readonly component: LayerComponent;
  readonly layerId: string | null;
  readonly layerSeq: number | null;
  readonly effectiveVersion: string;
  readonly shellVersion: string;
  readonly isBuiltin: boolean;
  readonly markerKey: string;
  readonly fallbackFrom: string | null;
  readonly fallbackReason: string | null;
  readonly store: LayerStore;
  markHealthy: () => void;
  reportCleanQuit: () => void;
  getVerifiedReader: (layerName?: string) => VerifiedLayerReader | null;
  /**
   * Reader the `daex-ui://` protocol serves renderer assets from: a verified
   * renderer-only layer swapped in at runtime, else the boot layer's reader.
   */
  getRendererReader: () => VerifiedLayerReader | null;
  /** Swaps renderer assets to another verified layer reader (renderer-only fast update). */
  setRendererReader: (reader: VerifiedLayerReader | null) => void;
  setRuntimeHooks: (hooks: BootRuntimeHooks) => void;
  getRuntimeHooks: () => BootRuntimeHooks;
  /** Attached by the Desktop boot-shim adapter (`bootShimEntry.ts`) for unified crash referee ownership. */
  crashReferee: unknown;
  /** Attached by the Desktop boot-shim adapter (`bootShimEntry.ts`) for external rescue rollback. */
  externalRescue: unknown;
  /** Immutable `layer-exec.cjs` path for routing worker forks through signature verification. */
  layerExecPath?: string | null;
  /** Immutable built-in worker directories (outside any writable layer dir) for fallback execution. */
  builtinWorkerDirs?: readonly string[];
  /** Resolved `<adeHome>/layers` root directory so forked workers use the parent's store even under filtered env. */
  layersRootDir?: string;
  /**
   * Populated when Step 1 just quarantined the prior launch's layer before
   * `beginUnifiedCrashReferee` ran, so the crash referee can still inspect
   * native dumps for that failed launch and escalate matching crashes across 2+
   * layers to shell rollback.
   */
  readonly priorQuarantinedBoot: {
    layerId: string;
    startedAtMs: number;
    osBootTimeMs: number;
    pid: number;
  } | null;
  /**
   * Handles a native crash recorded on the active boot key.
   * Quarantines a non-built-in layer first; returns `{ escalateToShellRollback: true }`
   * only for built-in crashes or matching crash signatures across 2+ distinct layers.
   */
  evaluateNativeCrashEscalation: (args: {
    layerId: string | null;
    crashSignature?: string | null;
  }) => {
    quarantinedLayerId: string | null;
    escalateToShellRollback: boolean;
    reason: string;
  };
  drainBootEvents: () => LayerTelemetryEvent[];
};

declare global {
  // eslint-disable-next-line no-var
  var __daexBoot: DaexBootHandle | undefined;
}

export function bootMarkerKey(shellVersion: string, layerId: string | null): string {
  return `${shellVersion.trim()}#${layerId ?? "builtin"}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseLaunchMarker(raw: string): LayerLaunchMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== LAYER_MARKER_SCHEMA_VERSION) return null;
  const key = typeof parsed.key === "string" && parsed.key.trim() ? parsed.key.trim() : null;
  const shellVersion = typeof parsed.shellVersion === "string" && parsed.shellVersion.trim()
    ? parsed.shellVersion.trim()
    : null;
  const effectiveVersion = typeof parsed.effectiveVersion === "string" && parsed.effectiveVersion.trim()
    ? parsed.effectiveVersion.trim()
    : null;
  const layerId = typeof parsed.layerId === "string" && parsed.layerId.trim()
    ? parsed.layerId.trim()
    : parsed.layerId === null
      ? null
      : null;
  if (!key || !shellVersion || !effectiveVersion) return null;
  if (typeof parsed.startedAtMs !== "number" || !Number.isFinite(parsed.startedAtMs)) return null;
  if (typeof parsed.osBootTimeMs !== "number" || !Number.isFinite(parsed.osBootTimeMs)) return null;
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
  if (typeof parsed.healthy !== "boolean" || typeof parsed.cleanQuit !== "boolean") return null;
  return {
    schema: LAYER_MARKER_SCHEMA_VERSION,
    key,
    layerId,
    shellVersion,
    effectiveVersion,
    startedAtMs: parsed.startedAtMs,
    osBootTimeMs: parsed.osBootTimeMs,
    pid: parsed.pid,
    healthy: parsed.healthy,
    healthyAtMs: typeof parsed.healthyAtMs === "number" && Number.isFinite(parsed.healthyAtMs)
      ? parsed.healthyAtMs
      : null,
    cleanQuit: parsed.cleanQuit,
    ...(typeof parsed.launchId === "string" && parsed.launchId.trim()
      ? { launchId: parsed.launchId.trim() }
      : {}),
    strikeRecorded: parsed.strikeRecorded === true,
  };
}

export function readLayerLaunchMarker(markerPath: string): LayerLaunchMarker | null {
  try {
    return parseLaunchMarker(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return null;
  }
}

function defaultOsBootTimeMs(nowMs: () => number): number {
  const now = nowMs();
  const uptime = os.uptime();
  if (!Number.isFinite(now) || !Number.isFinite(uptime) || uptime < 0) return 0;
  return Math.floor(now - uptime * 1000);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function stripShebangAndBom(content: string): string {
  let code = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  if (code.startsWith("#!")) {
    const nl = code.indexOf("\n");
    code = nl === -1 ? "" : code.slice(nl);
  }
  return code;
}

type NodeModuleResolveContext = {
  parentURL?: string;
  conditions?: string[];
  importAttributes?: Record<string, string>;
};

type NodeModuleInternals = {
  _findPath?: (request: string, paths: string[], isMain: boolean) => string | false;
  isBuiltin?: (specifier: string) => boolean;
  builtinModules?: string[];
  registerHooks?: (hooks: {
    resolve?: (
      specifier: string,
      context: NodeModuleResolveContext,
      nextResolve: (specifier: string, context?: NodeModuleResolveContext) => unknown,
    ) => unknown;
  }) => { deregister?: () => void };
};

const moduleInternals = Module as unknown as NodeModuleInternals;
const LAYER_VM_SENTINEL = "__daex_verified_layer__";
const LAYER_RESOLVE_ANCHOR_CJS = "__daex_layer_resolve__.cjs";
const LAYER_RESOLVE_ANCHOR_MJS = "__daex_layer_resolve__.mjs";
const dynamicImportLockedPathsByToken = new Map<string, readonly string[]>();
type RegisteredLockedRootSet = {
  readonly key: string;
  readonly roots: readonly string[];
  readonly canonicalRoots: readonly string[];
};
const registeredLockedRootSets: RegisteredLockedRootSet[] = [];
let dynamicImportHookInstalled = false;
let inLockedFallbackResolve = false;

function registerLockedPathsSet(lockedPaths: readonly string[]): void {
  if (lockedPaths.length === 0) return;
  const canonicalRoots = lockedPaths.map((root) => canonicalizePathBestEffort(root));
  const key = canonicalRoots.join("\0");
  // Keep the most recently registered matching set at the tail so reverse
  // iteration picks the active registration with zero hot-path allocations.
  const existingIdx = registeredLockedRootSets.findIndex((entry) => entry.key === key);
  if (existingIdx !== -1) {
    registeredLockedRootSets.splice(existingIdx, 1);
  }
  registeredLockedRootSets.push({ key, roots: lockedPaths, canonicalRoots });
}

function isBarePackageSpecifier(specifier: string): boolean {
  if (!specifier || specifier === "electron" || isNodeBuiltinSpecifier(specifier)) return false;
  if (
    specifier.startsWith("./")
    || specifier.startsWith("../")
    || specifier === "."
    || specifier === ".."
    || specifier.startsWith("#")
  ) {
    return false;
  }
  if (isAbsoluteOrDriveSpecifier(specifier)) return false;
  // Reject URL schemes (`data:`, `http:`, `https:`, etc.) — bare npm package
  // specifiers never contain a scheme prefix.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return false;
  return true;
}

function fileUrlToLocalPath(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return null;
    parsed.search = "";
    parsed.hash = "";
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

function findLockedPathsForParentPath(parentPath: string): readonly string[] | null {
  if (registeredLockedRootSets.length === 0) return null;
  const resolvedParent = path.resolve(parentPath);
  for (let i = registeredLockedRootSets.length - 1; i >= 0; i -= 1) {
    const set = registeredLockedRootSets[i]!;
    for (const root of set.roots) {
      if (pathIsWithinRoot(root, resolvedParent)) return set.roots;
    }
    for (const canonicalRoot of set.canonicalRoots) {
      if (pathIsWithinRoot(canonicalRoot, resolvedParent)) return set.roots;
    }
  }
  return null;
}

function isModuleNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND";
}

/**
 * Whether Node resolves this specifier for an ES module `import`, not a
 * `require`. A package that ships both builds must answer with the ESM one:
 * Node finds a CommonJS file's named exports by reading its source, and finds
 * none in a webpack bundle (`@cursor/sdk`), so its `import()` has only `default`.
 */
function isEsmImportContext(context: NodeModuleResolveContext | undefined): boolean {
  const conditions = context?.conditions;
  return Array.isArray(conditions) && conditions.includes("import") && !conditions.includes("require");
}

function resolveInsideLockedRoots(
  specifier: string,
  lockedPaths: readonly string[],
  context: NodeModuleResolveContext,
  nextResolve: (specifier: string, context?: NodeModuleResolveContext) => unknown,
  preferEsmOrder: boolean,
): { url: string; shortCircuit: true; [key: string]: unknown } | null {
  const tryAnchoredNextResolve = (): { url: string; shortCircuit: true; [key: string]: unknown } | null => {
    const anchorFile = context.conditions?.includes("require") && !preferEsmOrder
      ? LAYER_RESOLVE_ANCHOR_CJS
      : LAYER_RESOLVE_ANCHOR_MJS;
    for (const root of lockedPaths) {
      try {
        const anchorUrl = pathToFileURL(path.join(root, anchorFile)).href;
        const nextContext: NodeModuleResolveContext = { ...context, parentURL: anchorUrl };
        const candidate = nextResolve(specifier, nextContext) as { url?: unknown; [key: string]: unknown } | null | undefined;
        if (candidate && typeof candidate.url === "string" && candidate.url.startsWith("file:")) {
          const candidatePath = fileUrlToLocalPath(candidate.url);
          if (candidatePath && isPathInsideAllowedRoots(candidatePath, [root])) {
            return { ...candidate, url: candidate.url, shortCircuit: true };
          }
        }
      } catch {
        // Try next locked root.
      }
    }
    return null;
  };

  const tryLockedExternal = (): { url: string; shortCircuit: true } | null => {
    const resolvedExternal = resolveLockedExternalModule(specifier, lockedPaths);
    if (resolvedExternal) {
      return { url: pathToFileURL(resolvedExternal).href, shortCircuit: true };
    }
    return null;
  };

  return preferEsmOrder
    ? (tryAnchoredNextResolve() ?? tryLockedExternal())
    : (tryLockedExternal() ?? tryAnchoredNextResolve());
}

function ensureLockedDynamicImportHook(): void {
  if (dynamicImportHookInstalled) return;
  if (typeof moduleInternals.registerHooks !== "function") return;
  dynamicImportHookInstalled = true;
  moduleInternals.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (inLockedFallbackResolve) {
        return nextResolve(specifier, context);
      }
      const parentUrl = context?.parentURL;
      if (!parentUrl) {
        return nextResolve(specifier, context);
      }
      if (!parentUrl.includes(`/${LAYER_VM_SENTINEL}/`)) {
        // Transitive dependency resolution across sibling locked shell roots
        // (e.g., an unpacked package in `app.asar.unpacked/node_modules`
        // requiring/importing a dep that lives in `app.asar/node_modules`):
        // fast-path skip non-file parents, anchor probes, and non-bare specs.
        if (
          registeredLockedRootSets.length === 0
          || !parentUrl.startsWith("file:")
          || parentUrl.endsWith(`/${LAYER_RESOLVE_ANCHOR_CJS}`)
          || parentUrl.endsWith(`/${LAYER_RESOLVE_ANCHOR_MJS}`)
          || !isBarePackageSpecifier(specifier)
        ) {
          return nextResolve(specifier, context);
        }
        const parentPath = fileUrlToLocalPath(parentUrl);
        const lockedPaths = parentPath ? findLockedPathsForParentPath(parentPath) : null;
        if (!lockedPaths) {
          return nextResolve(specifier, context);
        }
        const isRequire = Array.isArray(context?.conditions) && context.conditions.includes("require");
        let firstError: unknown = null;
        try {
          const direct = nextResolve(specifier, context) as { url?: unknown } | null | undefined;
          if (direct && typeof direct.url === "string") {
            if (!direct.url.startsWith("file:")) {
              return direct;
            }
            const directPath = fileUrlToLocalPath(direct.url);
            // Only accept a direct resolution if it stayed strictly inside
            // `lockedPaths` — reject any ancestor-walk hit (e.g. planted
            // `Resources/node_modules` or `~/node_modules`).
            if (directPath && isPathInsideAllowedRoots(directPath, lockedPaths)) {
              return direct;
            }
          }
        } catch (error) {
          if (!isModuleNotFoundError(error)) {
            throw error;
          }
          firstError = error;
        }
        // Fallback: resolve strictly inside the sibling locked roots (e.g. `app.asar/node_modules`).
        inLockedFallbackResolve = true;
        try {
          const fallback = resolveInsideLockedRoots(specifier, lockedPaths, context, nextResolve, isEsmImportContext(context));
          if (fallback) {
            return fallback;
          }
        } finally {
          inLockedFallbackResolve = false;
        }
        if (firstError) {
          throw firstError;
        }
        const err = new Error(
          `Cannot find module '${specifier}' within locked shell node_modules`,
        ) as NodeJS.ErrnoException;
        err.code = isRequire ? "MODULE_NOT_FOUND" : "ERR_MODULE_NOT_FOUND";
        throw err;
      }
      const marker = `/${LAYER_VM_SENTINEL}/`;
      const markerIdx = parentUrl.indexOf(marker);
      const afterMarker = parentUrl.slice(markerIdx + marker.length);
      const token = afterMarker.split("/")[0] ?? "";
      const lockedPaths = dynamicImportLockedPathsByToken.get(token);
      if (!lockedPaths) {
        return nextResolve(specifier, context);
      }
      if (specifier === "electron" || isNodeBuiltinSpecifier(specifier)) {
        return nextResolve(specifier, context);
      }
      if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
        const err = new Error(`Refused relative dynamic import outside VerifiedLayerReader: '${specifier}'`) as NodeJS.ErrnoException;
        err.code = "ERR_MODULE_NOT_FOUND";
        throw err;
      }
      if (isAbsoluteOrDriveSpecifier(specifier)) {
        if (isPathInsideAllowedRoots(specifier, lockedPaths)) {
          return { url: pathToFileURL(specifier).href, shortCircuit: true };
        }
        const err = new Error(`Refused absolute dynamic import outside locked shell node_modules: '${specifier}'`) as NodeJS.ErrnoException;
        err.code = "ERR_MODULE_NOT_FOUND";
        throw err;
      }
      inLockedFallbackResolve = true;
      try {
        const resolved = resolveInsideLockedRoots(specifier, lockedPaths, context, nextResolve, isEsmImportContext(context));
        if (resolved) {
          return resolved;
        }
      } finally {
        inLockedFallbackResolve = false;
      }
      const err = new Error(`Cannot dynamically import '${specifier}' within locked shell node_modules`) as NodeJS.ErrnoException;
      err.code = "ERR_MODULE_NOT_FOUND";
      throw err;
    },
  });
}

function isAbsoluteOrDriveSpecifier(specifier: string): boolean {
  return (
    path.isAbsolute(specifier)
    || /^[A-Za-z]:/.test(specifier)
    || specifier.startsWith("\\\\")
    || specifier.startsWith("//")
    || specifier.toLowerCase().startsWith("file:")
  );
}

function isNodeBuiltinSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  if (typeof moduleInternals.isBuiltin === "function") {
    return moduleInternals.isBuiltin(specifier);
  }
  return Array.isArray(moduleInternals.builtinModules) && moduleInternals.builtinModules.includes(specifier);
}

function canonicalizePathBestEffort(filePath: string): string {
  const resolved = path.resolve(filePath);
  // Prefer `fs.realpathSync` over `fs.realpathSync.native` because Electron's
  // ASAR patch hooks `fs.realpathSync` while `.native` throws ENOTDIR on
  // `app.asar/node_modules/...`, causing lexical-vs-realpath mismatches.
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideAllowedRoots(
  candidate: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (candidate.toLowerCase().startsWith("file:") || /^[A-Za-z]:(?![\\/])/.test(candidate)) {
    return false;
  }
  const resolvedCandidate = canonicalizePathBestEffort(candidate);
  for (const root of allowedRoots) {
    const resolvedRoot = canonicalizePathBestEffort(root);
    if (pathIsWithinRoot(resolvedRoot, resolvedCandidate, platform)) {
      return true;
    }
  }
  return false;
}

function resolveRelativeInReader(
  reader: VerifiedLayerReader,
  fromRelPath: string,
  specifier: string,
): string | null {
  const fromDir = path.posix.dirname(fromRelPath);
  const joined = path.posix.normalize(path.posix.join(fromDir === "." ? "" : fromDir, specifier));
  const candidates = [
    joined,
    `${joined}.cjs`,
    `${joined}.js`,
    `${joined}.json`,
    `${joined}/index.cjs`,
    `${joined}/index.js`,
  ];
  for (const candidate of candidates) {
    const safe = normalizeSafeLayerRelativePath(candidate);
    if (safe && reader.hasFile(safe)) return safe;
  }
  return null;
}

function resolveLockedExternalModule(
  specifier: string,
  allowedNodeModulesPaths: readonly string[],
): string | null {
  if (allowedNodeModulesPaths.length === 0) return null;
  if (typeof moduleInternals._findPath === "function") {
    // `_findPath` searches ONLY the exact directories in `allowedNodeModulesPaths`
    // without walking up ancestor directories (`~/node_modules`, `~/.daex/node_modules`)
    // and without consulting `NODE_PATH`.
    const found = moduleInternals._findPath(specifier, [...allowedNodeModulesPaths], false);
    if (typeof found === "string" && found.length > 0 && isPathInsideAllowedRoots(found, allowedNodeModulesPaths)) {
      return found;
    }
  }
  // Fall back to `createRequire().resolve` with strict root containment so
  // packages using `package.json` `"exports"` subpath maps (e.g.
  // `@modelcontextprotocol/sdk/client/*`) resolve inside locked shell roots
  // while still refusing anything outside `allowedNodeModulesPaths`.
  for (const root of allowedNodeModulesPaths) {
    try {
      const anchor = path.join(root, "__daex_layer_resolve__.cjs");
      const resolved = Module.createRequire(anchor).resolve(specifier, { paths: [root] });
      if (isPathInsideAllowedRoots(resolved, [root])) {
        return resolved;
      }
    } catch {
      // Try next allowed root.
    }
  }
  return null;
}

const LAYER_CODE_CACHE_DIRNAME = "layer-v8";
/** Bump when `stripShebangAndBom`, the wrapping, or the `.v8c` file layout changes. */
const LAYER_CODE_CACHE_FORMAT = 1;
const LAYER_CODE_CACHE_DIGEST_BYTES = 32;
const LAYER_CODE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** The layer in use plus the two `previousGood` layers `LayerStore.gc()` keeps. */
const LAYER_CODE_CACHE_KEEP_LAYERS = 3;
/** Runtimes of one layer: Electron-as-Node, a plain Node, and one with other V8 flags. */
const LAYER_CODE_CACHE_KEEP_RUNTIMES = 3;
const LAYER_CODE_CACHE_STALE_TEMP_MS = 60 * 60 * 1000;

type LayerCodeCache = {
  read: (sourceSha256: string) => Buffer | null;
  write: (sourceSha256: string, produce: () => Buffer) => void;
};

/**
 * Node's compile cache is on, and it is this home's own `cache/node-compile`.
 * A `NODE_COMPILE_CACHE` elsewhere, or a `layers` folder linked to another
 * place, says nothing about who can write `<adeHome>/cache`.
 */
function nodeCompileCacheIsInHome(adeHome: string): boolean {
  const dir = (Module as unknown as { getCompileCacheDir?: () => string | undefined }).getCompileCacheDir?.();
  if (!dir) return false;
  try {
    // Real paths: `~/.ade` is a link to `~/.daex` on a machine that moved home.
    // On this side only the home is resolved. Else a link planted at
    // `cache/node-compile` beside a relocated `layers` would pass for the real one.
    return samePathOnPlatform(
      fs.realpathSync.native(path.dirname(dir)),
      path.join(fs.realpathSync.native(adeHome), "cache", "node-compile"),
      process.platform === "win32" ? "win32" : "posix",
    );
  } catch {
    return false;
  }
}

/** On POSIX: this user's, and nobody else can write it. So `sudo daex` never runs another user's bytecode. */
function isPrivateToThisUser(stat: fs.Stats): boolean {
  return !process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0);
}

/** A link is refused, never followed: `lstat` reports Windows junctions as symbolic links too. */
function inspectCacheDirectory(dir: string): "own" | "missing" | "refused" {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && isPrivateToThisUser(stat) ? "own" : "refused";
  } catch (error) {
    return errorCodeOf(error) === "ENOENT" ? "missing" : "refused";
  }
}

/** Makes one level only, so a caller walking down never creates anything behind a link. */
function ensureCacheDirectory(dir: string): boolean {
  const found = inspectCacheDirectory(dir);
  if (found !== "missing") return found === "own";
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch {
    // Another `daex` command made it first, or it cannot be made: look again.
  }
  return inspectCacheDirectory(dir) === "own";
}

/**
 * Removes links without entering them, and leaves a folder that is not ours
 * alone. Never `fs.rmSync` with `recursive`: on Windows, Electron 44's follows
 * a junction and empties the folder behind it.
 */
function removeCacheTree(dir: string): void {
  if (inspectCacheDirectory(dir) !== "own") return;
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name);
    try {
      if (fs.lstatSync(entry).isDirectory()) removeCacheTree(entry);
      else fs.unlinkSync(entry);
    } catch {
      // Gone, or open in another process; then `rmdir` below refuses.
    }
  }
  fs.rmdirSync(dir);
}

/** Best-effort: keeps `current` and the most recently written `keep - 1` sibling directories of ours. */
function pruneSiblingDirectories(parentDir: string, current: string, keep: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(parentDir);
  } catch {
    return;
  }
  const siblings: { dir: string; mtimeMs: number }[] = [];
  for (const name of names) {
    if (name === current) continue;
    const dir = path.join(parentDir, name);
    try {
      const stat = fs.lstatSync(dir);
      if (inspectCacheDirectory(dir) === "own") siblings.push({ dir, mtimeMs: stat.mtimeMs });
    } catch {
      // A racing process pruned this one; the others still count.
    }
  }
  siblings.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { dir } of siblings.slice(Math.max(0, keep - 1))) {
    try {
      removeCacheTree(dir);
    } catch {
      // Open in another process on Windows; the next new layer tries again.
    }
  }
}

/** Best-effort: temp files of processes that were killed between the write and the rename. */
function removeStaleTempFiles(dir: string): void {
  try {
    const staleBefore = Date.now() - LAYER_CODE_CACHE_STALE_TEMP_MS;
    for (const name of fs.readdirSync(dir)) {
      if (!name.includes(".tmp.")) continue;
      const filePath = path.join(dir, name);
      try {
        if (fs.lstatSync(filePath).mtimeMs < staleBefore) fs.unlinkSync(filePath);
      } catch {
        // Gone, or open in another process.
      }
    }
  } catch {
    // The next process that writes tries again.
  }
}

/**
 * On-disk V8 bytecode for a verified `brain` layer. `vm` scripts never use
 * `NODE_COMPILE_CACHE`, so without this every `daex` command compiles the whole
 * ~21 MB layer again.
 *
 * What V8 does NOT check, and this does:
 * - V8 compares only the LENGTH of the source, so bytecode of another file with
 *   the same length would run. Entries are named by, and bound to, the SHA-256
 *   the signed manifest gives the source. Callers must have verified the source
 *   bytes against that hash first.
 * - V8 does not checksum the payload in release builds: one flipped byte aborts
 *   the process natively instead of setting `cachedDataRejected`. Each file
 *   starts with a SHA-256 over the runtime key, the source hash and the payload.
 *
 * That digest detects damage and mix-ups; it is not a signature. Whoever can
 * write `<adeHome>/cache` can forge an entry, exactly as they already can for
 * the boot stub itself in Node's own `<adeHome>/cache/node-compile`. So this
 * runs only while Node's compile cache is on in that same folder
 * (`NODE_DISABLE_COMPILE_CACHE` turns both off) and never adds a kind of trust
 * the process did not already have. Every folder from `cache` down must be a
 * real one, and on POSIX folders and files another user owns or can write are
 * refused, before anything is read, created or pruned in them.
 *
 * Every failure (read-only disk, full disk, Windows locks) means "compile
 * normally". Returns null when the cache does not apply.
 */
function openLayerCodeCache(reader: VerifiedLayerReader): LayerCodeCache | null {
  if (reader.manifest.component !== "brain") return null;

  // `reader.dir` is the canonical `<adeHome>/layers/brain/<layerId>`.
  const layerId = path.basename(reader.dir);
  const componentDir = path.dirname(reader.dir);
  const layersRootDir = path.dirname(componentDir);
  const adeHome = path.dirname(layersRootDir);
  if (path.basename(componentDir) !== "brain" || resolveLayersRootDir(adeHome) !== layersRootDir) return null;
  if (!nodeCompileCacheIsInHome(adeHome)) return null;

  const versionTag = v8.cachedDataVersionTag();
  const runtimeKey = crypto.createHash("sha256").update(JSON.stringify([
    LAYER_CODE_CACHE_FORMAT,
    Module.wrap(""),
    process.versions.node,
    process.versions.v8,
    process.versions.electron ?? "",
    process.versions.modules ?? "",
    process.platform,
    process.arch,
    // V8's own version + flags + CPU features tag: a run with other flags gets
    // its own directory instead of rejecting and rewriting this one each time.
    versionTag,
  ])).digest("hex").slice(0, 16);
  // The brain changes V8 flags while it runs (`brainCodeAging`, `brainHeapGrowth`).
  // From then on V8 would refuse these entries, and entries made then would be
  // refused by every `daex` command, so this process stops using the cache.
  const flagsUnchanged = (): boolean => v8.cachedDataVersionTag() === versionTag;

  const cacheDir = path.join(adeHome, "cache");
  const cacheRoot = path.join(cacheDir, LAYER_CODE_CACHE_DIRNAME);
  const layerCacheDir = path.join(cacheRoot, layerId);
  const runtimeDirName = `${process.versions.v8}-${process.arch}-${runtimeKey}`;
  const runtimeDir = path.join(layerCacheDir, runtimeDirName);
  const directories = [cacheDir, cacheRoot, layerCacheDir, runtimeDir];
  const digestOf = (sourceSha256: string, payload: Buffer): Buffer => (
    crypto.createHash("sha256").update(`${runtimeKey}\0${sourceSha256}\0`).update(payload).digest()
  );

  // Each settled once per process, by the first read and the first write.
  let readable: boolean | null = null;
  let writable: boolean | null = null;
  const prepareForWrite = (): boolean => {
    if (process.getuid) {
      // `sudo daex` in another user's home: Node may just have made `cache` there
      // as root, so the folders below cannot tell. Leave no more of root's files.
      if (fs.statSync(adeHome).uid !== process.getuid()) return false;
      // Node makes `cache` with the umask's bits: 0775 on a default Ubuntu
      // desktop. Take the write bits away from others, as for the folders below.
      const stat = fs.lstatSync(cacheDir);
      if (stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o022) !== 0) {
        fs.chmodSync(cacheDir, stat.mode & 0o7755);
      }
    }
    const isNewLayer = !fs.existsSync(layerCacheDir);
    const isNewRuntime = !fs.existsSync(runtimeDir);
    if (!directories.every(ensureCacheDirectory)) return false;
    if (isNewLayer) pruneSiblingDirectories(cacheRoot, layerId, LAYER_CODE_CACHE_KEEP_LAYERS);
    if (isNewRuntime) pruneSiblingDirectories(layerCacheDir, runtimeDirName, LAYER_CODE_CACHE_KEEP_RUNTIMES);
    removeStaleTempFiles(runtimeDir);
    return true;
  };

  return {
    read(sourceSha256) {
      let fd: number | null = null;
      try {
        readable ??= directories.every((dir) => inspectCacheDirectory(dir) === "own");
        if (!readable || !flagsUnchanged()) return null;
        const filePath = path.join(runtimeDir, `${sourceSha256}.v8c`);
        // Windows has no `O_NOFOLLOW`, so a link is refused here and a swap
        // before the open is caught by comparing the two stats.
        const named = fs.lstatSync(filePath);
        if (!named.isFile()) return null;
        fd = fs.openSync(
          filePath,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
        );
        const opened = fs.fstatSync(fd);
        if (
          !opened.isFile()
          || opened.ino !== named.ino
          // Windows can report 0 for "unknown" on either side.
          || (opened.dev !== 0 && named.dev !== 0 && opened.dev !== named.dev)
          || !isPrivateToThisUser(opened)
          || opened.size <= LAYER_CODE_CACHE_DIGEST_BYTES
          || opened.size > LAYER_CODE_CACHE_MAX_BYTES
        ) {
          return null;
        }
        const bytes = fs.readFileSync(fd);
        const payload = bytes.subarray(LAYER_CODE_CACHE_DIGEST_BYTES);
        return digestOf(sourceSha256, payload).equals(bytes.subarray(0, LAYER_CODE_CACHE_DIGEST_BYTES))
          ? payload
          : null;
      } catch {
        return null;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Best-effort close.
          }
        }
      }
    },
    write(sourceSha256, produce) {
      const filePath = path.join(runtimeDir, `${sourceSha256}.v8c`);
      const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
      try {
        writable ??= prepareForWrite();
        if (!writable || !flagsUnchanged()) return;
        const payload = produce();
        // A file `read` would refuse is only rewritten by every command.
        if (payload.length === 0 || payload.length + LAYER_CODE_CACHE_DIGEST_BYTES > LAYER_CODE_CACHE_MAX_BYTES) return;
        fs.writeFileSync(tempPath, Buffer.concat([digestOf(sourceSha256, payload), payload]), { flag: "wx", mode: 0o600 });
      } catch {
        // Read-only or full disk: do not try again for each of the ~120 chunks.
        writable = false;
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Usually never created.
        }
        return;
      }
      try {
        fs.renameSync(tempPath, filePath);
      } catch {
        // Windows EBUSY/EPERM: another `daex` command is reading or writing the
        // same entry, whose content is equivalent.
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Pruned with its layer.
        }
      }
    },
  };
}

export type LoadVerifiedModuleOptions = {
  reader: VerifiedLayerReader;
  entryRelPath: string;
  /** Strictly locked `node_modules` directories (ONLY shell `app.asar/node_modules` & `.unpacked/node_modules`). */
  allowedNodeModulesPaths: readonly string[];
  /** Optional base filename root for stack traces; defaults to `reader.dir`. */
  virtualBaseDir?: string;
  /** Injectable host require for built-ins/electron/locked externals (defaults to `Module.createRequire`). */
  hostRequire?: NodeRequire;
};

/**
 * Loads and executes a signed JS module strictly from verified memory `Buffer`s
 * returned by `VerifiedLayerReader`:
 * - Explicitly locks `m.paths` to `allowedNodeModulesPaths` ONLY.
 * - Routes relative `require("./...")` through `VerifiedLayerReader` (zero TOCTOU).
 * - Resolves bare package specifiers strictly inside `allowedNodeModulesPaths`
 *   so planted `~/.daex/node_modules` or `~/node_modules` packages are NEVER loaded.
 */
export function loadVerifiedModuleFromReader(options: LoadVerifiedModuleOptions): {
  exports: unknown;
  module: NodeModule;
} {
  const lockedPaths = options.allowedNodeModulesPaths
    .map((p) => path.resolve(p))
    .filter((p) => p.length > 0);
  const virtualBase = options.virtualBaseDir ?? options.reader.dir;
  const hostRequire = options.hostRequire ?? Module.createRequire(path.join(virtualBase, "__daex_host__.cjs"));
  const moduleCache = new Map<string, NodeModule>();
  const layerToken = crypto.randomBytes(8).toString("hex");
  dynamicImportLockedPathsByToken.set(layerToken, lockedPaths);
  registerLockedPathsSet(lockedPaths);
  ensureLockedDynamicImportHook();
  const codeCache = openLayerCodeCache(options.reader);
  const sourceSha256ByPath = codeCache
    ? new Map(options.reader.manifest.files.map((entry) => [normalizeSafeLayerRelativePath(entry.path), entry.sha256]))
    : null;

  const loadRel = (relPath: string, parentModule: NodeModule | undefined): NodeModule => {
    const safeRel = normalizeSafeLayerRelativePath(relPath);
    if (!safeRel) {
      throw new Error(`Refused unsafe layer module path: ${relPath}`);
    }
    const cached = moduleCache.get(safeRel);
    if (cached) return cached;

    const verifiedBuf = options.reader.readFile(safeRel);
    const virtualFilename = path.join(virtualBase, ...safeRel.split("/"));
    const mod = new Module(virtualFilename, parentModule as Module | undefined);
    mod.filename = virtualFilename;
    // CRITICAL SECURITY REQUIREMENT: pin `m.paths` strictly to shell `app.asar/node_modules`.
    mod.paths = [...lockedPaths];

    if (safeRel.endsWith(".json")) {
      mod.exports = JSON.parse(verifiedBuf.toString("utf8"));
      mod.loaded = true;
      moduleCache.set(safeRel, mod);
      return mod;
    }

    const lockedRequire = ((specifier: string): unknown => {
      if (typeof specifier !== "string" || specifier.length === 0) {
        throw new Error("Module specifier must be a non-empty string.");
      }
      // Relative requires stay strictly inside the signed verified reader.
      if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
        const resolvedRel = resolveRelativeInReader(options.reader, safeRel, specifier);
        if (!resolvedRel) {
          const err = new Error(`Cannot find verified layer module '${specifier}' from '${safeRel}'`) as NodeJS.ErrnoException;
          err.code = "MODULE_NOT_FOUND";
          throw err;
        }
        return loadRel(resolvedRel, mod).exports;
      }
      // Built-in Node modules and Electron runtime module.
      if (specifier === "electron" || isNodeBuiltinSpecifier(specifier)) {
        return hostRequire(specifier);
      }
      // Refuse absolute, UNC, file: URL, or Windows-drive requires from inside a layer unless inside locked roots.
      if (isAbsoluteOrDriveSpecifier(specifier)) {
        try {
          const resolvedAbs = hostRequire.resolve(specifier);
          if (isPathInsideAllowedRoots(resolvedAbs, lockedPaths)) {
            return hostRequire(resolvedAbs);
          }
        } catch {
          // Fall through to refusal.
        }
        const err = new Error(`Refused absolute module require outside shell node_modules: '${specifier}'`) as NodeJS.ErrnoException;
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      // Bare external packages MUST resolve strictly inside `allowedNodeModulesPaths`.
      const resolvedExternal = resolveLockedExternalModule(specifier, lockedPaths);
      if (!resolvedExternal) {
        const err = new Error(`Cannot find module '${specifier}' within locked shell node_modules`) as NodeJS.ErrnoException;
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      return hostRequire(resolvedExternal);
    }) as NodeRequire;

    const resolveFn = ((request: string): string => {
      if (request.startsWith("./") || request.startsWith("../") || request === "." || request === "..") {
        const resolvedRel = resolveRelativeInReader(options.reader, safeRel, request);
        if (!resolvedRel) {
          const err = new Error(`Cannot resolve verified layer module '${request}'`) as NodeJS.ErrnoException;
          err.code = "MODULE_NOT_FOUND";
          throw err;
        }
        return path.join(virtualBase, ...resolvedRel.split("/"));
      }
      if (request === "electron" || isNodeBuiltinSpecifier(request)) {
        return request;
      }
      if (isAbsoluteOrDriveSpecifier(request)) {
        try {
          const resolvedAbs = hostRequire.resolve(request);
          if (isPathInsideAllowedRoots(resolvedAbs, lockedPaths)) {
            return resolvedAbs;
          }
        } catch {
          // Fall through to refusal.
        }
        const err = new Error(`Refused absolute module resolve outside shell node_modules: '${request}'`) as NodeJS.ErrnoException;
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      const resolvedExternal = resolveLockedExternalModule(request, lockedPaths);
      if (!resolvedExternal) {
        const err = new Error(`Cannot resolve module '${request}' within locked shell node_modules`) as NodeJS.ErrnoException;
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      return resolvedExternal;
    }) as NodeRequire["resolve"];
    resolveFn.paths = () => [...lockedPaths];
    lockedRequire.resolve = resolveFn;

    lockedRequire.cache = hostRequire.cache;
    lockedRequire.extensions = hostRequire.extensions;
    lockedRequire.main = mod;

    mod.require = lockedRequire;
    moduleCache.set(safeRel, mod);

    // Compile strictly via `vm.Script(Module.wrap(...))` and pass our
    // exact `lockedRequire` directly — `Module.prototype._compile` constructs a
    // fresh `makeRequireFunction(mod)` whose `require.resolve` bypasses
    // `mod.require.resolve` and hits the filesystem directly.
    // Anchor the VM script filename under a virtual sentinel path paired with
    // `USE_MAIN_CONTEXT_DEFAULT_LOADER` + our scoped `Module.registerHooks`
    // resolver so dynamic `import("node:stream")` and shell-locked packages work
    // without `--experimental-vm-modules` while planted `~/node_modules` or
    // `<layerDir>/node_modules` packages are strictly refused.
    const wrappedSource = Module.wrap(stripShebangAndBom(verifiedBuf.toString("utf8")));
    const vmRoot = path.parse(lockedPaths[0] ?? virtualBase).root;
    const vmCompileFilename = path.join(vmRoot, LAYER_VM_SENTINEL, layerToken, ...safeRel.split("/"));
    const defaultLoader = (vm as unknown as { constants?: { USE_MAIN_CONTEXT_DEFAULT_LOADER?: unknown } })
      .constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER;
    try {
      const vmOptions: Record<string, unknown> = {
        filename: vmCompileFilename,
        lineOffset: 0,
        displayErrors: true,
      };
      if (defaultLoader !== undefined) {
        vmOptions.importModuleDynamically = defaultLoader;
      }
      // `verifiedBuf` above already matched this exact hash in the signed
      // manifest; only then may bytecode filed under it be read.
      const sourceSha256 = sourceSha256ByPath?.get(safeRel);
      const cachedData = sourceSha256 ? codeCache?.read(sourceSha256) : null;
      if (cachedData) vmOptions.cachedData = cachedData;
      const script = new vm.Script(wrappedSource, vmOptions as vm.ScriptOptions);
      const compiledWrapper = script.runInThisContext(vmOptions as vm.RunningScriptOptions) as (
        exports: unknown,
        require: NodeRequire,
        module: NodeModule,
        __filename: string,
        __dirname: string,
      ) => void;
      compiledWrapper.call(
        mod.exports,
        mod.exports,
        lockedRequire,
        mod,
        virtualFilename,
        path.dirname(virtualFilename),
      );
      mod.loaded = true;
      // Written after the module body ran, so the functions it called at
      // start-up are in the cache too. A rejected entry is replaced.
      if (sourceSha256 && (!cachedData || script.cachedDataRejected)) {
        codeCache?.write(sourceSha256, () => script.createCachedData());
      }
    } catch (error) {
      moduleCache.delete(safeRel);
      throw error;
    }
    return mod;
  };

  const entryModule = loadRel(options.entryRelPath, undefined);
  return { exports: entryModule.exports, module: entryModule };
}

export type RunBootShimOptions = {
  component?: LayerComponent;
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  /** Default relative entry inside a verified layer (e.g. `"main.cjs"` or `"cli.cjs"`). */
  defaultEntryRelPath: string;
  /** Strictly locked `node_modules` directories (ONLY shell `app.asar/node_modules` & `.unpacked/node_modules`). */
  allowedNodeModulesPaths: readonly string[];
  /** Loader invoked when running the immutable built-in bundle. */
  loadBuiltin: () => unknown;
  /**
   * Called when a verified layer throws during `_compile` or pre-healthy
   * `uncaughtException`. MUST relaunch and exit (`app.relaunch(); app.exit(1)`)
   * rather than falling back in the same process!
   */
  relaunchAndExit: (info: { layerId: string; strikes: number; quarantined: boolean; error: unknown }) => void;
  strikeThreshold?: number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  nowMs?: () => number;
  getOsBootTimeMs?: () => number;
  hostRequire?: NodeRequire;
  onEvent?: LayerEventSink;
  /** Set `globalThis.__daexBoot` (default true). Tests can disable to isolate global state. */
  attachGlobal?: boolean;
  /** Install pre-healthy `process.on("uncaughtException")` guard (default true). */
  registerUncaughtGuard?: boolean;
  /** Immutable `layer-exec.cjs` path for routing worker forks through signature verification. */
  layerExecPath?: string | null;
  /** Immutable built-in worker directories (outside any writable layer dir) for fallback execution. */
  builtinWorkerDirs?: readonly string[];
};

export type RunBootShimResult = {
  handle: DaexBootHandle;
  relaunched: boolean;
  exports: unknown;
};

/**
 * Executes the pre-window boot shim lifecycle:
 * 1. Evaluates the previous unified launch marker for pre-window JS layer failures
 *    (2-strike quarantine -> fallback to `previousGood` -> `builtin`).
 * 2. Resolves the active verified layer (fail-closed when keys are empty).
 * 3. Writes the new unified launch marker (`healthy: false, cleanQuit: false`).
 * 4. Exposes `globalThis.__daexBoot`.
 * 5. Loads either the verified layer from memory (with locked `m.paths` and
 *    relaunch-on-error) or the immutable built-in bundle.
 */
export function runBootShim(options: RunBootShimOptions): RunBootShimResult {
  const component: LayerComponent = options.component ?? "desktop";
  const nowMs = options.nowMs ?? Date.now;
  const getOsBootTimeMs = options.getOsBootTimeMs ?? (() => defaultOsBootTimeMs(nowMs));
  const pid = options.pid ?? process.pid;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const strikeThreshold = Math.max(1, Math.trunc(options.strikeThreshold ?? DEFAULT_LAYER_STRIKE_THRESHOLD));

  const bootEvents: LayerTelemetryEvent[] = [];
  const emitEvent: LayerEventSink = (event) => {
    bootEvents.push(event);
    options.onEvent?.(event);
  };

  const store = createLayerStore({
    layersRootDir: options.layersRootDir,
    component,
    nowMs,
    onEvent: emitEvent,
  });

  // Replay any early pre-window telemetry events (e.g. compile-time quarantine
  // / relaunch) persisted by the previous launch before it exited.
  const pendingEventsPath = path.join(store.componentDir, ".pending-boot-events.json");
  try {
    const rawPending = fs.readFileSync(pendingEventsPath, "utf8");
    const parsedPending = JSON.parse(rawPending) as unknown;
    if (Array.isArray(parsedPending)) {
      for (const item of parsedPending) {
        if (isPlainObject(item) && typeof item.kind === "string" && typeof item.reason === "string") {
          bootEvents.push(item as LayerTelemetryEvent);
        }
      }
    }
    try {
      fs.unlinkSync(pendingEventsPath);
    } catch {
      // Best-effort cleanup.
    }
  } catch {
    // No pending events file or unreadable.
  }

  const markerPath = path.join(store.componentDir, LAYER_LAUNCH_MARKER_FILENAME);
  const currentOsBootTimeMs = getOsBootTimeMs();

  // Step 1: Evaluate prior launch marker for pre-window JS layer crash (no native dump required!).
  // Guard against secondary launches (double-click, deeplink) while a primary instance is still
  // alive: if `priorMarker.pid` is another still-running process on the same OS boot, do NOT
  // record a false strike and do NOT overwrite or clobber the primary's launch marker.
  let priorBootFallbackFrom: string | null = null;
  let priorBootFallbackReason: string | null = null;
  let priorQuarantinedBoot: DaexBootHandle["priorQuarantinedBoot"] = null;
  const priorMarker = readLayerLaunchMarker(markerPath);
  const priorProcessStillAlive = Boolean(
    priorMarker
    && priorMarker.pid !== pid
    && Number.isFinite(currentOsBootTimeMs)
    && priorMarker.startedAtMs >= currentOsBootTimeMs
    && isPidAlive(priorMarker.pid),
  );
  const ownsLaunchMarker = !priorProcessStillAlive;
  let skipLayerIdDueToStrikeFailure: string | null = null;
  if (
    ownsLaunchMarker
    && priorMarker
    && priorMarker.layerId !== null
    && priorMarker.shellVersion === options.runtimeEnv.shellVersion
    && !priorMarker.healthy
    && !priorMarker.cleanQuit
    && !priorMarker.strikeRecorded
    && Number.isFinite(currentOsBootTimeMs)
    && priorMarker.startedAtMs >= currentOsBootTimeMs
  ) {
    try {
      const strikeOutcome = store.recordStrike(priorMarker.layerId, "pre_window_boot_failure", {
        strikeThreshold,
        launchId: priorMarker.launchId ?? null,
      });
      if (strikeOutcome.quarantined) {
        priorBootFallbackFrom = priorMarker.layerId;
        priorBootFallbackReason = "pre_window_boot_failure";
        priorQuarantinedBoot = {
          layerId: priorMarker.layerId,
          startedAtMs: priorMarker.startedAtMs,
          osBootTimeMs: priorMarker.osBootTimeMs,
          pid: priorMarker.pid,
        };
        emitEvent({
          kind: "layer_boot_fallback",
          component,
          layerId: priorMarker.layerId,
          reason: "pre_window_boot_failure",
          strikes: strikeOutcome.strikes,
          fallbackTarget: strikeOutcome.nextCurrent ? "previous_good" : "builtin",
        });
      }
    } catch {
      // If state.json is temporarily locked or unwritable, never abort boot
      // selection — skip the failing layer for this launch so recovery falls
      // back cleanly to builtin instead of crash-looping.
      skipLayerIdDueToStrikeFailure = priorMarker.layerId;
      priorBootFallbackFrom = priorMarker.layerId;
      priorBootFallbackReason = "strike_persist_failed";
      emitEvent({
        kind: "layer_boot_fallback",
        component,
        layerId: priorMarker.layerId,
        reason: "strike_persist_failed",
        fallbackTarget: "builtin",
      });
    }
  }

  // Step 2: Resolve active verified layer (fails closed to builtin when keys empty or verification fails).
  const rawResolved = store.resolveActive({
    keySet: options.keySet,
    runtimeEnv: options.runtimeEnv,
  });
  const resolved = skipLayerIdDueToStrikeFailure
    && rawResolved.kind === "layer"
    && rawResolved.layerId === skipLayerIdDueToStrikeFailure
    ? {
        kind: "builtin" as const,
        reason: "strike_persist_failed",
        fallbackFrom: skipLayerIdDueToStrikeFailure,
      }
    : rawResolved;

  const activeLayerId = resolved.kind === "layer" ? resolved.layerId : null;
  const activeLayerSeq = resolved.kind === "layer" ? resolved.manifest.seq : null;
  const activeLayerMinSeq = resolved.kind === "layer" ? resolved.manifest.minSeq : undefined;
  const effectiveVersion = resolvedLayerVersion(resolved, options.runtimeEnv.shellVersion);
  const verifiedReader = resolved.kind === "layer" ? resolved.reader : null;
  const markerKey = bootMarkerKey(options.runtimeEnv.shellVersion, activeLayerId);

  // Step 3: Write unified launch marker atomically before loading any JS bundle
  // (skipped when another live instance already owns the launch marker).
  let currentMarker: LayerLaunchMarker = {
    schema: LAYER_MARKER_SCHEMA_VERSION,
    key: markerKey,
    layerId: activeLayerId,
    shellVersion: options.runtimeEnv.shellVersion,
    effectiveVersion,
    startedAtMs: nowMs(),
    osBootTimeMs: Number.isFinite(currentOsBootTimeMs) ? currentOsBootTimeMs : 0,
    pid,
    healthy: false,
    healthyAtMs: null,
    cleanQuit: false,
    launchId: crypto.randomBytes(8).toString("hex"),
    strikeRecorded: false,
  };
  if (ownsLaunchMarker) {
    try {
      writeFileAtomicDurableSync(markerPath, `${JSON.stringify(currentMarker, null, 2)}\n`);
    } catch {
      // Non-fatal: failing to persist a marker must never brick launch.
    }
  }

  let runtimeHooks: BootRuntimeHooks = {};
  let isHealthy = false;
  let floorPersisted = false;
  let relaunchTriggered = false;
  let earlyUncaughtListener: ((error: Error) => void) | null = null;

  const detachEarlyUncaughtListener = (): void => {
    if (earlyUncaughtListener) {
      process.removeListener("uncaughtException", earlyUncaughtListener);
      earlyUncaughtListener = null;
    }
  };

  const triggerLayerFailureRelaunch = (error: unknown, reason: string): void => {
    if (relaunchTriggered || !activeLayerId) return;
    relaunchTriggered = true;
    detachEarlyUncaughtListener();
    let strikes = 1;
    let quarantined = false;
    let nextCurrent: string | null = null;
    let strikeSaved = false;
    try {
      const outcome = store.recordStrike(activeLayerId, reason, {
        strikeThreshold,
        launchId: currentMarker.launchId ?? null,
      });
      strikes = outcome.strikes;
      quarantined = outcome.quarantined;
      nextCurrent = outcome.nextCurrent;
      strikeSaved = outcome.persisted;
    } catch {
      // Preserve the original entry error and still relaunch; leave
      // `strikeRecorded: false` on the marker so the next launch's Step 1
      // records the strike (or skips the layer if persistence is still failing).
    }
    if (strikeSaved) {
      currentMarker = {
        ...currentMarker,
        strikeRecorded: true,
      };
      if (ownsLaunchMarker) {
        try {
          writeFileAtomicDurableSync(markerPath, `${JSON.stringify(currentMarker, null, 2)}\n`);
        } catch {
          // Safe: `lastLaunchId` in `state.json` deduplicates if Step 1 replays this marker.
        }
      }
    }
    emitEvent({
      kind: "shim_relaunch",
      component,
      layerId: activeLayerId,
      reason,
      strikes,
      fallbackTarget: quarantined
        ? (nextCurrent ? "previous_good" : "builtin")
        : null,
    });
    // Persist pending telemetry events (including compile-time quarantines)
    // across relaunch so the recovered launch's `main.ts` delivers them to
    // Sentry and PostHog.
    if (bootEvents.length > 0) {
      try {
        writeFileAtomicDurableSync(pendingEventsPath, `${JSON.stringify(bootEvents.slice(-32))}\n`);
      } catch {
        // Best-effort telemetry persistence before exit.
      }
    }
    // NEVER fall back in the same process: ipcMain.handle and protocol.registerSchemesAsPrivileged are single-shot!
    options.relaunchAndExit({
      layerId: activeLayerId,
      strikes,
      quarantined,
      error,
    });
  };

  let rendererReaderOverride: VerifiedLayerReader | null = null;
  const handle: DaexBootHandle = {
    component,
    layerId: activeLayerId,
    layerSeq: activeLayerSeq,
    effectiveVersion,
    shellVersion: options.runtimeEnv.shellVersion,
    isBuiltin: activeLayerId === null,
    markerKey,
    fallbackFrom: priorBootFallbackFrom ?? resolved.fallbackFrom ?? null,
    fallbackReason: priorBootFallbackReason ?? (resolved.kind === "builtin" ? resolved.reason : null),
    store,
    crashReferee: null,
    externalRescue: null,
    layerExecPath: options.layerExecPath ?? null,
    builtinWorkerDirs: options.builtinWorkerDirs ?? [],
    layersRootDir: options.layersRootDir,
    priorQuarantinedBoot,
    markHealthy(): void {
      const firstHealthyCall = !isHealthy;
      if (firstHealthyCall) {
        isHealthy = true;
        detachEarlyUncaughtListener();
        currentMarker = {
          ...currentMarker,
          healthy: true,
          healthyAtMs: nowMs(),
        };
        if (ownsLaunchMarker) {
          try {
            writeFileAtomicDurableSync(markerPath, `${JSON.stringify(currentMarker, null, 2)}\n`);
          } catch {
            // Best-effort marker update.
          }
        }
      }
      // Track floor persistence separately so a transient lock contention on
      // the first healthy signal can be retried cleanly on subsequent calls.
      if (!floorPersisted && activeLayerId !== null && activeLayerSeq !== null) {
        try {
          store.markHealthy(activeLayerId, activeLayerSeq, activeLayerMinSeq);
          floorPersisted = true;
        } catch {
          // Will retry if markHealthy() is called again.
        }
      }
      if (firstHealthyCall) {
        try {
          runtimeHooks.onMarkHealthy?.();
        } catch {
          // Hook errors must not crash healthy boot.
        }
      }
    },
    reportCleanQuit(): void {
      detachEarlyUncaughtListener();
      if (currentMarker.cleanQuit) return;
      currentMarker = {
        ...currentMarker,
        cleanQuit: true,
      };
      if (ownsLaunchMarker) {
        try {
          writeFileAtomicDurableSync(markerPath, `${JSON.stringify(currentMarker, null, 2)}\n`);
        } catch {
          // Best-effort clean-quit mark.
        }
      }
      try {
        runtimeHooks.onCleanQuit?.();
      } catch {
        // Best-effort hook.
      }
    },
    getVerifiedReader(layerName?: string): VerifiedLayerReader | null {
      if (layerName && layerName !== component) return null;
      return verifiedReader;
    },
    getRendererReader(): VerifiedLayerReader | null {
      return rendererReaderOverride ?? verifiedReader;
    },
    setRendererReader(reader: VerifiedLayerReader | null): void {
      rendererReaderOverride = reader;
    },
    setRuntimeHooks(hooks: BootRuntimeHooks): void {
      runtimeHooks = { ...runtimeHooks, ...hooks };
    },
    getRuntimeHooks(): BootRuntimeHooks {
      return runtimeHooks;
    },
    evaluateNativeCrashEscalation({ layerId, crashSignature }) {
      // Built-in shell crash always escalates to externalCrashRescue shell rollback.
      if (!layerId) {
        return {
          quarantinedLayerId: null,
          escalateToShellRollback: true,
          reason: "builtin_native_crash",
        };
      }
      // Non-built-in layer: quarantine the layer FIRST in a single locked
      // transaction and read the committed crash-signature count from that
      // exact state (no second lock acquisition that could time out).
      const saved = store.quarantine(layerId, "native_crash", { crashSignature });
      // If quarantine could not be persisted (e.g. corrupt primary + backup
      // state), never suppress shell rollback under the false claim that the
      // layer was quarantined.
      if (!saved.quarantined[layerId]) {
        return {
          quarantinedLayerId: null,
          escalateToShellRollback: true,
          reason: "layer_quarantine_not_persisted",
        };
      }
      const normalizedSig = crashSignature?.trim();
      if (normalizedSig) {
        const distinctLayerCount = saved.nativeCrashSignatures[normalizedSig]?.length ?? 0;
        if (distinctLayerCount >= 2) {
          return {
            quarantinedLayerId: layerId,
            escalateToShellRollback: true,
            reason: "matching_native_crash_across_layers",
          };
        }
      }
      return {
        quarantinedLayerId: layerId,
        escalateToShellRollback: false,
        reason: "layer_quarantined_first",
      };
    },
    drainBootEvents(): LayerTelemetryEvent[] {
      return bootEvents.splice(0);
    },
  };

  if (options.attachGlobal !== false) {
    globalThis.__daexBoot = handle;
  }

  // Step 4: Load built-in bundle or verified layer from memory.
  if (resolved.kind === "builtin") {
    return {
      handle,
      relaunched: false,
      exports: options.loadBuiltin(),
    };
  }

  if (options.registerUncaughtGuard !== false) {
    earlyUncaughtListener = (error: Error) => {
      if (!isHealthy) {
        triggerLayerFailureRelaunch(error, "pre_healthy_uncaught_exception");
      }
    };
    process.prependListener("uncaughtException", earlyUncaughtListener);
  }

  try {
    const entryRelPath = resolved.manifest.entry ?? options.defaultEntryRelPath;
    const loaded = loadVerifiedModuleFromReader({
      reader: resolved.reader,
      entryRelPath,
      allowedNodeModulesPaths: options.allowedNodeModulesPaths,
      virtualBaseDir: resolved.dir,
      hostRequire: options.hostRequire,
    });
    return {
      handle,
      relaunched: false,
      exports: loaded.exports,
    };
  } catch (error) {
    triggerLayerFailureRelaunch(error, "layer_compile_error");
    return {
      handle,
      relaunched: true,
      exports: undefined,
    };
  }
}
