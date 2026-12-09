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
 * External crash rescue cache, probation manager, fail-closed verifier, and rollback runner.
 *
 * Lives STRICTLY OUTSIDE the app bundle / install directory:
 * - macOS / Linux: `~/.ade/rescue/` (or `<ADE_HOME>/rescue/`)
 * - Windows:       `%LOCALAPPDATA%\ADE\rescue\` (never `%TEMP%`, never install dir)
 *
 * Every fallback payload is integrity-verified (SHA-512) and cryptographically
 * signature-verified (macOS `codesign` + Team ID + bundle ID + version; Windows
 * Authenticode `Valid` + pinned publisher subject) fail-closed before rollback.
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

/** Resolve `cmd.exe` / `powershell.exe` through the kernel's `SystemRoot` alias (never PATH). */
export function resolveTrustedSystem32Tool(tool: RescueWindowsTool, platform: NodeJS.Platform): string {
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
  | { kind: "macos_codesign"; teamId: string; bundleId: string; appBundleName?: string }
  | { kind: "windows_authenticode"; publisherSubject: string };

export type CachedRescuePayload = {
  schema: typeof EXTERNAL_RESCUE_SCHEMA_VERSION;
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  /** Basename inside `<rescueDir>/payloads/`; never a relative or absolute path. */
  fileName: string;
  sizeBytes: number;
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

export type RescueCommandResult = { status: number | null; stdout: string; stderr: string };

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
  | { ok: false; reason: RescueVerificationFailureReason; detail: string };

export type StageFallbackPayloadInput = {
  version: string;
  sourcePath: string;
  expectedSha512Base64: string;
  signaturePin: RescueSignaturePin;
  arch?: string;
  candidateVersion?: string | null;
  soakDurationMs?: number;
};

export type StageFallbackPayloadResult =
  | { ok: true; payload: CachedRescuePayload; probation: ProbationState | null }
  | {
    ok: false;
    reason: "rescue_inside_install_dir" | "source_missing" | "insufficient_space" | "checksum_mismatch" | "stage_failed";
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
  rescueDir: string;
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
  }) => Promise<{ ok: boolean; detail?: string; code?: string }>;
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
  beginProbation: (input: { candidateVersion: string; fallbackVersion: string; soakDurationMs?: number }) => Promise<ProbationState>;
  recordHealthyLaunch: (input: { version: string }) => Promise<ProbationState | null>;
  isInProbation: (atMs?: number) => boolean;
  gcExpiredPayloads: (options?: { force?: boolean }) => Promise<RescueGcResult>;
  verifyFallbackPayload: (options?: { expectedVersion?: string | null; keepExpandedForSwap?: boolean }) => Promise<VerifyFallbackPayloadResult>;
  executeRollback: (request: CrashRollbackRequest) => Promise<CrashRollbackResult>;
};

type FileLockRetryOptions = {
  backoffMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, code: string, waitMs: number) => void;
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

/** Enforce that `rescueDir` lives strictly outside `installDir` (and does not contain `installDir`). */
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

/** Resolve the external rescue directory strictly outside the app bundle / install folder. */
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
    return path.win32.join(localAppData, "ADE", channel === "alpha" ? "rescue-alpha" : "rescue");
  }
  if (options.adeHome?.trim()) return path.posix.join(options.adeHome.trim(), "rescue");
  if (env.ADE_HOME?.trim()) return path.posix.join(env.ADE_HOME.trim(), "rescue");
  const resolvedChannel = channel === "alpha" ? "alpha" : null;
  const baseHome = options.homeDir?.trim() || os.homedir();
  const adeHomeDirName = path.basename(resolveDefaultAdeHome(resolvedChannel, baseHome));
  return path.posix.join(baseHome, adeHomeDirName, "rescue");
}

/** Retry a filesystem or installer launch operation on transient Windows AV `EBUSY`/`EPERM`/`EACCES` locks. */
export async function retryOnFileLock<T>(
  operation: () => Promise<T> | T,
  options: FileLockRetryOptions = {},
): Promise<T> {
  const backoff = options.backoffMs ?? DEFAULT_FILE_LOCK_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const code = errorCodeOf(error);
      const waitMs = backoff[attempt];
      if (!TRANSIENT_FILE_LOCK_CODES.has(code) || waitMs === undefined) throw error;
      options.onRetry?.(attempt + 1, code, waitMs);
      if (waitMs > 0) await sleep(waitMs);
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
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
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

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseSignaturePin(value: unknown): RescueSignaturePin | null {
  if (!isPlainObject(value)) return null;
  if (value.kind === "macos_codesign") {
    const teamId = nonEmptyString(value.teamId);
    const bundleId = nonEmptyString(value.bundleId);
    if (!teamId || !bundleId) return null;
    const appBundleName = nonEmptyString(value.appBundleName);
    if (appBundleName && !isSafePayloadBasename(appBundleName)) return null;
    return { kind: "macos_codesign", teamId, bundleId, ...(appBundleName ? { appBundleName } : {}) };
  }
  if (value.kind === "windows_authenticode") {
    const publisherSubject = nonEmptyString(value.publisherSubject);
    return publisherSubject ? { kind: "windows_authenticode", publisherSubject } : null;
  }
  return null;
}

function emptyManifest(nowMs: number): ExternalRescueManifest {
  return { schema: EXTERNAL_RESCUE_SCHEMA_VERSION, fallbackPayload: null, probation: null, updatedAtMs: nowMs };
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
    const version = nonEmptyString(p.version);
    const sha512Base64 = nonEmptyString(p.sha512Base64);
    const sizeBytes = finiteNumber(p.sizeBytes);
    const cachedAtMs = finiteNumber(p.cachedAtMs);
    const pin = parseSignaturePin(p.signaturePin);
    if (
      p.schema === EXTERNAL_RESCUE_SCHEMA_VERSION
      && version && sha512Base64 && pin
      && typeof p.platform === "string" && typeof p.arch === "string"
      && typeof p.fileName === "string" && isSafePayloadBasename(p.fileName)
      && sizeBytes !== null && sizeBytes > 0 && cachedAtMs !== null
    ) {
      fallbackPayload = {
        schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
        version,
        platform: p.platform as NodeJS.Platform,
        arch: p.arch,
        fileName: p.fileName,
        sizeBytes,
        sha512Base64,
        signaturePin: pin,
        cachedAtMs,
      };
    }
  }

  let probation: ProbationState | null = null;
  if (isPlainObject(parsed.probation)) {
    const pr = parsed.probation;
    const candidateVersion = nonEmptyString(pr.candidateVersion);
    const fallbackVersion = nonEmptyString(pr.fallbackVersion);
    const startedAtMs = finiteNumber(pr.startedAtMs);
    const soakDurationMs = finiteNumber(pr.soakDurationMs);
    if (candidateVersion && fallbackVersion && startedAtMs !== null && soakDurationMs !== null && soakDurationMs >= 0 && typeof pr.passed === "boolean") {
      probation = {
        candidateVersion,
        fallbackVersion,
        startedAtMs,
        soakDurationMs,
        firstHealthyLaunchAtMs: finiteNumber(pr.firstHealthyLaunchAtMs),
        passed: pr.passed,
        passedAtMs: finiteNumber(pr.passedAtMs),
      };
    }
  }

  return {
    schema: EXTERNAL_RESCUE_SCHEMA_VERSION,
    fallbackPayload,
    probation,
    updatedAtMs: finiteNumber(parsed.updatedAtMs) ?? fallbackNowMs,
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
  retryOpts: FileLockRetryOptions,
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

function spawnDetached(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean },
): Promise<{ ok: boolean; detail?: string; code?: string }> {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    ...(options.env ? { env: options.env } : {}),
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return new Promise((resolve) => {
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      const code = errorCodeOf(error);
      resolve({ ok: false, detail: errorMessageOf(error), ...(code ? { code } : {}) });
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve({ ok: true });
    });
  });
}

function defaultLaunchWindowsInstaller(
  resolveTool: (tool: RescueWindowsTool) => string,
): NonNullable<ExternalCrashRescueDeps["launchWindowsInstaller"]> {
  return async ({ installerPath, installerArgs, env }) => {
    const commandLine = `/d /v:on /s /c "start "" "!ADE_RESCUE_INSTALLER!" ${installerArgs.join(" ")}"`;
    return await spawnDetached(resolveTool("cmd"), [commandLine], {
      windowsVerbatimArguments: true,
      env: { ...env, ADE_RESCUE_INSTALLER: installerPath },
    });
  };
}

function verifyFail(reason: RescueVerificationFailureReason, detail: string): VerifyFallbackPayloadResult {
  return { ok: false, reason, detail };
}

function rollbackFail(reason: string, detail: string): CrashRollbackResult {
  return { ok: false, rolledBack: false, reason, detail };
}

/** Create an external crash-rescue manager. */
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
  const relaunchMac = deps.relaunchMacApp ?? ((appPath) => spawnDetached("/usr/bin/open", ["-n", appPath], {}));
  const versionsEqual = deps.versionsEqual ?? defaultVersionsEqual;
  const retryOpts: FileLockRetryOptions = { backoffMs, sleep };

  const { rescueDir, installDir } = deps;
  const manifestPath = path.join(rescueDir, RESCUE_MANIFEST_FILE);
  const payloadsDir = path.join(rescueDir, RESCUE_PAYLOADS_DIR);
  const stagingDir = path.join(rescueDir, RESCUE_STAGING_DIR);

  // Serialize all mutating rescue-cache operations so concurrent GC and staging
  // can never interleave manifest reads/writes or delete a newly staged payload.
  let cacheMutationTail: Promise<unknown> = Promise.resolve();
  const withCacheLock = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = cacheMutationTail.then(operation, operation);
    cacheMutationTail = next.then(() => undefined, () => undefined);
    return next;
  };

  const readManifest = (): ExternalRescueManifest => {
    try {
      const parsed = parseManifest(fs.readFileSync(manifestPath, "utf8"), nowMs());
      if (parsed) return parsed;
      deps.logger?.warn("externalCrashRescue.manifest_corrupt", { manifestPath });
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") {
        deps.logger?.warn("externalCrashRescue.manifest_read_failed", { manifestPath, error: errorMessageOf(error) });
      }
    }
    return emptyManifest(nowMs());
  };

  const writeManifest = async (manifest: ExternalRescueManifest): Promise<void> => {
    await writeFileAtomicWithRetry(
      manifestPath,
      `${JSON.stringify({ ...manifest, updatedAtMs: nowMs() }, null, 2)}\n`,
      retryOpts,
    );
  };

  const isProbationPassed = (probation: ProbationState, atMs: number): boolean =>
    probation.passed || (probation.firstHealthyLaunchAtMs !== null && atMs - probation.firstHealthyLaunchAtMs >= probation.soakDurationMs);

  const isInProbation = (atMs: number = nowMs()): boolean => {
    const { probation } = readManifest();
    return probation !== null && !isProbationPassed(probation, atMs);
  };

  const stageFallbackPayload = (input: StageFallbackPayloadInput): Promise<StageFallbackPayloadResult> =>
    withCacheLock(async () => {
    const boundary = assertRescueDirOutsideInstallDir(rescueDir, installDir, platform);
    if (!boundary.ok) return { ok: false, reason: "rescue_inside_install_dir", detail: boundary.detail };

    let sourceStat: fs.Stats;
    try {
      sourceStat = await fsp.stat(input.sourcePath);
    } catch (error) {
      return { ok: false, reason: "source_missing", detail: `Fallback source payload not readable: ${errorMessageOf(error)}` };
    }
    if (!sourceStat.isFile() || sourceStat.size <= 0) {
      return { ok: false, reason: "source_missing", detail: "Fallback source payload is missing or empty." };
    }

    // The previous fallback stays on disk until after the new copy finishes, so
    // compare against actual free disk space without crediting the old file.
    const existingManifest = readManifest();
    const requiredBytes = sourceStat.size + spaceHeadroomBytes;
    try {
      const space = diskSpaceReader(rescueDir);
      if (space.availableBytes < requiredBytes) {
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
      deps.logger?.warn("externalCrashRescue.disk_space_check_failed", { error: errorMessageOf(error) });
    }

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
    // Never inherit a passed or unrelated prior probation record: staging a new
    // fallback without `candidateVersion` must enter `"awaiting_probation"`
    // (null probation) so GC cannot delete it before `beginProbation` runs.
    const reusableProbation =
      existingManifest.probation
      && !isProbationPassed(existingManifest.probation, cachedAtMs)
      && versionsEqual(existingManifest.probation.fallbackVersion, payload.version)
        ? existingManifest.probation
        : null;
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
      : reusableProbation;

    await writeManifest({ schema: EXTERNAL_RESCUE_SCHEMA_VERSION, fallbackPayload: payload, probation, updatedAtMs: cachedAtMs });

    if (existingManifest.fallbackPayload && existingManifest.fallbackPayload.fileName !== fileName) {
      const oldPath = path.join(payloadsDir, existingManifest.fallbackPayload.fileName);
      await retryOnFileLock(() => fsp.rm(oldPath, { force: true }), retryOpts).catch((error) => {
        deps.logger?.warn("externalCrashRescue.old_payload_cleanup_failed", {
          fileName: existingManifest.fallbackPayload?.fileName,
          error: errorMessageOf(error),
        });
      });
    }

    deps.logger?.info("externalCrashRescue.fallback_staged", {
      version: payload.version,
      candidateVersion: probation?.candidateVersion ?? null,
      sizeBytes: payload.sizeBytes,
    });
    return { ok: true, payload, probation };
  });

  const beginProbation = (input: {
    candidateVersion: string;
    fallbackVersion: string;
    soakDurationMs?: number;
  }): Promise<ProbationState> => withCacheLock(async () => {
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
  });

  const recordHealthyLaunch = (input: { version: string }): Promise<ProbationState | null> => withCacheLock(async () => {
    const manifest = readManifest();
    const { probation } = manifest;
    if (!probation || !versionsEqual(probation.candidateVersion, input.version)) return probation;
    const now = nowMs();
    const firstHealthyLaunchAtMs = probation.firstHealthyLaunchAtMs ?? now;
    const passed = probation.passed || now - firstHealthyLaunchAtMs >= probation.soakDurationMs;
    const updated: ProbationState = {
      ...probation,
      firstHealthyLaunchAtMs,
      passed,
      passedAtMs: passed ? (probation.passedAtMs ?? now) : null,
    };
    await writeManifest({ ...manifest, probation: updated, updatedAtMs: now });
    return updated;
  });

  const deleteOrphanPayloads = async (keepFileName: string | null): Promise<string[]> => {
    const deleted: string[] = [];
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(payloadsDir, { withFileTypes: true });
    } catch {
      return deleted;
    }
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith(".") || (keepFileName && entry.name === keepFileName)) continue;
      const target = path.join(payloadsDir, entry.name);
      try {
        await retryOnFileLock(() => fsp.rm(target, { force: true }), retryOpts);
        deleted.push(entry.name);
      } catch (error) {
        deps.logger?.warn("externalCrashRescue.gc_orphan_delete_failed", {
          fileName: entry.name,
          error: errorMessageOf(error),
        });
      }
    }
    return deleted;
  };

  const gcExpiredPayloads = (options: { force?: boolean } = {}): Promise<RescueGcResult> => withCacheLock(async () => {
    const manifest = readManifest();
    const now = nowMs();
    const activeFileName = manifest.fallbackPayload?.fileName ?? null;

    if (!options.force) {
      if (manifest.probation && !isProbationPassed(manifest.probation, now)) {
        const deleted = await deleteOrphanPayloads(activeFileName);
        return { deleted, preserved: activeFileName ? [activeFileName] : [], inProbation: true, reason: "in_probation" };
      }
      if (!manifest.probation && activeFileName) {
        const deleted = await deleteOrphanPayloads(activeFileName);
        return { deleted, preserved: [activeFileName], inProbation: true, reason: "awaiting_probation" };
      }
    }

    if (!activeFileName) {
      const deleted = await deleteOrphanPayloads(null);
      return { deleted, preserved: [], inProbation: false, reason: deleted.length > 0 ? "cleaned" : "nothing_to_clean" };
    }

    await retryOnFileLock(() => fsp.rm(path.join(payloadsDir, activeFileName), { force: true }), retryOpts);
    const deleted = [activeFileName, ...(await deleteOrphanPayloads(null))];
    const updatedProbation: ProbationState | null = manifest.probation
      ? { ...manifest.probation, passed: true, passedAtMs: manifest.probation.passedAtMs ?? now }
      : null;
    await writeManifest({ schema: EXTERNAL_RESCUE_SCHEMA_VERSION, fallbackPayload: null, probation: updatedProbation, updatedAtMs: now });
    deps.logger?.info("externalCrashRescue.payload_gc_completed", {
      deletedCount: deleted.length,
      candidateVersion: updatedProbation?.candidateVersion ?? null,
    });
    return { deleted, preserved: [], inProbation: false, reason: "cleaned" };
  });

  const verifyMacOsPayload = async (
    payload: CachedRescuePayload,
    payloadPath: string,
    keepExpandedForSwap: boolean,
  ): Promise<VerifyFallbackPayloadResult> => {
    if (payload.signaturePin.kind !== "macos_codesign") {
      return verifyFail("signature_invalid", "Cached fallback payload is missing a macOS codesign pin.");
    }
    const bundleName = payload.signaturePin.appBundleName ?? path.basename(installDir);
    if (!isSafePayloadBasename(bundleName)) {
      return verifyFail("invalid_payload_path", `Unsafe macOS app bundle name: "${bundleName}".`);
    }
    const expandDir = path.join(stagingDir, `verify-${process.pid}-${randomBytes(6).toString("hex")}`);
    const stagedAppPath = path.join(expandDir, bundleName);
    if (!isPathInsideDir(stagedAppPath, expandDir, platform)) {
      return verifyFail("invalid_payload_path", `Expanded bundle path escapes staging directory: "${stagedAppPath}".`);
    }
    const cleanupStaging = async () => {
      await retryOnFileLock(() => fsp.rm(expandDir, { recursive: true, force: true }), retryOpts).catch((error) => {
        deps.logger?.warn("externalCrashRescue.staging_cleanup_failed", { error: errorMessageOf(error) });
      });
    };

    await fsp.mkdir(expandDir, { recursive: true });
    const expand = await runCommand("/usr/bin/ditto", ["-x", "-k", payloadPath, expandDir], { timeout: EXTRACT_TIMEOUT_MS });
    let stagedStat: fs.Stats | null = null;
    try {
      stagedStat = await fsp.lstat(stagedAppPath);
    } catch {
      stagedStat = null;
    }
    if (expand.status !== 0 || !stagedStat || stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
      await cleanupStaging();
      return verifyFail(
        "extract_failed",
        `Could not expand macOS fallback archive: ${(expand.stderr || expand.stdout).trim() || `missing ${bundleName}`}.`,
      );
    }

    const verify = await runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedAppPath], { timeout: CODESIGN_TIMEOUT_MS });
    if (verify.status !== 0) {
      await cleanupStaging();
      return verifyFail(
        "signature_invalid",
        `Cached macOS fallback code signature failed verification: ${(verify.stderr || verify.stdout).trim() || `exit ${verify.status}`}.`,
      );
    }

    const teamProbe = await runCommand("/usr/bin/codesign", ["-dv", "--verbose=2", stagedAppPath], { timeout: CODESIGN_TIMEOUT_MS });
    const team = /^TeamIdentifier=(.+)$/m.exec(`${teamProbe.stderr}\n${teamProbe.stdout}`)?.[1]?.trim() ?? "";
    if (teamProbe.status !== 0 || !team || team === "not set" || team !== payload.signaturePin.teamId) {
      await cleanupStaging();
      return verifyFail(
        "team_id_mismatch",
        `Cached macOS fallback Team ID "${team || "none"}" does not match pinned Team ID "${payload.signaturePin.teamId}".`,
      );
    }

    const bundleInfo = macBundleInfoReader(stagedAppPath);
    if (!bundleInfo?.id || bundleInfo.id !== payload.signaturePin.bundleId) {
      await cleanupStaging();
      return verifyFail(
        "bundle_id_mismatch",
        `Cached macOS fallback bundle ID "${bundleInfo?.id ?? "unknown"}" does not match pinned "${payload.signaturePin.bundleId}".`,
      );
    }
    if (!bundleInfo.version || !versionsEqual(bundleInfo.version, payload.version)) {
      await cleanupStaging();
      return verifyFail(
        "bundle_version_mismatch",
        `Cached macOS fallback Info.plist version "${bundleInfo.version ?? "unknown"}" does not match recorded version "${payload.version}".`,
      );
    }

    if (!keepExpandedForSwap) {
      await cleanupStaging();
      return { ok: true, payload, payloadPath };
    }
    return { ok: true, payload, payloadPath, expandedAppPath: stagedAppPath, cleanupStaging };
  };

  const verifyWindowsPayload = async (
    payload: CachedRescuePayload,
    payloadPath: string,
  ): Promise<VerifyFallbackPayloadResult> => {
    if (payload.signaturePin.kind !== "windows_authenticode") {
      return verifyFail("signature_invalid", "Cached fallback payload is missing a Windows Authenticode publisher pin.");
    }
    let powershellExe: string;
    try {
      powershellExe = resolveWinTool("powershell");
    } catch (error) {
      return verifyFail("signature_invalid", `Unable to resolve trusted PowerShell for Authenticode verification: ${errorMessageOf(error)}`);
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
      { env: { ...env, ADE_RESCUE_PAYLOAD: payloadPath }, timeout: AUTHENTICODE_TIMEOUT_MS },
    );
    let facts: { status?: unknown; subject?: unknown } = {};
    try {
      facts = JSON.parse(probe.stdout) as { status?: unknown; subject?: unknown };
    } catch {
      return verifyFail("signature_invalid", `Could not parse Authenticode signature probe: ${(probe.stderr || probe.stdout).trim() || `exit ${probe.status}`}.`);
    }
    const status = typeof facts.status === "string" ? facts.status.trim() : "";
    if (probe.status !== 0 || status !== "Valid") {
      return verifyFail("signature_invalid", `Cached Windows fallback Authenticode status is "${status || "unknown"}" (expected "Valid").`);
    }
    const subject = typeof facts.subject === "string" ? facts.subject.trim() : "";
    if (!subject || subject !== payload.signaturePin.publisherSubject) {
      return verifyFail("publisher_mismatch", `Cached Windows fallback publisher "${subject || "none"}" does not match pinned subject "${payload.signaturePin.publisherSubject}".`);
    }
    return { ok: true, payload, payloadPath };
  };

  const verifyFallbackPayload = async (options: {
    expectedVersion?: string | null;
    keepExpandedForSwap?: boolean;
  } = {}): Promise<VerifyFallbackPayloadResult> => {
    const boundary = assertRescueDirOutsideInstallDir(rescueDir, installDir, platform);
    if (!boundary.ok) return verifyFail("rescue_inside_install_dir", boundary.detail);

    const payload = readManifest().fallbackPayload;
    if (!payload) return verifyFail("no_cached_payload", "No cached fallback installer payload exists in external rescue storage.");
    if (options.expectedVersion && !versionsEqual(payload.version, options.expectedVersion)) {
      return verifyFail("version_mismatch", `Cached fallback version ${payload.version} does not match expected rollback target ${options.expectedVersion}.`);
    }
    if (!isSafePayloadBasename(payload.fileName)) {
      return verifyFail("invalid_payload_path", `Unsafe fallback payload filename: "${payload.fileName}".`);
    }

    const payloadPath = path.join(payloadsDir, payload.fileName);
    if (!isPathInsideDir(payloadPath, payloadsDir, platform)) {
      return verifyFail("invalid_payload_path", `Fallback payload path escapes rescue cache: "${payloadPath}".`);
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(payloadPath);
    } catch {
      return verifyFail("payload_missing", `Cached fallback payload file is missing: ${payload.fileName}.`);
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
      return verifyFail("payload_missing", `Cached fallback payload is not a regular non-empty file: ${payload.fileName}.`);
    }
    if (stat.size !== payload.sizeBytes) {
      return verifyFail("size_mismatch", `Cached fallback payload size (${stat.size}) does not match recorded size (${payload.sizeBytes}).`);
    }

    const actualSha512 = await computeFileSha512Base64(payloadPath);
    if (!sha512MatchesConstantTime(actualSha512, payload.sha512Base64)) {
      return verifyFail("checksum_mismatch", `Cached fallback payload ${payload.fileName} failed SHA-512 verification (corrupted or tampered).`);
    }

    if (platform === "darwin") return await verifyMacOsPayload(payload, payloadPath, Boolean(options.keepExpandedForSwap));
    if (platform === "win32") return await verifyWindowsPayload(payload, payloadPath);
    return verifyFail("unsupported_platform", `Automated external rescue rollback is not supported on platform "${platform}".`);
  };

  const swapMacOsBundle = async (expandedAppPath: string): Promise<{ ok: true } | { ok: false; detail: string }> => {
    const parentDir = path.dirname(installDir);
    const bundleName = path.basename(installDir);
    const siblingStagedPath = path.join(parentDir, `.${bundleName}.rollback-staged-${process.pid}`);
    const backupPath = path.join(parentDir, `.${bundleName}.rollback-backup-${process.pid}`);
    let movedBroken = false;
    let movedFallback = false;

    try {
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
      let restoreDetail = "";
      if (movedBroken) {
        if (movedFallback) await fsp.rm(installDir, { recursive: true, force: true }).catch(() => undefined);
        try {
          await retryOnFileLock(() => fsp.rename(backupPath, installDir), retryOpts);
        } catch (restoreError) {
          restoreDetail = ` Restoring previous bundle from ${backupPath} also failed: ${errorMessageOf(restoreError)}.`;
          deps.logger?.error?.("externalCrashRescue.mac_restore_backup_failed", {
            backupPath,
            installDir,
            error: errorMessageOf(restoreError),
          });
        }
      }
      await fsp.rm(siblingStagedPath, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, detail: `Atomic macOS rollback swap failed: ${errorMessageOf(error)}.${restoreDetail}` };
    }

    await fsp.rm(backupPath, { recursive: true, force: true }).catch((error) => {
      deps.logger?.warn("externalCrashRescue.mac_backup_cleanup_failed", { backupPath, error: errorMessageOf(error) });
    });
    return { ok: true };
  };

  const executeRollback = (request: CrashRollbackRequest): Promise<CrashRollbackResult> => withCacheLock(async () => {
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
      return rollbackFail(verification.reason, verification.detail);
    }

    const cleanup = verification.cleanupStaging ?? (async () => undefined);
    try {
      if (deps.stopService) {
        const stopped = await deps.stopService();
        if (!stopped.ok) {
          await cleanup();
          return rollbackFail("stop_service_failed", stopped.message ?? "Background service could not be stopped before rollback.");
        }
      }

      if (platform === "darwin") {
        if (!verification.expandedAppPath) {
          await cleanup();
          return rollbackFail("extract_failed", "Verified macOS fallback bundle was not available for swap.");
        }
        const swapped = await swapMacOsBundle(verification.expandedAppPath);
        await cleanup();
        if (!swapped.ok) return rollbackFail("swap_failed", swapped.detail);

        const relaunched = await relaunchMac(installDir);
        if (!relaunched.ok) {
          deps.logger?.warn("externalCrashRescue.mac_relaunch_failed", { installDir, detail: relaunched.detail });
        }
        deps.logger?.warn("externalCrashRescue.rollback_completed", {
          platform,
          brokenVersion: request.brokenVersion,
          restoredVersion: verification.payload.version,
        });
        return { ok: true, rolledBack: true, reason: "macos_bundle_swapped", restoredVersion: verification.payload.version };
      }

      if (platform === "win32") {
        const launch = await retryOnFileLock(async () => {
          const outcome = await launchWinInstaller({
            installerPath: verification.payloadPath,
            installerArgs: ["--updated", "/S", "--force-run"],
            env,
          });
          if (!outcome.ok && outcome.code && TRANSIENT_FILE_LOCK_CODES.has(outcome.code.toUpperCase())) {
            throw Object.assign(new Error(outcome.detail ?? outcome.code), { code: outcome.code });
          }
          return outcome;
        }, retryOpts);
        if (!launch.ok) {
          return rollbackFail("windows_installer_launch_failed", launch.detail ?? "Failed to launch verified Windows fallback installer.");
        }
        deps.logger?.warn("externalCrashRescue.rollback_completed", {
          platform,
          brokenVersion: request.brokenVersion,
          restoredVersion: verification.payload.version,
        });
        return { ok: true, rolledBack: true, reason: "windows_installer_launched", restoredVersion: verification.payload.version };
      }

      await cleanup();
      return rollbackFail("unsupported_platform", `Unsupported platform "${platform}" for external rescue rollback.`);
    } catch (error) {
      await cleanup();
      return rollbackFail("rollback_failed", errorMessageOf(error));
    }
  });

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
export function createCrashRefereeRollbackRunner(rescue: ExternalCrashRescue): CrashRollbackRunner {
  return { executeRollback: (request) => rescue.executeRollback(request) };
}
