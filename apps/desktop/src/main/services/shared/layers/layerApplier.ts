import fs from "node:fs";
import path from "node:path";

import { retryWindowsSyncLock, writeFileAtomicDurableSync } from "./layerFileIo";
import { createLayerStore, type LayerStore } from "./layerStore";
import {
  compareLayerSemver,
  parseAndVerifyLayerManifest,
  verifyDetachedEd25519Signature,
  verifyInMemoryLayerFiles,
} from "./layerVerifier";
import {
  parseShellSyncProtocol,
  syncProtocolsCompatible,
  type BuiltinShellCompat,
  type ShellSyncProtocol,
} from "./shellCompatFile";
import {
  LAYER_MANIFEST_FILENAME,
  LAYER_SIGNATURE_FILENAME,
  type LayerComponent,
  type LayerEventSink,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
} from "./types";
import {
  parseTarArchive,
  sha256Hex,
  writeTarEntriesToDirectory,
  DEFAULT_MAX_TAR_BYTES,
  TarRefusedError,
  zstdDecompress,
  type TarLimits,
} from "./zstdPatch";

/**
 * App-agnostic fast-layer downloader, patch reconstructor and stager.
 *
 * Trust model: the Traffic Cop `layerOffer` is UNSIGNED and only says where to
 * look. Everything that matters comes from `layer-release.json`, whose detached
 * Ed25519 signature is checked over its raw bytes against the baked keys, and
 * from each component's own signed `layer.json` (every file hash-checked by
 * `LayerStore.stage`). Six local gates run before any download; any failure
 * returns `ok: false` and the caller falls back to the normal full update.
 *
 * Staging never activates anything: `activateStagedLayerRelease` is a separate
 * step the host runs only when it is ready to apply.
 *
 * Pure Node built-ins only (plus the injected `fetch`), so `@daex-dev/updater`
 * can reuse it.
 */

export const LAYER_RELEASE_SCHEMA_VERSION = 1 as const;
export const LAYER_OFFER_SCHEMA_VERSION = 1 as const;
/** Platforms where signed JS fast layers are enabled (Linux stays on full updates for now). */
export const SUPPORTED_FAST_LAYER_PLATFORMS = ["darwin", "win32"] as const;

export function isFastLayerSupportedPlatform(
  platform: string,
): platform is (typeof SUPPORTED_FAST_LAYER_PLATFORMS)[number] {
  return (SUPPORTED_FAST_LAYER_PLATFORMS as readonly string[]).includes(platform);
}
const MAX_RELEASE_BYTES = 256 * 1024;
const MAX_SIGNATURE_BYTES = 1024;
/** Longest wait for the next byte of a download, and longest time for all of it. */
const DEFAULT_STALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DOWNLOAD_MS = 5 * 60_000;
const DEFAULT_MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const TAR_CACHE_DIR = "tar-cache";
const MEDIA_DIR = "media";
const MEDIA_TAR_FILENAME = "media.tar";
const SHA256_RE = /^[a-f0-9]{64}$/;
const LAYER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type LayerUpdateKind = "renderer_only" | "desktop_and_brain" | "brain_only";

export type LayerOffer = {
  schema: typeof LAYER_OFFER_SCHEMA_VERSION;
  kind: LayerUpdateKind;
  version: string;
  seq: number;
  /** URL of the signed `layer-release.json` (relative URLs resolve against `baseUrl`). */
  releaseUrl: string;
  /** URL of the detached `layer-release.json.sig`. */
  signatureUrl: string;
  /** Informational desktop layer id; the signed release decides. */
  layerId: string | null;
  /** Expected transfer size hint for the UI; the signed release decides. */
  downloadBytes: number | null;
};

export type LayerReleaseArtifact = { url: string; sha256: string; size: number };

export type LayerReleaseComponent = {
  layerId: string;
  /** SHA-256 and size of the uncompressed component tar (contains `layer.json` + `.sig`). */
  tarSha256: string;
  tarSize: number;
  full: LayerReleaseArtifact;
  patches: Array<LayerReleaseArtifact & { fromTarSha256: string }>;
};

export type LayerReleaseShellCompat = {
  minShellVersion?: string;
  maxShellVersion?: string;
  shellNativeHash: string;
  abiHash: string;
  schemaFingerprint: string;
  dbCompat: number;
  syncProtocol: ShellSyncProtocol;
};

export type LayerRelease = {
  schema: typeof LAYER_RELEASE_SCHEMA_VERSION;
  appId: string;
  platform: string;
  /** Platforms eligible to apply these OS-independent JS layers (defaults to `[platform]` for Wave 3 indexes). */
  platforms: string[];
  kind: LayerUpdateKind;
  version: string;
  seq: number;
  keyId: string;
  createdAt: string | null;
  shellCompat: LayerReleaseShellCompat;
  components: { desktop: LayerReleaseComponent | null; brain: LayerReleaseComponent | null };
  /** Desktop media archive (`layer-media-*.tar.zst`), shared across releases by hash. */
  media: (LayerReleaseArtifact & { tarSha256: string; tarSize: number }) | null;
};

export type LayerGateFailure =
  | "platform_unsupported"
  | "shell_compat_missing"
  | "shell_too_old"
  | "shell_too_new"
  | "shell_native_hash_mismatch"
  | "abi_hash_mismatch"
  | "schema_changed"
  | "db_compat_changed"
  | "sync_protocol_incompatible"
  | "not_newer"
  | "seq_below_floor"
  | "quarantined"
  | "revoked"
  | "skipped_version"
  | "offer_mismatch";

export type LayerApplierStage = "offer" | "release" | "gate" | "download" | "verify" | "stage";

