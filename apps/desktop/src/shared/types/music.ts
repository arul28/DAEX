/**
 * The Music feature's contract between the main process and the renderer.
 *
 * Two providers sit behind one bridge. The state and the player's buttons are
 * the selected one's (`selectProvider`); search, the library, the queue, ratings
 * and the sign-in are always Apple Music's.
 * - Apple Music plays in a separate player host (WebView2 on Windows,
 *   WKWebView on macOS) that the main process starts on demand and unloads
 *   when idle. Catalog and library reads go straight from the main process to
 *   the Apple Music API, so browsing never needs the host.
 * - Spotify is the person's own Spotify app on this computer. The main process
 *   shows what it plays and passes Play, Pause and the like on to it. Songs are
 *   chosen in that app.
 * See docs/features/music/README.md.
 */

export const MUSIC_IPC = {
  getState: "ade.music.getState",
  warm: "ade.music.warm",
  connect: "ade.music.connect",
  disconnect: "ade.music.disconnect",
  command: "ade.music.command",
  queue: "ade.music.queue",
  search: "ade.music.search",
  library: "ade.music.library",
  home: "ade.music.home",
  recent: "ade.music.recent",
  tracks: "ade.music.tracks",
  artist: "ade.music.artist",
  artistShelf: "ade.music.artistShelf",
  rating: "ade.music.rating",
  setRating: "ade.music.setRating",
  charts: "ade.music.charts",
  account: "ade.music.account",
  unload: "ade.music.unload",
  showSignIn: "ade.music.showSignIn",
  cancelSignIn: "ade.music.cancelSignIn",
  selectProvider: "ade.music.selectProvider",
  openSpotify: "ade.music.openSpotify",
  allowSpotify: "ade.music.allowSpotify",
  spotifyIcon: "ade.music.spotifyIcon",
  hold: "ade.music.hold",
  setMakeWay: "ade.music.setMakeWay",
  stateEvent: "ade.music.state",
} as const;

export type MusicProvider = "apple" | "spotify";

/** The Spotify app on this computer, as far as DAEX can reach it. */
export type MusicAppState = {
  /**
   * - `missing`: it is not installed.
   * - `ask`: macOS has to ask the person first whether DAEX may control it.
   * - `refused`: the answer was no; only System Settings changes that.
   * - `idle`: it is closed, or has no song loaded.
   * - `ready`: it has a song.
   */
  status: "missing" | "ask" | "refused" | "idle" | "ready";
  /** What the app lets others do right now. */
  can: { next: boolean; previous: boolean; seek: boolean; shuffle: boolean; repeat: boolean; repeatOne: boolean; volume: boolean };
  /** This person used Spotify through a DAEX sign-in, which is gone. */
  moved?: boolean;
};

/**
 * Where the feature stands, in the order a user meets it.
 * - `unsupported`: this platform has no player host (Apple Music off Windows and macOS).
 * - `unavailable`: no developer token (signed out of ADE, the token service is
 *   down, or the host binary is missing). `message` says which.
 * - `ready`: catalog works. `authorized` says whether the library and playback do.
 */
export type MusicAvailability = "unsupported" | "unavailable" | "ready";

/** The player host's own lifecycle. `suspended` = unloaded with a track kept to resume. */
export type MusicHostStatus = "stopped" | "starting" | "running" | "suspended" | "failed";

export type MusicPlaybackState =
  | "none"
  | "loading"
  | "playing"
  | "paused"
  | "stopped"
  | "ended"
  | "seeking"
  | "waiting"
  | "stalled"
  | "completed";

export type MusicItemKind = "song" | "album" | "playlist" | "artist" | "station";

export type MusicArtwork = {
  /** Apple's template, with `{w}` and `{h}` placeholders, or one picture. Use `musicArtworkUrl()`. */
  url: string;
  width: number | null;
  height: number | null;
  bgColor: string | null;
};

export type MusicItem = {
  /** The id to play: a catalog id or a library id (`i.…`, `l.…`, `p.…`). */
  id: string;
  kind: MusicItemKind;
  title: string;
  /** Artist for songs and albums, curator or "Playlist" for playlists. */
  subtitle: string;
  album: string | null;
  artwork: MusicArtwork | null;
  durationMs: number | null;
  /** True for an item from the user's library. */
  library: boolean;
  /** The catalog id behind a library item, when Apple provides it. Ratings use it. */
  catalogId: string | null;
  trackCount: number | null;
  releaseYear: number | null;
  explicit: boolean;
  /** What a list can be sorted by, where the service says it. */
  genre?: string;
  releaseDate?: string;
  disc?: number;
  track?: number;
  addedAt?: string;
  /** The playlist of the listener's favorites: Apple lists it before all others. */
  favorites?: boolean;
  /** A music video in a list of songs. It is shown in its place, but does not play here. */
  video?: boolean;
};

export type MusicNowPlaying = {
  id: string;
  title: string;
  artist: string;
  album: string;
  artwork: MusicArtwork | null;
  durationMs: number | null;
  library: boolean;
  catalogId: string | null;
  /** The artist's catalog id, when the player knows it. */
  artistId?: string | null;
};

