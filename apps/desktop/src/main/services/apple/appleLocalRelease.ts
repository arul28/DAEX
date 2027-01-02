import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { provedRepositoryKeysHere } from "../projects/repoProjectResolver";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import {
  APP_STORE_CONNECT_OFF_HERE,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";
import type {
  AppleLocalReleaseArgs,
  AppleLocalReleasePlan,
  AppleLocalReleaseResult,
  AppleReleasePreflightCheck,
} from "../../../shared/types/iosSimulator";
import {
  redactAscOutput,
  type AppStoreConnectCredentialHere,
} from "../appStoreConnect/ascProcess";
import { expoChildEnv, resolveExpoCliScript } from "../expo/expoMetroService";
import { resolveExpoNodeRuntime, type ExpoNodeRuntime } from "../expo/expoNodeRuntime";
import {
  detectExpoProject,
  EXPO_DYNAMIC_CONFIG_FILES,
  readJsonOrNull,
} from "../expo/expoProjectDetect";
import { isCodesignDetritusError } from "../ios/appleTestRun";
import { overflowMissingBuildData } from "../ios/buildDataOverflow";
import { sharedXcodeBuildGate } from "../ios/xcodeBuildGate";
import { StalledCommandError, XCODEBUILD_STALL_MS } from "../ios/xcodebuildProcess";
import { readSigningKeychains, SIGNING_KEY_UNUSABLE, signingKeychainCheck, signingKeyFailure } from "./appleSigningKeychains";
import type { Logger } from "../logging/logger";
import { isPathInside } from "../shared/pathCompare";
import {
  appRecordChecks,
  isPlaceholderBundleId,
  type AscAppRecordLookup,
  type AscSigningAnswer,
  type AscSigningQuestion,
} from "../appStoreConnect/ascAppRecordLookup";
import { appIconCheck, CHECK_ORDER, dryRunPreflightResult, infoPlistCheck, labeled, SKIPPED_DIRS, type PreflightEntry } from "./appleReleasePreflight";
import {
  applicationTargets,
  iosBuildSetting,
  literalTeamId,
  readXcodeProject,
  releaseConfiguration,
  XCODE_APPLICATION_PRODUCT_TYPE,
  type XcodeTarget,
} from "./xcodeProjectFile";

/**
 * Local & peer Mac signed App Store / TestFlight release engine
 * (`daex apple release` on this Mac or `--machine "<Mac>"`).
 *
 * Stack-agnostic across SwiftUI/Xcode, Expo, and hybrid `@expo/ui` / Swift
 * module apps:
 * - Never clobbers an existing `ios/*.xcodeproj` or `ios/*.xcworkspace` (runs
 *   `expo prebuild --platform ios --no-install` only when `ios/` has neither).
 * - Uses zero-`.p12` automatic signing with the project's bound multi-team
 *   App Store Connect `.p8` key materialized into a `0700` ephemeral directory
 *   (`0600` file), unlinking the `.p8` independently before deleting the temp
 *   tree, guaranteed to wipe on completion, error, abort, or SIGINT/SIGTERM.
 * - Strips inherited `ASC_*` auth variables from all build subprocesses and
 *   never logs or leaks `.p8` material.
 */

export type AppleReleaseRunCommand = (
  command: string,
  args: string[],
  options?: {
    cwd?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    stallTimeoutMs?: number;
    logPath?: string;
    signal?: AbortSignal;
    onTeardownPending?: (done: Promise<void>) => void;
  },
) => Promise<{ stdout: string; stderr: string }>;

export type AppleLocalReleaseDeps = {
  logger: Pick<Logger, "info" | "warn" | "debug">;
  /** Resolve the build root: explicit `--project-root`, else the lane worktree, else the project root. */
  resolveRoot: (scope: { projectRoot?: string | null; laneId?: string | null }) => Promise<string>;
  /** Where to place Xcode DerivedData for release builds (inside the lane/project cache). */
  derivedDataPath: (buildRoot: string) => string;
  /** Execute a subprocess with an argv array (never shell interpolation). */
  run: AppleReleaseRunCommand;
  /** Read this computer's bound App Store Connect team key (multi-team aware). */
  readCredential: (options: {
    teamSelector: string | null;
    projectKeys: readonly string[];
  }) => AppStoreConnectCredentialHere | Promise<AppStoreConnectCredentialHere>;
  /** Optional Node runtime resolver for Expo projects (overridable in tests). */
  resolveNodeRuntime?: () => Promise<ExpoNodeRuntime>;
  /** Platform override for cross-platform contract testing. */
  platform?: NodeJS.Platform;
  /** Optional base directory for ephemeral `.p8` temp dirs (defaults to `os.tmpdir()`). */
  tempBaseDir?: string;
  /** Optional abort signal to cancel an in-flight release and wipe ephemeral keys. */
  signal?: AbortSignal;
  /**
   * A dry run's read-only App Store Connect question: is the bundle ID
   * registered and is there an app record for it (`lookupAscAppRecord`).
   * Without it those lines say "not checked", never a pass.
   */
  lookupAppRecord?: (credential: AppStoreConnectVaultCredential, bundleId: string, options: { signal?: AbortSignal } & AscSigningQuestion) => Promise<AscAppRecordLookup>;
};

export type AppleLocalReleaseErrorCode =
  | "not_macos"
  | "not_connected"
  | "off_here"
  | "unknown_team"
  | "invalid_args"
  | "path_outside_root"
  | "project_not_found"
  | "several_projects"
  | "needs_bundle_id"
  | "no_signing_team"
  | "needs_cocoapods"
  | "deps_install_failed"
  | "prebuild_failed"
  | "pod_install_failed"
  | "archive_failed"
  | "export_failed"
  | "aborted";

const ENVIRONMENT_ERROR_CODES: ReadonlySet<AppleLocalReleaseErrorCode> = new Set([
  "needs_cocoapods",
  "deps_install_failed",
  "prebuild_failed",
  "pod_install_failed",
  "archive_failed",
  "export_failed",
]);

export class AppleLocalReleaseError extends Error {
  constructor(
    message: string,
    readonly code: AppleLocalReleaseErrorCode,
  ) {
    super(message);
    this.name = "AppleLocalReleaseError";
    markExpected(this, ENVIRONMENT_ERROR_CODES.has(code) ? "environment" : "user");
  }
}

export const APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE =
  `Apple local release requires macOS with Xcode. Use \`${BRAND.CLI} apple release --upload --machine "<Mac>"\` to release on a paired Mac, or \`${BRAND.CLI} apple release --upload --machine cloud\` to release on ${BRAND.CLOUD_NAME}.`;

const NOT_CONNECTED_MESSAGE = [
  "App Store Connect is not connected.",
  `In a ${BRAND.NAME} chat, ask the person to connect it:`,
  `  ${BRAND.CLI} integrations connect appstore --reason "Sign and upload an iOS release to App Store Connect"`,
  `Or connect it in ${BRAND.NAME} Settings › Integrations › App Store Connect.`,
].join("\n");

const MONOREPO_APP_PARENTS = ["apps", "packages"];
const INSTALL_STALL_MS = 5 * 60_000;
const PREBUILD_STALL_MS = 10 * 60_000;
const SCHEME_LIST_TIMEOUT_MS = 120_000;
const BUILD_SETTINGS_TIMEOUT_MS = 120_000;

const SAFE_NAME_PATTERN = /^[A-Za-z0-9._ +-]{1,128}$/;
const SAFE_BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{1,158}$/;
const SAFE_TEAM_ID_PATTERN = /^[A-Za-z0-9]{4,32}$/;
const SAFE_BUILD_NUMBER_PATTERN = /^[0-9]+(?:\.[0-9]+){0,2}$/;

/** Inherited App Store Connect auth variables stripped from every build subprocess. */
const ASC_INHERITED_AUTH_ENV = /^ASC_(?:PROFILE|KEY_ID|KEY_TYPE|ISSUER_ID|PRIVATE_KEY(?:_PATH|_B64)?|BEARER_TOKEN(?:_COMMAND)?|STRICT_AUTH|WEB_(?:APPLE_ID|PASSWORD|SESSION|SESSION_CACHE_DIR|SESSION_CACHE_BACKEND|2FA_CODE_COMMAND|2FA_METHOD|2FA_PHONE_ID|SECURITY_KEY_PIN))$/;

/** Per-canonical-root release serialization to prevent overlapping builds from corrupting shared mutable paths. */
const releaseQueues = new Map<string, Promise<unknown>>();

function serializeByRoot<T>(canonicalRoot: string, task: () => Promise<T>): Promise<T> {
  const previous = releaseQueues.get(canonicalRoot) ?? Promise.resolve();
  const next = previous.then(task, task);
  // Swallow rejection on the queue tail so callers handle `next` without unhandled rejections.
  const tracked = next.then(() => undefined, () => undefined).finally(() => {
    if (releaseQueues.get(canonicalRoot) === tracked) {
      releaseQueues.delete(canonicalRoot);
    }
  });
  releaseQueues.set(canonicalRoot, tracked);
  return next;
}

/** Strip ambient ASC auth secrets from subprocess environments. */
export function sanitizeReleaseChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (ASC_INHERITED_AUTH_ENV.test(key)) delete env[key];
  }
  return env;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AppleLocalReleaseError("Release was aborted.", "aborted");
  }
}

/* ───────────────────────── Ephemeral .p8 Directory ───────────────────────── */

/**
 * Materialize an App Store Connect `.p8` key inside a `0700` ephemeral
 * directory (`0600` file) and guarantee it is wiped on completion, error,
 * abort signal, or SIGINT/SIGTERM.
 *
 * Security invariants:
 * - Unlinks `p8Path` independently BEFORE removing the directory tree.
 * - Marks cleanup complete only AFTER deletion actually succeeds (so a failed
 *   sync wipe in a signal handler still retries asynchronously in `finally`).
 * - Keeps SIGINT/SIGTERM listeners active until after async cleanup finishes.
 */
