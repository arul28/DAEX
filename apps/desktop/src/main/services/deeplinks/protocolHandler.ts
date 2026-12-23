import { execFile, type ExecFileException } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow } from "electron";
import { BRAND } from "../../../shared/brand";
import { focusedProjectWindow, liveProjectWindows } from "../../projectWindows";
import { pathsEqual } from "../shared/pathCompare";
import { windowsRegCommand } from "../shared/processExecution";

import {
  ADE_BETA_DEEPLINK_SCHEMES,
  ADE_DEEPLINK_HTTPS_PATH,
  deeplinkToNavigationTarget,
  hasAcceptedAdeDeeplinkScheme,
  isAdeDeeplinkHttpsHost,
  parseDeeplink,
} from "../../../shared/deeplinks";
import { ADE_DEEPLINK_SCHEME_SOURCE, ADE_DEEPLINK_SCHEMES } from "../../../shared/deeplinkSchemes";
import { IPC } from "../../../shared/ipc";
import type {
  AppNavigationFailure,
  AppNavigationRequest,
  AppNavigationTarget,
} from "../../../shared/types";

export type DeeplinkDispatchTarget = AppNavigationTarget;

export type DeeplinkDispatcher = (
  request: AppNavigationRequest,
) => Promise<void> | void;

export function isAdeDeeplinkArg(arg: unknown): arg is string {
  if (typeof arg !== "string") return false;
  if (hasAcceptedAdeDeeplinkScheme(arg)) return true;
  try {
    const url = new URL(arg);
    return url.protocol === "https:"
      && isAdeDeeplinkHttpsHost(url.hostname)
      && url.pathname === ADE_DEEPLINK_HTTPS_PATH;
  } catch {
    return false;
  }
}

const WINDOWS_REG_QUERY_TIMEOUT_MS = 1_500;
const WINDOWS_DAEX_HANDLER_KEYS = [
  String.raw`HKCU\Software\Classes\daex\shell\open\command`,
  String.raw`HKCR\daex\shell\open\command`,
] as const;
const LINUX_STABLE_DESKTOP_ENTRIES = [
  "daex.desktop",
  "ade.desktop",
  "ade-desktop.desktop",
  "com.ade.desktop.desktop",
] as const;

/** Parses the executable path out of `reg.exe query <key> /ve` output. */
export function extractWindowsHandlerExecutable(regOutput: string): string | null {
  const match = /REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(regOutput);
  const command = match?.[1]?.trim() ?? "";
  if (!command) return null;
  if (command.startsWith("\"")) {
    const endQuote = command.indexOf("\"", 1);
    const quoted = endQuote > 1 ? command.slice(1, endQuote).trim() : "";
    return quoted || null;
  }
  const exeMatch = /^(.+?\.exe)(?:\s|$)/i.exec(command);
  if (exeMatch?.[1]) return exeMatch[1].trim();
  const firstToken = command.split(/\s+/, 1)[0]?.trim() ?? "";
  return firstToken || null;
}

function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  if (!value.includes("%")) return value;
  const envLookup = new Map<string, string>();
  for (const [key, entry] of Object.entries(env)) {
    if (typeof entry === "string") envLookup.set(key.toLowerCase(), entry);
  }
  return value.replace(/%([^%]+)%/g, (whole, name: string) => envLookup.get(name.toLowerCase()) ?? whole);
}

function isWindowsBetaOrSelfExecutable(candidate: string, currentExecPath: string): boolean {
  if (currentExecPath && pathsEqual(candidate, currentExecPath, "win32")) return true;
  const normalized = candidate.replace(/\\/g, "/").toLowerCase();
  return /(?:^|\/)(?:ade|daex)[\s_-]*beta(?:\/|\.exe|$)/i.test(normalized);
}

export type WindowsRegistryQueryResult =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