export type LayerApplierEvent =
  | { kind: "patch_fallback"; component: LayerComponent; reason: string }
  | { kind: "media_cache_hit" }
  | { kind: "already_staged" }
  /** The patch base or media cache could not be written; the next stage downloads more. */
  | { kind: "cache_write_failed"; what: "base_tar" | "media" };

export type StagedLayerRelease = {
  kind: LayerUpdateKind;
  version: string;
  seq: number;
  desktopLayerId: string | null;
  brainLayerId: string | null;
  /** Bytes actually transferred for this stage (0 when already staged). */
  downloadBytes: number;
  usedPatch: { desktop: boolean; brain: boolean };
  mediaCacheHit: boolean;
};

export type StageLayerOfferResult =
  | { ok: true; staged: StagedLayerRelease }
  | { ok: false; stage: LayerApplierStage; reason: string; detail: string };

export type LayerFetch = (url: string, init: RequestInit) => Promise<Response>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown, max = 2048): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function posInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseKind(value: unknown): LayerUpdateKind | null {
  return value === "renderer_only" || value === "desktop_and_brain" || value === "brain_only" ? value : null;
}

/** Parses the unsigned Traffic Cop `layerOffer`; returns null for anything malformed. */
export function parseLayerOffer(raw: unknown): LayerOffer | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const kind = parseKind(rec.kind);
  const version = str(rec.version, 64);
  const seq = posInt(rec.seq);
  const releaseUrl = str(rec.releaseUrl);
  const signatureUrl = str(rec.signatureUrl);
  if (!kind || !version || seq === null || !releaseUrl || !signatureUrl) return null;
  if (rec.schema !== undefined && rec.schema !== LAYER_OFFER_SCHEMA_VERSION) return null;
  const layerId = str(rec.layerId, 128);
  return {
    schema: LAYER_OFFER_SCHEMA_VERSION,
    kind,
    version,
    seq,
    releaseUrl,
    signatureUrl,
    layerId: layerId && LAYER_ID_RE.test(layerId) ? layerId : null,
    downloadBytes: nonNegInt(rec.downloadBytes),
  };
}

function parseArtifact(raw: unknown): LayerReleaseArtifact | null {
  const rec = asRecord(raw);
  const url = str(rec?.url);
  const sha256 = str(rec?.sha256, 64)?.toLowerCase() ?? null;
  const size = posInt(rec?.size);
  if (!url || !sha256 || !SHA256_RE.test(sha256) || size === null) return null;
  return { url, sha256, size };
}

function parseComponent(raw: unknown): LayerReleaseComponent | null | "invalid" {
  if (raw == null) return null;
  const rec = asRecord(raw);
  const layerId = str(rec?.layerId, 128);
  const tarSha256 = str(rec?.tarSha256, 64)?.toLowerCase() ?? null;
  const tarSize = posInt(rec?.tarSize);
  const full = parseArtifact(rec?.full);
  if (!layerId || !LAYER_ID_RE.test(layerId) || !tarSha256 || !SHA256_RE.test(tarSha256) || tarSize === null || !full) {
    return "invalid";
  }
  const patches: LayerReleaseComponent["patches"] = [];
  if (Array.isArray(rec?.patches)) {
    for (const entry of rec.patches.slice(0, 16)) {
      const artifact = parseArtifact(entry);
      const fromTarSha256 = str(asRecord(entry)?.fromTarSha256, 64)?.toLowerCase() ?? null;
      if (artifact && fromTarSha256 && SHA256_RE.test(fromTarSha256)) patches.push({ ...artifact, fromTarSha256 });
    }
  }
  return { layerId, tarSha256, tarSize, full, patches };
}

/** Parses signed `layer-release.json` bytes (call only after the signature verified). */
export function parseLayerRelease(bytes: Buffer): LayerRelease | null {
  let rec: Record<string, unknown> | null;
  try {
    rec = asRecord(JSON.parse(bytes.toString("utf8")) as unknown);
  } catch {
    return null;
  }
  if (!rec || rec.schema !== LAYER_RELEASE_SCHEMA_VERSION) return null;
  const kind = parseKind(rec.kind);
  const version = str(rec.version, 64);
  const seq = posInt(rec.seq);
  const keyId = str(rec.keyId, 128);
  const appId = str(rec.appId, 64);
  const platform = str(rec.platform, 32);
  let platforms: string[] | null = null;
  if (rec.platforms === undefined) {
    platforms = platform ? [platform] : null;
  } else if (Array.isArray(rec.platforms) && rec.platforms.length > 0 && rec.platforms.length <= 16) {
    const parsedPlatforms: string[] = [];
    for (const item of rec.platforms) {
      const value = str(item, 32);
      if (!value) {
        parsedPlatforms.length = 0;
        break;
      }
      if (!parsedPlatforms.includes(value)) parsedPlatforms.push(value);
    }
    platforms = parsedPlatforms.length > 0 ? parsedPlatforms : null;
  }
  const compat = asRecord(rec.shellCompat);
  const minShellVersion = compat?.minShellVersion == null ? null : str(compat.minShellVersion, 64);
  const maxShellVersion = compat?.maxShellVersion == null ? null : str(compat.maxShellVersion, 64);
  if (compat?.minShellVersion != null && !minShellVersion) return null;
  if (compat?.maxShellVersion != null && !maxShellVersion) return null;
  const shellNativeHash = str(compat?.shellNativeHash, 256);
  const abiHash = str(compat?.abiHash, 256);
  const schemaFingerprint = str(compat?.schemaFingerprint, 256);
  const dbCompat = nonNegInt(compat?.dbCompat);
  const syncProtocol = parseShellSyncProtocol(compat?.syncProtocol);
  const components = asRecord(rec.components);
  const desktop = parseComponent(components?.desktop);
  const brain = parseComponent(components?.brain);
  if (
    !kind || !version || seq === null || !keyId || !appId || !platform || !platforms
    || !shellNativeHash || !abiHash || !schemaFingerprint || dbCompat === null || !syncProtocol
    || desktop === "invalid" || brain === "invalid"
  ) {
    return null;
  }
  // The kind names exactly which components the release carries.
  if (kind === "renderer_only" && (!desktop || brain)) return null;
  if (kind === "desktop_and_brain" && (!desktop || !brain)) return null;
  if (kind === "brain_only" && (desktop || !brain)) return null;
  let media: LayerRelease["media"] = null;
  if (rec.media != null) {
    const artifact = parseArtifact(rec.media);
    const mediaRec = asRecord(rec.media);
    const tarSha256 = str(mediaRec?.tarSha256, 64)?.toLowerCase() ?? null;
    const tarSize = posInt(mediaRec?.tarSize);
    if (!artifact || !tarSha256 || !SHA256_RE.test(tarSha256) || tarSize === null || !desktop) return null;
    media = { ...artifact, tarSha256, tarSize };
  }
  return {
    schema: LAYER_RELEASE_SCHEMA_VERSION,
    appId,
    platform,
    platforms,
    kind,
    version,
    seq,
    keyId,
    createdAt: str(rec.createdAt, 64),
    shellCompat: {
      ...(minShellVersion ? { minShellVersion } : {}),
      ...(maxShellVersion ? { maxShellVersion } : {}),
      shellNativeHash,
      abiHash,
      schemaFingerprint,
      dbCompat,
      syncProtocol,
    },
    components: { desktop, brain },
    media,
  };
}