export async function withEphemeralAscKeyDir<T>(
  credential: Pick<AppStoreConnectVaultCredential, "keyId" | "privateKeyPem">,
  run: (ctx: { dir: string; p8Path: string; signal: AbortSignal }) => Promise<T>,
  options?: {
    baseDir?: string;
    signal?: AbortSignal;
    warn?: (event: string, data?: Record<string, unknown>) => void;
  },
): Promise<T> {
  assertNotAborted(options?.signal);
  const baseDir = options?.baseDir ?? os.tmpdir();
  await fs.promises.mkdir(baseDir, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(baseDir, "daex-apple-release-"));
  await fs.promises.chmod(dir, 0o700);
  const safeKeyId = credential.keyId.replace(/[^A-Za-z0-9_-]/g, "") || "key";
  const p8Path = path.join(dir, `AuthKey_${safeKeyId}.p8`);

  const internalAbort = new AbortController();
  let p8Removed = false;
  let dirRemoved = false;

  const unlinkP8Sync = () => {
    if (p8Removed) return;
    try {
      fs.unlinkSync(p8Path);
      p8Removed = true;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") p8Removed = true;
    }
  };

  const cleanupSync = () => {
    unlinkP8Sync();
    if (dirRemoved) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      dirRemoved = true;
    } catch {
      // Leave dirRemoved = false so finally's async retry still runs.
    }
  };

  const cleanupAsync = async () => {
    if (!p8Removed) {
      for (let attempt = 0; attempt < 3 && !p8Removed; attempt += 1) {
        try {
          await fs.promises.unlink(p8Path);
          p8Removed = true;
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            p8Removed = true;
          } else if (attempt === 2) {
            options?.warn?.("apple_local_release.p8_unlink_failed", {
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
    }
    if (!dirRemoved) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
        dirRemoved = true;
      } catch (error: unknown) {
        options?.warn?.("apple_local_release.temp_dir_cleanup_failed", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const makeSignalHandler = (sig: NodeJS.Signals) => () => {
    internalAbort.abort(new Error(`Received ${sig}`));
    cleanupSync();
    // If no other listener handles this signal, re-raise so normal termination still occurs.
    if (process.listenerCount(sig) === 0) {
      process.kill(process.pid, sig);
    }
  };
  const onSigInt = makeSignalHandler("SIGINT");
  const onSigTerm = makeSignalHandler("SIGTERM");
  const onAbort = () => {
    internalAbort.abort(options?.signal?.reason);
    cleanupSync();
  };

  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    assertNotAborted(internalAbort.signal);
    await fs.promises.writeFile(p8Path, credential.privateKeyPem, { encoding: "utf8", mode: 0o600 });
    // Explicitly chmod after write so process umask cannot loosen permissions.
    await fs.promises.chmod(p8Path, 0o600);
    assertNotAborted(internalAbort.signal);
    return await run({ dir, p8Path, signal: internalAbort.signal });
  } finally {
    await cleanupAsync();
    process.removeListener("SIGINT", onSigInt);
    process.removeListener("SIGTERM", onSigTerm);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

/* ───────────────────────── Pure Helpers ───────────────────────── */

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Generate `ExportOptions.plist` for zero-`.p12` automatic App Store Connect signing. */
export function buildExportOptionsPlist(options: {
  destination: "upload" | "export";
  teamId?: string | null;
  manageAppVersionAndBuildNumber?: boolean;
}): string {
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>destination</key>`,
    `  <string>${xmlEscape(options.destination)}</string>`,
    `  <key>method</key>`,
    `  <string>app-store-connect</string>`,
    `  <key>signingStyle</key>`,
    `  <string>automatic</string>`,
    `  <key>stripSwiftSymbols</key>`,
    `  <true/>`,
    `  <key>uploadSymbols</key>`,
    `  <true/>`,
  ];
  if (typeof options.manageAppVersionAndBuildNumber === "boolean") {
    lines.push(
      `  <key>manageAppVersionAndBuildNumber</key>`,
      options.manageAppVersionAndBuildNumber ? `  <true/>` : `  <false/>`,
    );
  }
  if (options.teamId?.trim()) {
    lines.push(
      `  <key>teamID</key>`,
      `  <string>${xmlEscape(options.teamId.trim())}</string>`,
    );
  }
  lines.push(`</dict>`, `</plist>`, ``);
  return lines.join("\n");
}

// Xcode streams the actual cause long before its final failure summary.
// A plain "CodeSign /path" is a normal build step, not evidence it failed.
const CODE_SIGN_FAILURE = /\bCodeSign[ \t]+(?:failed|error|denied)\b|(?:^|\s)codesign:[ \t]/i;

async function releaseStageFailure(
  error: unknown,
  stage: "archive" | "export",
  logPath: string,
  deps: Pick<AppleLocalReleaseDeps, "logger" | "run">,
  teamId: string | null,
  signal: AbortSignal,
): Promise<AppleLocalReleaseError> {
  const failure = error as { stdout?: unknown; stderr?: unknown };
  const output = [error instanceof Error ? error.message : String(error), failure?.stderr, failure?.stdout]
    .filter((value) => typeof value === "string" || Buffer.isBuffer(value)).join("\n");
  const stream = fs.createReadStream(logPath, { encoding: "utf8" });
  let diagnostic = "";
  try {
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      if (isCodesignDetritusError(line) || SIGNING_KEY_UNUSABLE.test(line) || /\berror:/i.test(line) || CODE_SIGN_FAILURE.test(line)) {
        diagnostic = redactAscOutput(line.trim()).slice(0, 800);
        break;
      }
    }
  } catch (readError) {
    deps.logger.warn("apple.release.log_read_failed", { stage, logPath, error: redactAscOutput(String(readError)) });
  } finally {
    stream.destroy();
  }
  const text = `${output}\n${diagnostic}`;
  const message = error instanceof StalledCommandError
    ? `The ${stage} ${error.reason}, so ${BRAND.NAME} stopped it. ${error.busy
      ? "The end of the log shows the step that did not finish."
      // codesign waits with no output while macOS asks for the keychain password.
      : `Look at that Mac's screen: a keychain question that waits for an answer stops a release like this. Answer it with "Always Allow", then release again.`}`
    : SIGNING_KEY_UNUSABLE.test(text)
      // Read now: the failure is the moment to see which keychains Xcode could take.
      ? signingKeyFailure(await readSigningKeychains({ run: deps.run, teamId, signal }).catch(() => null))
      : diagnoseAppleReleaseError(text, stage);
  return new AppleLocalReleaseError(
    [message, diagnostic && !message.includes(diagnostic) ? diagnostic : "", `Full log: ${logPath}`].filter(Boolean).join("\n"),
    stage === "archive" ? "archive_failed" : "export_failed",
  );
}

/** Detect common Apple archive/signing/upload blockers and return plain-English guidance. */
export function diagnoseAppleReleaseError(rawOutput: string, stage: "archive" | "export"): string {
  const text = redactAscOutput(rawOutput);
  if (isCodesignDetritusError(text)) {
    return "CodeSign rejected Finder information or resource forks in the app. Remove extended attributes from the affected resources or move the project out of cloud storage, then rebuild.";
  }
  if (/agreement|contract|program license|terms of service|license agreement/i.test(text) && /403|forbidden|accept|expired|account holder|apple developer/i.test(text)) {
    return "Apple Developer Program agreement needs attention. Have the Account Holder sign in to App Store Connect and accept the updated agreement, then retry.";
  }
  if (/No suitable application records were found|Unable to find an app|app record|bundle identifier.*does not match|ITC\.apps\.assetvalidation/i.test(text)) {
    return `No App Store Connect app record exists for this bundle ID yet. Create it with \`${BRAND.CLI} asc web apps create\` or in App Store Connect › Apps, then retry.`;
  }
  if (/Redundant Binary Upload|CFBundleVersion.*(?:already|must be higher)|already exists in App Store Connect|bundle version must be higher/i.test(text)) {
    return "A build with this build number already exists in App Store Connect. Pass a higher `--build-number <n>` and retry.";
  }
  if (/Authentication credentials are missing or invalid|NOT_AUTHORIZED|\b401\b|Invalid JWT|signed bearer token/i.test(text)) {
    return `App Store Connect rejected the API key. Reconnect it via \`${BRAND.CLI} integrations connect appstore\`.`;
  }
  if (/FORBIDDEN|\b403\b|does not allow|insufficient permissions|Admin role/i.test(text)) {
    return `App Store Connect refused the request. Ensure the connected API key has the Admin role in App Store Connect › Users and Access › Integrations, or reconnect via \`${BRAND.CLI} integrations connect appstore\`.`;
  }
  if (/requires a provisioning profile|No profiles for|Code signing is required|Automatic signing is unable to resolve|CODE_SIGN_STYLE/i.test(text)) {
    return "Automatic signing could not resolve a provisioning profile. Ensure the Xcode target uses Automatic signing (`CODE_SIGN_STYLE = Automatic`), remove conflicting manual/Matchfile settings, and pass `--team-id <TEAM_ID>` if multiple Apple Developer teams exist.";
  }
  if (/tool 'xcodebuild' requires Xcode|xcode-select: error|active developer directory.*CommandLineTools/i.test(text)) {
    return "Full Xcode is required to archive iOS apps (Command Line Tools alone is not enough). Install Xcode and run `sudo xcode-select -s /Applications/Xcode.app`.";
  }
  if (CODE_SIGN_FAILURE.test(text)) {
    return "CodeSign failed. Check the signing identity, provisioning profile and entitlements for the target in the build log.";
  }
  const tail = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8)
    .join(" | ");
  return tail
    ? `xcodebuild ${stage} failed: ${tail.slice(0, 600)}`
    : `xcodebuild ${stage} failed with no output.`;
}

function validateSafeArg(value: string | null | undefined, label: string, pattern: RegExp): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!pattern.test(trimmed) || trimmed.startsWith("-")) {
    throw new AppleLocalReleaseError(`Invalid ${label}: "${trimmed}".`, "invalid_args");
  }
  return trimmed;
}

/**
 * Validate that `target` (or its nearest existing ancestor, for paths not yet
 * created) resolves inside `base` after canonicalizing symlinks.
 */
async function insideProjectStrict(target: string, base: string): Promise<boolean> {
  const resolvedBase = path.resolve(base);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedTarget, resolvedBase)) return false;
  const realBase = await fs.promises.realpath(resolvedBase).catch(() => resolvedBase);
  let probe = resolvedTarget;
  while (true) {
    try {
      const realProbe = await fs.promises.realpath(probe);
      return isPathInside(realProbe, realBase);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
      const parent = path.dirname(probe);
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

/** Detect JS lockfile walking up from `appDir` to `root` (bun, pnpm, yarn, npm). */
export function detectJsInstallPlan(appDir: string, root: string): { dir: string; command: string; args: string[]; lockfile: string | null } {
  const stop = path.resolve(root);
  const lockfileRules: ReadonlyArray<{ file: string; command: string; args: string[] }> = [
    { file: "bun.lock", command: "bun", args: ["install"] },
    { file: "bun.lockb", command: "bun", args: ["install"] },
    { file: "pnpm-lock.yaml", command: "pnpm", args: ["install"] },
    { file: "yarn.lock", command: "yarn", args: ["install"] },
    { file: "package-lock.json", command: "npm", args: ["ci"] },
  ];
  for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
    for (const rule of lockfileRules) {
      if (fs.existsSync(path.join(dir, rule.file))) {
        return { dir, command: rule.command, args: [...rule.args], lockfile: rule.file };
      }
    }
    if (dir === stop || path.dirname(dir) === dir) break;
  }
  return { dir: path.resolve(appDir), command: "npm", args: ["install"], lockfile: null };
}

type XcodeContainer = { flag: "-workspace" | "-project"; path: string };

/** List all buildable `.xcworkspace` (excluding `Pods.xcworkspace`) or `.xcodeproj` entries in `dir`. */
function listXcodeContainersInDir(dir: string): XcodeContainer[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const workspaces = entries
    .filter((entry) => entry.endsWith(".xcworkspace") && entry !== "Pods.xcworkspace")
    .sort()
    .map((entry): XcodeContainer => ({ flag: "-workspace", path: path.join(dir, entry) }));
  if (workspaces.length > 0) return workspaces;
  return entries
    .filter((entry) => entry.endsWith(".xcodeproj"))
    .sort()
    .map((entry): XcodeContainer => ({ flag: "-project", path: path.join(dir, entry) }));
}

export function findXcodeContainerInDir(dir: string): XcodeContainer | null {
  const containers = listXcodeContainersInDir(dir);
  return containers.length === 1 ? containers[0]! : containers[0] ?? null;
}

/**
 * Whether `iosDir` already contains ANY `.xcodeproj` or `.xcworkspace`
 * (including `Pods.xcworkspace`). Throws on unreadable directory errors instead
 * of treating them as absent, so `expo prebuild` can never clobber an existing
 * hand-edited `ios/` directory.
 */
export function hasExistingXcodeContainer(iosDir: string): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync(iosDir);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new AppleLocalReleaseError(
      `Could not inspect ${iosDir}: ${error instanceof Error ? error.message : String(error)}`,
      "prebuild_failed",
    );
  }
  return entries.some((entry) => entry.endsWith(".xcodeproj") || entry.endsWith(".xcworkspace"));
}

