import { BRAND } from "../shared/brand";
import type { MusicBridge, MusicProvider, MusicState } from "../shared/types/music";

/** Signed-out UI preview only. This never signs in, opens Spotify or plays audio. */
export function createBrowserMockMusic(): MusicBridge {
  let provider: MusicProvider = "apple";
  const listeners = new Set<(state: MusicState) => void>();
  const state = (): MusicState => ({
    provider,
    availability: "ready",
    authorized: false,
    connecting: false,
    message: null,
    ...(provider === "spotify"
      ? { app: { status: "idle", can: { next: true, previous: true, seek: false, shuffle: false, repeat: false, repeatOne: false, volume: false } } }
      : {}),
    host: { status: "stopped", pid: null, unloadAt: null },
    playback: { state: "none", isPlaying: false, position: 0, positionAt: 0, duration: 0, nowPlaying: null, queuePosition: -1, queueLength: 0, shuffle: false, repeat: 0, volume: 1 },
    queueRevision: 0,
  });
  const emit = () => { for (const listener of listeners) listener(state()); };
  const unavailable = async () => ({ ok: false as const, error: `Music sign-in and playback need the ${BRAND.NAME} desktop app. This is a browser preview.` });
  return {
    getState: async () => state(),
    selectProvider: async (next) => { provider = next; emit(); return state(); },
    openSpotify: async () => {},
    allowSpotify: unavailable,
    spotifyIcon: async () => null,
    warm: async () => {},
    connect: unavailable,
    disconnect: async () => {},
    command: unavailable,
    queue: async () => ({ position: -1, items: [], editable: false }),
    search: async () => ({ songs: [], albums: [], playlists: [], artists: [] }),
    library: async () => ({ items: [], nextOffset: null, total: 0 }),
    home: async () => [],
    recent: async () => ({ containers: [], tracks: [] }),
    tracks: async () => ({ items: [], nextOffset: null, total: 0 }),
    artist: async () => null,
    artistShelf: async () => ({ items: [], nextOffset: null, total: null }),
    rating: async () => null,
    setRating: async () => {},
    charts: async () => ({ songs: [], albums: [], playlists: [] }),
    account: async () => ({ storefront: null }),
    unload: async () => {},
    showSignIn: async () => {},
    cancelSignIn: async () => {},
    hold: async () => {},
    setMakeWay: async () => {},
    onState: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
