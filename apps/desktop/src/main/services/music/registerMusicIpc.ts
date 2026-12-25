import fs from "node:fs";
import path from "node:path";

import { app, BrowserWindow, ipcMain, powerMonitor, shell, systemPreferences, type WebContents } from "electron";

import { parseTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import {
  MUSIC_IPC,
  MUSIC_LIBRARY_SORTS,
  type MusicArtistRef,
  type MusicArtistShelf,
  type MusicCommand,
  type MusicLibraryKind,
  type MusicLibrarySort,
  type MusicProvider,
  type MusicSearchScope,
  type MusicState,
} from "../../../shared/types/music";
import { onSecureStorageAnswered } from "../shared/secureStorage";
import { createDeveloperTokenProvider } from "./musicDeveloperToken";
import { resolveMusicHostExecutable } from "../native/nativeHelperPaths";
import { macAppIconDataUrl } from "../apps/macAppIconFile";
import { createMacSpotify } from "../home/macSpotify";
import { getNowPlayingService } from "../home/registerHomeWidgetsIpc";
import { isTrustedAdeRendererSender } from "../ipc/trustedRendererSender";
import { createMusicService } from "./musicService";
import { createMusicNowPlayingBridge } from "./musicNowPlayingBridge";
import { createMusicResumeFile } from "./musicResumeFile";
import { createMusicRouter, createMusicSettings, type MusicRouter, type MusicSettingsStore } from "./musicProviderRouter";
import { createSpotifyApp, spotifyFromHelper, type SpotifySource } from "./spotifyApp";
import { removeOldSpotifySignIn } from "./spotifyLeftovers";
import { effectiveAppVersion } from "../updates/effectiveAppVersion";
import { BRAND } from "../../../shared/brand";

/**
 * Wires the Music tab to IPC (`window.ade.music`): Apple Music, and the Spotify
 * app on this computer. A router sends what a player does to the selected one;
 * browsing and sign-in go to Apple Music.
 *
 * Only ADE's own renderer may call it: a page in the built-in browser or an
 * agent-authored scene frame must not drive the user's music accounts. Music
 * is this computer's own, like the Browser tab, so none of it is a runtime
 * action another machine could call.
 */

/** What the Spotify app registers with the system on every platform. */
const SPOTIFY_LINK = "spotify:";

const KINDS = new Set<MusicLibraryKind>(["playlists", "albums", "songs"]);

type CredentialStore = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  delete: (key: string) => Promise<void>;
};