async function podsMatchLockfile(podDir: string, appDir: string): Promise<boolean> {
  const manifestPath = path.join(podDir, "Pods", "Manifest.lock");
  const lockPath = path.join(podDir, "Podfile.lock");
  const podfilePath = path.join(podDir, "Podfile");
  const pkgPath = path.join(appDir, "package.json");
  const [lock, manifest, manifestStat, podfileStat, pkgStat] = await Promise.all([
    fs.promises.readFile(lockPath, "utf8").catch(() => null),
    fs.promises.readFile(manifestPath, "utf8").catch(() => null),
    fs.promises.stat(manifestPath).catch(() => null),
    fs.promises.stat(podfilePath).catch(() => null),
    fs.promises.stat(pkgPath).catch(() => null),
  ]);
  if (lock === null || lock !== manifest || !manifestStat) return false;
  // If Podfile or package.json was edited after the last `pod install`, pods may be stale.
  if (podfileStat && podfileStat.mtimeMs > manifestStat.mtimeMs) return false;
  if (pkgStat && pkgStat.mtimeMs > manifestStat.mtimeMs) return false;
  return true;
}

function listSchemesFromJson(listJson: string): string[] | null {
  try {
    const parsed = JSON.parse(listJson) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } };
    return parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
  } catch {
    return null;
  }
}

function pickScheme(schemes: readonly string[], containerPath: string): string | null {
  const named = path.basename(containerPath).replace(/\.(xcworkspace|xcodeproj)$/u, "");
  return (
    schemes.find((scheme) => scheme === named)
    ?? schemes.find((scheme) => !scheme.startsWith("Pods") && !scheme.startsWith("React") && !scheme.endsWith("Tests"))
    ?? schemes[0]
    ?? null
  );
}

/**
 * Parse target-specific `xcodebuild -showBuildSettings` output and prefer the
 * iPhone application target: never a framework or an extension (which Xcode
 * may print first), and never an App Clip or a watch app while the app is there.
 */
export function parseApplicationBuildSettings(stdout: string, preferredScheme?: string | null): Record<string, string> {
  const blocks: Array<{ target: string | null; settings: Record<string, string> }> = [];
  let current: { target: string | null; settings: Record<string, string> } = { target: null, settings: {} };
  for (const line of stdout.split(/\r?\n/)) {
    // Xcode quotes a target name with a space in it.
    const header = /^Build settings for action .+ and target "?(.+?)"?:$/.exec(line.trim());
    if (header) {
      if (Object.keys(current.settings).length > 0) blocks.push(current);
      current = { target: header[1]!.trim(), settings: {} };
      continue;
    }
    // Any case: Xcode's Info.plist settings end in the plist key (`INFOPLIST_KEY_ITSAppUsesNonExemptEncryption`).
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (match && !(match[1]! in current.settings)) {
      current.settings[match[1]!] = match[2]!.trim();
    }
  }
  if (Object.keys(current.settings).length > 0) blocks.push(current);
  if (blocks.length === 0) return {};
  const iphoneApps = blocks.filter((b) => b.settings.PRODUCT_TYPE === XCODE_APPLICATION_PRODUCT_TYPE
    && !/^(?:watch|appletv|xr|macosx)/.test(b.settings.PLATFORM_NAME ?? ""));
  const appBlocks = iphoneApps.length > 0 ? iphoneApps : blocks.filter((b) =>
    b.settings.WRAPPER_EXTENSION === "app" || b.settings.PRODUCT_TYPE === XCODE_APPLICATION_PRODUCT_TYPE);
  if (appBlocks.length > 0) {
    if (preferredScheme) {
      const exact = appBlocks.find(
        (b) => b.target === preferredScheme || b.settings.PRODUCT_NAME === preferredScheme,
      );
      if (exact) return exact.settings;
    }
    return appBlocks[0]!.settings;
  }
  return blocks[0]!.settings;
}

/**
 * `xcodebuild` overrides that rename the app's own target and nothing else.
 *
 * A plain `PRODUCT_BUNDLE_IDENTIFIER=…` reaches every target of the build, so
 * a widget, a clip or a share extension took the app's ID and Apple refused
 * the app. Here each target looks up a setting named after itself: only the
 * app's exists, and the others keep the ID they have.
 */
export function appBundleIdOverride(appTarget: string, bundleId: string): string[] {
  return [
    `DAEX_BUNDLE_ID_${appTarget}=${bundleId}`,
    "PRODUCT_BUNDLE_IDENTIFIER=$(DAEX_BUNDLE_ID_$(TARGET_NAME):default=$(inherited))",
  ];
}

/** Characters that end or split a setting's name on `xcodebuild`'s command line: it then ignores the override. */
const UNSCOPABLE_TARGET_NAME = /[=[\]]/;

/** The projects a container builds: itself, or those a workspace names and any beside it. */
function projectsOf(container: XcodeContainer): string[] {
  if (container.flag === "-project") return [container.path];
  const dir = path.dirname(container.path);
  let named: string[] = [];
  try {
    const contents = fs.readFileSync(path.join(container.path, "contents.xcworkspacedata"), "utf8");
    named = [...contents.matchAll(/location\s*=\s*"(?:group|container):([^"]+\.xcodeproj)"/g)].map((match) => path.resolve(dir, match[1]!));
  } catch {
    // A workspace with no readable contents still has the projects beside it.
  }
  const beside = fs.readdirSync(dir).filter((name) => name.endsWith(".xcodeproj")).map((name) => path.join(dir, name));
  return [...new Set([...named, ...beside])];
}

/** The app target as the project file has it, for when `xcodebuild` would not print its settings. */
function appTargetOnDisk(container: XcodeContainer, scheme: string | null): XcodeTarget | null {
  const apps = projectsOf(container).flatMap((project) => applicationTargets(readXcodeProject(project) ?? { targets: [], allSettings: [] }));
  return apps.find((target) => target.name === scheme || target.productName === scheme) ?? (apps.length === 1 ? apps[0]! : null);
}

/**
 * Resolve App Store Connect project binding keys for `root`.
 * Includes git origin scope key AND local path key for BOTH `root` and the
 * owning repository root (so a lane worktree under `<repo>/.ade/worktrees/<id>`
 * inherits the project's bound team!).
 */
