import fs from "node:fs";
import path from "node:path";
import { markExpected } from "../../../shared/expectedError";
import type {
  AppleExpoPreviewArgs,
  AppleExpoPreviewResult,
  AppleExpoPreviewRoute,
  AppleExpoPreviewServer,
  AppleExpoPreviewStopArgs,
  IosSimulatorLaunchArgs,
  IosSimulatorLaunchResult,
  IosSimulatorOpenUrlArgs,
  IosSimulatorElementActionResult,
  IosSimulatorFindElementArgs,
  IosSimulatorWaitForElementArgs,
} from "../../../shared/types/iosSimulator";
import { getPathEnvValue, setPathEnvValue } from "../ai/cliExecutableResolver";
import type { Logger } from "../logging/logger";
import { ensureExpoGoIosApp, EXPO_GO_IOS_BUNDLE_ID, ExpoGoCacheError, type ExpoGoIosApp } from "./expoGoCache";
import { createExpoMetroService, ExpoMetroError, resolveExpoCliScript, type ExpoMetroServer } from "./expoMetroService";
import { resolveExpoNodeRuntime, type ExpoNodeRuntime } from "./expoNodeRuntime";
import { detectExpoProject, isGeneratedNativeDir, type ExpoProjectDetection } from "./expoProjectDetect";
import { syncExpoProjectSkills } from "./expoProjectSkills";

/**
 * `daex apple expo`: an Expo app on the lane's simulator in one call.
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
}) => Promise<{ stdout: string; stderr: string }>;

export type ExpoPreviewDeps = {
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
  /** Test seams. */
  ensureExpoGo?: typeof ensureExpoGoIosApp;
  resolveNode?: () => Promise<ExpoNodeRuntime>;
  metro?: ReturnType<typeof createExpoMetroService>;
  syncSkills?: typeof syncExpoProjectSkills;
};

export type ExpoPreviewErrorCode =
  | "not_expo"
  | "several_expo_apps"
  | "path_outside_root"
  | "deps_missing"
  | "install_failed"
  | "expo_go_unavailable"
  | "needs_bundle_id"
  | "needs_cocoapods"
  | "build_failed";

export class ExpoPreviewError extends Error {
  constructor(message: string, readonly code: ExpoPreviewErrorCode) {
    super(`${code}: ${message}`);
    this.name = "ExpoPreviewError";
    markExpected(this, code === "build_failed" || code === "install_failed" || code === "needs_cocoapods" ? "environment" : "user");
  }
}

/** Folders a monorepo keeps its apps in, looked at when the lane root is not itself an Expo app. */
const MONOREPO_APP_PARENTS = ["apps", "packages"];
const SKIPPED_DIRS = new Set(["node_modules", "ios", "android", "build", "dist"]);
/**
 * How long to look for the alert. iOS stops asking on a device once "Open"
 * was accepted there, so on a warm device this wait is the whole cost.
 */
const OPEN_ALERT_WAIT_MS = 2_500;
const OPEN_ALERT_GONE_MS = 2_500;
/** The alert's appear animation; a tap during it does nothing. */
const OPEN_ALERT_SETTLE_MS = 600;
const OPEN_ALERT_ATTEMPTS = 2;
const INSTALL_STALL_MS = 5 * 60_000;
const PREBUILD_STALL_MS = 10 * 60_000;
const XCODEBUILD_STALL_MS = 10 * 60_000;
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
  } catch {
    return [];
  }
}

/**
 * The Expo app folder under `root`: `requested` when given (relative to the
 * root, never outside it), else the root itself, else the one Expo app in a
 * top-level folder or in `apps/*` / `packages/*`.
 */
