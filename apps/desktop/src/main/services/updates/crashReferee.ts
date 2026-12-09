import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Pre-window crash referee for desktop auto-updates.
 *
 * App-agnostic and SDK-extractable (Node built-ins only, zero Electron or
 * product-specific imports): filesystem, OS boot time, crash-evidence scanning,
 * policy quarantine, and rollback execution are injected behind typed adapters,
 * with Node/OS default adapters exported alongside the core.
 *
 * False-positive prevention contract: an unhealed launch marker (`healthy: false`)
 * counts as a crash strike ONLY when ALL three conditions hold:
 *   1. `marker.startedAtMs >= currentOsBootTimeMs` (otherwise the host rebooted
 *      mid-launch — discarded without counting).
 *   2. Concrete crash evidence exists newer than `marker.startedAtMs` (non-empty
 *      Crashpad `.dmp` or matching main-process macOS `.ips`/`.crash` report)
 *      not yet consumed by a prior strike. Clean quits and Force Quits produce
 *      no crash evidence and are never counted.
 *   3. Strikes accrue consecutively for the exact same version. A healthy boot
 *      or version change resets strikes. Reaching the threshold (default: 2)
 *      quarantines the version and invokes the rollback runner.
 */

export const CRASH_REFEREE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CRASH_STRIKE_THRESHOLD = 2;
export const LAUNCH_MARKER_FILE = "launch-marker.json";
export const CRASH_REFEREE_STATE_FILE = "crash-referee-state.json";
export const UPDATE_POLICY_FILE = "update-policy.json";

const MAX_CONSUMED_EVIDENCE_IDS = 32;
const MAX_COUNTED_LAUNCH_KEYS = 16;
const WINDOWS_TRANSIENT_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_LOCK_RETRY_WAITS_MS = [0, 0, 1, 2, 4, 8, 16] as const;
const MACOS_CRASH_IPS_BUG_TYPES = new Set(["309", "109"]);
const SYSCTL_BOOTTIME_TIMEOUT_MS = 3_000;

export type CrashRefereeLogger = {
  debug?: (event: string, meta?: Record<string, unknown>) => void;
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
  error?: (event: string, meta?: Record<string, unknown>) => void;
};

/** Written atomically on boot (`healthy: false`) and updated on first healthy window (`healthy: true`). */
export type LaunchMarker = {
  schema: typeof CRASH_REFEREE_SCHEMA_VERSION;
  version: string;
  previousVersion: string | null;
  startedAtMs: number;
  osBootTimeMs: number;
  pid: number;
  healthy: boolean;
  healthyAtMs: number | null;
};

export type CrashEvidenceKind = "crashpad_minidump" | "macos_crash_report";

export type CrashEvidence = {
  /** Stable identifier ensuring one crash artifact is never counted twice. */
  id: string;
  kind: CrashEvidenceKind;
  path: string;
  timestampMs: number;
  processName?: string;
};

export type CrashStrikeRecord = {
  version: string;
  count: number;
  lastCrashAtMs: number;
  evidenceIds: string[];
};

export type QuarantinedVersionRecord = {
  version: string;
  quarantinedAtMs: number;
  strikeCount: number;
  fallbackVersion: string | null;
  reason: string;
  evidenceIds: string[];
};

export type RollbackAuditRecord = {
  attemptedAtMs: number;
  brokenVersion: string;
  fallbackVersion: string | null;
  ok: boolean;
  reason: string;
  detail?: string;
};

export type PendingRollbackRecord = {
  brokenVersion: string;
  fallbackVersion: string | null;
  strikeCount: number;
  evidenceIds: string[];
  createdAtMs: number;
};

export type CrashRefereeState = {
  schema: typeof CRASH_REFEREE_SCHEMA_VERSION;
  strikes: CrashStrikeRecord | null;
  consumedEvidenceIds: string[];
  /** Distinct launch markers already counted so repeated evaluations of one crash never double-strike. */
  countedLaunchKeys: string[];
  /** Durable rollback intent persisted when threshold is reached before rollback executes. */
  pendingRollback: PendingRollbackRecord | null;
  quarantinedVersions: QuarantinedVersionRecord[];
  lastRollback: RollbackAuditRecord | null;
};

/**
 * Policy document compatible with `~/.ade/update-policy.json` (`skippedVersions`).
 * Unknown top-level keys are preserved on read-modify-write.
 */
export type UpdatePolicyDocument = {
  skippedVersions?: string[];
  quarantinedVersions?: Record<string, {
    quarantinedAt: string;
    reason: string;
    strikeCount: number;
    fallbackVersion: string | null;
  }>;
  [key: string]: unknown;
};

export type CrashRollbackRequest = {
  brokenVersion: string;
  fallbackVersion: string | null;
  strikeCount: number;
  evidence: readonly CrashEvidence[];
};

export type CrashRollbackResult = {
  ok: boolean;
  rolledBack: boolean;
  reason: string;
  detail?: string;
  restoredVersion?: string | null;
};

export type CrashRollbackRunner = {
  executeRollback: (request: CrashRollbackRequest) => Promise<CrashRollbackResult>;
};

