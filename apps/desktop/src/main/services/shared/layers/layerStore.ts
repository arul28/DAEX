import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  errorCodeOf,
  isWindowsTransientLockError,
  retryWindowsSyncLock,
  syncSleepMs,
  writeFileAtomicDurableSync,
  writeFileFsyncSync,
  type WindowsLockRetryOptions,
} from "./layerFileIo";
import { lockOwnerIsGone, ownProcessStartId } from "../lockFile";
import { processWide } from "../processWide";
import {
  hasConfiguredPublicKeys,
  parseAndVerifyLayerManifest,
  verifyInMemoryLayerFiles,
  verifyLayerDirectory,
} from "./layerVerifier";

export {
  isWindowsTransientLockError,
  retryWindowsSyncLock,
  writeFileAtomicDurableSync,
  type WindowsLockRetryOptions,
};
import {
  DEFAULT_LAYER_GC_KEEP,
  DEFAULT_LAYER_STRIKE_THRESHOLD,
  LAYER_MANIFEST_FILENAME,
  LAYER_SIGNATURE_FILENAME,
  LAYER_STATE_FILENAME,
  LAYER_STATE_SCHEMA_VERSION,
  type LayerComponent,
  type LayerEventSink,
  type LayerManifest,
  type LayerPublicKeySet,
  type LayerQuarantineRecord,
  type LayerRuntimeEnv,
  type LayerState,
  type LayerStrikeRecord,
  type LayerVerificationFailureReason,
  type VerifiedLayerReader,
} from "./types";

/**
 * Atomic on-disk store for signed JS/skills layers under `<adeHome>/layers/<component>/`.
 *
 * Node built-ins and the shared lock and file helpers only — zero Electron or
 * product-specific imports. Uses temp-write + fsync + atomic rename
 * with Windows transient file-lock retries (`EPERM`/`EACCES`/`EBUSY`) and `.lkg`
 * recovery so a crash or corrupt `state.json` fails closed to the built-in bundle.
 */

const STAGING_DIR_NAME = "staging";
// Dot-prefixed coordination files sit permanently outside SAFE_DIR_NAME_RE
// (which requires a leading ASCII letter or digit), preventing any signed
// layer ID from colliding with lock paths on POSIX or case-insensitive Windows.
const STATE_LOCK_FILENAME = ".state.lock";
const STATE_LOCK_REAP_PREFIX = ".state.lock.reap-";
const STATE_LOCK_MAX_REAP_GENERATIONS = 8;
const PROCESS_REAP_NONCE = processWide("layerStore.nonce", () => crypto.randomBytes(8).toString("hex"));
const heldStateLockTokens = processWide("layerStore.held", () => new Set<string>());
const STATE_LOCK_EMPTY_STALE_MS = 2_000;
/** A claim whose record took this long to write is given up: another process may be removing it as empty. */
const STATE_LOCK_CLAIM_LIMIT_MS = 1_000;
const STATE_LOCK_TIMEOUT_MS = 5_000;
const STATE_LOCK_POLL_WAITS_MS = [2, 5, 10, 20, 35, 50] as const;
const SAFE_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESERVED_STORE_NAMES = new Set([
  "staging",
  "state.json",
  "state.json.lkg",
  "state.lock",
  "launch-marker.json",
]);
const MAX_PREVIOUS_GOOD = 8;

function monotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

const OS_BOOT_TOLERANCE_MS = 5_000;
const STAGING_WRITER_PID_RE = /-(\d+)-[0-9a-f]+\.tmp$/i;

function approxOsBootTimeMs(nowMs = Date.now()): number {
  const uptimeMs = os.uptime() * 1000;
  return Number.isFinite(uptimeMs) && uptimeMs >= 0 ? Math.floor(nowMs - uptimeMs) : 0;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH confirms the process is dead; EPERM or any other error is inconclusive.
    return errorCodeOf(error) !== "ESRCH";
  }
}

function inspectStaleLock(lockPath: string, currentRealMs: number): { stale: boolean; content?: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    return { stale: errorCodeOf(error) === "ENOENT" };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return { stale: true };
    // Permissions / sharing / I/O error: inconclusive ownership — refuse to reap.
    return { stale: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    const ageMs = Math.max(0, currentRealMs - stat.mtimeMs);
    return { stale: ageMs > STATE_LOCK_EMPTY_STALE_MS, content: raw };
  }
  const lines = trimmed.split(/\r?\n/);
  const holderPid = Number(lines[0]);
  const stampedMs = Number(lines[1]);
  const startId = lines[4]?.trim() || null;
  const bootMs = approxOsBootTimeMs(currentRealMs);
  // A lock created before the current OS boot cannot belong to a live owner
  // (even if the PID was recycled after reboot). A start id says so exactly;
  // this sum is for locks without one (Windows, older builds).
  const predatesCurrentBoot = !startId
    && Number.isFinite(stampedMs)
    && stampedMs > 0
    && bootMs > 0
    && stampedMs < bootMs - OS_BOOT_TOLERANCE_MS;
  if (predatesCurrentBoot) {
    return { stale: true, content: raw };
  }
  if (!Number.isInteger(holderPid) || holderPid <= 0) return { stale: false, content: raw };
  // The lock is held within one synchronous call, so one under this process's
  // own id is only its own when it carries this process's nonce. Any other is
  // from an earlier process that had the same id.
  if (holderPid === process.pid) return { stale: !raw.includes(`\n${PROCESS_REAP_NONCE}\n`), content: raw };
  return {
    stale: lockOwnerIsGone(
      { id: null, pid: holderPid, startId, createdAtMs: stampedMs > 0 ? stampedMs : stat.mtimeMs },
      { heldBriefly: true },
    ),
    content: raw,
  };
}

/**
 * The same takeover as `lockFile.ts`, kept apart because this lock is not
 * JSON: an older build reads line 1 as the process id, and would never remove
 * a lock it cannot read that from.
 *
 * Serializes stale-lock reclamation through generation-numbered guard files
 * keyed to the dead lock's content hash (`.state.lock.reap-<digest>-<gen>`).
 *
 * Contending reapers NEVER unlink a guard file:
 * - For each `(digest, gen)`, `openSync(..., "wx")` admits at most one reaper.
 * - `gen + 1` is tried ONLY after `gen`'s owner is confirmed dead (`ESRCH`),
 *   so a live reaper can never be overlapped or have its guard deleted by a
 *   contender.
 * - Before unlinking `.state.lock`, the sole active reaper re-verifies exact
 *   content equality (`verified.content === initial.content`).
 * - Old `.state.lock.reap-*` guard files are swept only by the next exclusive
 *   holder of `.state.lock` (when `.state.lock` holds a fresh live token).
 */