export async function resolveExpoAppDir(root: string, requested?: string | null): Promise<string> {
  const base = path.resolve(root);
  if (requested?.trim()) {
    const dir = path.resolve(base, requested.trim());
    const relative = path.relative(base, dir);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ExpoPreviewError(`${dir} is outside the project ${base}.`, "path_outside_root");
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
    if (await isExpoAppDir(dir)) found.push(dir);
  }
  if (found.length === 1) return found[0]!;
  if (found.length > 1) {
    const names = found.map((dir) => path.relative(base, dir)).sort();
    throw new ExpoPreviewError(`This project has several Expo apps (${names.join(", ")}). Name one with --path.`, "several_expo_apps");
  }
  throw new ExpoPreviewError(`No Expo app in ${base} (no package.json that depends on expo, here or in apps/* or packages/*).`, "not_expo");
}

type PackageManager = { command: string; args: string[] };

/** The install command the project's lockfile asks for. npm when there is none. */
function packageManagerFor(dir: string): PackageManager {
  const has = (file: string) => fs.existsSync(path.join(dir, file));
  if (has("pnpm-lock.yaml")) return { command: "pnpm", args: ["install"] };
  if (has("yarn.lock")) return { command: "yarn", args: ["install"] };
  if (has("bun.lock") || has("bun.lockb")) return { command: "bun", args: ["install"] };
  return { command: "npm", args: ["install", "--no-audit", "--no-fund"] };
}