export type CrashEvidenceScanner = {
  /** Return concrete crash artifacts whose timestamp is >= `sinceMs`. */
  scanSince: (sinceMs: number) => Promise<readonly CrashEvidence[]> | readonly CrashEvidence[];
};

export type CrashRefereeFileSystem = {
  readText: (filePath: string) => string | null;
  writeTextAtomic: (filePath: string, content: string) => void;
  removeFile?: (filePath: string) => void;
};

export type VersionQuarantineWriter = {
  quarantineVersion: (input: {
    version: string;
    fallbackVersion: string | null;
    strikeCount: number;
    reason: string;
    quarantinedAtMs: number;
  }) => Promise<void> | void;
};

export type CrashRefereeDeps = {
  /** Directory holding `launch-marker.json` and `crash-referee-state.json`. */
  stateDir: string;
  /** Optional path to `update-policy.json` (used when no custom `quarantineWriter` is provided). */
  updatePolicyPath?: string | null;
  /** Consecutive evidenced crashes required before quarantine + rollback (default: 2). */
  strikeThreshold?: number;
  fs?: CrashRefereeFileSystem;
  nowMs?: () => number;
  getOsBootTimeMs?: () => number;
  crashEvidenceScanner: CrashEvidenceScanner;
  rollbackRunner?: CrashRollbackRunner | null;
  quarantineWriter?: VersionQuarantineWriter | null;
  versionsEqual?: (left: string, right: string) => boolean;
  logger?: CrashRefereeLogger | null;
};

export type CrashEvaluationOutcome =
  | "no_marker"
  | "corrupt_marker"
  | "previous_boot_healthy"
  | "os_rebooted"
  | "version_changed"
  | "no_crash_evidence"
  | "already_counted"
  | "pending_rollback"
  | "boot_time_unavailable"
  | "crash_strike_recorded"
  | "threshold_reached";

export type CrashEvaluationResult = {
  outcome: CrashEvaluationOutcome;
  previousMarker: LaunchMarker | null;
  evaluatedVersion: string | null;
  strikes: number;
  threshold: number;
  evidence: readonly CrashEvidence[];
  quarantined: boolean;
  shouldRollback: boolean;
};

export type BeginBootInput = {
  version: string;
  previousVersion?: string | null;
  pid: number;
};

export type BeginBootDecision = {
  action: "continue" | "rolled_back" | "rollback_failed";
  evaluation: CrashEvaluationResult;
  marker: LaunchMarker | null;
  rollbackResult: CrashRollbackResult | null;
};

export type CrashReferee = {
  readonly stateDir: string;
  readonly markerPath: string;
  readonly statePath: string;
  evaluatePreviousBoot: (options?: { currentVersion?: string | null }) => Promise<CrashEvaluationResult>;
  beginBoot: (input: BeginBootInput) => Promise<BeginBootDecision>;
  markBootHealthy: (options?: { version?: string; pid?: number }) => LaunchMarker | null;
  readLaunchMarker: () => LaunchMarker | null;
  readState: () => CrashRefereeState;
  isVersionQuarantined: (version: string) => boolean;
};

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function parseSemverTuple(version: string): { core: number[]; prerelease: string[] } {
  const withoutBuild = normalizeVersion(version).split("+")[0] ?? "";
  const [coreText = "", prereleaseText = ""] = withoutBuild.split("-", 2);
  return {
    core: coreText.split(".").map((part) => {
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    }),
    prerelease: prereleaseText ? prereleaseText.split(".") : [],
  };
}

/** Zero-dependency normalized version equality (`v1.2.3` === `1.2.3`, `1.2.3-beta.1` !== `1.2.3`). */
export function defaultVersionsEqual(left: string, right: string): boolean {
  const normLeft = normalizeVersion(left);
  const normRight = normalizeVersion(right);
  if (!normLeft || !normRight) return normLeft === normRight;
  if (normLeft === normRight) return true;
  const a = parseSemverTuple(normLeft);
  const b = parseSemverTuple(normRight);
  const coreLen = Math.max(a.core.length, b.core.length, 3);
  for (let i = 0; i < coreLen; i += 1) {
    if ((a.core[i] ?? 0) !== (b.core[i] ?? 0)) return false;
  }
  if (a.prerelease.length !== b.prerelease.length) return false;
  return a.prerelease.every((part, i) => part === b.prerelease[i]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "unknown");
}

function parseLaunchMarker(raw: string): LaunchMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== CRASH_REFEREE_SCHEMA_VERSION) return null;
  const version = nonEmptyString(parsed.version);
  const startedAtMs = finiteNumber(parsed.startedAtMs);
  const osBootTimeMs = finiteNumber(parsed.osBootTimeMs);
  if (!version || startedAtMs === null || osBootTimeMs === null) return null;
  if (parsed.previousVersion !== null && parsed.previousVersion !== undefined && typeof parsed.previousVersion !== "string") {
    return null;
  }
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
  if (typeof parsed.healthy !== "boolean") return null;
  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    version,
    previousVersion: nonEmptyString(parsed.previousVersion),
    startedAtMs,
    osBootTimeMs,
    pid: parsed.pid,
    healthy: parsed.healthy,
    healthyAtMs: finiteNumber(parsed.healthyAtMs),
  };
}

