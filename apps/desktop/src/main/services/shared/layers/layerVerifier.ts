import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { pathIsWithinRoot, samePathOnPlatform } from "../../../../shared/pathContainment";
import { isWindowsTransientLockError, retryWindowsSyncLock } from "./layerFileIo";
import {
  LAYER_MANIFEST_FILENAME,
  LAYER_MANIFEST_SCHEMA_VERSION,
  LAYER_SIGNATURE_FILENAME,
  type LayerComponent,
  type LayerDirectoryVerifyResult,
  type LayerEventSink,
  type LayerFileEntry,
  type LayerManifest,
  type LayerManifestVerifyResult,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
  type LayerShellCompat,
  type LayerVerificationFailureReason,
  type VerifiedLayerReader,
} from "./types";

/**
 * Pure Node built-ins signed layer verifier and TOCTOU-free verified reader.
 *
 * Security invariants:
 * 1. Signature verification runs strictly over the raw `layer.json` bytes —
 *    never re-serialized or re-canonicalized JSON.
 * 2. Fails closed whenever no valid Ed25519 public keys are configured.
 * 3. Supports dual-key rotation (`active` + `next` + optional `keys` map).
 * 4. Enforces monotonic sequence anti-downgrade floor:
 *    `effectiveFloor = max(bakedFloor, storedFloor, newestAcceptedMinSeq)`.
 * 5. Enforces `shellCompat` (`minShellVersion`, `shellNativeHash`, `abiHash`,
 *    and strictly `layer.version > shellVersion`).
 * 6. `openVerifiedReader` refuses path traversal and symlinks (`lstat` +
 *    `O_NOFOLLOW` + `fstat` inode match), verifies SHA-256 on the in-memory
 *    `Buffer`, and returns that exact `Buffer` (eliminating TOCTOU).
 */

const VALID_COMPONENTS = new Set<LayerComponent>(["desktop", "brain", "skills"]);
const SAFE_LAYER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 256;
const ED25519_SIGNATURE_LENGTH = 64;

export class LayerVerificationError extends Error {
  readonly reason: LayerVerificationFailureReason;

  constructor(reason: LayerVerificationFailureReason, message: string) {
    super(message);
    this.name = "LayerVerificationError";
    this.reason = reason;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSemverInput(version: string): string {
  return version.trim().replace(/^v/i, "");
}

type ParsedSemver = {
  core: [number, number, number];
  prerelease: string[];
};

function parseSemver(version: string): ParsedSemver | null {
  const withoutBuild = normalizeSemverInput(version).split("+")[0] ?? "";
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(withoutBuild);
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((part) => part.length === 0)) return null;
  return { core: [major, minor, patch], prerelease };
}

/**
 * Pure semver comparator matching standard SemVer 2.0.0 precedence.
 * Returns `< 0`, `0`, or `> 0`, or `null` if either string is not valid semver.
 */
export function compareLayerSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const aPart = a.prerelease[i];
    const bPart = b.prerelease[i];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNum = /^\d+$/.test(aPart);
    const bNum = /^\d+$/.test(bPart);
    if (aNum && bNum) return Number(aPart) - Number(bPart);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

/**
 * Parses an Ed25519 SPKI public key from PEM or raw base64 DER.
 * Returns null for empty, malformed, or non-Ed25519 keys.
 */
export function parseEd25519PublicKey(raw: string | null | undefined): crypto.KeyObject | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  try {
    const keyObj = trimmed.includes("-----BEGIN")
      ? crypto.createPublicKey(trimmed)
      : crypto.createPublicKey({
        key: Buffer.from(trimmed, "base64"),
        format: "der",
        type: "spki",
      });
    if (keyObj.type !== "public" || keyObj.asymmetricKeyType !== "ed25519") {
      return null;
    }
    return keyObj;
  } catch {
    return null;
  }
}

/** Build the resolved map of `keyId -> Ed25519 KeyObject` from a key set. */
export function resolveConfiguredPublicKeys(keySet: LayerPublicKeySet | null | undefined): Map<string, crypto.KeyObject> {
  const resolved = new Map<string, crypto.KeyObject>();
  if (!keySet) return resolved;

  const add = (keyId: string | null | undefined, raw: string | null | undefined): void => {
    const normalizedId = nonEmptyString(keyId);
    if (!normalizedId || !SAFE_KEY_ID_RE.test(normalizedId)) return;
    const keyObj = parseEd25519PublicKey(raw);
    if (keyObj) resolved.set(normalizedId, keyObj);
  };

  if (keySet.keys) {
    for (const [id, raw] of Object.entries(keySet.keys)) {
      add(id, raw);
    }
  }
  add(keySet.activeKeyId ?? "active", keySet.active);
  add(keySet.nextKeyId ?? "next", keySet.next);
  return resolved;
}