export async function resolveProjectKeysForRoot(root: string): Promise<string[]> {
  const keys = new Set<string>();
  const normalizedRoot = path.resolve(root).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const [originResult, commonDirResult] = await Promise.all([
    execFileAsync("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    }).catch(() => null),
    execFileAsync("git", ["rev-parse", "--git-common-dir"], {
      cwd: root,
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    }).catch(() => null),
  ]);
  const origin = originResult?.stdout.trim();
  if (origin) {
    // Under every proved address: Settings saves the project's team under the
    // repository's current one, and a folder's remote can still name an old one.
    const repoKey = accountRepoScopeKey(origin)?.toLowerCase();
    if (repoKey) for (const key of provedRepositoryKeysHere(repoKey)) keys.add(key.toLowerCase());
  }
  // If inside a git worktree, also include the owning primary repo root's local key.
  const commonDir = commonDirResult?.stdout.trim();
  if (commonDir) {
    const resolvedCommon = path.resolve(root, commonDir);
    if (path.basename(resolvedCommon) === ".git") {
      const ownerRoot = path.dirname(resolvedCommon).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      if (ownerRoot) keys.add(`local:${ownerRoot}`);
    }
  }
  // Fallback for worktrees without git metadata: `<owner>/.ade/worktrees/<lane>` -> `local:<owner>`.
  const adeWorktreeMatch = /^(.+)\/\.ade\/worktrees\/[^/]+$/i.exec(normalizedRoot);
  if (adeWorktreeMatch?.[1]) {
    keys.add(`local:${adeWorktreeMatch[1]}`);
  }
  if (normalizedRoot) keys.add(`local:${normalizedRoot}`);
  return Array.from(keys);
}

async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

type DiscoveredProject = {
  appDir: string;
  projectKind: "expo" | "xcode";
  container: XcodeContainer | null;
  bundleIdentifier: string | null;
  explicitContainer: boolean;
};

async function discoverReleaseProject(
  root: string,
  args: Pick<AppleLocalReleaseArgs, "path" | "workspace" | "project">,
): Promise<DiscoveredProject> {
  const base = path.resolve(root);
  if (args.workspace?.trim() && args.project?.trim()) {
    throw new AppleLocalReleaseError("Pass either --workspace or --project, not both.", "invalid_args");
  }

  let appDir = base;
  if (args.path?.trim()) {
    appDir = path.resolve(base, args.path.trim());
    if (!(await insideProjectStrict(appDir, base))) {
      throw new AppleLocalReleaseError(`${appDir} is outside the project ${base}.`, "path_outside_root");
    }
    if (!fs.existsSync(appDir)) {
      throw new AppleLocalReleaseError(`App directory does not exist: ${appDir}.`, "project_not_found");
    }
  }

  // Explicit --workspace or --project wins for container selection.
  if (args.workspace?.trim() || args.project?.trim()) {
    const isWorkspace = Boolean(args.workspace?.trim());
    const rawTarget = (isWorkspace ? args.workspace : args.project)!.trim();
    const resolved = path.resolve(appDir, rawTarget);
    if (!(await insideProjectStrict(resolved, base))) {
      throw new AppleLocalReleaseError(`${resolved} is outside the project ${base}.`, "path_outside_root");
    }
    if (!fs.existsSync(resolved)) {
      throw new AppleLocalReleaseError(`Xcode ${isWorkspace ? "workspace" : "project"} not found: ${resolved}.`, "project_not_found");
    }
    // If container lives inside `<expoApp>/ios/<App>.xcworkspace`, detect the enclosing Expo app dir too.
    let effectiveAppDir = appDir;
    const containerParent = path.dirname(resolved);
    if (path.basename(containerParent) === "ios") {
      const maybeExpoRoot = path.dirname(containerParent);
      if ((await insideProjectStrict(maybeExpoRoot, base)) && (await detectExpoProject(maybeExpoRoot)).isExpo) {
        effectiveAppDir = maybeExpoRoot;
      }
    }
    const detection = await detectExpoProject(effectiveAppDir);
    return {
      appDir: effectiveAppDir,
      projectKind: detection.isExpo ? "expo" : "xcode",
      container: { flag: isWorkspace ? "-workspace" : "-project", path: resolved },
      bundleIdentifier: detection.bundleIdentifier,
      explicitContainer: true,
    };
  }

  const inspectDir = async (dir: string): Promise<DiscoveredProject[]> => {
    if (!(await insideProjectStrict(dir, base))) return [];
    const expo = await detectExpoProject(dir);
    if (expo.isExpo) {
      const iosDir = path.join(dir, "ios");
      const containers = fs.existsSync(iosDir) && (await insideProjectStrict(iosDir, base))
        ? listXcodeContainersInDir(iosDir)
        : [];
      if (containers.length > 1) {
        return containers.map((container) => ({
          appDir: dir,
          projectKind: "expo",
          container,
          bundleIdentifier: expo.bundleIdentifier,
          explicitContainer: false,
        }));
      }
      return [{
        appDir: dir,
        projectKind: "expo",
        container: containers[0] ?? null,
        bundleIdentifier: expo.bundleIdentifier,
        explicitContainer: false,
      }];
    }
    const directContainers = listXcodeContainersInDir(dir);
    if (directContainers.length > 0) {
      return directContainers.map((container) => ({
        appDir: dir,
        projectKind: "xcode",
        container,
        bundleIdentifier: null,
        explicitContainer: false,
      }));
    }
    const nestedIos = path.join(dir, "ios");
    if (fs.existsSync(nestedIos) && (await insideProjectStrict(nestedIos, base))) {
      const nestedContainers = listXcodeContainersInDir(nestedIos);
      if (nestedContainers.length > 0) {
        return nestedContainers.map((container) => ({
          appDir: dir,
          projectKind: "xcode",
          container,
          bundleIdentifier: null,
          explicitContainer: false,
        }));
      }
    }
    return [];
  };

  const directMatches = await inspectDir(appDir);
  if (directMatches.length === 1) return directMatches[0]!;
  if (directMatches.length > 1) {
    const names = directMatches.map((m) => path.relative(base, m.container?.path ?? m.appDir)).sort();
    throw new AppleLocalReleaseError(
      `Found multiple Xcode projects in ${appDir} (${names.join(", ")}). Pass --workspace or --project to choose one.`,
      "several_projects",
    );
  }

  if (args.path?.trim()) {
    throw new AppleLocalReleaseError(
      `No Expo app or Xcode project found in ${appDir}.`,
      "project_not_found",
    );
  }

  // Monorepo discovery: deduplicate by canonical container path (so `apps` + `apps/ios` never double-counts `apps/ios/ADE.xcodeproj`).
  const candidates = [
    ...(await childDirs(base)),
    ...(await Promise.all(MONOREPO_APP_PARENTS.map((parent) => childDirs(path.join(base, parent))))).flat(),
  ];
  const deduped = new Map<string, DiscoveredProject>();
  for (const dir of new Set(candidates)) {
    const matches = await inspectDir(dir);
    for (const match of matches) {
      const keyTarget = match.container?.path ?? match.appDir;
      const canonical = await fs.promises.realpath(keyTarget).catch(() => path.resolve(keyTarget));
      const existing = deduped.get(canonical);
      // Prefer an Expo/JS app root over a nested native `ios/` folder when both point to the same container.
      const preferCandidate = !existing
        || (match.projectKind === "expo" && existing.projectKind !== "expo")
        || (match.projectKind === existing.projectKind && match.appDir.length > existing.appDir.length);
      if (preferCandidate) {
        deduped.set(canonical, match);
      }
    }
  }
  const found = Array.from(deduped.values());
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    const rels = found.map((item) => path.relative(base, item.container?.path ?? item.appDir) || ".").sort();
    throw new AppleLocalReleaseError(
      `Found multiple iOS/Expo projects (${rels.join(", ")}). Pass --path, --workspace, or --project to choose one.`,
      "several_projects",
    );
  }
  throw new AppleLocalReleaseError(
    `No Expo app or Xcode project found in ${base}. Pass --path, --workspace, or --project.`,
    "project_not_found",
  );
}

function collectSigningConflictWarnings(appDir: string, root: string): string[] {
  const warnings: string[] = [];
  if (fs.existsSync(path.join(appDir, "eas.json")) || fs.existsSync(path.join(root, "eas.json"))) {
    warnings.push(
      `Detected eas.json — ${BRAND.NAME} uses automatic signing with your vaulted App Store Connect key (-allowProvisioningUpdates). If your Xcode target has manual EAS signing profiles configured, switch CODE_SIGN_STYLE to Automatic to avoid signing conflicts.`,
    );
  }
  const matchfileCandidates = [
    path.join(appDir, "ios", "fastlane", "Matchfile"),
    path.join(appDir, "fastlane", "Matchfile"),
    path.join(appDir, "Matchfile"),
    path.join(root, "fastlane", "Matchfile"),
  ];
  if (matchfileCandidates.some((candidate) => fs.existsSync(candidate))) {
    warnings.push(
      `Detected fastlane Matchfile — ${BRAND.NAME} uses automatic signing with your vaulted App Store Connect key (-allowProvisioningUpdates), which can conflict with manual match profiles if CODE_SIGN_STYLE is Manual.`,
    );
  }
  return warnings;
}

/** Why a release with no Developer Team ID stops, and the one flag that fixes it. */
function noSigningTeamMessage(projectKind: "expo" | "xcode", apple: AscSigningAnswer["developerTeam"] = null): string {
  const pass = apple
    ? `pass --team-id ${apple.id} (${apple.source === "certificate" ? "the team on your Apple certificates" : "your bundle ID's App ID prefix, which is the team ID except on some older accounts"})`
    : `pass --team-id (\`${BRAND.CLI} apple plan ship\` finds it, or see developer.apple.com › Membership)`;
  return projectKind === "expo"
    ? `This Expo app doesn't name its Apple team. Add ios.appleTeamId to app.json, or ${pass}.`
    : `No Apple team set for signing. Pick one in Xcode (Signing & Capabilities), or ${pass}.`;
}

async function hasExportComplianceDeclared(
  appDir: string,
  infoPlistRelPath: string | null,
  sourceRoot: string,
): Promise<boolean> {
  const appJson = await readJsonOrNull<{ expo?: { ios?: { infoPlist?: Record<string, unknown>; config?: { usesNonExemptEncryption?: unknown } } } }>(
    path.join(appDir, "app.json"),
  );
  if (
    appJson?.expo?.ios?.config?.usesNonExemptEncryption !== undefined
    || appJson?.expo?.ios?.infoPlist?.ITSAppUsesNonExemptEncryption !== undefined
  ) {
    return true;
  }
  if (infoPlistRelPath) {
    const plistPath = path.resolve(sourceRoot, infoPlistRelPath);
    const content = await fs.promises.readFile(plistPath, "utf8").catch(() => null);
    if (content && /<key>\s*ITSAppUsesNonExemptEncryption\s*<\/key>/u.test(content)) {
      return true;
    }
  }
  return false;
}