function releaseComponents(kind: LayerUpdateKind): LayerComponent[] {
  if (kind === "renderer_only") return ["desktop"];
  if (kind === "brain_only") return ["brain"];
  return ["brain", "desktop"];
}

/**
 * The six local safety gates. Any failure means "not as a layer": the caller
 * falls back to the normal full update. Database or schema changes NEVER
 * apply as a layer.
 */
export function evaluateLayerReleaseGates(input: {
  release: LayerRelease;
  offer: LayerOffer;
  platform: NodeJS.Platform;
  builtin: BuiltinShellCompat | null;
  shellVersion?: string;
  effectiveVersion: string;
  effectiveFloor: number;
  quarantinedLayerIds: ReadonlySet<string>;
  revokedVersions?: readonly string[];
  skippedVersions?: readonly string[];
  appId?: string;
}): { ok: true } | { ok: false; gate: LayerGateFailure; detail: string } {
  const { release, offer, builtin } = input;
  // Gate 1: platform. Fast layers apply on macOS and Windows only.
  if (!isFastLayerSupportedPlatform(input.platform) || !release.platforms.includes(input.platform)) {
    return { ok: false, gate: "platform_unsupported", detail: "Fast layers are not supported on this platform." };
  }
  if (
    release.version !== offer.version
    || release.seq !== offer.seq
    || release.kind !== offer.kind
    || release.appId !== (input.appId ?? "daex")
  ) {
    return { ok: false, gate: "offer_mismatch", detail: "Signed release does not match the offer." };
  }
  if (!builtin) {
    return { ok: false, gate: "shell_compat_missing", detail: "Built-in shell-compat.json is missing." };
  }
  // Gate 2 + 3: native, ABI, and shell version bounds of this exact shell.
  const shellVersion = input.shellVersion ?? builtin.shellVersion;
  if (release.shellCompat.minShellVersion) {
    const shellVsMin = compareLayerSemver(shellVersion, release.shellCompat.minShellVersion);
    if (shellVsMin === null || shellVsMin < 0) {
      return { ok: false, gate: "shell_too_old", detail: "Installed shell is older than the release's minShellVersion." };
    }
  }
  if (release.shellCompat.maxShellVersion) {
    const shellVsMax = compareLayerSemver(shellVersion, release.shellCompat.maxShellVersion);
    if (shellVsMax === null || shellVsMax > 0) {
      return { ok: false, gate: "shell_too_new", detail: "Installed shell is newer than the release's maxShellVersion." };
    }
  }
  if (release.shellCompat.shellNativeHash !== builtin.shellNativeHash) {
    return { ok: false, gate: "shell_native_hash_mismatch", detail: "Release targets another native shell." };
  }
  if (release.shellCompat.abiHash !== builtin.abiHash) {
    return { ok: false, gate: "abi_hash_mismatch", detail: "Release targets another shell ABI." };
  }
  // Gate 4: database schema. A DB change is always a full update.
  if (release.shellCompat.schemaFingerprint !== builtin.schemaFingerprint) {
    return { ok: false, gate: "schema_changed", detail: "Release changes the database schema." };
  }
  if (release.shellCompat.dbCompat !== builtin.dbCompat) {
    return { ok: false, gate: "db_compat_changed", detail: "Release changes the database compat level." };
  }
  // Gate 5: sync protocol overlap and strictly newer than what runs now.
  if (!syncProtocolsCompatible(release.shellCompat.syncProtocol, builtin.syncProtocol)) {
    return { ok: false, gate: "sync_protocol_incompatible", detail: "Release sync protocol is incompatible." };
  }
  const newer = compareLayerSemver(release.version, input.effectiveVersion);
  if (newer === null || newer <= 0) {
    return { ok: false, gate: "not_newer", detail: "Release is not newer than the running version." };
  }
  // Gate 6: anti-downgrade floor, quarantine, revocation and user skips.
  if (release.seq < input.effectiveFloor) {
    return { ok: false, gate: "seq_below_floor", detail: "Release sequence is below the anti-downgrade floor." };
  }
  for (const component of [release.components.desktop, release.components.brain]) {
    if (component && input.quarantinedLayerIds.has(component.layerId)) {
      return { ok: false, gate: "quarantined", detail: "Release layer is quarantined on this machine." };
    }
  }
  if ((input.revokedVersions ?? []).some((version) => compareLayerSemver(version, release.version) === 0)) {
    return { ok: false, gate: "revoked", detail: "Release version is revoked." };
  }
  if ((input.skippedVersions ?? []).some((version) => compareLayerSemver(version, release.version) === 0)) {
    return { ok: false, gate: "skipped_version", detail: "Release version is skipped on this machine." };
  }
  return { ok: true };
}