/** True iff at least one valid Ed25519 SPKI public key is configured. */
export function hasConfiguredPublicKeys(keySet: LayerPublicKeySet | null | undefined): boolean {
  return resolveConfiguredPublicKeys(keySet).size > 0;
}

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const WINDOWS_ILLEGAL_CHAR_RE = /[<>"|?*\x01-\x1f]/;

/**
 * Normalizes and validates a layer-relative file path.
 * Refuses absolute paths, backslashes, NUL/control bytes, NTFS-illegal chars,
 * Windows drive prefixes / alternate data streams (`:`), reserved Windows
 * device names, trailing dots/spaces, `.` and `..`.
 */
export function normalizeSafeLayerRelativePath(relPath: string): string | null {
  if (typeof relPath !== "string" || relPath.length === 0) return null;
  if (
    relPath.includes("\0")
    || relPath.includes("\\")
    || relPath.includes(":")
    || WINDOWS_ILLEGAL_CHAR_RE.test(relPath)
  ) {
    return null;
  }
  if (relPath.startsWith("/")) return null;
  const segments = relPath.split("/");
  if (
    segments.some((seg) =>
      seg.length === 0
      || seg === "."
      || seg === ".."
      || WINDOWS_RESERVED_SEGMENT_RE.test(seg)
      || /[ .]$/.test(seg))
  ) {
    return null;
  }
  return segments.join("/");
}

/**
 * Maps a path that built-in code finds next to its own entry (`__dirname`
 * relative, such as `ptyHostWorker.cjs` or `../renderer/index.html`) to the
 * manifest path that a signed layer declares for it.
 *
 * A desktop layer keeps the asar layout (entry `dist/main/main.cjs`, workers
 * at `dist/main/<worker>.cjs`); a brain layer keeps its workers at the root
 * beside `cli.cjs`. This tries the entry's directory first and then the layer
 * root. It returns null when the result leaves the layer root, is not a safe
 * relative path, or is not declared in the signed manifest.
 */
export function resolveLayerEntryRelativePath(
  reader: { readonly manifest: { readonly entry?: string }; hasFile: (relPath: string) => boolean },
  relPath: string,
): string | null {
  if (typeof relPath !== "string" || relPath.length === 0) return null;
  if (relPath.includes("\0") || relPath.includes("\\")) return null;
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) return null;
  const entry = typeof reader.manifest.entry === "string"
    ? normalizeSafeLayerRelativePath(reader.manifest.entry)
    : null;
  const entryDir = entry ? path.posix.dirname(entry) : ".";
  const candidates = [
    entryDir === "." ? null : normalizeSafeLayerRelativePath(path.posix.normalize(path.posix.join(entryDir, relPath))),
    normalizeSafeLayerRelativePath(relPath),
  ];
  for (const candidate of candidates) {
    if (candidate && reader.hasFile(candidate)) return candidate;
  }
  return null;
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Verifies a detached Ed25519 signature over EXACT raw bytes (never
 * re-canonicalized) with the baked key selected by `keyId`. Used for signed
 * envelopes other than `layer.json` (e.g. `layer-release.json`). Fails closed
 * when no key is configured or `keyId` is unknown.
 */
export function verifyDetachedEd25519Signature(input: {
  bytes: Buffer;
  signatureBytes: Buffer;
  keyId: string;
  keySet: LayerPublicKeySet | null | undefined;
}): { ok: true } | { ok: false; reason: "no_keys_configured" | "unknown_key_id" | "invalid_signature" } {
  const keys = resolveConfiguredPublicKeys(input.keySet);
  if (keys.size === 0) return { ok: false, reason: "no_keys_configured" };
  const pubKey = keys.get(input.keyId);
  if (!pubKey) return { ok: false, reason: "unknown_key_id" };
  const rawSig = decodeSignatureBytes(input.signatureBytes);
  if (!rawSig) return { ok: false, reason: "invalid_signature" };
  try {
    return crypto.verify(null, input.bytes, pubKey, rawSig) ? { ok: true } : { ok: false, reason: "invalid_signature" };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
}

function decodeSignatureBytes(signatureBytes: Buffer): Buffer | null {
  if (signatureBytes.length === ED25519_SIGNATURE_LENGTH) {
    return signatureBytes;
  }
  if (signatureBytes.length > MAX_SIGNATURE_BYTES || signatureBytes.length === 0) {
    return null;
  }
  const text = signatureBytes.toString("utf8").trim();
  if (!text) return null;
  // Support base64-encoded (88 chars) or hex-encoded (128 chars) detached signature files.
  if (/^[0-9a-fA-F]{128}$/.test(text)) {
    const decoded = Buffer.from(text, "hex");
    return decoded.length === ED25519_SIGNATURE_LENGTH ? decoded : null;
  }
  if (/^[A-Za-z0-9+/=]{80,96}$/.test(text)) {
    const decoded = Buffer.from(text, "base64");
    return decoded.length === ED25519_SIGNATURE_LENGTH ? decoded : null;
  }
  return null;
}

const RESERVED_LAYER_IDS = new Set([
  "staging",
  "state.json",
  "state.json.lkg",
  "state.lock",
  "launch-marker.json",
]);

function formatPrimitiveForDiagnostic(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return typeof value;
}

function parseManifestObject(rawBytes: Buffer): { ok: true; manifest: LayerManifest } | { ok: false; detail: string } {
  if (rawBytes.length === 0 || rawBytes.length > MAX_MANIFEST_BYTES) {
    return { ok: false, detail: "Layer manifest is empty or exceeds size limit." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    return { ok: false, detail: "Layer manifest is not valid JSON." };
  }
  if (!isPlainObject(parsed)) return { ok: false, detail: "Layer manifest must be a JSON object." };
  if (parsed.schema !== LAYER_MANIFEST_SCHEMA_VERSION) {
    return { ok: false, detail: `Unsupported layer manifest schema: ${formatPrimitiveForDiagnostic(parsed.schema)}.` };
  }
  const component = parsed.component as LayerComponent;
  if (!VALID_COMPONENTS.has(component)) {
    return { ok: false, detail: `Invalid layer component: ${formatPrimitiveForDiagnostic(parsed.component)}.` };
  }
  const id = nonEmptyString(parsed.id);
  if (!id || !SAFE_LAYER_ID_RE.test(id) || RESERVED_LAYER_IDS.has(id.toLowerCase())) {
    return { ok: false, detail: "Layer manifest has an invalid id." };
  }
  const version = nonEmptyString(parsed.version);
  if (!version || !parseSemver(version)) {
    return { ok: false, detail: "Layer manifest has an invalid semver version." };
  }
  if (typeof parsed.seq !== "number" || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1) {
    return { ok: false, detail: "Layer manifest seq must be a positive integer." };
  }
  let minSeq: number | undefined;
  if (parsed.minSeq !== undefined && parsed.minSeq !== null) {
    if (typeof parsed.minSeq !== "number" || !Number.isSafeInteger(parsed.minSeq) || parsed.minSeq < 0) {
      return { ok: false, detail: "Layer manifest minSeq must be a non-negative integer." };
    }
    if (parsed.minSeq > parsed.seq) {
      return { ok: false, detail: "Layer manifest minSeq cannot exceed seq." };
    }
    minSeq = parsed.minSeq;
  }
  const keyId = nonEmptyString(parsed.keyId);
  if (!keyId || !SAFE_KEY_ID_RE.test(keyId)) {
    return { ok: false, detail: "Layer manifest has an invalid keyId." };
  }
  let entry: string | undefined;
  if (parsed.entry !== undefined && parsed.entry !== null) {
    if (typeof parsed.entry !== "string") {
      return { ok: false, detail: "Layer manifest entry must be a string." };
    }
    const normalizedEntry = normalizeSafeLayerRelativePath(parsed.entry);
    if (!normalizedEntry) {
      return { ok: false, detail: "Layer manifest entry contains an unsafe relative path." };
    }
    entry = normalizedEntry;
  }
  if (!isPlainObject(parsed.shellCompat)) {
    return { ok: false, detail: "Layer manifest is missing shellCompat." };
  }
  const minShellVersion = nonEmptyString(parsed.shellCompat.minShellVersion);
  if (!minShellVersion || !parseSemver(minShellVersion)) {
    return { ok: false, detail: "Layer manifest shellCompat.minShellVersion must be valid semver." };
  }
  let maxShellVersion: string | undefined;
  if (parsed.shellCompat.maxShellVersion !== undefined && parsed.shellCompat.maxShellVersion !== null) {
    const parsedMax = nonEmptyString(parsed.shellCompat.maxShellVersion);
    if (!parsedMax || !parseSemver(parsedMax)) {
      return { ok: false, detail: "Layer manifest shellCompat.maxShellVersion must be valid semver." };
    }
    maxShellVersion = parsedMax;
  }
  const shellNativeHash = nonEmptyString(parsed.shellCompat.shellNativeHash) ?? undefined;
  const abiHash = nonEmptyString(parsed.shellCompat.abiHash) ?? undefined;
  const shellCompat: LayerShellCompat = {
    minShellVersion,
    ...(maxShellVersion ? { maxShellVersion } : {}),
    ...(shellNativeHash ? { shellNativeHash } : {}),
    ...(abiHash ? { abiHash } : {}),
  };

  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    return { ok: false, detail: "Layer manifest must list at least one file." };
  }
  const seenPaths = new Set<string>();
  const files: LayerFileEntry[] = [];
  for (const rawFile of parsed.files) {
    if (!isPlainObject(rawFile)) {
      return { ok: false, detail: "Layer manifest file entry must be an object." };
    }
    const normalizedPath = typeof rawFile.path === "string"
      ? normalizeSafeLayerRelativePath(rawFile.path)
      : null;
    if (!normalizedPath) {
      return { ok: false, detail: "Layer manifest contains an unsafe or invalid file path." };
    }
    if (seenPaths.has(normalizedPath)) {
      return { ok: false, detail: `Layer manifest contains duplicate file path: ${normalizedPath}.` };
    }
    seenPaths.add(normalizedPath);
    const sha256 = typeof rawFile.sha256 === "string" ? rawFile.sha256.trim().toLowerCase() : "";
    if (!SHA256_HEX_RE.test(sha256)) {
      return { ok: false, detail: `Layer manifest file ${normalizedPath} has an invalid sha256.` };
    }
    let size: number | undefined;
    if (rawFile.size !== undefined && rawFile.size !== null) {
      if (typeof rawFile.size !== "number" || !Number.isSafeInteger(rawFile.size) || rawFile.size < 0) {
        return { ok: false, detail: `Layer manifest file ${normalizedPath} has an invalid size.` };
      }
      size = rawFile.size;
    }
    files.push({ path: normalizedPath, sha256, ...(size !== undefined ? { size } : {}) });
  }
  if (entry && !seenPaths.has(entry)) {
    return { ok: false, detail: `Layer manifest entry ${entry} is not listed in files[].` };
  }

  return {
    ok: true,
    manifest: {
      schema: LAYER_MANIFEST_SCHEMA_VERSION,
      component,
      id,
      version,
      seq: parsed.seq,
      ...(minSeq !== undefined ? { minSeq } : {}),
      keyId,
      ...(entry ? { entry } : {}),
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {}),
      shellCompat,
      files,
    },
  };
}

export type VerifyLayerManifestInput = {
  manifestBytes: Buffer;
  signatureBytes: Buffer;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  expectedComponent?: LayerComponent;
  storedFloor?: number;
  newestAcceptedMinSeq?: number;
  revokedIds?: ReadonlySet<string> | readonly string[];
  onEvent?: LayerEventSink;
};

/**
 * Verifies a signed layer manifest over its EXACT raw bytes (Ed25519), enforces
 * key availability (fail-closed), dual-key rotation, monotonic anti-downgrade
 * floor, revocation, and `shellCompat` invariants.
 */
export function parseAndVerifyLayerManifest(input: VerifyLayerManifestInput): LayerManifestVerifyResult {
  const keys = resolveConfiguredPublicKeys(input.keySet);
  const componentForEvents: LayerComponent = input.expectedComponent ?? "desktop";
  if (keys.size === 0) {
    return {
      ok: false,
      reason: "no_keys_configured",
      detail: "No valid Ed25519 layer signing public keys are configured (fail-closed).",
    };
  }

  const parsed = parseManifestObject(input.manifestBytes);
  if (!parsed.ok) {
    input.onEvent?.({
      kind: "verification_failed",
      component: componentForEvents,
      reason: "invalid_manifest",
      detail: parsed.detail,
    });
    return { ok: false, reason: "invalid_manifest", detail: parsed.detail };
  }
  const { manifest } = parsed;

  if (input.expectedComponent && manifest.component !== input.expectedComponent) {
    input.onEvent?.({
      kind: "verification_failed",
      component: input.expectedComponent,
      layerId: manifest.id,
      reason: "component_mismatch",
    });
    return {
      ok: false,
      reason: "component_mismatch",
      detail: `Layer manifest component "${manifest.component}" does not match expected "${input.expectedComponent}".`,
    };
  }

  const pubKey = keys.get(manifest.keyId);
  if (!pubKey) {
    input.onEvent?.({
      kind: "signature_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "unknown_key_id",
    });
    return {
      ok: false,
      reason: "unknown_key_id",
      detail: `Unknown layer signing keyId "${manifest.keyId}".`,
    };
  }

  const rawSig = decodeSignatureBytes(input.signatureBytes);
  if (!rawSig) {
    input.onEvent?.({
      kind: "signature_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "invalid_signature",
    });
    return { ok: false, reason: "invalid_signature", detail: "Detached Ed25519 signature has invalid format." };
  }

  // Verify Ed25519 strictly against the raw manifest bytes — NEVER re-canonicalized.
  let sigValid = false;
  try {
    sigValid = crypto.verify(null, input.manifestBytes, pubKey, rawSig);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    input.onEvent?.({
      kind: "signature_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "invalid_signature",
    });
    return { ok: false, reason: "invalid_signature", detail: "Ed25519 signature verification failed." };
  }

  // Revocation check.
  const revokedSet = input.revokedIds instanceof Set
    ? input.revokedIds
    : new Set(input.revokedIds ?? []);
  if (revokedSet.has(manifest.id)) {
    input.onEvent?.({
      kind: "verification_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "revoked",
    });
    return { ok: false, reason: "revoked", detail: `Layer "${manifest.id}" is revoked or quarantined.` };
  }

  // Never execute a layer older than or equal to the built-in shell version!
  // Check this before the monotonic anti-downgrade floor: a full shell upgrade
  // raises both `shellVersion` and `bakedFloor`, so a previously active layer
  // from an older release is simply superseded by the newer shell and must
  // retire cleanly rather than failing with `seq_below_floor` on every boot.
  const layerVsShell = compareLayerSemver(manifest.version, input.runtimeEnv.shellVersion);
  if (layerVsShell !== null && layerVsShell <= 0) {
    return {
      ok: false,
      reason: "layer_not_newer_than_shell",
      detail: `Layer version ${manifest.version} is not newer than built-in shell ${input.runtimeEnv.shellVersion}.`,
    };
  }

  // Monotonic anti-downgrade floor: max(bakedFloor, storedFloor, newestAcceptedMinSeq).
  const bakedFloor = Math.max(0, Math.trunc(input.runtimeEnv.bakedFloor ?? 0));
  const storedFloor = Math.max(0, Math.trunc(input.storedFloor ?? 0));
  const acceptedMinSeq = Math.max(0, Math.trunc(input.newestAcceptedMinSeq ?? 0));
  const effectiveFloor = Math.max(bakedFloor, storedFloor, acceptedMinSeq);
  if (manifest.seq < effectiveFloor) {
    input.onEvent?.({
      kind: "verification_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "seq_below_floor",
    });
    return {
      ok: false,
      reason: "seq_below_floor",
      detail: `Layer seq ${manifest.seq} is below anti-downgrade floor ${effectiveFloor}.`,
    };
  }

  // Shell compatibility checks.
  const shellVsMin = compareLayerSemver(input.runtimeEnv.shellVersion, manifest.shellCompat.minShellVersion);
  if (shellVsMin === null || shellVsMin < 0) {
    input.onEvent?.({
      kind: "verification_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "shell_too_old",
    });
    return {
      ok: false,
      reason: "shell_too_old",
      detail: `Shell version ${input.runtimeEnv.shellVersion} is older than minShellVersion ${manifest.shellCompat.minShellVersion}.`,
    };
  }
  if (manifest.shellCompat.maxShellVersion) {
    const shellVsMax = compareLayerSemver(input.runtimeEnv.shellVersion, manifest.shellCompat.maxShellVersion);
    if (shellVsMax === null || shellVsMax > 0) {
      input.onEvent?.({
        kind: "verification_failed",
        component: manifest.component,
        layerId: manifest.id,
        reason: "shell_too_new",
      });
      return {
        ok: false,
        reason: "shell_too_new",
        detail: `Shell version ${input.runtimeEnv.shellVersion} exceeds maxShellVersion ${manifest.shellCompat.maxShellVersion}.`,
      };
    }
  }

  // Reject unparseable layer/shell semver that could not be compared above.
  if (layerVsShell === null) {
    input.onEvent?.({
      kind: "verification_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason: "layer_not_newer_than_shell",
    });
    return {
      ok: false,
      reason: "layer_not_newer_than_shell",
      detail: `Layer version ${manifest.version} is not newer than built-in shell ${input.runtimeEnv.shellVersion}.`,
    };
  }

  // A shell that knows its own native/ABI hashes (built-in `shell-compat.json`)
  // refuses any layer that does not pin both: an unpinned layer could run on a
  // shell whose native addons or preload contract it was never built against.
  if (input.runtimeEnv.requireShellCompatHashes && (!manifest.shellCompat.shellNativeHash || !manifest.shellCompat.abiHash)) {
    const reason = manifest.shellCompat.shellNativeHash ? "abi_hash_mismatch" : "shell_native_hash_mismatch";
    input.onEvent?.({
      kind: "verification_failed",
      component: manifest.component,
      layerId: manifest.id,
      reason,
    });
    return {
      ok: false,
      reason,
      detail: "Layer manifest does not pin shellCompat.shellNativeHash and shellCompat.abiHash.",
    };
  }

  if (manifest.shellCompat.shellNativeHash) {
    const actualNativeHash = nonEmptyString(input.runtimeEnv.shellNativeHash);
    if (!actualNativeHash || !constantTimeStringEqual(actualNativeHash, manifest.shellCompat.shellNativeHash)) {
      input.onEvent?.({
        kind: "verification_failed",
        component: manifest.component,
        layerId: manifest.id,
        reason: "shell_native_hash_mismatch",
      });
      return {
        ok: false,
        reason: "shell_native_hash_mismatch",
        detail: "Shell native hash does not match layer shellCompat.shellNativeHash.",
      };
    }
  }

  if (manifest.shellCompat.abiHash) {
    const actualAbiHash = nonEmptyString(input.runtimeEnv.abiHash);
    if (!actualAbiHash || !constantTimeStringEqual(actualAbiHash, manifest.shellCompat.abiHash)) {
      input.onEvent?.({
        kind: "verification_failed",
        component: manifest.component,
        layerId: manifest.id,
        reason: "abi_hash_mismatch",
      });
      return {
        ok: false,
        reason: "abi_hash_mismatch",
        detail: "Shell ABI hash does not match layer shellCompat.abiHash.",
      };
    }
  }

  const manifestSha256 = crypto.createHash("sha256").update(input.manifestBytes).digest("hex");
  return {
    ok: true,
    manifest,
    manifestSha256,
    effectiveFloor,
    keyId: manifest.keyId,
  };
}

export function isPathStrictlyUnderRoot(
  candidatePath: string,
  canonicalRoot: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    pathIsWithinRoot(canonicalRoot, candidatePath, platform)
    && !samePathOnPlatform(canonicalRoot, candidatePath, platform)
  );
}