function tryReapStaleLock(componentDir: string, lockPath: string, currentRealMs: number): boolean {
  const initial = inspectStaleLock(lockPath, currentRealMs);
  if (!initial.stale) return false;
  if (initial.content === undefined) return true; // ENOENT

  const contentDigest = crypto.createHash("sha256").update(initial.content).digest("hex").slice(0, 12);
  let acquiredGuard = false;

  for (let gen = 0; gen < STATE_LOCK_MAX_REAP_GENERATIONS; gen += 1) {
    const guardPath = path.join(componentDir, `${STATE_LOCK_REAP_PREFIX}${contentDigest}-${gen}`);
    let reapFd: number | null = null;
    let createdGuard = false;
    try {
      reapFd = fs.openSync(guardPath, "wx", 0o600);
      createdGuard = true;
      fs.writeFileSync(reapFd, `${process.pid}\n${currentRealMs}\n${PROCESS_REAP_NONCE}\n`, "utf8");
      fs.closeSync(reapFd);
      reapFd = null;
      acquiredGuard = true;
      break;
    } catch (error) {
      if (reapFd !== null) {
        try {
          fs.closeSync(reapFd);
        } catch {
          // Ignore close error.
        }
      }
      if (createdGuard) {
        try {
          retryWindowsSyncLock(() => fs.unlinkSync(guardPath));
        } catch {
          // Ignore cleanup error.
        }
        return false;
      }
      if (errorCodeOf(error) !== "EEXIST") {
        return false;
      }
      // Guard already exists:
      // - If this exact process already owns this `(contentDigest, gen)` guard
      //   (e.g. a previous unlink hit a transient Windows file lock), safely
      //   reuse our own guard to retry unlinking `.state.lock` with zero overlap.
      // - Otherwise only advance to `gen + 1` if `gen`'s sole owner is confirmed
      //   dead (ESRCH) or abandoned empty — never unlink `guardPath`.
      const guardCheck = inspectStaleLock(guardPath, Date.now());
      if (
        !guardCheck.stale
        && typeof guardCheck.content === "string"
        && guardCheck.content.startsWith(`${process.pid}\n`)
        && guardCheck.content.includes(`\n${PROCESS_REAP_NONCE}\n`)
      ) {
        acquiredGuard = true;
        break;
      }
      if (!guardCheck.stale) {
        return false;
      }
      if (guardCheck.content === undefined) {
        // Swept by a new live lock owner; stop reaping and let caller re-check lockPath.
        return false;
      }
    }
  }

  if (!acquiredGuard) return false;

  // Sole active reaper for `initial.content`: confirm `.state.lock` still holds
  // the exact dead/empty content before unlinking.
  const verified = inspectStaleLock(lockPath, Date.now());
  if (!verified.stale) return false;
  if (verified.content === undefined) return true; // Already removed.
  if (verified.content !== initial.content) return false; // Replaced by new owner.
  try {
    retryWindowsSyncLock(() => fs.unlinkSync(lockPath));
    return true;
  } catch (error) {
    return errorCodeOf(error) === "ENOENT";
  }
}

function sweepReapGuards(componentDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(componentDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(STATE_LOCK_REAP_PREFIX)) continue;
    try {
      retryWindowsSyncLock(() => fs.unlinkSync(path.join(componentDir, name)));
    } catch {
      // Best-effort cleanup of completed reap guards.
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function emptyLayerState(component: LayerComponent, nowMs: number): LayerState {
  return {
    schema: LAYER_STATE_SCHEMA_VERSION,
    component,
    current: null,
    previousGood: [],
    strikes: {},
    floor: 0,
    newestAcceptedMinSeq: 0,
    quarantined: {},
    nativeCrashSignatures: {},
    updatedAtMs: nowMs,
  };
}

function isSafeLayerDirName(id: string): boolean {
  return (
    SAFE_DIR_NAME_RE.test(id)
    && id !== "."
    && id !== ".."
    && !RESERVED_STORE_NAMES.has(id.toLowerCase())
  );
}

function parseLayerState(raw: string, expectedComponent: LayerComponent, nowMs: number): LayerState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== LAYER_STATE_SCHEMA_VERSION) return null;
  if (parsed.component !== expectedComponent) return null;

  const current = typeof parsed.current === "string" && isSafeLayerDirName(parsed.current)
    ? parsed.current
    : parsed.current === null
      ? null
      : null;

  const previousGood: string[] = [];
  if (Array.isArray(parsed.previousGood)) {
    const seen = new Set<string>();
    for (const item of parsed.previousGood) {
      if (typeof item === "string" && isSafeLayerDirName(item) && !seen.has(item)) {
        seen.add(item);
        previousGood.push(item);
      }
    }
  }

  const strikes: Record<string, LayerStrikeRecord> = {};
  if (isPlainObject(parsed.strikes)) {
    for (const [layerId, entry] of Object.entries(parsed.strikes)) {
      if (!isSafeLayerDirName(layerId) || !isPlainObject(entry)) continue;
      if (
        typeof entry.count === "number"
        && Number.isInteger(entry.count)
        && entry.count >= 0
        && typeof entry.lastStrikeAtMs === "number"
        && Number.isFinite(entry.lastStrikeAtMs)
      ) {
        strikes[layerId] = {
          count: entry.count,
          lastStrikeAtMs: entry.lastStrikeAtMs,
          lastReason: typeof entry.lastReason === "string" ? entry.lastReason : "unknown",
          ...(typeof entry.lastLaunchId === "string" && entry.lastLaunchId.trim()
            ? { lastLaunchId: entry.lastLaunchId.trim() }
            : {}),
        };
      }
    }
  }

  const quarantined: Record<string, LayerQuarantineRecord> = {};
  if (isPlainObject(parsed.quarantined)) {
    for (const [layerId, entry] of Object.entries(parsed.quarantined)) {
      if (!isSafeLayerDirName(layerId) || !isPlainObject(entry)) continue;
      if (
        typeof entry.quarantinedAtMs === "number"
        && Number.isFinite(entry.quarantinedAtMs)
        && typeof entry.strikeCount === "number"
        && Number.isInteger(entry.strikeCount)
      ) {
        quarantined[layerId] = {
          quarantinedAtMs: entry.quarantinedAtMs,
          reason: typeof entry.reason === "string" ? entry.reason : "quarantined",
          strikeCount: entry.strikeCount,
          ...(typeof entry.crashSignature === "string" ? { crashSignature: entry.crashSignature } : {}),
        };
      }
    }
  }

  const nativeCrashSignatures: Record<string, string[]> = {};
  if (isPlainObject(parsed.nativeCrashSignatures)) {
    for (const [sig, list] of Object.entries(parsed.nativeCrashSignatures)) {
      if (!sig.trim() || !Array.isArray(list)) continue;
      const validIds = list.filter((item): item is string => typeof item === "string" && isSafeLayerDirName(item));
      if (validIds.length > 0) nativeCrashSignatures[sig] = [...new Set(validIds)].slice(-16);
    }
  }

  // Require valid non-negative integer floor / newestAcceptedMinSeq and plain
  // object quarantine map; otherwise treat the primary state file as corrupt so
  // `readStateWithStatus` recovers safety limits from `.lkg` instead of resetting to 0.
  if (typeof parsed.floor !== "number" || !Number.isSafeInteger(parsed.floor) || parsed.floor < 0) {
    return null;
  }
  if (
    typeof parsed.newestAcceptedMinSeq !== "number"
    || !Number.isSafeInteger(parsed.newestAcceptedMinSeq)
    || parsed.newestAcceptedMinSeq < 0
  ) {
    return null;
  }
  if (!isPlainObject(parsed.quarantined)) {
    return null;
  }
  const floor = parsed.floor;
  const newestAcceptedMinSeq = parsed.newestAcceptedMinSeq;
  const activated = isPlainObject(parsed.activated)
    && typeof parsed.activated.layerId === "string"
    && isSafeLayerDirName(parsed.activated.layerId)
    && typeof parsed.activated.atMs === "number"
    && Number.isFinite(parsed.activated.atMs)
    ? { layerId: parsed.activated.layerId, atMs: Math.trunc(parsed.activated.atMs) }
    : null;

  return {
    schema: LAYER_STATE_SCHEMA_VERSION,
    component: expectedComponent,
    current,
    previousGood: previousGood.slice(0, MAX_PREVIOUS_GOOD),
    strikes,
    floor,
    newestAcceptedMinSeq,
    quarantined,
    nativeCrashSignatures,
    updatedAtMs: typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
      ? parsed.updatedAtMs
      : nowMs,
    ...(activated ? { activated } : {}),
  };
}

