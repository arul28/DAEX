import type { MusicSongList } from "../../../shared/types/music";

/**
 * Which songs the Apple Music player gets, and in what order.
 *
 * ADE decides the order itself. MusicKit's own shuffle only mixes the songs it
 * has, and it never has a whole long list: it loads a playlist's first hundred
 * songs, and a queue of all of them would be slow. So ADE keeps the list as the
 * page shows it, hands the player a part of it, and makes a new part when
 * shuffle goes on or off.
 */

export type ListSong = { id: string; artist: string };

/** The list the player's songs come from. */
export type PlayedList = {
  songs: ListSong[];
  source: MusicSongList | null;
  /** Where the songs not read yet start. */
  more: number | null;
  /** The shuffled order; null when the songs play as the list has them. Empty after a new launch: not known. */
  mix: ListSong[] | null;
  /** Songs the person put next, put last, and took out. They stay so when the queue is made again. */
  next: string[];
  last: string[];
  removed: string[];
  /** A station has no songs here: it chooses them itself. */
  station: string | null;
};

export const playedList = (part: Partial<PlayedList>): PlayedList =>
  ({ songs: [], source: null, more: null, mix: null, next: [], last: [], removed: [], station: null, ...part });

/** The person put these songs next or last, or took them out; null: they are like any other song again. */
export function ask(list: PlayedList, ids: readonly string[], where: "next" | "last" | "removed" | null): void {
  for (const key of ["next", "last", "removed"] as const) list[key] = list[key].filter((id) => !ids.includes(id));
  if (where) list[where].push(...ids);
}

/** The player's queue by song ids, and the place of the song that plays. */
export type PlayerQueue = { ids: string[]; index: number };

/** Songs kept before the one that plays, so Previous works. */
const SONGS_BEFORE = 50;
/** Songs handed to MusicKit after it: hours of music, still quick to load. */
export const SONGS_AFTER = 250;
/** How far ahead to look for a song by someone else. */
const LOOK_AHEAD = 50;

const mainArtist = (song: ListSong | undefined): string =>
  (song?.artist ?? "").split(/,| & | feat\.? | x /i)[0]!.trim().toLowerCase();

/** Each song once: MusicKit's queue cannot hold the same song twice. */
export function uniqueSongs(songs: readonly ListSong[]): ListSong[] {
  const seen = new Set<string>();
  return songs.filter((song) => song.id !== "" && !seen.has(song.id) && Boolean(seen.add(song.id)));
}

const idsOf = (songs: readonly ListSong[]): string[] => songs.map((song) => song.id);

/** The queue without some of its songs. The song that plays keeps its place, or the one after it gets it. */
export function without(queue: PlayerQueue, gone: (id: string) => boolean): PlayerQueue {
  const ids = queue.ids.filter((id) => !gone(id));
  const before = queue.ids.slice(0, queue.index).filter((id) => !gone(id)).length;
  return { ids, index: Math.max(0, Math.min(before, ids.length - 1)) };
}

/**
 * The songs in random order. Two things keep it from feeling the same each time:
 * songs that were just played (`heard`, newest first) come last, as long as they
 * are no more than half of the list, and the same artist does not come twice in
 * a row when there is someone else to play. `playing` is the song before them.
 */
export function shuffleSongs(songs: readonly ListSong[], heard: readonly string[], playing?: ListSong): ListSong[] {
  const mixed = [...songs];
  for (let i = mixed.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [mixed[i], mixed[j]] = [mixed[j]!, mixed[i]!];
  }
  const inList = new Set(idsOf(mixed));
  const late = new Set(heard.filter((id) => inList.has(id)).slice(0, Math.floor(mixed.length / 2)));
  const order = [...mixed.filter((song) => !late.has(song.id)), ...mixed.filter((song) => late.has(song.id))];
  for (let i = 0; i < order.length; i += 1) {
    const last = mainArtist(i ? order[i - 1] : playing);
    if (!last || mainArtist(order[i]) !== last) continue;
    const end = Math.min(order.length, i + LOOK_AHEAD);
    for (let j = i + 1; j < end; j += 1) {
      if (mainArtist(order[j]) === last) continue;
      order.splice(i, 0, ...order.splice(j, 1));
      break;
    }
  }
  return order;
}

