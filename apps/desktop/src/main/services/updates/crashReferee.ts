import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Pre-window crash referee for desktop auto-updates.
 *
 * Designed to be 100% app-agnostic and SDK-extractable (zero Electron or
 * product-specific imports): all filesystem, OS boot time, crash-evidence
 * scanning, policy quarantine, and rollback execution are injected behind small
 * typed adapters, with Node/OS default adapters exported alongside the core.
 *
 * False-positive prevention contract:
 * An unhealed launch marker (`healthy: false`) counts as a crash strike ONLY IF
 * ALL three conditions hold:
 *   1. `marker.startedAtMs >= currentOsBootTimeMs` (otherwise the host rebooted
 *      mid-launch — discarded without counting).
 *   2. Concrete OS/Crashpad crash evidence exists newer than `marker.startedAtMs`
 *      (a non-empty Crashpad `.dmp` or matching macOS `.ips`/`.crash` report)
 *      that has not already been consumed by a prior strike. Clean quits and
 *      Force Quits produce no crash evidence, so they NEVER count.
 *   3. Strikes accrue consecutively for the exact same version. A healthy boot
 *      or version change resets the strike counter. Only reaching the threshold
 *      (default: 2 consecutive evidenced crashes) triggers quarantine + rollback.
 */

export const CRASH_REFEREE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CRASH_STRIKE_THRESHOLD = 2;
export const LAUNCH_MARKER_FILE = "launch-marker.json";
export const CRASH_REFEREE_STATE_FILE = "crash-referee-state.json";
export const UPDATE_POLICY_FILE = "update-policy.json";

const MAX_CONSUMED_EVIDENCE_IDS = 32;
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_RETRY_WAITS_MS = [0, 0, 1, 2, 4, 8, 16];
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
  /** Stable identifier used to ensure one crash artifact is never counted twice. */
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

export type CrashRefereeState = {
  schema: typeof CRASH_REFEREE_SCHEMA_VERSION;
  strikes: CrashStrikeRecord | null;
  consumedEvidenceIds: string[];
  quarantinedVersions: QuarantinedVersionRecord[];
  lastRollback: RollbackAuditRecord | null;
};

/**
 * Policy file shape compatible with `~/.ade/update-policy.json` (`skippedVersions`).
 * Unknown top-level keys are preserved on read-modify-write so sibling policy
 * owners never lose fields.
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
  /** Crash strike threshold before quarantine + rollback (default: 2). */
  strikeThreshold?: number;
  /** Injectable filesystem adapter (defaults to durable atomic Node fs). */
  fs?: CrashRefereeFileSystem;
  /** Injectable wall-clock timestamp in ms (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Injectable host OS boot timestamp in ms (defaults to `resolveOsBootTimeMs`). */
  getOsBootTimeMs?: () => number;
  /** Injectable crash report scanner (Crashpad `.dmp` + macOS `.ips`/`.crash`). */
  crashEvidenceScanner: CrashEvidenceScanner;
  /** Optional rollback executor invoked when consecutive evidenced crashes reach threshold. */
  rollbackRunner?: CrashRollbackRunner | null;
  /** Optional custom quarantine writer; defaults to updating `updatePolicyPath` (`skippedVersions`). */
  quarantineWriter?: VersionQuarantineWriter | null;
  /** Optional version equality comparator (defaults to normalized semver comparison). */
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
  /** Evaluate any unhealed launch marker without writing a new boot marker (for external watchdogs/rescue). */
  evaluatePreviousBoot: (options?: { currentVersion?: string | null }) => Promise<CrashEvaluationResult>;
  /** Full in-app startup entry point: evaluates previous boot, runs quarantine + rollback if needed, else writes new launch marker. */
  beginBoot: (input: BeginBootInput) => Promise<BeginBootDecision>;
  /** Mark the current boot healthy once the first window renders cleanly, resetting consecutive crash strikes. */
  markBootHealthy: (options?: { version?: string; pid?: number }) => LaunchMarker | null;
  /** Read current persisted marker, if present and valid. */
  readLaunchMarker: () => LaunchMarker | null;
  /** Read current persisted referee state. */
  readState: () => CrashRefereeState;
  /** Whether a version is recorded as quarantined in referee state. */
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
  for (let i = 0; i < a.prerelease.length; i += 1) {
    if (a.prerelease[i] !== b.prerelease[i]) return false;
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseLaunchMarker(raw: string): LaunchMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.schema !== CRASH_REFEREE_SCHEMA_VERSION) return null;
  if (typeof parsed.version !== "string" || !parsed.version.trim()) return null;
  if (parsed.previousVersion !== null && parsed.previousVersion !== undefined && typeof parsed.previousVersion !== "string") {
    return null;
  }
  if (typeof parsed.startedAtMs !== "number" || !Number.isFinite(parsed.startedAtMs)) return null;
  if (typeof parsed.osBootTimeMs !== "number" || !Number.isFinite(parsed.osBootTimeMs)) return null;
  if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
  if (typeof parsed.healthy !== "boolean") return null;
  const healthyAtMs = typeof parsed.healthyAtMs === "number" && Number.isFinite(parsed.healthyAtMs)
    ? parsed.healthyAtMs
    : null;
  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    version: parsed.version.trim(),
    previousVersion: typeof parsed.previousVersion === "string" && parsed.previousVersion.trim()
      ? parsed.previousVersion.trim()
      : null,
    startedAtMs: parsed.startedAtMs,
    osBootTimeMs: parsed.osBootTimeMs,
    pid: parsed.pid,
    healthy: parsed.healthy,
    healthyAtMs,
  };
}