export function registerMusicIpc(args: {
  /** Apple Music's Music-User-Token file. */
  credentials: CredentialStore;
  directoryBaseUrl: () => string | null;
  getAccountToken: () => Promise<string | null>;
  logger?: {
    info: (event: string, data?: Record<string, unknown>) => void;
    warn: (event: string, data?: Record<string, unknown>) => void;
  };
  /** How connecting Apple Music ended, for product analytics (`docs/logging.md`, the dev home). */
  onConnectOutcome?: (outcome: "completed" | "cancelled" | "failed") => void;
  /** The Music tab was switched to this player, for product analytics. */
  onPlayerChosen?: (provider: MusicProvider) => void;
}): MusicRouter {
  const musicDir = path.join(app.getPath("userData"), "music-player");
  const tokens = createDeveloperTokenProvider({
    isPackaged: app.isPackaged,
    directoryBaseUrl: () => {
      const raw = args.directoryBaseUrl();
      return raw ? parseTrustedAccountDirectoryBaseUrl(raw) : null;
    },
    getAccountToken: args.getAccountToken,
    logger: args.logger,
  });
  // The home page's Now Playing widget follows ADE's player while it has a track.
  const onNowPlayingState = createMusicNowPlayingBridge({
    nowPlaying: getNowPlayingService,
    command: (command) => router.command(command),
  });
  const broadcast = (state: MusicState) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(MUSIC_IPC.stateEvent, state);
    }
    onNowPlayingState(state);
  };
  const hostExecutable = resolveMusicHostExecutable({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });
  // Both services start before the router; their broadcasts reach it once it exists.
  let router!: MusicRouter;
  const hasApple = hostExecutable !== null;
  const settings = createMusicSettings(musicDir, hasApple, args.logger);
  const apple = createMusicService({
    hostExecutable,
    isPackaged: app.isPackaged,
    userDataDir: musicDir,
    appVersion: () => effectiveAppVersion(app.getVersion()),
    tokens,
    credentials: args.credentials,
    volume: settings.volume,
    resume: createMusicResumeFile(path.join(musicDir, "resume.json"), args.logger),
    broadcast: (state) => router?.onAppleState(state),
    logger: args.logger,
  });
  const spotify = createSpotifyApp({
    source: spotifySource(settings, args.logger),
    installed: async () => spotifyInstalled(),
    broadcast: (state) => router?.onSpotifyState(state),
  });
  router = createMusicRouter({ apple, spotify, settings, hasApple, broadcast, logger: args.logger });
  const service = router;
  void removeOldSpotifySignIn({ userDataDir: app.getPath("userData"), hostExecutable, logger: args.logger });
  let asleepAt = 0;
  powerMonitor.on("suspend", () => {
    asleepAt = Date.now();
    service.fellAsleep();
  });
  powerMonitor.on("resume", () => {
    void apple.wokeUp();
    if (asleepAt) spotify.wokeUp(asleepAt);
    asleepAt = 0;
  });
  powerMonitor.on("lock-screen", () => service.screenLocked());
  app.on("browser-window-focus", () => service.windowFocused());
  onSecureStorageAnswered(() => apple.secureStorageAnswered());

  const handle = <A extends unknown[], R>(channel: string, fn: (...a: A) => Promise<R>) => {
    ipcMain.handle(channel, async (event, ...rest) => {
      if (!isTrustedAdeRendererSender(event)) throw new Error(`Music is only available to the ${BRAND.NAME} window.`);
      return fn(...(rest as A));
    });
  };

  const str = (value: unknown) => (typeof value === "string" ? value : String(value ?? ""));
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  handle(MUSIC_IPC.getState, () => service.getState());
  handle(MUSIC_IPC.warm, () => service.warm());
  handle(MUSIC_IPC.connect, async () => {
    const result = await apple.connect();
    args.onConnectOutcome?.(result.ok ? "completed" : result.cancelled ? "cancelled" : "failed");
    return result;
  });
  handle(MUSIC_IPC.disconnect, () => apple.disconnect());
  handle(MUSIC_IPC.command, (command: MusicCommand) => service.command(command));
  handle(MUSIC_IPC.queue, () => apple.queue());
  handle(MUSIC_IPC.search, (input: { term: string; scope: MusicSearchScope; limit?: number }) =>
    apple.search({ term: str(input?.term), scope: input?.scope === "library" ? "library" : "catalog", limit: input?.limit }));
  handle(MUSIC_IPC.library, (input: { kind: MusicLibraryKind; offset?: number; limit?: number; sort?: MusicLibrarySort }) =>
    apple.library({
      kind: KINDS.has(input?.kind) ? input.kind : "playlists",
      offset: num(input?.offset),
      limit: num(input?.limit),
      sort: MUSIC_LIBRARY_SORTS.find((sort) => sort === input?.sort),
    }));
  handle(MUSIC_IPC.home, () => apple.home());
  handle(MUSIC_IPC.recent, () => apple.recent());
  handle(MUSIC_IPC.charts, () => apple.charts());
  handle(MUSIC_IPC.account, () => apple.account());
  handle(MUSIC_IPC.unload, () => service.unload());
  handle(MUSIC_IPC.showSignIn, () => apple.showSignIn());
  handle(MUSIC_IPC.cancelSignIn, () => apple.cancelSignIn());
  handle(MUSIC_IPC.tracks, (input: { kind: "album" | "playlist"; id: string; library: boolean; offset?: number; limit?: number }) =>
    apple.tracks({
      kind: input?.kind === "album" ? "album" : "playlist",
      id: str(input?.id),
      library: Boolean(input?.library),
      offset: num(input?.offset),
      limit: num(input?.limit),
    }));
  handle(MUSIC_IPC.artist, (ref: MusicArtistRef) =>
    apple.artist({ by: ref?.by === "song" || ref?.by === "album" ? ref.by : "artist", id: str(ref?.id) }));
  handle(MUSIC_IPC.artistShelf, (input: { id: string; shelf: MusicArtistShelf; offset: number }) =>
    apple.artistShelf({ id: str(input?.id), shelf: input?.shelf === "singles" ? "singles" : "albums", offset: num(input?.offset) ?? 0 }));
  handle(MUSIC_IPC.rating, (input: { id: string; library: boolean }) =>
    apple.rating({ id: str(input?.id), library: Boolean(input?.library) }));
  handle(MUSIC_IPC.setRating, (input: { id: string; library: boolean; liked: boolean | null }) =>
    apple.setRating({ id: str(input?.id), library: Boolean(input?.library), liked: input?.liked === null ? null : Boolean(input?.liked) }));

  handle(MUSIC_IPC.selectProvider, async (input: MusicProvider) => {
    const provider = input === "spotify" ? "spotify" : "apple";
    const state = await service.selectProvider(provider);
    args.onPlayerChosen?.(provider);
    return state;
  });
  handle(MUSIC_IPC.openSpotify, () => shell.openExternal(SPOTIFY_LINK));
  handle(MUSIC_IPC.allowSpotify, () => spotify.allow());
  handle(MUSIC_IPC.spotifyIcon, () => spotifyIcon());

  handle(MUSIC_IPC.setMakeWay, (on: boolean) => service.setMakeWay(on === true));
  // A window in a voice call holds the music. One that closes, reloads or crashes gives it back.
  const watched = new WeakSet<WebContents>();
  ipcMain.handle(MUSIC_IPC.hold, (event, on: unknown) => {
    if (!isTrustedAdeRendererSender(event)) return;
    const { sender } = event;
    const who = `call:${sender.id}`;
    service.hold(who, on === true);
    if (watched.has(sender)) return;
    watched.add(sender);
    const release = () => service.hold(who, false);
    sender.once("destroyed", release);
    sender.on("render-process-gone", release);
    sender.on("did-navigate", release);
  });

  // The player host must never outlive ADE, and a slider move made in the last
  // moment still reaches the settings file. `will-quit` covers the update
  // install; ADE's own quit path ends at `app.exit()`, which skips it, so the
  // exit hook is the one that always runs (`flush` writes synchronously).
  const save = () => {
    settings.flush();
    apple.saveResume();
  };
  app.once("will-quit", () => {
    save();
    void service.dispose();
  });
  process.once("exit", save);
  return service;
}

