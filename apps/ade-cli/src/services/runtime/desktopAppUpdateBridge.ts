import { execFile, spawn } from "node:child_process";
import { resolveTrustedWindowsTool } from "../../lib/trustedWindowsTools";
import { electronMacAppBundlePath } from "../../serviceManager/brainExecutable";
import { JsonRpcClient, JsonRpcResponseError, RpcRequestTimeoutError } from "../../lib/jsonRpcClient";
import { captureProblem } from "../../../../desktop/src/shared/sentry/capture";
import type { UpdateRequestedBy } from "../../../../desktop/src/shared/types/remoteRuntime";
import type { UpdateTrack } from "../../../../desktop/src/shared/updateTrack";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { guiAppLaunchEnv } from "../../../../desktop/src/main/services/shared/hostRuntimeEnv";

/**
 * "Update & restart" for a machine whose ADE desktop app is open.
 *
 * On such a machine the brain is the app's: launchd (or the Windows per-user
 * service) runs it out of `/Applications/ADE.app` / the installed app, and the
 * app re-registers that service whenever it sees the brain go missing. So
 * updating the standalone runtime under `~/.ade` and restarting the service
 * does not stick -- the open app puts its own, older brain straight back
 * (2026-10-05, Mac Studio: clobbered 10 ms after the updater finished). The
 * only update that lands there is the app's own: swap the app, and its
 * post-update transaction restarts the brain on the new build.
 *
 * So the brain asks the app, over the desktop bridge it already uses for the
 * built-in browser, to install its update. The app answers at once and quits
 * to install a moment later, after this brain has replied to whoever asked.
 */

export const DESKTOP_APP_UPDATE_BRIDGE_PREFIX = "app_update.";
export const DESKTOP_APP_UPDATE_INSTALL_METHOD = `${DESKTOP_APP_UPDATE_BRIDGE_PREFIX}install`;
/**
 * Move this machine's app to the other update track, asked from another
 * machine: the app's own guarded switch (Settings › About), then the install
 * of that track's build, answered like `install`.
 */
export const DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD = `${DESKTOP_APP_UPDATE_BRIDGE_PREFIX}switchTrack`;
/** The app's updater snapshot (`AutoUpdateSnapshot`), read for `daex update status`. */
export const DESKTOP_APP_UPDATE_STATUS_METHOD = `${DESKTOP_APP_UPDATE_BRIDGE_PREFIX}status`;

/** A status read is a local hop; a machine with no app open answers at once. */
const STATUS_CONNECT_TIMEOUT_MS = 1_500;
const STATUS_REQUEST_TIMEOUT_MS = 5_000;

/**
 * What this machine's open app says about its updater. `none`: no app answers
 * (an expected outcome, not an error). `unavailable`: an app answers but gives
 * no snapshot (an older app, or a build with no updater of its own).
 */
export type DesktopAppUpdateStatusRead =
  | { state: "none" }
  | { state: "unavailable" }
  | { state: "ok"; snapshot: Record<string, unknown> };

/** This machine's open app's updater state: downloading, ready, the last install that did not land. */
export async function readDesktopAppUpdateStatus(args: { socketPath: string }): Promise<DesktopAppUpdateStatusRead> {
  let client: JsonRpcClient | null = null;
  try {
    try {
      client = await connectWithin(args.socketPath, STATUS_CONNECT_TIMEOUT_MS);
    } catch (error) {
      // No socket, or nobody on it: no app. A socket that does not accept in
      // time has an app behind it that did not answer.
      return { state: error instanceof BridgeConnectTimeout ? "unavailable" : "none" };
    }
    const raw = await client.request(DESKTOP_APP_UPDATE_STATUS_METHOD, {}, { timeoutMs: STATUS_REQUEST_TIMEOUT_MS });
    // An app with no updater answers null, which the wire turns into `{}`.
    const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    return record && typeof record.status === "string" && typeof record.currentVersion === "string"
      ? { state: "ok", snapshot: record }
      : { state: "unavailable" };
  } catch {
    return { state: "unavailable" };
  } finally {
    try {
      client?.close();
    } catch {
      // ignore close failures
    }
  }
}

class BridgeConnectTimeout extends Error {}

/**
 * Connects within `ms`. A connection that arrives after the time-out is
 * closed, so it never holds the process open.
 */
