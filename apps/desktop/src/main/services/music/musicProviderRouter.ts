import fs from "node:fs";
import path from "node:path";

import type { MusicCommand, MusicProvider, MusicState } from "../../../shared/types/music";
import { writeTextAtomic } from "../shared/utils";
import { createMusicMakeWay } from "./musicMakeWay";
import type { MusicService } from "./musicService";
import { clampVolume, type MusicVolumeMemory } from "./musicVolume";
import type { SpotifyApp } from "./spotifyApp";
import { BRAND } from "../../../shared/brand";

/**
 * One player for the rest of DAEX, whichever service is selected: its state
 * goes to the renderer, and Play, Pause and the like go to it. Everything that
 * has to do with choosing songs (search, library, queue, ratings, sign-in) is
 * Apple Music's and never comes here for Spotify, which is controlled in its
 * own app.
 *
 * The choice is a plain setting in `<userData>/music-player/music-settings.json`,
 * with the volume the Apple Music player was left at, so a launch starts where
 * the slider was instead of at full volume. Switching pauses the one that
 * plays, so two never play at once.
 */

type Settings = {
  /** Null until the person chose one. */
  provider: MusicProvider | null;
  /** The volume the Apple Music player was left at (0–1), or null before it was ever set. */
  volume: { apple: number | null };
  /** Music pauses for dictation, calls and other sound (`musicMakeWay`). */
  makeWay: boolean;
  /** macOS asked whether DAEX may control Spotify, and the answer was yes. */
  spotifyAllowed: boolean;
  /** Spotify was set up here the old way, through a sign-in in DAEX. */
  spotifyMoved: boolean;
};

const SETTINGS_FILE = "music-settings.json";
/**
 * A slider drag sends a move per percent — each one reaches the store — so the
 * file is written once the drag settles instead of once per step. A failed
 * write (a scanner holding the file, a full disk) is retried once, then the
 * next move tries again; the value itself is in memory either way.
 */
const VOLUME_SAVE_MS = 250;
const VOLUME_SAVE_RETRY_MS = 2_000;