export type VerifyInMemoryLayerFilesInput = {
  manifest: LayerManifest;
  files: ReadonlyMap<string, Buffer> | Record<string, Buffer>;
  rejectUndeclaredFiles?: boolean;
  onEvent?: LayerEventSink;
};

export type VerifyInMemoryLayerFilesResult =
  | { ok: true; files: Array<{ normalized: string; buf: Buffer }> }
  | { ok: false; reason: LayerVerificationFailureReason; detail: string };

/**
 * Verifies every file declared in a signed manifest against in-memory buffers
 * before touching disk (Defender-friendly staging: corrupt or mismatched inputs
 * are rejected without writing disposable files to NTFS).
 */
export function verifyInMemoryLayerFiles(
  input: VerifyInMemoryLayerFilesInput,
): VerifyInMemoryLayerFilesResult {
  const getBuffer = (normalized: string, rawPath: string): Buffer | undefined => {
    if (input.files instanceof Map) {
      return input.files.get(normalized) ?? input.files.get(rawPath);
    }
    const record = input.files as Record<string, Buffer>;
    return record[normalized] ?? record[rawPath];
  };
  const declaredPaths = new Set<string>();
  const verifiedFiles: Array<{ normalized: string; buf: Buffer }> = [];
  for (const entry of input.manifest.files) {
    const normalized = normalizeSafeLayerRelativePath(entry.path);
    if (!normalized) {
      return { ok: false, reason: "path_traversal_refused", detail: "Manifest contains unsafe file path." };
    }
    declaredPaths.add(normalized);
    const buf = getBuffer(normalized, entry.path);
    if (!Buffer.isBuffer(buf)) {
      return { ok: false, reason: "file_missing", detail: `Missing file buffer for ${normalized}.` };
    }
    if (entry.size !== undefined && buf.length !== entry.size) {
      input.onEvent?.({
        kind: "hash_mismatch",
        component: input.manifest.component,
        layerId: input.manifest.id,
        reason: "file_size_mismatch",
      });
      return {
        ok: false,
        reason: "file_size_mismatch",
        detail: `Layer file ${normalized} size ${buf.length} does not match manifest size ${entry.size}.`,
      };
    }
    const actualSha256 = crypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha256 !== entry.sha256) {
      input.onEvent?.({
        kind: "hash_mismatch",
        component: input.manifest.component,
        layerId: input.manifest.id,
        reason: "file_hash_mismatch",
      });
      return {
        ok: false,
        reason: "file_hash_mismatch",
        detail: `Layer file ${normalized} failed SHA-256 verification.`,
      };
    }
    verifiedFiles.push({ normalized, buf });
  }
  if (input.rejectUndeclaredFiles) {
    const suppliedKeys = input.files instanceof Map ? input.files.keys() : Object.keys(input.files);
    for (const key of suppliedKeys) {
      const normalized = normalizeSafeLayerRelativePath(key);
      if (!normalized || !declaredPaths.has(normalized)) {
        return {
          ok: false,
          reason: "undeclared_file_present",
          detail: `Undeclared file present in signed layer: ${key}`,
        };
      }
    }
  }
  return { ok: true, files: verifiedFiles };
}