async function queryWindowsRegistryDefaultValue(keyPath: string): Promise<WindowsRegistryQueryResult> {
  let regExe: string;
  try {
    regExe = windowsRegCommand();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return new Promise((resolve) => {
    try {
      execFile(
        regExe,
        ["query", keyPath, "/ve"],
        { encoding: "utf8", windowsHide: true, timeout: WINDOWS_REG_QUERY_TIMEOUT_MS },
        (error, stdout) => {
          if (error) {
            const execError: ExecFileException & { code?: number | string | null } = error;
            // `reg.exe` exits with numeric status 1 (without being killed/signaled) when the key or value is absent.
            if (execError.code === 1 && !execError.killed && !execError.signal) {
              resolve({ ok: true, value: null });
              return;
            }
            const reason = execError.killed || execError.signal
              ? `reg_killed:${execError.signal ?? "timeout"}`
              : `reg_failed:${String(execError.code ?? execError.message)}`;
            resolve({ ok: false, error: reason });
            return;
          }
          resolve({ ok: true, value: typeof stdout === "string" ? stdout : null });
        },
      );
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

function macAppBundleFromExecPath(execPath: string): string | null {
  const marker = ".app/";
  const idx = execPath.toLowerCase().indexOf(marker);
  return idx > 0 ? execPath.slice(0, idx + 4) : null;
}

function isMacBetaOrAlphaAppName(appName: string): boolean {
  return /(?:^|[^a-z0-9])(?:beta|alpha)(?:[^a-z0-9]|$)/i.test(appName);
}

export type StableProtocolHandlerDeps = {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  currentExecPath?: string;
  pathExists?: (filePath: string) => Promise<boolean> | boolean;
  queryWindowsRegistry?: (
    keyPath: string,
  ) => Promise<string | null | WindowsRegistryQueryResult> | string | null | WindowsRegistryQueryResult;
  getApplicationNameForProtocol?: (url: string) => string;
  log?: (event: string, fields: Record<string, unknown>) => void;
};

/**
 * Asynchronously checks whether a separate Stable DAEX install owns `daex://`
 * on this machine. Used by packaged Beta installs after startup so Beta can
 * also claim `daex://` and `ade://` when Stable is absent (or its handler is
 * stale / already Beta) without blocking startup or fighting an active Stable
 * install.
 */
export async function hasStableProtocolHandler(deps: StableProtocolHandlerDeps = {}): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const currentExecPath = deps.currentExecPath ?? process.execPath;
  const log = deps.log ?? (() => {});
  const pathExists = deps.pathExists ?? (async (filePath: string) => {
    try {
      await fs.promises.access(filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        log("deeplink.stable_check_failed", {
          platform,
          path: filePath,
          error: code ?? (error instanceof Error ? error.message : String(error)),
        });
      }
      return false;
    }
  });

  if (platform === "win32") {
    const query = deps.queryWindowsRegistry ?? queryWindowsRegistryDefaultValue;
    for (let index = 0; index < WINDOWS_DAEX_HANDLER_KEYS.length; index += 1) {
      const keyPath = WINDOWS_DAEX_HANDLER_KEYS[index]!;
      let rawResult: string | null | WindowsRegistryQueryResult;
      try {
        rawResult = await query(keyPath);
      } catch (error) {
        log("deeplink.stable_check_failed", {
          platform: "win32",
          key: keyPath,
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
      let output: string | null;
      if (rawResult !== null && typeof rawResult === "object") {
        if (!rawResult.ok) {
          log("deeplink.stable_check_failed", {
            platform: "win32",
            key: keyPath,
            error: rawResult.error,
          });
          // Fail safe: on transient reg.exe/resolution failures, assume Stable may be present.
          return true;
        }
        output = rawResult.value;
      } else {
        output = rawResult;
      }
      if (!output) continue;
      const rawExe = extractWindowsHandlerExecutable(output);
      if (!rawExe) continue;
      const exe = expandWindowsEnvVars(rawExe, env);
      if (!(await pathExists(exe))) continue;
      if (isWindowsBetaOrSelfExecutable(exe, currentExecPath)) {
        // HKCU already points to Beta (or this executable), so Stable does not own it.
        if (index === 0) return false;
        continue;
      }
      return true;
    }
    return false;
  }

  const homeDir = deps.homeDir ?? os.homedir();
  if (platform === "darwin") {
    const runningBundle = currentExecPath ? macAppBundleFromExecPath(currentExecPath) : null;
    const candidates = [
      "/Applications/DAEX.app",
      "/Applications/ADE.app",
      path.join(homeDir, "Applications", "DAEX.app"),
      path.join(homeDir, "Applications", "ADE.app"),
    ];
    for (const candidate of candidates) {
      if (runningBundle && pathsEqual(candidate, runningBundle, "darwin")) continue;
      if (await pathExists(candidate)) return true;
    }
    const getProtocolApp = deps.getApplicationNameForProtocol ?? ((url: string) => {
      if (typeof app?.getApplicationNameForProtocol !== "function") return "";
      return app.getApplicationNameForProtocol(url) ?? "";
    });
    try {
      const registeredApp = getProtocolApp("daex://").trim();
      if (registeredApp && !isMacBetaOrAlphaAppName(registeredApp)) {
        return true;
      }
    } catch (error) {
      log("deeplink.stable_check_failed", {
        platform: "darwin",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }

  if (platform === "linux") {
    const dataHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, ".local", "share");
    const currentDesktop = env.CHROME_DESKTOP?.trim() || "";
    const appDirs = [
      path.join(dataHome, "applications"),
      "/usr/share/applications",
      "/usr/local/share/applications",
    ];
    for (const dir of appDirs) {
      for (const entry of LINUX_STABLE_DESKTOP_ENTRIES) {
        if (entry === currentDesktop) continue;
        const desktopPath = path.join(dir, entry);
        try {
          if (await pathExists(desktopPath)) return true;
        } catch (error) {
          log("deeplink.stable_check_failed", {
            platform: "linux",
            path: desktopPath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return false;
  }

  return false;
}

/**
 * Register ADE as the OS handler for `ade://` URLs and wire up the
 * single-instance lock so a second `open ade://...` invocation reuses the
 * already-running window rather than spawning a new one.
 *
 * Must be called BEFORE `app.whenReady()` so the OS routes the cold-start URL
 * through this process.
 */
export function registerAdeProtocolHandler(options: {
  /** Called for every successfully parsed inbound deeplink. */
  dispatch: DeeplinkDispatcher;
  /** Optional structured log hook. */
  log?: (event: string, fields: Record<string, unknown>) => void;
  /**
   * Drains {@link log} to disk. Called only on the lock-lost branch, which exits
   * this process at once, where a batched write would die with it. That
   * branch's line (`deeplink.single_instance.lock_lost`) is the record of the
   * launch.
   */
  flushLog?: () => void;
  /**
   * When true, ask the OS to make this app the default `ade://` handler. When
   * false the single-instance lock and `open-url` / `second-instance`
   * listeners are still installed so the app can dispatch deeplinks delivered
   * to it (e.g. via `duti` or a manual user binding), but it won't try to
   * claim the scheme on boot. Defaults to false — callers decide based on
   * channel.
   */
  claimAsDefault?: boolean;
  /**
   * Packaged channel (`"beta"` | `"alpha"` | null). Packaged Beta always
   * claims `daex-beta://` and `ade-beta://` immediately on startup, and checks
   * asynchronously after `app.whenReady()` whether to also claim `daex://` and
   * `ade://` when Stable does not own them on this machine.
   */
  channel?: "beta" | "alpha" | null;
  /** Test seam for Stable handler detection when `channel === "beta"`. */
  hasStableHandler?: () => Promise<boolean> | boolean;
  /**
   * Called when this process lost the single-instance lock and has no deeplink
   * to forward, just before it exits. The dev app passes one that explains why:
   * a dev app that shares a user-data folder with another dev app would
   * otherwise exit without a word.
   */
  onLockLostWithoutForward?: () => void;
  /**
   * True while an update install is pending (`pendingInstallUpdate` in the
   * global state, written just before the install quits the app). Read only
   * for the lock-lost log line; it does not change what a lock loser does.
   */
  hasPendingInstallUpdate?: () => boolean;
}): void {
  const { dispatch } = options;
  const log = options.log ?? (() => {});
  const claimAsDefault = options.claimAsDefault === true;
  const isBetaChannel = options.channel === "beta";

  const claimSchemes = (schemes: readonly string[], extraFields: Record<string, unknown> = {}) => {
    if (process.defaultApp) {
      // Dev mode: we're running as `electron <flags> <app-path> <more-flags>`.
      // To make `open ade://...` re-launch the SAME dev process we must pass
      // all original argv to the OS-spawned process, not just `argv[1]` (which
      // in practice is usually a flag like `--remote-debugging-port=9222`,
      // not the app path — so passing only that gives you the bare Electron
      // splash screen instead of ADE). Strip any deeplink URLs that may
      // already be in argv (cold-start) so they don't get re-issued.
      const respawnArgs = process.argv
        .slice(1)
        .filter((arg): arg is string => typeof arg === "string" && !isAdeDeeplinkArg(arg));
      // npm exec / the dev launcher already pass an absolute path for the
      // app entry, so pass argv through unchanged — applying path.resolve to
      // non-flag args turns flag VALUES (e.g. `YES` after
      // `-ApplePersistenceIgnoreState`) into bogus paths.
      for (const scheme of schemes) {
        app.setAsDefaultProtocolClient(
          scheme,
          process.execPath,
          respawnArgs,
        );
        log("deeplink.scheme_claimed", {
          scheme,
          mode: "dev",
          respawnArgs,
          ...extraFields,
        });
      }
    } else {
      for (const scheme of schemes) {
        app.setAsDefaultProtocolClient(scheme);
        log("deeplink.scheme_claimed", { scheme, mode: "packaged", ...extraFields });
      }
    }
  };

  // Register URL schemes. The argv variant is required on Windows/Linux so the
  // OS spawn picks up the URL on cold-start.
  // - Stable claims `ade://` & `daex://` only (never `-beta`, even if tracking
  //   the Beta update channel, so it never steals `daex-beta://` from Beta).
  // - Side-by-side Beta always claims `ade-beta://` & `daex-beta://`
  //   immediately, then checks asynchronously after `app.whenReady()` whether
  //   Stable owns `daex://` and claims `ade://` & `daex://` if not.
  // - Alpha and dev builds skip claiming by default.
  if (claimAsDefault) {
    claimSchemes(ADE_DEEPLINK_SCHEMES);
  } else if (isBetaChannel) {
    claimSchemes(ADE_BETA_DEEPLINK_SCHEMES, { channel: "beta" });
  } else {
    for (const scheme of ADE_DEEPLINK_SCHEMES) log("deeplink.scheme_skipped", { scheme });
  }

  const coldStartDeeplinkArgs = process.argv.slice(1).filter(isAdeDeeplinkArg);

  // Single-instance lock: a second invocation routes through `second-instance`
  // instead of starting a fresh Electron process. requestSingleInstanceLock()
  // hands this launch's argv (and so any deeplink) to the holder before it
  // returns false, so a loser has nothing left to do: it exits here, before any
  // boot work. That includes an update relaunch. On Windows the installer can
  // start that relaunch before the old copy has released the lock; the lock
  // loser then exits like any other. A retry that lets it boot instead is a
  // separate change that needs a real Windows update test.
  const acquired = app.requestSingleInstanceLock();
  if (!acquired) {
    const shouldForwardToLockHolder = claimAsDefault || isBetaChannel || coldStartDeeplinkArgs.length > 0;
    log("deeplink.single_instance.lock_lost", {
      claimAsDefault,
      deeplinkArgCount: coldStartDeeplinkArgs.length,
      shouldForwardToLockHolder,
      pendingInstallUpdate: options.hasPendingInstallUpdate?.() === true,
    });
    if (!shouldForwardToLockHolder) options.onLockLostWithoutForward?.();
    // app.quit() is a request, not a stop: ADE's trace has the boot's window
    // load running in a lock loser that had called it (ADE-DESKTOP-1T).
    // app.exit() is synchronous, so nothing after this line runs and no
    // window, service or bridge starts.
    options.flushLog?.();
    app.exit(0);
    return;
  }

  // Buffer URLs received before whenReady so they aren't dropped.
  const pendingUrls: string[] = [];
  let ready = false;

  const open = (url: string, source: string) => {
    handleDeeplinkUrl(url, source, dispatch, log);
    if (!parseDeeplink(url).ok && !BRING_FORWARD_LINK.test(url)) showUnreadableLinkNotice();
  };
  const consume = (url: string, source: string) => {
    if (!url) return;
    if (!ready) {
      pendingUrls.push(url);
      log("deeplink.buffered", { url: deeplinkForLog(url), source });
      return;
    }
    open(url, source);
  };

  // macOS: cold-start URL arrives via `open-url`. Hot-state URLs do too.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    consume(url, "open-url");
  });

  // Windows / Linux: second invocation passes argv. The OS spawn launches a
  // second process; the lock holder receives `second-instance` with that argv.
  app.on("second-instance", (_event, argv) => {
    // Focus an existing window first so the user sees the action visually: a
    // project window, else one already on screen (the startup recovery
    // screen). Never a hidden helper window (the quick prompt pop-up, a cloud
    // phone's offscreen view): showing it here would bypass its owner.
    const focusable = liveProjectWindows()[0]
      ?? BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.isVisible());
    if (focusable) {
      if (focusable.isMinimized()) focusable.restore();
      focusable.show();
      focusable.focus();
    }
    for (const arg of argv) {
      if (isAdeDeeplinkArg(arg)) consume(arg, "second-instance");
    }
  });

  // Pick up any URL embedded in this process's own argv (Windows cold-start).
  for (const arg of coldStartDeeplinkArgs) {
    pendingUrls.push(arg);
  }

  // Flush buffer once the app is ready. Use `whenReady()` rather than
  // `app.on('ready')` so we don't re-fire after activate.
  void app.whenReady().then(() => {
    ready = true;
    const buffered = pendingUrls.splice(0);
    for (const url of buffered) open(url, "buffered");
    if (isBetaChannel) {
      void Promise.resolve()
        .then(() => (options.hasStableHandler ?? (() => hasStableProtocolHandler({ log })))())
        .then((stablePresent) => {
          if (!stablePresent) {
            claimSchemes(ADE_DEEPLINK_SCHEMES, { channel: "beta", fallback: true });
          } else {
            for (const scheme of ADE_DEEPLINK_SCHEMES) {
              log("deeplink.scheme_skipped", { scheme, channel: "beta", reason: "stable_present" });
            }
          }
        })
        .catch((err: unknown) => {
          log("deeplink.stable_check_failed", {
            channel: "beta",
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  });
}

/**
 * A deeplink as the log may keep it. An ADE Cloud invite's code is left out
 * (`ade://invite/<redacted>`), as everywhere else ADE logs an invite.
 */
const INVITE_LINK_CODE = new RegExp(`^(\\s*${ADE_DEEPLINK_SCHEME_SOURCE}(?:-beta)?:\\/*invite\\/)[^?#]*`, "i");

function deeplinkForLog(rawUrl: string): string {
  return rawUrl.replace(INVITE_LINK_CODE, "$1<redacted>");
}

/** A web page's "Open DAEX" button (`daex://github/installed`, or no path at all): it names nothing to open. */
const BRING_FORWARD_LINK = new RegExp(`^\\s*${ADE_DEEPLINK_SCHEME_SOURCE}(?:-beta)?:\\/*(?:github\\/|$)`, "i");

/** A link from outside that can't be read says so in a window, as one clicked inside DAEX does. */
function showUnreadableLinkNotice(): void {
  const win = focusedProjectWindow() ?? liveProjectWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  const notice: AppNavigationFailure = {
    title: `${BRAND.NAME} can't read this link`,
    message: `Ask for a new link, or update ${BRAND.NAME}.`,
    detail: "",
    expected: true,
  };
  win.webContents.send(IPC.appNavigationFailed, notice);
}

/**
 * Parse + dispatch a single URL. Exposed so callers (e.g., `ade open` CLI
 * subcommand routing through RPC) can reuse the exact mapping.
 */
export function handleDeeplinkUrl(
  rawUrl: string,
  source: string,
  dispatch: DeeplinkDispatcher,
  log: (event: string, fields: Record<string, unknown>) => void = () => {},
): void {
  const parsed = parseDeeplink(rawUrl);
  const url = deeplinkForLog(rawUrl);
  if (!parsed.ok) {
    log("deeplink.parse_failed", {
      url,
      source,
      error: parsed.error,
    });
    return;
  }
  if (parsed.target.kind === "open") {
    // An `open` link runs only when a person clicks it in a chat. From outside
    // (a web page, another app, `ade open`) it does nothing.
    log("deeplink.refused", { url, source, kind: parsed.target.kind });
    return;
  }
  const navigationTarget = deeplinkToNavigationTarget(parsed.target);
  log("deeplink.dispatch", { url, source, kind: navigationTarget.kind });
  void Promise.resolve(
    dispatch({
      target: navigationTarget,
      source: `deeplink:${source}`,
    }),
  ).catch((err: unknown) => {
    log("deeplink.dispatch_failed", {
      url,
      source,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

// Re-exported from the shared deeplinks module so both this main-process handler
// and in-app renderer callers dispatch through the same pure mapping.
export { deeplinkToNavigationTarget };

/** Reference helper: the IPC channel used to broadcast the navigation event. */
export const DEEPLINK_NAVIGATE_IPC = IPC.appNavigate;
