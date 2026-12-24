import { execFile } from "node:child_process";

import { SPOTIFY_APP_NAME, type HomeNowPlayingCommand, type HomeNowPlayingSession, type HomeNowPlayingState } from "../../../shared/types/homeWidgets";
import type { BrowserMediaSessions } from "./browserMediaSessions";
import { resolveNowPlayingHelper } from "../native/nativeHelperPaths";
import { appleScriptNumber, SPOTIFY_MAC_BUNDLE_ID, type MacSpotify } from "./macSpotify";
import { createMediaHelper, type MediaSession } from "./mediaHelper";
import { appSourceName, spotifyCover } from "./nowPlayingSources";

/**
 * Now Playing for the home page's widget: one list of everything playing,
 * merged from three sources, best first.
 *
 * 1. ADE's own player (the Music tab: Apple Music, or the Spotify app it
 *    follows), through `setOverride`. The system's own entry for that Spotify
 *    app is left out: it is the same player.
 * 2. ADE's built-in browser tabs playing media (`browserMediaSessions.ts`).
 * 3. Other apps on this computer, from the system's media sessions:
 *    - Windows and Linux: a small helper that streams every session as NDJSON
 *      and takes commands (`mediaHelper.ts`). The Music tab uses the same one.
 *    - macOS has no such list. Spotify tells when it changes
 *      (`macSpotify.ts`). Music.app is read over AppleScript, every 2 s; the
 *      script asks Music anything only while Music is already running
 *      (`application "Music" is running` sends no Apple Event), so a closed
 *      Music never launches and never raises the Automation prompt.
 *    ADE's own sessions are skipped there: its browser tabs and its Apple
 *    Music player already come from 1 and 2.
 *
 * Order: a playing ADE player, a playing browser tab, a playing app, then
 * ADE's paused player, then the most recently paused anything. The widget
 * shows the first one unless the user picked another with `select`.
 *
 * The OS source and the browser's position polling run only while at least
 * one widget is subscribed (on screen); the last unsubscribe stops them.
 */

export type NowPlayingOverride = {
  /** Current state; push changes with the `emit` given to `setOverride`. */
  getState: () => HomeNowPlayingState;
  command: (command: HomeNowPlayingCommand) => Promise<void> | void;
  /** A browser tab started to play sound. */
  otherSound?: () => void;
};

type Logger = { warn: (event: string, data?: Record<string, unknown>) => void };

/** What the system's players say: every session it can see. */
type OsSnapshot = { available: boolean; error?: string; sessions: HomeNowPlayingSession[] };

type OsSource = { stop: () => void; command: (command: HomeNowPlayingCommand, rawId: string) => void };

const dataImage = (value: unknown): string | null =>
  typeof value === "string" && value.startsWith("data:image/") ? value : null;

function toSession(raw: MediaSession, rawId: string): HomeNowPlayingSession | null {
  if (!raw.title && !raw.artist) return null;
  const status = raw.status === "playing" || raw.status === "paused" || raw.status === "stopped" ? raw.status : raw.status === "changing" ? "playing" : "stopped";
  const app = appSourceName(raw.app, raw.name);
  return {
    id: `app:${rawId}`,
    kind: "app",
    app,
    appIcon: dataImage(raw.icon),
    title: raw.title ?? "",
    artist: raw.artist ?? "",
    album: raw.album ?? "",
    status,
    positionMs: Math.max(0, Number(raw.positionMs) || 0),
    durationMs: Math.max(0, Number(raw.durationMs) || 0),
    updatedAt: Number(raw.updatedAtMs) > 0 ? Number(raw.updatedAtMs) : Date.now(),
    canPlay: raw.canPlay !== false,
    canPause: raw.canPause !== false,
    canNext: raw.canNext !== false,
    canPrevious: raw.canPrevious !== false,
    artwork: app === SPOTIFY_APP_NAME ? spotifyCover(raw.artwork) : dataImage(raw.artwork),
  };
}

const MUSIC_SCRIPT = `
if application "Music" is running then
  tell application "Music"
    if player state is stopped then return "stopped"
    set t to current track
    return (player state as text) & "\\t" & (name of t) & "\\t" & (artist of t) & "\\t" & (album of t) & "\\t" & (player position as text) & "\\t" & (duration of t as text)
  end tell
else
  return "closed"
end if`;