function emptyRefereeState(): CrashRefereeState {
  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    strikes: null,
    consumedEvidenceIds: [],
    quarantinedVersions: [],
    lastRollback: null,
  };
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
    const s = parsed.strikes;
    if (
      typeof s.version === "string"
      && s.version.trim()
      && typeof s.count === "number"
      && Number.isInteger(s.count)
      && s.count >= 0
      && typeof s.lastCrashAtMs === "number"
      && Number.isFinite(s.lastCrashAtMs)
    ) {
      strikes = {
        version: s.version.trim(),
        count: s.count,
        lastCrashAtMs: s.lastCrashAtMs,
        evidenceIds: Array.isArray(s.evidenceIds)
          ? s.evidenceIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
          : [],
      };
    }
  }

  const consumedEvidenceIds = Array.isArray(parsed.consumedEvidenceIds)
    ? parsed.consumedEvidenceIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];

  const quarantinedVersions: QuarantinedVersionRecord[] = [];
  if (Array.isArray(parsed.quarantinedVersions)) {
    for (const item of parsed.quarantinedVersions) {
      if (!isPlainObject(item)) continue;
      if (typeof item.version !== "string" || !item.version.trim()) continue;
      if (typeof item.quarantinedAtMs !== "number" || !Number.isFinite(item.quarantinedAtMs)) continue;
      if (typeof item.strikeCount !== "number" || !Number.isInteger(item.strikeCount)) continue;
      quarantinedVersions.push({
        version: item.version.trim(),
        quarantinedAtMs: item.quarantinedAtMs,
        strikeCount: item.strikeCount,
        fallbackVersion: typeof item.fallbackVersion === "string" && item.fallbackVersion.trim()
          ? item.fallbackVersion.trim()
          : null,
        reason: typeof item.reason === "string" ? item.reason : "consecutive_pre_window_crashes",
        evidenceIds: Array.isArray(item.evidenceIds)
          ? item.evidenceIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
          : [],
      });
    }
  }

  let lastRollback: RollbackAuditRecord | null = null;
  if (isPlainObject(parsed.lastRollback)) {
    const r = parsed.lastRollback;
    if (
      typeof r.attemptedAtMs === "number"
      && Number.isFinite(r.attemptedAtMs)
      && typeof r.brokenVersion === "string"
      && typeof r.ok === "boolean"
      && typeof r.reason === "string"
    ) {
      lastRollback = {
        attemptedAtMs: r.attemptedAtMs,
        brokenVersion: r.brokenVersion,
        fallbackVersion: typeof r.fallbackVersion === "string" ? r.fallbackVersion : null,
        ok: r.ok,
        reason: r.reason,
        ...(typeof r.detail === "string" ? { detail: r.detail } : {}),
      };
    }
  }

  return {
    schema: CRASH_REFEREE_SCHEMA_VERSION,
    strikes,
    consumedEvidenceIds: consumedEvidenceIds.slice(-MAX_CONSUMED_EVIDENCE_IDS),
    quarantinedVersions,
    lastRollback,
  };
}

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

function writeTextAtomicDurableSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some filesystems do not support fsync; atomic rename still protects against torn JSON.
    }
    fs.closeSync(fd);
    fd = null;

    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tempPath, filePath);
        break;
      } catch (error) {
        const code = errorCodeOf(error);
        if (
          process.platform !== "win32"
          || !WINDOWS_TRANSIENT_RENAME_CODES.has(code)
          || attempt >= WINDOWS_RENAME_RETRY_WAITS_MS.length
        ) {
          throw error;
        }
        const waitMs = WINDOWS_RENAME_RETRY_WAITS_MS[attempt]!;
        if (waitMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
        }
      }
    }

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
export function createNodeCrashRefereeFileSystem(): CrashRefereeFileSystem {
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
        fs.rmSync(filePath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

/**
 * Parse macOS `sysctl -n kern.boottime` output (`{ sec = 1700000000, usec = 123456 } ...`)
 * into a Unix epoch timestamp in milliseconds, or null if unparseable.
 */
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
 * expected main-process app names (exact prefix boundary before `-`, `_`, or `.`,
 * excluding Electron helper processes like `ADE Helper (Renderer)`).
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
    if (boundary === "-" || boundary === "_" || boundary === ".") {
      return name;
    }
  }
  return null;
}

/**
 * Inspect the optional JSON header on line 1 of a macOS `.ips` report so
 * non-crash diagnostics (excessive wakeups, memory resource, spin reports)
 * are never miscounted as crashes. Returns `true` when the file is a crash
 * report or has no JSON header (legacy / synthetic `.ips`).
 */
function isMacOsIpsCrashReport(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith(".ips")) return true;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return false;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!firstLine.startsWith("{")) return true;
    const header = JSON.parse(firstLine) as { bug_type?: unknown };
    if (header.bug_type === undefined || header.bug_type === null) return true;
    return MACOS_CRASH_IPS_BUG_TYPES.has(String(header.bug_type).trim());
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
  /** Crashpad root directories (`completed/`, `pending/`, `reports/`, and the root itself are scanned for `.dmp`). */
  crashpadDirs?: readonly string[];
  /** macOS DiagnosticReports directories (defaults to `~/Library/Logs/DiagnosticReports` and `/Library/Logs/DiagnosticReports` on darwin). */
  macOsDiagnosticReportDirs?: readonly string[];
  /** App main-process names matched against macOS `.ips` / `.crash` filenames (e.g. `["ADE", "DAEX"]`). */
  appProcessNames?: readonly string[];
  platform?: NodeJS.Platform;
  homeDir?: string;
};

/**
 * Default OS crash-evidence scanner.
 *
 * Scans Crashpad minidumps (`.dmp` in `completed/`, `pending/`, `reports/`) on
 * all platforms, plus macOS DiagnosticReports (`.ips` / `.crash`) matching
 * `appProcessNames` on darwin.
 */