/**
 * Walks every path segment beneath `rootDir` with `lstatSync` to guarantee no
 * symlink exists anywhere along the path, verifies root identity and canonical
 * containment beneath `rootDir`, then opens the target file with `O_NOFOLLOW`
 * and verifies `fstat` inode/device identity plus post-open ancestor/root
 * containment before reading and returning its Buffer.
 */
function readFileNoSymlinkNoToctou(
  rootDir: string,
  normalizedRelPath: string,
  maxBytes?: number,
): Buffer {
  let rootBeforeStat: fs.Stats;
  try {
    rootBeforeStat = retryWindowsSyncLock(() => fs.lstatSync(rootDir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new LayerVerificationError("file_missing", `Layer root directory is missing: ${normalizedRelPath}`);
    }
    if (isWindowsTransientLockError(error)) {
      throw new LayerVerificationError("file_lock_busy", `Layer root directory locked during stat: ${normalizedRelPath}`);
    }
    throw new LayerVerificationError("io_error", `Unable to stat layer root directory: ${normalizedRelPath}`);
  }
  if (rootBeforeStat.isSymbolicLink() || !rootBeforeStat.isDirectory()) {
    throw new LayerVerificationError("symlink_refused", `Layer root directory is not a real directory: ${normalizedRelPath}`);
  }

  const segments = normalizedRelPath.split("/");
  const ancestorStats: Array<{ path: string; stat: fs.Stats }> = [];
  let cursor = rootDir;
  let lastStat: fs.Stats | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = path.join(cursor, seg);
    let stat: fs.Stats;
    try {
      stat = retryWindowsSyncLock(() => fs.lstatSync(cursor));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        throw new LayerVerificationError("file_missing", `Layer file is missing: ${normalizedRelPath}`);
      }
      if (isWindowsTransientLockError(error)) {
        throw new LayerVerificationError("file_lock_busy", `Layer file locked during stat: ${normalizedRelPath}`);
      }
      throw new LayerVerificationError("io_error", `Unable to stat layer file: ${normalizedRelPath}`);
    }
    if (stat.isSymbolicLink()) {
      throw new LayerVerificationError("symlink_refused", `Symlink refused in layer path: ${normalizedRelPath}`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !stat.isDirectory()) {
      throw new LayerVerificationError("file_missing", `Expected directory component in layer path: ${normalizedRelPath}`);
    }
    if (isLast && !stat.isFile()) {
      throw new LayerVerificationError("file_missing", `Layer entry is not a regular file: ${normalizedRelPath}`);
    }
    if (!isLast) {
      ancestorStats.push({ path: cursor, stat });
    }
    lastStat = stat;
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = retryWindowsSyncLock(() => fs.openSync(cursor, openFlags));
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new LayerVerificationError("file_missing", `Opened layer file is not a regular file: ${normalizedRelPath}`);
    }
    // Honor Windows Quirk #15: compare `ino`, treating `dev === 0` on either side as unknown.
    if (lastStat) {
      if (lastStat.ino !== fdStat.ino) {
        throw new LayerVerificationError("symlink_refused", `Layer file changed during open: ${normalizedRelPath}`);
      }
      if (lastStat.dev !== 0 && fdStat.dev !== 0 && lastStat.dev !== fdStat.dev) {
        throw new LayerVerificationError("symlink_refused", `Layer file device changed during open: ${normalizedRelPath}`);
      }
    }
    // Post-open anchor check: confirm root and every traversed ancestor directory
    // still have the exact same non-symlink inode and canonical realpath remains
    // strictly inside `rootDir` (guards against concurrent ancestor swaps).
    const rootAfterStat = retryWindowsSyncLock(() => fs.lstatSync(rootDir));
    if (
      rootAfterStat.isSymbolicLink()
      || !rootAfterStat.isDirectory()
      || rootAfterStat.ino !== rootBeforeStat.ino
      || (rootBeforeStat.dev !== 0 && rootAfterStat.dev !== 0 && rootAfterStat.dev !== rootBeforeStat.dev)
    ) {
      throw new LayerVerificationError("symlink_refused", `Layer root directory changed during open: ${normalizedRelPath}`);
    }
    for (const ancestor of ancestorStats) {
      const after = retryWindowsSyncLock(() => fs.lstatSync(ancestor.path));
      if (
        after.isSymbolicLink()
        || !after.isDirectory()
        || after.ino !== ancestor.stat.ino
        || (ancestor.stat.dev !== 0 && after.dev !== 0 && after.dev !== ancestor.stat.dev)
      ) {
        throw new LayerVerificationError("symlink_refused", `Layer ancestor directory changed during open: ${normalizedRelPath}`);
      }
    }
    const resolvedRealPath = retryWindowsSyncLock(() => fs.realpathSync(cursor));
    if (!isPathStrictlyUnderRoot(resolvedRealPath, rootDir)) {
      throw new LayerVerificationError("path_traversal_refused", `Layer file escaped root boundary: ${normalizedRelPath}`);
    }
    if (typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 0) {
      if (fdStat.size > maxBytes) {
        throw new LayerVerificationError(
          "file_size_mismatch",
          `Layer file ${normalizedRelPath} exceeds maximum allowed size (${maxBytes} bytes).`,
        );
      }
      // Bounded descriptor read: allocate at most `maxBytes + 1` bytes so a
      // large or growing file can never consume unbounded memory before rejection.
      const limit = Math.trunc(maxBytes) + 1;
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkSize = Math.min(64 * 1024, Math.max(1, limit));
      while (total < limit) {
        const toRead = Math.min(chunkSize, limit - total);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = retryWindowsSyncLock(() => fs.readSync(fd!, buf, 0, toRead, null));
        if (bytesRead <= 0) break;
        chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
        total += bytesRead;
      }
      if (total > maxBytes) {
        throw new LayerVerificationError(
          "file_size_mismatch",
          `Layer file ${normalizedRelPath} grew past maximum allowed size (${maxBytes} bytes).`,
        );
      }
      return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    }
    return retryWindowsSyncLock(() => fs.readFileSync(fd!));
  } catch (error) {
    if (error instanceof LayerVerificationError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new LayerVerificationError("symlink_refused", `Symlink refused on open: ${normalizedRelPath}`);
    }
    if (code === "ENOENT") {
      throw new LayerVerificationError("file_missing", `Layer file is missing: ${normalizedRelPath}`);
    }
    if (isWindowsTransientLockError(error)) {
      throw new LayerVerificationError("file_lock_busy", `Layer file locked during read: ${normalizedRelPath}`);
    }
    throw new LayerVerificationError("io_error", `Unable to read layer file: ${normalizedRelPath}`);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Read-only fd cleanup.
      }
    }
  }
}