async function writeXcodeEnvLocal(iosDir: string, nodePath: string, root: string): Promise<void> {
  const envLocalPath = path.join(iosDir, ".xcode.env.local");
  if (!(await insideProjectStrict(envLocalPath, root))) {
    throw new AppleLocalReleaseError(`${envLocalPath} escapes the project root.`, "path_outside_root");
  }
  const escaped = nodePath.replace(/'/g, `'\\''`);
  const line = `export NODE_BINARY='${escaped}'\n`;
  const existing = await fs.promises.readFile(envLocalPath, "utf8").catch(() => null);
  if (existing !== null) {
    if (/^export\s+NODE_BINARY=/m.test(existing)) {
      const updated = existing.replace(/^export\s+NODE_BINARY=.*$/m, line.trimEnd());
      if (updated !== existing) await fs.promises.writeFile(envLocalPath, updated, "utf8");
      return;
    }
    await fs.promises.writeFile(envLocalPath, `${existing.trimEnd()}\n${line}`, "utf8");
    return;
  }
  await fs.promises.writeFile(envLocalPath, line, "utf8");
}

function listIpasInDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
      .filter((entry) => entry.endsWith(".ipa"))
      .sort()
      .map((entry) => path.join(dir, entry));
  } catch {
    return [];
  }
}

/**
 * Apply an explicit `--build-number` to the archived `.app/Info.plist`, all
 * embedded `.appex` extensions (`PlugIns/*.appex/Info.plist`), and archive
 * metadata inside the ephemeral `.xcarchive` (never mutating the working tree)
 * so Expo/native apps with literal `CFBundleVersion` values honor
 * `--build-number` without triggering Apple's extension version-mismatch rejection.
 */
async function ensureArchivedBuildNumber(
  archivePath: string,
  buildNumber: string,
  run: AppleReleaseRunCommand,
  signal?: AbortSignal,
): Promise<void> {
  const appsDir = path.join(archivePath, "Products", "Applications");
  let appEntries: string[];
  try {
    appEntries = fs.readdirSync(appsDir).filter((e) => e.endsWith(".app"));
  } catch {
    return;
  }
  const plistTargets: string[] = [];
  const collectBundlePlists = (bundlePath: string) => {
    const infoPlist = path.join(bundlePath, "Info.plist");
    if (fs.existsSync(infoPlist)) plistTargets.push(infoPlist);
    for (const [subDir, extSuffix] of [
      ["PlugIns", ".appex"],
      ["Watch", ".app"],
      ["AppClips", ".app"],
    ] as const) {
      const containerDir = path.join(bundlePath, subDir);
      try {
        for (const child of fs.readdirSync(containerDir).filter((e) => e.endsWith(extSuffix))) {
          collectBundlePlists(path.join(containerDir, child));
        }
      } catch {
        // Subdirectory absent.
      }
    }
  };
  for (const appBundle of appEntries) {
    collectBundlePlists(path.join(appsDir, appBundle));
  }
  for (const plistPath of plistTargets) {
    try {
      await run("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleVersion ${buildNumber}`, plistPath], {
        timeoutMs: 30_000,
        signal,
      });
    } catch (error) {
      throw new AppleLocalReleaseError(
        `Failed to stamp CFBundleVersion=${buildNumber} in ${path.basename(path.dirname(plistPath))}/Info.plist: ${redactAscOutput(error instanceof Error ? error.message : String(error))}`,
        "archive_failed",
      );
    }
  }
  const archivePlist = path.join(archivePath, "Info.plist");
  if (fs.existsSync(archivePlist)) {
    try {
      await run("/usr/libexec/PlistBuddy", ["-c", `Set :ApplicationProperties:CFBundleVersion ${buildNumber}`, archivePlist], {
        timeoutMs: 30_000,
        signal,
      });
    } catch (error) {
      throw new AppleLocalReleaseError(
        `Failed to stamp archive Info.plist CFBundleVersion=${buildNumber}: ${redactAscOutput(error instanceof Error ? error.message : String(error))}`,
        "archive_failed",
      );
    }
  }
}

/* ───────────────────────── Main Engine ───────────────────────── */

export async function runAppleLocalRelease(
  args: AppleLocalReleaseArgs,
  deps: AppleLocalReleaseDeps,
): Promise<AppleLocalReleaseResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new AppleLocalReleaseError(APPLE_LOCAL_RELEASE_NOT_MAC_MESSAGE, "not_macos");
  }
  const root = await deps.resolveRoot({ projectRoot: args.projectRoot, laneId: args.laneId });
  const canonicalRoot = await fs.promises.realpath(root).catch(() => path.resolve(root));
  return await serializeByRoot(canonicalRoot, () => runAppleLocalReleaseSerialized(args, deps, root));
}