export function createNodeCrashEvidenceScanner(
  options: NodeCrashEvidenceScannerOptions,
): CrashEvidenceScanner {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const appProcessNames = options.appProcessNames ?? [];
  const macDirs = options.macOsDiagnosticReportDirs ?? (
    platform === "darwin"
      ? [
        path.join(homeDir, "Library", "Logs", "DiagnosticReports"),
        "/Library/Logs/DiagnosticReports",
      ]
      : []
  );

  return {
    scanSince(sinceMs: number): CrashEvidence[] {
      const results: CrashEvidence[] = [];
      const seenPaths = new Set<string>();

      const scanCrashpadDir = (dir: string) => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".dmp")) continue;
          const fullPath = path.join(dir, entry.name);
          if (seenPaths.has(fullPath)) continue;
          seenPaths.add(fullPath);
          let stat: fs.Stats;
          try {
            stat = fs.statSync(fullPath);
          } catch {
            continue;
          }
          if (!stat.isFile() || stat.size <= 0 || stat.mtimeMs < sinceMs) continue;
          results.push({
            id: `crashpad:${entry.name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
            kind: "crashpad_minidump",
            path: fullPath,
            timestampMs: stat.mtimeMs,
          });
        }
      };

      for (const root of options.crashpadDirs ?? []) {
        if (!root) continue;
        for (const sub of [root, path.join(root, "completed"), path.join(root, "pending"), path.join(root, "reports")]) {
          scanCrashpadDir(sub);
        }
      }

      if (platform === "darwin" && appProcessNames.length > 0) {
        for (const dir of macDirs) {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            const matchedProcess = matchesMacOsCrashReportName(entry.name, appProcessNames);
            if (!matchedProcess) continue;
            const fullPath = path.join(dir, entry.name);
            if (seenPaths.has(fullPath)) continue;
            seenPaths.add(fullPath);
            let stat: fs.Stats;
            try {
              stat = fs.statSync(fullPath);
            } catch {
              continue;
            }
            if (!stat.isFile() || stat.size <= 0 || stat.mtimeMs < sinceMs) continue;
            if (!isMacOsIpsCrashReport(fullPath)) continue;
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

/**
 * Create a quarantine writer that records quarantined versions into an
 * `update-policy.json` file (`skippedVersions` array + `quarantinedVersions`
 * metadata), preserving all unrelated keys in the file.
 */
export function createUpdatePolicyQuarantineWriter(options: {
  policyPath: string;
  fs?: CrashRefereeFileSystem;
  versionsEqual?: (left: string, right: string) => boolean;
  logger?: CrashRefereeLogger | null;
}): VersionQuarantineWriter {
  const fileSystem = options.fs ?? createNodeCrashRefereeFileSystem();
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

      const skipped = Array.isArray(existing.skippedVersions)
        ? existing.skippedVersions.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
      if (!skipped.some((entry) => versionsEqual(entry, input.version))) {
        skipped.push(input.version);
      }

      const quarantinedMap = isPlainObject(existing.quarantinedVersions)
        ? { ...(existing.quarantinedVersions as Record<string, {
          quarantinedAt: string;
          reason: string;
          strikeCount: number;
          fallbackVersion: string | null;
        }>) }
        : {};
      quarantinedMap[input.version] = {
        quarantinedAt: new Date(input.quarantinedAtMs).toISOString(),
        reason: input.reason,
        strikeCount: input.strikeCount,
        fallbackVersion: input.fallbackVersion,
      };

      const next: UpdatePolicyDocument = {
        ...existing,
        skippedVersions: skipped,
        quarantinedVersions: quarantinedMap,
      };
      fileSystem.writeTextAtomic(options.policyPath, `${JSON.stringify(next, null, 2)}\n`);
    },
  };
}

/**
 * Create a pre-window crash referee instance.
 *
 * Pure with respect to all injected dependencies: deterministic in tests with
 * zero timers, sleeps, or Electron globals.
 */
export function createCrashReferee(deps: CrashRefereeDeps): CrashReferee {
  const fileSystem = deps.fs ?? createNodeCrashRefereeFileSystem();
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
    if (raw === null) return { exists: false, marker: null };
    return { exists: true, marker: parseLaunchMarker(raw) };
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
    };
    fileSystem.writeTextAtomic(statePath, `${JSON.stringify(normalized, null, 2)}\n`);
  };

  const writeMarker = (marker: LaunchMarker): void => {
    fileSystem.writeTextAtomic(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  };

  const evaluatePreviousBoot = async (
    options: { currentVersion?: string | null } = {},
  ): Promise<CrashEvaluationResult> => {
    const currentVersion = options.currentVersion?.trim() || null;
    const state = readState();
    const { exists, marker: previousMarker } = readLaunchMarkerRaw();

    const resetStrikesIfVersionChanged = (): boolean => {
      if (currentVersion && state.strikes && !versionsEqual(state.strikes.version, currentVersion)) {
        state.strikes = null;
        writeState(state);
        return true;
      }
      return false;
    };

    if (!exists) {
      resetStrikesIfVersionChanged();
      return {
        outcome: "no_marker",
        previousMarker: null,
        evaluatedVersion: currentVersion,
        strikes: state.strikes?.count ?? 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    if (!previousMarker) {
      deps.logger?.warn("crashReferee.marker_corrupt", { markerPath });
      resetStrikesIfVersionChanged();
      return {
        outcome: "corrupt_marker",
        previousMarker: null,
        evaluatedVersion: currentVersion,
        strikes: state.strikes?.count ?? 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    // Previous boot finished cleanly: clear any leftover strikes for that version.
    if (previousMarker.healthy) {
      if (state.strikes !== null) {
        state.strikes = null;
        writeState(state);
      }
      return {
        outcome: "previous_boot_healthy",
        previousMarker,
        evaluatedVersion: previousMarker.version,
        strikes: 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    // If a different version is now booting, reset consecutive strikes cleanly.
    if (currentVersion && !versionsEqual(previousMarker.version, currentVersion)) {
      if (state.strikes !== null) {
        state.strikes = null;
        writeState(state);
      }
      deps.logger?.info("crashReferee.version_changed_reset", {
        previousVersion: previousMarker.version,
        currentVersion,
      });
      return {
        outcome: "version_changed",
        previousMarker,
        evaluatedVersion: currentVersion,
        strikes: 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    // Condition 1: OS boot time check — discard unhealed marker across a host reboot.
    const currentOsBootTimeMs = getOsBootTimeMs();
    if (!Number.isFinite(currentOsBootTimeMs)) {
      deps.logger?.warn("crashReferee.os_boot_time_unavailable", {
        markerVersion: previousMarker.version,
      });
      return {
        outcome: "boot_time_unavailable",
        previousMarker,
        evaluatedVersion: previousMarker.version,
        strikes: state.strikes && versionsEqual(state.strikes.version, previousMarker.version)
          ? state.strikes.count
          : 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    if (previousMarker.startedAtMs < currentOsBootTimeMs) {
      deps.logger?.info("crashReferee.discarded_os_reboot", {
        version: previousMarker.version,
        startedAtMs: previousMarker.startedAtMs,
        currentOsBootTimeMs,
      });
      return {
        outcome: "os_rebooted",
        previousMarker,
        evaluatedVersion: previousMarker.version,
        strikes: state.strikes && versionsEqual(state.strikes.version, previousMarker.version)
          ? state.strikes.count
          : 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    // Condition 2: Require concrete crash evidence newer than `startedAtMs` that
    // has not already been counted on an earlier boot.
    const consumed = new Set(state.consumedEvidenceIds);
    const scanned = await deps.crashEvidenceScanner.scanSince(previousMarker.startedAtMs);
    const freshEvidence = scanned.filter(
      (item) =>
        Number.isFinite(item.timestampMs)
        && item.timestampMs >= previousMarker.startedAtMs
        && !consumed.has(item.id),
    );

    if (freshEvidence.length === 0) {
      deps.logger?.info("crashReferee.discarded_no_evidence", {
        version: previousMarker.version,
        startedAtMs: previousMarker.startedAtMs,
      });
      return {
        outcome: "no_crash_evidence",
        previousMarker,
        evaluatedVersion: previousMarker.version,
        strikes: state.strikes && versionsEqual(state.strikes.version, previousMarker.version)
          ? state.strikes.count
          : 0,
        threshold,
        evidence: [],
        quarantined: false,
        shouldRollback: false,
      };
    }

    // Condition 3: Consecutive strikes for this exact version.
    const sameVersionPrior = state.strikes && versionsEqual(state.strikes.version, previousMarker.version)
      ? state.strikes
      : null;
    const nextCount = (sameVersionPrior?.count ?? 0) + 1;
    const latestCrashAtMs = freshEvidence.reduce(
      (max, entry) => (entry.timestampMs > max ? entry.timestampMs : max),
      previousMarker.startedAtMs,
    );
    const newIds = freshEvidence.map((entry) => entry.id);
    const mergedEvidenceIds = [...(sameVersionPrior?.evidenceIds ?? []), ...newIds];

    state.strikes = {
      version: previousMarker.version,
      count: nextCount,
      lastCrashAtMs: latestCrashAtMs,
      evidenceIds: mergedEvidenceIds,
    };
    state.consumedEvidenceIds = [...state.consumedEvidenceIds, ...newIds].slice(-MAX_CONSUMED_EVIDENCE_IDS);

    const reachedThreshold = nextCount >= threshold;
    if (reachedThreshold) {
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
      const existingIdx = state.quarantinedVersions.findIndex((entry) =>
        versionsEqual(entry.version, previousMarker.version),
      );
      if (existingIdx >= 0) {
        state.quarantinedVersions[existingIdx] = record;
      } else {
        state.quarantinedVersions.push(record);
      }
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
            error: error instanceof Error ? error.message : String(error),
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

      return {
        outcome: "threshold_reached",
        previousMarker,
        evaluatedVersion: previousMarker.version,
        strikes: nextCount,
        threshold,
        evidence: freshEvidence,
        quarantined: true,
        shouldRollback: true,
      };
    }

    writeState(state);
    deps.logger?.warn("crashReferee.strike_recorded", {
      version: previousMarker.version,
      strikes: nextCount,
      threshold,
      evidenceCount: freshEvidence.length,
    });

    return {
      outcome: "crash_strike_recorded",
      previousMarker,
      evaluatedVersion: previousMarker.version,
      strikes: nextCount,
      threshold,
      evidence: freshEvidence,
      quarantined: false,
      shouldRollback: false,
    };
  };

  const beginBoot = async (input: BeginBootInput): Promise<BeginBootDecision> => {
    const version = input.version.trim();
    const evaluation = await evaluatePreviousBoot({ currentVersion: version });

    if (evaluation.shouldRollback) {
      const fallbackVersion = evaluation.previousMarker?.previousVersion ?? input.previousVersion?.trim() ?? null;
      let rollbackResult: CrashRollbackResult;
      if (!deps.rollbackRunner) {
        rollbackResult = {
          ok: false,
          rolledBack: false,
          reason: "no_rollback_runner",
          detail: "No rollback runner was configured.",
        };
      } else {
        try {
          rollbackResult = await deps.rollbackRunner.executeRollback({
            brokenVersion: version,
            fallbackVersion,
            strikeCount: evaluation.strikes,
            evidence: evaluation.evidence,
          });
        } catch (error) {
          rollbackResult = {
            ok: false,
            rolledBack: false,
            reason: "rollback_runner_threw",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
      }

      const state = readState();
      state.lastRollback = {
        attemptedAtMs: nowMs(),
        brokenVersion: version,
        fallbackVersion,
        ok: rollbackResult.ok && rollbackResult.rolledBack,
        reason: rollbackResult.reason,
        ...(rollbackResult.detail ? { detail: rollbackResult.detail } : {}),
      };
      if (rollbackResult.ok && rollbackResult.rolledBack) {
        // Clear strikes and marker so the restored fallback version starts clean.
        state.strikes = null;
        writeState(state);
        fileSystem.removeFile?.(markerPath);
        deps.logger?.warn("crashReferee.rollback_triggered", {
          brokenVersion: version,
          fallbackVersion,
          restoredVersion: rollbackResult.restoredVersion ?? fallbackVersion,
        });
        return {
          action: "rolled_back",
          evaluation,
          marker: null,
          rollbackResult,
        };
      }

      writeState(state);
      deps.logger?.warn("crashReferee.rollback_failed", {
        brokenVersion: version,
        fallbackVersion,
        reason: rollbackResult.reason,
        detail: rollbackResult.detail,
      });

      // Rollback could not proceed (e.g. corrupted/missing fallback payload).
      // Write a marker for the continuing attempt so the launch stays observable.
      const bootTime = getOsBootTimeMs();
      const marker: LaunchMarker = {
        schema: CRASH_REFEREE_SCHEMA_VERSION,
        version,
        previousVersion: fallbackVersion,
        startedAtMs: nowMs(),
        osBootTimeMs: Number.isFinite(bootTime) ? bootTime : 0,
        pid: input.pid,
        healthy: false,
        healthyAtMs: null,
      };
      writeMarker(marker);
      return {
        action: "rollback_failed",
        evaluation,
        marker,
        rollbackResult,
      };
    }

    const inheritedPrevious =
      evaluation.previousMarker && versionsEqual(evaluation.previousMarker.version, version)
        ? evaluation.previousMarker.previousVersion
        : null;
    const previousVersion = input.previousVersion?.trim() || inheritedPrevious;
    const bootTime = getOsBootTimeMs();
    const marker: LaunchMarker = {
      schema: CRASH_REFEREE_SCHEMA_VERSION,
      version,
      previousVersion,
      startedAtMs: nowMs(),
      osBootTimeMs: Number.isFinite(bootTime) ? bootTime : 0,
      pid: input.pid,
      healthy: false,
      healthyAtMs: null,
    };
    writeMarker(marker);
    return {
      action: "continue",
      evaluation,
      marker,
      rollbackResult: null,
    };
  };

  const markBootHealthy = (options: { version?: string; pid?: number } = {}): LaunchMarker | null => {
    const existing = readLaunchMarker();
    if (!existing) return null;
    if (options.version && !versionsEqual(existing.version, options.version)) return existing;
    if (options.pid !== undefined && existing.pid !== options.pid) return existing;

    const updated: LaunchMarker = {
      ...existing,
      healthy: true,
      healthyAtMs: nowMs(),
    };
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