const MUSIC_APP_PATH = "/System/Applications/Music.app";
const SPOTIFY_APP_PATH = "/Applications/Spotify.app";

function startMacMusicApp(emit: (snapshot: OsSnapshot) => void, getAppIcon: ((appPath: string) => Promise<string | null>) | undefined): OsSource {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let icon: string | null = null;
  void getAppIcon?.(MUSIC_APP_PATH).then((value) => {
    icon = value;
  }, () => {});
  let reading = false;
  let readAgain = false;
  let last: HomeNowPlayingSession | null = null;
  /** The read says nothing new: the same song, where its clock already had it. */
  const same = (next: HomeNowPlayingSession): boolean => {
    if (!last) return false;
    const expected = last.positionMs + (last.status === "playing" ? next.updatedAt - last.updatedAt : 0);
    return Math.abs(expected - next.positionMs) < 1_500
      && JSON.stringify({ ...last, positionMs: 0, updatedAt: 0 }) === JSON.stringify({ ...next, positionMs: 0, updatedAt: 0 });
  };
  const poll = () => {
    // One read at a time: a second one would set a timer of its own and go on beside the first.
    if (reading) {
      readAgain = true;
      return;
    }
    reading = true;
    execFile("/usr/bin/osascript", ["-e", MUSIC_SCRIPT], { timeout: 4000 }, (error, stdout) => {
      reading = false;
      if (stopped) return;
      if (!error) {
        const [state, title, artist, album, position, duration] = String(stdout).trim().split("\t");
        const session = state === "playing" || state === "paused"
          ? toSession({
            app: "com.apple.Music",
            icon,
            title,
            artist,
            album,
            status: state,
            positionMs: Math.round(appleScriptNumber(position) * 1000),
            durationMs: Math.round(appleScriptNumber(duration) * 1000),
            updatedAtMs: Date.now(),
          }, "com.apple.Music")
          : null;
        if (!session || !same(session)) last = session;
        emit({ available: true, sessions: last ? [last] : [] });
      }
      // Each read starts a process, so nothing playing is read less often.
      timer = setTimeout(poll, readAgain ? 0 : last?.status === "playing" ? 2000 : 5000);
      readAgain = false;
    });
  };
  poll();
  const verbs: Record<HomeNowPlayingCommand, string> = { play: "play", pause: "pause", toggle: "playpause", next: "next track", previous: "previous track" };
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    command: (command) => {
      execFile("/usr/bin/osascript", ["-e", `tell application "Music" to ${verbs[command]}`], { timeout: 4000 }, () => {
        if (!stopped) {
          if (timer) clearTimeout(timer);
          poll();
        }
      });
    },
  };
}

/** The two players a Mac can tell about, as one source. */
function startMac(emit: (snapshot: OsSnapshot) => void, getAppIcon: ((appPath: string) => Promise<string | null>) | undefined, spotify: MacSpotify | null): OsSource {
  let music: HomeNowPlayingSession[] = [];
  let spotifySession: MediaSession | null = null;
  let icon: string | null = null;
  const publish = () => {
    const session = spotifySession && toSession({ ...spotifySession, icon }, SPOTIFY_MAC_BUNDLE_ID);
    emit({ available: true, sessions: session ? [session, ...music] : music });
  };
  const musicApp = startMacMusicApp((snapshot) => {
    music = snapshot.sessions;
    publish();
  }, getAppIcon);
  const stopSpotify = spotify?.listen((report) => {
    spotifySession = report.session;
    publish();
  });
  void getAppIcon?.(SPOTIFY_APP_PATH).then((value) => {
    icon = value;
    if (spotifySession) publish();
  }, () => {});
  return {
    stop: () => {
      musicApp.stop();
      stopSpotify?.();
    },
    command: (command, rawId) => {
      if (rawId === SPOTIFY_MAC_BUNDLE_ID) void spotify?.command(command);
      else musicApp.command(command, rawId);
    },
  };
}