/** Resolves an artifact URL against its base; only https (or loopback http) is allowed. */
export function resolveLayerArtifactUrl(raw: string, baseUrl?: string | null): string | null {
  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") return parsed.toString();
  if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")) {
    return parsed.toString();
  }
  return null;
}

class LayerDownloadError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "LayerDownloadError";
    this.reason = reason;
  }
}

function isDownloadTimeoutError(error: unknown, signal: AbortSignal, depth = 0): boolean {
  if (signal.aborted) return true;
  if (depth >= 8) return false;
  const rec = asRecord(error);
  if (!rec) return false;
  if (rec.name === "TimeoutError" || rec.name === "AbortError") return true;
  if (
    rec.code === "UND_ERR_CONNECT_TIMEOUT"
    || rec.code === "UND_ERR_HEADERS_TIMEOUT"
    || rec.code === "UND_ERR_BODY_TIMEOUT"
    || rec.code === "ETIMEDOUT"
  ) {
    return true;
  }
  if (rec.cause && rec.cause !== error) return isDownloadTimeoutError(rec.cause, signal, depth + 1);
  return false;
}

/**
 * Downloads `url` with a hard byte cap. It times out when no byte arrives for
 * `stallTimeoutMs`, or when the whole download passes `maxDownloadMs`: a slow
 * link that keeps moving must finish, because the fallback is a full update
 * many times this size. Never sends credentials: no auth headers,
 * `credentials: "omit"`. Integrity comes from the caller's signature or
 * SHA-256 check, never from the transport.
 */
async function fetchBoundedBytes(
  fetchImpl: LayerFetch,
  url: string,
  options: { maxBytes: number; stallTimeoutMs: number; maxDownloadMs: number; onBytes?: (delta: number) => void },
): Promise<Buffer> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = (): void => controller.abort(new DOMException("The layer download timed out.", "TimeoutError"));
  const timedOut = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  timedOut.catch(() => undefined);
  const stallTimer = setTimeout(abort, options.stallTimeoutMs);
  const overallTimer = setTimeout(abort, options.maxDownloadMs);
  // Raced, because a stalled body does not have to notice its request was aborted.
  const progress = async <T>(work: Promise<T>): Promise<T> => {
    const result = await Promise.race([work, timedOut]);
    stallTimer.refresh();
    return result;
  };
  try {
    const response = await progress(fetchImpl(url, {
      method: "GET",
      headers: { accept: "*/*" },
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal,
    }));
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new LayerDownloadError(`http_${response.status}`, `Layer download answered HTTP ${response.status}.`);
    }
    const tooLarge = (): LayerDownloadError => new LayerDownloadError("too_large", "Layer download exceeds its size cap.");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
    if (!response.body) {
      const buffer = Buffer.from(await progress(response.arrayBuffer()));
      if (buffer.length > options.maxBytes) throw tooLarge();
      options.onBytes?.(buffer.length);
      return buffer;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await progress(reader.read());
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > options.maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      options.onBytes?.(value.byteLength);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof LayerDownloadError) throw error;
    const reason = isDownloadTimeoutError(error, signal) ? "timeout" : "network";
    throw new LayerDownloadError(reason, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(overallTimer);
  }
}

function tarCachePath(layersRootDir: string, component: LayerComponent): string {
  return path.join(layersRootDir, TAR_CACHE_DIR, `${component}.tar`);
}

/** Returns the cached base tar for `component` when present and intact. */
function readCachedBaseTar(layersRootDir: string, component: LayerComponent): { sha256: string; bytes: Buffer } | null {
  try {
    const target = tarCachePath(layersRootDir, component);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.size > 1024 * 1024 * 1024) return null;
    const bytes = fs.readFileSync(target);
    return { sha256: sha256Hex(bytes), bytes };
  } catch {
    return null;
  }
}

function writeCachedBaseTar(layersRootDir: string, component: LayerComponent, bytes: Buffer): void {
  // One fixed file per component: the cache never holds more than the latest base.
  writeFileAtomicDurableSync(tarCachePath(layersRootDir, component), bytes, 0o600);
}

function mediaDirFor(layersRootDir: string, tarSha256: string): string {
  return path.join(layersRootDir, MEDIA_DIR, tarSha256.slice(0, 12));
}

function readCachedMediaTar(layersRootDir: string, tarSha256: string): Buffer | null {
  try {
    const bytes = fs.readFileSync(path.join(mediaDirFor(layersRootDir, tarSha256), MEDIA_TAR_FILENAME));
    return sha256Hex(bytes) === tarSha256 ? bytes : null;
  } catch {
    return null;
  }
}

