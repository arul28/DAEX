import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";
import { detectExpoProject } from "../expo/expoProjectDetect";
import { overflowMissingBuildData } from "../ios/buildDataOverflow";
import { sharedXcodeBuildGate, type XcodeBuildGateOwner } from "../ios/xcodeBuildGate";
import { runCommandWithLimit } from "../ios/xcodebuildProcess";
import { appleWorkspacePath } from "./appleWorkspace";
import { parseAppDropLink } from "./appDropShareProvider";
import { parseApplicationBuildSettings } from "./applePhysicalDevice";

const execFileAsync = promisify(execFile);

/**
 * Local Mac & DAEX Cloud unsigned ARM64 device `.ipa` builder.
 *
 * On macOS: compiles locally with `xcodebuild -sdk iphoneos -destination
 * 'generic/platform=iOS' -configuration Release ARCHS=arm64 CODE_SIGN_IDENTITY=""
 * CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO build` for FREE (0 cloud
 * credits, 0 Apple Developer account), packaging `Payload/<App>.app` into a
 * clean `.ipa` with `__MACOSX/` and `._*` stripped.
 *
 * Works identically across SwiftUI/Xcode, Expo (runs `expo prebuild` + `pod
 * install` only when `ios/` has no `.xcodeproj`, preserving hand-edited `ios/`),
 * `@expo/ui`, and hybrid Swift+JS projects.
 *
 * On Windows/Linux (or when `preferCloud: true`): delegates to DAEX Cloud's
 * Revyl remote macOS runner (`cloud_phone.buildUnsignedIpa`, 0 cloud iPhone
 * minutes spent).
 */

export type UnsignedIpaBuildInput = {
  projectRoot: string;
  /** Optional relative subfolder or `.xcodeproj`/`.xcworkspace` path inside `projectRoot`. */
  subPath?: string | null;
  scheme?: string | null;
  configuration?: string | null;
  clean?: boolean;
  /** Output `.ipa` path. Defaults to `<projectRoot>/.ade/cache/ios-unsigned-ipa/App.ipa`. */
  outPath?: string | null;
  /** Force remote DAEX Cloud build even on macOS. */
  preferCloud?: boolean;
  xcode?: string | null;
};

export type UnsignedIpaBuildResult = {
  ipaPath: string;
  builtOn: "local-mac" | "cloud";
  scheme: string | null;
  bundleId: string | null;
  seconds: number;
  job?: string | null;
};

export type ExecLocalFn = (
  file: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export type CloudUnsignedIpaFn = (args: {
  root: string;
  path?: string | null;
  scheme?: string | null;
  configuration?: string | null;
  clean?: boolean;
  xcode?: string | null;
  outPath?: string | null;
}) => Promise<{
  failed: boolean;
  text: string;
  job: string | null;
  ipaPath: string | null;
  bundleId: string | null;
  seconds: number | null;
}>;

export type UnsignedIpaBuilderOptions = {
  platform?: NodeJS.Platform;
  execCommand?: ExecLocalFn;
  cloudBuild?: CloudUnsignedIpaFn;
  timeoutMs?: number;
  /** Ends a local build that waits for the Xcode gate or runs (the project closed). */
  signal?: AbortSignal;
  /** The local build waits behind another `xcodebuild`. */
  onBuildWaiting?: (active: XcodeBuildGateOwner) => void;
};

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const LOCAL_BUILD_TIMEOUT_MS = 15 * 60_000;

const defaultExec: ExecLocalFn = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options?.cwd,
    timeout: options?.timeout,
    maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
    env: options?.env,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

export class UnsignedIpaBuildError extends Error {
  constructor(message: string, readonly code: "unsupported" | "not_found" | "build_failed") {
    super(`${code}: ${message}`);
    this.name = "UnsignedIpaBuildError";
    markExpected(this, code === "not_found" ? "user" : "environment");
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

async function findXcodeContainerInDir(dir: string): Promise<{ flag: "-workspace" | "-project"; containerPath: string } | null> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return null;
  }
  const ws = entries.find((entry) => entry.endsWith(".xcworkspace") && entry !== "project.xcworkspace");
  if (ws) return { flag: "-workspace", containerPath: path.join(dir, ws) };
  const pj = entries.find((entry) => entry.endsWith(".xcodeproj"));
  if (pj) return { flag: "-project", containerPath: path.join(dir, pj) };
  return null;
}

async function hasXcodeProject(dir: string): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(dir);
    return entries.some((entry) => entry.endsWith(".xcodeproj"));
  } catch {
    return false;
  }
}