function emptyRefereeState(): CrashRefereeState {
  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    strikes: null,
    consumedEvidenceIds: [],
    countedLaunchKeys: [],
    pendingRollback: null,
    quarantinedVersions: [],
    lastRollback: null,
  };
}

function launchMarkerKey(marker: LaunchMarker): string {
  return `${normalizeVersion(marker.version)}:${marker.pid}:${Math.trunc(marker.startedAtMs)}`;
}

function parseRefereeState(raw: string): CrashRefereeState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== CRASH_REFEREE_SCHEMA_VERSION) return null;

  let strikes: CrashStrikeRecord | null = null;
  if (isPlainObject(parsed.strikes)) {
    const version = nonEmptyString(parsed.strikes.version);
    const lastCrashAtMs = finiteNumber(parsed.strikes.lastCrashAtMs);
    if (
      version
      && lastCrashAtMs !== null
      && typeof parsed.strikes.count === "number"
      && Number.isInteger(parsed.strikes.count)
      && parsed.strikes.count >= 0
    ) {
      strikes = { version, count: parsed.strikes.count, lastCrashAtMs, evidenceIds: stringList(parsed.strikes.evidenceIds) };
    }
  }

  const quarantinedVersions: QuarantinedVersionRecord[] = [];
  if (Array.isArray(parsed.quarantinedVersions)) {
    for (const item of parsed.quarantinedVersions) {
      if (!isPlainObject(item)) continue;
      const version = nonEmptyString(item.version);
      const quarantinedAtMs = finiteNumber(item.quarantinedAtMs);
      if (!version || quarantinedAtMs === null || typeof item.strikeCount !== "number" || !Number.isInteger(item.strikeCount)) {
        continue;
      }
      quarantinedVersions.push({
        version,
        quarantinedAtMs,
        strikeCount: item.strikeCount,
        fallbackVersion: nonEmptyString(item.fallbackVersion),
        reason: typeof item.reason === "string" ? item.reason : "consecutive_pre_window_crashes",
        evidenceIds: stringList(item.evidenceIds),
      });
    }
  }

  let lastRollback: RollbackAuditRecord | null = null;
  if (isPlainObject(parsed.lastRollback)) {
    const attemptedAtMs = finiteNumber(parsed.lastRollback.attemptedAtMs);
    if (
      attemptedAtMs !== null
      && typeof parsed.lastRollback.brokenVersion === "string"
      && typeof parsed.lastRollback.ok === "boolean"
      && typeof parsed.lastRollback.reason === "string"
    ) {
      lastRollback = {
        attemptedAtMs,
        brokenVersion: parsed.lastRollback.brokenVersion,
        fallbackVersion: typeof parsed.lastRollback.fallbackVersion === "string" ? parsed.lastRollback.fallbackVersion : null,
        ok: parsed.lastRollback.ok,
        reason: parsed.lastRollback.reason,
        ...(typeof parsed.lastRollback.detail === "string" ? { detail: parsed.lastRollback.detail } : {}),
      };
    }
  }

  let pendingRollback: PendingRollbackRecord | null = null;
  if (isPlainObject(parsed.pendingRollback)) {
    const p = parsed.pendingRollback;
    const brokenVersion = nonEmptyString(p.brokenVersion);
    const createdAtMs = finiteNumber(p.createdAtMs);
    if (brokenVersion && createdAtMs !== null && typeof p.strikeCount === "number" && Number.isInteger(p.strikeCount) && p.strikeCount > 0) {
      pendingRollback = {
        brokenVersion,
        fallbackVersion: nonEmptyString(p.fallbackVersion),
        strikeCount: p.strikeCount,
        evidenceIds: stringList(p.evidenceIds),
        createdAtMs,
      };
    }
  }

  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    strikes,
    consumedEvidenceIds: stringList(parsed.consumedEvidenceIds).slice(-MAX_CONSUMED_EVIDENCE_IDS),
    countedLaunchKeys: stringList(parsed.countedLaunchKeys).slice(-MAX_COUNTED_LAUNCH_KEYS),
    pendingRollback,
    quarantinedVersions,
    lastRollback,
  };
}

function retryWindowsSyncLock(operation: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      operation();
      return;
    } catch (error) {
      const waitMs = WINDOWS_LOCK_RETRY_WAITS_MS[attempt];
      if (process.platform !== "win32" || !WINDOWS_TRANSIENT_LOCK_CODES.has(errorCodeOf(error)) || waitMs === undefined) {
        throw error;
      }
      if (waitMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      }
    }
  }
}

function writeTextAtomicDurableSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some filesystems do not support fsync; atomic rename still prevents torn JSON.
    }
    fs.closeSync(fd);
    fd = null;
    retryWindowsSyncLock(() => fs.renameSync(tempPath, filePath));

    if (process.platform !== "win32") {
      let dirFd: number | null = null;
      try {
        dirFd = fs.openSync(dir, "r");
        fs.fsyncSync(dirFd);
      } catch {
        // Directory fsync is best-effort.
      } finally {
        if (dirFd !== null) {
          try {
            fs.closeSync(dirFd);
          } catch {
            // Best-effort close.
          }
        }
      }
    }
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve original write error.
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Preserve original write error.
    }
    throw error;
  }
}

