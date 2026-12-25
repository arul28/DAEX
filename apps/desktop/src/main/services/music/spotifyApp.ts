import { BRAND } from "../../../shared/brand";
import { SPOTIFY_APP_NAME } from "../../../shared/types/homeWidgets";
import type { MusicAppState, MusicCommand, MusicCommandResult, MusicRepeatMode, MusicState } from "../../../shared/types/music";
import type { SpotifyAccess } from "../home/macSpotify";
import type { MediaCommand, MediaHelper, MediaSession } from "../home/mediaHelper";
import { appSourceName, spotifyCover } from "../home/nowPlayingSources";

/**
 * Spotify in the Music tab: the person's own Spotify app on this computer,
 * shown and controlled. The app plays the sound, with its own account and its
 * own rules. DAEX has no Spotify sign-in, asks Spotify's servers for nothing but
 * the cover (macOS, Linux), and keeps nothing about what was played.
 *
 * What the app says comes from the system: the media controls on Windows and
 * Linux (`mediaHelper.ts`), Spotify's own notification and AppleScript on a Mac
 * (`macSpotify.ts`). DAEX follows it only while Spotify is the selected
 * provider, and never starts or stops the music by itself, except to make way
 * for dictation, a call or a browser tab, and when Apple Music is opened.
 */

/** Where the app's state comes from and commands go to. */
export type SpotifySource = {
  /** Reports now and at every change, until the returned function is called. */
  listen: (listener: (report: { session: MediaSession | null; access?: SpotifyAccess; error?: string }) => void) => () => void;
  command: (command: MediaCommand) => Promise<boolean>;
  /** Read again what comes without a message. */
  refresh?: () => void;
  /** macOS: start Spotify and let the system ask the person. */
  allow?: () => Promise<boolean>;
};

/** The Spotify app among the players the system knows (Windows, Linux). */
export function spotifyFromHelper(helper: MediaHelper): SpotifySource {
  let id = "";
  return {
    listen: (listener) => helper.listen(({ sessions, error }) => {
      const found = sessions.filter((session) => appSourceName(session.app) === SPOTIFY_APP_NAME);
      const session = found.find((one) => one.status === "playing") ?? found[0] ?? null;
      id = session?.id ?? "";
      listener({ session, error });
    }),
    command: (command) => (id ? helper.command(command, id) : Promise.resolve(false)),
    refresh: helper.wake,
  };
}

/** How long it takes at most until the system said what plays: its helper has to start first. */
const LOOK_MS = 1_500;

const REPEAT: Record<"none" | "track" | "list", MusicRepeatMode> = { none: 0, track: 1, list: 2 };
const REPEAT_NAMES = ["none", "track", "list"] as const;

function mediaCommand(command: MusicCommand): MediaCommand | null {
  switch (command.type) {
    case "play":
    case "pause":
    case "toggle":
    case "next":
    case "previous":
      return command.type;
    case "seek": return `seek:${Math.max(0, Math.round(command.position * 1000))}`;
    case "volume": return `volume:${Math.min(1, Math.max(0, command.value))}`;
    case "shuffle": return command.on ? "shuffle:on" : "shuffle:off";
    case "repeat": return `repeat:${REPEAT_NAMES[command.mode]}`;
    default: return null;
  }
}