async function podsNeedInstall(iosDir: string): Promise<boolean> {
  if (!(await exists(path.join(iosDir, "Podfile")))) return false;
  if (!(await exists(path.join(iosDir, "Pods")))) return true;
  const lock = await fs.promises.readFile(path.join(iosDir, "Podfile.lock"), "utf8").catch(() => null);
  const manifest = await fs.promises.readFile(path.join(iosDir, "Pods", "Manifest.lock"), "utf8").catch(() => null);
  return lock === null || lock !== manifest;
}

/**
 * Removes macOS junk (`._*`, `.DS_Store`, `__MACOSX`) recursively from a staged
 * directory before zipping into an `.ipa`.
 */
async function removeMacJunkRecursive(dir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.name === "__MACOSX" || entry.name === ".DS_Store" || entry.name.startsWith("._")) {
      await fs.promises.rm(full, { recursive: true, force: true });
      continue;
    }
    if (entry.isDirectory()) {
      await removeMacJunkRecursive(full);
    }
  }
}

/**
 * Resolves `DEVELOPER_DIR` for a requested local Xcode version (e.g. `"27.2"`
 * or `"16.4"`) by inspecting `/Applications/Xcode*.app/Contents/Info.plist`.
 */
async function resolveLocalXcodeDeveloperDir(
  requestedVersion: string,
  execCommand: ExecLocalFn,
): Promise<string> {
  const wanted = requestedVersion.trim();
  const appsDir = "/Applications";
  const entries = (await fs.promises.readdir(appsDir).catch(() => []))
    .filter((entry) => /^Xcode.*\.app$/i.test(entry))
    .sort();
  for (const appName of entries) {
    const devDir = path.join(appsDir, appName, "Contents", "Developer");
    const plistPath = path.join(appsDir, appName, "Contents", "Info.plist");
    if (!(await exists(devDir)) || !(await exists(plistPath))) continue;
    try {
      const { stdout } = await execCommand(
        "/usr/bin/plutil",
        ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plistPath],
        { timeout: 5_000 },
      );
      const version = stdout.trim();
      if (version === wanted || version.startsWith(`${wanted}.`)) {
        return devDir;
      }
    } catch {
      // Skip unreadable app bundles.
    }
  }
  throw new UnsignedIpaBuildError(
    `Xcode ${wanted} was not found in /Applications. Install Xcode ${wanted} locally or pass --cloud to build with it on ${BRAND.CLOUD_NAME}.`,
    "not_found",
  );
}

/**
 * Where an unsigned build runs, read from disk only: an explicit
 * `.xcodeproj`/`.xcworkspace`, an Expo app (built from its `ios/` after
 * prebuild), or a native project in the folder or its `ios/`. The real build
 * and `share --dry-run` both start here, so the plan never drifts from what
 * runs.
 */
