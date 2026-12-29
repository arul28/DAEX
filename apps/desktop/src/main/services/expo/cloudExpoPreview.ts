import path from "node:path";
import { CLOUD_PHONE_IDLE_SECONDS } from "../../../shared/cloudPhone";
import { CloudPhoneError } from "../adeCloud/cloudPhoneDriver";
import type { CloudPhoneTunnelStatus } from "../adeCloud/cloudPhoneNomacTunnel";
import type { Logger } from "../logging/logger";
import { pathKey } from "../shared/pathCompare";
import { ExpoGoCacheError, type ExpoGoIosApp } from "./expoGoCache";
import { createExpoMetroService, getFreePort, resolveExpoCliScript, type ExpoMetroServer } from "./expoMetroService";
import { resolveExpoAppDir } from "./expoPreviewService";
import { detectExpoProject, isGeneratedNativeDir, type ExpoProjectDetection } from "./expoProjectDetect";
import { syncExpoProjectSkills } from "./expoProjectSkills";

export type CloudExpoPreviewArgs = {
  root: string;
  path?: string;
  laneId?: string | null;
  mode?: "auto" | "expo-go" | "build";
  port?: number;
};

type PreviewScope = Pick<CloudExpoPreviewArgs, "root" | "laneId">;
type Opened = { installSkippedSameBuild: boolean };
/** Expo Go for one SDK: the account server's own copy (it goes on the phone with no upload), or the one on this machine. */
export type CloudExpoGo =
  | { from: "server"; sdkMajor: number; clientVersion: string; bundleIdentifier: string }
  | ({ from: "machine" } & ExpoGoIosApp);
/** The app's own Debug build with a dev client (`cloudPhoneService`'s `buildDevClient`), and the URL scheme that opens it. */
export type CloudDevClientBuild = { version: string; job: string; scheme: string; bundleId: string | null; seconds: number; reused: boolean };
/** What a preview opens: Expo Go, or the app's own Debug build. */
type PreviewApp = { route: "expo-go"; app: CloudExpoGo } | { route: "dev-build"; build: CloudDevClientBuild };

type PreviewTunnel = {
  ready: () => Promise<number>;
  status: () => CloudPhoneTunnelStatus | undefined;
  idleSeconds?: () => number;
  /** Puts Expo Go on the phone and opens `url` in it. */
  openExpoGo: (app: CloudExpoGo, url: string, phonePort: number) => Promise<Opened>;
  /** Puts the build on the phone. It needs no dev server, so it runs while Metro starts. */
  installBuild: (build: CloudDevClientBuild) => Promise<Opened & { bundleId: string | null }>;
  /** Opens `url` in the installed build. */
  openBuild: (url: string, phonePort: number) => Promise<void>;
  stop: () => void;
};
/** The account's cloud iPhone, as a preview uses it. */
export type CloudExpoPhone = {
  /** The tunnel for this local port, on a phone that is started for `app` when none runs. */
  connect: (localPort: number, app: PreviewApp, stopped: () => void) => PreviewTunnel;
  expoGo: (sdkMajor: number | null) => Promise<CloudExpoGo>;
  /** The app's Debug build: one made before, or a new one on the build runner, which uses credits and asks first. `check` throws when the preview was stopped. */
  buildDevClient: (appDir: string, check: () => void) => Promise<CloudDevClientBuild>;
};
type Preview = {
  key: string;
  root: string;
  laneId: string | null;
  port: number;
  tunnel: PreviewTunnel;
  abort: AbortController;
  /** The dev client needs no second build when only the phone or its tunnel changed. */
  route: PreviewApp["route"];
  ready?: ReturnType<typeof startPreview>;
};
type ExpoMetro = ReturnType<typeof createExpoMetroService>;

const previewStopped = () => new CloudPhoneError("The cloud Expo preview stopped. Run daex expo preview again.", "phone_stopped");

/** Expo Go can't run this app. Only a preview that may compile (`auto`, `build`) goes on from here. */
class NeedsOwnBuildError extends CloudPhoneError {
  constructor(reason: string) {
    super(`${reason} Run daex expo preview --machine cloud --build to compile it with a dev client (the build uses credits).`, "expo_needs_build");
  }
}