export function createSpotifyApp(args: {
  source: SpotifySource;
  installed: () => Promise<boolean>;
  broadcast: (state: MusicState) => void;
}) {
  let session: MediaSession | null = null;
  let access: SpotifyAccess = "allowed";
  let error: string | null = null;
  let installed = true;
  let stop: (() => void) | null = null;
  let checking: Promise<void> | null = null;
  let onSession: (() => void) | null = null;
  /** Settles with the first session after following began, or after `LOOK_MS`: then nothing plays there. */
  let first: Promise<void> = Promise.resolve();

  const state = (): MusicState => {
    const song = session?.title ? session : null;
    const status: MusicAppState["status"] = access === "refused" ? "refused"
      : song ? "ready"
        : !installed ? "missing"
          : access === "ask" ? "ask" : "idle";
    const playing = song?.status === "playing" || song?.status === "changing";
    const cover = spotifyCover(song?.artwork);
    const duration = Math.max(0, song?.durationMs ?? 0) / 1000;
    return {
      provider: "spotify",
      availability: error ? "unavailable" : "ready",
      message: error,
      authorized: false,
      connecting: false,
      host: { status: "stopped", pid: null, unloadAt: null },
      app: {
        status,
        can: {
          next: song?.canNext !== false,
          previous: song?.canPrevious !== false,
          seek: song?.canSeek === true && duration > 0,
          shuffle: song?.canShuffle === true,
          repeat: song?.canRepeat === true,
          // AppleScript knows only on and off.
          repeatOne: song?.canRepeat === true && !args.source.allow,
          volume: song?.volume != null,
        },
      },
      playback: {
        state: !song ? "none" : playing ? "playing" : "paused",
        isPlaying: playing,
        position: Math.max(0, song?.positionMs ?? 0) / 1000,
        // Without a song it stands still, so that the same state looks the same.
        positionAt: song ? song.updatedAtMs || Date.now() : 0,
        duration,
        nowPlaying: song ? {
          id: [song.title, song.artist, song.album].join("\u001f"),
          title: song.title ?? "",
          artist: song.artist ?? "",
          album: song.album ?? "",
          artwork: cover ? { url: cover, width: null, height: null, bgColor: null } : null,
          durationMs: song.durationMs ?? null,
          library: false,
          catalogId: null,
        } : null,
        queuePosition: -1,
        queueLength: 0,
        shuffle: song?.shuffle === true,
        repeat: REPEAT[song?.repeat ?? "none"],
        volume: song?.volume ?? 1,
      },
      queueRevision: 0,
    };
  };

  const checkInstalled = (): Promise<void> => {
    checking ??= args.installed().then((found) => {
      installed = found;
    }, () => {}).finally(() => {
      checking = null;
      if (stop) args.broadcast(state());
    });
    return checking;
  };

  /** Follows the app while it is the selected provider. */
  const follow = async (): Promise<void> => {
    if (stop) return;
    first = new Promise<void>((resolve) => {
      onSession = resolve;
      setTimeout(resolve, LOOK_MS).unref();
    });
    stop = args.source.listen((report) => {
      session = report.session;
      access = report.access ?? "allowed";
      error = report.error ?? null;
      if (session) onSession?.();
      if (stop) args.broadcast(state());
    });
    await checkInstalled();
  };

  /** The person looks again (`opened` the page): what Spotify does not tell by itself may have changed. */
  const refresh = (opened = false) => {
    if (!stop) return;
    args.source.refresh?.();
    // Linux starts a program to answer this, so not each time a window gets the focus.
    if (!session && (opened || !installed)) void checkInstalled();
  };

  return {
    /** Music has to stop, and what Spotify plays may not be known yet: follow it, and wait for that. */
    look: async (): Promise<void> => {
      void follow();
      await first;
    },
    refresh,
    /** The song stood still while the computer slept, and most systems say nothing about it. */
    wokeUp: (asleepAt: number) => {
      if (!stop) return;
      if (session?.updatedAtMs && session.updatedAtMs < asleepAt) {
        session = { ...session, updatedAtMs: session.updatedAtMs + Date.now() - asleepAt };
        args.broadcast(state());
      }
      args.source.refresh?.();
    },
    leave: () => {
      stop?.();
      stop = null;
      session = null;
    },
    getState: async (): Promise<MusicState> => {
      await follow();
      return state();
    },
    /** Playing, and DAEX may pause it: making way for a call must not bring up macOS's question. */
    isPlaying: () => access === "allowed" && state().playback.isPlaying,
    /** macOS asks the person now, with Spotify open. */
    allow: async (): Promise<MusicCommandResult> => {
      if (!args.source.allow || (await args.source.allow())) return { ok: true };
      return { ok: false, error: access === "refused" ? REFUSED : `${BRAND.NAME} couldn't reach Spotify. Open it and try again.` };
    },
    command: async (command: MusicCommand): Promise<MusicCommandResult> => {
      const media = mediaCommand(command);
      if (!media) return { ok: false, error: "Choose songs in the Spotify app." };
      if (!session) return { ok: false, error: "Spotify has no song loaded. Start one there first." };
      if (await args.source.command(media)) return { ok: true };
      return { ok: false, error: access === "refused" ? REFUSED : "Spotify didn't do that. Try it in the Spotify app." };
    },
  };
}

const REFUSED = `macOS doesn't let ${BRAND.NAME} control Spotify. Allow it in System Settings › Privacy & Security › Automation.`;

export type SpotifyApp = ReturnType<typeof createSpotifyApp>;
