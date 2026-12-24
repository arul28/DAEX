import { useEffect, useState } from "react";
import { create } from "zustand";

import {
  musicArtworkUrl,
  musicPositionNow,
  type MusicCommand,
  type MusicCommandResult,
  type MusicConnectResult,
  type MusicNowPlaying,
  type MusicQueueEdit,
  type MusicRepeatMode,
  type MusicSongList,
  type MusicState,
} from "../../../shared/types/music";
import { isWebClientMode } from "../../lib/webClientMode";
import { markFoundHere } from "../../onboarding/foundFeatures";
import { BRAND } from "../../../shared/brand";

/**
 * The renderer's one view of the music: Apple Music, or the Spotify app. Every
 * surface reads it: the Music tab, the top-bar mini player, and the home page's
 * Now Playing widget.
 *
 * - `useMusicState(selector)`: the live `MusicState` (null until the first read).
 * - `useMusicNowPlaying()`: just what a compact player needs.
 * - `useMusicPosition()`: the playback second, ticking while playing.
 * - `musicActions`: transport, queue, Connect, and `open()` for the Music tab.
 *
 * One IPC subscription serves every component, opened the first time any of
 * them mounts. The main process pushes state when it changes; while a song
 * plays steadily nothing is pushed, and the position hook interpolates from the
 * last push.
 */

type Store = {
  state: MusicState | null;
  lastError: string | null;
  /** `lastError` is a failed Connect, so "Try again" connects again instead of re-reading state. */
  lastErrorFromConnect: boolean;
  /** Love state per rating id, shared by every Love button. */
  likes: Record<string, boolean | null>;
  /** Moves when `likes` is emptied, so the song that plays is read again. */
  likesEpoch: number;
};

const useMusicStore = create<Store>(() => ({ state: null, lastError: null, lastErrorFromConnect: false, likes: {}, likesEpoch: 0 }));

/** The last state the main process sent. `state` is this, unless a dev preview is on. */
let realState: MusicState | null = null;

function sameNowPlaying(a: MusicNowPlaying | null, b: MusicNowPlaying | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.durationMs === b.durationMs &&
    a.library === b.library &&
    a.catalogId === b.catalogId &&
    a.artwork?.url === b.artwork?.url &&
    a.artwork?.bgColor === b.artwork?.bgColor
  );
}

/**
 * Keep the previous objects for the parts that did not change. Every push is a
 * fresh object; reusing `nowPlaying` and `host` keeps selectors on them stable,
 * so a position re-anchor re-renders only position readers.
 */
function share(prev: MusicState | null, next: MusicState | null): MusicState | null {
  if (!prev || !next) return next;
  const nowPlaying = sameNowPlaying(prev.playback.nowPlaying, next.playback.nowPlaying)
    ? prev.playback.nowPlaying
    : next.playback.nowPlaying;
  const host =
    prev.host.status === next.host.status && prev.host.pid === next.host.pid && prev.host.unloadAt === next.host.unloadAt
      ? prev.host
      : next.host;
  if (nowPlaying === next.playback.nowPlaying && host === next.host) return next;
  return { ...next, host, playback: { ...next.playback, nowPlaying } };
}

function publish(): void {
  const next = devPreview ? previewState(realState, devPreview) : realState;
  useMusicStore.setState((s) => ({ state: share(s.state, next) }));
}

let subscribed = false;
function ensureSubscription(): void {
  if (subscribed) return;
  const bridge = musicBridge();
  if (!bridge) return;
  subscribed = true;
  bridge.onState((state) => {
    const before = realState;
    realState = state;
    // Spotify plays something else, or is open again: what went wrong before that is over.
    if (state.app && (before?.app?.status !== state.app.status || before.playback.nowPlaying?.id !== state.playback.nowPlaying?.id)) musicActions.clearError();
    publish();
  });
  void bridge.getState().then(
    (state) => {
      // An event that arrived first is newer than this read.
      if (realState) return;
      realState = state;
      publish();
    },
    (error: unknown) => useMusicStore.setState({ lastError: friendlyMusicError(error instanceof Error ? error.message : String(error)), lastErrorFromConnect: false }),
  );
  if (import.meta.env.DEV) installDevPreview();
}

function musicBridge() {
  if (typeof window === "undefined" || isWebClientMode()) return null;
  return window.ade?.music ?? null;
}

/** Music exists in this window (desktop app with the bridge). */
export function musicAvailable(): boolean {
  return musicBridge() !== null;
}