/** Canonical directory name `<seq>-<sha12>` for a staged layer. */
export function layerDirectoryName(seq: number, manifestSha256: string): string {
  return `${Math.trunc(seq)}-${manifestSha256.slice(0, 12).toLowerCase()}`;
}

/**
 * The `seq` a signed layer of release `version` carries: `layerSeqForVersion`
 * in scripts/release-tools/layers/layer-lib.mjs (a stable is `...999`, a
 * `-beta.N` is `...N`). Null for a version with no layer seq.
 */
function layerSeqForShellVersion(version: string): number | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+)(?:\.preview\.\d+)?)?$/.exec(version.trim().replace(/^v/, ""));
  if (!match) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  // A stable is `...999`; a beta stays below it (`-beta.999` has no seq).
  const n = match[4] === undefined ? 999 : Number(match[4]);
  if (minor > 999 || patch > 999 || (match[4] !== undefined && n >= 999)) return null;
  const seq = ((major * 1000 + minor) * 1000 + patch) * 1000 + n;
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

/**
 * Whether a selected layer whose files are gone was for this shell or an
 * older one (its `<seq>-<hash>` id is at or below the shell's own seq): the
 * shell supersedes it, so it retires quietly instead of reporting a fallback.
 */
function missingLayerSupersededByShell(layerId: string, shellVersion: string): boolean {
  const idSeq = /^(\d{1,15})-/.exec(layerId);
  const shellSeq = layerSeqForShellVersion(shellVersion);
  return Boolean(idSeq && shellSeq !== null && Number(idSeq[1]) <= shellSeq);
}

export type StageLayerInput = {
  manifestBytes: Buffer;
  signatureBytes: Buffer;
  /** Map of manifest relative paths -> file Buffers (or writer callback into staging dir). */
  files: Readonly<Record<string, Buffer>> | ((stagingDir: string, manifest: LayerManifest) => void);
  keySet: LayerPublicKeySet | null | undefined;
  runtimeEnv: LayerRuntimeEnv;
};

export type StageLayerResult =
  | {
    ok: true;
    layerId: string;
    dir: string;
    manifest: LayerManifest;
    manifestSha256: string;
  }
  | {
    ok: false;
    reason: LayerVerificationFailureReason | "stage_failed";
    detail: string;
  };

export type ActivateLayerResult =
  | {
    ok: true;
    layerId: string;
    manifest: LayerManifest;
    state: LayerState;
  }
  | {
    ok: false;
    reason: LayerVerificationFailureReason | "layer_not_found";
    detail: string;
  };

export type ResolveActiveLayerResult =
  | {
    kind: "layer";
    layerId: string;
    dir: string;
    manifest: LayerManifest;
    reader: VerifiedLayerReader;
    source: "current" | "previous_good";
    fallbackFrom: string | null;
  }
  | {
    kind: "builtin";
    reason: string;
    fallbackFrom: string | null;
  };

/** The version a shell runs for a resolved layer: the layer's, else the built-in shell's. */
export function resolvedLayerVersion(resolved: ResolveActiveLayerResult, shellVersion: string): string {
  return resolved.kind === "layer" ? resolved.manifest.version : shellVersion;
}

export type LayerGcResult = {
  removedLayerDirs: string[];
  removedStagingEntries: string[];
  keptLayerDirs: string[];
};

export type LayerStoreOptions = {
  /** Root directory for layers (e.g. `<adeHome>/layers`). */
  layersRootDir: string;
  component: LayerComponent;
  nowMs?: () => number;
  onEvent?: LayerEventSink;
  /** Test seam invoked when `acquireStateLock` observes an existing `.state.lock`. */
  onStateLockContended?: () => void;
};

export type LayerStore = {
  readonly component: LayerComponent;
  readonly componentDir: string;
  readonly stagingDir: string;
  readonly statePath: string;
  readState: () => LayerState;
  layerDirFor: (layerId: string) => string;
  stage: (input: StageLayerInput) => StageLayerResult;
  activate: (layerId: string, options: { keySet: LayerPublicKeySet | null | undefined; runtimeEnv: LayerRuntimeEnv }) => ActivateLayerResult;
  markHealthy: (layerId: string, seq: number, minSeq?: number) => LayerState;
  /**
   * Puts back `current` + `previousGood` captured before an `activate` that a
   * multi-component apply has to undo (another component failed to activate).
   * Floors, strikes and quarantine are left as they are.
   */
  restoreActivation: (previous: { current: string | null; previousGood: readonly string[]; activated?: LayerState["activated"] }) => LayerState;
  recordStrike: (
    layerId: string,
    reason: string,
    options?: { strikeThreshold?: number; crashSignature?: string | null; launchId?: string | null },
  ) => { strikes: number; quarantined: boolean; persisted: boolean; nextCurrent: string | null; state: LayerState };
  quarantine: (layerId: string, reason: string, options?: { strikeCount?: number; crashSignature?: string | null }) => LayerState;
  recordNativeCrashSignature: (signature: string, layerId: string) => { distinctLayerCount: number; state: LayerState };
  previousGood: () => string[];
  resolveActive: (options: {
    keySet: LayerPublicKeySet | null | undefined;
    runtimeEnv: LayerRuntimeEnv;
    verifyAllFiles?: boolean;
    rejectUndeclaredFiles?: boolean;
    /**
     * False for a read-only answer from outside the shell that boots this
     * component (the brain asking what the desktop runs): superseded layers
     * are skipped but not retired, so the call never waits on the state lock.
     * Defaults to true.
     */
    retireSuperseded?: boolean;
  }) => ResolveActiveLayerResult;
  resolveLayerById: (
    layerId: string,
    options: {
      keySet: LayerPublicKeySet | null | undefined;
      runtimeEnv: LayerRuntimeEnv;
      verifyAllFiles?: boolean;
      rejectUndeclaredFiles?: boolean;
    },
  ) => ResolveActiveLayerResult;
  gc: (keep?: number) => LayerGcResult;
};

/** Resolve the canonical layers root `<adeHome>/layers`. */
export function resolveLayersRootDir(adeHome: string): string {
  return path.join(adeHome, "layers");
}

