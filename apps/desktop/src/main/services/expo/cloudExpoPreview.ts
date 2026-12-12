import path from "node:path";
import { CLOUD_PHONE_IDLE_SECONDS } from "../../../shared/cloudPhone";
import { CloudPhoneError } from "../adeCloud/cloudPhoneDriver";
import type { CloudPhoneTunnelStatus } from "../adeCloud/cloudPhoneNomacTunnel";
import type { Logger } from "../logging/logger";
import { pathKey } from "../shared/pathCompare";
import { ensureExpoGoIosApp, ExpoGoCacheError, type ExpoGoIosApp } from "./expoGoCache";
import { createExpoMetroService, getFreePort, resolveExpoCliScript, type ExpoMetroServer } from "./expoMetroService";
import { resolveExpoAppDir } from "./expoPreviewService";
import { detectExpoProject } from "./expoProjectDetect";
import { syncExpoProjectSkills } from "./expoProjectSkills";

export type CloudExpoPreviewArgs = {
  root: string;
  path?: string;
  laneId?: string | null;
  mode?: "auto" | "expo-go" | "build";
  port?: number;
};

type PreviewScope = Pick<CloudExpoPreviewArgs, "root" | "laneId">;
type PreviewTunnel = {
  ready: () => Promise<number>;
  status: () => CloudPhoneTunnelStatus | undefined;
  idleSeconds?: () => number;
  launch: (app: ExpoGoIosApp, url: string, phonePort: number) => Promise<{ installSkippedSameBuild: boolean }>;
  stop: () => void;
};
type ConnectTunnel = (localPort: number, stopped: () => void) => PreviewTunnel;
type Preview = {
  key: string;
  root: string;
  laneId: string | null;
  port: number;
  tunnel: PreviewTunnel;
  abort: AbortController;
  ready?: ReturnType<typeof startPreview>;
};
type ExpoMetro = ReturnType<typeof createExpoMetroService>;

const previewStopped = () => new CloudPhoneError("The cloud Expo preview stopped. Run daex expo preview again.", "phone_stopped");

function needsBuild(root: string, appDir: string, reason: string): CloudPhoneError {
  const relative = path.relative(root, appDir);
  const app = relative ? ` --path ${JSON.stringify(relative)}` : "";
  return new CloudPhoneError(`${reason} Run daex apple launch --machine cloud --configuration Release${app} to compile and run this app on a supported plan.`, "expo_needs_build");
}

async function startPreview(
  metro: ExpoMetro, entry: Preview, appDir: string, app: ExpoGoIosApp, check: () => void,
) {
  const phonePort = await entry.tunnel.ready();
  check();
  const url = `http://127.0.0.1:${phonePort}`;
  const server = await metro.start({
    key: entry.key,
    projectDir: appDir,
    port: entry.port,
    packagerProxyUrl: url,
    env: { REACT_NATIVE_PACKAGER_HOSTNAME: "127.0.0.1" },
    signal: entry.abort.signal,
  });
  check();
  if (!server.open.supportsExpoGo) {
    throw needsBuild(entry.root, appDir, "Metro reports that this project needs its own iOS build.");
  }

  const expoUrl = server.open.url ? URL.parse(server.open.url) : null;
  const openedUrl = expoUrl?.protocol === "exp:" && expoUrl.host === `127.0.0.1:${phonePort}`
    ? expoUrl.href
    : `exp://127.0.0.1:${phonePort}`;
  const launched = await entry.tunnel.launch(app, openedUrl, phonePort);
  check();
  if (!metro.get(entry.key)) throw new CloudPhoneError("Metro stopped before Expo Go finished opening. Run daex expo preview again.", "expo_metro_stopped");
  return {
    route: "expo-go" as const,
    projectDir: appDir,
    sdkMajor: app.sdkMajor,
    bundleId: app.bundleIdentifier,
    expoGoVersion: app.clientVersion,
    ...launched,
    openedUrl,
    phonePort,
    idleSeconds: entry.tunnel.idleSeconds?.() ?? CLOUD_PHONE_IDLE_SECONDS,
    metro: { port: server.port, pid: server.pid, url: server.localUrl, reused: server.reused, nodeVersion: server.node.version },
  };
}

