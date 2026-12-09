import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { readMacAppBundleInfo, type MacAppBundleInfo } from "../native/nativeHelperPaths";
import { readDiskSpace, type DiskSpaceInfo } from "./autoUpdateErrors";
import {
  defaultVersionsEqual,
  type CrashRefereeLogger,
  type CrashRollbackRequest,
  type CrashRollbackResult,
  type CrashRollbackRunner,
} from "./crashReferee";

/**
 * External crash rescue cache, probation manager, verifier, and rollback runner.
 *
 * Lives STRICTLY OUTSIDE the app bundle / install directory:
 * - macOS / Linux: `~/.ade/rescue/` (or `<ADE_HOME>/rescue/`)
 * - Windows:       `%LOCALAPPDATA%\ADE\rescue\` (never `%TEMP%`, never install dir)
 *
 * Why external:
 * - On macOS, writing over a signed `ADE.app` from a binary inside `ADE.app`
 *   triggers code-signature invalidation and kills the process mid-swap.
 * - On Windows, executing a rescue helper or holding payloads inside the
 *   install directory creates file locks that cause NSIS to fail or abort.
 *
 * Every fallback payload is integrity-verified (SHA-512) and cryptographically
 * signature-verified (macOS `codesign` + Team ID + bundle ID; Windows
 * Authenticode `Valid` + pinned publisher subject) fail-closed before any
 * rollback mutation is permitted.
 */

export const EXTERNAL_RESCUE_SCHEMA_VERSION = 1 as const;
export const RESCUE_MANIFEST_FILE = "rescue-manifest.json";
export const RESCUE_PAYLOADS_DIR = "payloads";
export const RESCUE_STAGING_DIR = "staging";
export const DEFAULT_PROBATION_SOAK_MS = 24 * 60 * 60_000;
export const DEFAULT_RESCUE_SPACE_HEADROOM_BYTES = 512 * 1024 * 1024;
export const DEFAULT_FILE_LOCK_BACKOFF_MS: readonly number[] = [50, 100, 250, 500, 1000];

const TRANSIENT_FILE_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const CODESIGN_TIMEOUT_MS = 180_000;
const EXTRACT_TIMEOUT_MS = 10 * 60_000;
const AUTHENTICODE_TIMEOUT_MS = 60_000;
const TRUSTED_WINDOWS_SYSTEM32_KERNEL_ROOT = String.raw`\\?\GLOBALROOT\SystemRoot\System32`;

export type RescueWindowsTool = "cmd" | "powershell";

const RESCUE_WINDOWS_TOOL_REL: Record<RescueWindowsTool, string> = {
  cmd: "cmd.exe",
  powershell: path.win32.join("WindowsPowerShell", "v1.0", "powershell.exe"),
};

/**
 * Resolve `cmd.exe` / `powershell.exe` through the kernel's `SystemRoot` alias
 * rather than PATH / `SystemRoot` env vars, matching `trustedWindowsTools.ts`.
 */
function resolveTrustedSystem32Tool(tool: RescueWindowsTool, platform: NodeJS.Platform): string {
  const relPath = RESCUE_WINDOWS_TOOL_REL[tool];
  const kernelPath = path.win32.join(TRUSTED_WINDOWS_SYSTEM32_KERNEL_ROOT, relPath);
  if (platform !== "win32") return kernelPath;
  const canonicalRoot = fs.realpathSync.native(TRUSTED_WINDOWS_SYSTEM32_KERNEL_ROOT);
  const canonicalTool = fs.realpathSync.native(kernelPath);
  const expectedTool = path.win32.join(canonicalRoot, relPath);
  const relativeTool = path.win32.relative(canonicalRoot, canonicalTool);
  const escapesRoot =
    relativeTool === ".."
    || relativeTool.startsWith(`..${path.win32.sep}`)
    || path.win32.isAbsolute(relativeTool);
  if (
    path.win32.basename(canonicalRoot).toLowerCase() !== "system32"
    || escapesRoot
    || canonicalTool.toLowerCase() !== expectedTool.toLowerCase()
  ) {
    throw new Error(`Refusing untrusted Windows ${tool} executable: ${canonicalTool}`);
  }
  if (!fs.statSync(canonicalTool).isFile()) {
    throw new Error(`Trusted Windows ${tool} path is not a file: ${canonicalTool}`);
  }
  return canonicalTool;
}

export type RescueSignaturePin =
  | {
    kind: "macos_codesign";
    teamId: string;
    bundleId: string;
    /** Bundle filename inside the expanded ZIP (default: `ADE.app`). */
    appBundleName?: string;
  }
  | {
    kind: "windows_authenticode";
    publisherSubject: string;
  };

export type CachedRescuePayload = {
  schema: typeof EXTERNAL_RESCUE_SCHEMA_VERSION;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  /** Basename inside `<rescueDir>/payloads/`; never a relative or absolute path. */
  fileName: string;
  sizeBytes: number;
  /** Base64-encoded SHA-512 digest matching electron-updater manifests. */
  sha512Base64: string;
  signaturePin: RescueSignaturePin;
  cachedAtMs: number;
};

export type ProbationState = {
  candidateVersion: string;
  fallbackVersion: string;
  startedAtMs: number;
  soakDurationMs: number;
  firstHealthyLaunchAtMs: number | null;
  passed: boolean;
  passedAtMs: number | null;
};

export type ExternalRescueManifest = {
  schema: typeof EXTERNAL_RESCUE_SCHEMA_VERSION;
  fallbackPayload: CachedRescuePayload | null;
  probation: ProbationState | null;
  updatedAtMs: number;
};

export type RescueCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
};

export type RescueCommandRunner = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<RescueCommandResult> | RescueCommandResult;

