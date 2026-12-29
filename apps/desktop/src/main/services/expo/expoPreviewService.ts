import fs from "node:fs";
import path from "node:path";
import { markExpected, type ExpectedErrorKind } from "../../../shared/expectedError";
import type {
  AppleExpoPreviewArgs,
  AppleExpoPreviewResult,
  AppleExpoPreviewRoute,
  AppleExpoPreviewServer,
  AppleExpoPreviewStatusArgs,
  AppleExpoPreviewStopArgs,
  AppleExpoSkillsArgs,
  IosSimulatorElementActionResult,
  IosSimulatorFindElementArgs,
  IosSimulatorLaunchArgs,
  IosSimulatorLaunchResult,
  IosSimulatorOpenUrlArgs,
  IosSimulatorWaitForElementArgs,
} from "../../../shared/types/iosSimulator";
import { KNOWN_LOCKFILE_NAMES } from "../lanes/depTreeManifest";
import { lockfileInstallCommand } from "../lanes/laneDependencyStatus";
import { isPathInside, pathComparisonKey } from "../shared/pathCompare";
import type { Logger } from "../logging/logger";
import { ensureExpoGoIosApp, ExpoGoCacheError, type ExpoGoIosApp } from "./expoGoCache";
import { createExpoMetroService, expoChildEnv, ExpoMetroError, resolveExpoCliScript } from "./expoMetroService";
import { resolveExpoNodeRuntime, type ExpoNodeRuntime } from "./expoNodeRuntime";
import { detectExpoProject, EXPO_DYNAMIC_CONFIG_FILES, expoAppDisplayName, isGeneratedNativeDir, type ExpoProjectDetection } from "./expoProjectDetect";
import { overflowMissingBuildData } from "../ios/buildDataOverflow";
import { linkAbortSignal, makeAbortError, sharedXcodeBuildGate } from "../ios/xcodeBuildGate";
import { XCODEBUILD_STALL_MS } from "../ios/xcodebuildProcess";
import { syncExpoProjectSkills } from "./expoProjectSkills";

/**
 * `daex expo preview` / `daex apple expo`: an Expo app on the lane's
 * simulator in one call.
 *
 * Expo Go first. When the app runs in Expo Go (no native code beyond what
 * Expo Go ships), the cached Expo Go for the project's SDK goes on the
 * device (skipped when that same build is already there), Metro starts or is
 * reused, and Expo Go starts on the `exp://` link (`--initialUrl`, so iOS
 * never asks "Open in Expo Go?"). Edits then reach the screen by Fast
 * Refresh, with no reinstall.
 *
 * A compiled build otherwise. When the static read (`likelyNeedsDevBuild`)
 * or Metro itself (`availableRuntimes` without `expo`) says Expo Go cannot
 * run the app, `expo prebuild` writes `ios/`, xcodebuild compiles it into the
 * lane's cache, and the app is launched against the same Metro.
 *
 * The simulator is on the machine that runs this service, so Metro is on
 * loopback (`127.0.0.1`): no tunnel. A simulator on another Mac runs this
 * service on that Mac, in its own work copy of the lane.
 */

type RunCommand = (command: string, args: string[], options?: {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stallTimeoutMs?: number;
  logPath?: string;
  signal?: AbortSignal;
  onTeardownPending?: (done: Promise<void>) => void;
}) => Promise<{ stdout: string; stderr: string }>;

type ExpoPreviewDeps = {
  logger: Logger;
  /** The lane's build root: an explicit project root, else the lane's worktree. */
  resolveRoot: (scope: { projectRoot?: string | null; laneId?: string | null }) => Promise<string>;
  launch: (args: IosSimulatorLaunchArgs) => Promise<IosSimulatorLaunchResult>;
  openUrl: (args: IosSimulatorOpenUrlArgs) => Promise<unknown>;
  waitForElement: (args: IosSimulatorWaitForElementArgs) => Promise<IosSimulatorElementActionResult>;
  findElement: (args: IosSimulatorFindElementArgs) => Promise<IosSimulatorElementActionResult>;
  tap: (args: { deviceUdid: string; x: number; y: number; laneId: string | null; chatSessionId: string | null; noRecord: boolean }) => Promise<unknown>;
  run: RunCommand;
  /** Where a compiled Expo build keeps its DerivedData. */
  derivedDataPath: (buildRoot: string) => string;
  /** Notified whenever a Metro process started by this service exits so ephemeral tunnels close. */
  onMetroExit?: (info: { laneId: string; port: number; pid: number }) => void;
};

type ExpoPreviewErrorCode =
  | "not_expo"
  | "several_expo_apps"
  | "path_outside_root"
  | "path_missing"
  | "deps_missing"
  | "install_failed"
  | "expo_go_unavailable"
  | "needs_bundle_id"
  | "needs_cocoapods"
  | "build_failed";

const ENVIRONMENT_CODES: ReadonlySet<ExpoPreviewErrorCode> = new Set(["install_failed", "needs_cocoapods", "build_failed"]);

class ExpoPreviewError extends Error {
  constructor(message: string, readonly code: ExpoPreviewErrorCode) {
    super(`${code}: ${message}`);
    this.name = "ExpoPreviewError";
    markExpected(this, ENVIRONMENT_CODES.has(code) ? "environment" : "user");
  }
}