/**
 * The runner adds expo-dev-client to its own copy of the project and makes
 * `ios/` there. It never changes a committed `ios/`, so an app that has one
 * must name the dev client itself. Said before anything is spent.
 */
async function assertTakesDevClient(root: string, appDir: string, detection: ExpoProjectDetection): Promise<void> {
  if (detection.hasExpoDevClient || !detection.hasIosDir || await isGeneratedNativeDir(appDir, "ios")) return;
  const relative = path.relative(root, appDir);
  throw new CloudPhoneError(
    "This app has a committed ios/ folder without expo-dev-client, and DAEX does not change your native project. "
    + "Run npx expo install expo-dev-client in the app folder and commit the change, or run "
    + `daex apple launch --machine cloud --configuration Release${relative ? ` --path ${JSON.stringify(relative)}` : ""} to compile it without Fast Refresh.`,
    "expo_dev_client_missing",
  );
}

async function startPreview(metro: ExpoMetro, entry: Preview, appDir: string, sdkMajor: number | null, preview: PreviewApp, check: () => void) {
  const phonePort = await entry.tunnel.ready();
  check();
  const packagerUrl = `http://127.0.0.1:${phonePort}`;
  const startMetro = () => metro.start({
    key: entry.key,
    projectDir: appDir,
    port: entry.port,
    // The phone's port, not this machine's: the two differ.
    packagerProxyUrl: packagerUrl,
    devClientScheme: preview.route === "dev-build" ? preview.build.scheme : null,
    env: { REACT_NATIVE_PACKAGER_HOSTNAME: "127.0.0.1" },
    signal: entry.abort.signal,
  });
  let server: Awaited<ReturnType<typeof startMetro>>;
  let opened: { bundleId: string | null; expoGoVersion: string | null; openedUrl: string } & Opened;
  if (preview.route === "expo-go") {
    server = await startMetro();
    check();
    if (!server.open.supportsExpoGo) throw new NeedsOwnBuildError("Metro reports that this project needs its own iOS build.");
    const expoUrl = server.open.url ? URL.parse(server.open.url) : null;
    const openedUrl = expoUrl?.protocol === "exp:" && expoUrl.host === `127.0.0.1:${phonePort}` ? expoUrl.href : `exp://127.0.0.1:${phonePort}`;
    const launched = await entry.tunnel.openExpoGo(preview.app, openedUrl, phonePort);
    opened = { ...launched, bundleId: preview.app.bundleIdentifier, expoGoVersion: preview.app.clientVersion, openedUrl };
  } else {
    const [started, installed] = await Promise.all([startMetro(), entry.tunnel.installBuild(preview.build)]);
    server = started;
    check();
    const openedUrl = `${preview.build.scheme}://expo-development-client/?url=${encodeURIComponent(packagerUrl)}&disableOnboarding=1`;
    await entry.tunnel.openBuild(openedUrl, phonePort);
    opened = { ...installed, bundleId: installed.bundleId ?? preview.build.bundleId, expoGoVersion: null, openedUrl };
  }
  check();
  if (!metro.get(entry.key)) throw new CloudPhoneError("Metro stopped before the app finished opening. Run daex expo preview again.", "expo_metro_stopped");
  return {
    route: preview.route,
    projectDir: appDir,
    sdkMajor,
    ...opened,
    ...(preview.route === "dev-build" ? { build: { job: preview.build.job, seconds: preview.build.seconds, reused: preview.build.reused } } : {}),
    phonePort,
    idleSeconds: entry.tunnel.idleSeconds?.() ?? CLOUD_PHONE_IDLE_SECONDS,
    metro: { port: server.port, pid: server.pid, url: server.localUrl, reused: server.reused, nodeVersion: server.node.version },
  };
}

/**
 * Expo previews on the cloud iPhone, with Fast Refresh from Metro on this
 * machine through the phone's tunnel. `auto` opens Expo Go, or the app's own
 * Debug build when Expo Go can't run it. `expo-go` never compiles, so it never
 * spends a build's credits. `build` always opens the app's own build.
 */
