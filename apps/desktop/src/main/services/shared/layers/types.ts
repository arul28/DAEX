/**
 * App-agnostic types for DAEX's signed JS layer update SDK.
 *
 * Pure TypeScript types and constants — zero Electron or product-specific
 * imports so this module can be extracted cleanly into `@daex-dev/updater`.
 */

export const LAYER_MANIFEST_SCHEMA_VERSION = 1 as const;
export const LAYER_STATE_SCHEMA_VERSION = 1 as const;
export const LAYER_MARKER_SCHEMA_VERSION = 1 as const;
export const LAYER_MANIFEST_FILENAME = "layer.json";
export const LAYER_SIGNATURE_FILENAME = "layer.json.sig";
export const LAYER_STATE_FILENAME = "state.json";
export const LAYER_LAUNCH_MARKER_FILENAME = "launch-marker.json";
export const DEFAULT_LAYER_STRIKE_THRESHOLD = 2;
export const DEFAULT_LAYER_GC_KEEP = 2;

export type LayerComponent = "desktop" | "brain" | "skills";

export type LayerFileEntry = {
  /** Forward-slash relative path inside the layer directory (never leading `/` or `..`). */
  path: string;
  /** Lowercase 64-char hex SHA-256 digest of the file bytes. */
  sha256: string;
  /** Optional exact byte length checked before hashing. */
  size?: number;
};

export type LayerShellCompat = {
  /** Minimum built-in shell version required to execute this layer. */
  minShellVersion: string;
  /** Optional upper bound on built-in shell version. */
  maxShellVersion?: string;
  /** Optional native shell hash (Electron + native addons + preload contract). */
  shellNativeHash?: string;
  /** Optional ABI hash (Electron version, NODE_MODULE_VERSION, external lockfile). */
  abiHash?: string;
};

export type LayerManifest = {
  schema: typeof LAYER_MANIFEST_SCHEMA_VERSION;
  component: LayerComponent;
  /** Stable directory-safe identifier (e.g. `42-a1b2c3d4e5f6`). */
  id: string;
  /** Semver version represented by this layer (must be strictly > shellVersion). */
  version: string;
  /** Monotonic positive integer sequence number for anti-downgrade protection. */
  seq: number;
  /** Optional minimum acceptable sequence floor pushed by this signed manifest. */
  minSeq?: number;
  /** Key identifier selecting which baked-in Ed25519 public key signed this manifest. */
  keyId: string;
  /** Entry point relative path (e.g. `main.cjs`, `cli.cjs`), optional for skills layers. */
  entry?: string;
  /** Optional ISO-8601 build timestamp. */
  createdAt?: string;
  shellCompat: LayerShellCompat;
  files: LayerFileEntry[];
};

export type LayerPublicKeySet = {
  /** Active Ed25519 SPKI public key (PEM or base64 DER), or null/empty when unconfigured. */
  active?: string | null;
  /** Optional keyId for `active` (defaults to `"active"`). */
  activeKeyId?: string | null;
  /** Next Ed25519 SPKI public key for zero-downtime key rotation, or null/empty. */
  next?: string | null;
  /** Optional keyId for `next` (defaults to `"next"`). */
  nextKeyId?: string | null;
  /** Optional additional keyed Ed25519 SPKI public keys for rotation/tests. */
  keys?: Readonly<Record<string, string | null | undefined>>;
};

export type LayerRuntimeEnv = {
  /** Built-in immutable shell version (e.g. `app.getVersion()`). */
  shellVersion: string;
  /** Built-in shell native/external contract hash, if available. */
  shellNativeHash?: string | null;
  /** Built-in ABI hash (Electron, NODE_MODULE_VERSION, external deps), if available. */
  abiHash?: string | null;
  /** Baked-in monotonic sequence floor shipped inside the shell binary. */
  bakedFloor?: number;
  /**
   * True when the shell read its built-in `shell-compat.json`: every layer must
   * then pin both `shellCompat.shellNativeHash` and `shellCompat.abiHash`.
   */
  requireShellCompatHashes?: boolean;
};