/** Where Spotify's state comes from here, shared with the home page's Now Playing. */
function spotifySource(settings: MusicSettingsStore, logger: Parameters<typeof createMacSpotify>[0]["logger"]): SpotifySource {
  const nowPlaying = getNowPlayingService();
  if (nowPlaying?.helper) return spotifyFromHelper(nowPlaying.helper);
  const mac = createMacSpotify({
    subscribe: (name, listener) => systemPreferences.subscribeNotification(name, (_event, info) => listener(info)),
    unsubscribe: (id) => systemPreferences.unsubscribeNotification(id),
    onAppQuit: (listener) => {
      const id = systemPreferences.subscribeWorkspaceNotification("NSWorkspaceDidTerminateApplicationNotification", () => listener());
      return () => systemPreferences.unsubscribeWorkspaceNotification(id);
    },
    remembered: {
      get: () => settings.get().spotifyAllowed,
      set: (spotifyAllowed) => settings.set({ spotifyAllowed }),
    },
    logger,
  });
  nowPlaying?.setMacSpotify(mac);
  return mac;
}

const macSpotifyApps = (): string[] =>
  ["/Applications", path.join(app.getPath("home"), "Applications")].map((folder) => path.join(folder, "Spotify.app"));

/** Whether the Spotify app is on this computer: something opens its links. */
const spotifyInstalled = (): boolean =>
  (process.platform === "darwin" && macSpotifyApps().some((file) => fs.existsSync(file)))
  || Boolean(app.getApplicationNameForProtocol(SPOTIFY_LINK));

/** The icon of the installed Spotify app, or null. */
async function spotifyIcon(): Promise<string | null> {
  if (process.platform === "darwin") {
    for (const file of macSpotifyApps()) {
      const icon = macAppIconDataUrl(file, 128);
      if (icon) return icon;
    }
  }
  if (process.platform !== "win32" || !spotifyInstalled()) return null;
  const found = await app.getApplicationInfoForProtocol(SPOTIFY_LINK).catch(() => null);
  return found && !found.icon.isEmpty() ? found.icon.toDataURL() : null;
}