/** Default Node.js filesystem adapter with fsync + Windows transient lock retry. */
export function createNodeCrashRefereeFileSystem(logger?: CrashRefereeLogger | null): CrashRefereeFileSystem {
  return {
    readText(filePath: string): string | null {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch (error) {
        if (errorCodeOf(error) === "ENOENT") return null;
        throw error;
      }
    },
    writeTextAtomic: writeTextAtomicDurableSync,
    removeFile(filePath: string): void {
      try {
        retryWindowsSyncLock(() => fs.rmSync(filePath, { force: true }));
      } catch (error) {
        logger?.warn("crashReferee.file_remove_failed", { filePath, error: errorMessageOf(error) });
      }
    },
  };
}

/** Parse macOS `sysctl -n kern.boottime` output into epoch milliseconds, or null if unparseable. */
export function parseMacOsKernBootTimeMs(sysctlOutput: string): number | null {
  const match = /sec\s*=\s*(\d+)(?:,\s*usec\s*=\s*(\d+))?/i.exec(sysctlOutput);
  if (!match) return null;
  const sec = Number.parseInt(match[1] ?? "", 10);
  const usec = match[2] ? Number.parseInt(match[2], 10) : 0;
  if (!Number.isFinite(sec) || sec <= 0 || !Number.isFinite(usec) || usec < 0) return null;
  return sec * 1000 + Math.floor(usec / 1000);
}

/**
 * Resolve host OS boot timestamp in epoch milliseconds.
 * On macOS prefers `kern.boottime` (immune to sleep-clock drift); falls back to
 * `nowMs - os.uptime() * 1000` on Windows, Linux, or if `sysctl` is unavailable.
 */
export function resolveOsBootTimeMs(options: {
  platform?: NodeJS.Platform;
  nowMs?: () => number;
  uptimeSeconds?: () => number;
  readMacKernBootTime?: () => string | null;
} = {}): number {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    const raw = options.readMacKernBootTime
      ? options.readMacKernBootTime()
      : (() => {
        try {
          const result = spawnSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], {
            encoding: "utf8",
            timeout: SYSCTL_BOOTTIME_TIMEOUT_MS,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          });
          return result.status === 0 && typeof result.stdout === "string" ? result.stdout : null;
        } catch {
          return null;
        }
      })();
    const parsed = raw ? parseMacOsKernBootTimeMs(raw) : null;
    if (parsed !== null) return parsed;
  }
  const now = (options.nowMs ?? Date.now)();
  const uptime = (options.uptimeSeconds ?? os.uptime)();
  if (!Number.isFinite(now) || !Number.isFinite(uptime) || uptime < 0) return Number.NaN;
  return Math.floor(now - uptime * 1000);
}

/**
 * Check whether a macOS DiagnosticReports filename belongs to one of the
 * expected main-process app names (prefix boundary `-`, `_`, or `.`, excluding
 * Electron helper processes like `ADE Helper (Renderer)`).
 */
export function matchesMacOsCrashReportName(
  fileName: string,
  appProcessNames: readonly string[],
): string | null {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith(".ips") && !lower.endsWith(".crash")) return null;
  for (const rawName of appProcessNames) {
    const name = rawName.trim();
    if (!name) continue;
    const prefix = name.toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const boundary = lower.charAt(prefix.length);
    if (boundary === "-" || boundary === "_" || boundary === ".") return name;
  }
  return null;
}

/** Filter out non-crash macOS `.ips` diagnostics (wakeups, spins, memory resource reports). */
function isMacOsIpsCrashReport(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith(".ips")) return true;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return false;
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!firstLine.startsWith("{")) return true;
    const header = JSON.parse(firstLine) as { bug_type?: unknown };
    return header.bug_type == null || MACOS_CRASH_IPS_BUG_TYPES.has(String(header.bug_type).trim());
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Read-only handle.
      }
    }
  }
}

export type NodeCrashEvidenceScannerOptions = {
  /** Crashpad root dirs (`completed/`, `pending/`, `reports/`, and the root are scanned for `.dmp`). */
  crashpadDirs?: readonly string[];
  macOsDiagnosticReportDirs?: readonly string[];
  /** Main-process names matched against macOS `.ips` / `.crash` filenames (e.g. `["ADE", "DAEX"]`). */
  appProcessNames?: readonly string[];
  platform?: NodeJS.Platform;
  homeDir?: string;
  logger?: CrashRefereeLogger | null;
};