export type LayerVerificationFailureReason =
  | "no_keys_configured"
  | "manifest_missing"
  | "signature_missing"
  | "symlink_refused"
  | "path_traversal_refused"
  | "unknown_key_id"
  | "invalid_signature"
  | "invalid_manifest"
  | "component_mismatch"
  | "revoked"
  | "seq_below_floor"
  | "shell_too_old"
  | "shell_too_new"
  | "layer_not_newer_than_shell"
  | "shell_native_hash_mismatch"
  | "abi_hash_mismatch"
  | "file_missing"
  | "file_not_in_manifest"
  | "file_size_mismatch"
  | "file_hash_mismatch"
  | "undeclared_file_present"
  | "store_corrupt"
  | "file_lock_busy"
  | "io_error";

export type LayerManifestVerifyResult =
  | {
    ok: true;
    manifest: LayerManifest;
    manifestSha256: string;
    effectiveFloor: number;
    keyId: string;
  }
  | {
    ok: false;
    reason: LayerVerificationFailureReason;
    detail: string;
  };

export type VerifiedLayerReader = {
  readonly dir: string;
  readonly manifest: LayerManifest;
  hasFile: (relPath: string) => boolean;
  listFiles: () => string[];
  /**
   * Reads `relPath` from disk into a Buffer, verifies its SHA-256 against the
   * signed manifest, and returns that exact verified Buffer (eliminates TOCTOU).
   * Rejects path traversal, unknown files, symlinks, and hash mismatches.
   */
  readFile: (relPath: string) => Buffer;
  /** Verifies every file listed in `manifest.files` exists and matches SHA-256. */
  verifyAllFiles: () => { ok: true } | { ok: false; reason: LayerVerificationFailureReason; detail: string; path?: string };
};

export type LayerDirectoryVerifyResult =
  | {
    ok: true;
    dir: string;
    manifest: LayerManifest;
    manifestSha256: string;
    effectiveFloor: number;
    reader: VerifiedLayerReader;
  }
  | {
    ok: false;
    reason: LayerVerificationFailureReason;
    detail: string;
  };

export type LayerStrikeRecord = {
  count: number;
  lastStrikeAtMs: number;
  lastReason: string;
  /** Launch identifier of the last recorded strike (prevents double-counting if marker persistence failed). */
  lastLaunchId?: string;
};

export type LayerQuarantineRecord = {
  quarantinedAtMs: number;
  reason: string;
  strikeCount: number;
  crashSignature?: string | null;
};

export type LayerState = {
  schema: typeof LAYER_STATE_SCHEMA_VERSION;
  component: LayerComponent;
  current: string | null;
  previousGood: string[];
  strikes: Record<string, LayerStrikeRecord>;
  /** Highest sequence number from a healthy layer (local fallback to previousGood >= floor stays allowed). */
  floor: number;
  /** Highest `minSeq` seen in any cryptographically verified manifest. */
  newestAcceptedMinSeq: number;
  quarantined: Record<string, LayerQuarantineRecord>;
  /** Map of native crash signature -> distinct layer IDs that hit it (for shell rollback escalation). */
  nativeCrashSignatures: Record<string, string[]>;
  updatedAtMs: number;
  /**
   * When `layerId` was last made current by `activate` (an applied update), as
   * opposed to when it was staged or the state file was last written. Absent
   * in state files written before this field existed.
   */
  activated?: { layerId: string; atMs: number };
};

export type LayerLaunchMarker = {
  schema: typeof LAYER_MARKER_SCHEMA_VERSION;
  /** Composite key: `${shellVersion}#${layerId ?? "builtin"}`. */
  key: string;
  layerId: string | null;
  shellVersion: string;
  effectiveVersion: string;
  startedAtMs: number;
  osBootTimeMs: number;
  pid: number;
  healthy: boolean;
  healthyAtMs: number | null;
  cleanQuit: boolean;
  /** Unique per-launch identifier used to deduplicate startup strike recording across relaunches. */
  launchId?: string;
  /** True once a strike for this launch was already persisted (prevents double-counting across relaunch). */
  strikeRecorded?: boolean;
};

export type LayerTelemetryEventKind =
  | "signature_failed"
  | "hash_mismatch"
  | "verification_failed"
  | "store_corrupt"
  | "layer_strike"
  | "layer_quarantined"
  | "layer_boot_fallback"
  | "shim_relaunch";

export type LayerTelemetryEvent = {
  kind: LayerTelemetryEventKind;
  component: LayerComponent;
  reason: string;
  layerId?: string | null;
  fallbackTarget?: "previous_good" | "builtin" | null;
  strikes?: number;
  detail?: string;
};

export type LayerEventSink = (event: LayerTelemetryEvent) => void;
