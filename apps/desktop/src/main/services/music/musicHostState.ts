import type { MusicItem, MusicNowPlaying, MusicPlaybackState } from "../../../shared/types/music";

/** What the Apple Music player says about itself (`player.js` writes it), and the same in DAEX's own words. */

export type HostSnapshot = {
  ids: string[];
  index: number;
  position: number;
  nowPlaying: HostItem | null;
};

export type HostItem = {
  id: string;
  type: string | null;
  title: string;
  artist: string;
  album: string;
  artwork: MusicNowPlaying["artwork"];
  durationMs: number | null;
  catalogId: string | null;
  artistId?: string | null;
  isLibrary: boolean;
};

export type HostState = {
  ready?: boolean;
  authorized?: boolean;
  state?: string;
  isPlaying?: boolean;
  time?: number;
  duration?: number;
  queuePosition?: number;
  queueLength?: number;
  repeat?: number;
  volume?: number;
  nowPlaying?: HostItem | null;
};

export const PLAYBACK_STATES = new Set<MusicPlaybackState>([
  "none", "loading", "playing", "paused", "stopped", "ended", "seeking", "waiting", "stalled", "completed",
]);

export const toNowPlaying = (item: HostItem | null | undefined): MusicNowPlaying | null =>
  item
    ? {
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      artwork: item.artwork ?? null,
      durationMs: item.durationMs ?? null,
      library: item.isLibrary,
      catalogId: item.catalogId ?? null,
      artistId: item.artistId ?? null,
    }
    : null;

export const toItem = (item: HostItem): MusicItem => ({
  id: item.id,
  kind: "song",
  title: item.title,
  subtitle: item.artist,
  album: item.album || null,
  artwork: item.artwork ?? null,
  durationMs: item.durationMs ?? null,
  library: item.isLibrary,
  catalogId: item.catalogId ?? null,
  trackCount: null,
  releaseYear: null,
  explicit: false,
});

/** The id a song is queued by, as `player.js` says it. */
export const songId = (item: HostItem): string => item.catalogId ?? item.id;