/** Default OS crash-evidence scanner (Crashpad `.dmp` + macOS DiagnosticReports `.ips`/`.crash`). */
export function createNodeCrashEvidenceScanner(
  options: NodeCrashEvidenceScannerOptions,
): CrashEvidenceScanner {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const appProcessNames = options.appProcessNames ?? [];
  const macDirs = options.macOsDiagnosticReportDirs ?? (
    platform === "darwin"
      ? [path.join(homeDir, "Library", "Logs", "DiagnosticReports"), "/Library/Logs/DiagnosticReports"]
      : []
  );

  const readDirOrEmpty = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") {
        options.logger?.debug?.("crashReferee.evidence_dir_unreadable", { dir, error: errorMessageOf(error) });
      }
      return [];
    }
  };

  return {
    scanSince(sinceMs: number): CrashEvidence[] {
      const results: CrashEvidence[] = [];
      const seenPaths = new Set<string>();

      const inspectFile = (fullPath: string): fs.Stats | null => {
        if (seenPaths.has(fullPath)) return null;
        seenPaths.add(fullPath);
        try {
          const stat = fs.statSync(fullPath);
          return stat.isFile() && stat.size > 0 && stat.mtimeMs >= sinceMs ? stat : null;
        } catch {
          return null;
        }
      };

      for (const root of options.crashpadDirs ?? []) {
        if (!root) continue;
        for (const sub of [root, path.join(root, "completed"), path.join(root, "pending"), path.join(root, "reports")]) {
          for (const entry of readDirOrEmpty(sub)) {
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".dmp")) continue;
            const fullPath = path.join(sub, entry.name);
            const stat = inspectFile(fullPath);
            if (!stat) continue;
            results.push({
              id: `crashpad:${entry.name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
              kind: "crashpad_minidump",
              path: fullPath,
              timestampMs: stat.mtimeMs,
            });
          }
        }
      }

      if (platform === "darwin" && appProcessNames.length > 0) {
        for (const dir of macDirs) {
          for (const entry of readDirOrEmpty(dir)) {
            if (!entry.isFile()) continue;
            const matchedProcess = matchesMacOsCrashReportName(entry.name, appProcessNames);
            if (!matchedProcess) continue;
            const fullPath = path.join(dir, entry.name);
            const stat = inspectFile(fullPath);
            if (!stat || !isMacOsIpsCrashReport(fullPath)) continue;
            results.push({
              id: `macos:${entry.name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
              kind: "macos_crash_report",
              path: fullPath,
              timestampMs: stat.mtimeMs,
              processName: matchedProcess,
            });
          }
        }
      }

      results.sort((a, b) => a.timestampMs - b.timestampMs || a.id.localeCompare(b.id));
      return results;
    },
  };
}

/** Quarantine writer updating `update-policy.json` (`skippedVersions` + metadata) while preserving other keys. */
export function createUpdatePolicyQuarantineWriter(options: {
  policyPath: string;
  fs?: CrashRefereeFileSystem;
  versionsEqual?: (left: string, right: string) => boolean;
  logger?: CrashRefereeLogger | null;
}): VersionQuarantineWriter {
  const fileSystem = options.fs ?? createNodeCrashRefereeFileSystem(options.logger);
  const versionsEqual = options.versionsEqual ?? defaultVersionsEqual;

  return {
    quarantineVersion(input): void {
      let existing: UpdatePolicyDocument = {};
      const raw = fileSystem.readText(options.policyPath);
      if (raw !== null) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isPlainObject(parsed)) {
            existing = { ...parsed };
          } else {
            options.logger?.warn("crashReferee.update_policy_corrupt", { path: options.policyPath });
          }
        } catch {
          options.logger?.warn("crashReferee.update_policy_corrupt", { path: options.policyPath });
        }
      }

      const skipped: unknown[] = Array.isArray(existing.skippedVersions)
        ? (existing.skippedVersions as unknown[]).filter((entry: unknown) => {
          if (typeof entry === "string") return entry.trim().length > 0;
          if (isPlainObject(entry) && typeof entry.version === "string") return entry.version.trim().length > 0;
          return false;
        })
        : [];
      const alreadySkipped = skipped.some((entry: unknown) => {
        const candidate = typeof entry === "string"
          ? entry
          : isPlainObject(entry) && typeof entry.version === "string"
            ? entry.version
            : "";
        return candidate ? versionsEqual(candidate, input.version) : false;
      });
      if (!alreadySkipped) {
        skipped.push(input.version);
      }

      const quarantinedMap = isPlainObject(existing.quarantinedVersions)
        ? { ...(existing.quarantinedVersions as NonNullable<UpdatePolicyDocument["quarantinedVersions"]>) }
        : {};
      quarantinedMap[input.version] = {
        quarantinedAt: new Date(input.quarantinedAtMs).toISOString(),
        reason: input.reason,
        strikeCount: input.strikeCount,
        fallbackVersion: input.fallbackVersion,
      };

      const next: UpdatePolicyDocument = {
        ...existing,
        skippedVersions: skipped as UpdatePolicyDocument["skippedVersions"],
        quarantinedVersions: quarantinedMap,
      };
      fileSystem.writeTextAtomic(options.policyPath, `${JSON.stringify(next, null, 2)}\n`);
    },
  };
}