export function useMusicState<T>(selector: (state: MusicState | null) => T): T {
  useEffect(ensureSubscription, []);
  return useMusicStore((s) => selector(s.state));
}

/** The state right now, for code that lists things when it is opened and does not follow the song. */
export function readMusicState(): MusicState | null {
  ensureSubscription();
  return useMusicStore.getState().state;
}

export function useMusicLastError(): string | null {
  return useMusicStore((s) => s.lastError);
}

export type MusicNowPlayingView = {
  /** False on platforms or windows without Music. */
  available: boolean;
  nowPlaying: MusicNowPlaying | null;
  isPlaying: boolean;
  /** The player is loading or buffering. */
  busy: boolean;
  duration: number;
  /** Artwork URL at a CSS pixel size (2x is applied for you). */
  artworkUrl: (cssPx: number) => string | null;
};

export function useMusicNowPlaying(): MusicNowPlayingView {
  // Primitive selectors: a once-a-second position push does not re-render callers.
  const hasState = useMusicState((s) => s !== null);
  const supported = useMusicState((s) => s?.availability !== "unsupported");
  const nowPlaying = useMusicState((s) => s?.playback.nowPlaying ?? null);
  const isPlaying = useMusicState((s) => Boolean(s?.playback.isPlaying));
  const playbackState = useMusicState((s) => s?.playback.state ?? "none");
  const duration = useMusicState((s) => s?.playback.duration ?? 0);
  return {
    available: hasState && supported && musicAvailable(),
    nowPlaying,
    isPlaying,
    busy: playbackState === "loading" || playbackState === "waiting" || playbackState === "stalled",
    duration,
    artworkUrl: (cssPx: number) => musicArtworkUrl(nowPlaying?.artwork, cssPx * 2),
  };
}