export type RescueVerificationFailureReason =
  | "rescue_inside_install_dir"
  | "no_cached_payload"
  | "version_mismatch"
  | "invalid_payload_path"
  | "payload_missing"
  | "size_mismatch"
  | "checksum_mismatch"
  | "extract_failed"
  | "signature_invalid"
  | "team_id_mismatch"
  | "bundle_id_mismatch"
  | "bundle_version_mismatch"
  | "publisher_mismatch"
  | "unsupported_platform";

export type VerifyFallbackPayloadResult =
  | {
    ok: true;
    payload: CachedRescuePayload;
    payloadPath: string;
    expandedAppPath?: string;
    cleanupStaging?: () => Promise<void>;
  }
  | {
    ok: false;
    reason: RescueVerificationFailureReason;
    detail: string;
  };

export type StageFallbackPayloadInput = {
  version: string;
  sourcePath: string;
  expectedSha512Base64: string;
  signaturePin: RescueSignaturePin;
  arch?: string;
  /** Optional newly installed version immediately entering probation. */
  candidateVersion?: string | null;
  soakDurationMs?: number;
};

export type StageFallbackPayloadResult =
  | {
    ok: true;
    payload: CachedRescuePayload;
    probation: ProbationState | null;
  }
  | {
    ok: false;
    reason:
      | "rescue_inside_install_dir"
      | "source_missing"
      | "insufficient_space"
      | "checksum_mismatch"
      | "stage_failed";
    detail: string;
    availableBytes?: number;
    requiredBytes?: number;
  };

export type RescueGcResult = {
  deleted: string[];
  preserved: string[];
  inProbation: boolean;
  reason: "in_probation" | "awaiting_probation" | "cleaned" | "nothing_to_clean";
};

export type ExternalCrashRescueDeps = {
  /** Directory strictly outside `installDir` (see `resolveExternalRescueDir`). */
  rescueDir: string;
  /** Installed app bundle (`.../ADE.app` on macOS) or install directory on Windows. */
  installDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fileLockBackoffMs?: readonly number[];
  spaceHeadroomBytes?: number;
  readDiskSpace?: (targetPath: string) => DiskSpaceInfo;
  runCommand?: RescueCommandRunner;
  readMacBundleInfo?: (appPath: string) => MacAppBundleInfo | null;
  resolveWindowsTool?: (tool: RescueWindowsTool) => string;
  stopService?: () => Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
  launchWindowsInstaller?: (args: {
    installerPath: string;
    installerArgs: string[];
    env: NodeJS.ProcessEnv;
  }) => Promise<{ ok: boolean; detail?: string }>;
  relaunchMacApp?: (appPath: string) => Promise<{ ok: boolean; detail?: string }>;
  versionsEqual?: (left: string, right: string) => boolean;
  logger?: CrashRefereeLogger | null;
};

export type ExternalCrashRescue = {
  readonly rescueDir: string;
  readonly installDir: string;
  readonly manifestPath: string;
  readonly payloadsDir: string;
  readManifest: () => ExternalRescueManifest;
  stageFallbackPayload: (input: StageFallbackPayloadInput) => Promise<StageFallbackPayloadResult>;
  beginProbation: (input: {
    candidateVersion: string;
    fallbackVersion: string;
    soakDurationMs?: number;
  }) => Promise<ProbationState>;
  recordHealthyLaunch: (input: { version: string }) => Promise<ProbationState | null>;
  isInProbation: (atMs?: number) => boolean;
  gcExpiredPayloads: (options?: { force?: boolean }) => Promise<RescueGcResult>;
  verifyFallbackPayload: (options?: {
    expectedVersion?: string | null;
    keepExpandedForSwap?: boolean;
  }) => Promise<VerifyFallbackPayloadResult>;
  executeRollback: (request: CrashRollbackRequest) => Promise<CrashRollbackResult>;
};

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code.toUpperCase() : "";
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "unknown");
}

function pathImplFor(platform: NodeJS.Platform, ...samplePaths: string[]): typeof path.win32 | typeof path.posix {
  if (platform === "win32") return path.win32;
  if (samplePaths.some((p) => /^[a-zA-Z]:[\\/]/.test(p) || p.includes("\\"))) return path.win32;
  return path.posix;
}

function normalizeForContainment(
  filePath: string,
  platform: NodeJS.Platform,
  impl: typeof path.win32 | typeof path.posix,
): string {
  const resolved = impl.resolve(filePath);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return platform === "win32" || platform === "darwin" || impl === path.win32 ? trimmed.toLowerCase() : trimmed;
}

/** True when `candidatePath` equals or resides inside `containerDir`. */
export function isPathInsideDir(
  candidatePath: string,
  containerDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const impl = pathImplFor(platform, candidatePath, containerDir);
  const candidate = normalizeForContainment(candidatePath, platform, impl);
  const container = normalizeForContainment(containerDir, platform, impl);
  const rel = impl.relative(container, candidate);
  return rel === "" || (!rel.startsWith("..") && !impl.isAbsolute(rel));
}

/**
 * Enforce that `rescueDir` lives strictly outside `installDir` (and does not
 * contain `installDir`). Protects macOS code signatures and Windows NSIS locks.
 */
export function assertRescueDirOutsideInstallDir(
  rescueDir: string,
  installDir: string,
  platform: NodeJS.Platform = process.platform,
): { ok: true } | { ok: false; detail: string } {
  if (!rescueDir.trim() || !installDir.trim()) {
    return { ok: false, detail: "Rescue directory and install directory must both be non-empty paths." };
  }
  if (isPathInsideDir(rescueDir, installDir, platform) || isPathInsideDir(installDir, rescueDir, platform)) {
    return {
      ok: false,
      detail: `Rescue directory "${rescueDir}" overlaps install directory "${installDir}"; external rescue must live outside the app install folder.`,
    };
  }
  return { ok: true };
}

