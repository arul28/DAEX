import type {
  MusicArtistPage,
  MusicArtistRef,
  MusicArtistShelf,
  MusicItem,
  MusicItemKind,
  MusicLibraryKind,
  MusicLibrarySort,
  MusicPage,
  MusicRecent,
  MusicSearchResult,
  MusicSearchScope,
  MusicShelf,
  MusicSongList,
  MusicCharts,
  MusicAccount,
} from "../../../shared/types/music";
import { MUSIC_MAX_COLLECTION_TRACKS, queueableId } from "../../../shared/types/music";
import { BRAND } from "../../../shared/brand";
import { createAnswerCache } from "./answerCache";
import type { ListSong } from "./appleQueue";

/**
 * The Apple Music API, called from the main process.
 *
 * Browsing (search, library, recently played, track lists, ratings) goes
 * straight to api.music.apple.com with the developer token and, for anything
 * under `/v1/me`, the user's Music-User-Token. The player host is only needed to
 * PLAY, so the Music tab can browse without the 300+ MB WebView2 tree loaded.
 *
 * Responses are cached briefly in memory: Apple rate-limits per developer token,
 * and the Music tab re-reads the same lists as you move between views.
 */

const API = "https://api.music.apple.com";
/** Apple says "not found" now and then for a page in the middle of a list. How long to wait before asking again. */
const PAGE_RETRY_MS = [500, 1_500];
/** Recommendations change once a day or so; the Recently Played row in them more often. */
const HOME_CACHE_MS = 5 * 60_000;

export class AppleMusicApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "AppleMusicApiError";
    this.status = status;
  }
}

type Resource = {
  id: string;
  type: string;
  attributes?: Record<string, unknown> & {
    name?: string;
    artistName?: string;
    curatorName?: string;
    albumName?: string;
    durationInMillis?: number;
    trackCount?: number;
    releaseDate?: string;
    contentRating?: string;
    genreNames?: string[];
    discNumber?: number;
    trackNumber?: number;
    dateAdded?: string;
    tags?: string[];
    artwork?: { url?: string; width?: number; height?: number; bgColor?: string };
    playParams?: { id?: string; kind?: string; isLibrary?: boolean; catalogId?: string; reportingId?: string };
    description?: { short?: string; standard?: string };
  };
  relationships?: Record<string, { data?: Resource[] }>;
  views?: Record<string, { data?: Resource[]; next?: string }>;
};

type ListBody = { data?: Resource[]; next?: string; meta?: { total?: number } };

type Recommendation = {
  id: string;
  attributes?: { title?: { stringForDisplay?: string }; reason?: { stringForDisplay?: string } };
  relationships?: { contents?: { data?: Resource[] } };
};

const KIND_BY_TYPE: Record<string, MusicItemKind> = {
  songs: "song",
  "library-songs": "song",
  "music-videos": "song",
  "library-music-videos": "song",
  albums: "album",
  "library-albums": "album",
  playlists: "playlist",
  "library-playlists": "playlist",
  artists: "artist",
  "library-artists": "artist",
  stations: "station",
};

export function normalizeResource(resource: Resource): MusicItem | null {
  const kind = KIND_BY_TYPE[resource.type];
  if (!kind) return null;
  const a = resource.attributes ?? {};
  // A playlist that was just deleted stays in Apple's list for a while, without a name.
  if (kind === "playlist" && !a.name) return null;
  const library = resource.type.startsWith("library-");
  const art = a.artwork;
  const year = typeof a.releaseDate === "string" ? Number.parseInt(a.releaseDate.slice(0, 4), 10) : NaN;
  const subtitle =
    kind === "playlist"
      ? (a.curatorName as string | undefined) ?? (library ? "Your playlist" : "Apple Music")
      : kind === "station"
        ? "Station"
        : kind === "artist"
          ? "Artist"
          : a.artistName ?? "";
  return {
    id: resource.id,
    kind,
    title: a.name ?? "",
    subtitle,
    album: a.albumName ?? null,
    artwork: art?.url
      ? { url: art.url, width: art.width ?? null, height: art.height ?? null, bgColor: art.bgColor ?? null }
      : null,
    durationMs: typeof a.durationInMillis === "number" ? a.durationInMillis : null,
    library,
    catalogId: a.playParams?.catalogId ?? (library ? null : resource.id),
    trackCount: typeof a.trackCount === "number" ? a.trackCount : null,
    releaseYear: Number.isFinite(year) ? year : null,
    explicit: a.contentRating === "explicit",
    genre: a.genreNames?.find((name) => name !== "Music"),
    releaseDate: a.releaseDate,
    disc: a.discNumber,
    track: a.trackNumber,
    addedAt: a.dateAdded,
    favorites: kind === "playlist" && a.tags?.includes("favorited") ? true : undefined,
    video: resource.type.endsWith("music-videos") ? true : undefined,
  };
}