const depsMissing = (appDir: string) =>
  new ExpoPreviewError(`The app's dependencies are not installed. Run npm install in ${appDir} first, or pass --install.`, "deps_missing");

/** Which failures of the Metro service and the Expo Go cache are the person's setup or network, not a DAEX bug. */
const METRO_ERROR_KINDS: Record<ExpoMetroError["code"], ExpectedErrorKind> = {
  not_expo: "user",
  deps_missing: "user",
  bad_port: "user",
  node_unavailable: "environment",
  exited: "environment",
  timeout: "environment",
};
const EXPO_GO_ERROR_KINDS: Record<ExpoGoCacheError["code"], ExpectedErrorKind> = {
  unknown_sdk: "user",
  no_ios_client: "user",
  offline_no_cache: "network",
  bad_archive: "environment",
  bad_response: "network",
};

/** Folders a monorepo keeps its apps in, looked at when the lane root is not itself an Expo app. */
const MONOREPO_APP_PARENTS = ["apps", "packages"];
const SKIPPED_DIRS = new Set(["node_modules", "ios", "android", "build", "dist"]);
/**
 * How long to look for a dev client's "Open in …?" alert. iOS stops asking
 * on a device once "Open" was accepted there, so on a warm device this wait
 * is the whole cost.
 */
const OPEN_ALERT_WAIT_MS = 2_500;
const OPEN_ALERT_GONE_MS = 2_500;
/** The alert's appear animation; a tap during it does nothing. */
const OPEN_ALERT_SETTLE_MS = 600;
const OPEN_ALERT_ATTEMPTS = 2;
const INSTALL_STALL_MS = 5 * 60_000;
const INSTALL_PROGRESS_LOG_MS = 15_000;
const PREBUILD_STALL_MS = 10 * 60_000;
/**
 * Metro's `/_expo/open` names the host a phone on the LAN would use. The
 * simulator shares this Mac's loopback, so the link points there instead:
 * no firewall prompt, no Wi-Fi dependency.
 */
const LOOPBACK_HOST_ENV = { REACT_NATIVE_PACKAGER_HOSTNAME: "127.0.0.1" };

async function isExpoAppDir(dir: string): Promise<boolean> {
  return (await detectExpoProject(dir)).isExpo;
}

async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_DIRS.has(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch (error) {
    // No such folder (no `apps/` here) is the ordinary case; anything else is not.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

/**
 * The Expo app folder under `root`: `requested` when given (relative to the
 * root, never outside it), else the root itself, else the one Expo app in a
 * top-level folder or in `apps/*` / `packages/*`.
 */
/** `dir` is under `base`, also through any link: installs and builds run in the app folder. */
async function insideProject(dir: string, base: string): Promise<boolean> {
  if (!isPathInside(dir, base)) return false;
  const [realBase, realDir] = await Promise.all([fs.promises.realpath(base).catch(() => base), fs.promises.realpath(dir).catch(() => dir)]);
  return isPathInside(realDir, realBase);
}

export async function resolveExpoAppDir(root: string, requested?: string | null): Promise<string> {
  const base = path.resolve(root);
  if (requested?.trim()) {
    const dir = path.resolve(base, requested.trim());
    if (!(await insideProject(dir, base))) {
      throw new ExpoPreviewError(`${dir} is outside the project ${base}.`, "path_outside_root");
    }
    if (!(await fs.promises.stat(dir).then((stat) => stat.isDirectory(), () => false))) {
      throw new ExpoPreviewError(`There is no folder ${requested.trim()} in ${base}.`, "path_missing");
    }
    if (!(await isExpoAppDir(dir))) throw new ExpoPreviewError(`${dir} is not an Expo app (its package.json does not depend on expo).`, "not_expo");
    return dir;
  }
  if (await isExpoAppDir(base)) return base;
  const candidates = [
    ...(await childDirs(base)),
    ...(await Promise.all(MONOREPO_APP_PARENTS.map((parent) => childDirs(path.join(base, parent))))).flat(),
  ];
  const found: string[] = [];
  for (const dir of new Set(candidates)) {
    if ((await insideProject(dir, base)) && (await isExpoAppDir(dir))) found.push(dir);
  }
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    const names = found.map((dir) => path.relative(base, dir)).sort();
    throw new ExpoPreviewError(`This project has several Expo apps (${names.join(", ")}). Name one with --path.`, "several_expo_apps");
  }
  throw new ExpoPreviewError(`No Expo app in ${base} (no package.json that depends on expo, here or in apps/* or packages/*).`, "not_expo");
}

/**
 * Where and how to install the app's packages: the nearest folder from the
 * app up to `root` with a JS lockfile, with that lockfile's command (a
 * hoisted workspace installs from its top). npm in the app itself when no
 * lockfile exists.
 */
function installPlanFor(appDir: string, root: string): { dir: string; command: string; args: string[] } {
  const stop = path.resolve(root);
  for (let dir = appDir; ; dir = path.dirname(dir)) {
    const lockfile = KNOWN_LOCKFILE_NAMES.find((name) => fs.existsSync(path.join(dir, name)));
    const command = lockfile ? lockfileInstallCommand(lockfile) : null;
    if (command) {
      const [program, ...args] = command.split(" ");
      return { dir, command: program!, args };
    }
    if (dir === stop || path.dirname(dir) === dir) break;
  }
  return { dir: appDir, command: "npm", args: ["install"] };
}

function errorText(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const message = error instanceof Error ? error.message : String(error);
  const tail = typeof stderr === "string" && stderr.trim() ? stderr.trim().split(/\r?\n/).slice(-6).join(" | ") : "";
  return tail && !message.includes(tail) ? `${message} (${tail})` : message;
}

/** CocoaPods' own up-to-date test: `Pods/Manifest.lock` is a copy of `Podfile.lock` made by the last `pod install`. */
async function podsMatchLockfile(iosDir: string): Promise<boolean> {
  const read = (file: string) => fs.promises.readFile(path.join(iosDir, file), "utf8").catch(() => null);
  const [lock, manifest] = await Promise.all([read("Podfile.lock"), read(path.join("Pods", "Manifest.lock"))]);
  return lock !== null && lock === manifest;
}

/** The `.xcworkspace` (CocoaPods) or else `.xcodeproj` in `ios/`. */
function findXcodeContainer(iosDir: string): { flag: "-workspace" | "-project"; path: string } | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(iosDir);
  } catch {
    return null;
  }
  const workspace = entries.find((entry) => entry.endsWith(".xcworkspace"));
  if (workspace) return { flag: "-workspace", path: path.join(iosDir, workspace) };
  const project = entries.find((entry) => entry.endsWith(".xcodeproj"));
  return project ? { flag: "-project", path: path.join(iosDir, project) } : null;
}