/** The playback position in seconds, re-rendering every `intervalMs` while playing. */
export function useMusicPosition(intervalMs = 500): number {
  const playback = useMusicState((s) => s?.playback ?? null);
  // The time is state, not read while drawing: the React Compiler keeps the
  // result until an input changes, and the clock would stand still.
  const [now, setNow] = useState(() => Date.now());
  const playing = Boolean(playback?.isPlaying);
  useEffect(() => {
    if (!playing) return undefined;
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [playing, intervalMs]);
  // A position that came after the last tick is newer than `now`.
  return playback ? musicPositionNow(playback, Math.max(now, playback.positionAt)) : 0;
}

/**
 * Plain words for a Music failure. Raw exception text (IPC wrappers, Electron
 * internals, HTTP codes) never reaches the Music UI: known causes get their own
 * sentence and anything else a generic one.
 */
export function friendlyMusicError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (realState?.provider === "spotify") {
    const clean = raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "").trim();
    return /[{}<>]|\bat \S+ \(|^TypeError|^Error:|exception/i.test(clean) || clean.length > 300
      ? "Something went wrong with Spotify. Try again." : clean;
  }
  const text = raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "").trim();
  const rules: Array<[RegExp, string]> = [
    [/safeStorage|decrypt|ciphertext|credential/i, `${BRAND.NAME} couldn't read your saved Apple Music sign-in. Connect again to fix it.`],
    [/cancel/i, "Sign-in was cancelled."],
    [/already open/i, "The Apple sign-in window is already open."],
    [/closed before it finished/i, "The Apple sign-in window was closed before it finished."],
    [/connect again|401/i, "Apple Music needs you to connect again."],
    [/subscription|403/i, "Playing full songs needs an Apple Music subscription."],
    [/connect apple music to play/i, "Connect Apple Music to play songs."],
    [/connect apple music to see/i, "Connect Apple Music to see your library."],
    [/rate limit|429/i, "Apple Music is busy right now. Try again in a minute."],
    [/timed? ?out|timeout|took too long|didn't load in time/i, "Apple Music took too long to answer. Try again."],
    [/reach|network|fetch failed|ENOTFOUND|ECONN|offline|connection/i, "Couldn't reach Apple Music. Check your connection and try again."],
    [/musickit/i, "Couldn't load Apple's music player. Check your connection and try again."],
    [/couldn't find|404/i, "Apple Music couldn't find that."],
  ];
  for (const [pattern, message] of rules) if (pattern.test(text)) return message;
  // Already a sentence written for people (the main process writes these).
  const looksRaw = /Error|exception|\bat \S+ \(|[{}<>]|_[A-Z]{3,}|^[A-Z_]{4,}/.test(text) || text.length > 140;
  return looksRaw ? "Something went wrong with Apple Music. Try again." : text;
}

/** The Music tab in the top bar, set by the app shell: `open` goes there, `show` only puts it in the bar. */
let musicTab: { open: () => void; show: () => void } | null = null;
export function setMusicTab(tab: typeof musicTab): void {
  musicTab = tab;
}

/** Commands that can start the music, from anywhere in the app. */
const STARTS: ReadonlySet<MusicCommand["type"]> = new Set(["play", "toggle", "next", "previous", "playAt", "playItems", "playCollection"]);

let playbackCommands = 0;
/** Moves with every command that starts or pauses music: a play that waited until now is no longer wanted then. */
export const musicPlaybackCommands = () => playbackCommands;

async function run(command: MusicCommand): Promise<MusicCommandResult> {
  if (STARTS.has(command.type) || command.type === "pause") playbackCommands += 1;
  // Apple Music only plays with its tab in the bar: that is where it is stopped from.
  if (STARTS.has(command.type) && realState?.provider !== "spotify") musicTab?.show();
  if (devPreview) return applyPreviewCommand(command);
  const bridge = musicBridge();
  if (!bridge) return { ok: false, error: "Music isn't available in this window." };
  const result = await bridge.command(command).catch((error: unknown) => ({
    ok: false as const,
    error: error instanceof Error ? error.message : String(error),
  }));
  useMusicStore.setState({ lastError: result.ok ? null : friendlyMusicError(result.error), lastErrorFromConnect: false });
  // Playback was asked for and the player took it.
  if (result.ok && (
    command.type === "play"
    || command.type === "toggle"
    || command.type === "playAt"
    || command.type === "playItems"
    || command.type === "playCollection"
  )) markFoundHere("music");
  return result;
}


async function updateMusic(action: () => Promise<unknown>, returnsState = false): Promise<void> {
  try {
    const result = await action();
    realState = returnsState ? result as MusicState : await musicBridge()!.getState();
    useMusicStore.setState((s) => ({ likes: {}, likesEpoch: s.likesEpoch + 1, lastError: null, lastErrorFromConnect: false }));
    likeReads.clear();
    publish();
  } catch (error) {
    useMusicStore.setState({ lastError: friendlyMusicError(error instanceof Error ? error.message : String(error)), lastErrorFromConnect: false });
  }
}

/** Counts provider picks, so a slower earlier one cannot overwrite a later one. */
let selectSeq = 0;

export const musicActions = {
  selectProvider: (provider: "apple" | "spotify") => {
    // Two quick picks: only the last one's answer may set the state.
    const seq = ++selectSeq;
    return updateMusic(async () => {
      if (devPreview) { devPreview = null; try { window.localStorage.removeItem(DEV_PREVIEW_KEY); } catch { /* Optional storage. */ } }
      const next = await musicBridge()!.selectProvider(provider);
      return seq === selectSeq ? next : musicBridge()!.getState();
    }, true);
  },
  /** Bring the Spotify app to the front, or start it. */
  openSpotify: () => {
    void musicBridge()?.openSpotify().catch(() => useMusicStore.setState({ lastError: "The Spotify app didn't open. Is it installed?", lastErrorFromConnect: false }));
  },
  /** macOS: ask the person now whether DAEX may control Spotify. */
  allowSpotify: async (): Promise<void> => {
    const result = await musicBridge()?.allowSpotify().catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (result) useMusicStore.setState({ lastError: result.ok ? null : friendlyMusicError(result.error), lastErrorFromConnect: false });
  },
  toggle: () => run({ type: "toggle" }),
  /** Play or pause; with no song loaded there is nothing to play, so show the Music tab. */
  toggleOrOpen: () => {
    ensureSubscription();
    if (realState && !realState.playback.nowPlaying) musicActions.open();
    else void run({ type: "toggle" });
  },
  play: () => run({ type: "play" }),
  pause: () => run({ type: "pause" }),
  next: () => run({ type: "next" }),
  previous: () => run({ type: "previous" }),
  seek: (position: number) => run({ type: "seek", position }),
  setVolume: (value: number) => run({ type: "volume", value }),
  setShuffle: (on: boolean) => run({ type: "shuffle", on }),
  setRepeat: (mode: MusicRepeatMode) => run({ type: "repeat", mode }),
  playAt: (index: number) => run({ type: "playAt", index }),
  playItems: (songs: Omit<Extract<MusicCommand, { type: "playItems" }>, "type">) => run({ type: "playItems", ...songs }),
  playCollection: (kind: MusicSongList["kind"] | "station", id: string, shuffle?: boolean) =>
    run({ type: "playCollection", kind, id, shuffle }),
  playNext: (ids: string[]) => run({ type: "playNext", ids }),
  playLater: (ids: string[]) => run({ type: "playLater", ids }),
  editQueue: (edit: MusicQueueEdit) => run({ type: "editQueue", edit }),
  connect: async (): Promise<MusicConnectResult> => {
    const bridge = musicBridge();
    if (!bridge) return { ok: false, error: "Music isn't available in this window." };
    const result = await bridge.connect().catch((error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
      cancelled: false,
    }));
    const failed = !result.ok && !result.cancelled;
    useMusicStore.setState({ lastError: failed ? friendlyMusicError(result.error) : null, lastErrorFromConnect: failed });
    return result;
  },
  /** Bring Apple's sign-in window to the front (it can open behind ADE). */
  showSignIn: () => {
    void musicBridge()?.showSignIn().catch(() => {});
  },
  /** Close Apple's sign-in window, which cancels Connect. */
  cancelSignIn: () => {
    void musicBridge()?.cancelSignIn().catch(() => {});
  },
  /** The Music tab closed: pause and unload the player, keeping the queue to resume. The Spotify app plays on. */
  unload: () => {
    void musicBridge()?.unload().catch(() => {});
  },
  disconnect: async () => {
    await updateMusic(() => musicBridge()!.disconnect());
  },
  /** Start the player ahead of a play. Cheap when it is already running. */
  warm: () => {
    void musicBridge()?.warm().catch((error: unknown) => useMusicStore.setState({ lastError: friendlyMusicError(error instanceof Error ? error.message : String(error)), lastErrorFromConnect: false }));
  },
  /** Whether music pauses for dictation, voice calls and browser tabs with sound. */
  setMakeWay: (on: boolean) => void musicBridge()?.setMakeWay(on).catch(() => {}),
  /** Show the Music tab. */
  open: () => {
    musicTab?.open();
  },
  clearError: () => useMusicStore.setState({ lastError: null, lastErrorFromConnect: false }),
  /** "Try again" on the error banner: Connect again after a failed Connect, otherwise re-read the state. */
  retry: () => {
    const fromConnect = useMusicStore.getState().lastErrorFromConnect;
    useMusicStore.setState({ lastError: null, lastErrorFromConnect: false });
    void (fromConnect ? musicActions.connect() : musicActions.refresh());
  },
  /** Check again that Music works, for example after a fixed connection, and read the state. */
  refresh: async () => {
    const bridge = musicBridge();
    if (!bridge) return;
    await updateMusic(() => bridge.warm());
  },
};

export type MusicLikeView = {
  /** True liked, false disliked, null neither (or not read yet). */
  liked: boolean | null;
  /** A song is loaded and Apple Music is connected. */
  canLike: boolean;
  toggle: () => void;
};

/** The Love state of the song that is playing, read from Apple once per song and toggled in place. */
export function useMusicLike(): MusicLikeView {
  const nowPlaying = useMusicState((s) => s?.playback.nowPlaying ?? null);
  const authorized = useMusicState((s) => Boolean(s?.authorized));
  const ratingId = nowPlaying ? (nowPlaying.catalogId ?? nowPlaying.id) : null;
  const ratingLibrary = Boolean(nowPlaying && !nowPlaying.catalogId && nowPlaying.library);
  const liked = useMusicStore((s) => (ratingId ? (s.likes[ratingId] ?? null) : null));
  const epoch = useMusicStore((s) => s.likesEpoch);
  useEffect(() => {
    if (ratingId && authorized) loadLike(ratingId, ratingLibrary);
  }, [authorized, ratingId, ratingLibrary, epoch]);
  return {
    liked,
    canLike: Boolean(ratingId && authorized),
    toggle: () => {
      if (!ratingId) return;
      const before = liked;
      const next = liked === true ? null : true;
      setLike(ratingId, next);
      if (devPreview) return;
      musicBridge()
        ?.setRating({ id: ratingId, library: ratingLibrary, liked: next })
        .catch((error: unknown) => {
          setLike(ratingId, before);
          useMusicStore.setState({ lastError: friendlyMusicError(error instanceof Error ? error.message : String(error)), lastErrorFromConnect: false });
        });
    },
  };
}

function setLike(id: string, liked: boolean | null): void {
  useMusicStore.setState((s) => ({ likes: { ...s.likes, [id]: liked } }));
}

const likeReads = new Set<string>();
function loadLike(id: string, library: boolean): void {
  if (likeReads.has(id) || devPreview) return;
  likeReads.add(id);
  musicBridge()
    ?.rating({ id, library })
    .then(
      (value) => {
        if (!(id in useMusicStore.getState().likes)) setLike(id, value);
      },
      () => likeReads.delete(id),
    );
}

/* ---------- Dev-only player preview ----------
 * Playback needs an Apple Music sign-in, so a dev build can render the player
 * with a catalog song's metadata without playing anything:
 *   window.__adeMusicPreview("Clair de Lune")   // remembered in localStorage "ade.music.devPreview"
 *   window.__adeMusicPreview(null)              // back to the real state
 * Transport commands then act on the preview locally. `import.meta.env.DEV` is
 * false in a packaged build, so the install call is compiled out and none of
 * this runs there.
 */

type MusicPreview = { playback: MusicState["playback"] };
let devPreview: MusicPreview | null = null;
const DEV_PREVIEW_KEY = "ade.music.devPreview";

function previewState(base: MusicState | null, preview: MusicPreview): MusicState {
  return {
    availability: "ready",
    message: null,
    connecting: false,
    queueRevision: 0,
    ...base,
    authorized: true,
    host: { status: "running", pid: null, unloadAt: null },
    playback: preview.playback,
  };
}

function applyPreviewCommand(command: MusicCommand): MusicCommandResult {
  if (!devPreview) return { ok: true };
  const now = Date.now();
  const playback = devPreview.playback;
  const position = musicPositionNow(playback, now);
  const set = (patch: Partial<MusicState["playback"]>) => {
    devPreview = { playback: { ...playback, position, positionAt: now, ...patch } };
    publish();
  };
  switch (command.type) {
    case "toggle":
      set({ isPlaying: !playback.isPlaying, state: playback.isPlaying ? "paused" : "playing" });
      break;
    case "play":
      set({ isPlaying: true, state: "playing" });
      break;
    case "pause":
      set({ isPlaying: false, state: "paused" });
      break;
    case "seek":
      set({ position: Math.max(0, Math.min(playback.duration, command.position)) });
      break;
    case "volume":
      set({ volume: Math.max(0, Math.min(1, command.value)) });
      break;
    case "shuffle":
      set({ shuffle: command.on });
      break;
    case "repeat":
      set({ repeat: command.mode });
      break;
    case "previous":
      set({ position: 0 });
      break;
    default:
      break;
  }
  return { ok: true };
}

async function startDevPreview(term: string | null): Promise<string> {
  if (!term) {
    devPreview = null;
    window.localStorage.removeItem(DEV_PREVIEW_KEY);
    publish();
    return "preview off";
  }
  const bridge = musicBridge();
  if (!bridge) return "no music bridge";
  const result = await bridge.search({ term, scope: "catalog", limit: 5 });
  const song = result.songs[0];
  if (!song) return `no catalog song for "${term}"`;
  window.localStorage.setItem(DEV_PREVIEW_KEY, term);
  const duration = song.durationMs ? song.durationMs / 1000 : 210;
  devPreview = {
    playback: {
      state: "playing",
      isPlaying: true,
      position: Math.min(duration * 0.38, duration - 5),
      positionAt: Date.now(),
      duration,
      nowPlaying: {
        id: song.id,
        title: song.title,
        artist: song.subtitle,
        album: song.album ?? "",
        artwork: song.artwork,
        durationMs: song.durationMs,
        library: false,
        catalogId: song.id,
      },
      queuePosition: 0,
      queueLength: 12,
      shuffle: false,
      repeat: 0,
      volume: 0.72,
    },
  };
  publish();
  return `previewing ${song.title} - ${song.subtitle}`;
}

function installDevPreview(): void {
  (window as unknown as { __adeMusicPreview?: typeof startDevPreview }).__adeMusicPreview = startDevPreview;
  const saved = window.localStorage.getItem(DEV_PREVIEW_KEY);
  if (saved) void startDevPreview(saved).catch(() => {});
}

export function formatMusicTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}