async function resolveUnsignedIpaLayout(projectRoot: string, subPath: string | null | undefined): Promise<{
  root: string;
  targetDir: string;
  buildDir: string;
  explicitContainer: { flag: "-workspace" | "-project"; containerPath: string } | null;
  expo: boolean;
  /** Expo with no generated `ios/` project yet: `expo prebuild` runs first. */
  needsPrebuild: boolean;
}> {
  const root = path.resolve(projectRoot);
  const targetDir = subPath?.trim() ? path.resolve(root, subPath.trim()) : root;
  if (/\.(xcodeproj|xcworkspace)$/i.test(targetDir)) {
    return {
      root,
      targetDir,
      buildDir: path.dirname(targetDir),
      explicitContainer: { flag: targetDir.toLowerCase().endsWith(".xcworkspace") ? "-workspace" : "-project", containerPath: targetDir },
      expo: false,
      needsPrebuild: false,
    };
  }
  if ((await detectExpoProject(targetDir)).isExpo) {
    const iosDir = path.join(targetDir, "ios");
    // Preserve hand-edited ios/ when it already contains an .xcodeproj.
    return { root, targetDir, buildDir: iosDir, explicitContainer: null, expo: true, needsPrebuild: !(await hasXcodeProject(iosDir)) };
  }
  const nativeInIos = (await exists(path.join(targetDir, "ios"))) && !(await findXcodeContainerInDir(targetDir));
  return { root, targetDir, buildDir: nativeInIos ? path.join(targetDir, "ios") : targetDir, explicitContainer: null, expo: false, needsPrebuild: false };
}

export type UnsignedIpaBuildPlan = {
  /** Where a real share would build: this Mac, or the DAEX Cloud unsigned runner. */
  buildsOn: "local-mac" | "cloud";
  projectKind: "xcode" | "expo" | "unknown";
  /** The folder the build would run in, relative to the project root ("." for the root). */
  appDir: string;
  containerPath: string | null;
  needsPrebuild: boolean;
  needsXcodegen: boolean;
  needsPodInstall: boolean;
  /** Problems a real build would stop on (no project, missing node_modules, no cloud access). */
  blockers: string[];
};

/**
 * What `buildUnsignedIpa` would do, read from disk only: no xcodebuild, no
 * prebuild, no pod install, no cloud job. For `daex apple share --dry-run`.
 */
export async function planUnsignedIpaBuild(
  input: Pick<UnsignedIpaBuildInput, "projectRoot" | "subPath" | "preferCloud">,
  options: { platform?: NodeJS.Platform; cloudAvailable?: boolean } = {},
): Promise<UnsignedIpaBuildPlan> {
  const platform = options.platform ?? process.platform;
  const layout = await resolveUnsignedIpaLayout(input.projectRoot, input.subPath);
  const { root, targetDir, buildDir, needsPrebuild } = layout;
  const buildsOn: UnsignedIpaBuildPlan["buildsOn"] = platform === "darwin" && !input.preferCloud ? "local-mac" : "cloud";
  const blockers: string[] = [];
  if (buildsOn === "cloud" && options.cloudAvailable === false) {
    blockers.push(`Building an unsigned .ipa from ${platform} needs ${BRAND.CLOUD_NAME}; sign in to your ${BRAND.NAME} account first.`);
  }
  const container = layout.explicitContainer
    ? ((await exists(layout.explicitContainer.containerPath)) ? layout.explicitContainer : null)
    : layout.expo ? null : await findXcodeContainerInDir(buildDir);
  const containerPath = container?.containerPath ?? null;
  const projectKind: UnsignedIpaBuildPlan["projectKind"] = layout.expo
    ? "expo"
    : layout.explicitContainer || containerPath || (await exists(path.join(buildDir, "project.yml"))) ? "xcode" : "unknown";
  if (layout.expo && needsPrebuild && buildsOn === "local-mac") {
    const hasNodeModules = (await exists(path.join(targetDir, "node_modules"))) || (await exists(path.join(root, "node_modules")));
    if (!hasNodeModules) blockers.push(`Expo dependencies are not installed in ${targetDir} (no node_modules): run npm install, or pass --cloud.`);
  }
  const needsXcodegen = projectKind === "xcode" && !containerPath && (await exists(path.join(buildDir, "project.yml")));
  if (projectKind === "unknown") {
    blockers.push(`No Xcode project, workspace, project.yml or Expo app found in ${targetDir}. Pass --path <folder> or an .ipa.`);
  }
  return {
    buildsOn,
    projectKind,
    appDir: path.relative(root, targetDir).split(path.sep).join("/") || ".",
    containerPath: containerPath ? path.relative(root, containerPath).split(path.sep).join("/") : null,
    needsPrebuild,
    needsXcodegen,
    needsPodInstall: projectKind !== "unknown" && !needsPrebuild && (await podsNeedInstall(buildDir)),
    blockers,
  };
}