/** The workspace root a hoisted install runs from: the nearest folder up to `root` with a lockfile, else the app itself. */
function installDirFor(appDir: string, root: string): string {
  const lockfiles = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
  let dir = appDir;
  const stop = path.resolve(root);
  for (;;) {
    if (lockfiles.some((file) => fs.existsSync(path.join(dir, file)))) return dir;
    if (dir === stop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return appDir;
}

function nodeEnv(node: ExpoNodeRuntime, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  setPathEnvValue(env, [node.binDir, getPathEnvValue(env)].filter(Boolean).join(path.delimiter));
  return env;
}

function errorText(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const message = error instanceof Error ? error.message : String(error);
  const tail = typeof stderr === "string" && stderr.trim() ? stderr.trim().split(/\r?\n/).slice(-6).join(" | ") : "";
  return tail && !message.includes(tail) ? `${message} (${tail})` : message;
}

function hasDynamicConfig(dir: string): boolean {
  return ["app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"].some((name) => fs.existsSync(path.join(dir, name)));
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
  let schemes: string[] = [];
  try {
    const parsed = JSON.parse(listJson) as { workspace?: { schemes?: string[] }; project?: { schemes?: string[] } };
    schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
  } catch {
    return null;
  }
  const named = path.basename(containerPath).replace(/\.(xcworkspace|xcodeproj)$/u, "");
  return schemes.find((scheme) => scheme === named) ?? schemes.find((scheme) => !scheme.startsWith("Pods") && !scheme.startsWith("React")) ?? null;
}

type MetroEntry = { laneId: string | null; projectDir: string };

export function createExpoPreviewService(deps: ExpoPreviewDeps) {
  const metro = deps.metro ?? createExpoMetroService({ logger: deps.logger });
  const ensureExpoGo = deps.ensureExpoGo ?? ensureExpoGoIosApp;
  const resolveNode = deps.resolveNode ?? (() => resolveExpoNodeRuntime());
  const syncSkills = deps.syncSkills ?? syncExpoProjectSkills;
  /** Which lane each running Metro belongs to, by Metro key. */
  const entries = new Map<string, MetroEntry>();

  const metroKey = (laneId: string | null, projectDir: string) => `expo:${laneId ?? "-"}:${projectDir}`;

  async function installDependencies(appDir: string, root: string, node: ExpoNodeRuntime): Promise<string> {
    const installDir = installDirFor(appDir, root);
    const manager = packageManagerFor(installDir);
    deps.logger.info("expo.preview_install", { installDir, command: manager.command });
    try {
      await deps.run(manager.command, manager.args, { cwd: installDir, env: nodeEnv(node), stallTimeoutMs: INSTALL_STALL_MS });
    } catch (error) {
      throw new ExpoPreviewError(`${manager.command} install in ${installDir} failed: ${errorText(error)}`, "install_failed");
    }
    return installDir;
  }

  async function startMetro(laneId: string | null, appDir: string, port: number | null): Promise<{ server: ExpoMetroServer; reused: boolean }> {
    const key = metroKey(laneId, appDir);
    const before = metro.get(key);
    try {
      const server = await metro.start({
        projectDir: appDir,
        key,
        ...(port ? { port } : {}),
        env: LOOPBACK_HOST_ENV,
        onLog: (line, stream) => {
          if (stream === "stderr") deps.logger.debug("expo.metro_log", { key, line });
        },
      });
      entries.set(key, { laneId, projectDir: appDir });
      void server.exited.then(() => {
        if (!metro.get(key)) entries.delete(key);
      });
      return { server, reused: Boolean(before && before.pid === server.pid) };
    } catch (error) {
      if (error instanceof ExpoMetroError && error.code === "deps_missing") {
        throw new ExpoPreviewError(`The app's dependencies are not installed. Run npm install in ${appDir} first, or pass --install.`, "deps_missing");
      }
      throw error;
    }
  }

  /**
   * Accepts iOS's "Open in “<app>”?" alert, which `simctl openurl` raises
   * for a custom-scheme link (a dev client's) until it was accepted once. The tap goes to the point the first read
   * found (a second lookup costs another accessibility snapshot). A tap
   * while the alert still animates in is dropped, so the alert must then go
   * away; only an alert still there after that wait gets a second tap, and
   * never a tap on the app behind it.
   */
  async function acceptOpenAlert(scope: { laneId: string | null; chatSessionId: string | null; deviceUdid: string }): Promise<boolean> {
    const query = { label: "Open", role: "button" };
    const started = Date.now();
    const step = (name: string) => deps.logger.debug("expo.preview_open_alert", { step: name, ms: Date.now() - started });
    let found: IosSimulatorElementActionResult;
    try {
      found = await deps.waitForElement({ ...scope, query, timeoutMs: OPEN_ALERT_WAIT_MS });
    } catch {
      step("not-shown");
      return false;
    }
    step(found.ok ? "shown" : "not-shown");
    for (let attempt = 1; attempt <= OPEN_ALERT_ATTEMPTS; attempt += 1) {
      const frame = found.match?.element.frame;
      if (!found.ok || !frame) return false;
      await new Promise((resolve) => setTimeout(resolve, OPEN_ALERT_SETTLE_MS));
      try {
        await deps.tap({ ...scope, x: frame.x + frame.width / 2, y: frame.y + frame.height / 2, noRecord: true });
        step(`tapped-${attempt}`);
        const gone = await deps.waitForElement({ ...scope, query, state: "gone", timeoutMs: OPEN_ALERT_GONE_MS }).catch(() => null);
        step(`gone-${attempt}:${Boolean(gone?.ok)}`);
        if (gone?.ok) return true;
        found = await deps.findElement({ ...scope, query });
      } catch (error) {
        deps.logger.debug("expo.preview_open_alert_failed", { attempt, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    }
    return !found.ok;
  }

  /** `expo prebuild` (when `ios/` is missing or generated), then xcodebuild into the lane's cache. Returns the `.app`. */
  async function compileDevBuild(input: {
    appDir: string;
    detection: ExpoProjectDetection;
    node: ExpoNodeRuntime;
    port: number;
    derivedData: string;
  }): Promise<string> {
    const { appDir, detection, node } = input;
    const iosDir = path.join(appDir, "ios");
    // A committed `ios/` is the person's native project: build it as it is. A
    // missing or generated one is (re)made from app.json by prebuild.
    const committedIos = detection.hasIosDir && !(await isGeneratedNativeDir(appDir, "ios"));
    if (!detection.hasIosDir && !detection.bundleIdentifier && !hasDynamicConfig(appDir)) {
      throw new ExpoPreviewError(
        `app.json has no expo.ios.bundleIdentifier, which a compiled build needs. Add one (for example "com.example.${path.basename(appDir).toLowerCase().replace(/[^a-z0-9]/gu, "")}") and run again.`,
        "needs_bundle_id",
      );
    }
    const cliScript = resolveExpoCliScript(appDir);
    if (!cliScript) throw new ExpoPreviewError(`Run npm install in ${appDir} first, or pass --install.`, "deps_missing");
    const logDir = path.dirname(input.derivedData);
    await fs.promises.mkdir(input.derivedData, { recursive: true });
    if (!committedIos) {
      try {
        // Pods are installed below, where a missing CocoaPods gets its own answer.
        await deps.run(node.nodePath, [cliScript, "prebuild", "--platform", "ios", "--no-install"], {
          cwd: appDir,
          env: nodeEnv(node, { CI: "1", EXPO_NO_GIT_STATUS: "1" }),
          stallTimeoutMs: PREBUILD_STALL_MS,
          logPath: path.join(logDir, "expo-prebuild.log"),
        });
      } catch (error) {
        throw new ExpoPreviewError(`expo prebuild failed: ${errorText(error)}`, "build_failed");
      }
    }
    if (fs.existsSync(path.join(iosDir, "Podfile")) && !fs.existsSync(path.join(iosDir, "Pods"))) {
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
          env: nodeEnv(node, { LANG: "en_US.UTF-8" }),
          stallTimeoutMs: PREBUILD_STALL_MS,
          logPath: path.join(logDir, "expo-pod-install.log"),
        });
      } catch (error) {
        throw new ExpoPreviewError(`pod install failed: ${errorText(error)}`, "build_failed");
      }
    }
    const container = findXcodeContainer(iosDir);
    if (!container) throw new ExpoPreviewError(`No Xcode project in ${iosDir} after prebuild.`, "build_failed");
    const { stdout: listJson } = await deps.run("xcodebuild", ["-list", "-json", container.flag, container.path], { cwd: appDir, timeoutMs: 120_000 });
    const scheme = pickScheme(listJson, container.path);
    if (!scheme) throw new ExpoPreviewError(`No app scheme in ${container.path}.`, "build_failed");
    try {
      await deps.run(
        "xcodebuild",
        [container.flag, container.path, "-scheme", scheme, "-configuration", "Debug", "-sdk", "iphonesimulator",
          "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", input.derivedData, "build"],
        {
          cwd: appDir,
          // The app loads its JS from this Metro port (React Native reads it at build time).
          env: nodeEnv(node, { RCT_METRO_PORT: String(input.port) }),
          stallTimeoutMs: XCODEBUILD_STALL_MS,
          logPath: path.join(logDir, "expo-xcodebuild.log"),
        },
      );
    } catch (error) {
      throw new ExpoPreviewError(`xcodebuild failed for ${scheme}: ${errorText(error)} Full log: ${path.join(logDir, "expo-xcodebuild.log")}`, "build_failed");
    }
    const productsDir = path.join(input.derivedData, "Build", "Products", "Debug-iphonesimulator");
    const apps = (await fs.promises.readdir(productsDir).catch(() => [] as string[])).filter((entry) => entry.endsWith(".app"));
    const app = apps.find((entry) => entry === `${scheme}.app`) ?? apps[0];
    if (!app) throw new ExpoPreviewError(`xcodebuild finished but no .app is in ${productsDir}.`, "build_failed");
    return path.join(productsDir, app);
  }

  async function preview(args: AppleExpoPreviewArgs = {}): Promise<AppleExpoPreviewResult> {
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
    const detection = await detectExpoProject(appDir);
    // Expo's own skills for the agents in this project, beside the preview; never in its way.
    void syncSkills(root, { logger: deps.logger }).catch((error: unknown) => {
      deps.logger.warn("expo.skills_sync_failed", { root, error: error instanceof Error ? error.message : String(error) });
    });
    const mode = args.mode ?? "auto";
    const reasons = [...detection.reasons];

    let node: ExpoNodeRuntime | null = null;
    const nodeRuntime = async () => (node ??= await resolveNode());
    let installedIn: string | null = null;
    if (!resolveExpoCliScript(appDir)) {
      if (!args.install) {
        throw new ExpoPreviewError(`The app's dependencies are not installed. Run npm install in ${appDir} first, or pass --install.`, "deps_missing");
      }
      since = Date.now();
      installedIn = await installDependencies(appDir, root, await nodeRuntime());
      mark("install");
    }

    let route: AppleExpoPreviewRoute = mode === "build" || (mode === "auto" && detection.likelyNeedsDevBuild) ? "dev-build" : "expo-go";
    // Fetched beside Metro's start, and only when this run will use it.
    const expoGoPending: Promise<ExpoGoIosApp | Error> | null = route === "expo-go"
      ? ensureExpoGo(detection.sdkMajor, { logger: deps.logger }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
      : null;

    since = Date.now();
    const { server, reused } = await startMetro(laneId, appDir, args.port ?? null);
    mark("metro");
    try {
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
          ...(openedUrl ? { arguments: ["--initialUrl", openedUrl] } : {}),
        });
      } else {
        appBundlePath = await compileDevBuild({
          appDir,
          detection,
          node: await nodeRuntime(),
          port: server.port,
          derivedData: deps.derivedDataPath(root),
        });
        mark("build");
        launched = await deps.launch({ ...launchScope, appBundlePath, build: false });
      }
      mark("launch");

      // A dev client opens the project from Metro's link (and iOS asks first).
      // A plain debug build loads from the Metro port it was built with.
      let openAlertAccepted: boolean | null = null;
      if (!expoGo && detection.hasExpoDevClient) {
        openedUrl = ((await metro.readOpenInfo(server.port)) ?? server.open).url;
        if (openedUrl) {
          const scope = { laneId, chatSessionId, deviceUdid: launched.deviceUdid };
          await deps.openUrl({ ...scope, url: openedUrl, noRecord: true });
          openAlertAccepted = await acceptOpenAlert(scope);
          mark("open");
        }
      }
      timingsMs.total = Date.now() - startedAt;
      const installSkippedSameBuild = launched.installSkippedSameBuild === true;
      deps.logger.info("expo.preview_ready", {
        route,
        reused,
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
        metro: { port: server.port, pid: server.pid, url: server.localUrl, reused, nodeVersion: server.node.version, nodeSource: server.node.source },
        openedUrl,
        openAlertAccepted,
        reasons,
        timingsMs,
      };
    } catch (error) {
      // A Metro this call started has nothing to serve once the call failed.
      if (!reused) await stopKeys([metroKey(laneId, appDir)]).catch(() => undefined);
      throw error;
    }
  }

  function list(laneId?: string | null): AppleExpoPreviewServer[] {
    const wanted = laneId?.trim() || null;
    return metro.list().flatMap((server) => {
      const entry = entries.get(server.key);
      if (!entry || (wanted && entry.laneId !== wanted)) return [];
      return [{ laneId: entry.laneId, projectDir: entry.projectDir, port: server.port, pid: server.pid, url: server.localUrl, startedAt: server.startedAt }];
    });
  }

  async function stopKeys(keys: string[]): Promise<void> {
    await Promise.all(keys.map((key) => metro.stop(key)));
    for (const key of keys) entries.delete(key);
  }

  async function stop(args: AppleExpoPreviewStopArgs = {}): Promise<{ stopped: AppleExpoPreviewServer[] }> {
    const servers = list(args.all ? null : args.laneId);
    await stopKeys(servers.map((server) => metroKey(server.laneId, server.projectDir)));
    return { stopped: servers };
  }

  /** Expo's framework skills into the project's `.daex/skills/` (it must hold an Expo app). */
  async function skills(args: { laneId?: string | null; projectRoot?: string | null; path?: string | null } = {}) {
    const root = await deps.resolveRoot({ projectRoot: args.projectRoot, laneId: args.laneId?.trim() || null });
    await resolveExpoAppDir(root, args.path);
    return syncSkills(root, { logger: deps.logger });
  }

  return {
    preview,
    skills,
    status: (args: { laneId?: string | null } = {}) => ({ servers: list(args.laneId) }),
    stop,
    /** An archived or deleted lane's Metro goes with it. */
    stopForLane: async (laneId: string) => {
      await stop({ laneId });
    },
    dispose: () => metro.dispose(),
  };
}

export type ExpoPreviewService = ReturnType<typeof createExpoPreviewService>;