/**
 * The player's queue made again around the song that plays: shuffle went on or
 * off, or a new list starts. `songs` when it is not to start with the list's own.
 */
export function arrangeQueue(
  list: PlayedList | null,
  queue: PlayerQueue,
  shuffle: boolean,
  heard: readonly string[],
  songs: readonly ListSong[] = list?.songs ?? [],
): PlayerQueue {
  const current = queue.ids[queue.index]!;
  const after = queue.ids.slice(queue.index + 1);
  if (!list || !songs.length) {
    // Songs put together by hand: there is no other order to go back to.
    const rest = shuffle ? idsOf(shuffleSongs(after.map((id) => ({ id, artist: "" })), heard)) : after;
    return { ids: [...queue.ids.slice(0, queue.index + 1), ...rest], index: queue.index };
  }
  const next = after.filter((id) => list.next.includes(id));
  const last = after.filter((id) => list.last.includes(id));
  const placed = new Set([current, ...next, ...last, ...list.removed]);
  const place = new Map(songs.map((song, at) => [song.id, at]));
  if (shuffle) {
    const playing = songs[place.get(current) ?? -1] ?? { id: current, artist: "" };
    const mix = shuffleSongs(songs.filter((song) => !placed.has(song.id)), heard, playing);
    list.mix = [playing, ...mix];
    return { ids: [current, ...next, ...idsOf(mix.slice(0, SONGS_AFTER)), ...last], index: 0 };
  }
  list.mix = null;
  // The song that plays, or for one from somewhere else the song of the list before it.
  let at = -1;
  for (let i = queue.index; i >= 0 && at < 0; i -= 1) at = place.get(queue.ids[i]!) ?? -1;
  const free = (part: readonly ListSong[]) => idsOf(part.filter((song) => !placed.has(song.id)));
  const before = free(songs.slice(0, at + 1)).slice(-SONGS_BEFORE);
  return { ids: [...before, current, ...next, ...free(songs.slice(at + 1)).slice(0, SONGS_AFTER), ...last], index: before.length };
}

/** The last song of the player's queue that came from the list, not from the person. */
export const lastOfList = (list: PlayedList, queue: PlayerQueue): string | undefined =>
  queue.ids.findLast((id) => !list.next.includes(id) && !list.last.includes(id));

/**
 * More of a list whose songs come to an end in the player. What is there stays
 * as it is: the person may have put it in another order. Null when the list has
 * no more.
 */
export function extendQueue(list: PlayedList, queue: PlayerQueue, repeats: boolean, heard: readonly string[]): PlayerQueue | null {
  const after = queue.ids.slice(queue.index + 1);
  const inQueue = new Set(queue.ids);
  if (list.mix && !list.mix.length) {
    // The mix of before the launch is gone, but for the part the player has.
    const rest = list.songs.filter((song) => !inQueue.has(song.id));
    list.mix = [...queue.ids.map((id) => ({ id, artist: "" })), ...shuffleSongs(rest, heard)];
  }
  const order = list.mix ?? list.songs;
  const place = new Map(order.map((song, at) => [song.id, at]));
  const at = place.get(lastOfList(list, { ...queue, ids: queue.ids.filter((id) => place.has(id)) }) ?? "");
  // Apple gives this list other songs than the player has: there is no place to go on from.
  if (at === undefined) return null;
  const goesOn = repeats ? [...order.slice(at + 1), ...order.slice(0, at + 1)] : order.slice(at + 1);
  const more = idsOf(goesOn.filter((song) => !inQueue.has(song.id) && !list.removed.includes(song.id)))
    .slice(0, Math.max(0, SONGS_AFTER - after.length));
  if (!more.length) return null;
  const before = queue.ids.slice(Math.max(0, queue.index - SONGS_BEFORE), queue.index);
  const last = after.filter((id) => list.last.includes(id));
  return {
    ids: [...before, queue.ids[queue.index]!, ...after.filter((id) => !last.includes(id)), ...more, ...last],
    index: before.length,
  };
}