function writeCachedMediaTar(layersRootDir: string, tarSha256: string, bytes: Buffer): void {
  const keepName = tarSha256.slice(0, 12);
  writeFileAtomicDurableSync(path.join(mediaDirFor(layersRootDir, tarSha256), MEDIA_TAR_FILENAME), bytes, 0o600);
  // Keep only the newest media archive on disk.
  try {
    for (const entry of fs.readdirSync(path.join(layersRootDir, MEDIA_DIR), { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== keepName) {
        retryWindowsSyncLock(() => fs.rmSync(path.join(layersRootDir, MEDIA_DIR, entry.name), { recursive: true, force: true }));
      }
    }
  } catch {
    // Best-effort prune; the next stage retries.
  }
}

function effectiveFloorFor(stores: LayerStore[], bakedFloor: number): number {
  let floor = Math.max(0, Math.trunc(bakedFloor));
  for (const store of stores) {
    const state = store.readState();
    floor = Math.max(floor, state.floor, state.newestAcceptedMinSeq);
  }
  return floor;
}

export type StageLayerOfferOptions = {
  offer: LayerOffer;
  /** Base URL relative offer URLs resolve against (the Traffic Cop origin). */
  offerBaseUrl?: string | null;
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  builtinCompat: BuiltinShellCompat | null;
  effectiveVersion: string;
  platform?: NodeJS.Platform;
  appId?: string;
  revokedVersions?: readonly string[];
  skippedVersions?: readonly string[];
  fetchImpl?: LayerFetch;
  stallTimeoutMs?: number;
  maxDownloadMs?: number;
  maxArtifactBytes?: number;
  tarLimits?: TarLimits;
  onProgress?: (progress: { transferredBytes: number; totalBytes: number | null }) => void;
  onApplierEvent?: (event: LayerApplierEvent) => void;
  onLayerEvent?: LayerEventSink;
};

/**
 * Downloads, verifies and stages a fast-layer release WITHOUT activating it.
 * Every failure is a clean `ok: false`; the caller then runs the full update.
 */
export async function stageLayerOffer(options: StageLayerOfferOptions): Promise<StageLayerOfferResult> {
  const platform = options.platform ?? process.platform;
  if (!isFastLayerSupportedPlatform(platform)) {
    return { ok: false, stage: "gate", reason: "platform_unsupported", detail: "Fast layers are not supported on this platform." };
  }
  if (!options.builtinCompat) {
    return { ok: false, stage: "gate", reason: "shell_compat_missing", detail: "Built-in shell-compat.json is missing." };
  }
  const fetchImpl: LayerFetch = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const timeouts = {
    stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
    maxDownloadMs: options.maxDownloadMs ?? DEFAULT_MAX_DOWNLOAD_MS,
  };
  const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const tarLimits = options.tarLimits ?? {};
  const releaseUrl = resolveLayerArtifactUrl(options.offer.releaseUrl, options.offerBaseUrl);
  const signatureUrl = resolveLayerArtifactUrl(options.offer.signatureUrl, options.offerBaseUrl);
  if (!releaseUrl || !signatureUrl) {
    return { ok: false, stage: "offer", reason: "invalid_url", detail: "Layer offer URL is not allowed." };
  }

  // 1. Signed release envelope (bounded) — never trust Traffic Cop.
  let releaseBytes: Buffer;
  let signatureBytes: Buffer;
  try {
    [releaseBytes, signatureBytes] = await Promise.all([
      fetchBoundedBytes(fetchImpl, releaseUrl, { maxBytes: MAX_RELEASE_BYTES, ...timeouts }),
      fetchBoundedBytes(fetchImpl, signatureUrl, { maxBytes: MAX_SIGNATURE_BYTES, ...timeouts }),
    ]);
  } catch (error) {
    return {
      ok: false,
      stage: "download",
      reason: error instanceof LayerDownloadError ? error.reason : "network",
      detail: "Could not download the signed layer release.",
    };
  }
  let keyId: string | null = null;
  try {
    keyId = str(asRecord(JSON.parse(releaseBytes.toString("utf8")) as unknown)?.keyId, 128);
  } catch {
    keyId = null;
  }
  if (!keyId) return { ok: false, stage: "release", reason: "invalid_release", detail: "Layer release has no keyId." };
  const signature = verifyDetachedEd25519Signature({ bytes: releaseBytes, signatureBytes, keyId, keySet: options.keySet });
  if (!signature.ok) {
    return { ok: false, stage: "release", reason: signature.reason, detail: "Layer release signature did not verify." };
  }
  const release = parseLayerRelease(releaseBytes);
  if (!release) return { ok: false, stage: "release", reason: "invalid_release", detail: "Layer release is malformed." };

  // 2. Six local gates before any code download.
  const components = releaseComponents(release.kind);
  const stores = new Map<LayerComponent, LayerStore>(components.map((component) => [
    component,
    createLayerStore({ layersRootDir: options.layersRootDir, component, onEvent: options.onLayerEvent }),
  ]));
  const quarantined = new Set<string>();
  for (const store of stores.values()) {
    for (const id of Object.keys(store.readState().quarantined)) quarantined.add(id);
  }
  const gates = evaluateLayerReleaseGates({
    release,
    offer: options.offer,
    platform,
    builtin: options.builtinCompat,
    shellVersion: options.runtimeEnv.shellVersion,
    effectiveVersion: options.effectiveVersion,
    effectiveFloor: effectiveFloorFor([...stores.values()], options.runtimeEnv.bakedFloor ?? 0),
    quarantinedLayerIds: quarantined,
    revokedVersions: options.revokedVersions,
    skippedVersions: options.skippedVersions,
    appId: options.appId,
  });
  if (!gates.ok) return { ok: false, stage: "gate", reason: gates.gate, detail: gates.detail };

  const staged: StagedLayerRelease = {
    kind: release.kind,
    version: release.version,
    seq: release.seq,
    desktopLayerId: release.components.desktop?.layerId ?? null,
    brainLayerId: release.components.brain?.layerId ?? null,
    downloadBytes: 0,
    usedPatch: { desktop: false, brain: false },
    mediaCacheHit: false,
  };

  // Idempotent: a release staged by an earlier check (or by the Brain) is reused.
  const alreadyStaged = components.every((component) => {
    const layerId = component === "desktop" ? staged.desktopLayerId : staged.brainLayerId;
    if (!layerId) return false;
    const resolved = stores.get(component)!.resolveLayerById(layerId, {
      keySet: options.keySet,
      runtimeEnv: options.runtimeEnv,
      verifyAllFiles: true,
      rejectUndeclaredFiles: true,
    });
    return resolved.kind === "layer" && resolved.manifest.version === release.version;
  });
  if (alreadyStaged) {
    options.onApplierEvent?.({ kind: "already_staged" });
    return { ok: true, staged };
  }

  // 3. Download only what is needed (patch first, then full), with progress.
  let transferred = 0;
  const plannedTotal = options.offer.downloadBytes ?? null;
  const onBytes = (delta: number): void => {
    transferred += delta;
    options.onProgress?.({ transferredBytes: transferred, totalBytes: plannedTotal });
  };
  const downloadVerified = async (artifact: LayerReleaseArtifact): Promise<Buffer> => {
    const url = resolveLayerArtifactUrl(artifact.url, releaseUrl);
    if (!url) throw new LayerDownloadError("invalid_url", "Layer artifact URL is not allowed.");
    const bytes = await fetchBoundedBytes(fetchImpl, url, {
      maxBytes: Math.min(maxArtifactBytes, artifact.size),
      ...timeouts,
      onBytes,
    });
    if (bytes.length !== artifact.size || sha256Hex(bytes) !== artifact.sha256) {
      throw new LayerDownloadError("hash_mismatch", "Layer artifact failed its SHA-256 check.");
    }
    return bytes;
  };
  const maxTarBytes = tarLimits.maxTotalBytes ?? DEFAULT_MAX_TAR_BYTES;

  const tars = new Map<LayerComponent, Buffer>();
  for (const component of components) {
    const spec = component === "desktop" ? release.components.desktop! : release.components.brain!;
    let tar: Buffer | null = null;
    const base = readCachedBaseTar(options.layersRootDir, component);
    const patch = base ? spec.patches.find((candidate) => candidate.fromTarSha256 === base.sha256) : undefined;
    if (base && patch) {
      try {
        const patchBytes = await downloadVerified(patch);
        const rebuilt = zstdDecompress(patchBytes, { dictionary: base.bytes, maxOutputBytes: Math.min(spec.tarSize, maxTarBytes) });
        if (rebuilt.length !== spec.tarSize || sha256Hex(rebuilt) !== spec.tarSha256) {
          throw new LayerDownloadError("tar_hash_mismatch", "Reconstructed tar failed its SHA-256 check.");
        }
        tar = rebuilt;
        staged.usedPatch[component === "desktop" ? "desktop" : "brain"] = true;
      } catch (error) {
        options.onApplierEvent?.({
          kind: "patch_fallback",
          component,
          reason: error instanceof LayerDownloadError ? error.reason : "patch_failed",
        });
      }
    } else if (spec.patches.length > 0) {
      options.onApplierEvent?.({ kind: "patch_fallback", component, reason: base ? "no_matching_base" : "no_cached_base" });
    }
    if (!tar) {
      try {
        const fullBytes = await downloadVerified(spec.full);
        tar = zstdDecompress(fullBytes, { maxOutputBytes: Math.min(spec.tarSize, maxTarBytes) });
      } catch (error) {
        return {
          ok: false,
          stage: "download",
          reason: error instanceof LayerDownloadError ? error.reason : "decompress_failed",
          detail: `Could not download the ${component} layer archive.`,
        };
      }
      if (tar.length !== spec.tarSize || sha256Hex(tar) !== spec.tarSha256) {
        return { ok: false, stage: "verify", reason: "tar_hash_mismatch", detail: `The ${component} layer tar failed its SHA-256 check.` };
      }
    }
    tars.set(component, tar);
  }

  let mediaTar: Buffer | null = null;
  if (release.media) {
    mediaTar = readCachedMediaTar(options.layersRootDir, release.media.tarSha256);
    if (mediaTar) {
      staged.mediaCacheHit = true;
      options.onApplierEvent?.({ kind: "media_cache_hit" });
    } else {
      try {
        const mediaBytes = await downloadVerified(release.media);
        mediaTar = zstdDecompress(mediaBytes, { maxOutputBytes: Math.min(release.media.tarSize, maxTarBytes) });
      } catch (error) {
        return {
          ok: false,
          stage: "download",
          reason: error instanceof LayerDownloadError ? error.reason : "decompress_failed",
          detail: "Could not download the layer media archive.",
        };
      }
      if (mediaTar.length !== release.media.tarSize || sha256Hex(mediaTar) !== release.media.tarSha256) {
        return { ok: false, stage: "verify", reason: "media_hash_mismatch", detail: "The layer media tar failed its SHA-256 check." };
      }
    }
  }
  staged.downloadBytes = transferred;

  // 4. Verify each component's signed layer.json and every file SHA-256 IN MEMORY
  //    before writing extracted files once cleanly into the staging directory
  //    (prevents disk churn and Windows Defender scan locks on corrupt inputs).
  const runtimeEnv: LayerRuntimeEnv = { ...options.runtimeEnv, requireShellCompatHashes: true };
  for (const component of components) {
    const spec = component === "desktop" ? release.components.desktop! : release.components.brain!;
    const tar = tars.get(component)!;
    const store = stores.get(component)!;
    const storeState = store.readState();
    let tarEntries;
    let mediaEntries: ReturnType<typeof parseTarArchive> = [];
    try {
      tarEntries = parseTarArchive(tar, tarLimits);
      if (component === "desktop" && mediaTar) {
        mediaEntries = parseTarArchive(mediaTar, tarLimits);
      }
    } catch (error) {
      return {
        ok: false,
        stage: "verify",
        reason: error instanceof TarRefusedError ? error.reason : "corrupt_archive",
        detail: `The ${component} layer archive was refused.`,
      };
    }
    const manifestEntry = tarEntries.find((entry) => entry.type === "file" && entry.path === LAYER_MANIFEST_FILENAME);
    const sigEntry = tarEntries.find((entry) => entry.type === "file" && entry.path === LAYER_SIGNATURE_FILENAME);
    const manifestBytes = manifestEntry ? tar.subarray(manifestEntry.dataOffset, manifestEntry.dataOffset + manifestEntry.size) : null;
    const layerSignatureBytes = sigEntry ? tar.subarray(sigEntry.dataOffset, sigEntry.dataOffset + sigEntry.size) : null;
    if (!manifestBytes || !layerSignatureBytes) {
      return { ok: false, stage: "verify", reason: "manifest_missing", detail: `The ${component} layer has no signed layer.json.` };
    }
    const manifestCheck = parseAndVerifyLayerManifest({
      manifestBytes: Buffer.from(manifestBytes),
      signatureBytes: Buffer.from(layerSignatureBytes),
      keySet: options.keySet,
      runtimeEnv,
      expectedComponent: component,
      storedFloor: storeState.floor,
      newestAcceptedMinSeq: storeState.newestAcceptedMinSeq,
      revokedIds: Object.keys(storeState.quarantined),
      onEvent: options.onLayerEvent,
    });
    if (!manifestCheck.ok) {
      return { ok: false, stage: "verify", reason: manifestCheck.reason, detail: manifestCheck.detail };
    }
    if (manifestCheck.manifest.id !== spec.layerId || manifestCheck.manifest.version !== release.version) {
      return { ok: false, stage: "verify", reason: "layer_release_mismatch", detail: `The ${component} layer does not match its release.` };
    }
    // Check in-memory file set against the signed manifest before writing a single byte to disk.
    const inMemoryFiles = new Map<string, Buffer>();
    const lowerSeen = new Set<string>();
    const addSourceEntries = (sourceTar: Buffer, entries: ReturnType<typeof parseTarArchive>): string | null => {
      for (const entry of entries) {
        if (entry.type !== "file") continue;
        if (entry.path === LAYER_MANIFEST_FILENAME || entry.path === LAYER_SIGNATURE_FILENAME) continue;
        const lowerKey = entry.path.toLowerCase();
        if (lowerSeen.has(lowerKey)) return "duplicate_entry";
        lowerSeen.add(lowerKey);
        inMemoryFiles.set(entry.path, sourceTar.subarray(entry.dataOffset, entry.dataOffset + entry.size));
      }
      return null;
    };
    const dupErr = addSourceEntries(tar, tarEntries) ?? (mediaTar ? addSourceEntries(mediaTar, mediaEntries) : null);
    if (dupErr) {
      return { ok: false, stage: "verify", reason: dupErr, detail: `The ${component} layer archive has overlapping paths.` };
    }
    const memCheck = verifyInMemoryLayerFiles({
      manifest: manifestCheck.manifest,
      files: inMemoryFiles,
      rejectUndeclaredFiles: true,
      onEvent: options.onLayerEvent,
    });
    if (!memCheck.ok) {
      return { ok: false, stage: "verify", reason: memCheck.reason, detail: memCheck.detail };
    }

    let extractError: unknown = null;
    const result = store.stage({
      manifestBytes: Buffer.from(manifestBytes),
      signatureBytes: Buffer.from(layerSignatureBytes),
      keySet: options.keySet,
      runtimeEnv,
      files: (stagingDir) => {
        try {
          const seen = new Set<string>();
          const skip = (relPath: string) => relPath === LAYER_MANIFEST_FILENAME || relPath === LAYER_SIGNATURE_FILENAME;
          writeTarEntriesToDirectory(tar, tarEntries, stagingDir, { existingPaths: seen, skip });
          if (component === "desktop" && mediaTar) {
            writeTarEntriesToDirectory(mediaTar, mediaEntries, stagingDir, { existingPaths: seen, skip });
          }
        } catch (error) {
          extractError = error;
          throw error;
        }
      },
    });
    if (!result.ok) {
      const reason = extractError instanceof TarRefusedError ? extractError.reason : result.reason;
      const stage = reason === "stage_failed" || reason === "file_lock_busy" || reason === "io_error" ? "stage" : "verify";
      return { ok: false, stage, reason, detail: `The ${component} layer failed verification.` };
    }
    if (result.layerId !== spec.layerId) {
      return { ok: false, stage: "verify", reason: "layer_release_mismatch", detail: `The ${component} layer does not match its release.` };
    }
  }

  // 5. Keep the uncompressed tars as the next release's patch base (1 per component).
  for (const [component, tar] of tars) {
    try {
      writeCachedBaseTar(options.layersRootDir, component, tar);
    } catch {
      // A missing base only costs a full download next time.
      options.onApplierEvent?.({ kind: "cache_write_failed", what: "base_tar" });
    }
  }
  if (release.media && mediaTar && !staged.mediaCacheHit) {
    try {
      writeCachedMediaTar(options.layersRootDir, release.media.tarSha256, mediaTar);
    } catch {
      // Re-downloaded next time.
      options.onApplierEvent?.({ kind: "cache_write_failed", what: "media" });
    }
  }
  return { ok: true, staged };
}

/**
 * Activates staged layers. Both are fully re-verified first, so a failure
 * leaves the active layers untouched; Brain activates before Desktop.
 */
export function activateStagedLayerRelease(options: {
  layersRootDir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  desktopLayerId: string | null;
  brainLayerId: string | null;
  onLayerEvent?: LayerEventSink;
}): { ok: true } | { ok: false; component: LayerComponent; reason: string; detail: string } {
  const runtimeEnv: LayerRuntimeEnv = { ...options.runtimeEnv, requireShellCompatHashes: true };
  const plan: Array<{ component: LayerComponent; layerId: string; store: LayerStore }> = [];
  if (options.brainLayerId) {
    plan.push({ component: "brain", layerId: options.brainLayerId, store: createLayerStore({ layersRootDir: options.layersRootDir, component: "brain", onEvent: options.onLayerEvent }) });
  }
  if (options.desktopLayerId) {
    plan.push({ component: "desktop", layerId: options.desktopLayerId, store: createLayerStore({ layersRootDir: options.layersRootDir, component: "desktop", onEvent: options.onLayerEvent }) });
  }
  if (plan.length === 0) return { ok: false, component: "desktop", reason: "nothing_staged", detail: "No staged layer to activate." };
  for (const step of plan) {
    const check = step.store.resolveLayerById(step.layerId, {
      keySet: options.keySet,
      runtimeEnv,
      verifyAllFiles: true,
      rejectUndeclaredFiles: true,
    });
    if (check.kind !== "layer") {
      return { ok: false, component: step.component, reason: check.reason, detail: `Staged ${step.component} layer did not verify.` };
    }
  }
  // Two state files, one release: capture both, and undo the first activation
  // when the second fails, so a release never half-applies.
  const before = plan.map((step) => {
    const state = step.store.readState();
    return {
      step,
      previous: { current: state.current, previousGood: [...state.previousGood], ...(state.activated ? { activated: state.activated } : {}) },
    };
  });
  const done: typeof before = [];
  for (const entry of before) {
    let failure: { reason: string; detail: string } | null = null;
    try {
      const activated = entry.step.store.activate(entry.step.layerId, { keySet: options.keySet, runtimeEnv });
      if (!activated.ok) failure = { reason: activated.reason, detail: activated.detail };
    } catch (error) {
      failure = { reason: "stage_failed", detail: error instanceof Error ? error.message : String(error) };
    }
    if (failure) {
      // Undo the earlier components, and rewrite the failing one too: a write
      // that failed half-way (backup written, primary not) must not leave its
      // store unreadable for the next apply.
      for (const undo of [entry, ...done.reverse()]) {
        try {
          undo.step.store.restoreActivation(undo.previous);
        } catch {
          // Reported below: the caller treats the apply as failed either way.
          failure = { reason: "rollback_failed", detail: failure.detail };
        }
      }
      return { ok: false, component: entry.step.component, reason: failure.reason, detail: failure.detail };
    }
    done.push(entry);
  }
  for (const step of plan) {
    try {
      step.store.gc();
    } catch {
      // Best-effort retention; never blocks the apply.
    }
  }
  return { ok: true };
}

/**
 * Quarantines every non-quarantined layer (current or previousGood) whose id or
 * signed version matches a remote revocation, so the next start boots the
 * newest remaining good layer or the built-in. Idempotent: Traffic Cop keeps
 * answering `410` until the app relaunches, and a repeated call must never
 * walk down `previousGood` quarantining layers that were not revoked.
 */
export function quarantineRevokedLayers(options: {
  layersRootDir: string;
  components: readonly LayerComponent[];
  revoked: { version: string | null; layerId: string | null };
  reason: string;
  onLayerEvent?: LayerEventSink;
}): Array<{ component: LayerComponent; layerId: string; nextCurrent: string | null }> {
  const results: Array<{ component: LayerComponent; layerId: string; nextCurrent: string | null }> = [];
  for (const component of options.components) {
    const store = createLayerStore({ layersRootDir: options.layersRootDir, component, onEvent: options.onLayerEvent });
    const state = store.readState();
    const candidates = [state.current, ...state.previousGood].filter(
      (id): id is string => Boolean(id) && !state.quarantined[id as string],
    );
    for (const layerId of [...new Set(candidates)]) {
      const matchesId = options.revoked.layerId != null && options.revoked.layerId === layerId;
      const version = options.revoked.version ? readLayerVersion(store.layerDirFor(layerId)) : null;
      const matchesVersion = version != null && compareLayerSemver(version, options.revoked.version!) === 0;
      if (!matchesId && !matchesVersion) continue;
      const next = store.quarantine(layerId, options.reason);
      results.push({ component, layerId, nextCurrent: next.current });
    }
  }
  return results;
}

/** The `version` a staged layer's `layer.json` names (only used to match a revocation). */
function readLayerVersion(layerDir: string): string | null {
  try {
    const bytes = fs.readFileSync(path.join(layerDir, LAYER_MANIFEST_FILENAME));
    if (bytes.length > MAX_RELEASE_BYTES) return null;
    return str(asRecord(JSON.parse(bytes.toString("utf8")) as unknown)?.version, 64);
  } catch {
    return null;
  }
}