export function createLayerStore(options: LayerStoreOptions): LayerStore {
  const { component } = options;
  const nowMs = options.nowMs ?? Date.now;
  const componentDir = path.join(options.layersRootDir, component);
  const stagingDir = path.join(componentDir, STAGING_DIR_NAME);
  const statePath = path.join(componentDir, LAYER_STATE_FILENAME);
  const lkgStatePath = `${statePath}.lkg`;
  const stateLockPath = path.join(componentDir, STATE_LOCK_FILENAME);
  let stateLockDepth = 0;

  const acquireStateLock = (): { token: string; reapedStale: boolean } => {
    const token = crypto.randomBytes(8).toString("hex");
    const deadlineMs = monotonicNowMs() + STATE_LOCK_TIMEOUT_MS;
    let reapedStale = false;
    fs.mkdirSync(componentDir, { recursive: true });
    for (let attempt = 0; ; attempt += 1) {
      let fd: number | null = null;
      let createdClaim = false;
      try {
        const claimedAtMs = Date.now();
        fd = fs.openSync(stateLockPath, "wx", 0o600);
        createdClaim = true;
        fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n${token}\n${PROCESS_REAP_NONCE}\n${ownProcessStartId() ?? ""}\n`, "utf8");
        const isLate = Math.abs(Date.now() - claimedAtMs) > STATE_LOCK_CLAIM_LIMIT_MS;
        // Through the open file, which is ours in any case: empty again, it is reaped by its age.
        if (isLate) fs.ftruncateSync(fd, 0);
        fs.closeSync(fd);
        fd = null;
        if (isLate) continue;
        // Verify our claim was not reaped as an empty file during a pause
        // between `openSync("wx")` and `writeFileSync` before entering the
        // critical section.
        let confirmed = false;
        try {
          confirmed = fs.readFileSync(stateLockPath, "utf8").includes(`\n${token}\n`);
        } catch {
          confirmed = false;
        }
        if (confirmed) {
          heldStateLockTokens.add(token);
          return { token, reapedStale };
        }
        continue;
      } catch (error) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close error on cleanup.
          }
          fd = null;
        }
        // If `openSync("wx")` created the claim before `writeFileSync` threw,
        // remove our own claim cleanly and preserve the original error.
        if (createdClaim) {
          try {
            retryWindowsSyncLock(() => fs.unlinkSync(stateLockPath));
          } catch {
            // Preserve original write error.
          }
          throw error;
        }
        const code = errorCodeOf(error);
        const remainingMs = deadlineMs - monotonicNowMs();
        if (remainingMs <= 0) {
          throw new Error(`Timed out acquiring layer state lock for ${component}.`);
        }
        if (code === "ENOENT") {
          fs.mkdirSync(componentDir, { recursive: true });
          continue;
        }
        if (code === "EEXIST") {
          options.onStateLockContended?.();
          // If a previous `releaseStateLock` in THIS exact process failed to
          // unlink `.state.lock` due to a transient Windows sharing error
          // while `stateLockDepth === 0`, safely reclaim our own orphaned file.
          try {
            const existingRaw = fs.readFileSync(stateLockPath, "utf8");
            if (
              existingRaw.startsWith(`${process.pid}\n`)
              && existingRaw.includes(`\n${PROCESS_REAP_NONCE}\n`)
              && !heldStateLockTokens.has(existingRaw.split("\n")[2]!)
            ) {
              retryWindowsSyncLock(() => fs.unlinkSync(stateLockPath));
              continue;
            }
          } catch {
            // Fall through to standard stale-lock check.
          }
          if (tryReapStaleLock(componentDir, stateLockPath, Date.now())) {
            reapedStale = true;
            continue;
          }
        } else if (!isWindowsTransientLockError(error)) {
          throw error;
        }
        const baseWaitMs = STATE_LOCK_POLL_WAITS_MS[
          Math.min(attempt, STATE_LOCK_POLL_WAITS_MS.length - 1)
        ]!;
        const sleepMs = Math.min(baseWaitMs, Math.max(1, deadlineMs - monotonicNowMs()));
        if (deadlineMs - monotonicNowMs() <= 0) {
          throw new Error(`Timed out acquiring layer state lock for ${component}.`);
        }
        syncSleepMs(sleepMs);
      }
    }
  };

  const releaseStateLock = (lease: { token: string; reapedStale: boolean }): void => {
    heldStateLockTokens.delete(lease.token);
    try {
      const raw = fs.readFileSync(stateLockPath, "utf8");
      if (!raw.includes(lease.token)) {
        // Lock was already reaped and re-acquired by another process; do not unlink theirs.
        return;
      }
      // Sweep completed `.state.lock.reap-*` guards while we still hold the
      // exclusive live `.state.lock`.
      if (lease.reapedStale) {
        sweepReapGuards(componentDir);
      }
      retryWindowsSyncLock(() => fs.unlinkSync(stateLockPath));
    } catch {
      // Already removed or transient error.
    }
  };

  const withStateLock = <T>(fn: () => T): T => {
    if (stateLockDepth > 0) {
      stateLockDepth += 1;
      try {
        return fn();
      } finally {
        stateLockDepth -= 1;
      }
    }
    const lease = acquireStateLock();
    stateLockDepth = 1;
    try {
      return fn();
    } finally {
      stateLockDepth = 0;
      releaseStateLock(lease);
    }
  };

  const readStateWithStatus = (): {
    state: LayerState;
    recoveredFromCorrupt: boolean;
    safetyLimitsLost: boolean;
  } => {
    const tryParseFile = (filePath: string): { exists: boolean; state: LayerState | null } => {
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        return { exists: true, state: parseLayerState(raw, component, nowMs()) };
      } catch (error) {
        if (errorCodeOf(error) === "ENOENT") return { exists: false, state: null };
        return { exists: true, state: null };
      }
    };

    const primary = tryParseFile(statePath);
    if (primary.state) {
      return { state: primary.state, recoveredFromCorrupt: false, safetyLimitsLost: false };
    }

    // Check `.lkg` whenever primary is unreadable OR missing — a missing
    // `state.json` beside an existing `.lkg` must NEVER silently reset the
    // anti-downgrade floor to 0 or drop quarantine records.
    const backup = tryParseFile(lkgStatePath);
    if (primary.exists || backup.exists) {
      options.onEvent?.({
        kind: "store_corrupt",
        component,
        reason: primary.exists ? "state_json_corrupt" : "state_json_missing",
      });
      if (backup.state) {
        // Fail-closed on corrupt/missing primary: preserve anti-downgrade floor
        // and quarantine records from `.lkg` while clearing `current` so active
        // resolution falls back safely to the built-in bundle.
        return {
          state: { ...backup.state, current: null },
          recoveredFromCorrupt: true,
          safetyLimitsLost: false,
        };
      }
      return {
        state: emptyLayerState(component, nowMs()),
        recoveredFromCorrupt: true,
        safetyLimitsLost: true,
      };
    }

    return {
      state: emptyLayerState(component, nowMs()),
      recoveredFromCorrupt: false,
      safetyLimitsLost: false,
    };
  };

  const readState = (): LayerState => readStateWithStatus().state;

  const writeState = (next: LayerState): LayerState => {
    const stamped: LayerState = {
      ...next,
      schema: LAYER_STATE_SCHEMA_VERSION,
      component,
      updatedAtMs: nowMs(),
    };
    const serialized = `${JSON.stringify(stamped, null, 2)}\n`;
    fs.mkdirSync(componentDir, { recursive: true });
    // Two-copy durable commit: commit `state.json.lkg` BEFORE acknowledging
    // `state.json`, and propagate errors on either copy so an acknowledged
    // update can never leave an out-of-date backup with a lower floor.
    writeFileAtomicDurableSync(lkgStatePath, serialized);
    writeFileAtomicDurableSync(statePath, serialized);
    return stamped;
  };

  const layerDirFor = (layerId: string): string => {
    if (!isSafeLayerDirName(layerId)) {
      throw new Error(`Unsafe layer identifier: ${layerId}`);
    }
    return path.join(componentDir, layerId);
  };

  const stage = (input: StageLayerInput): StageLayerResult => {
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost) {
      return {
        ok: false,
        reason: "store_corrupt",
        detail: "Layer state and backup are both corrupt; refusing to stage until recovered.",
      };
    }
    const verified = parseAndVerifyLayerManifest({
      manifestBytes: input.manifestBytes,
      signatureBytes: input.signatureBytes,
      keySet: input.keySet,
      runtimeEnv: input.runtimeEnv,
      expectedComponent: component,
      storedFloor: state.floor,
      newestAcceptedMinSeq: state.newestAcceptedMinSeq,
      revokedIds: Object.keys(state.quarantined),
      onEvent: options.onEvent,
    });
    if (!verified.ok) return verified;

    const dirName = isSafeLayerDirName(verified.manifest.id)
      ? verified.manifest.id
      : layerDirectoryName(verified.manifest.seq, verified.manifestSha256);
    const finalDir = path.join(componentDir, dirName);
    const tmpDir = path.join(
      stagingDir,
      `${dirName}-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`,
    );

    // Defender-friendly staging: when raw file buffers are supplied directly,
    // verify every declared file's size and SHA-256 IN MEMORY before writing a
    // single file to disk so corrupt inputs never touch NTFS.
    let preverifiedFiles: Array<{ normalized: string; buf: Buffer }> | null = null;
    if (typeof input.files !== "function") {
      const memCheck = verifyInMemoryLayerFiles({
        manifest: verified.manifest,
        files: input.files,
        onEvent: options.onEvent,
      });
      if (!memCheck.ok) {
        return memCheck;
      }
      preverifiedFiles = memCheck.files;
    }

    try {
      // On Windows, avoid per-file fsync on disposable staging files so NTFS +
      // Windows Defender real-time scans do not stall extraction or hold locks
      // right before atomic directory promote (`state.json` + `.lkg` still fsync).
      const stageFileFsync = process.platform !== "win32";
      retryWindowsSyncLock(() => fs.mkdirSync(tmpDir, { recursive: true }));
      writeFileFsyncSync(path.join(tmpDir, LAYER_MANIFEST_FILENAME), input.manifestBytes, 0o600, { fsync: stageFileFsync });
      writeFileFsyncSync(path.join(tmpDir, LAYER_SIGNATURE_FILENAME), input.signatureBytes, 0o600, { fsync: stageFileFsync });

      if (typeof input.files === "function") {
        input.files(tmpDir, verified.manifest);
      } else {
        for (const item of preverifiedFiles ?? []) {
          const destPath = path.join(tmpDir, ...item.normalized.split("/"));
          writeFileFsyncSync(destPath, item.buf, 0o600, { fsync: stageFileFsync });
        }
      }

      // Verify every staged file on disk (and zero undeclared files) before atomic rename.
      const stagedCheck = verifyLayerDirectory({
        dir: tmpDir,
        keySet: input.keySet,
        runtimeEnv: input.runtimeEnv,
        expectedComponent: component,
        storedFloor: state.floor,
        newestAcceptedMinSeq: state.newestAcceptedMinSeq,
        revokedIds: Object.keys(state.quarantined),
        verifyAllFiles: true,
        rejectUndeclaredFiles: true,
        onEvent: options.onEvent,
      });
      if (!stagedCheck.ok) {
        return stagedCheck;
      }

      return withStateLock((): StageLayerResult => {
        const latest = readStateWithStatus();
        if (latest.safetyLimitsLost) {
          return {
            ok: false,
            reason: "store_corrupt",
            detail: "Layer state and backup are both corrupt; refusing to stage until recovered.",
          };
        }
        // Re-check floor/quarantine in memory under the lock without reopening
        // files inside `tmpDir` right before the atomic directory rename.
        const latestCheck = parseAndVerifyLayerManifest({
          manifestBytes: input.manifestBytes,
          signatureBytes: input.signatureBytes,
          keySet: input.keySet,
          runtimeEnv: input.runtimeEnv,
          expectedComponent: component,
          storedFloor: latest.state.floor,
          newestAcceptedMinSeq: latest.state.newestAcceptedMinSeq,
          revokedIds: Object.keys(latest.state.quarantined),
          onEvent: options.onEvent,
        });
        if (!latestCheck.ok) {
          return latestCheck;
        }

        if (fs.existsSync(finalDir)) {
          // Idempotent stage: if an already-verified copy exists at finalDir, keep it and clean up tmpDir.
          const existingCheck = verifyLayerDirectory({
            dir: finalDir,
            keySet: input.keySet,
            runtimeEnv: input.runtimeEnv,
            expectedComponent: component,
            storedFloor: latest.state.floor,
            newestAcceptedMinSeq: latest.state.newestAcceptedMinSeq,
            revokedIds: Object.keys(latest.state.quarantined),
            verifyAllFiles: true,
          });
          if (existingCheck.ok) {
            if (existingCheck.manifestSha256 === verified.manifestSha256) {
              try {
                retryWindowsSyncLock(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
              } catch {
                // Cleaned up on next GC.
              }
              return {
                ok: true,
                layerId: dirName,
                dir: existingCheck.dir,
                manifest: existingCheck.manifest,
                manifestSha256: existingCheck.manifestSha256,
              };
            }
            return {
              ok: false,
              reason: "stage_failed",
              detail: `Layer ID ${dirName} already exists with a different signed manifest.`,
            };
          }
          // Replace broken/partial pre-existing directory atomically.
          const staleDir = path.join(stagingDir, `.replaced-${dirName}-${crypto.randomBytes(4).toString("hex")}`);
          retryWindowsSyncLock(() => fs.renameSync(finalDir, staleDir));
          try {
            retryWindowsSyncLock(() => fs.rmSync(staleDir, { recursive: true, force: true }));
          } catch {
            // Cleaned up on next GC.
          }
        }

        retryWindowsSyncLock(() => fs.renameSync(tmpDir, finalDir));
        return {
          ok: true,
          layerId: dirName,
          dir: fs.realpathSync(finalDir),
          manifest: verified.manifest,
          manifestSha256: verified.manifestSha256,
        };
      });
    } catch (error) {
      const lockBusy = isWindowsTransientLockError(error);
      if (lockBusy) {
        options.onEvent?.({
          kind: "verification_failed",
          component,
          layerId: dirName,
          reason: "file_lock_busy",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
      return {
        ok: false,
        reason: lockBusy ? "file_lock_busy" : "stage_failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (fs.existsSync(tmpDir)) {
        try {
          retryWindowsSyncLock(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
        } catch {
          // Cleaned up on next GC.
        }
      }
    }
  };

  const activate = (
    layerId: string,
    opts: { keySet: LayerPublicKeySet | null | undefined; runtimeEnv: LayerRuntimeEnv },
  ): ActivateLayerResult => withStateLock(() => {
    if (!isSafeLayerDirName(layerId)) {
      return { ok: false, reason: "path_traversal_refused", detail: "Invalid layer id." };
    }
    const dir = path.join(componentDir, layerId);
    if (!fs.existsSync(dir)) {
      return { ok: false, reason: "layer_not_found", detail: `Layer directory not found: ${layerId}` };
    }
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost) {
      return {
        ok: false,
        reason: "store_corrupt",
        detail: "Layer state and backup are both corrupt; refusing to activate because safety floor cannot be established.",
      };
    }
    const verified = verifyLayerDirectory({
      dir,
      keySet: opts.keySet,
      runtimeEnv: opts.runtimeEnv,
      expectedComponent: component,
      storedFloor: state.floor,
      newestAcceptedMinSeq: state.newestAcceptedMinSeq,
      revokedIds: Object.keys(state.quarantined),
      verifyAllFiles: true,
      rejectUndeclaredFiles: true,
      onEvent: options.onEvent,
    });
    if (!verified.ok) return verified;
    const expectedDirName = isSafeLayerDirName(verified.manifest.id)
      ? verified.manifest.id
      : layerDirectoryName(verified.manifest.seq, verified.manifestSha256);
    if (expectedDirName !== layerId) {
      return {
        ok: false,
        reason: "invalid_manifest",
        detail: `Signed manifest id "${verified.manifest.id}" does not match layer directory "${layerId}".`,
      };
    }

    const nextPreviousGood = [
      ...(state.current && state.current !== layerId && !state.quarantined[state.current] ? [state.current] : []),
      ...state.previousGood.filter((id) => id !== layerId && id !== state.current && !state.quarantined[id]),
    ].slice(0, MAX_PREVIOUS_GOOD);

    const nextStrikes = { ...state.strikes };
    delete nextStrikes[layerId];

    // Do NOT advance `floor` or `newestAcceptedMinSeq` until this layer boots
    // healthy (`markHealthy`), so a crashing new layer can never lock out local
    // fallback to `previousGood`.
    const saved = writeState({
      ...state,
      current: layerId,
      previousGood: nextPreviousGood,
      strikes: nextStrikes,
      activated: { layerId, atMs: Math.trunc(nowMs()) },
    });

    return { ok: true, layerId, manifest: verified.manifest, state: saved };
  });

  const markHealthy = (layerId: string, seq: number, minSeq?: number): LayerState => withStateLock(() => {
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost) {
      // Refuse to overwrite corrupt primary+backup with an empty placeholder.
      return state;
    }
    // Never advance anti-downgrade floors for a layer that has already been
    // quarantined under the lock (could lock out the promoted `previousGood`).
    if (state.quarantined[layerId]) {
      return state;
    }
    const hadStrikes = Boolean(state.strikes[layerId]);
    const nextFloor = Number.isSafeInteger(seq) && seq > state.floor ? seq : state.floor;
    const nextAcceptedMinSeq = typeof minSeq === "number" && Number.isSafeInteger(minSeq) && minSeq > state.newestAcceptedMinSeq
      ? minSeq
      : state.newestAcceptedMinSeq;
    // Skip redundant disk writes when already healthy and floors are already up to date.
    if (!hadStrikes && nextFloor === state.floor && nextAcceptedMinSeq === state.newestAcceptedMinSeq) {
      return state;
    }
    const nextStrikes = { ...state.strikes };
    delete nextStrikes[layerId];
    return writeState({
      ...state,
      strikes: nextStrikes,
      floor: nextFloor,
      newestAcceptedMinSeq: nextAcceptedMinSeq,
    });
  });

  const restoreActivation: LayerStore["restoreActivation"] = (previous) => withStateLock(() => {
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost) return state;
    const current = previous.current && !state.quarantined[previous.current] ? previous.current : null;
    // The undone activation never happened: put back when `current` was applied.
    const { activated: _undone, ...rest } = state;
    return writeState({
      ...rest,
      ...(previous.activated ? { activated: previous.activated } : {}),
      current,
      previousGood: previous.previousGood.filter((id) => id !== current && !state.quarantined[id]).slice(0, MAX_PREVIOUS_GOOD),
    });
  });

  const quarantine = (
    layerId: string,
    reason: string,
    opts: { strikeCount?: number; crashSignature?: string | null } = {},
  ): LayerState => withStateLock(() => {
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost || !isSafeLayerDirName(layerId)) return state;
    const prevStrikes = state.strikes[layerId]?.count ?? 0;
    const strikeCount = opts.strikeCount ?? Math.max(1, prevStrikes);
    const nextQuarantined: Record<string, LayerQuarantineRecord> = {
      ...state.quarantined,
      [layerId]: {
        quarantinedAtMs: nowMs(),
        reason,
        strikeCount,
        ...(opts.crashSignature ? { crashSignature: opts.crashSignature } : {}),
      },
    };
    const nextPreviousGood = state.previousGood.filter((id) => id !== layerId && !nextQuarantined[id]);
    let nextCurrent = state.current;
    if (nextCurrent === layerId) {
      nextCurrent = nextPreviousGood.shift() ?? null;
    }
    const nextStrikes = { ...state.strikes };
    delete nextStrikes[layerId];

    const nextSignatures = { ...state.nativeCrashSignatures };
    if (opts.crashSignature?.trim()) {
      const sig = opts.crashSignature.trim();
      const existing = nextSignatures[sig] ?? [];
      nextSignatures[sig] = existing.includes(layerId) ? existing : [...existing, layerId].slice(-16);
    }

    const saved = writeState({
      ...state,
      current: nextCurrent,
      previousGood: nextPreviousGood,
      strikes: nextStrikes,
      quarantined: nextQuarantined,
      nativeCrashSignatures: nextSignatures,
    });

    options.onEvent?.({
      kind: "layer_quarantined",
      component,
      layerId,
      reason,
      strikes: strikeCount,
      fallbackTarget: nextCurrent ? "previous_good" : "builtin",
    });

    return saved;
  });

  const recordStrike = (
    layerId: string,
    reason: string,
    opts: { strikeThreshold?: number; crashSignature?: string | null; launchId?: string | null } = {},
  ): { strikes: number; quarantined: boolean; persisted: boolean; nextCurrent: string | null; state: LayerState } => withStateLock(() => {
    const threshold = Math.max(1, Math.trunc(opts.strikeThreshold ?? DEFAULT_LAYER_STRIKE_THRESHOLD));
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost || !isSafeLayerDirName(layerId)) {
      return { strikes: 0, quarantined: false, persisted: false, nextCurrent: state.current, state };
    }
    const launchId = typeof opts.launchId === "string" && opts.launchId.trim() ? opts.launchId.trim() : undefined;
    const existingStrike = state.strikes[layerId];
    // Idempotent deduplication by launchId: if this exact launch already
    // recorded a strike (e.g. marker persistence failed after strike saved),
    // do not double-count on the next boot's marker replay.
    if (launchId && existingStrike?.lastLaunchId === launchId) {
      return {
        strikes: existingStrike.count,
        quarantined: Boolean(state.quarantined[layerId]),
        persisted: true,
        nextCurrent: state.current,
        state,
      };
    }
    if (state.quarantined[layerId]) {
      return {
        strikes: state.quarantined[layerId]!.strikeCount,
        quarantined: true,
        persisted: true,
        nextCurrent: state.current,
        state,
      };
    }
    const nextCount = (existingStrike?.count ?? 0) + 1;
    if (nextCount >= threshold) {
      const quarantinedState = quarantine(layerId, reason, {
        strikeCount: nextCount,
        crashSignature: opts.crashSignature,
      });
      return {
        strikes: nextCount,
        quarantined: Boolean(quarantinedState.quarantined[layerId]),
        persisted: Boolean(quarantinedState.quarantined[layerId]),
        nextCurrent: quarantinedState.current,
        state: quarantinedState,
      };
    }

    const nextState = writeState({
      ...state,
      strikes: {
        ...state.strikes,
        [layerId]: {
          count: nextCount,
          lastStrikeAtMs: nowMs(),
          lastReason: reason,
          ...(launchId ? { lastLaunchId: launchId } : {}),
        },
      },
    });
    options.onEvent?.({
      kind: "layer_strike",
      component,
      layerId,
      reason,
      strikes: nextCount,
    });
    return {
      strikes: nextCount,
      quarantined: false,
      persisted: true,
      nextCurrent: nextState.current,
      state: nextState,
    };
  });

  const recordNativeCrashSignature = (
    signature: string,
    layerId: string,
  ): { distinctLayerCount: number; state: LayerState } => withStateLock(() => {
    const normalizedSig = signature.trim();
    const { state, safetyLimitsLost } = readStateWithStatus();
    if (safetyLimitsLost || !normalizedSig || !isSafeLayerDirName(layerId)) {
      return { distinctLayerCount: 0, state };
    }
    const existing = state.nativeCrashSignatures[normalizedSig] ?? [];
    const updated = existing.includes(layerId) ? existing : [...existing, layerId].slice(-16);
    const saved = writeState({
      ...state,
      nativeCrashSignatures: {
        ...state.nativeCrashSignatures,
        [normalizedSig]: updated,
      },
    });
    return { distinctLayerCount: updated.length, state: saved };
  });

  const previousGood = (): string[] => {
    const state = readState();
    return state.previousGood.filter((id) => !state.quarantined[id]);
  };

  const resolveActive = (opts: {
    keySet: LayerPublicKeySet | null | undefined;
    runtimeEnv: LayerRuntimeEnv;
    verifyAllFiles?: boolean;
    rejectUndeclaredFiles?: boolean;
    retireSuperseded?: boolean;
  }): ResolveActiveLayerResult => {
    // Fast-path fail-closed when keys are unconfigured (Wave 2 dormant state).
    if (!hasConfiguredPublicKeys(opts.keySet)) {
      return { kind: "builtin", reason: "no_keys_configured", fallbackFrom: null };
    }

    // Refuse a symlinked component directory before reading state or layers.
    try {
      const compStat = fs.lstatSync(componentDir);
      if (compStat.isSymbolicLink() || !compStat.isDirectory()) {
        options.onEvent?.({
          kind: "verification_failed",
          component,
          reason: "symlink_refused",
        });
        return { kind: "builtin", reason: "symlink_refused", fallbackFrom: null };
      }
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") {
        return { kind: "builtin", reason: "io_error", fallbackFrom: null };
      }
    }

    const { state, recoveredFromCorrupt } = readStateWithStatus();
    if (recoveredFromCorrupt) {
      return { kind: "builtin", reason: "store_corrupt", fallbackFrom: null };
    }

    const revokedIds = new Set(Object.keys(state.quarantined));
    const candidates: Array<{ id: string; source: "current" | "previous_good" }> = [];
    if (state.current && !revokedIds.has(state.current)) {
      candidates.push({ id: state.current, source: "current" });
    }
    for (const id of state.previousGood) {
      if (id !== state.current && !revokedIds.has(id)) {
        candidates.push({ id, source: "previous_good" });
      }
    }

    if (candidates.length === 0) {
      return { kind: "builtin", reason: "no_active_layer", fallbackFrom: null };
    }

    const retireSupersededSelections = (retiredIds: readonly string[]): void => {
      if (retiredIds.length === 0 || opts.retireSuperseded === false) return;
      const retiredSet = new Set(retiredIds);
      try {
        withStateLock(() => {
          const { state: latest, recoveredFromCorrupt, safetyLimitsLost } = readStateWithStatus();
          if (recoveredFromCorrupt || safetyLimitsLost) return;
          const nextPreviousGood = latest.previousGood.filter((id) => !retiredSet.has(id));
          let nextCurrent = latest.current;
          if (nextCurrent && retiredSet.has(nextCurrent)) {
            nextCurrent = nextPreviousGood.shift() ?? null;
          }
          const activatedRetired = Boolean(latest.activated && retiredSet.has(latest.activated.layerId));
          const changed = nextCurrent !== latest.current
            || nextPreviousGood.length !== latest.previousGood.length
            || activatedRetired;
          if (!changed) return;
          const { activated: _retiredActivated, ...rest } = latest;
          writeState({
            ...rest,
            ...(latest.activated && !activatedRetired ? { activated: latest.activated } : {}),
            current: nextCurrent,
            previousGood: nextPreviousGood,
          });
        });
      } catch {
        // Best-effort cleanup; never fail boot if state lock is busy or read-only.
      }
    };

    let firstFailedId: string | null = null;
    let firstFailureReason = "no_active_layer";
    let firstSupersededId: string | null = null;
    const supersededIds: string[] = [];

    for (const candidate of candidates) {
      const dir = path.join(componentDir, candidate.id);
      const verified = verifyLayerDirectory({
        dir,
        keySet: opts.keySet,
        runtimeEnv: opts.runtimeEnv,
        expectedComponent: component,
        storedFloor: state.floor,
        newestAcceptedMinSeq: state.newestAcceptedMinSeq,
        revokedIds,
        verifyAllFiles: opts.verifyAllFiles,
        rejectUndeclaredFiles: opts.rejectUndeclaredFiles,
        onEvent: options.onEvent,
      });
      if (verified.ok) {
        const expectedDirName = isSafeLayerDirName(verified.manifest.id)
          ? verified.manifest.id
          : layerDirectoryName(verified.manifest.seq, verified.manifestSha256);
        if (expectedDirName !== candidate.id) {
          if (!firstFailedId) {
            firstFailedId = candidate.id;
            firstFailureReason = "invalid_manifest";
          }
          continue;
        }
        retireSupersededSelections(supersededIds);
        if (firstFailedId) {
          options.onEvent?.({
            kind: "layer_boot_fallback",
            component,
            layerId: firstFailedId,
            reason: firstFailureReason,
            fallbackTarget: "previous_good",
          });
        }
        return {
          kind: "layer",
          layerId: candidate.id,
          dir: verified.dir,
          manifest: verified.manifest,
          reader: verified.reader,
          source: candidate.source,
          fallbackFrom: firstFailedId ?? firstSupersededId,
        };
      }
      // A full upgrade can leave state.json naming a layer whose directory is
      // gone (manifest_missing, so its version is unreadable):
      // - If the id's seq is at or below the shell's own seq, the newer shell
      //   already supersedes it, so retire quietly.
      // - If `current` was already superseded (`layer_not_newer_than_shell`)
      //   and an older `previous_good` entry is `manifest_missing` (e.g. pruned
      //   by an older `gc()`), also retire quietly without emitting a fallback.
      if (
        verified.reason === "layer_not_newer_than_shell"
        || (
          verified.reason === "manifest_missing"
          && (
            missingLayerSupersededByShell(candidate.id, opts.runtimeEnv.shellVersion)
            || (candidate.source === "previous_good" && firstSupersededId !== null && firstFailedId === null)
          )
        )
      ) {
        supersededIds.push(candidate.id);
        if (!firstSupersededId) {
          firstSupersededId = candidate.id;
        }
        continue;
      }
      if (verified.reason === "seq_below_floor" || verified.reason === "manifest_missing") {
        // The anti-downgrade floor is monotonic, and a missing manifest / GC-deleted
        // layer directory can never pass verification again. Retire the dead
        // selection (never touching `floor`, `newestAcceptedMinSeq`, or
        // `quarantined`) so it cannot be promoted into `current` or keep
        // tripping `layer_boot_fallback` on every boot.
        supersededIds.push(candidate.id);
      }
      if (!firstFailedId) {
        firstFailedId = candidate.id;
        firstFailureReason = verified.reason;
      }
    }

    retireSupersededSelections(supersededIds);

    if (firstFailedId) {
      options.onEvent?.({
        kind: "layer_boot_fallback",
        component,
        layerId: firstFailedId,
        reason: firstFailureReason,
        fallbackTarget: "builtin",
      });
      return {
        kind: "builtin",
        reason: firstFailureReason,
        fallbackFrom: firstFailedId,
      };
    }
    if (firstSupersededId) {
      return {
        kind: "builtin",
        reason: "layer_not_newer_than_shell",
        fallbackFrom: firstSupersededId,
      };
    }
    return {
      kind: "builtin",
      reason: firstFailureReason,
      fallbackFrom: null,
    };
  };

  const resolveLayerById = (
    layerId: string,
    opts: {
      keySet: LayerPublicKeySet | null | undefined;
      runtimeEnv: LayerRuntimeEnv;
      verifyAllFiles?: boolean;
      rejectUndeclaredFiles?: boolean;
    },
  ): ResolveActiveLayerResult => {
    if (!hasConfiguredPublicKeys(opts.keySet)) {
      return { kind: "builtin", reason: "no_keys_configured", fallbackFrom: layerId };
    }
    if (!isSafeLayerDirName(layerId)) {
      return { kind: "builtin", reason: "path_traversal_refused", fallbackFrom: layerId };
    }
    try {
      const compStat = fs.lstatSync(componentDir);
      if (compStat.isSymbolicLink() || !compStat.isDirectory()) {
        return { kind: "builtin", reason: "symlink_refused", fallbackFrom: layerId };
      }
    } catch (error) {
      return {
        kind: "builtin",
        reason: errorCodeOf(error) === "ENOENT" ? "layer_not_found" : "io_error",
        fallbackFrom: layerId,
      };
    }
    const { state, recoveredFromCorrupt } = readStateWithStatus();
    if (recoveredFromCorrupt) {
      return { kind: "builtin", reason: "store_corrupt", fallbackFrom: layerId };
    }
    const revokedIds = new Set(Object.keys(state.quarantined));
    if (revokedIds.has(layerId)) {
      return { kind: "builtin", reason: "revoked", fallbackFrom: layerId };
    }
    const dir = path.join(componentDir, layerId);
    const verified = verifyLayerDirectory({
      dir,
      keySet: opts.keySet,
      runtimeEnv: opts.runtimeEnv,
      expectedComponent: component,
      storedFloor: state.floor,
      newestAcceptedMinSeq: state.newestAcceptedMinSeq,
      revokedIds,
      verifyAllFiles: opts.verifyAllFiles,
      rejectUndeclaredFiles: opts.rejectUndeclaredFiles,
      onEvent: options.onEvent,
    });
    if (!verified.ok) {
      return { kind: "builtin", reason: verified.reason, fallbackFrom: layerId };
    }
    // Verify the signed manifest's identity matches the requested `layerId` so
    // swapping a writable layer directory with another signed release cannot
    // execute release B under release A's pinned `--layer-id`.
    const expectedDirName = isSafeLayerDirName(verified.manifest.id)
      ? verified.manifest.id
      : layerDirectoryName(verified.manifest.seq, verified.manifestSha256);
    if (expectedDirName !== layerId) {
      return { kind: "builtin", reason: "invalid_manifest", fallbackFrom: layerId };
    }
    return {
      kind: "layer",
      layerId,
      dir: verified.dir,
      manifest: verified.manifest,
      reader: verified.reader,
      source: state.current === layerId ? "current" : "previous_good",
      fallbackFrom: null,
    };
  };

  const gc = (keep = DEFAULT_LAYER_GC_KEEP): LayerGcResult => withStateLock(() => {
    const keepCount = Math.max(0, Math.trunc(keep));
    const { state, recoveredFromCorrupt, safetyLimitsLost } = readStateWithStatus();
    if (recoveredFromCorrupt || safetyLimitsLost) {
      // Do not delete installed layer directories when retention state is
      // unreadable; restoring the state files must still find those layers.
      return {
        removedLayerDirs: [],
        removedStagingEntries: [],
        keptLayerDirs: [],
      };
    }
    const keptSet = new Set<string>();
    if (state.current && !state.quarantined[state.current]) {
      keptSet.add(state.current);
    }
    for (const id of state.previousGood) {
      if (keptSet.size >= (state.current ? 1 : 0) + keepCount) break;
      if (!state.quarantined[id]) keptSet.add(id);
    }

    // Prune `previousGood` in `state.json` to match `keptSet` before removing
    // directories so GC never leaves dangling IDs that a later shell upgrade
    // could promote into `state.current` as phantom `manifest_missing` loops.
    const nextPreviousGood = state.previousGood.filter((id) => keptSet.has(id));
    if (nextPreviousGood.length !== state.previousGood.length) {
      writeState({
        ...state,
        previousGood: nextPreviousGood,
      });
    }

    const removedLayerDirs: string[] = [];
    const removedStagingEntries: string[] = [];

    // Clean stale staging entries, skipping any temp dir owned by a live writer PID.
    if (fs.existsSync(stagingDir)) {
      let stagingEntries: fs.Dirent[] = [];
      try {
        stagingEntries = fs.readdirSync(stagingDir, { withFileTypes: true });
      } catch {
        stagingEntries = [];
      }
      for (const entry of stagingEntries) {
        const pidMatch = STAGING_WRITER_PID_RE.exec(entry.name);
        if (pidMatch) {
          const writerPid = Number(pidMatch[1]);
          if (writerPid === process.pid || isPidAlive(writerPid)) {
            continue;
          }
        }
        const target = path.join(stagingDir, entry.name);
        try {
          retryWindowsSyncLock(() => fs.rmSync(target, { recursive: true, force: true }));
          removedStagingEntries.push(entry.name);
        } catch {
          // Locked on Windows; retry on next GC.
        }
      }
    }

    // Remove unreferenced layer directories.
    if (fs.existsSync(componentDir)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(componentDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === STAGING_DIR_NAME) continue;
        if (keptSet.has(entry.name)) continue;
        const target = path.join(componentDir, entry.name);
        try {
          retryWindowsSyncLock(() => fs.rmSync(target, { recursive: true, force: true }));
          removedLayerDirs.push(entry.name);
        } catch {
          // Locked on Windows; retry on next GC.
        }
      }
    }

    return {
      removedLayerDirs,
      removedStagingEntries,
      keptLayerDirs: [...keptSet],
    };
  });

  return {
    component,
    componentDir,
    stagingDir,
    statePath,
    readState,
    layerDirFor,
    stage,
    activate,
    markHealthy,
    restoreActivation,
    recordStrike,
    quarantine,
    recordNativeCrashSignature,
    previousGood,
    resolveActive,
    resolveLayerById,
    gc,
  };
}