/**
 * Opens a TOCTOU-free verified reader for a layer directory and signed manifest.
 * Every `readFile(relPath)` reads into a single `Buffer`, checks SHA-256 against
 * the signed manifest, and returns that exact verified `Buffer`.
 */
export function openVerifiedReader(
  dir: string,
  manifest: LayerManifest,
  options: { onEvent?: LayerEventSink } = {},
): VerifiedLayerReader {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(dir);
  } catch {
    throw new LayerVerificationError("io_error", "Layer directory is not accessible.");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new LayerVerificationError("symlink_refused", "Layer root must be a real directory (not a symlink).");
  }
  const canonicalDir = fs.realpathSync(dir);

  const fileIndex = new Map<string, LayerFileEntry>();
  for (const entry of manifest.files) {
    const normalized = normalizeSafeLayerRelativePath(entry.path);
    if (!normalized) {
      throw new LayerVerificationError("path_traversal_refused", "Manifest contains an unsafe file path.");
    }
    fileIndex.set(normalized, { ...entry, path: normalized });
  }

  const readFile = (relPath: string): Buffer => {
    const normalized = normalizeSafeLayerRelativePath(relPath);
    if (!normalized) {
      throw new LayerVerificationError("path_traversal_refused", `Refused unsafe relative path: ${relPath}`);
    }
    const entry = fileIndex.get(normalized);
    if (!entry) {
      throw new LayerVerificationError("file_not_in_manifest", `File is not declared in signed layer manifest: ${normalized}`);
    }
    let buffer: Buffer;
    try {
      buffer = readFileNoSymlinkNoToctou(canonicalDir, normalized, entry.size);
    } catch (error) {
      if (error instanceof LayerVerificationError && error.reason === "file_size_mismatch") {
        options.onEvent?.({
          kind: "hash_mismatch",
          component: manifest.component,
          layerId: manifest.id,
          reason: "file_size_mismatch",
        });
      }
      throw error;
    }
    if (entry.size !== undefined && buffer.length !== entry.size) {
      options.onEvent?.({
        kind: "hash_mismatch",
        component: manifest.component,
        layerId: manifest.id,
        reason: "file_size_mismatch",
      });
      throw new LayerVerificationError(
        "file_size_mismatch",
        `Layer file ${normalized} size ${buffer.length} does not match manifest size ${entry.size}.`,
      );
    }
    const actualSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    if (!constantTimeStringEqual(actualSha256, entry.sha256)) {
      options.onEvent?.({
        kind: "hash_mismatch",
        component: manifest.component,
        layerId: manifest.id,
        reason: "file_hash_mismatch",
      });
      throw new LayerVerificationError(
        "file_hash_mismatch",
        `Layer file ${normalized} failed SHA-256 verification.`,
      );
    }
    return buffer;
  };

  return {
    dir: canonicalDir,
    manifest,
    hasFile(relPath: string): boolean {
      const normalized = normalizeSafeLayerRelativePath(relPath);
      return normalized !== null && fileIndex.has(normalized);
    },
    listFiles(): string[] {
      return [...fileIndex.keys()];
    },
    readFile,
    verifyAllFiles() {
      for (const relPath of fileIndex.keys()) {
        try {
          readFile(relPath);
        } catch (error) {
          if (error instanceof LayerVerificationError) {
            return { ok: false, reason: error.reason, detail: error.message, path: relPath };
          }
          return { ok: false, reason: "io_error", detail: "Unexpected error verifying layer file.", path: relPath };
        }
      }
      return { ok: true };
    },
  };
}