function createMusicSettings(dir: string, hasApple: boolean, logger?: { warn: (event: string, data?: Record<string, unknown>) => void }) {
  const file = path.join(dir, SETTINGS_FILE);
  let value: Settings = { provider: null, volume: { apple: null }, makeWay: true, spotifyAllowed: false, spotifyMoved: false };
  let outdated = false;
  try {
    // `spotifyClientId` is from versions that signed in to Spotify themselves.
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Settings> & { spotifyClientId?: string | null };
    value = {
      // Older versions saved "apple" for everyone. Where it cannot play, that is no choice.
      provider: parsed.provider === "spotify" || (parsed.provider === "apple" && hasApple) ? parsed.provider : null,
      volume: { apple: clampVolume(parsed.volume?.apple) },
      makeWay: parsed.makeWay !== false,
      spotifyAllowed: parsed.spotifyAllowed === true,
      spotifyMoved: parsed.spotifyMoved === true || Boolean(parsed.spotifyClientId),
    };
    outdated = "spotifyClientId" in parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger?.warn("music.settings_unreadable", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  /** The file does not have the slider's position yet (a pending write, or one that failed). */
  let volumeDirty = false;
  const writeCurrent = () => {
    writeTextAtomic(file, JSON.stringify(value, null, 2));
    volumeDirty = false;
  };
  let volumeTimer: NodeJS.Timeout | null = null;

  const set = (next: Partial<Settings>) => {
    const merged = { ...value, ...next };
    try {
      writeTextAtomic(file, JSON.stringify(merged, null, 2));
    } catch (error) {
      logger?.warn("music.settings_save_failed", { error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    value = merged;
    // The file has the slider's position too: whatever was pending is on disk.
    volumeDirty = false;
  };

  /** Write the slider's position as it stands, once; `again` retries a failure once. */
  const saveVolume = (delayMs: number, again: boolean) => {
    if (volumeTimer) clearTimeout(volumeTimer);
    volumeTimer = setTimeout(() => {
      volumeTimer = null;
      try {
        writeCurrent();
      } catch (error) {
        logger?.warn("music.volume_save_failed", { error: error instanceof Error ? error.message : String(error) });
        if (again) saveVolume(VOLUME_SAVE_RETRY_MS, false);
      }
    }, delayMs);
    volumeTimer.unref?.();
  };

  if (outdated) {
    try {
      writeCurrent();
    } catch (error) {
      logger?.warn("music.settings_upgrade_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    get: (): Settings => value,
    /** Persist, then remember: a write that fails leaves the old value in force. */
    set,
    /** The Apple Music player's remembered volume. */
    volume: {
      get: () => value.volume.apple,
      set: (volume) => {
        const clamped = clampVolume(volume);
        if (clamped == null || clamped === value.volume.apple) return;
        value = { ...value, volume: { apple: clamped } };
        volumeDirty = true;
        saveVolume(VOLUME_SAVE_MS, true);
      },
    } satisfies MusicVolumeMemory,
    /** Write a slider position the file is still missing (ADE is quitting). */
    flush: (): void => {
      if (volumeTimer) {
        clearTimeout(volumeTimer);
        volumeTimer = null;
      }
      if (!volumeDirty) return;
      try {
        writeCurrent();
      } catch (error) {
        logger?.warn("music.volume_save_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
  };
}

export type MusicSettingsStore = ReturnType<typeof createMusicSettings>;
export { createMusicSettings };

export type MusicRouter = ReturnType<typeof createMusicRouter>;

export function createMusicRouter(args: {
  apple: MusicService;
  spotify: SpotifyApp;
  settings: MusicSettingsStore;
  /** This computer can play Apple Music. Linux cannot. */
  hasApple: boolean;
  broadcast: (state: MusicState) => void;
  logger?: { info: (event: string, data?: Record<string, unknown>) => void; warn: (event: string, data?: Record<string, unknown>) => void };
}) {
  /** The Music tab is open (it called `warm` and has not called `unload` since). */
  let tabOpen = false;
  let switching: Promise<void> | null = null;

  const selected = (): MusicProvider => args.settings.get().provider ?? "apple";
  const player = () => (selected() === "spotify" ? args.spotify : args.apple);

  // Nothing is sent when it is what every window already has.
  let sent = "";
  const send = (state: MusicState) => {
    const json = JSON.stringify(state);
    if (json === sent) return;
    sent = json;
    args.broadcast(state);
  };

  const decorate = (state: MusicState): MusicState => {
    const { makeWay, spotifyMoved } = args.settings.get();
    return {
      ...state,
      provider: selected(),
      makeWay,
      ...(state.app ? { app: { ...state.app, moved: spotifyMoved } } : {}),
    };
  };

  /** Each provider's own broadcasts land here; only the selected one's reach the renderer. */
  const onState = (provider: MusicProvider) => (state: MusicState) => {
    if (selected() !== provider) return;
    send(decorate(state));
    makeWay.playerChanged();
  };

  const command = (input: MusicCommand) => player().command(input);
  const isPlaying = (): boolean => player().isPlaying();

  const makeWay = createMusicMakeWay({
    enabled: () => args.settings.get().makeWay,
    isPlaying,
    pause: () => command({ type: "pause" }),
    play: () => command({ type: "play" }),
  });

  /** Spotify is followed from the first moment something shows it. A call can come before that. */
  const known = async (): Promise<void> => {
    if (selected() === "spotify" && args.settings.get().makeWay) await args.spotify.look();
  };

  const getState = async (): Promise<MusicState> => decorate(await player().getState());

  const switchTo = async (provider: MusicProvider): Promise<void> => {
    // Two players never play at once. Unloading always stops the Apple Music player.
    if (provider === "spotify") {
      // A sign-in still open must not finish unseen.
      await args.apple.cancelSignIn().catch(() => {});
      try {
        await args.apple.unloadPlayer();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        args.logger?.warn("music.provider_pause_failed", { error: message });
        throw new Error(`${BRAND.NAME} couldn't pause Apple Music, so it stayed on Apple Music: ${message}`);
      }
    } else {
      // Spotify that will not pause is no reason to be kept away from Apple Music.
      if (args.spotify.isPlaying()) await args.spotify.command({ type: "pause" });
      args.spotify.leave();
    }
    args.settings.set({ provider });
    args.logger?.info("music.provider_selected", { provider });
    if (tabOpen && provider === "apple") await args.apple.warm();
  };

  const selectProvider = async (provider: MusicProvider): Promise<MusicState> => {
    if (switching) await switching;
    makeWay.playerUsed();
    if (provider !== args.settings.get().provider) {
      switching = switchTo(provider);
      try {
        await switching;
      } finally {
        switching = null;
      }
    }
    const state = await getState();
    send(state);
    return state;
  };

  return {
    onAppleState: onState("apple"),
    onSpotifyState: onState("spotify"),
    getState,
    selectProvider,
    warm: async () => {
      tabOpen = true;
      if (switching) await switching;
      // Music was opened where it can only be Spotify. Not before: until someone
      // opens Music, DAEX does not follow their Spotify, and never pauses it.
      if (!args.hasApple && !args.settings.get().provider) await selectProvider("spotify");
      if (selected() === "apple") return args.apple.warm();
      args.spotify.refresh(true);
    },
    command: async (input: MusicCommand) => {
      if (input.type !== "volume") makeWay.playerUsed();
      // Play for the player that is being closed would start it again.
      await switching?.catch(() => {});
      return command(input);
    },
    /** Dictation or a voice call goes on (`on`) or ended: music pauses that long. */
    hold: (who: string, on: boolean) => {
      makeWay.hold(who, on);
      if (on) void known();
    },
    /** Something else on this computer started to play. */
    otherSound: () => {
      const heard = selected();
      // A player picked while Spotify was looked up is not the one this sound is for.
      void known().then(() => {
        if (selected() === heard) makeWay.otherSound();
      });
    },
    setMakeWay: async (on: boolean) => {
      args.settings.set({ makeWay: on });
      send(await getState());
      makeWay.playerChanged();
    },
    /** The Music tab closed. The Spotify app plays on: it is not DAEX's. */
    unload: async () => {
      tabOpen = false;
      if (selected() === "spotify") return;
      makeWay.playerUsed();
      await args.apple.unloadPlayer();
    },
    /** A restart of DAEX would stop the song. The Spotify app plays on by itself. */
    restartWouldStopMusic: (): boolean => selected() === "apple" && isPlaying(),
    /** The person came back to DAEX. */
    windowFocused: () => {
      if (selected() === "spotify") args.spotify.refresh();
    },
    /** The computer goes to sleep. */
    fellAsleep: () => {
      makeWay.playerUsed();
      args.apple.fellAsleep();
    },
    /** The screen was locked. That ends a voice call too, and music must not start in an empty room. */
    screenLocked: makeWay.playerUsed,
    dispose: async () => {
      args.spotify.leave();
      await args.apple.dispose();
    },
  };
}