async function connectWithin(socketPath: string, ms: number): Promise<JsonRpcClient> {
  const pending = JsonRpcClient.connect(socketPath);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BridgeConnectTimeout(`Timed out reaching the ${BRAND.NAME} desktop app.`)), ms);
      }),
    ]);
  } catch (error) {
    if (error instanceof BridgeConnectTimeout) {
      void pending.then((late) => late.close(), () => undefined);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type DesktopAppTrackSwitchRequest = {
  track: UpdateTrack;
  requestedBy?: UpdateRequestedBy | null;
};

export type DesktopAppUpdateInstallRequest = {
  /** What the asking client believes is newest. Null means "whatever is latest". */
  targetVersion: string | null;
  /**
   * Who asked the brain for the update, sanitized. Absent from an older
   * brain; an older app ignores it.
   */
  requestedBy?: UpdateRequestedBy | null;
};

export type DesktopAppUpdateInstallOutcome =
  /** The update is downloaded; the app quits to install it in a moment. */
  | "installing"
  /** The update is downloading; the app installs it when the download finishes. */
  | "downloading"
  /** The app already runs the target (or newer). Nothing to install. */
  | "already_current"
  /** The app's own release feed has nothing newer. */
  | "no_update"
  /** This app cannot update itself (a development or channel build). */
  | "unsupported"
  /** The app tried and could not: the message says which step. */
  | "failed";

export type DesktopAppUpdateInstallResult = {
  outcome: DesktopAppUpdateInstallOutcome;
  /** The app's own version. */
  currentVersion: string | null;
  /** The version being installed (or found), when there is one. */
  version: string | null;
  /** One plain line for the person who pressed the button. */
  message: string;
};

export type DesktopAppUpdateBridgeLogger = {
  warn(event: string, meta?: Record<string, unknown>): void;
};

export type DesktopAppUpdateRouting =
  /**
   * No desktop app took the request: the caller updates the standalone
   * runtime. `refused`: an app answered but turned the method down (one that
   * predates it), as opposed to no app being reachable.
   */
  | { attached: false; detail: string; refused?: boolean }
  | { attached: true; result: DesktopAppUpdateInstallResult; unresponsiveBridge?: boolean };

const CONNECT_TIMEOUT_MS = 3_000;
/**
 * The app may run a feed check before answering, so this is a network round
 * trip plus the bridge hop -- well short of the remote caller's own timeout.
 */
const INSTALL_REQUEST_TIMEOUT_MS = 90_000;

const OUTCOMES = new Set<DesktopAppUpdateInstallOutcome>([
  "installing",
  "downloading",
  "already_current",
  "no_update",
  "unsupported",
  "failed",
]);

function readResult(value: unknown): DesktopAppUpdateInstallResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const outcome = record.outcome;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome as DesktopAppUpdateInstallOutcome)) return null;
  const text = (field: unknown): string | null =>
    typeof field === "string" && field.trim() ? field.trim() : null;
  return {
    outcome: outcome as DesktopAppUpdateInstallOutcome,
    currentVersion: text(record.currentVersion),
    version: text(record.version),
    message: text(record.message) ?? "",
  };
}

/**
 * Ask this machine's desktop app to install its update.
 *
 * A missing socket is `attached: false`. A credential refusal from an older
 * app is different: the app owns the machine's brain and the caller must not
 * fall back to a standalone runtime that the app can immediately overwrite.
 */
export async function requestDesktopAppUpdate(args: {
  socketPath: string;
  targetVersion: string | null;
  requestedBy?: UpdateRequestedBy | null;
  connectTimeoutMs?: number;
  livenessTimeoutMs?: number;
  requestTimeoutMs?: number;
  logger?: DesktopAppUpdateBridgeLogger | null;
}): Promise<DesktopAppUpdateRouting> {
  return await requestDesktopApp({
    socketPath: args.socketPath,
    method: DESKTOP_APP_UPDATE_INSTALL_METHOD,
    params: { targetVersion: args.targetVersion, ...(args.requestedBy ? { requestedBy: args.requestedBy } : {}) },
    connectTimeoutMs: args.connectTimeoutMs,
    livenessTimeoutMs: args.livenessTimeoutMs,
    requestTimeoutMs: args.requestTimeoutMs,
    logger: args.logger,
  });
}

/**
 * Ask this machine's desktop app to switch to `track` and install that
 * track's build. An app that answers but predates the switch method is
 * attached and refuses: the brain must not switch the track under an open
 * app, which would put its own build back.
 */