/** Lower is better. */
function rank(session: HomeNowPlayingSession): number {
  if (session.status === "playing") return session.kind === "ade-music" ? 0 : session.kind === "browser" ? 1 : 2;
  return session.kind === "ade-music" ? 3 : 4;
}

export function createNowPlayingService(args: {
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
  platform?: NodeJS.Platform;
  /**
   * OS media sessions that are ADE itself (its AppUserModelId, its bundle id,
   * the Music tab's player host): skipped, since ADE reports those directly.
   */
  isOwnApp?: (appId: string) => boolean;
  /** macOS: an app bundle's icon as a data URL (read from its `.icns`). */
  getAppIcon?: (appPath: string) => Promise<string | null>;
  /** Sends a state to every subscribed renderer. */
  broadcast: (state: HomeNowPlayingState) => void;
  logger?: Logger;
}) {
  const platform = args.platform ?? process.platform;
  const isOwn = args.isOwnApp ?? (() => false);
  const subscribers = new Set<number>();
  let osSource: OsSource | null = null;
  const osKind = platform === "win32" ? "windows-smtc" : platform === "linux" ? "linux-mpris" : platform === "darwin" ? "macos-music" : null;
  /** What tells about the players: a helper program, except on a Mac. */
  const helper = platform === "darwin" ? null : createMediaHelper({
    executable: () => resolveNowPlayingHelper({ ...args, platform }),
    logger: args.logger,
  });
  let macSpotify: MacSpotify | null = null;
  let os: OsSnapshot = { available: true, sessions: [] };
  let override: NowPlayingOverride | null = null;
  let browser: BrowserMediaSessions | null = null;
  let pinnedId: string | null = null;
  /** When each session started playing (orders the playing ones) and was last seen playing (the paused ones). */
  const startedAt = new Map<string, number>();
  const lastPlaying = new Map<string, number>();
  let state: HomeNowPlayingState = { available: true, session: null, sessions: [], source: null };
  let lastSignature = "";
  let scheduled = false;

  const merged = (): HomeNowPlayingSession[] => {
    const list: HomeNowPlayingSession[] = [];
    const own = override?.getState().session;
    if (own) list.push({ ...own, id: "ade-music", kind: "ade-music" });
    if (browser) {
      for (const { lastPlayingAt: _ignored, ...session } of browser.sessions()) list.push(session);
    }
    for (const session of os.sessions) {
      // The Music tab follows the Spotify app: the system's entry for it is the same player.
      if (own?.app === SPOTIFY_APP_NAME && session.app === SPOTIFY_APP_NAME) continue;
      list.push(session);
    }
    return list;
  };

  const sourceOf = (session: HomeNowPlayingSession | null): HomeNowPlayingState["source"] => {
    if (!session) return osKind;
    if (session.kind === "ade-music") return "ade-music";
    if (session.kind === "browser") return "ade-browser";
    return osKind;
  };

  const recompute = () => {
    scheduled = false;
    const now = Date.now();
    const list = merged();
    const ids = new Set(list.map((session) => session.id));
    let startedOther = false;
    for (const session of list) {
      if (session.status === "playing") {
        lastPlaying.set(session.id, now);
        if (!startedAt.has(session.id)) {
          startedAt.set(session.id, now);
          if (session.id !== pinnedId) startedOther = true;
        }
      } else {
        startedAt.delete(session.id);
      }
    }
    for (const id of lastPlaying.keys()) {
      if (!ids.has(id)) {
        lastPlaying.delete(id);
        startedAt.delete(id);
      }
    }
    const recency = (session: HomeNowPlayingSession) =>
      (session.status === "playing" ? startedAt.get(session.id) : lastPlaying.get(session.id)) ?? 0;
    // A pick lasts until its source goes away or something else starts playing.
    if (pinnedId && (!ids.has(pinnedId) || startedOther)) pinnedId = null;
    const order = list
      .map((session, index) => ({ session, index }))
      .sort((a, b) => rank(a.session) - rank(b.session)
        || recency(b.session) - recency(a.session)
        || a.index - b.index)
      .map(({ session }) => session);
    const selected = (pinnedId ? order.find((session) => session.id === pinnedId) : null) ?? order[0] ?? null;
    const anySource = os.available || Boolean(override) || Boolean(browser);
    state = {
      available: anySource,
      session: selected,
      // The switcher needs names and icons, not every cover.
      sessions: order.map((session) => ({ ...session, artwork: null })),
      picked: Boolean(pinnedId && selected?.id === pinnedId),
      source: sourceOf(selected),
      ...(selected || os.available ? {} : { error: os.error }),
    };
    browser?.setPollTarget(subscribers.size > 0 && selected?.kind === "browser" && selected.status === "playing" ? selected.id : null);
    if (subscribers.size === 0) return;
    const signature = JSON.stringify(state);
    if (signature === lastSignature) return;
    lastSignature = signature;
    args.broadcast(state);
  };

  /** Coalesces a burst of source updates into one broadcast. */
  const changed = () => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(recompute, 16);
  };

  const publishOs = (snapshot: OsSnapshot) => {
    os = snapshot;
    changed();
  };

  const startOs = () => {
    if (osSource) return;
    if (!helper) {
      osSource = startMac(publishOs, args.getAppIcon, macSpotify);
      return;
    }
    const stop = helper.listen(({ sessions, error }) => publishOs({
      available: !error,
      error,
      sessions: sessions
        .filter((session) => !isOwn(String(session.app ?? session.id)))
        .flatMap((session) => toSession(session, session.id) ?? []),
    }));
    osSource = { stop, command: (command, rawId) => void helper.command(command, rawId) };
  };

  const stopOs = () => {
    osSource?.stop();
    osSource = null;
    os = { available: true, sessions: [] };
  };

  const find = (sessionId: string | null | undefined): HomeNowPlayingSession | null => {
    if (!sessionId) return state.session;
    return merged().find((session) => session.id === sessionId) ?? null;
  };

  return {
    /** The program that tells about the players here (Windows, Linux), for the Music tab to follow Spotify with. */
    helper,
    /** macOS: the Spotify app, which the Music tab follows too. */
    setMacSpotify(next: MacSpotify) {
      macSpotify = next;
    },
    /** A renderer's widget came on screen. Returns the current state at once. */
    subscribe(id: number): HomeNowPlayingState {
      subscribers.add(id);
      startOs();
      helper?.wake();
      lastSignature = "";
      recompute();
      lastSignature = JSON.stringify(state);
      return state;
    },
    /** The widget left the screen, or its window closed. The last one stops the OS source and polling. */
    unsubscribe(id: number) {
      subscribers.delete(id);
      if (subscribers.size === 0) {
        stopOs();
        browser?.setPollTarget(null);
      }
    },
    async command(command: HomeNowPlayingCommand, sessionId?: string | null) {
      const target = find(sessionId);
      if (!target) return;
      // The card stays on what the user just pressed, even once it is paused
      // and something else is still playing.
      pinnedId = target.id;
      if (target.kind === "ade-music") {
        await override?.command(command);
      } else if (target.kind === "browser") {
        await browser?.command(target.id, command);
      } else {
        osSource?.command(command, target.id.replace(/^app:/, ""));
      }
    },
    /** Show this session instead of the best one; null goes back to the best one. */
    select(sessionId: string | null) {
      pinnedId = sessionId && merged().some((session) => session.id === sessionId) ? sessionId : null;
      recompute();
    },
    /**
     * Hook for ADE's own player (the Music tab): while set, its session joins
     * the list (first while it plays). Returns the function the player calls
     * to push its state; pass null when the player has nothing loaded.
     */
    setOverride(next: NowPlayingOverride | null): (state: HomeNowPlayingState) => void {
      override = next;
      changed();
      return () => {
        if (override === next) changed();
      };
    },
    /** The built-in browser's media tabs. */
    setBrowserSource(next: BrowserMediaSessions | null) {
      browser = next;
      changed();
    },
    /** A source changed outside the calls above (the browser's tabs). */
    notifyChanged: changed,
    /** A browser tab started to play sound: ADE's own player makes way. */
    browserTabHeard: () => override?.otherSound?.(),
    dispose() {
      subscribers.clear();
      stopOs();
      helper?.dispose();
      browser?.dispose();
    },
  };
}

export type NowPlayingService = ReturnType<typeof createNowPlayingService>;