/**
 * Builds an unsigned ARM64 device `.ipa` locally on macOS (0 cloud credits).
 */
export async function buildUnsignedIpaLocally(
  input: UnsignedIpaBuildInput,
  options: Pick<UnsignedIpaBuilderOptions, "platform" | "execCommand" | "timeoutMs" | "signal" | "onBuildWaiting"> = {},
): Promise<UnsignedIpaBuildResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new UnsignedIpaBuildError(
      `Local unsigned .ipa builds require macOS. Use ${BRAND.CLOUD_NAME} on ${platform}.`,
      "unsupported",
    );
  }
  const execCommand = options.execCommand ?? defaultExec;
  const started = Date.now();
  const layout = await resolveUnsignedIpaLayout(input.projectRoot, input.subPath);
  const { root, targetDir } = layout;
  const configuration = input.configuration?.trim() || "Release";
  const xcodeEnv: NodeJS.ProcessEnv = { ...process.env };
  if (input.xcode?.trim()) {
    xcodeEnv.DEVELOPER_DIR = await resolveLocalXcodeDeveloperDir(input.xcode.trim(), execCommand);
  }
  const buildDir = layout.buildDir;
  const explicitContainer = layout.explicitContainer;
  if (layout.expo && layout.needsPrebuild) {
    const hasNodeModules = (await exists(path.join(targetDir, "node_modules")))
      || (await exists(path.join(input.projectRoot, "node_modules")));
    if (!hasNodeModules) {
      throw new UnsignedIpaBuildError(
        `Expo dependencies are not installed in ${targetDir} (missing node_modules). Run npm install (or pass --cloud to build in DAEX Cloud) before sharing.`,
        "build_failed",
      );
    }
    const localExpo = path.join(targetDir, "node_modules", ".bin", "expo");
    const cmd = (await exists(localExpo)) ? localExpo : "npx";
    const prebuildArgs = cmd === localExpo
      ? ["prebuild", "--platform", "ios", "--no-install"]
      : ["expo", "prebuild", "--platform", "ios", "--no-install"];
    await execCommand(cmd, prebuildArgs, {
      cwd: targetDir,
      timeout: 10 * 60_000,
      env: { ...xcodeEnv, CI: "1" },
    });
  }

  // Run XcodeGen if needed.
  if (!explicitContainer && !(await findXcodeContainerInDir(buildDir)) && (await exists(path.join(buildDir, "project.yml")))) {
    await execCommand("xcodegen", ["generate"], { cwd: buildDir, timeout: 120_000, env: xcodeEnv });
  }

  // Install CocoaPods if Podfile exists and Pods are missing or stale.
  if (await podsNeedInstall(buildDir)) {
    await execCommand("pod", ["install"], {
      cwd: buildDir,
      timeout: 10 * 60_000,
      env: { ...xcodeEnv, LANG: xcodeEnv.LANG || "en_US.UTF-8" },
    });
  }

  const container = explicitContainer ?? (await findXcodeContainerInDir(buildDir));
  if (!container) {
    throw new UnsignedIpaBuildError(
      `No .xcworkspace or .xcodeproj found under ${buildDir}. Pass --path <folder> pointing to your iOS or Expo project.`,
      "not_found",
    );
  }

  // Pick scheme.
  let scheme = input.scheme?.trim() || null;
  if (!scheme) {
    const listed = await execCommand("xcodebuild", [container.flag, container.containerPath, "-list", "-json"], {
      cwd: buildDir,
      timeout: 30_000,
      env: xcodeEnv,
    });
    const parsed = JSON.parse(listed.stdout) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } };
    const schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
    const containerName = path.basename(container.containerPath).replace(/\.(xcworkspace|xcodeproj)$/i, "");
    scheme = schemes.find((s) => s === containerName) ?? schemes.find((s) => !s.startsWith("Pods-")) ?? schemes[0] ?? null;
  }
  if (!scheme) {
    throw new UnsignedIpaBuildError("No Xcode scheme found to build.", "not_found");
  }

  const schemePartition = createHash("sha256")
    .update(`${container.containerPath}\0${scheme}\0${configuration}`)
    .digest("hex")
    .slice(0, 12);
  const derivedData = path.join(root, ".ade", "cache", "ios-unsigned-ipa", `DerivedData-${schemePartition}`);
  const baseXcodeArgs = [
    container.flag,
    container.containerPath,
    "-scheme",
    scheme,
    "-sdk",
    "iphoneos",
    "-destination",
    "generic/platform=iOS",
    "-configuration",
    configuration,
    "-derivedDataPath",
    derivedData,
    "ARCHS=arm64",
    "CODE_SIGN_IDENTITY=",
    "CODE_SIGNING_REQUIRED=NO",
    "CODE_SIGNING_ALLOWED=NO",
  ];
  const xcodeArgs = [
    ...baseXcodeArgs,
    ...(input.clean ? ["clean"] : []),
    "build",
  ];

  const releaseGate = await sharedXcodeBuildGate.acquire({
    kind: "build",
    label: `unsigned-ipa ${scheme} (${container.containerPath})`,
    signal: options.signal,
    onWaiting: options.onBuildWaiting,
  });
  try {
    overflowMissingBuildData(derivedData);
    await (options.execCommand ?? runCommandWithLimit)("xcodebuild", xcodeArgs, {
      cwd: buildDir,
      timeout: options.timeoutMs ?? LOCAL_BUILD_TIMEOUT_MS,
      signal: options.signal,
      env: xcodeEnv,
    });
  } finally {
    releaseGate();
  }

  // Resolve exact TARGET_BUILD_DIR and FULL_PRODUCT_NAME from Xcode build settings
  // so multi-scheme DerivedData never packages the wrong `.app`.
  let appPath: string | null = null;
  let appName: string | null = null;
  try {
    const settingsRes = await execCommand("xcodebuild", [...baseXcodeArgs, "-showBuildSettings"], {
      cwd: buildDir,
      timeout: 30_000,
      env: xcodeEnv,
    });
    const parsedSettings = parseApplicationBuildSettings(settingsRes.stdout);
    if (parsedSettings.targetBuildDir && parsedSettings.fullProductName?.endsWith(".app")) {
      const candidate = path.join(parsedSettings.targetBuildDir, parsedSettings.fullProductName);
      if (await exists(candidate)) {
        appPath = candidate;
        appName = path.basename(candidate);
      }
    }
  } catch {
    // Fall back to unambiguous single `.app` in products dir below.
  }

  if (!appPath || !appName) {
    const productsDir = path.join(derivedData, "Build", "Products", `${configuration}-iphoneos`);
    const entries = (await fs.promises.readdir(productsDir).catch(() => [])).filter((entry) => entry.endsWith(".app"));
    if (entries.length === 0) {
      throw new UnsignedIpaBuildError(`xcodebuild succeeded but produced no .app bundle in ${productsDir}.`, "build_failed");
    }
    if (entries.length > 1) {
      throw new UnsignedIpaBuildError(
        `Multiple .app bundles found in ${productsDir} (${entries.join(", ")}); specify --scheme to select the target app.`,
        "build_failed",
      );
    }
    appName = entries[0]!;
    appPath = path.join(productsDir, appName);
  }

  // Extract CFBundleIdentifier if readable.
  let bundleId: string | null = null;
  try {
    const res = await execCommand("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(appPath, "Info.plist")], { timeout: 5_000 });
    bundleId = res.stdout.trim() || null;
  } catch {
    bundleId = null;
  }

  // Package `Payload/<App>.app` into a unique private `.ipa` without `__MACOSX/` or `._*`.
  let outPath: string;
  if (input.outPath) {
    outPath = path.resolve(input.outPath);
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  } else {
    const privateOutDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-unsigned-ipa-"));
    await fs.promises.chmod(privateOutDir, 0o700).catch(() => undefined);
    outPath = path.join(privateOutDir, "App.ipa");
  }
  const stageDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-unsigned-ipa-"));
  try {
    const payloadDir = path.join(stageDir, "Payload");
    await fs.promises.mkdir(payloadDir, { recursive: true });
    await fs.promises.cp(appPath, path.join(payloadDir, appName), { recursive: true, verbatimSymlinks: true });
    await removeMacJunkRecursive(payloadDir);
    await fs.promises.rm(outPath, { force: true });
    await execCommand(
      "zip",
      ["-r", "-y", "-q", outPath, "Payload", "-x", "__MACOSX/*", "*/__MACOSX/*", "._*", "*/._*", ".DS_Store", "*/.DS_Store"],
      { cwd: stageDir, timeout: 180_000, env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return {
    ipaPath: outPath,
    builtOn: "local-mac",
    scheme,
    bundleId,
    seconds: Math.max(1, Math.round((Date.now() - started) / 1000)),
  };
}

function unsignedIpaRoute(preferCloud: boolean, platform: NodeJS.Platform) {
  return platform === "darwin" && !preferCloud ? "local-mac" : "cloud";
}

/** A read-only preview. Automatic link reuse depends on the built bundle ID. */
export function previewAppleShare(projectRoot: string, args: {
  path?: string | null;
  ipaPath?: string | null;
  scheme?: string | null;
  configuration?: string | null;
  preferCloud?: boolean;
  forceNewLink?: boolean;
  updateLink?: string | null;
}) {
  const appRoot = appleWorkspacePath(projectRoot, args.path ?? ".");
  const ipaPath = args.ipaPath != null ? appleWorkspacePath(projectRoot, args.ipaPath, "file") : null;
  const dropId = args.updateLink ? parseAppDropLink(args.updateLink).id : null;
  return {
    dryRun: true,
    machine: os.hostname(),
    projectRoot,
    appRoot,
    ipaPath,
    route: ipaPath ? "prebuilt" : unsignedIpaRoute(args.preferCloud === true, process.platform),
    target: args.forceNewLink ? "new link" : dropId ? `update ${dropId}` : "reuse by bundle ID or create",
    ...(!ipaPath ? { scheme: args.scheme ?? null, configuration: args.configuration ?? "Release" } : {}),
  };
}

/**
 * Builds an unsigned ARM64 device `.ipa`: runs locally on macOS (0 cloud
 * credits) unless `preferCloud` is set, and delegates to DAEX Cloud's Revyl
 * runner on Windows/Linux (0 cloud iPhone minutes, 0 Apple Developer account).
 */
export async function buildUnsignedIpa(
  input: UnsignedIpaBuildInput,
  options: UnsignedIpaBuilderOptions = {},
): Promise<UnsignedIpaBuildResult> {
  const platform = options.platform ?? process.platform;
  if (unsignedIpaRoute(input.preferCloud === true, platform) === "local-mac") {
    return buildUnsignedIpaLocally(input, options);
  }
  if (!options.cloudBuild) {
    throw new UnsignedIpaBuildError(
      `Building an unsigned .ipa from ${platform} requires ${BRAND.CLOUD_NAME}. Sign in to your ${BRAND.NAME} account and try again.`,
      "unsupported",
    );
  }
  const built = await options.cloudBuild({
    root: path.resolve(input.projectRoot),
    path: input.subPath ?? null,
    scheme: input.scheme ?? null,
    configuration: input.configuration ?? "Release",
    clean: input.clean ?? false,
    xcode: input.xcode ?? null,
    outPath: input.outPath ?? null,
  });
  if (built.failed || !built.ipaPath) {
    throw new UnsignedIpaBuildError(built.text || "Cloud unsigned .ipa build failed.", "build_failed");
  }
  return {
    ipaPath: built.ipaPath,
    builtOn: "cloud",
    scheme: input.scheme ?? null,
    bundleId: built.bundleId,
    seconds: built.seconds ?? 0,
    job: built.job,
  };
}