export async function requestDesktopAppTrackSwitch(args: {
  socketPath: string;
  track: UpdateTrack;
  requestedBy?: UpdateRequestedBy | null;
  connectTimeoutMs?: number;
  livenessTimeoutMs?: number;
  requestTimeoutMs?: number;
  logger?: DesktopAppUpdateBridgeLogger | null;
}): Promise<DesktopAppUpdateRouting> {
  const routing = await requestDesktopApp({
    socketPath: args.socketPath,
    method: DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD,
    params: { track: args.track, ...(args.requestedBy ? { requestedBy: args.requestedBy } : {}) },
    connectTimeoutMs: args.connectTimeoutMs,
    livenessTimeoutMs: args.livenessTimeoutMs,
    requestTimeoutMs: args.requestTimeoutMs,
    logger: args.logger,
  });
  if (routing.attached || !routing.refused) return routing;
  return {
    attached: true,
    result: {
      outcome: "failed",
      currentVersion: null,
      version: null,
      message: `The ${BRAND.NAME} app on this computer could not answer the track switch. Update it, then switch again.`,
    },
  };
}

function reportUnresponsiveDesktopBridge(args: {
  method: string;
  livenessTimeoutMs: number;
  elapsedMs: number;
  logger?: DesktopAppUpdateBridgeLogger | null;
}): void {
  args.logger?.warn("brain.desktop_bridge_unresponsive", {
    method: args.method,
    probeMethod: DESKTOP_APP_UPDATE_STATUS_METHOD,
    livenessTimeoutMs: args.livenessTimeoutMs,
    elapsedMs: args.elapsedMs,
    platform: process.platform,
  });
  captureProblem("Desktop bridge accepted connection but did not answer update liveness probe", {
    level: "warning",
    fingerprint: ["desktop_bridge_unresponsive_on_remote_update"],
    tags: {
      area: "remote_update",
      method: args.method,
      platform: process.platform,
    },
    extra: {
      probeMethod: DESKTOP_APP_UPDATE_STATUS_METHOD,
      livenessTimeoutMs: args.livenessTimeoutMs,
      elapsedMs: args.elapsedMs,
    },
  });
}