/**
 * Resolve the external rescue directory strictly outside the app bundle / install folder:
 * - Windows: `%LOCALAPPDATA%\ADE\rescue` (or `rescue-alpha`)
 * - macOS / Linux: `<adeHome>/rescue` (`~/.ade/rescue` / `~/.daex/rescue`)
 */
export function resolveExternalRescueDir(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  adeHome?: string;
  channel?: string | null;
} = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const channel = options.channel?.trim().toLowerCase() || null;
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim()
      || path.win32.join(options.homeDir ?? os.homedir(), "AppData", "Local");
    const folderName = channel === "alpha" ? "rescue-alpha" : "rescue";
    return path.win32.join(localAppData, "ADE", folderName);
  }
  if (options.adeHome?.trim()) {
    return path.posix.join(options.adeHome.trim(), "rescue");
  }
  if (env.ADE_HOME?.trim()) {
    return path.posix.join(env.ADE_HOME.trim(), "rescue");
  }
  if (options.homeDir?.trim()) {
    const homeFolder = channel === "alpha" ? ".ade-alpha" : ".ade";
    return path.posix.join(options.homeDir.trim(), homeFolder, "rescue");
  }
  return path.join(resolveDefaultAdeHome(channel === "alpha" ? "alpha" : null), "rescue");
}

/**
 * Retry a filesystem or installer launch operation when Windows Defender / AV
 * holds a transient `EBUSY`, `EPERM`, or `EACCES` lock.
 */
export async function retryOnFileLock<T>(
  operation: () => Promise<T> | T,
  options: {
    backoffMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, code: string, waitMs: number) => void;
  } = {},
): Promise<T> {
  const backoff = options.backoffMs ?? DEFAULT_FILE_LOCK_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const code = errorCodeOf(error);
      if (!TRANSIENT_FILE_LOCK_CODES.has(code) || attempt >= backoff.length) {
        throw error;
      }
      const waitMs = backoff[attempt]!;
      options.onRetry?.(attempt + 1, code, waitMs);
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }
}

/** Compute base64-encoded SHA-512 of a file via streaming I/O. */
export async function computeFileSha512Base64(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha512");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("base64")));
  });
}

function sha512MatchesConstantTime(actualBase64: string, expectedBase64: string): boolean {
  const a = Buffer.from(actualBase64.trim(), "utf8");
  const b = Buffer.from(expectedBase64.trim(), "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sanitizePayloadFileName(version: string, sourcePath: string): string {
  const ext = path.extname(sourcePath).toLowerCase() || ".bin";
  const safeVersion = version.trim().replace(/[^0-9A-Za-z._-]/g, "_");
  const safeExt = ext.replace(/[^0-9A-Za-z.]/g, "") || ".bin";
  return `fallback-${safeVersion}${safeExt}`;
}

function isSafePayloadBasename(fileName: string): boolean {
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("\0")) return false;
  if (fileName === "." || fileName === ".." || fileName.includes("..")) return false;
  return path.basename(fileName) === fileName;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseSignaturePin(value: unknown): RescueSignaturePin | null {
  if (!isPlainObject(value)) return null;
  if (value.kind === "macos_codesign") {
    if (typeof value.teamId !== "string" || !value.teamId.trim()) return null;
    if (typeof value.bundleId !== "string" || !value.bundleId.trim()) return null;
    return {
      kind: "macos_codesign",
      teamId: value.teamId.trim(),
      bundleId: value.bundleId.trim(),
      ...(typeof value.appBundleName === "string" && value.appBundleName.trim()
        ? { appBundleName: value.appBundleName.trim() }
        : {}),
    };
  }
  if (value.kind === "windows_authenticode") {
    if (typeof value.publisherSubject !== "string" || !value.publisherSubject.trim()) return null;
    return {
      kind: "windows_authenticode",
      publisherSubject: value.publisherSubject.trim(),
    };
  }
  return null;
}

function emptyManifest(nowMs: number): ExternalRescueManifest {
  return {
    schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
    fallbackPayload: null,
    probation: null,
    updatedAtMs: nowMs,
  };
}

function parseManifest(raw: string, fallbackNowMs: number): ExternalRescueManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schema !== EXTERNAL_RESCUE_SCHEMA_VERSION) return null;

  let fallbackPayload: CachedRescuePayload | null = null;
  if (isPlainObject(parsed.fallbackPayload)) {
    const p = parsed.fallbackPayload;
    const pin = parseSignaturePin(p.signaturePin);
    if (
      p.schema === EXTERNAL_RESCUE_SCHEMA_VERSION
      && typeof p.version === "string" && p.version.trim()
      && typeof p.platform === "string"
      && typeof p.arch === "string"
      && typeof p.fileName === "string" && isSafePayloadBasename(p.fileName)
      && typeof p.sizeBytes === "number" && Number.isFinite(p.sizeBytes) && p.sizeBytes > 0
      && typeof p.sha512Base64 === "string" && p.sha512Base64.trim()
      && typeof p.cachedAtMs === "number" && Number.isFinite(p.cachedAtMs)
      && pin !== null
    ) {
      fallbackPayload = {
        schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
        version: p.version.trim(),
        platform: p.platform as NodeJS.Platform,
        arch: p.arch,
        fileName: p.fileName,
        sizeBytes: p.sizeBytes,
        sha512Base64: p.sha512Base64.trim(),
        signaturePin: pin,
        cachedAtMs: p.cachedAtMs,
      };
    }
  }

  let probation: ProbationState | null = null;
  if (isPlainObject(parsed.probation)) {
    const pr = parsed.probation;
    if (
      typeof pr.candidateVersion === "string" && pr.candidateVersion.trim()
      && typeof pr.fallbackVersion === "string" && pr.fallbackVersion.trim()
      && typeof pr.startedAtMs === "number" && Number.isFinite(pr.startedAtMs)
      && typeof pr.soakDurationMs === "number" && Number.isFinite(pr.soakDurationMs) && pr.soakDurationMs >= 0
      && typeof pr.passed === "boolean"
    ) {
      probation = {
        candidateVersion: pr.candidateVersion.trim(),
        fallbackVersion: pr.fallbackVersion.trim(),
        startedAtMs: pr.startedAtMs,
        soakDurationMs: pr.soakDurationMs,
        firstHealthyLaunchAtMs: typeof pr.firstHealthyLaunchAtMs === "number" && Number.isFinite(pr.firstHealthyLaunchAtMs)
          ? pr.firstHealthyLaunchAtMs
          : null,
        passed: pr.passed,
        passedAtMs: typeof pr.passedAtMs === "number" && Number.isFinite(pr.passedAtMs) ? pr.passedAtMs : null,
      };
    }
  }

  return {
    schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
    fallbackPayload,
    probation,
    updatedAtMs: typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)
      ? parsed.updatedAtMs
      : fallbackNowMs,
  };
}