const normalizeAll = (data: Resource[] | undefined): MusicItem[] =>
  (data ?? []).map(normalizeResource).filter((item): item is MusicItem => item !== null);

/** Everything in "recently played" that can be opened or played here. Apple's docs require the list. */
const RECENT_TYPES = "albums,library-albums,playlists,library-playlists,stations";

/** Apple's names for the parts of an artist page. */
const ARTIST_VIEWS = {
  topSongs: "top-songs",
  latestRelease: "latest-release",
  albums: "full-albums",
  singles: "singles",
  playlists: "featured-playlists",
  similar: "similar-artists",
} as const;

export type AppleMusicApi = ReturnType<typeof createAppleMusicApi>;

/** After a developer token Apple refused, ask for a new one at most this often. */
const DEVELOPER_TOKEN_RETRY_MS = 5 * 60_000;

export function createAppleMusicApi(args: {
  developerToken: (options?: { forceRefresh?: boolean }) => Promise<string>;
  /** The stored Music-User-Token, or null before Connect. */
  userToken: () => string | null;
  /** Called when Apple rejects the user token, so the service can drop it. */
  onUserTokenRejected?: () => void;
  fetchImpl?: typeof fetch;
}) {
  const cache = createAnswerCache();
  let storefront: { userToken: string; id: string } | null = null;
  let developerTokenRetriedAt = 0;
  let developerTokenRefresh: Promise<string> | null = null;

  const send = async (
    pathAndQuery: string,
    options: { method?: string; userToken?: string | null; body?: unknown; developerToken?: string } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.developerToken ?? await args.developerToken()}`,
      accept: "application/json",
    };
    if (options.userToken) headers["music-user-token"] = options.userToken;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    try {
      return await (args.fetchImpl ?? fetch)(`${API}${pathAndQuery}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppleMusicApiError("Couldn't reach Apple Music. Check your connection.", 0);
    }
  };

  /**
   * A developer token newer than the one Apple refused, or null when there is
   * none. Calls that go out together are refused together: the first one asks
   * for a new token, and the others wait for it instead of blaming the sign-in.
   */
  const newerDeveloperToken = async (refused: string): Promise<string | null> => {
    const current = await args.developerToken();
    if (current !== refused) return current;
    if (!developerTokenRefresh) {
      if (Date.now() - developerTokenRetriedAt <= DEVELOPER_TOKEN_RETRY_MS) return null;
      developerTokenRetriedAt = Date.now();
      developerTokenRefresh = args.developerToken({ forceRefresh: true }).finally(() => {
        developerTokenRefresh = null;
      });
    }
    return developerTokenRefresh;
  };

  /**
   * Whether a refused `/v1/me` call means the user's sign-in is dead. Apple
   * answers 401 for a bad developer token and 403 for a bad Music-User-Token,
   * but also 401 for "not signed in" and 403 for no subscription, so each is
   * checked with a call that can fail for one reason only.
   */
  const signInIsDead = async (status: number, path: string, userToken: string): Promise<boolean> => {
    if (status === 401) return (await send("/v1/test")).ok;
    return path.startsWith("/v1/me/storefront") || (await send("/v1/me/storefront", { userToken })).status === 403;
  };

  const cacheKeyOf = (userToken: string | null, pathAndQuery: string) => `${userToken ? userToken.slice(-12) : "-"} ${pathAndQuery}`;

  const request = async <T>(
    pathAndQuery: string,
    /**
     * `cache: false` always asks Apple; `keep: false` takes a kept answer but does not keep a new one.
     * `mustExist`: "not found" is an error, not an empty answer.
     */
    options: { user?: boolean; method?: string; body?: unknown; cache?: boolean; keep?: boolean; cacheMs?: number; mustExist?: boolean } = {},
  ): Promise<T> => {
    const user = options.user ?? pathAndQuery.startsWith("/v1/me");
    const userToken = user ? args.userToken() : null;
    if (user && !userToken) throw new AppleMusicApiError("Connect Apple Music to see your library.", 401);
    const cacheKey = cacheKeyOf(userToken, pathAndQuery);
    const method = options.method ?? "GET";
    if (method === "GET" && options.cache !== false) {
      const hit = cache.get(cacheKey);
      if (hit) return hit.value as T;
    }
    const developerToken = await args.developerToken();
    let response = await send(pathAndQuery, { method, userToken, body: options.body, developerToken });
    if (response.status === 401) {
      const newer = await newerDeveloperToken(developerToken);
      if (newer) response = await send(pathAndQuery, { method, userToken, body: options.body, developerToken: newer });
    }
    if (response.status === 401 || response.status === 403) {
      if (userToken && (await signInIsDead(response.status, pathAndQuery, userToken).catch(() => false))) {
        // A sign-in made while this was asked is newer than the refused one.
        if (args.userToken() === userToken) args.onUserTokenRejected?.();
        throw new AppleMusicApiError("Apple Music needs you to connect again.", 401);
      }
      throw new AppleMusicApiError(
        userToken && response.status === 403
          ? "Apple Music refused that. Check that your Apple Music subscription is active."
          : `Apple Music refused ${BRAND.NAME}'s developer token.`,
        response.status,
      );
    }
    if (response.status === 429) throw new AppleMusicApiError(`Apple Music is rate limiting ${BRAND.NAME}. Try again in a minute.`, 429);
    if (response.status === 204 || (method !== "GET" && response.status < 300 && response.headers.get("content-length") === "0")) {
      cache.clear();
      return undefined as T;
    }
    if (response.status === 404) {
      if (method !== "GET" || options.mustExist) throw new AppleMusicApiError("Apple Music couldn't find that.", 404);
      return { data: [] } as T;
    }
    if (!response.ok) throw new AppleMusicApiError(`Apple Music answered HTTP ${response.status}.`, response.status);
    const text = await response.text();
    const value = (text ? JSON.parse(text) : undefined) as T;
    if (method !== "GET") cache.clear();
    else if (options.cache !== false && options.keep !== false) cache.set(cacheKey, value, options.cacheMs);
    return value;
  };

  const storefrontId = async (): Promise<string> => {
    const userToken = args.userToken();
    if (!userToken) return "us";
    if (storefront?.userToken === userToken) return storefront.id;
    try {
      const body = await request<{ data?: Array<{ id: string }> }>("/v1/me/storefront");
      const id = body.data?.[0]?.id ?? "us";
      storefront = { userToken, id };
      return id;
    } catch {
      return "us";
    }
  };

  const qs = (params: Record<string, string | number | undefined>): string => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
    return search.toString();
  };

  /** Where the next page starts, or null after the last. That is what Apple says, not how many items came: a page can be short. */
  const nextOffsetOf = (next: string | undefined, offset: number, count: number): number | null => {
    if (!next) return null;
    const said = Number(new URLSearchParams(next.split("?")[1]).get("offset"));
    const at = said > offset ? said : offset + count;
    return at > offset ? at : null;
  };

  /** One page of a list. */
  const listPage = async (
    path: string,
    params: Record<string, string | number | undefined> & { offset: number; limit: number },
    options: { user: boolean; keep?: boolean },
  ): Promise<MusicPage> => {
    const { offset } = params;
    const url = `${path}?${qs(params)}`;
    // The pages of one list belong together: a list read again from its start
    // must not go on with pages from before a song was added to it.
    if (offset === 0 && !cache.get(cacheKeyOf(options.user ? args.userToken() : null, url))) cache.drop(` ${path}?`);
    let body: ListBody | undefined;
    for (let tries = 0; !body?.data; tries += 1) {
      try {
        // An empty playlist is "not found" at its start; later in a list that is a hiccup.
        body = await request<ListBody>(url, { ...options, mustExist: offset > 0 });
      } catch (error) {
        if (!(error instanceof AppleMusicApiError) || error.status !== 404) throw error;
      }
      if (body?.data || offset === 0) break;
      if (tries >= PAGE_RETRY_MS.length) throw new AppleMusicApiError("Apple Music didn't send all of this list. Try again.", 404);
      await new Promise((resolve) => setTimeout(resolve, PAGE_RETRY_MS[tries]));
    }
    return {
      items: normalizeAll(body?.data),
      nextOffset: nextOffsetOf(body?.next, offset, body?.data?.length ?? 0),
      total: typeof body?.meta?.total === "number" ? body.meta.total : null,
    };
  };
  const pageSize = (limit: number | undefined) => Math.min(Math.max(Math.floor(limit ?? 100), 1), 100);

  return {
    /** The player is unloaded: give the memory of the pages back. */
    dropPages: () => cache.clear(),
    clearCache: () => {
      cache.clear();
      storefront = null;
    },

    async search(input: { term: string; scope: MusicSearchScope; limit?: number }): Promise<MusicSearchResult> {
      const term = input.term.trim();
      const empty: MusicSearchResult = { songs: [], albums: [], playlists: [], artists: [] };
      if (!term) return empty;
      const limit = Math.min(Math.max(input.limit ?? 25, 1), 25);
      if (input.scope === "library") {
        const body = await request<{ results?: Record<string, { data?: Resource[] }> }>(
          `/v1/me/library/search?${qs({ term, types: "library-songs,library-albums,library-playlists", limit })}`,
        );
        const r = body.results ?? {};
        return {
          songs: normalizeAll(r["library-songs"]?.data),
          albums: normalizeAll(r["library-albums"]?.data),
          playlists: normalizeAll(r["library-playlists"]?.data),
          artists: [],
        };
      }
      const sf = await storefrontId();
      const body = await request<{ results?: Record<string, { data?: Resource[] }> }>(
        `/v1/catalog/${sf}/search?${qs({ term, types: "songs,albums,playlists,artists", limit })}`,
        { user: false },
      );
      const r = body.results ?? {};
      return {
        songs: normalizeAll(r.songs?.data),
        albums: normalizeAll(r.albums?.data),
        playlists: normalizeAll(r.playlists?.data),
        artists: normalizeAll(r.artists?.data),
      };
    },

    async charts(): Promise<MusicCharts> {
      const sf = await storefrontId();
      const body = await request<{ results?: Record<string, Array<{ data?: Resource[] }>> }>(
        `/v1/catalog/${sf}/charts?${qs({ types: "songs,albums,playlists", limit: 24 })}`,
        { user: false },
      );
      const r = body.results ?? {};
      return {
        songs: normalizeAll(r.songs?.[0]?.data),
        albums: normalizeAll(r.albums?.[0]?.data),
        playlists: normalizeAll(r.playlists?.[0]?.data),
      };
    },

    async account(): Promise<MusicAccount> {
      if (!args.userToken()) return { storefront: null };
      const body = await request<{ data?: Array<{ id: string; attributes?: { name?: string } }> }>("/v1/me/storefront");
      const entry = body.data?.[0];
      return { storefront: entry ? { id: entry.id, name: entry.attributes?.name ?? null } : null };
    },

    async library(input: { kind: MusicLibraryKind; offset?: number; limit?: number; sort?: MusicLibrarySort; keep?: boolean }): Promise<MusicPage> {
      const path = `/v1/me/library/${input.kind}`;
      const page = { limit: pageSize(input.limit), offset: Math.max(Math.floor(input.offset ?? 0), 0) };
      try {
        return await listPage(path, {
          ...page,
          sort: input.kind === "playlists" ? undefined : input.sort,
          // Which playlist holds the favorites.
          "extend[library-playlists]": input.kind === "playlists" ? "tags" : undefined,
        }, { user: true, keep: input.keep });
      } catch (error) {
        if (!(error instanceof AppleMusicApiError) || error.status !== 400) throw error;
        // Without the tags: the list matters more than which playlist holds the favorites.
        if (input.kind === "playlists") return listPage(path, page, { user: true, keep: input.keep });
        if (input.sort) throw new AppleMusicApiError("Apple Music can't sort this list that way. Pick another order.", 400);
        throw error;
      }
    },

    /**
     * The Home page: every row of recommendations Apple has for this listener
     * (made for you, recently played, new releases), in one request. Songs and
     * videos on their own have no page to open, so rows of them are left out.
     */
    async home(): Promise<MusicShelf[]> {
      const body = await request<{ data?: Recommendation[] }>("/v1/me/recommendations", { cacheMs: HOME_CACHE_MS });
      return (body.data ?? [])
        .map((row) => ({
          id: row.id,
          title: row.attributes?.title?.stringForDisplay || row.attributes?.reason?.stringForDisplay || "For you",
          items: normalizeAll(row.relationships?.contents?.data).filter((item) => item.kind !== "song"),
        }))
        .filter((shelf) => shelf.items.length > 0);
    },

    async recent(): Promise<MusicRecent> {
      const [containers, tracks] = await Promise.all([
        request<{ data?: Resource[] }>(`/v1/me/recent/played?${qs({ limit: 10, types: RECENT_TYPES })}`, { cache: false }).catch(() => ({ data: [] })),
        request<{ data?: Resource[] }>(`/v1/me/recent/played/tracks?${qs({ limit: 30, types: "songs,library-songs" })}`, { cache: false }),
      ]);
      return { containers: normalizeAll(containers.data), tracks: normalizeAll(tracks.data) };
    },

    /**
     * The catalog song ids that are still available in this storefront, in
     * the order given. MusicKit refuses a whole queue when one id is gone (a
     * pulled or region-locked song), so this is asked about a queue it refused.
     * Library ids (`i.…`) are not catalog ids and are passed through as is.
     */
    async availableSongIds(ids: readonly string[]): Promise<string[]> {
      const catalog = ids.filter((id) => /^\d+$/.test(id));
      if (!catalog.length) return [...ids];
      const sf = await storefrontId();
      const found = new Set<string>();
      for (let at = 0; at < catalog.length; at += 300) {
        const chunk = catalog.slice(at, at + 300);
        const body = await request<{ data?: Resource[] }>(`/v1/catalog/${sf}/songs?${qs({ ids: chunk.join(",") })}`);
        for (const song of body.data ?? []) if (song?.id) found.add(String(song.id));
      }
      return ids.filter((id) => !/^\d+$/.test(id) || found.has(id));
    },

    /**
     * One page of an album's or playlist's songs (up to 100). The caller reads
     * the next page from `nextOffset`, so the first rows show while the rest
     * load. Pages stop at MUSIC_MAX_COLLECTION_TRACKS.
     */
    async tracks(input: { kind: "album" | "playlist"; id: string; library: boolean; offset?: number; limit?: number; keep?: boolean }): Promise<MusicPage> {
      const id = encodeURIComponent(input.id);
      const collection = input.kind === "album" ? "albums" : "playlists";
      const base = input.library
        ? `/v1/me/library/${collection}/${id}/tracks`
        : `/v1/catalog/${await storefrontId()}/${collection}/${id}/tracks`;
      const offset = Math.min(Math.max(Math.floor(input.offset ?? 0), 0), MUSIC_MAX_COLLECTION_TRACKS);
      const page = await listPage(base, { limit: pageSize(input.limit), offset }, { user: input.library, keep: input.keep });
      return page.nextOffset !== null && page.nextOffset >= MUSIC_MAX_COLLECTION_TRACKS ? { ...page, nextOffset: null } : page;
    },

    /**
     * One page of a list's songs, as far as the player can queue them. Not kept:
     * a long list is read once, and is megabytes of JSON.
     */
    async songPage(list: MusicSongList, offset: number, limit?: number): Promise<{ songs: ListSong[]; nextOffset: number | null; total: number | null }> {
      const page = list.kind === "songs"
        ? await this.library({ kind: "songs", offset, limit, sort: list.sort, keep: false })
        : await this.tracks({ kind: list.kind, id: list.id, library: list.library, offset, limit, keep: false });
      const songs = page.items.flatMap((item) => {
        // The person's own songs too, by their library id: the player has them when it opened the list itself.
        const id = queueableId(item) ?? (/^i\./.test(item.id) && !item.video ? item.id : null);
        return id ? [{ id, artist: item.subtitle }] : [];
      });
      return { songs, nextOffset: page.nextOffset, total: page.total };
    },

    /**
     * An artist with every shelf of its page, in one request. A song or an
     * album does not say which artist id is behind its artist name, so from
     * one of those the id is asked for first, and only when it was clicked.
     */
    async artist(ref: MusicArtistRef): Promise<MusicArtistPage | null> {
      const catalog = `/v1/catalog/${await storefrontId()}`;
      let id: string | undefined = ref.id;
      if (ref.by !== "artist") {
        const owner = await request<{ data?: Resource[] }>(
          `${catalog}/${ref.by === "song" ? "songs" : "albums"}/${encodeURIComponent(ref.id)}/artists?${qs({ limit: 1 })}`,
          { user: false },
        );
        id = owner.data?.[0]?.id;
      }
      if (!id) return null;
      const body = await request<{ data?: Resource[] }>(
        `${catalog}/artists/${encodeURIComponent(id)}?${qs({ views: Object.values(ARTIST_VIEWS).join(","), include: "station" })}`,
        { user: false },
      );
      const resource = body.data?.[0];
      const artist = resource ? normalizeResource(resource) : null;
      if (!resource || !artist) return null;
      const view = (name: string) => normalizeAll(resource.views?.[name]?.data);
      const longView = (name: string): MusicPage => ({
        items: view(name),
        nextOffset: nextOffsetOf(resource.views?.[name]?.next, 0, resource.views?.[name]?.data?.length ?? 0),
        total: null,
      });
      return {
        artist,
        topSongs: view(ARTIST_VIEWS.topSongs),
        latestRelease: view(ARTIST_VIEWS.latestRelease)[0] ?? null,
        albums: longView(ARTIST_VIEWS.albums),
        singles: longView(ARTIST_VIEWS.singles),
        playlists: view(ARTIST_VIEWS.playlists),
        similar: view(ARTIST_VIEWS.similar),
        station: normalizeAll(resource.relationships?.station?.data)[0] ?? null,
      };
    },

    /** More of one shelf of the artist page: Apple's first answer holds only the first ones. */
    async artistShelf(input: { id: string; shelf: MusicArtistShelf; offset: number }): Promise<MusicPage> {
      const offset = Math.max(Math.floor(input.offset), 0);
      const body = await request<{ data?: Resource[]; next?: string }>(
        `/v1/catalog/${await storefrontId()}/artists/${encodeURIComponent(input.id)}/view/${ARTIST_VIEWS[input.shelf]}?${qs({ offset })}`,
        { user: false },
      );
      return { items: normalizeAll(body.data), nextOffset: nextOffsetOf(body.next, offset, body.data?.length ?? 0), total: null };
    },

    async rating(input: { id: string; library: boolean }): Promise<boolean | null> {
      const type = input.library ? "library-songs" : "songs";
      const body = await request<{ data?: Array<{ attributes?: { value?: number } }> }>(
        `/v1/me/ratings/${type}/${encodeURIComponent(input.id)}`,
        { cache: false },
      );
      const value = body.data?.[0]?.attributes?.value;
      return value === 1 ? true : value === -1 ? false : null;
    },

    async setRating(input: { id: string; library: boolean; liked: boolean | null }): Promise<void> {
      const type = input.library ? "library-songs" : "songs";
      const target = `/v1/me/ratings/${type}/${encodeURIComponent(input.id)}`;
      if (input.liked === null) {
        await request<void>(target, { method: "DELETE" });
        return;
      }
      await request<void>(target, {
        method: "PUT",
        body: { type: "rating", attributes: { value: input.liked ? 1 : -1 } },
      });
    },
  };
}