export type VerifyLayerDirectoryInput = {
  dir: string;
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
  expectedComponent?: LayerComponent;
  storedFloor?: number;
  newestAcceptedMinSeq?: number;
  revokedIds?: ReadonlySet<string> | readonly string[];
  verifyAllFiles?: boolean;
  /** When true, rejects any file or symlink inside `dir` not declared in `manifest.files[]` (plus `layer.json` & `layer.json.sig`). */
  rejectUndeclaredFiles?: boolean;
  onEvent?: LayerEventSink;
};

/**
 * Walks `canonicalDir` recursively without following symlinks and verifies that
 * every regular file is declared in `allowedRelPaths` (and no symlinks exist).
 */
function verifyNoUndeclaredFiles(
  canonicalDir: string,
  declaredPaths: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: "symlink_refused" | "undeclared_file_present" | "file_lock_busy" | "io_error"; detail: string } {
  const stack: Array<{ absDir: string; relPrefix: string }> = [{ absDir: canonicalDir, relPrefix: "" }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = retryWindowsSyncLock(() => fs.readdirSync(current.absDir, { withFileTypes: true }));
    } catch (error) {
      return {
        ok: false,
        reason: isWindowsTransientLockError(error) ? "file_lock_busy" : "io_error",
        detail: "Unable to scan layer directory for undeclared files.",
      };
    }
    for (const entry of entries) {
      const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(current.absDir, entry.name);
      let stat: fs.Stats;
      try {
        stat = retryWindowsSyncLock(() => fs.lstatSync(absPath));
      } catch (error) {
        return {
          ok: false,
          reason: isWindowsTransientLockError(error) ? "file_lock_busy" : "io_error",
          detail: `Unable to stat layer entry: ${relPath}`,
        };
      }
      if (stat.isSymbolicLink()) {
        return { ok: false, reason: "symlink_refused", detail: `Symlink refused in layer directory: ${relPath}` };
      }
      if (stat.isDirectory()) {
        stack.push({ absDir: absPath, relPrefix: relPath });
        continue;
      }
      if (!stat.isFile()) {
        return { ok: false, reason: "undeclared_file_present", detail: `Unsupported file type in layer directory: ${relPath}` };
      }
      if (relPath === LAYER_MANIFEST_FILENAME || relPath === LAYER_SIGNATURE_FILENAME) {
        continue;
      }
      if (!declaredPaths.has(relPath)) {
        return { ok: false, reason: "undeclared_file_present", detail: `Undeclared file present in signed layer: ${relPath}` };
      }
    }
  }
  return { ok: true };
}