const defaultCommandRunner: RescueCommandRunner = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    env: options.env,
    encoding: "utf8",
    windowsHide: true,
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
};

async function writeFileAtomicWithRetry(
  filePath: string,
  content: string,
  retryOpts: { backoffMs: readonly number[]; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync().catch(() => undefined);
    await handle.close();
    handle = null;
    await retryOnFileLock(() => fsp.rename(tempPath, filePath), retryOpts);
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fsp.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function defaultLaunchWindowsInstaller(
  resolveTool: (tool: RescueWindowsTool) => string,
): NonNullable<ExternalCrashRescueDeps["launchWindowsInstaller"]> {
  return async ({ installerPath, installerArgs, env }) => {
    // Launch detached through System32 cmd `start` so NSIS runs in its own job
    // outside Electron's kill-on-close job object and survives app exit.
    const argString = installerArgs.join(" ");
    const commandLine = `/d /v:on /s /c "start "" "!ADE_RESCUE_INSTALLER!" ${argString}"`;
    const child = spawn(resolveTool("cmd"), [commandLine], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: {
        ...env,
        ADE_RESCUE_INSTALLER: installerPath,
      },
    });
    return await new Promise<{ ok: boolean; detail?: string }>((resolve) => {
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, detail: errorMessageOf(error) });
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve({ ok: true });
      });
    });
  };
}

function defaultRelaunchMacApp(): NonNullable<ExternalCrashRescueDeps["relaunchMacApp"]> {
  return async (appPath) => {
    const child = spawn("/usr/bin/open", ["-n", appPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    return await new Promise<{ ok: boolean; detail?: string }>((resolve) => {
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, detail: errorMessageOf(error) });
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve({ ok: true });
      });
    });
  };
}

/**
 * Create an external crash-rescue manager.
 *
 * Manages the out-of-bundle last-known-good payload cache, probation/soak GC
 * protection, fail-closed SHA-512 + platform signature verification, and
 * rollback execution.
 */