export function createCloudExpoPreview(logger: Logger) {
  const metro = createExpoMetroService({ logger });
  const previews = new Map<string, Preview>();
  const closing = new Map<Preview, Promise<void>>();
  // A stop may land while auto-detection or local port selection is still pending.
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
      port: entry.port,
      pid: server?.pid ?? null,
      phonePort,
      state: status?.state ?? "connecting",
      // A relay can come back at a new phone port. Next preview replaces Metro's advertised URL and opens the app there.
      needsPreview: Boolean(server && packagerUrl !== server.packagerProxyUrl),
    };
  }

  async function preview(args: CloudExpoPreviewArgs, connect: ConnectTunnel) {
    if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535)) {
      throw new CloudPhoneError("The Metro port must be an integer from 1 to 65535.", "bad_request");
    }
    const root = path.resolve(args.root);
    const laneId = args.laneId ?? null;
    const request = { root, laneId };
    const checkPending = () => { if (disposed || !pending.has(request)) throw previewStopped(); };
    pending.add(request);
    try {
      const appDir = await resolveExpoAppDir(root, args.path);
      const detection = await detectExpoProject(appDir);
      if (args.mode === "build" || detection.likelyNeedsDevBuild) {
        throw needsBuild(root, appDir, "This Expo project needs its own iOS build.");
      }
      if (!resolveExpoCliScript(appDir)) {
        throw new CloudPhoneError(`Expo's dependencies are missing in ${appDir}. Install the project's dependencies and run daex expo preview again.`, "expo_deps_missing");
      }
      // On a cold cache the download can outlast a phone's idle timeout.
      const app = await ensureExpoGoIosApp(detection.sdkMajor, { logger }).catch((error: unknown) => {
        if (error instanceof ExpoGoCacheError && ["unknown_sdk", "no_ios_client"].includes(error.code)) {
          throw needsBuild(root, appDir, "Expo Go has no iOS build for this project's SDK.");
        }
        throw error;
      });
      checkPending();
      const key = JSON.stringify([laneId, pathKey(appDir)]);
      const port = args.port ?? previews.get(key)?.port ?? await getFreePort();
      checkPending();
      let entry = previews.get(key);
      if (entry?.ready) {
        if (args.port !== undefined && entry.port !== port) throw new CloudPhoneError("This Expo preview is already starting on a different local port.", "bad_request");
        return await entry.ready;
      }
      if (entry && entry.port !== port) {
        await close(entry);
        checkPending();
        if (previews.has(key)) throw new CloudPhoneError("This Expo preview is already starting.", "bad_request");
        entry = undefined;
      }
      if (!entry) {
        const tunnel = connect(port, () => {
          if (entry) void close(entry).catch(() => logger.warn("expo.cloud_metro_stop_failed"));
        });
        entry = { key, root, laneId, port, tunnel, abort: new AbortController() };
        previews.set(key, entry);
      }
      const active = entry;
      const check = () => active.abort.signal.throwIfAborted();
      const previous = metro.get(key);
      const running = startPreview(metro, active, appDir, app, check);
      active.ready = running;
      void syncExpoProjectSkills(root, { logger }).catch(() => logger.warn("expo.skills_sync_failed", { root }));
      try {
        const result = await running;
        const started = metro.get(key);
        logger.info("expo.preview_ready", {
          route: result.route,
          target: "cloud",
          reused: result.metro.reused,
          installSkippedSameBuild: result.installSkippedSameBuild,
          sdkMajor: result.sdkMajor,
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
    } finally {
      pending.delete(request);
    }
  }

  async function stop(scope?: Partial<PreviewScope> & { all?: boolean }) {
    const wanted = scope?.all ? undefined : scope;
    for (const request of pending) {
      if (matching(request, wanted)) pending.delete(request);
    }
    const entries = [...previews.values()].filter((entry) => matching(entry, wanted));
    const stopped = entries.map((entry) => describe(entry, metro.get(entry.key)));
    const stopping = [...closing].filter(([entry]) => matching(entry, wanted)).map(([, cleanup]) => cleanup);
    await Promise.all([...stopping, ...entries.map(close)]);
    return { stopped };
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