/** Create a pure, dependency-injected pre-window crash referee instance. */
export function createCrashReferee(deps: CrashRefereeDeps): CrashReferee {
  const fileSystem = deps.fs ?? createNodeCrashRefereeFileSystem(deps.logger);
  const nowMs = deps.nowMs ?? Date.now;
  const getOsBootTimeMs = deps.getOsBootTimeMs ?? (() => resolveOsBootTimeMs({ nowMs }));
  const versionsEqual = deps.versionsEqual ?? defaultVersionsEqual;
  const threshold = Math.max(1, Math.trunc(deps.strikeThreshold ?? DEFAULT_CRASH_STRIKE_THRESHOLD));
  const markerPath = path.join(deps.stateDir, LAUNCH_MARKER_FILE);
  const statePath = path.join(deps.stateDir, CRASH_REFEREE_STATE_FILE);
  const quarantineWriter = deps.quarantineWriter
    ?? (deps.updatePolicyPath
      ? createUpdatePolicyQuarantineWriter({
        policyPath: deps.updatePolicyPath,
        fs: fileSystem,
        versionsEqual,
        logger: deps.logger,
      })
      : null);

  const readLaunchMarkerRaw = (): { exists: boolean; marker: LaunchMarker | null } => {
    const raw = fileSystem.readText(markerPath);
    return raw === null ? { exists: false, marker: null } : { exists: true, marker: parseLaunchMarker(raw) };
  };
  const readLaunchMarker = (): LaunchMarker | null => readLaunchMarkerRaw().marker;

  const readState = (): CrashRefereeState => {
    const raw = fileSystem.readText(statePath);
    if (raw === null) return emptyRefereeState();
    const parsed = parseRefereeState(raw);
    if (!parsed) {
      deps.logger?.warn("crashReferee.state_corrupt", { statePath });
      return emptyRefereeState();
    }
    return parsed;
  };

  const writeState = (state: CrashRefereeState): void => {
    const normalized: CrashRefereeState = {
      ...state,
      consumedEvidenceIds: state.consumedEvidenceIds.slice(-MAX_CONSUMED_EVIDENCE_IDS),
      countedLaunchKeys: state.countedLaunchKeys.slice(-MAX_COUNTED_LAUNCH_KEYS),
    };
    fileSystem.writeTextAtomic(statePath, `${JSON.stringify(normalized, null, 2)}\n`);
  };

  const writeMarker = (marker: LaunchMarker): void => {
    fileSystem.writeTextAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  };

  const makeMarker = (version: string, previousVersion: string | null, pid: number): LaunchMarker => {
    const bootTime = getOsBootTimeMs();
    return {
      schema: CRASH_REFEREE_SCHEMA_VERSION,
      version,
      previousVersion,
      startedAtMs: nowMs(),
      osBootTimeMs: Number.isFinite(bootTime) ? bootTime : 0,
      pid,
      healthy: false,
      healthyAtMs: null,
    };
  };

  const evalResult = (
    outcome: CrashEvaluationOutcome,
    previousMarker: LaunchMarker | null,
    evaluatedVersion: string | null,
    strikes: number,
    extra: Partial<Pick<CrashEvaluationResult, "evidence" | "quarantined" | "shouldRollback">> = {},
  ): CrashEvaluationResult => ({
    outcome,
    previousMarker,
    evaluatedVersion,
    strikes,
    threshold,
    evidence: extra.evidence ?? [],
    quarantined: extra.quarantined ?? false,
    shouldRollback: extra.shouldRollback ?? false,
  });

  const strikesForVersion = (state: CrashRefereeState, version: string): number =>
    state.strikes && versionsEqual(state.strikes.version, version) ? state.strikes.count : 0;

  const evaluatePreviousBoot = async (
    options: { currentVersion?: string | null } = {},
  ): Promise<CrashEvaluationResult> => {
    const currentVersion = nonEmptyString(options.currentVersion);
    const state = readState();
    const { exists, marker: previousMarker } = readLaunchMarkerRaw();

    const resetStrikesIfVersionChanged = () => {
      let dirty = false;
      if (currentVersion && state.strikes && !versionsEqual(state.strikes.version, currentVersion)) {
        state.strikes = null;
        dirty = true;
      }
      if (currentVersion && state.pendingRollback && !versionsEqual(state.pendingRollback.brokenVersion, currentVersion)) {
        state.pendingRollback = null;
        dirty = true;
      }
      if (dirty) writeState(state);
    };

    // Durable threshold rollback: if a previous evaluation reached the strike
    // threshold and persisted `pendingRollback` before rollback completed (e.g.
    // watchdog evaluated or process died mid-handoff), honor it before checking
    // for new evidence so the broken version cannot slip through.
    if (state.pendingRollback) {
      const targetVersion = currentVersion ?? previousMarker?.version ?? null;
      if (targetVersion && versionsEqual(state.pendingRollback.brokenVersion, targetVersion)) {
        return evalResult("pending_rollback", previousMarker, state.pendingRollback.brokenVersion, state.pendingRollback.strikeCount, {
          quarantined: true,
          shouldRollback: true,
        });
      }
      if (currentVersion && !versionsEqual(state.pendingRollback.brokenVersion, currentVersion)) {
        state.pendingRollback = null;
        writeState(state);
      }
    }

    if (!exists) {
      resetStrikesIfVersionChanged();
      return evalResult("no_marker", null, currentVersion, state.strikes?.count ?? 0);
    }
    if (!previousMarker) {
      deps.logger?.warn("crashReferee.marker_corrupt", { markerPath });
      resetStrikesIfVersionChanged();
      return evalResult("corrupt_marker", null, currentVersion, state.strikes?.count ?? 0);
    }
    if (previousMarker.healthy) {
      if (state.strikes !== null) {
        state.strikes = null;
        writeState(state);
      }
      return evalResult("previous_boot_healthy", previousMarker, previousMarker.version, 0);
    }
    if (currentVersion && !versionsEqual(previousMarker.version, currentVersion)) {
      if (state.strikes !== null) {
        state.strikes = null;
        writeState(state);
      }
      deps.logger?.info("crashReferee.version_changed_reset", {
        previousVersion: previousMarker.version,
        currentVersion,
      });
      return evalResult("version_changed", previousMarker, currentVersion, 0);
    }

    // Condition 1: Discard unhealed marker across a host reboot.
    const currentOsBootTimeMs = getOsBootTimeMs();
    const existingCount = strikesForVersion(state, previousMarker.version);
    const markerKey = launchMarkerKey(previousMarker);
    if (state.countedLaunchKeys.includes(markerKey)) {
      deps.logger?.info("crashReferee.launch_already_counted", {
        version: previousMarker.version,
        pid: previousMarker.pid,
        startedAtMs: previousMarker.startedAtMs,
      });
      return evalResult("already_counted", previousMarker, previousMarker.version, existingCount);
    }
    if (!Number.isFinite(currentOsBootTimeMs)) {
      deps.logger?.warn("crashReferee.os_boot_time_unavailable", { markerVersion: previousMarker.version });
      return evalResult("boot_time_unavailable", previousMarker, previousMarker.version, existingCount);
    }
    if (previousMarker.startedAtMs < currentOsBootTimeMs) {
      deps.logger?.info("crashReferee.discarded_os_reboot", {
        version: previousMarker.version,
        startedAtMs: previousMarker.startedAtMs,
        currentOsBootTimeMs,
      });
      return evalResult("os_rebooted", previousMarker, previousMarker.version, existingCount);
    }

    // Condition 2: Require concrete, unconsumed crash evidence newer than `startedAtMs`.
    let scanned: readonly CrashEvidence[];
    try {
      scanned = await deps.crashEvidenceScanner.scanSince(previousMarker.startedAtMs);
    } catch (error) {
      deps.logger?.warn("crashReferee.evidence_scan_failed", {
        version: previousMarker.version,
        error: errorMessageOf(error),
      });
      return evalResult("no_crash_evidence", previousMarker, previousMarker.version, existingCount);
    }

    const consumed = new Set(state.consumedEvidenceIds);
    const freshEvidence = scanned.filter(
      (item) => Number.isFinite(item.timestampMs) && item.timestampMs >= previousMarker.startedAtMs && !consumed.has(item.id),
    );
    if (freshEvidence.length === 0) {
      deps.logger?.info("crashReferee.discarded_no_evidence", {
        version: previousMarker.version,
        startedAtMs: previousMarker.startedAtMs,
      });
      return evalResult("no_crash_evidence", previousMarker, previousMarker.version, existingCount);
    }

    // Condition 3: Consecutive strikes for this exact version.
    const sameVersionPrior = state.strikes && versionsEqual(state.strikes.version, previousMarker.version) ? state.strikes : null;
    const nextCount = (sameVersionPrior?.count ?? 0) + 1;
    const latestCrashAtMs = freshEvidence.reduce((max, entry) => Math.max(max, entry.timestampMs), previousMarker.startedAtMs);
    const newIds = freshEvidence.map((entry) => entry.id);
    const mergedEvidenceIds = [...(sameVersionPrior?.evidenceIds ?? []), ...newIds];

    state.strikes = { version: previousMarker.version, count: nextCount, lastCrashAtMs: latestCrashAtMs, evidenceIds: mergedEvidenceIds };
    state.consumedEvidenceIds = [...state.consumedEvidenceIds, ...newIds].slice(-MAX_CONSUMED_EVIDENCE_IDS);
    state.countedLaunchKeys = [...state.countedLaunchKeys, markerKey].slice(-MAX_COUNTED_LAUNCH_KEYS);

    if (nextCount >= threshold) {
      const quarantinedAtMs = nowMs();
      const reason = `pre_window_crash_threshold_reached:${nextCount}`;
      const record: QuarantinedVersionRecord = {
        version: previousMarker.version,
        quarantinedAtMs,
        strikeCount: nextCount,
        fallbackVersion: previousMarker.previousVersion,
        reason,
        evidenceIds: mergedEvidenceIds,
      };
      const existingIdx = state.quarantinedVersions.findIndex((entry) => versionsEqual(entry.version, previousMarker.version));
      if (existingIdx >= 0) state.quarantinedVersions[existingIdx] = record;
      else state.quarantinedVersions.push(record);
      state.pendingRollback = {
        brokenVersion: previousMarker.version,
        fallbackVersion: previousMarker.previousVersion,
        strikeCount: nextCount,
        evidenceIds: mergedEvidenceIds,
        createdAtMs: quarantinedAtMs,
      };
      writeState(state);

      if (quarantineWriter) {
        try {
          await quarantineWriter.quarantineVersion({
            version: previousMarker.version,
            fallbackVersion: previousMarker.previousVersion,
            strikeCount: nextCount,
            reason,
            quarantinedAtMs,
          });
        } catch (error) {
          deps.logger?.warn("crashReferee.quarantine_policy_write_failed", {
            version: previousMarker.version,
            error: errorMessageOf(error),
          });
        }
      }

      deps.logger?.warn("crashReferee.threshold_reached", {
        version: previousMarker.version,
        fallbackVersion: previousMarker.previousVersion,
        strikes: nextCount,
        threshold,
        evidenceCount: freshEvidence.length,
      });
      return evalResult("threshold_reached", previousMarker, previousMarker.version, nextCount, {
        evidence: freshEvidence,
        quarantined: true,
        shouldRollback: true,
      });
    }

    writeState(state);
    deps.logger?.warn("crashReferee.strike_recorded", {
      version: previousMarker.version,
      strikes: nextCount,
      threshold,
      evidenceCount: freshEvidence.length,
    });
    return evalResult("crash_strike_recorded", previousMarker, previousMarker.version, nextCount, { evidence: freshEvidence });
  };

  const beginBoot = async (input: BeginBootInput): Promise<BeginBootDecision> => {
    const version = input.version.trim();
    const evaluation = await evaluatePreviousBoot({ currentVersion: version });

    if (evaluation.shouldRollback) {
      const pendingBeforeRollback = readState().pendingRollback;
      const fallbackVersion =
        pendingBeforeRollback?.fallbackVersion
        ?? evaluation.previousMarker?.previousVersion
        ?? nonEmptyString(input.previousVersion);
      let rollbackResult: CrashRollbackResult;
      if (!deps.rollbackRunner) {
        rollbackResult = { ok: false, rolledBack: false, reason: "no_rollback_runner", detail: "No rollback runner was configured." };
      } else {
        try {
          rollbackResult = await deps.rollbackRunner.executeRollback({
            brokenVersion: version,
            fallbackVersion,
            strikeCount: evaluation.strikes,
            evidence: evaluation.evidence,
          });
        } catch (error) {
          rollbackResult = { ok: false, rolledBack: false, reason: "rollback_runner_threw", detail: errorMessageOf(error) };
        }
      }

      const state = readState();
      state.pendingRollback = null;
      state.lastRollback = {
        attemptedAtMs: nowMs(),
        brokenVersion: version,
        fallbackVersion,
        ok: rollbackResult.ok && rollbackResult.rolledBack,
        reason: rollbackResult.reason,
        ...(rollbackResult.detail ? { detail: rollbackResult.detail } : {}),
      };
      if (rollbackResult.ok && rollbackResult.rolledBack) {
        state.strikes = null;
        writeState(state);
        fileSystem.removeFile?.(markerPath);
        deps.logger?.warn("crashReferee.rollback_triggered", {
          brokenVersion: version,
          fallbackVersion,
          restoredVersion: rollbackResult.restoredVersion ?? fallbackVersion,
        });
        return { action: "rolled_back", evaluation, marker: null, rollbackResult };
      }

      writeState(state);
      deps.logger?.warn("crashReferee.rollback_failed", {
        brokenVersion: version,
        fallbackVersion,
        reason: rollbackResult.reason,
        detail: rollbackResult.detail,
      });
      const marker = makeMarker(version, fallbackVersion, input.pid);
      writeMarker(marker);
      return { action: "rollback_failed", evaluation, marker, rollbackResult };
    }

    const inheritedPrevious =
      evaluation.previousMarker && versionsEqual(evaluation.previousMarker.version, version)
        ? evaluation.previousMarker.previousVersion
        : null;
    const marker = makeMarker(version, nonEmptyString(input.previousVersion) ?? inheritedPrevious, input.pid);
    writeMarker(marker);
    return { action: "continue", evaluation, marker, rollbackResult: null };
  };

  const markBootHealthy = (options: { version?: string; pid?: number } = {}): LaunchMarker | null => {
    const existing = readLaunchMarker();
    if (!existing) return null;
    if (options.version && !versionsEqual(existing.version, options.version)) return existing;
    if (options.pid !== undefined && existing.pid !== options.pid) return existing;

    const updated: LaunchMarker = { ...existing, healthy: true, healthyAtMs: nowMs() };
    writeMarker(updated);

    const state = readState();
    if (state.strikes !== null) {
      state.strikes = null;
      writeState(state);
    }
    deps.logger?.info("crashReferee.boot_healthy", {
      version: updated.version,
      elapsedMs: Math.max(0, (updated.healthyAtMs ?? updated.startedAtMs) - updated.startedAtMs),
    });
    return updated;
  };

  const isVersionQuarantined = (version: string): boolean =>
    readState().quarantinedVersions.some((entry) => versionsEqual(entry.version, version));

  return {
    stateDir: deps.stateDir,
    markerPath,
    statePath,
    evaluatePreviousBoot,
    beginBoot,
    markBootHealthy,
    readLaunchMarker,
    readState,
    isVersionQuarantined,
  };
}