export type MusicRepeatMode = 0 | 1 | 2; // none, one, all

export type MusicState = {
  /** The provider this state describes (the selected one). Absent means Apple Music. */
  provider?: MusicProvider;
  /** The Spotify app; present while it is the selected provider. */
  app?: MusicAppState;
  availability: MusicAvailability;
  /** Why the feature is unavailable or what last failed, in plain words. */
  message: string | null;
  /** The user connected Apple Music (a Music-User-Token is stored). */
  authorized: boolean;
  /** A Connect Apple Music sign-in window is open. */
  connecting: boolean;
  host: {
    status: MusicHostStatus;
    pid: number | null;
    /** When the idle unload fires, epoch ms; null while playing or stopped. */
    unloadAt: number | null;
  };
  playback: {
    state: MusicPlaybackState;
    isPlaying: boolean;
    /** Seconds at `positionAt`. Interpolate with `musicPositionNow()` while playing. */
    position: number;
    positionAt: number;
    duration: number;
    nowPlaying: MusicNowPlaying | null;
    queuePosition: number;
    queueLength: number;
    shuffle: boolean;
    repeat: MusicRepeatMode;
    volume: number;
  };
  /** Music pauses for dictation, voice calls and browser tabs with sound. Present whenever `provider` is. */
  makeWay?: boolean;
  /** Bumps whenever the queue's items or position change, so views refetch. */
  queueRevision: number;
};

export type MusicCommand =
  | { type: "toggle" }
  | { type: "play" }
  | { type: "pause" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; position: number }
  | { type: "volume"; value: number }
  | { type: "shuffle"; on: boolean }
  | { type: "repeat"; mode: MusicRepeatMode }
  | { type: "playAt"; index: number }
  /**
   * Play these songs as the new queue: the whole list, in its order. Without
   * `index` it starts with the first song, or with any song when shuffle is on.
   * `artists` go with `ids` (shuffle keeps them apart). `source` is where the
   * list comes from when that is one of Apple's lists in Apple's order, and
   * `more` where the songs that are not in `ids` yet start in it.
   */
  | { type: "playItems"; ids: string[]; artists?: string[]; index?: number; shuffle?: boolean; source?: MusicSongList; more?: number }
  /** Play an album, a playlist, a station or the library's songs. */
  | { type: "playCollection"; kind: MusicSongList["kind"] | "station"; id: string; shuffle?: boolean }
  | { type: "playNext"; ids: string[] }
  | { type: "playLater"; ids: string[] }
  /** Change what comes after the song that plays. */
  | { type: "editQueue"; edit: MusicQueueEdit };

/**
 * One change to Up Next. `index` counts in `MusicQueue.items`; `id` is the song
 * that was there when the list was drawn, because the queue may have moved on.
 * `to` is where the song ends up.
 */
export type MusicQueueEdit =
  | { op: "remove"; index: number; id: string }
  | { op: "move"; index: number; id: string; to: number }
  | { op: "clear" };

export type MusicCommandResult = { ok: true } | { ok: false; error: string };

/** `editable`: `editQueue` works on it (not for a station, or while the player is unloaded). */
export type MusicQueue = { position: number; items: MusicItem[]; editable: boolean };

export type MusicSearchScope = "catalog" | "library";

export type MusicSearchResult = {
  songs: MusicItem[];
  albums: MusicItem[];
  playlists: MusicItem[];
  artists: MusicItem[];
};

export type MusicLibraryKind = "playlists" | "albums" | "songs";

/**
 * The orders Apple can read library songs and albums in, next to its own (by
 * title). Apple's website uses them; Apple's documentation does not name them.
 */
export const MUSIC_LIBRARY_SORTS = ["-name", "dateAdded", "-dateAdded"] as const;
export type MusicLibrarySort = (typeof MUSIC_LIBRARY_SORTS)[number];

/** A list of songs at Apple: an album, a playlist, or all songs of the library (`id` is empty then). */
export type MusicSongList = { kind: "album" | "playlist" | "songs"; id: string; library: boolean; sort?: MusicLibrarySort };

/** The id Apple's player can queue for this song, or null (a library song that is not in the catalog, a video). */
export function queueableId(item: MusicItem): string | null {
  if (item.video) return null;
  return item.library ? item.catalogId : item.id;
}

/** An album or playlist is read up to this many songs, 100 per page. */
export const MUSIC_MAX_COLLECTION_TRACKS = 10_000;

export type MusicPage = {
  items: MusicItem[];
  /** Offset for the next page, or null at the end. */
  nextOffset: number | null;
  total: number | null;
};

/** A titled row of albums, playlists and stations on the Home page. */
export type MusicShelf = { id: string; title: string; items: MusicItem[] };

export type MusicRecent = { containers: MusicItem[]; tracks: MusicItem[] };

/** An artist, by its own catalog id or by the catalog id of a song or album it made. */
export type MusicArtistRef = { by: "artist" | "song" | "album"; id: string };