/** The app scheme `expo prebuild` made: named as the container, else the first that is not a Pods scheme. */
function pickScheme(listJson: string, containerPath: string): string | null {
  let schemes: string[];
  try {
    const parsed = JSON.parse(listJson) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } };
    schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
  } catch (error) {
    throw new ExpoPreviewError(`xcodebuild -list gave no readable answer for ${containerPath} (${errorText(error)}).`, "build_failed");
  }
  const named = path.basename(containerPath).replace(/\.(xcworkspace|xcodeproj)$/u, "");
  return schemes.find((scheme) => scheme === named) ?? schemes.find((scheme) => !scheme.startsWith("Pods") && !scheme.startsWith("React")) ?? null;
}

/** Installs running per app folder, across every project's preview service in this process. */
const installsByFolder = new Map<string, Promise<unknown>>();

export function createExpoPreviewService(deps: ExpoPreviewDeps) {
  const metro = createExpoMetroService({ logger: deps.logger });
  /**
   * Every Metro this service started or is starting, by Metro key. Recorded
   * before the start, so a stop (or a lane's archive) that lands while Metro
   * still starts finds it: `metro.stop` queues behind that start.
   */
  /** Each Metro's lane, folder and app name (read once when it starts: a status poll reads no files). */
  const metroLanes = new Map<string, { laneId: string | null; projectDir: string; appName: string }>();
  /**
   * Per Metro key: previews that succeeded on the running Metro (reset when
   * a new one starts), and previews still using it. A failed call stops
   * Metro only when no call uses it and no preview ever succeeded on it, so
   * a failed re-run never kills a working preview and the last of several
   * failed calls still cleans up.
   */
  const metroUses = new Map<string, number>();
  const metroActive = new Map<string, number>();
  const metroStopGeneration = new Map<string, number>();
  const activeDevBuildControllers = new Map<string, Set<AbortController>>();
  const changeActive = (key: string, delta: number) => {
    const next = (metroActive.get(key) ?? 0) + delta;
    if (next > 0) metroActive.set(key, next);
    else metroActive.delete(key);
  };
  let disposed = false;
  const disposeController = new AbortController();
  const assertNotDisposed = () => {
    if (disposed) throw new Error("The Expo preview stopped: the iOS simulator service was disposed.");
  };

  const metroKey = (laneId: string | null, projectDir: string) => `expo:${laneId ?? "-"}:${projectDir}`;
  const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

  /**
   * Runs `install` after any install already running in the folder where
   * `appDir`'s install runs (two apps sharing a workspace lockfile install at
   * its top): two package managers in one folder break it. Keyed by that
   * folder's real path, as this platform compares paths.
   */
  async function oneInstallAt<T>(appDir: string, root: string, install: () => Promise<T>): Promise<T> {
    let installDir = installPlanFor(appDir, root).dir;
    try {
      installDir = fs.realpathSync.native(installDir);
    } catch {
      // A folder that is gone fails in the install with its own sentence.
    }
    const key = pathComparisonKey(installDir);
    const previous = installsByFolder.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(install);
    installsByFolder.set(key, next);
    try {
      return await next;
    } finally {
      if (installsByFolder.get(key) === next) installsByFolder.delete(key);
    }
  }

  async function installDependencies(appDir: string, root: string, node: ExpoNodeRuntime): Promise<{ dir: string; logPath: string }> {
    const plan = installPlanFor(appDir, root);
    const logDir = path.dirname(path.join(deps.derivedDataPath(root), path.relative(root, appDir) || "app"));
    const logPath = path.join(logDir, "expo-install.log");
    await fs.promises.mkdir(logDir, { recursive: true }).catch(() => undefined);
    const installStartedAt = Date.now();
    deps.logger.info("expo.preview_install", { installDir: plan.dir, command: plan.command, logPath });
    const progressTimer = setInterval(() => {
      deps.logger.info("expo.preview_install_progress", {
        installDir: plan.dir,
        command: plan.command,
        logPath,
        elapsedMs: Date.now() - installStartedAt,
      });
    }, INSTALL_PROGRESS_LOG_MS);
    (progressTimer as { unref?: () => void }).unref?.();
    try {
      await deps.run(plan.command, plan.args, {
        cwd: plan.dir,
        env: expoChildEnv(node),
        stallTimeoutMs: INSTALL_STALL_MS,
        logPath,
      });
    } catch (error) {
      throw Object.assign(
        new ExpoPreviewError(`${plan.command} install in ${plan.dir} failed: ${errorText(error)} Full log: ${logPath}`, "install_failed"),
        { logPath },
      );
    } finally {
      clearInterval(progressTimer);
    }
    deps.logger.info("expo.preview_install_done", {
      installDir: plan.dir,
      command: plan.command,
      logPath,
      elapsedMs: Date.now() - installStartedAt,
    });
    return { dir: plan.dir, logPath };
  }

  function abortDevBuildsForKeys(keys: string[]): void {
    for (const key of keys) {
      const controllers = activeDevBuildControllers.get(key);
      if (controllers) {
        for (const controller of controllers) {
          controller.abort(makeAbortError("The Expo preview stopped before its iOS build finished."));
        }
        activeDevBuildControllers.delete(key);
      }
    }
  }

  async function stopKeys(keys: string[]): Promise<void> {
    for (const key of keys) {
      metroStopGeneration.set(key, (metroStopGeneration.get(key) ?? 0) + 1);
    }
    abortDevBuildsForKeys(keys);
    await Promise.all(keys.map(async (key) => {
      await metro.stop(key);
      if (!metro.get(key)) metroLanes.delete(key);
    }));
  }

  /**
   * Accepts iOS's "Open in “<app>”?" alert, which `simctl openurl` raises
   * for a custom-scheme link (a dev client's) until it was accepted once on
   * the device. The tap goes to the point the first read found (a second
   * lookup costs another accessibility snapshot). A tap while the alert
   * still animates in is dropped, so the alert must then go away; only an
   * alert still there after that wait gets a second tap, never the app.
   */
  async function acceptOpenAlert(scope: { laneId: string | null; chatSessionId: string | null; deviceUdid: string }): Promise<boolean> {
    const query = { label: "Open", role: "button" };
    const started = Date.now();
    const step = (name: string) => deps.logger.debug("expo.preview_open_alert", { step: name, ms: Date.now() - started });
    try {
      let found = await deps.waitForElement({ ...scope, query, timeoutMs: OPEN_ALERT_WAIT_MS });
      step(found.ok ? "shown" : "not-shown");
      for (let attempt = 1; attempt <= OPEN_ALERT_ATTEMPTS; attempt += 1) {
        const frame = found.match?.element.frame;
        if (!found.ok || !frame) return attempt > 1;
        await new Promise((resolve) => setTimeout(resolve, OPEN_ALERT_SETTLE_MS));
        await deps.tap({ ...scope, x: frame.x + frame.width / 2, y: frame.y + frame.height / 2, noRecord: true });
        const gone = await deps.waitForElement({ ...scope, query, state: "gone", timeoutMs: OPEN_ALERT_GONE_MS });
        step(`tap-${attempt}:${gone.ok ? "gone" : "still-shown"}`);
        if (gone.ok) return true;
        found = await deps.findElement({ ...scope, query });
      }
      return !found.ok;
    } catch (error) {
      deps.logger.warn("expo.preview_open_alert_failed", { error: errorMessage(error) });
      return false;
    }
  }

  /** `expo prebuild` (when `ios/` is missing or generated), pods, then xcodebuild into the lane's cache. Returns the `.app`. */
  async function compileDevBuild(input: {
    appDir: string;
    cliScript: string;
    detection: ExpoProjectDetection;
    node: ExpoNodeRuntime;
    port: number;
    derivedData: string;
    key: string;
    metroPid: number;
    stopGeneration: number;
  }): Promise<string> {
    const { appDir, detection, node } = input;
    const buildController = new AbortController();
    const unlinkDispose = linkAbortSignal(disposeController.signal, buildController);
    let controllers = activeDevBuildControllers.get(input.key);
    if (!controllers) {
      controllers = new Set<AbortController>();
      activeDevBuildControllers.set(input.key, controllers);
    }
    controllers.add(buildController);
    const assertBuildActive = (): void => {
      assertNotDisposed();
      if (
        buildController.signal.aborted
        || (metroStopGeneration.get(input.key) ?? 0) !== input.stopGeneration
        || !metroLanes.has(input.key)
        || metro.get(input.key)?.pid !== input.metroPid
      ) {
        throw new ExpoPreviewError("The Expo preview stopped before its iOS build finished.", "build_failed");
      }
    };
    try {
      assertBuildActive();
      const iosDir = path.join(appDir, "ios");
      // A committed `ios/` is the person's native project: build it as it is. A
      // missing or generated one is (re)made from app.json by prebuild.
      const committedIos = detection.hasIosDir && !(await isGeneratedNativeDir(appDir, "ios"));
      const hasDynamicConfig = EXPO_DYNAMIC_CONFIG_FILES.some((name) => fs.existsSync(path.join(appDir, name)));
      if (!detection.hasIosDir && !detection.bundleIdentifier && !hasDynamicConfig) {
        throw new ExpoPreviewError(
          `app.json has no expo.ios.bundleIdentifier, which a compiled build needs. Add one (for example "com.example.${path.basename(appDir).toLowerCase().replace(/[^a-z0-9]/gu, "")}") and run again.`,
          "needs_bundle_id",
        );
      }
      const logDir = path.dirname(input.derivedData);
      await fs.promises.mkdir(input.derivedData, { recursive: true });
      overflowMissingBuildData(input.derivedData, deps.logger);
      if (!committedIos) {
        assertBuildActive();
        try {
          // Pods are installed below, where a missing CocoaPods gets its own answer.
          await deps.run(node.nodePath, [input.cliScript, "prebuild", "--platform", "ios", "--no-install"], {
            cwd: appDir,
            env: expoChildEnv(node, { CI: "1", EXPO_NO_GIT_STATUS: "1" }),
            stallTimeoutMs: PREBUILD_STALL_MS,
            logPath: path.join(logDir, "expo-prebuild.log"),
            signal: buildController.signal,
          });
        } catch (error) {
          assertBuildActive();
          throw new ExpoPreviewError(`expo prebuild failed: ${errorText(error)}`, "build_failed");
        }
      }
      // Pods follow the native dependencies: after a prebuild (it may add a
      // module), and whenever `Pods/Manifest.lock` no longer matches `Podfile.lock`.
      const podsCurrent = committedIos && (await podsMatchLockfile(iosDir));
      if (fs.existsSync(path.join(iosDir, "Podfile")) && !podsCurrent) {
        assertBuildActive();
        const hasPod = await deps.run("pod", ["--version"], { cwd: iosDir, timeoutMs: 30_000 }).then(() => true, () => false);
        if (!hasPod) {
          throw new ExpoPreviewError(
            "This app's iOS build needs CocoaPods, which this Mac does not have. Install it (brew install cocoapods), then run again.",
            "needs_cocoapods",
          );
        }
        try {
          await deps.run("pod", ["install"], {
            cwd: iosDir,
            env: expoChildEnv(node, { LANG: "en_US.UTF-8" }),
            stallTimeoutMs: PREBUILD_STALL_MS,
            logPath: path.join(logDir, "expo-pod-install.log"),
            signal: buildController.signal,
          });
        } catch (error) {
          assertBuildActive();
          throw new ExpoPreviewError(`pod install failed: ${errorText(error)}`, "build_failed");
        }
      }
      assertBuildActive();
      const container = findXcodeContainer(iosDir);
      if (!container) throw new ExpoPreviewError(`No Xcode project in ${iosDir} after prebuild.`, "build_failed");
      let scheme: string | null;
      try {
        const { stdout } = await deps.run("xcodebuild", ["-list", "-json", container.flag, container.path], {
          cwd: appDir,
          timeoutMs: 120_000,
          signal: buildController.signal,
        });
        scheme = pickScheme(stdout, container.path);
      } catch (error) {
        assertBuildActive();
        throw new ExpoPreviewError(`xcodebuild -list failed for ${container.path}: ${errorText(error)}`, "build_failed");
      }
      if (!scheme) throw new ExpoPreviewError(`No app scheme in ${container.path}.`, "build_failed");
      const buildLog = path.join(logDir, "expo-xcodebuild.log");
      let releaseGate: (() => void) | null = null;
      const pendingTeardowns: Promise<void>[] = [];
      try {
        assertBuildActive();
        releaseGate = await sharedXcodeBuildGate.acquire({
          kind: "build",
          label: `expo ${scheme} (${container.path})`,
          signal: buildController.signal,
          onWaiting: (active) => deps.logger.info("apple.xcode_build_waiting", { build: "expo_preview", key: input.key, behind: active.label }),
        });
        assertBuildActive();
        await deps.run(
          "xcodebuild",
          [container.flag, container.path, "-scheme", scheme, "-configuration", "Debug", "-sdk", "iphonesimulator",
            "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", input.derivedData, "build"],
          {
            cwd: appDir,
            // The app loads its JS from this Metro port (React Native reads it at build time).
            env: expoChildEnv(node, { RCT_METRO_PORT: String(input.port) }),
            stallTimeoutMs: XCODEBUILD_STALL_MS,
            logPath: buildLog,
            signal: buildController.signal,
            onTeardownPending: (done) => {
              pendingTeardowns.push(done);
            },
          },
        );
        assertBuildActive();
      } catch (error) {
        assertBuildActive();
        throw new ExpoPreviewError(`xcodebuild failed for ${scheme}: ${errorText(error)} Full log: ${buildLog}`, "build_failed");
      } finally {
        if (releaseGate) {
          const release = releaseGate;
          if (pendingTeardowns.length > 0) void Promise.all(pendingTeardowns).finally(release);
          else release();
        }
      }
      // This app's own DerivedData: its product is the scheme's app, or the only one.
      const productsDir = path.join(input.derivedData, "Build", "Products", "Debug-iphonesimulator");
      const apps = (await fs.promises.readdir(productsDir).catch(() => [] as string[])).filter((entry) => entry.endsWith(".app"));
      assertBuildActive();
      const app = apps.find((entry) => entry === `${scheme}.app`) ?? (apps.length === 1 ? apps[0] : undefined);
      if (!app) {
        throw new ExpoPreviewError(
          `xcodebuild finished, but ${productsDir} has ${apps.length ? `several apps (${apps.join(", ")}) and none is ${scheme}.app` : "no .app"}.`,
          "build_failed",
        );
      }
      return path.join(productsDir, app);
    } finally {
      unlinkDispose();
      controllers.delete(buildController);
      if (controllers.size === 0 && activeDevBuildControllers.get(input.key) === controllers) {
        activeDevBuildControllers.delete(input.key);
      }
    }
  }

  async function preview(args: AppleExpoPreviewArgs = {}): Promise<AppleExpoPreviewResult & { logPath?: string | null; installLogPath?: string | null }> {
    const startedAt = Date.now();
    const timingsMs: Record<string, number> = {};
    let since = startedAt;
    const mark = (step: string) => {
      timingsMs[step] = Date.now() - since;
      since = Date.now();
    };
    const laneId = args.laneId?.trim() || null;
    const chatSessionId = args.chatSessionId?.trim() || null;
    const root = await deps.resolveRoot({ projectRoot: args.projectRoot, laneId });
    const appDir = await resolveExpoAppDir(root, args.path);
    let detection = await detectExpoProject(appDir);
    // Expo's own skills for the agents in this project, beside the preview; never in its way.
    void syncExpoProjectSkills(root, { logger: deps.logger }).catch((error: unknown) => {
      deps.logger.warn("expo.skills_sync_failed", { root, error: errorMessage(error) });
    });
    const mode = args.mode ?? "auto";

    let node: ExpoNodeRuntime | null = null;
    const nodeRuntime = async () => (node ??= await resolveExpoNodeRuntime());
    let installedIn: string | null = null;
    let installLogPath: string | null = null;
    let packagesChanged = false;
    const reinstall = args.reinstall === true;
    if (reinstall || (args.install && !resolveExpoCliScript(appDir))) {
      // One install per folder at a time (two previews of one folder at once): a second one that
      // waited finds the packages in place, unless it was asked to install them again.
      const installed = await oneInstallAt(appDir, root, async () => (reinstall || !resolveExpoCliScript(appDir))
        ? await installDependencies(appDir, root, await nodeRuntime())
        : null);
      installedIn = installed?.dir ?? null;
      installLogPath = installed?.logPath ?? null;
      // Installed here or by the preview it waited for: either way the packages may be new.
      packagesChanged = true;
      mark("install");
    }
    const cliScript = resolveExpoCliScript(appDir);
    if (!cliScript) throw depsMissing(appDir);
    // The install can settle the SDK a version range left open.
    if (packagesChanged) detection = await detectExpoProject(appDir);

    const reasons = [
      ...detection.reasons,
      ...(installedIn && installLogPath ? [`Installed dependencies in ${installedIn} (log: ${installLogPath}).`] : []),
    ];
    let route: AppleExpoPreviewRoute = mode === "build" || (mode === "auto" && detection.likelyNeedsDevBuild) ? "dev-build" : "expo-go";
    // Fetched beside Metro's start, and only when this run will use it.
    const expoGoPending: Promise<ExpoGoIosApp | Error> | null = route === "expo-go"
      ? ensureExpoGoIosApp(detection.sdkMajor, { logger: deps.logger }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
      : null;

    const key = metroKey(laneId, appDir);
    assertNotDisposed();
    const previewStopGeneration = metroStopGeneration.get(key) ?? 0;
    metroLanes.set(key, { laneId, projectDir: appDir, appName: expoAppDisplayName(appDir) });
    changeActive(key, 1);
    let server: Awaited<ReturnType<typeof metro.start>>;
    try {
      server = await metro.start({
        projectDir: appDir,
        key,
        ...(args.port ? { port: args.port } : {}),
        env: LOOPBACK_HOST_ENV,
        onLog: (line, stream) => {
          if (stream === "stderr") deps.logger.debug("expo.metro_log", { key, line });
        },
      });
    } catch (error) {
      changeActive(key, -1);
      if (!metro.get(key)) metroLanes.delete(key);
      if (error instanceof ExpoMetroError) markExpected(error, METRO_ERROR_KINDS[error.code]);
      throw error;
    }
    // Again after the start: a stop that ran while it queued removed the entry.
    metroLanes.set(key, { laneId, projectDir: appDir, appName: expoAppDisplayName(appDir) });
    if (!server.reused) {
      metroUses.set(key, 0);
      const metroPort = server.port;
      const metroPid = server.pid;
      void server.exited.then(() => {
        if (laneId) deps.onMetroExit?.({ laneId, port: metroPort, pid: metroPid });
      });
    }
    mark("metro");
    try {
      // Disposed while Metro started: nothing will stop it later.
      assertNotDisposed();
      if (route === "expo-go" && !server.open.supportsExpoGo) {
        reasons.push(`Metro says this app needs its own build (runtimes: ${server.open.availableRuntimes.join(", ") || "none"}).`);
        if (mode === "auto") route = "dev-build";
      }
      let expoGo: ExpoGoIosApp | null = null;
      if (route === "expo-go" && expoGoPending) {
        const fetched = await expoGoPending;
        mark("expoGo");
        if (fetched instanceof ExpoGoCacheError && (fetched.code === "unknown_sdk" || fetched.code === "no_ios_client")) {
          throw new ExpoPreviewError(
            `Expo Go has no build for this app's SDK${detection.sdkMajor ? ` ${detection.sdkMajor}` : ""} (${fetched.message}). Run again with --build to compile the app instead.`,
            "expo_go_unavailable",
          );
        }
        if (fetched instanceof ExpoGoCacheError) throw markExpected(fetched, EXPO_GO_ERROR_KINDS[fetched.code]);
        if (fetched instanceof Error) throw fetched;
        expoGo = fetched;
      }

      const launchScope = {
        laneId,
        chatSessionId,
        deviceUdid: args.deviceUdid ?? null,
        force: args.force ?? null,
        openDrawer: args.openDrawer ?? null,
        projectRoot: args.projectRoot ?? null,
      };
      let appBundlePath: string;
      let launched: IosSimulatorLaunchResult;
      let openedUrl: string | null = null;
      let openAlertAccepted: boolean | null = null;
      if (expoGo) {
        // Expo Go opens `--initialUrl` itself at launch: no `simctl openurl`,
        // so iOS never asks "Open in “Expo Go”?" and nothing has to tap it.
        openedUrl = server.open.url;
        appBundlePath = expoGo.appPath;
        launched = await deps.launch({
          ...launchScope,
          appBundlePath,
          build: false,
          reuseInstalledBuild: true,
          codeFromDevServer: true,
          ...(openedUrl ? { arguments: ["--initialUrl", openedUrl] } : {}),
        });
        mark("launch");
      } else {
        appBundlePath = await compileDevBuild({
          appDir,
          cliScript,
          detection,
          node: await nodeRuntime(),
          port: server.port,
          // One folder per app, so two apps in a lane never mix their products.
          derivedData: path.join(deps.derivedDataPath(root), path.relative(root, appDir) || "app"),
          key,
          metroPid: server.pid,
          stopGeneration: previewStopGeneration,
        });
        mark("build");
        // Disposed during the build: launching now would restart simulator work nothing will stop.
        assertNotDisposed();
        launched = await deps.launch({ ...launchScope, appBundlePath, build: false, codeFromDevServer: true });
        mark("launch");
        // A dev client opens the project from Metro's link (iOS asks first). A
        // plain debug build loads from the Metro port it was built with.
        if (detection.hasExpoDevClient) {
          openedUrl = ((await metro.readOpenInfo(server.port)) ?? server.open).url;
          if (openedUrl) {
            const scope = { laneId, chatSessionId, deviceUdid: launched.deviceUdid };
            await deps.openUrl({ ...scope, url: openedUrl, noRecord: true });
            openAlertAccepted = await acceptOpenAlert(scope);
            mark("open");
          }
        }
      }
      assertNotDisposed();
      metroUses.set(key, (metroUses.get(key) ?? 0) + 1);
      timingsMs.total = Date.now() - startedAt;
      const installSkippedSameBuild = launched.installSkippedSameBuild === true;
      deps.logger.info("expo.preview_ready", {
        route,
        reused: server.reused,
        installSkippedSameBuild,
        openAlertAccepted,
        sdkMajor: detection.sdkMajor,
        totalMs: timingsMs.total,
      });
      return {
        route,
        projectDir: appDir,
        sdkMajor: detection.sdkMajor,
        bundleId: launched.bundleId,
        deviceUdid: launched.deviceUdid,
        deviceName: launched.deviceName,
        appBundlePath,
        installSkippedSameBuild,
        expoGoVersion: expoGo?.clientVersion ?? null,
        expoGoOffline: expoGo?.offline ?? false,
        dependenciesInstalledIn: installedIn,
        ...(installLogPath ? { logPath: installLogPath, installLogPath } : {}),
        metro: {
          port: server.port,
          pid: server.pid,
          url: server.localUrl,
          reused: server.reused,
          nodeVersion: server.node.version,
          nodeSource: server.node.source,
        },
        openedUrl,
        openAlertAccepted,
        reasons,
        timingsMs,
      };
    } catch (error) {
      // Nothing needs this Metro once no call uses it and no preview ever succeeded on it.
      const needed = (metroActive.get(key) ?? 0) > 1 || (metroUses.get(key) ?? 0) > 0;
      if (disposed || !needed) {
        await stopKeys([key]).catch((stopError: unknown) => {
          deps.logger.warn("expo.metro_stop_failed", { key, error: errorMessage(stopError) });
        });
      }
      throw error;
    } finally {
      changeActive(key, -1);
    }
  }

  /** Keys of this service's Metro servers (started or still starting), of one lane or all. */
  const keysFor = (laneId?: string | null): string[] => {
    const wanted = laneId?.trim() || null;
    return [...metroLanes].filter(([, entry]) => !wanted || entry.laneId === wanted).map(([key]) => key);
  };

  /** The ready ones among `keys`. */
  function serversFor(keys: string[]): AppleExpoPreviewServer[] {
    return keys.flatMap((key) => {
      const server = metro.get(key);
      const entry = metroLanes.get(key);
      if (!server || !entry) return [];
      return [{ laneId: entry.laneId, projectDir: server.projectDir, port: server.port, pid: server.pid, url: server.localUrl, startedAt: server.startedAt, supportsExpoGo: server.open.supportsExpoGo, appName: entry.appName }];
    });
  }

  async function stop(args: AppleExpoPreviewStopArgs = {}): Promise<{ stopped: AppleExpoPreviewServer[] }> {
    const keys = keysFor(args.all ? null : args.laneId);
    const stopped = serversFor(keys);
    await stopKeys(keys);
    return { stopped };
  }

  /** Expo's framework skills into the project's `.daex/skills/` (it must hold an Expo app). */
  async function skills(args: AppleExpoSkillsArgs = {}) {
    const root = await deps.resolveRoot({ projectRoot: args.projectRoot, laneId: args.laneId?.trim() || null });
    await resolveExpoAppDir(root, args.path);
    return syncExpoProjectSkills(root, { logger: deps.logger });
  }

  /**
   * Starts or reuses a lane's headless Metro dev server without booting an iOS
   * Simulator. Cross-platform (Windows, Linux, macOS) so physical iPhone Expo Go
   * preview tunnels work identically from every OS.
   */
  async function startMetroOnly(args: {
    laneId?: string | null;
    projectRoot?: string | null;
    path?: string | null;
    port?: number | null;
    shouldCancel?: () => boolean;
  } = {}): Promise<{
    laneId: string | null;
    projectDir: string;
    port: number;
    pid: number;
    url: string;
    reused: boolean;
    sdkMajor: number | null;
    supportsExpoGo: boolean;
  }> {
    const laneId = args.laneId?.trim() || null;
    const root = await deps.resolveRoot({ projectRoot: args.projectRoot, laneId });
    const appDir = await resolveExpoAppDir(root, args.path);
    const detection = await detectExpoProject(appDir);
    const cliScript = resolveExpoCliScript(appDir);
    if (!cliScript) throw depsMissing(appDir);

    const key = metroKey(laneId, appDir);
    assertNotDisposed();
    if (args.shouldCancel?.()) throw new Error("Expo preview tunnel start was cancelled.");
    metroLanes.set(key, { laneId, projectDir: appDir, appName: expoAppDisplayName(appDir) });
    changeActive(key, 1);
    let server: Awaited<ReturnType<typeof metro.start>>;
    try {
      server = await metro.start({
        projectDir: appDir,
        key,
        ...(args.port ? { port: args.port } : {}),
        env: LOOPBACK_HOST_ENV,
        onLog: (line, stream) => {
          if (stream === "stderr") deps.logger.debug("expo.metro_log", { key, line });
        },
      });
    } catch (error) {
      changeActive(key, -1);
      if (!metro.get(key)) metroLanes.delete(key);
      if (error instanceof ExpoMetroError) markExpected(error, METRO_ERROR_KINDS[error.code]);
      throw error;
    }
    metroLanes.set(key, { laneId, projectDir: appDir, appName: expoAppDisplayName(appDir) });
    if (!server.reused) {
      metroUses.set(key, 0);
      const metroPort = server.port;
      const metroPid = server.pid;
      void server.exited.then(() => {
        if (laneId) deps.onMetroExit?.({ laneId, port: metroPort, pid: metroPid });
      });
    }
    try {
      assertNotDisposed();
      if (args.shouldCancel?.()) throw new Error("Expo preview tunnel start was cancelled.");
      metroUses.set(key, (metroUses.get(key) ?? 0) + 1);
      return {
        laneId,
        projectDir: appDir,
        port: server.port,
        pid: server.pid,
        url: server.localUrl,
        reused: server.reused,
        sdkMajor: detection.sdkMajor,
        supportsExpoGo: server.open.supportsExpoGo,
      };
    } catch (error) {
      const needed = (metroActive.get(key) ?? 0) > 1 || (metroUses.get(key) ?? 0) > 0;
      if (disposed || !needed) {
        await stopKeys([key]).catch((stopError: unknown) => {
          deps.logger.warn("expo.metro_stop_failed", { key, error: errorMessage(stopError) });
        });
      }
      throw error;
    } finally {
      changeActive(key, -1);
    }
  }

  return {
    preview,
    startMetroOnly,
    skills,
    status: (args: AppleExpoPreviewStatusArgs = {}) => ({ servers: serversFor(keysFor(args.laneId)) }),
    stop,
    /**
     * A failed tunnel start's own Metro (one lane, one app folder): stopped only
     * while it is still the server `pid` names, no other call is using it, and
     * that tunnel start was its only use. A preview that reused it meanwhile keeps it.
     */
    stopServer: async (args: { laneId: string | null; projectDir: string; pid: number }): Promise<boolean> => {
      const key = metroKey(args.laneId?.trim() || null, args.projectDir);
      if (metro.get(key)?.pid !== args.pid) return false;
      if ((metroActive.get(key) ?? 0) > 0 || (metroUses.get(key) ?? 0) > 1) return false;
      await stopKeys([key]);
      return true;
    },
    /** An archived or deleted lane (or a released work copy) takes its Metro with it. */
    stopForLane: async (laneId: string) => {
      await stop({ laneId });
    },
    dispose: () => {
      disposed = true;
      disposeController.abort(makeAbortError("The Expo preview stopped: the iOS simulator service was disposed."));
      return metro.dispose();
    },
  };
}

export type ExpoPreviewService = ReturnType<typeof createExpoPreviewService>;