export function createExternalCrashRescue(deps: ExternalCrashRescueDeps): ExternalCrashRescue {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const backoffMs = deps.fileLockBackoffMs ?? DEFAULT_FILE_LOCK_BACKOFF_MS;
  const spaceHeadroomBytes = deps.spaceHeadroomBytes ?? DEFAULT_RESCUE_SPACE_HEADROOM_BYTES;
  const diskSpaceReader = deps.readDiskSpace ?? readDiskSpace;
  const runCommand = deps.runCommand ?? defaultCommandRunner;
  const macBundleInfoReader = deps.readMacBundleInfo ?? readMacAppBundleInfo;
  const resolveWinTool = deps.resolveWindowsTool ?? ((tool) => resolveTrustedSystem32Tool(tool, platform));
  const launchWinInstaller = deps.launchWindowsInstaller ?? defaultLaunchWindowsInstaller(resolveWinTool);
  const relaunchMac = deps.relaunchMacApp ?? defaultRelaunchMacApp();
  const versionsEqual = deps.versionsEqual ?? defaultVersionsEqual;
  const retryOpts = { backoffMs, sleep };

  const rescueDir = deps.rescueDir;
  const installDir = deps.installDir;
  const manifestPath = path.join(rescueDir, RESCUE_MANIFEST_FILE);
  const payloadsDir = path.join(rescueDir, RESCUE_PAYLOADS_DIR);
  const stagingDir = path.join(rescueDir, RESCUE_STAGING_DIR);

  const readManifest = (): ExternalRescueManifest => {
    try {
      const raw = fs.readFileSync(manifestPath, "utf8");
      const parsed = parseManifest(raw, nowMs());
      if (parsed) return parsed;
      deps.logger?.warn("externalCrashRescue.manifest_corrupt", { manifestPath });
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") {
        deps.logger?.warn("externalCrashRescue.manifest_read_failed", {
          manifestPath,
          error: errorMessageOf(error),
        });
      }
    }
    return emptyManifest(nowMs());
  };

  const writeManifest = async (manifest: ExternalRescueManifest): Promise<void> => {
    const next: ExternalRescueManifest = {
      ...manifest,
      updatedAtMs: nowMs(),
    };
    await writeFileAtomicWithRetry(manifestPath, `${JSON.stringify(next, null, 2)}\n`, retryOpts);
  };

  const isProbationPassed = (probation: ProbationState, atMs: number): boolean => {
    if (probation.passed) return true;
    if (probation.firstHealthyLaunchAtMs === null) return false;
    return atMs - probation.firstHealthyLaunchAtMs >= probation.soakDurationMs;
  };

  const isInProbation = (atMs: number = nowMs()): boolean => {
    const { probation } = readManifest();
    if (!probation) return false;
    return !isProbationPassed(probation, atMs);
  };

  const stageFallbackPayload = async (
    input: StageFallbackPayloadInput,
  ): Promise<StageFallbackPayloadResult> => {
    const boundary = assertRescueDirOutsideInstallDir(rescueDir, installDir, platform);
    if (!boundary.ok) {
      return { ok: false, reason: "rescue_inside_install_dir", detail: boundary.detail };
    }

    let sourceStat: fs.Stats;
    try {
      sourceStat = await fsp.stat(input.sourcePath);
    } catch (error) {
      return {
        ok: false,
        reason: "source_missing",
        detail: `Fallback source payload not readable: ${errorMessageOf(error)}`,
      };
    }
    if (!sourceStat.isFile() || sourceStat.size <= 0) {
      return {
        ok: false,
        reason: "source_missing",
        detail: "Fallback source payload is missing or empty.",
      };
    }

    // Disk space preflight before copying payload into rescue cache.
    const existingManifest = readManifest();
    let reclaimableBytes = 0;
    if (existingManifest.fallbackPayload) {
      try {
        const oldStat = await fsp.stat(path.join(payloadsDir, existingManifest.fallbackPayload.fileName));
        if (oldStat.isFile()) reclaimableBytes = oldStat.size;
      } catch {
        reclaimableBytes = 0;
      }
    }
    const requiredBytes = sourceStat.size + spaceHeadroomBytes;
    try {
      const space = diskSpaceReader(rescueDir);
      if (space.availableBytes + reclaimableBytes < requiredBytes) {
        deps.logger?.warn("externalCrashRescue.insufficient_space", {
          availableBytes: space.availableBytes,
          requiredBytes,
          version: input.version,
        });
        return {
          ok: false,
          reason: "insufficient_space",
          detail: `Insufficient free disk space to cache fallback payload (${space.availableBytes} available, ${requiredBytes} required).`,
          availableBytes: space.availableBytes,
          requiredBytes,
        };
      }
    } catch (error) {
      deps.logger?.warn("externalCrashRescue.disk_space_check_failed", {
        error: errorMessageOf(error),
      });
    }

    // Verify source integrity before caching so corrupted data never enters rescue storage.
    const actualSha512 = await computeFileSha512Base64(input.sourcePath);
    if (!sha512MatchesConstantTime(actualSha512, input.expectedSha512Base64)) {
      return {
        ok: false,
        reason: "checksum_mismatch",
        detail: `Source fallback payload for ${input.version} failed SHA-512 verification before staging.`,
      };
    }

    const fileName = sanitizePayloadFileName(input.version, input.sourcePath);
    const destPath = path.join(payloadsDir, fileName);
    const tempPath = path.join(payloadsDir, `.${fileName}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      await fsp.mkdir(payloadsDir, { recursive: true });
      await retryOnFileLock(() => fsp.copyFile(input.sourcePath, tempPath), retryOpts);
      await retryOnFileLock(() => fsp.rename(tempPath, destPath), retryOpts);
    } catch (error) {
      await fsp.unlink(tempPath).catch(() => undefined);
      return {
        ok: false,
        reason: "stage_failed",
        detail: `Failed to stage fallback payload into external rescue cache: ${errorMessageOf(error)}`,
      };
    }

    const cachedAtMs = nowMs();
    const payload: CachedRescuePayload = {
      schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
      version: input.version.trim(),
      platform,
      arch: input.arch ?? arch,
      fileName,
      sizeBytes: sourceStat.size,
      sha512Base64: actualSha512,
      signaturePin: input.signaturePin,
      cachedAtMs,
    };

    const probation: ProbationState | null = input.candidateVersion?.trim()
      ? {
        candidateVersion: input.candidateVersion.trim(),
        fallbackVersion: payload.version,
        startedAtMs: cachedAtMs,
        soakDurationMs: Math.max(0, input.soakDurationMs ?? DEFAULT_PROBATION_SOAK_MS),
        firstHealthyLaunchAtMs: null,
        passed: false,
        passedAtMs: null,
      }
      : existingManifest.probation;

    await writeManifest({
      schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
      fallbackPayload: payload,
      probation,
      updatedAtMs: cachedAtMs,
    });

    // Clean up any older superseded payload file now that the new manifest is durable.
    if (existingManifest.fallbackPayload && existingManifest.fallbackPayload.fileName !== fileName) {
      const oldPath = path.join(payloadsDir, existingManifest.fallbackPayload.fileName);
      await retryOnFileLock(() => fsp.rm(oldPath, { force: true }), retryOpts).catch(() => undefined);
    }

    deps.logger?.info("externalCrashRescue.fallback_staged", {
      version: payload.version,
      candidateVersion: probation?.candidateVersion ?? null,
      sizeBytes: payload.sizeBytes,
    });

    return { ok: true, payload, probation };
  };

  const beginProbation = async (input: {
    candidateVersion: string;
    fallbackVersion: string;
    soakDurationMs?: number;
  }): Promise<ProbationState> => {
    const manifest = readManifest();
    const now = nowMs();
    const probation: ProbationState = {
      candidateVersion: input.candidateVersion.trim(),
      fallbackVersion: input.fallbackVersion.trim(),
      startedAtMs: now,
      soakDurationMs: Math.max(0, input.soakDurationMs ?? DEFAULT_PROBATION_SOAK_MS),
      firstHealthyLaunchAtMs: null,
      passed: false,
      passedAtMs: null,
    };
    await writeManifest({ ...manifest, probation, updatedAtMs: now });
    return probation;
  };

  const recordHealthyLaunch = async (input: { version: string }): Promise<ProbationState | null> => {
    const manifest = readManifest();
    const probation = manifest.probation;
    if (!probation || !versionsEqual(probation.candidateVersion, input.version)) {
      return probation;
    }
    const now = nowMs();
    const firstHealthyLaunchAtMs = probation.firstHealthyLaunchAtMs ?? now;
    const passed = probation.passed || (now - firstHealthyLaunchAtMs >= probation.soakDurationMs);
    const updated: ProbationState = {
      ...probation,
      firstHealthyLaunchAtMs,
      passed,
      passedAtMs: passed ? (probation.passedAtMs ?? now) : null,
    };
    await writeManifest({ ...manifest, probation: updated, updatedAtMs: now });
    return updated;
  };

  const gcExpiredPayloads = async (options: { force?: boolean } = {}): Promise<RescueGcResult> => {
    const manifest = readManifest();
    const now = nowMs();
    const activeFileName = manifest.fallbackPayload?.fileName ?? null;
    const deleted: string[] = [];

    const deleteOrphans = async (keepFileName: string | null) => {
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(payloadsDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (keepFileName && entry.name === keepFileName) continue;
        if (entry.name.startsWith(".")) continue;
        const target = path.join(payloadsDir, entry.name);
        try {
          await retryOnFileLock(() => fsp.rm(target, { force: true }), retryOpts);
          deleted.push(entry.name);
        } catch {
          // Windows AV lock may still hold an orphan; try again on next GC pass.
        }
      }
    };

    if (!options.force) {
      if (manifest.probation && !isProbationPassed(manifest.probation, now)) {
        await deleteOrphans(activeFileName);
        return {
          deleted,
          preserved: activeFileName ? [activeFileName] : [],
          inProbation: true,
          reason: "in_probation",
        };
      }
      if (!manifest.probation && activeFileName) {
        // Fallback staged before candidate probation began — never delete prematurely!
        await deleteOrphans(activeFileName);
        return {
          deleted,
          preserved: [activeFileName],
          inProbation: true,
          reason: "awaiting_probation",
        };
      }
    }

    if (!activeFileName) {
      await deleteOrphans(null);
      return {
        deleted,
        preserved: [],
        inProbation: false,
        reason: deleted.length > 0 ? "cleaned" : "nothing_to_clean",
      };
    }

    // Probation has passed (or force GC requested): safe to remove cached payload.
    const activePath = path.join(payloadsDir, activeFileName);
    await retryOnFileLock(() => fsp.rm(activePath, { force: true }), retryOpts);
    deleted.push(activeFileName);
    await deleteOrphans(null);

    const updatedProbation: ProbationState | null = manifest.probation
      ? {
        ...manifest.probation,
        passed: true,
        passedAtMs: manifest.probation.passedAtMs ?? now,
      }
      : null;

    await writeManifest({
      schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
      fallbackPayload: null,
      probation: updatedProbation,
      updatedAtMs: now,
    });

    deps.logger?.info("externalCrashRescue.payload_gc_completed", {
      deletedCount: deleted.length,
      candidateVersion: updatedProbation?.candidateVersion ?? null,
    });

    return {
      deleted,
      preserved: [],
      inProbation: false,
      reason: "cleaned",
    };
  };

  const verifyFallbackPayload = async (options: {
    expectedVersion?: string | null;
    keepExpandedForSwap?: boolean;
  } = {}): Promise<VerifyFallbackPayloadResult> => {
    const boundary = assertRescueDirOutsideInstallDir(rescueDir, installDir, platform);
    if (!boundary.ok) {
      return { ok: false, reason: "rescue_inside_install_dir", detail: boundary.detail };
    }

    const manifest = readManifest();
    const payload = manifest.fallbackPayload;
    if (!payload) {
      return { ok: false, reason: "no_cached_payload", detail: "No cached fallback installer payload exists in external rescue storage." };
    }

    if (options.expectedVersion && !versionsEqual(payload.version, options.expectedVersion)) {
      return {
        ok: false,
        reason: "version_mismatch",
        detail: `Cached fallback version ${payload.version} does not match expected rollback target ${options.expectedVersion}.`,
      };
    }

    if (!isSafePayloadBasename(payload.fileName)) {
      return { ok: false, reason: "invalid_payload_path", detail: `Unsafe fallback payload filename: "${payload.fileName}".` };
    }

    const payloadPath = path.join(payloadsDir, payload.fileName);
    if (!isPathInsideDir(payloadPath, payloadsDir, platform)) {
      return { ok: false, reason: "invalid_payload_path", detail: `Fallback payload path escapes rescue cache: "${payloadPath}".` };
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(payloadPath);
    } catch {
      return { ok: false, reason: "payload_missing", detail: `Cached fallback payload file is missing: ${payload.fileName}.` };
    }
    if (!stat.isFile() || stat.size <= 0) {
      return { ok: false, reason: "payload_missing", detail: `Cached fallback payload is not a non-empty file: ${payload.fileName}.` };
    }
    if (stat.size !== payload.sizeBytes) {
      return {
        ok: false,
        reason: "size_mismatch",
        detail: `Cached fallback payload size (${stat.size}) does not match recorded size (${payload.sizeBytes}).`,
      };
    }

    // 1. Cryptographic SHA-512 integrity verification (constant-time).
    const actualSha512 = await computeFileSha512Base64(payloadPath);
    if (!sha512MatchesConstantTime(actualSha512, payload.sha512Base64)) {
      return {
        ok: false,
        reason: "checksum_mismatch",
        detail: `Cached fallback payload ${payload.fileName} failed SHA-512 verification (corrupted or tampered).`,
      };
    }

    // 2. Platform code-signature & publisher verification (fail-closed).
    if (platform === "darwin") {
      if (payload.signaturePin.kind !== "macos_codesign") {
        return {
          ok: false,
          reason: "signature_invalid",
          detail: "Cached fallback payload is missing a macOS codesign pin.",
        };
      }
      const expandDir = path.join(stagingDir, `verify-${process.pid}-${randomBytes(6).toString("hex")}`);
      const bundleName = payload.signaturePin.appBundleName ?? path.basename(installDir);
      const stagedAppPath = path.join(expandDir, bundleName);
      const cleanupStaging = async () => {
        await retryOnFileLock(() => fsp.rm(expandDir, { recursive: true, force: true }), retryOpts).catch(() => undefined);
      };

      await fsp.mkdir(expandDir, { recursive: true });
      const expand = await runCommand("/usr/bin/ditto", ["-x", "-k", payloadPath, expandDir], {
        timeout: EXTRACT_TIMEOUT_MS,
      });
      if (expand.status !== 0 || !fs.existsSync(stagedAppPath)) {
        await cleanupStaging();
        return {
          ok: false,
          reason: "extract_failed",
          detail: `Could not expand macOS fallback archive: ${(expand.stderr || expand.stdout).trim() || `missing ${bundleName}`}.`,
        };
      }

      const verify = await runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedAppPath], {
        timeout: CODESIGN_TIMEOUT_MS,
      });
      if (verify.status !== 0) {
        await cleanupStaging();
        return {
          ok: false,
          reason: "signature_invalid",
          detail: `Cached macOS fallback code signature failed verification: ${(verify.stderr || verify.stdout).trim() || `exit ${verify.status}`}.`,
        };
      }

      const teamProbe = await runCommand("/usr/bin/codesign", ["-dv", "--verbose=2", stagedAppPath], {
        timeout: CODESIGN_TIMEOUT_MS,
      });
      const team = /^TeamIdentifier=(.+)$/m.exec(`${teamProbe.stderr}\n${teamProbe.stdout}`)?.[1]?.trim() ?? "";
      if (teamProbe.status !== 0 || !team || team === "not set" || team !== payload.signaturePin.teamId) {
        await cleanupStaging();
        return {
          ok: false,
          reason: "team_id_mismatch",
          detail: `Cached macOS fallback Team ID "${team || "none"}" does not match pinned Team ID "${payload.signaturePin.teamId}".`,
        };
      }

      const bundleInfo = macBundleInfoReader(stagedAppPath);
      if (!bundleInfo?.id || bundleInfo.id !== payload.signaturePin.bundleId) {
        await cleanupStaging();
        return {
          ok: false,
          reason: "bundle_id_mismatch",
          detail: `Cached macOS fallback bundle ID "${bundleInfo?.id ?? "unknown"}" does not match pinned "${payload.signaturePin.bundleId}".`,
        };
      }
      if (!bundleInfo.version || !versionsEqual(bundleInfo.version, payload.version)) {
        await cleanupStaging();
        return {
          ok: false,
          reason: "bundle_version_mismatch",
          detail: `Cached macOS fallback Info.plist version "${bundleInfo.version ?? "unknown"}" does not match recorded version "${payload.version}".`,
        };
      }

      if (!options.keepExpandedForSwap) {
        await cleanupStaging();
        return { ok: true, payload, payloadPath };
      }
      return { ok: true, payload, payloadPath, expandedAppPath: stagedAppPath, cleanupStaging };
    }

    if (platform === "win32") {
      if (payload.signaturePin.kind !== "windows_authenticode") {
        return {
          ok: false,
          reason: "signature_invalid",
          detail: "Cached fallback payload is missing a Windows Authenticode publisher pin.",
        };
      }
      let powershellExe: string;
      try {
        powershellExe = resolveWinTool("powershell");
      } catch (error) {
        return {
          ok: false,
          reason: "signature_invalid",
          detail: `Unable to resolve trusted PowerShell for Authenticode verification: ${errorMessageOf(error)}`,
        };
      }
      const probe = await runCommand(
        powershellExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          [
            "$ErrorActionPreference = 'Stop'",
            "$sig = Get-AuthenticodeSignature -LiteralPath $env:ADE_RESCUE_PAYLOAD",
            "[Console]::Out.Write((@{ status = [string]$sig.Status; subject = [string]$sig.SignerCertificate.Subject } | ConvertTo-Json -Compress))",
          ].join("; "),
        ],
        {
          env: { ...env, ADE_RESCUE_PAYLOAD: payloadPath },
          timeout: AUTHENTICODE_TIMEOUT_MS,
        },
      );
      let facts: { status?: unknown; subject?: unknown } = {};
      try {
        facts = JSON.parse(probe.stdout) as { status?: unknown; subject?: unknown };
      } catch {
        return {
          ok: false,
          reason: "signature_invalid",
          detail: `Could not parse Authenticode signature probe: ${(probe.stderr || probe.stdout).trim() || `exit ${probe.status}`}.`,
        };
      }
      const status = typeof facts.status === "string" ? facts.status.trim() : "";
      if (probe.status !== 0 || status !== "Valid") {
        return {
          ok: false,
          reason: "signature_invalid",
          detail: `Cached Windows fallback Authenticode status is "${status || "unknown"}" (expected "Valid").`,
        };
      }
      const subject = typeof facts.subject === "string" ? facts.subject.trim() : "";
      if (!subject || subject !== payload.signaturePin.publisherSubject) {
        return {
          ok: false,
          reason: "publisher_mismatch",
          detail: `Cached Windows fallback publisher "${subject || "none"}" does not match pinned subject "${payload.signaturePin.publisherSubject}".`,
        };
      }
      return { ok: true, payload, payloadPath };
    }

    return {
      ok: false,
      reason: "unsupported_platform",
      detail: `Automated external rescue rollback is not supported on platform "${platform}".`,
    };
  };

  const executeRollback = async (request: CrashRollbackRequest): Promise<CrashRollbackResult> => {
    const verification = await verifyFallbackPayload({
      expectedVersion: request.fallbackVersion,
      keepExpandedForSwap: platform === "darwin",
    });
    if (!verification.ok) {
      deps.logger?.warn("externalCrashRescue.rollback_refused", {
        brokenVersion: request.brokenVersion,
        fallbackVersion: request.fallbackVersion,
        reason: verification.reason,
        detail: verification.detail,
      });
      return {
        ok: false,
        rolledBack: false,
        reason: verification.reason,
        detail: verification.detail,
      };
    }

    const cleanup = verification.cleanupStaging ?? (async () => undefined);
    try {
      if (deps.stopService) {
        const stopped = await deps.stopService();
        if (!stopped.ok) {
          await cleanup();
          return {
            ok: false,
            rolledBack: false,
            reason: "stop_service_failed",
            detail: stopped.message ?? "Background service could not be stopped before rollback.",
          };
        }
      }

      if (platform === "darwin") {
        const expandedAppPath = verification.expandedAppPath;
        if (!expandedAppPath) {
          await cleanup();
          return {
            ok: false,
            rolledBack: false,
            reason: "extract_failed",
            detail: "Verified macOS fallback bundle was not available for swap.",
          };
        }

        const parentDir = path.dirname(installDir);
        const bundleName = path.basename(installDir);
        const siblingStagedPath = path.join(parentDir, `.${bundleName}.rollback-staged-${process.pid}`);
        const backupPath = path.join(parentDir, `.${bundleName}.rollback-backup-${process.pid}`);
        let movedBroken = false;
        let movedFallback = false;

        try {
          // Move (or cross-volume copy) the verified bundle beside installDir BEFORE
          // touching installDir so both swap renames stay atomic on the same volume.
          await fsp.rm(siblingStagedPath, { recursive: true, force: true }).catch(() => undefined);
          try {
            await retryOnFileLock(() => fsp.rename(expandedAppPath, siblingStagedPath), retryOpts);
          } catch (moveErr) {
            if (errorCodeOf(moveErr) !== "EXDEV") throw moveErr;
            await fsp.cp(expandedAppPath, siblingStagedPath, { recursive: true, verbatimSymlinks: true });
          }

          await fsp.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
          await retryOnFileLock(() => fsp.rename(installDir, backupPath), retryOpts);
          movedBroken = true;
          await retryOnFileLock(() => fsp.rename(siblingStagedPath, installDir), retryOpts);
          movedFallback = true;
        } catch (error) {
          if (movedBroken) {
            if (movedFallback) {
              await fsp.rm(installDir, { recursive: true, force: true }).catch(() => undefined);
            }
            await retryOnFileLock(() => fsp.rename(backupPath, installDir), retryOpts).catch(() => undefined);
          }
          await fsp.rm(siblingStagedPath, { recursive: true, force: true }).catch(() => undefined);
          await cleanup();
          return {
            ok: false,
            rolledBack: false,
            reason: "swap_failed",
            detail: `Atomic macOS rollback swap failed: ${errorMessageOf(error)}`,
          };
        }

        await fsp.rm(backupPath, { recursive: true, force: true }).catch(() => undefined);
        await cleanup();

        const relaunched = await relaunchMac(installDir);
        if (!relaunched.ok) {
          deps.logger?.warn("externalCrashRescue.mac_relaunch_failed", {
            installDir,
            detail: relaunched.detail,
          });
        }

        deps.logger?.warn("externalCrashRescue.rollback_completed", {
          platform,
          brokenVersion: request.brokenVersion,
          restoredVersion: verification.payload.version,
        });
        return {
          ok: true,
          rolledBack: true,
          reason: "macos_bundle_swapped",
          restoredVersion: verification.payload.version,
        };
      }

      if (platform === "win32") {
        const launch = await retryOnFileLock(
          () => launchWinInstaller({
            installerPath: verification.payloadPath,
            installerArgs: ["--updated", "/S", "--force-run"],
            env,
          }),
          retryOpts,
        );
        if (!launch.ok) {
          return {
            ok: false,
            rolledBack: false,
            reason: "windows_installer_launch_failed",
            detail: launch.detail ?? "Failed to launch verified Windows fallback installer.",
          };
        }
        deps.logger?.warn("externalCrashRescue.rollback_completed", {
          platform,
          brokenVersion: request.brokenVersion,
          restoredVersion: verification.payload.version,
        });
        return {
          ok: true,
          rolledBack: true,
          reason: "windows_installer_launched",
          restoredVersion: verification.payload.version,
        };
      }

      await cleanup();
      return {
        ok: false,
        rolledBack: false,
        reason: "unsupported_platform",
        detail: `Unsupported platform "${platform}" for external rescue rollback.`,
      };
    } catch (error) {
      await cleanup();
      return {
        ok: false,
        rolledBack: false,
        reason: "rollback_failed",
        detail: errorMessageOf(error),
      };
    }
  };

  return {
    rescueDir,
    installDir,
    manifestPath,
    payloadsDir,
    readManifest,
    stageFallbackPayload,
    beginProbation,
    recordHealthyLaunch,
    isInProbation,
    gcExpiredPayloads,
    verifyFallbackPayload,
    executeRollback,
  };
}

/** Adapt an `ExternalCrashRescue` instance directly into `CrashRefereeDeps.rollbackRunner`. */
export function createCrashRefereeRollbackRunner(
  rescue: ExternalCrashRescue,
): CrashRollbackRunner {
  return {
    executeRollback: (request) => rescue.executeRollback(request),
  };
}