async function runAppleLocalReleaseSerialized(
  args: AppleLocalReleaseArgs,
  deps: AppleLocalReleaseDeps,
  root: string,
): Promise<AppleLocalReleaseResult> {
  const startedAt = Date.now();
  assertNotAborted(deps.signal);

  const configuration = validateSafeArg(args.configuration, "configuration", SAFE_NAME_PATTERN) ?? "Release";
  const explicitScheme = validateSafeArg(args.scheme, "scheme", SAFE_NAME_PATTERN);
  const explicitBundleId = validateSafeArg(args.bundleId, "bundleId", SAFE_BUNDLE_ID_PATTERN);
  const explicitTeamId = validateSafeArg(args.teamId, "teamId", SAFE_TEAM_ID_PATTERN);
  const explicitBuildNumber = validateSafeArg(args.buildNumber, "buildNumber", SAFE_BUILD_NUMBER_PATTERN);
  const dryRun = args.dryRun === true;

  // Validate destination flags strictly: honor `testflight: false` so it NEVER silently uploads.
  if (args.exportOnly === true && args.testflight === true) {
    throw new AppleLocalReleaseError("Pass either --export-only or --testflight, not both.", "invalid_args");
  }
  const exportOnly = args.exportOnly === true || args.testflight === false;
  const teamSelector = args.team?.trim() || process.env.DAEX_ASC_TEAM?.trim() || null;

  // Validate --out-dir containment upfront (before dryRun branch or any build work).
  let resolvedOutDir: string | null = null;
  if (args.outDir?.trim()) {
    resolvedOutDir = path.resolve(root, args.outDir.trim());
    if (!(await insideProjectStrict(resolvedOutDir, root))) {
      throw new AppleLocalReleaseError(`Output directory ${resolvedOutDir} is outside the project ${root}.`, "path_outside_root");
    }
  }

  const projectKeys = await resolveProjectKeysForRoot(root);

  // `--dry-run` is a preflight checklist: each problem becomes a failed check
  // and the run goes on to check the rest, instead of stopping at the first.
  const checks: AppleReleasePreflightCheck[] = [];
  const check = (entry: PreflightEntry): void => {
    checks.push(labeled(entry));
  };
  /** A real release throws `error`; a dry run records it as a failed check and continues. */
  const failOrThrow = (id: AppleReleasePreflightCheck["id"], error: AppleLocalReleaseError): void => {
    if (!dryRun) throw error;
    check({ id, status: "fail", detail: error.message });
  };

  if (dryRun) {
    const xcodeVersion = await deps.run("xcodebuild", ["-version"], { cwd: root, env: sanitizeReleaseChildEnv(process.env), timeoutMs: 30_000, signal: deps.signal })
      .then(({ stdout }) => stdout.split("\n")[0]?.trim() || "Xcode", () => null);
    check(xcodeVersion
      ? { id: "xcode", status: "pass", detail: xcodeVersion }
      : { id: "xcode", status: "fail", detail: "xcodebuild did not run. Install Xcode, then run `sudo xcode-select -s /Applications/Xcode.app` and open Xcode once to finish its first launch." });
  }

  // Resolve App Store Connect multi-team key BEFORE doing any heavy build work.
  const credHere = await deps.readCredential({ teamSelector, projectKeys });
  const credentialError = ((): AppleLocalReleaseError | null => {
    if (credHere.state === "missing") return new AppleLocalReleaseError(NOT_CONNECTED_MESSAGE, "not_connected");
    if (credHere.state === "off_here") {
      return new AppleLocalReleaseError(
        `${APP_STORE_CONNECT_OFF_HERE}\nEnable it in ${BRAND.NAME} Settings › Integrations › App Store Connect, or run on a Mac that has it.`,
        "off_here",
      );
    }
    if (credHere.state === "unreadable") {
      return new AppleLocalReleaseError(
        `Your account's App Store Connect entry could not be read on this computer. Refresh or update ${BRAND.NAME} before releasing.`,
        "not_connected",
      );
    }
    if (credHere.state === "unknown_team") {
      const detail = credHere.ambiguous
        ? `App Store Connect team "${credHere.selector}" matches multiple teams: ${credHere.available.join(", ")}. Pass the exact team name, Key ID, or Issuer ID.`
        : `App Store Connect team "${credHere.selector}" is not connected. Connected teams: ${credHere.available.join(", ")}.`;
      return new AppleLocalReleaseError(detail, "unknown_team");
    }
    return null;
  })();
  if (credentialError) failOrThrow("appStoreConnect", credentialError);
  const credential = credHere.state === "ready" ? credHere.credential : null;
  if (credential) {
    // A dry run asks Apple about the key with the bundle ID below; until then it is only the saved key.
    check({
      id: "appStoreConnect",
      status: dryRun ? "skip" : "pass",
      detail: `Signs with ${credential.teamName ? `team ${credential.teamName}` : "the connected team"} (key ${credential.keyId})${teamSelector ? `, picked by --team ${teamSelector}` : ""}${dryRun ? "; not checked with Apple without a bundle ID" : ""}.`,
    });
  }

  let discovered: DiscoveredProject;
  try {
    discovered = await discoverReleaseProject(root, args);
  } catch (error) {
    if (!dryRun || !(error instanceof AppleLocalReleaseError)) throw error;
    check({ id: "project", status: "fail", detail: error.message });
    for (const id of CHECK_ORDER.filter((entry) => !checks.some((done) => done.id === entry))) {
      check({ id, status: "skip", detail: "Needs a project." });
    }
    return dryRunPreflightResult({ checks, startedAt, configuration, exportOnly, projectKind: "unknown" });
  }
  const { appDir, projectKind, explicitContainer } = discovered;
  if (dryRun) {
    check({
      id: "project",
      status: "pass",
      detail: `${projectKind === "expo" ? "Expo app" : "Xcode project"} in ${path.relative(root, appDir) || "."}${discovered.container ? ` (${path.relative(root, discovered.container.path)})` : ""}.`,
    });
  }
  const warnings = collectSigningConflictWarnings(appDir, root);
  const derivedData = deps.derivedDataPath(root);
  const runId = crypto.randomBytes(4).toString("hex");
  const logDir = path.join(path.dirname(derivedData), "release-logs");
  const cleanBaseEnv = sanitizeReleaseChildEnv(process.env);

  let container = discovered.container;
  let needsJsInstall = false;
  let needsPrebuild = false;
  let needsPodInstall = false;
  let nodeRuntime: ExpoNodeRuntime | null = null;

  const podDir = projectKind === "expo"
    ? path.join(appDir, "ios")
    : container
      ? path.dirname(container.path)
      : fs.existsSync(path.join(appDir, "ios", "Podfile"))
        ? path.join(appDir, "ios")
        : appDir;

  if (projectKind === "expo") {
    const iosDir = path.join(appDir, "ios");
    if (fs.existsSync(iosDir) && !(await insideProjectStrict(iosDir, root))) {
      throw new AppleLocalReleaseError(`ios/ directory ${iosDir} escapes the project root.`, "path_outside_root");
    }
    const hasCli = Boolean(resolveExpoCliScript(appDir));
    const hasNodeModules = fs.existsSync(path.join(appDir, "node_modules"));
    needsJsInstall = Boolean(args.install) || (!hasCli && !hasNodeModules) || !hasCli;

    const existingIosContainer = hasExistingXcodeContainer(iosDir);
    needsPrebuild = !existingIosContainer && !container;

    // Validate Expo bundleIdentifier BEFORE branching on dryRun so dryRun catches missing bundleId!
    if (needsPrebuild) {
      const hasDynamicConfig = EXPO_DYNAMIC_CONFIG_FILES.some((name) => fs.existsSync(path.join(appDir, name)));
      if (!discovered.bundleIdentifier && !hasDynamicConfig) {
        failOrThrow("bundleId", new AppleLocalReleaseError(
          `app.json has no expo.ios.bundleIdentifier, which Expo prebuild needs for a release build. Add expo.ios.bundleIdentifier in app.json and retry.`,
          "needs_bundle_id",
        ));
      }
    }
  } else {
    // Non-Expo React Native / JS-backed native projects: install JS deps when --install is passed or react-native node_modules are missing.
    const pkg = await readJsonOrNull<{ dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }>(
      path.join(appDir, "package.json"),
    );
    const hasRn = Boolean(pkg && ("react-native" in (pkg.dependencies ?? {}) || "react-native" in (pkg.devDependencies ?? {})));
    const hasNodeModules = fs.existsSync(path.join(appDir, "node_modules"));
    needsJsInstall = Boolean(pkg && (args.install || (hasRn && !hasNodeModules)));
  }

  const podfileExists = fs.existsSync(path.join(podDir, "Podfile"));
  const podsUpToDate = podfileExists ? await podsMatchLockfile(podDir, appDir) : true;
  const hasWorkspace = container?.flag === "-workspace" || findXcodeContainerInDir(podDir)?.flag === "-workspace";
  needsPodInstall = needsPrebuild || (podfileExists && (needsJsInstall || !podsUpToDate || !hasWorkspace));

  if (!dryRun && (needsJsInstall || needsPrebuild || needsPodInstall || projectKind === "expo")) {
    await fs.promises.mkdir(derivedData, { recursive: true });
    await fs.promises.mkdir(logDir, { recursive: true });
    if (projectKind === "expo" || needsJsInstall) {
      nodeRuntime = await (deps.resolveNodeRuntime ?? resolveExpoNodeRuntime)();
    }

    if (needsJsInstall && nodeRuntime) {
      assertNotAborted(deps.signal);
      const plan = detectJsInstallPlan(appDir, root);
      try {
        await deps.run(plan.command, plan.args, {
          cwd: plan.dir,
          env: sanitizeReleaseChildEnv(expoChildEnv(nodeRuntime, { CI: "1" })),
          stallTimeoutMs: INSTALL_STALL_MS,
          logPath: path.join(logDir, `release-${runId}-js-install.log`),
          signal: deps.signal,
        });
      } catch (error) {
        throw new AppleLocalReleaseError(
          `Dependency install (${plan.command} ${plan.args.join(" ")}) failed: ${redactAscOutput(error instanceof Error ? error.message : String(error))}`,
          "deps_install_failed",
        );
      }
    }

    if (projectKind === "expo" && nodeRuntime) {
      const iosDir = path.join(appDir, "ios");
      // Re-check immediately before prebuild (install scripts may have created ios/*.xcodeproj!).
      const existingIosNow = hasExistingXcodeContainer(iosDir);
      if (!existingIosNow && !container) {
        assertNotAborted(deps.signal);
        const cliScript = resolveExpoCliScript(appDir);
        try {
          if (cliScript) {
            await deps.run(nodeRuntime.nodePath, [cliScript, "prebuild", "--platform", "ios", "--no-install"], {
              cwd: appDir,
              env: sanitizeReleaseChildEnv(expoChildEnv(nodeRuntime, { CI: "1", EXPO_NO_GIT_STATUS: "1" })),
              stallTimeoutMs: PREBUILD_STALL_MS,
              logPath: path.join(logDir, `release-${runId}-expo-prebuild.log`),
              signal: deps.signal,
            });
          } else {
            await deps.run("npx", ["--no-install", "expo", "prebuild", "--platform", "ios", "--no-install"], {
              cwd: appDir,
              env: sanitizeReleaseChildEnv(expoChildEnv(nodeRuntime, { CI: "1", EXPO_NO_GIT_STATUS: "1" })),
              stallTimeoutMs: PREBUILD_STALL_MS,
              logPath: path.join(logDir, `release-${runId}-expo-prebuild.log`),
              signal: deps.signal,
            });
          }
        } catch (error) {
          throw new AppleLocalReleaseError(
            `expo prebuild failed: ${redactAscOutput(error instanceof Error ? error.message : String(error))}`,
            "prebuild_failed",
          );
        }
      }

      if (fs.existsSync(iosDir)) {
        if (!(await insideProjectStrict(iosDir, root))) {
          throw new AppleLocalReleaseError(`ios/ directory ${iosDir} escapes the project root.`, "path_outside_root");
        }
        await writeXcodeEnvLocal(iosDir, nodeRuntime.nodePath, root);
      }
    }

    const podfileNow = fs.existsSync(path.join(podDir, "Podfile"));
    const podsCurrentNow = podfileNow ? await podsMatchLockfile(podDir, appDir) : true;
    const workspaceNow = findXcodeContainerInDir(podDir)?.flag === "-workspace";
    if (podfileNow && (needsJsInstall || !podsCurrentNow || !workspaceNow)) {
      if (!(await insideProjectStrict(podDir, root))) {
        throw new AppleLocalReleaseError(`CocoaPods directory ${podDir} escapes the project root.`, "path_outside_root");
      }
      assertNotAborted(deps.signal);
      const hasPod = await deps.run("pod", ["--version"], { cwd: podDir, env: cleanBaseEnv, timeoutMs: 30_000, signal: deps.signal }).then(() => true, () => false);
      if (!hasPod) {
        throw new AppleLocalReleaseError(
          "This app's iOS release needs CocoaPods, which is not installed on this Mac. Install it (`brew install cocoapods`) and retry.",
          "needs_cocoapods",
        );
      }
      const podEnv = nodeRuntime
        ? sanitizeReleaseChildEnv(expoChildEnv(nodeRuntime, { LANG: "en_US.UTF-8" }))
        : sanitizeReleaseChildEnv({ ...cleanBaseEnv, LANG: "en_US.UTF-8" });
      try {
        await deps.run("pod", ["install"], {
          cwd: podDir,
          env: podEnv,
          stallTimeoutMs: PREBUILD_STALL_MS,
          logPath: path.join(logDir, `release-${runId}-pod-install.log`),
          signal: deps.signal,
        });
      } catch (error) {
        throw new AppleLocalReleaseError(
          `pod install failed: ${redactAscOutput(error instanceof Error ? error.message : String(error))}`,
          "pod_install_failed",
        );
      }
    }

    // Rediscover preferred container after prebuild & pod install unless caller explicitly passed --workspace/--project.
    if (!explicitContainer) {
      container = findXcodeContainerInDir(podDir) ?? container;
    }
  }

  if (!container && !dryRun) {
    throw new AppleLocalReleaseError(
      `No .xcworkspace or .xcodeproj found for ${appDir}.`,
      "project_not_found",
    );
  }
  if (container && !(await insideProjectStrict(container.path, root))) {
    throw new AppleLocalReleaseError(`${container.path} is outside the project ${root}.`, "path_outside_root");
  }

  // Scheme resolution & validation (validate explicit --scheme against container when container exists!)
  let scheme = explicitScheme;
  if (container) {
    let availableSchemes: string[] | null = null;
    try {
      const { stdout } = await deps.run("xcodebuild", ["-list", "-json", container.flag, container.path], {
        cwd: appDir,
        env: cleanBaseEnv,
        timeoutMs: SCHEME_LIST_TIMEOUT_MS,
        signal: deps.signal,
      });
      availableSchemes = listSchemesFromJson(stdout);
    } catch (error) {
      failOrThrow("scheme", new AppleLocalReleaseError(
        diagnoseAppleReleaseError(error instanceof Error ? error.message : String(error), "archive"),
        "archive_failed",
      ));
    }
    if (explicitScheme && availableSchemes && availableSchemes.length > 0 && !availableSchemes.includes(explicitScheme)) {
      failOrThrow("scheme", new AppleLocalReleaseError(
        `Scheme "${explicitScheme}" was not found in ${path.basename(container.path)}. Available schemes: ${availableSchemes.join(", ")}.`,
        "invalid_args",
      ));
    }
    if (!scheme && availableSchemes) {
      scheme = pickScheme(availableSchemes, container.path);
    }
  }
  if (!scheme && !dryRun) {
    throw new AppleLocalReleaseError(
      `Could not determine an Xcode scheme for ${container?.path ?? appDir}. Pass --scheme <name>.`,
      "project_not_found",
    );
  }

  // Read target-specific build settings for the .app target (never a framework/dependency target)
  let settings: Record<string, string> = {};
  if (container && scheme) {
    try {
      const { stdout } = await deps.run(
        "xcodebuild",
        [
          container.flag,
          container.path,
          "-scheme",
          scheme,
          "-configuration",
          configuration,
          "-destination",
          "generic/platform=iOS",
          "-showBuildSettings",
        ],
        { cwd: appDir, env: cleanBaseEnv, timeoutMs: BUILD_SETTINGS_TIMEOUT_MS, signal: deps.signal },
      );
      settings = parseApplicationBuildSettings(stdout, scheme);
    } catch {
      // Non-fatal: archive step itself is authoritative.
    }
  }

  const appName = settings.PRODUCT_NAME ?? scheme ?? (container ? path.basename(container.path).replace(/\.(xcworkspace|xcodeproj)$/u, "") : path.basename(appDir));
  const bundleId = explicitBundleId ?? settings.PRODUCT_BUNDLE_IDENTIFIER ?? discovered.bundleIdentifier ?? null;
  const version = settings.MARKETING_VERSION ?? null;
  const buildNumber = explicitBuildNumber ?? settings.CURRENT_PROJECT_VERSION ?? null;
  const settingsRead = Object.keys(settings).length > 0;
  const diskApp = !settingsRead && container ? appTargetOnDisk(container, scheme) : null;
  const diskTeam = diskApp ? literalTeamId(iosBuildSetting(releaseConfiguration(diskApp)?.settings ?? {}, "DEVELOPMENT_TEAM")) : null;
  const appJson = projectKind === "expo"
    ? await readJsonOrNull<{ expo?: { version?: unknown; icon?: unknown; ios?: { buildNumber?: unknown; icon?: unknown; appleTeamId?: unknown } } }>(path.join(appDir, "app.json"))
    : null;
  const expoTeam = typeof appJson?.expo?.ios?.appleTeamId === "string" ? appJson.expo.ios.appleTeamId.trim() || null : null;
  const declaredTeam = settings.DEVELOPMENT_TEAM?.trim() || diskTeam || expoTeam;
  const teamId = explicitTeamId ?? declaredTeam;
  // Without a team Xcode can't sign: say so now, as the dry run does, not
  // after the archive has built. Only when Xcode itself named none: if it
  // would not print its settings, the archive decides.
  if (!dryRun && !teamId && settingsRead) {
    throw new AppleLocalReleaseError(noSigningTeamMessage(projectKind), "no_signing_team");
  }
  const infoPlistFile = settings.INFOPLIST_FILE ?? null;
  // A relative INFOPLIST_FILE is relative to the app target's SRCROOT (its project's folder), not the workspace.
  const sourceRoot = settings.SRCROOT?.trim() || settings.PROJECT_DIR?.trim() || (container ? path.dirname(container.path) : appDir);
  // A generated Info.plist declares it in build settings (`INFOPLIST_KEY_ITSAppUsesNonExemptEncryption = NO`).
  const hasExportCompliance = Boolean(settings.INFOPLIST_KEY_ITSAppUsesNonExemptEncryption?.trim())
    || await hasExportComplianceDeclared(appDir, infoPlistFile, sourceRoot);

  // `--bundle-id` names the app; its extensions keep their own IDs.
  const appTarget = settings.TARGET_NAME?.trim() || diskApp?.name || null;
  const renamesApp = Boolean(explicitBundleId && explicitBundleId !== settings.PRODUCT_BUNDLE_IDENTIFIER);
  if (renamesApp && container && (!appTarget || UNSCOPABLE_TARGET_NAME.test(appTarget))) {
    failOrThrow("bundleId", new AppleLocalReleaseError(
      `${appTarget ? `The app target's name (${appTarget}) has a character Xcode's command line can't take` : "Couldn't tell which target is the app"}, so --bundle-id can't be applied. Set the bundle ID on the app target in Xcode, then release without --bundle-id.`,
      "invalid_args",
    ));
  }

  const exportDestination: "upload" | "export" = exportOnly ? "export" : "upload";

  const buildArchiveArgs = (archivePath: string, p8Path: string): string[] => [
    ...(container ? [container.flag, container.path] : []),
    ...(scheme ? ["-scheme", scheme] : []),
    "-configuration", configuration,
    "-destination", "generic/platform=iOS",
    "-archivePath", archivePath,
    "-derivedDataPath", derivedData,
    "-authenticationKeyPath", p8Path,
    "-authenticationKeyID", credential?.keyId ?? "<not-connected>",
    "-authenticationKeyIssuerID", credential?.issuerId ?? "<not-connected>",
    "-allowProvisioningUpdates",
    ...(args.clean ? ["clean"] : []),
    "archive",
    ...(teamId ? [`DEVELOPMENT_TEAM=${teamId}`] : []),
    ...(renamesApp && appTarget ? appBundleIdOverride(appTarget, explicitBundleId!) : []),
    ...(explicitBuildNumber ? [`CURRENT_PROJECT_VERSION=${explicitBuildNumber}`] : []),
  ];

  if (dryRun) {
    const plan: AppleLocalReleasePlan = {
      appDir,
      needsJsInstall,
      needsPrebuild,
      needsPodInstall,
      archiveArgs: buildArchiveArgs("<ephemeral-archive>.xcarchive", "<ephemeral-p8>"),
      exportMethod: "app-store-connect",
      exportDestination,
      teamKeyId: credential?.keyId ?? null,
      teamIssuerId: credential?.issuerId ?? null,
      teamName: credential?.teamName ?? null,
    };
    const generatedByPrebuild = projectKind === "expo" && needsPrebuild;
    if (!checks.some((entry) => entry.id === "scheme")) {
      check(scheme
        ? { id: "scheme", status: "pass", detail: `${scheme} (${configuration}).` }
        : generatedByPrebuild
          ? { id: "scheme", status: "skip", detail: "Made by expo prebuild during the release." }
          : { id: "scheme", status: "fail", detail: `Could not determine an Xcode scheme for ${container?.path ?? appDir}. Pass --scheme <name>.` });
    }
    // The team Apple has for this key, asked only when the project names none.
    let appleAnswer: AscSigningAnswer["developerTeam"] = null;
    if (!checks.some((entry) => entry.id === "bundleId")) {
      if (!bundleId) {
        check({ id: "bundleId", status: generatedByPrebuild ? "skip" : "fail", detail: generatedByPrebuild ? "Set by app.config at prebuild." : "No PRODUCT_BUNDLE_IDENTIFIER found. Set it in Xcode or pass --bundle-id." });
        check({ id: "appRecord", status: "skip", detail: "Needs the bundle ID." });
      } else if (!credential) {
        check(isPlaceholderBundleId(bundleId)
          ? { id: "bundleId", status: "fail", detail: `${bundleId} is a starter placeholder. Pick your own bundle ID before releasing.` }
          : { id: "bundleId", status: "warn", detail: `${bundleId} (not checked with Apple: App Store Connect isn't connected here)` });
        check({ id: "appRecord", status: "skip", detail: "Needs App Store Connect." });
      } else {
        // Asked of Apple, read-only: a bundle ID or app that isn't there is never a pass.
        const lookup = deps.lookupAppRecord
          ? await deps.lookupAppRecord(credential, bundleId, { signal: deps.signal, developerTeam: !teamId })
          : { state: "unchecked" as const, reason: "this computer can't ask App Store Connect", keyRefused: false };
        appleAnswer = lookup.state === "unchecked" ? null : lookup.developerTeam ?? null;
        const teamLabel = credential.teamName ? `team ${credential.teamName}` : "the connected team";
        const decided = appRecordChecks(lookup, bundleId, teamLabel);
        const ascIndex = checks.findIndex((entry) => entry.id === "appStoreConnect");
        if (ascIndex >= 0) {
          const picked = teamSelector ? `, picked by --team ${teamSelector}` : "";
          checks[ascIndex] = labeled({ id: "appStoreConnect", ...decided.appStoreConnect, detail: `${decided.appStoreConnect.detail} (key ${credential.keyId}${picked})` });
        }
        check({ id: "bundleId", ...decided.bundleId });
        check({ id: "appRecord", ...decided.appRecord });
      }
    }
    const marketingVersion = version ?? (typeof appJson?.expo?.version === "string" ? appJson.expo.version : null);
    const plannedBuild = buildNumber ?? (typeof appJson?.expo?.ios?.buildNumber === "string" ? appJson.expo.ios.buildNumber : null);
    check(marketingVersion
      ? { id: "version", status: "pass", detail: `${marketingVersion} (${plannedBuild ?? `build number picked at upload`}).` }
      : { id: "version", status: "warn", detail: "No MARKETING_VERSION (or expo.version) found; Xcode will use its default. Set the version you want testers to see." });
    const dynamicExpoConfig = generatedByPrebuild && EXPO_DYNAMIC_CONFIG_FILES.some((name) => fs.existsSync(path.join(appDir, name)));
    if (!teamId && dynamicExpoConfig) {
      // app.config.* may set the team; only prebuild can say.
      check({ id: "developmentTeam", status: "skip", detail: "Set by app.config at prebuild; pass --team-id to pin it." });
    } else {
      const overridden = Boolean(explicitTeamId && declaredTeam && explicitTeamId !== declaredTeam);
      check(teamId
        ? {
          id: "developmentTeam",
          status: overridden ? "warn" : "pass",
          detail: overridden
            ? `--team-id ${explicitTeamId} overrides the project's DEVELOPMENT_TEAM ${declaredTeam}; make sure the App Store Connect key belongs to ${explicitTeamId}.`
            : `DEVELOPMENT_TEAM ${teamId}.`,
        }
        : { id: "developmentTeam", status: "fail", detail: noSigningTeamMessage(projectKind, appleAnswer) });
    }
    check({ id: "signingKeychain", ...signingKeychainCheck(await readSigningKeychains({ run: deps.run, teamId, signal: deps.signal })) });
    check(await infoPlistCheck({
      appDir,
      sourceRoot,
      infoPlistFile,
      generated: generatedByPrebuild || settings.GENERATE_INFOPLIST_FILE === "YES",
    }));
    check(await appIconCheck({ appDir, projectKind, iconName: settings.ASSETCATALOG_COMPILER_APPICON_NAME ?? "AppIcon", appJsonIcon: appJson?.expo?.ios?.icon ?? appJson?.expo?.icon ?? null }));
    // A real release runs `pod install` here: say now when CocoaPods is
    // missing, not after the archive has started.
    if (needsPodInstall) {
      const hasPod = await deps.run("pod", ["--version"], { cwd: podDir, env: cleanBaseEnv, timeoutMs: 30_000, signal: deps.signal }).then(() => true, () => false);
      check(hasPod
        ? { id: "cocoapods", status: "pass", detail: "Installed. The release runs pod install first." }
        : { id: "cocoapods", status: "fail", detail: "This release runs pod install, and CocoaPods isn't installed on this Mac. Install it with `brew install cocoapods`, then try again." });
    }
    check(hasExportCompliance
      ? { id: "exportCompliance", status: "pass", detail: "ITSAppUsesNonExemptEncryption is declared." }
      : { id: "exportCompliance", status: "warn", detail: "ITSAppUsesNonExemptEncryption is not set: App Store Connect asks about encryption before TestFlight. Set it in Info.plist (or expo.ios.config.usesNonExemptEncryption)." });
    return dryRunPreflightResult({
      checks,
      startedAt,
      configuration,
      exportOnly,
      projectKind,
      appName,
      bundleId,
      version,
      buildNumber,
      scheme,
      containerPath: container?.path ?? null,
      warnings,
      plan,
    });
  }

  // A real release threw on a credential problem above; this narrows the type.
  if (!credential) throw credentialError ?? new AppleLocalReleaseError(NOT_CONNECTED_MESSAGE, "not_connected");

  const keychain = signingKeychainCheck(await readSigningKeychains({ run: deps.run, teamId, signal: deps.signal }));
  if (keychain.status === "warn") {
    warnings.push(keychain.detail);
    deps.logger.warn("apple.release.other_signing_keychain", { runId });
  }

  // Real build & export/upload inside ephemeral 0700 key dir (guaranteed wipe in finally + signals)
  await fs.promises.mkdir(derivedData, { recursive: true });
  overflowMissingBuildData(derivedData, deps.logger);
  await fs.promises.mkdir(logDir, { recursive: true });
  const exportOutputDir = exportOnly
    ? (resolvedOutDir ?? path.join(path.dirname(derivedData), "release-export"))
    : null;
  if (exportOutputDir) {
    await fs.promises.mkdir(exportOutputDir, { recursive: true });
  }

  const childEnv: NodeJS.ProcessEnv = nodeRuntime
    ? sanitizeReleaseChildEnv(expoChildEnv(nodeRuntime, { NODE_BINARY: nodeRuntime.nodePath }))
    : cleanBaseEnv;

  let exportedIpaPath: string | null = null;

  await withEphemeralAscKeyDir(
    credential,
    async ({ dir, p8Path, signal: runSignal }) => {
      assertNotAborted(runSignal);
      const archivePath = path.join(dir, `${(scheme ?? "App").replace(/[^A-Za-z0-9._-]/g, "_")}.xcarchive`);
      const exportPlistPath = path.join(dir, "ExportOptions.plist");
      // Always export into a fresh staging directory inside `dir` so stale IPAs from prior runs can never be confused with this build.
      const exportStageDir = path.join(dir, "export-stage");
      await fs.promises.mkdir(exportStageDir, { recursive: true });

      const plistContent = buildExportOptionsPlist({
        destination: exportDestination,
        teamId,
        manageAppVersionAndBuildNumber: explicitBuildNumber ? false : undefined,
      });
      await fs.promises.writeFile(exportPlistPath, plistContent, { encoding: "utf8", mode: 0o600 });

      // 1. Archive
      const archiveLogPath = path.join(logDir, `release-${runId}-archive.log`);
      let releaseArchiveGate: (() => void) | null = null;
      const archiveTeardowns: Promise<void>[] = [];
      try {
        releaseArchiveGate = await sharedXcodeBuildGate.acquire({
          kind: "build",
          label: `release archive ${scheme}`,
          signal: runSignal,
          onWaiting: (active) => deps.logger.info("apple.xcode_build_waiting", { build: "release_archive", runId, behind: active.label }),
        });
        await deps.run("xcodebuild", buildArchiveArgs(archivePath, p8Path), {
          cwd: appDir,
          env: childEnv,
          stallTimeoutMs: XCODEBUILD_STALL_MS,
          logPath: archiveLogPath,
          signal: runSignal,
          onTeardownPending: (done) => {
            archiveTeardowns.push(done);
          },
        });
      } catch (error) {
        assertNotAborted(runSignal);
        throw await releaseStageFailure(error, "archive", archiveLogPath, deps, teamId, runSignal);
      } finally {
        if (releaseArchiveGate) {
          const release = releaseArchiveGate;
          if (archiveTeardowns.length > 0) void Promise.all(archiveTeardowns).finally(release);
          else release();
        }
      }

      assertNotAborted(runSignal);

      // Ensure explicit --build-number is applied even if Info.plist had a literal CFBundleVersion (common in Expo).
      if (explicitBuildNumber) {
        await ensureArchivedBuildNumber(archivePath, explicitBuildNumber, deps.run, runSignal);
      }

      assertNotAborted(runSignal);

      // 2. Export (and upload when destination === "upload")
      const exportArgs = [
        "-exportArchive",
        "-archivePath", archivePath,
        "-exportOptionsPlist", exportPlistPath,
        "-exportPath", exportStageDir,
        "-authenticationKeyPath", p8Path,
        "-authenticationKeyID", credential.keyId,
        "-authenticationKeyIssuerID", credential.issuerId,
        "-allowProvisioningUpdates",
      ];
      const exportLogPath = path.join(logDir, `release-${runId}-export.log`);
      let releaseExportGate: (() => void) | null = null;
      const exportTeardowns: Promise<void>[] = [];
      try {
        releaseExportGate = await sharedXcodeBuildGate.acquire({
          kind: "build",
          label: `release export ${scheme}`,
          signal: runSignal,
          onWaiting: (active) => deps.logger.info("apple.xcode_build_waiting", { build: "release_export", runId, behind: active.label }),
        });
        await deps.run("xcodebuild", exportArgs, {
          cwd: appDir,
          env: childEnv,
          stallTimeoutMs: XCODEBUILD_STALL_MS,
          logPath: exportLogPath,
          signal: runSignal,
          onTeardownPending: (done) => {
            exportTeardowns.push(done);
          },
        });
      } catch (error) {
        assertNotAborted(runSignal);
        throw await releaseStageFailure(error, "export", exportLogPath, deps, teamId, runSignal);
      } finally {
        if (releaseExportGate) {
          const release = releaseExportGate;
          if (exportTeardowns.length > 0) void Promise.all(exportTeardowns).finally(release);
          else release();
        }
      }

      if (exportOnly && exportOutputDir) {
        const producedIpas = listIpasInDir(exportStageDir);
        if (producedIpas.length !== 1) {
          throw new AppleLocalReleaseError(
            producedIpas.length === 0
              ? "xcodebuild -exportArchive completed, but no .ipa was produced."
              : `xcodebuild -exportArchive produced multiple .ipa files (${producedIpas.map((p) => path.basename(p)).join(", ")}).`,
            "export_failed",
          );
        }
        const sourceIpa = producedIpas[0]!;
        const destIpa = path.join(exportOutputDir, path.basename(sourceIpa));
        await fs.promises.copyFile(sourceIpa, destIpa);
        exportedIpaPath = destIpa;
      }
    },
    {
      baseDir: deps.tempBaseDir,
      signal: deps.signal,
      warn: (event, data) => deps.logger.warn(event, data),
    },
  );

  const nextSteps: string[] = [];
  if (exportOnly) {
    nextSteps.push(
      `Signed IPA exported to ${exportedIpaPath} without uploading.`,
      `Upload when ready with \`${BRAND.CLI} asc builds upload --ipa "${exportedIpaPath}"\` or re-run \`${BRAND.CLI} apple release --upload\`.`,
    );
  } else {
    nextSteps.push(
      "Apple is processing this build in App Store Connect (typically 5–30 minutes).",
      "Internal TestFlight testers can install once processing finishes; the first external TestFlight public link requires Beta App Review (~24 hours).",
    );
  }
  if (!hasExportCompliance) {
    nextSteps.push(
      "Export compliance (ITSAppUsesNonExemptEncryption) is not declared — App Store Connect will prompt before TestFlight distribution. Set ITSAppUsesNonExemptEncryption to false (if using only standard HTTPS/Apple crypto) to skip this prompt.",
    );
  }

  return {
    ok: true,
    appName,
    bundleId,
    version,
    buildNumber,
    scheme,
    configuration,
    projectKind,
    containerPath: container?.path ?? null,
    ipaPath: exportedIpaPath,
    uploaded: !exportOnly,
    exportOnly,
    warnings,
    nextSteps,
    elapsedMs: Date.now() - startedAt,
  };
}