/** The artist's shelves that can be too long for one answer. */
export type MusicArtistShelf = "albums" | "singles";

/** Everything the artist page shows, read from Apple in one request. */
export type MusicArtistPage = {
  artist: MusicItem;
  topSongs: MusicItem[];
  latestRelease: MusicItem | null;
  albums: MusicPage;
  singles: MusicPage;
  playlists: MusicItem[];
  similar: MusicItem[];
  /** The artist's own station, when Apple has one. */
  station: MusicItem | null;
};

/** Popular catalog items for the storefront; needs only the developer token. */
export type MusicCharts = { songs: MusicItem[]; albums: MusicItem[]; playlists: MusicItem[] };

/** The connected account, as far as Apple's API says. */
export type MusicAccount = { storefront: { id: string; name: string | null } | null };

export type MusicConnectResult = { ok: true } | { ok: false; error: string; cancelled?: boolean };

/** What `window.ade.music` exposes to the renderer. */
export type MusicBridge = {
  getState: () => Promise<MusicState>;
  /** Start the player host ahead of a play (the Music tab calls this on open). */
  warm: () => Promise<void>;
  connect: () => Promise<MusicConnectResult>;
  disconnect: () => Promise<void>;
  command: (command: MusicCommand) => Promise<MusicCommandResult>;
  queue: () => Promise<MusicQueue>;
  search: (args: { term: string; scope: MusicSearchScope; limit?: number }) => Promise<MusicSearchResult>;
  /** One page of the library. `sort`: songs and albums only. */
  library: (args: { kind: MusicLibraryKind; offset?: number; limit?: number; sort?: MusicLibrarySort }) => Promise<MusicPage>;
  /** What Apple recommends to this listener, row by row. */
  home: () => Promise<MusicShelf[]>;
  recent: () => Promise<MusicRecent>;
  /** One page of an album's or playlist's songs (`limit` up to 100); read on with `nextOffset`. */
  tracks: (args: { kind: "album" | "playlist"; id: string; library: boolean; offset?: number; limit?: number }) => Promise<MusicPage>;
  /** An artist's page; null when Apple has none for it. */
  artist: (ref: MusicArtistRef) => Promise<MusicArtistPage | null>;
  /** The next part of one shelf of that page (`offset` from its `nextOffset`). */
  artistShelf: (args: { id: string; shelf: MusicArtistShelf; offset: number }) => Promise<MusicPage>;
  /** The like state of a song: true liked, false disliked, null neither. */
  rating: (args: { id: string; library: boolean }) => Promise<boolean | null>;
  setRating: (args: { id: string; library: boolean; liked: boolean | null }) => Promise<void>;
  /** Popular albums, playlists and songs (works before Connect). */
  charts: () => Promise<MusicCharts>;
  /** The connected account's storefront (region); null fields before Connect. */
  account: () => Promise<MusicAccount>;
  /** Stop playback and unload the player now, keeping the queue to resume. */
  unload: () => Promise<void>;
  /** Bring Apple's sign-in window to the front while Connect waits. */
  showSignIn: () => Promise<void>;
  /** Close Apple's sign-in window, which ends Connect as cancelled. */
  cancelSignIn: () => Promise<void>;
  /** Switch provider: pauses the one playing, remembers the choice, resolves with the new state. */
  selectProvider: (provider: MusicProvider) => Promise<MusicState>;
  /** Bring the Spotify app on this computer to the front, or start it. */
  openSpotify: () => Promise<void>;
  /** macOS: ask the person now whether DAEX may control Spotify. */
  allowSpotify: () => Promise<MusicCommandResult>;
  /** The icon of the Spotify app on this computer, as a data URL, or null. */
  spotifyIcon: () => Promise<string | null>;
  /** This window is in a voice call (or no longer): music pauses that long. */
  hold: (on: boolean) => Promise<void>;
  setMakeWay: (on: boolean) => Promise<void>;
  onState: (cb: (state: MusicState) => void) => () => void;
};

/** The cover at a pixel size (use 2x the CSS size). */
export function musicArtworkUrl(artwork: MusicArtwork | null | undefined, size: number): string | null {
  if (!artwork?.url) return null;
  const px = String(Math.max(16, Math.round(size)));
  return artwork.url.replace("{w}", px).replace("{h}", px).replace("{f}", "jpg").replace("{c}", "bb");
}

/** Playing was asked for, but the sound stopped to load more of the song. */
const HELD_STATES: ReadonlySet<MusicPlaybackState> = new Set(["waiting", "stalled", "seeking"]);

/** The playback position now, interpolated from the last report while playing. */
export function musicPositionNow(playback: MusicState["playback"], now = Date.now()): number {
  if (!playback.isPlaying || HELD_STATES.has(playback.state)) return playback.position;
  const advanced = playback.position + Math.max(0, now - playback.positionAt) / 1000;
  return playback.duration > 0 ? Math.min(playback.duration, advanced) : advanced;
}