export function createCloudExpoPreview(logger: Logger) {
  const metro = createExpoMetroService({ logger });
  const previews = new Map<string, Preview>();
  const closing = new Map<Preview, Promise<void>>();
  /** The same app's preview under way: a second call waits for it, so one build never runs twice. */
  const underWay = new Map<string, { port?: number; mode: string; result: Promise<PreviewResult> }>();
  // A stop may land while auto-detection, the build or local port selection is still pending.
  const pending = new Set<{ root: string; laneId: string | null }>();
  let disposed = false;

  const matching = (entry: PreviewScope, scope?: Partial<PreviewScope>) =>
    (!scope?.laneId || entry.laneId === scope.laneId) && (!scope?.root || pathKey(scope.root) === pathKey(entry.root));

  function close(entry: Preview): Promise<void> {
    if (previews.get(entry.key) !== entry) return closing.get(entry) ?? Promise.resolve();
    previews.delete(entry.key);
    const stopped = metro.stop(entry.key).finally(() => closing.delete(entry));
    closing.set(entry, stopped);
    // Delete first because stopping the tunnel calls close again.
    entry.abort.abort(previewStopped());
    entry.tunnel.stop();
    return stopped;
  }

  function describe(entry: Preview, server?: ExpoMetroServer | null) {
    const status = entry.tunnel.status();
    const phonePort = status?.phonePort ?? null;
    const packagerUrl = phonePort ? `http://127.0.0.1:${phonePort}` : null;
    return {
      projectDir: server?.projectDir ?? null,
      laneId: entry.laneId,
      route: entry.route,
      port: entry.port,
      pid: server?.pid ?? null,
      phonePort,
      state: status?.state ?? "connecting",
      // A relay can come back at a new phone port. Next preview replaces Metro's advertised URL and opens the app there.
      needsPreview: Boolean(server && packagerUrl !== server.packagerProxyUrl),
    };
  }

  /** Opens `preview` through the app's own tunnel and Metro, new or running. */
  async function open(
    request: { root: string; laneId: string | null; key: string; appDir: string; sdkMajor: number | null; port?: number },
    preview: PreviewApp,
    phone: CloudExpoPhone,
    checkPending: () => void,
  ) {
    const { key, appDir } = request;
    const port = request.port ?? previews.get(key)?.port ?? await getFreePort();
    checkPending();
    let entry = previews.get(key);
    if (entry && entry.port !== port) {
      await close(entry);
      checkPending();
      if (previews.has(key)) throw new CloudPhoneError("This Expo preview is already starting.", "bad_request");
      entry = undefined;
    }
    if (!entry) {
      const tunnel = phone.connect(port, preview, () => {
        if (entry) void close(entry).catch(() => logger.warn("expo.cloud_metro_stop_failed"));
      });
      entry = { key, root: request.root, laneId: request.laneId, port, tunnel, route: preview.route, abort: new AbortController() };
      previews.set(key, entry);
    }
    const active = entry;
    active.route = preview.route;
    const check = () => active.abort.signal.throwIfAborted();
    const previous = metro.get(key);
    const running = startPreview(metro, active, appDir, request.sdkMajor, preview, check);
    active.ready = running;
    try {
      const result = await running;
      const started = metro.get(key);
      logger.info("expo.preview_ready", {
        route: result.route,
        target: "cloud",
        reused: result.metro.reused,
        installSkippedSameBuild: result.installSkippedSameBuild,
        sdkMajor: result.sdkMajor,
        ...(preview.route === "dev-build" ? { buildReused: preview.build.reused } : {}),
      });
      if (started && started !== previous) {
        void started.exited.then(() => {
          if (!active.ready && !metro.get(key)) return close(active);
        }).catch(() => logger.warn("expo.cloud_metro_stop_failed"));
      }
      return result;
    } catch (error) {
      if (!previous || previous !== metro.get(key)) await close(active);
      throw error;
    } finally {
      active.ready = undefined;
    }
  }
  type PreviewResult = Awaited<ReturnType<typeof open>>;

  async function preview(args: CloudExpoPreviewArgs, phone: CloudExpoPhone): Promise<PreviewResult> {
    if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535)) {
      throw new CloudPhoneError("The Metro port must be an integer from 1 to 65535.", "bad_request");
    }
    const root = path.resolve(args.root);
    const laneId = args.laneId ?? null;
    const mode = args.mode ?? "auto";
    const pendingRequest = { root, laneId };
    const checkPending = () => { if (disposed || !pending.has(pendingRequest)) throw previewStopped(); };
    pending.add(pendingRequest);
    try {
      const appDir = await resolveExpoAppDir(root, args.path);
      const detection = await detectExpoProject(appDir);
      if (!resolveExpoCliScript(appDir)) {
        throw new CloudPhoneError(`Expo's dependencies are missing in ${appDir}. Install the project's dependencies and run daex expo preview again.`, "expo_deps_missing");
      }
      checkPending();
      const key = JSON.stringify([laneId, pathKey(appDir)]);
      const running = underWay.get(key);
      if (running) {
        if ((args.port !== undefined && args.port !== (running.port ?? previews.get(key)?.port)) || mode !== running.mode) {
          throw new CloudPhoneError("This Expo preview is already starting with a different port or mode.", "bad_request");
        }
        return await running.result;
      }
      const request = { root, laneId, key, appDir, sdkMajor: detection.sdkMajor, ...(args.port !== undefined ? { port: args.port } : {}) };
      const inExpoGo = async (): Promise<PreviewResult> => {
        if (mode === "expo-go" && detection.likelyNeedsDevBuild) throw new NeedsOwnBuildError("This Expo project needs its own iOS build.");
        // On a cold cache the download can outlast a phone's idle timeout.
        const app = await phone.expoGo(detection.sdkMajor).catch((error: unknown) => {
          if (error instanceof ExpoGoCacheError && ["unknown_sdk", "no_ios_client"].includes(error.code)) {
            throw new NeedsOwnBuildError("Expo Go has no iOS build for this project's SDK.");
          }
          throw error;
        });
        checkPending();
        return open(request, { route: "expo-go", app }, phone, checkPending);
      };
      const inOwnBuild = async (): Promise<PreviewResult> => {
        await assertTakesDevClient(root, appDir, detection);
        const build = await phone.buildDevClient(appDir, checkPending);
        checkPending();
        return open(request, { route: "dev-build", build }, phone, checkPending);
      };
      const result = (async () => {
        if (mode === "build" || (mode === "auto" && detection.likelyNeedsDevBuild)) return inOwnBuild();
        try {
          return await inExpoGo();
        } catch (error) {
          if (mode !== "auto" || !(error instanceof NeedsOwnBuildError)) throw error;
          checkPending();
          return inOwnBuild();
        }
      })();
      const mine = { ...(args.port !== undefined ? { port: args.port } : {}), mode, result };
      underWay.set(key, mine);
      try {
        return await result;
      } finally {
        if (underWay.get(key) === mine) underWay.delete(key);
        // After the build: files that appear in the project while it is packed would leave the build with no name to find it by.
        void syncExpoProjectSkills(root, { logger }).catch(() => logger.warn("expo.skills_sync_failed", { root }));
      }
    } finally {
      pending.delete(pendingRequest);
    }
  }

  async function stop(scope?: Partial<PreviewScope> & { all?: boolean }) {
    const wanted = scope?.all ? undefined : scope;
    let cancelled = 0;
    for (const request of pending) {
      if (!matching(request, wanted)) continue;
      pending.delete(request);
      cancelled += 1;
    }
    const entries = [...previews.values()].filter((entry) => matching(entry, wanted));
    const stopped = entries.map((entry) => describe(entry, metro.get(entry.key)));
    const stopping = [...closing].filter(([entry]) => matching(entry, wanted)).map(([, cleanup]) => cleanup);
    await Promise.all([...stopping, ...entries.map(close)]);
    return { stopped, cancelled };
  }

  return {
    preview,
    status: (scope?: Partial<PreviewScope>) => {
      const matched = [...previews.values()].filter((entry) => matching(entry, scope));
      const idleSeconds = matched.reduce((max, entry) => Math.max(max, entry.tunnel.idleSeconds?.() ?? CLOUD_PHONE_IDLE_SECONDS), CLOUD_PHONE_IDLE_SECONDS);
      return {
        servers: matched.map((entry) => describe(entry, metro.get(entry.key))),
        idleSeconds,
      };
    },
    stop,
    dispose: async () => {
      disposed = true;
      await stop();
      await metro.dispose();
    },
  };
}