async function requestDesktopApp(args: {
  socketPath: string;
  method: string;
  params: Record<string, unknown>;
  connectTimeoutMs?: number;
  livenessTimeoutMs?: number;
  requestTimeoutMs?: number;
  logger?: DesktopAppUpdateBridgeLogger | null;
  reportUnresponsive?: boolean;
}): Promise<DesktopAppUpdateRouting> {
  let client: JsonRpcClient | null = null;
  try {
    try {
      client = await connectWithin(args.socketPath, args.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    } catch (error) {
      return {
        attached: false,
        detail: `The ${BRAND.NAME} desktop app is not reachable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // Pre-flight liveness probe: the OS kernel can accept `connect()` into the
    // bridge socket's listen backlog even when the Electron main event loop is
    // wedged (e.g. macOS App Nap). Probing `app_update.status` fails fast
    // instead of hanging up to 90 s on `app_update.install`. Any JSON-RPC error
    // reply (such as `methodNotFound` on an older app or a build with no
    // updater) proves the bridge IS alive, so proceed normally.
    const livenessTimeoutMs = args.livenessTimeoutMs ?? STATUS_REQUEST_TIMEOUT_MS;
    const probeStartedAt = Date.now();
    try {
      await client.request(DESKTOP_APP_UPDATE_STATUS_METHOD, {}, { timeoutMs: livenessTimeoutMs });
    } catch (error) {
      if (error instanceof JsonRpcResponseError) {
        // Bridge answered — it is alive and responsive; continue to the actual method.
      } else if (error instanceof RpcRequestTimeoutError) {
        const elapsedMs = Math.max(0, Date.now() - probeStartedAt);
        if (args.reportUnresponsive !== false) {
          reportUnresponsiveDesktopBridge({
            method: args.method,
            livenessTimeoutMs,
            elapsedMs,
            logger: args.logger,
          });
        }
        return {
          attached: true,
          unresponsiveBridge: true,
          result: {
            outcome: "failed",
            currentVersion: null,
            version: null,
            message: `The ${BRAND.NAME} app on this computer is open but stopped responding to its local bridge; restart ${BRAND.NAME} on that computer and try again.`,
          },
        };
      } else {
        return {
          attached: true,
          result: {
            outcome: "failed",
            currentVersion: null,
            version: null,
            message: `The ${BRAND.NAME} app on this machine did not answer: ${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
    }
    let raw: unknown;
    try {
      raw = await client.request(
        args.method,
        args.params,
        { timeoutMs: args.requestTimeoutMs ?? INSTALL_REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      // A credential refusal means an app answered but predates the
      // credential-free method. Treat it as attached and incompatible:
      // falling back would let the open older app restore its own brain over
      // the standalone update we just installed. Other protocol errors (such
      // as this app having no updater to offer) remain a safe fallback.
      if (error instanceof JsonRpcResponseError && /authentication failed/i.test(error.message)) {
        return {
          attached: true,
          result: {
            outcome: "failed",
            currentVersion: null,
            version: null,
            message: `The ${BRAND.NAME} desktop app declined the request: ${error.message}`,
          },
        };
      }
      if (error instanceof JsonRpcResponseError) {
        return { attached: false, refused: true, detail: `The ${BRAND.NAME} desktop app declined the request: ${error.message}` };
      }
      return {
        attached: true,
        result: {
          outcome: "failed",
          currentVersion: null,
          version: null,
          message: `The ${BRAND.NAME} app on this machine did not answer: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    const result = readResult(raw);
    if (!result) {
      return { attached: false, refused: true, detail: `The ${BRAND.NAME} desktop app sent an answer this brain does not understand.` };
    }
    return { attached: true, result };
  } finally {
    if (client) {
      try {
        client.close();
      } catch {
        // ignore close failures
      }
    }
  }
}

/**
 * The installed ADE app this brain runs from, when the brain is the app's own:
 * launchd runs `/Applications/ADE.app/Contents/MacOS/ADE … cli.cjs serve`
 * or the app's helper or brain copy (the bundle is returned), and the Windows per-user service runs
 * `ADE.exe …\\ade-cli\\cli.cjs serve` as Node (the exe is returned). Null for
 * the standalone runtime (`ade` / `ade.exe`, which is not Electron), a
 * development brain (node, or the bare Electron under `node_modules`, which
 * would open as an empty Electron app), and other platforms.
 */
export function hostAppPath(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  electronVersion: string | undefined = process.versions.electron,
): string | null {
  if (/[\\/]node_modules[\\/]/.test(execPath)) return null;
  // A brain on the app's helper or brain copy (the brain-executable switch)
  // belongs to the app around it, never to the nested `ADE Helper.app`.
  if (platform === "darwin") return electronMacAppBundlePath(execPath);
  if (platform === "win32") return electronVersion && /\.exe$/i.test(execPath) ? execPath : null;
  return null;
}

/** How long a closed app gets to open and answer on the bridge. */
const CLOSED_APP_ANSWER_WAIT_MS = 60_000;
const CLOSED_APP_POLL_MS = 2_000;

/**
 * Opens the installed app from this brain. The brain is that same executable
 * run as Node (`ELECTRON_RUN_AS_NODE=1`, with `NODE_PATH` into the app's asar
 * and its own compile cache), and every launcher below hands the app this
 * process's environment: macOS `open` included ("opened applications inherit
 * environment variables"). Left in, the app boots as plain Node and exits 0
 * at once without a window or a desktop bridge (Mac Studio, 2026-12-13: a
 * remote update to a closed app timed out after 60 s with nothing opened).
 */
export function openApp(appPath: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const env = guiAppLaunchEnv({ ...process.env });
  if (platform === "win32") {
    return new Promise((resolve, reject) => {
      // Through `cmd /c start`, which exits at once: the app is then nobody's
      // child, so a later `taskkill /T` of this brain's tree (watchdog
      // recovery) cannot take the open app and its unsaved work with it.
      const child = spawn(resolveTrustedWindowsTool("cmd"), ["/d", "/c", "start", "", appPath], {
        stdio: "ignore",
        windowsHide: true,
        env,
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`start exited with ${code}`));
      });
    });
  }
  if (platform === "linux") {
    return new Promise((resolve, reject) => {
      // Launch the recorded AppImage directly in the user's session. Give it
      // its own process group so restarting the brain leaves the app running.
      // A brain started from the AppImage's CLI shim carries its markers: the
      // first would start another CLI, not the window.
      delete env.ADE_APPIMAGE_CLI;
      delete env.APPIMAGE;
      delete env.APPDIR;
      const child = spawn(appPath, [], { detached: true, stdio: "ignore", env });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  }
  return new Promise((resolve, reject) => {
    // `-g` keeps it behind whatever is in front on that Mac.
    execFile("/usr/bin/open", ["-g", "-a", appPath], { timeout: 15_000, env }, (error, _stdout, stderr) => {
      if (error) reject(new Error(String(stderr ?? "").trim() || error.message));
      else resolve();
    });
  });
}

/**
 * "Update & restart" for a machine whose brain is the app's own while the app
 * is closed.
 *
 * The standalone update would move the brain to `~/.ade/bin/ade`. macOS keeps
 * its privacy permissions per program, and that program has none: its first
 * read of a project on an external drive, or in Desktop, Documents or
 * Downloads, puts a permission prompt on that Mac's screen and the brain waits
 * on it with nobody there to answer (Mac Studio, 2026-10-27: offline for 33
 * minutes after "Update all machines"). So the app is opened in the background
 * and installs its own update, as it does when it is already open. When it
 * cannot be opened or never answers, the update is refused with that reason
 * instead of switching the program that runs the brain.
 *
 * Windows has no such prompt, but the same split applies: a standalone update
 * leaves the app on the old version, and the app puts its own older brain back
 * the next time it opens. So it is opened there too (in front: Windows has no
 * background launch), and installs and restarts itself.
 */
export async function requestUpdateThroughClosedApp(args: {
  appPath: string;
  socketPath: string;
  targetVersion: string | null;
  requestedBy?: UpdateRequestedBy | null;
  logger?: DesktopAppUpdateBridgeLogger | null;
}): Promise<DesktopAppUpdateRouting> {
  return await requestThroughClosedApp(
    args.appPath,
    (connectTimeoutMs) => requestDesktopApp({
      socketPath: args.socketPath,
      method: DESKTOP_APP_UPDATE_INSTALL_METHOD,
      params: { targetVersion: args.targetVersion, ...(args.requestedBy ? { requestedBy: args.requestedBy } : {}) },
      connectTimeoutMs,
      reportUnresponsive: false,
    }),
    { method: DESKTOP_APP_UPDATE_INSTALL_METHOD, logger: args.logger },
  );
}

export async function requestTrackSwitchThroughClosedApp(args: {
  appPath: string;
  socketPath: string;
  track: UpdateTrack;
  requestedBy?: UpdateRequestedBy | null;
  logger?: DesktopAppUpdateBridgeLogger | null;
}): Promise<DesktopAppUpdateRouting> {
  return await requestThroughClosedApp(
    args.appPath,
    async (connectTimeoutMs) => {
      const routing = await requestDesktopApp({
        socketPath: args.socketPath,
        method: DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD,
        params: { track: args.track, ...(args.requestedBy ? { requestedBy: args.requestedBy } : {}) },
        connectTimeoutMs,
        reportUnresponsive: false,
      });
      if (routing.attached || !routing.refused) return routing;
      return {
        attached: true,
        result: {
          outcome: "failed",
          currentVersion: null,
          version: null,
          message: `The ${BRAND.NAME} app on this computer could not answer the track switch. Update it, then switch again.`,
        },
      };
    },
    { method: DESKTOP_APP_UPDATE_SWITCH_TRACK_METHOD, logger: args.logger },
  );
}

async function requestThroughClosedApp(
  appPath: string,
  request: (connectTimeoutMs: number) => Promise<DesktopAppUpdateRouting>,
  reportContext?: { method: string; logger?: DesktopAppUpdateBridgeLogger | null },
): Promise<DesktopAppUpdateRouting> {
  const refuse = (detail: string, unresponsiveBridge = false): DesktopAppUpdateRouting => ({
    attached: true,
    ...(unresponsiveBridge ? { unresponsiveBridge: true } : {}),
    result: {
      outcome: "failed",
      currentVersion: null,
      version: null,
      message: `${BRAND.NAME} is closed on this computer and could not be opened to update itself (${detail}). Open ${BRAND.NAME} there, then update again.`,
    },
  });
  try {
    await openApp(appPath);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const startedAt = Date.now();
  const deadline = startedAt + CLOSED_APP_ANSWER_WAIT_MS;
  let detail = "it did not answer";
  let sawUnresponsiveBridge = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CLOSED_APP_POLL_MS));
    const routing = await request(CLOSED_APP_POLL_MS);
    if (routing.attached) {
      // During a cold launch, the desktop bridge socket can start listening
      // before the main loop is ready to answer `app_update.status`. Keep
      // polling until the deadline rather than aborting on the first 5 s probe.
      if (routing.unresponsiveBridge) {
        detail = routing.result.message;
        sawUnresponsiveBridge = true;
        continue;
      }
      // "unsupported" would send the caller to the standalone update, the very
      // switch this route exists to avoid.
      return routing.result.outcome === "unsupported"
        ? refuse(routing.result.message || `this ${BRAND.NAME} build cannot update itself`)
        : routing;
    }
    detail = routing.detail;
  }
  if (sawUnresponsiveBridge && reportContext) {
    reportUnresponsiveDesktopBridge({
      method: reportContext.method,
      livenessTimeoutMs: STATUS_REQUEST_TIMEOUT_MS,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      logger: reportContext.logger,
    });
  }
  return refuse(`${detail} within ${CLOSED_APP_ANSWER_WAIT_MS / 1000} seconds`, sawUnresponsiveBridge);
}