/**
 * Verifies an on-disk layer directory (`layer.json` + `layer.json.sig`), refusing
 * symlinks, verifying the Ed25519 signature over raw manifest bytes, and returning
 * an opened TOCTOU-free `VerifiedLayerReader`.
 */
export function verifyLayerDirectory(input: VerifyLayerDirectoryInput): LayerDirectoryVerifyResult {
  if (!hasConfiguredPublicKeys(input.keySet)) {
    return {
      ok: false,
      reason: "no_keys_configured",
      detail: "No valid Ed25519 layer signing public keys are configured (fail-closed).",
    };
  }

  let rootStat: fs.Stats;
  try {
    rootStat = retryWindowsSyncLock(() => fs.lstatSync(input.dir));
  } catch (error) {
    if (isWindowsTransientLockError(error)) {
      return { ok: false, reason: "file_lock_busy", detail: "Layer directory is locked." };
    }
    return { ok: false, reason: "manifest_missing", detail: "Layer directory does not exist." };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, reason: "symlink_refused", detail: "Layer directory cannot be a symlink." };
  }
  let canonicalDir: string;
  try {
    canonicalDir = retryWindowsSyncLock(() => fs.realpathSync(input.dir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      reason: code === "ENOENT"
        ? "manifest_missing"
        : isWindowsTransientLockError(error)
          ? "file_lock_busy"
          : "io_error",
      detail: "Unable to resolve layer directory.",
    };
  }

  let manifestBytes: Buffer;
  try {
    manifestBytes = readFileNoSymlinkNoToctou(canonicalDir, LAYER_MANIFEST_FILENAME, MAX_MANIFEST_BYTES);
  } catch (error) {
    if (error instanceof LayerVerificationError) {
      return {
        ok: false,
        reason: error.reason === "file_missing"
          ? "manifest_missing"
          : error.reason === "file_size_mismatch"
            ? "invalid_manifest"
            : error.reason,
        detail: error.message,
      };
    }
    return { ok: false, reason: "manifest_missing", detail: "Unable to read layer.json." };
  }

  let signatureBytes: Buffer;
  try {
    signatureBytes = readFileNoSymlinkNoToctou(canonicalDir, LAYER_SIGNATURE_FILENAME, MAX_SIGNATURE_BYTES);
  } catch (error) {
    if (error instanceof LayerVerificationError) {
      return {
        ok: false,
        reason: error.reason === "file_missing"
          ? "signature_missing"
          : error.reason === "file_size_mismatch"
            ? "invalid_signature"
            : error.reason,
        detail: error.message,
      };
    }
    return { ok: false, reason: "signature_missing", detail: "Unable to read layer.json.sig." };
  }

  const verified = parseAndVerifyLayerManifest({
    manifestBytes,
    signatureBytes,
    keySet: input.keySet,
    runtimeEnv: input.runtimeEnv,
    expectedComponent: input.expectedComponent,
    storedFloor: input.storedFloor,
    newestAcceptedMinSeq: input.newestAcceptedMinSeq,
    revokedIds: input.revokedIds,
    onEvent: input.onEvent,
  });
  if (!verified.ok) return verified;

  let reader: VerifiedLayerReader;
  try {
    reader = openVerifiedReader(canonicalDir, verified.manifest, { onEvent: input.onEvent });
  } catch (error) {
    if (error instanceof LayerVerificationError) {
      return { ok: false, reason: error.reason, detail: error.message };
    }
    return { ok: false, reason: "io_error", detail: "Unable to open verified layer reader." };
  }

  if (input.verifyAllFiles) {
    const allOk = reader.verifyAllFiles();
    if (!allOk.ok) {
      return { ok: false, reason: allOk.reason, detail: allOk.detail };
    }
  }

  if (input.rejectUndeclaredFiles) {
    const declaredSet = new Set(reader.listFiles());
    const cleanTree = verifyNoUndeclaredFiles(canonicalDir, declaredSet);
    if (!cleanTree.ok) {
      input.onEvent?.({
        kind: "verification_failed",
        component: verified.manifest.component,
        layerId: verified.manifest.id,
        reason: cleanTree.reason,
      });
      return { ok: false, reason: cleanTree.reason, detail: cleanTree.detail };
    }
  }

  return {
    ok: true,
    dir: canonicalDir,
    manifest: verified.manifest,
    manifestSha256: verified.manifestSha256,
    effectiveFloor: verified.effectiveFloor,
    reader,
  };
}
