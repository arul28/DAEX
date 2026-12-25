import { MUSIC_MAX_COLLECTION_TRACKS, type MusicCommand, type MusicQueueEdit, type MusicSongList, type MusicState } from "../../../shared/types/music";
import { readPages } from "../../../shared/musicPages";
import { getErrorMessage } from "../shared/utils";
import type { AppleMusicApi } from "./appleMusicApi";
import {
  arrangeQueue, ask, extendQueue, lastOfList, playedList, shuffleSongs, SONGS_AFTER, uniqueSongs, without,
  type ListSong, type PlayedList, type PlayerQueue,
} from "./appleQueue";
import { MusicHostError, type MusicHost } from "./musicHostProcess";
import { songId, type HostItem, type HostSnapshot, type HostState } from "./musicHostState";

/**
 * Feeds the Apple Music player from the list that plays.
 *
 * `appleQueue` says which songs come in what order. This reads the list from
 * Apple as far as that needs, and hands the player its part: at a pick, when
 * shuffle goes on or off, and when the songs it has come to an end.
 */

const PAGE_SONGS = 100;
/** The last songs played, that shuffle keeps for later. */
const HEARD_SONGS = 1_000;
/** With this many songs left of a part of a long list, the player gets the next part. */
const SONGS_LEFT = 20;

/** A song of the person's own, that Apple's catalog does not have. */
const isOwnSong = (id: string): boolean => id.startsWith("i.");

/** Where a song that was moved in Up Next is now: among the ones put next, the ones put last, or anywhere. */
const placeOf = (list: PlayedList, id: string, queue: { position: number; items: HostItem[] }): "next" | "last" | null => {
  const upNext = queue.items.slice(queue.position + 1).map(songId);
  const at = upNext.indexOf(id);
  if (upNext.slice(0, at).every((other) => list.next.includes(other))) return "next";
  return upNext.slice(at + 1).every((other) => list.last.includes(other)) ? "last" : null;
};

export function createQueueFeeder(args: {
  api: Pick<AppleMusicApi, "songPage" | "availableSongIds">;
  /** The player that runs now. */
  host: () => MusicHost | null;
  /** What it plays now, and how. */
  playback: () => MusicState["playback"];
  /** The songs could not be put back in the order of their list, so they are still shuffled. */
  stillShuffled: () => void;
  logger?: { warn: (event: string, data?: Record<string, unknown>) => void };
}) {
  /** The list the player's songs come from; null for a queue made by hand. */
  let list: PlayedList | null = null;
  /** The songs played last, newest first. */
  let heard: string[] = [];
  /** The read that will give the player more songs of its list; a newer one takes over. */
  let filling: object | null = null;

  /** Only a part of a long list is in the player: near its end comes the next part. */
  const giveMore = () => {
    const p = args.playback();
    const host = args.host();
    if (!host || !list || filling || p.queueLength - p.queuePosition > SONGS_LEFT) return;
    // A station, or a list whose songs are not known. How long the queue is does
    // not tell whether the whole list is in it: the person can have added songs.
    if (list.more === null && !list.songs.length) return;
    void fillQueue(host, list, false);
  };

  /**
   * Hand the player a queue. One song that left the catalog fails all of it;
   * asking Apple about each list first would make every play wait, so that is
   * asked only after a failure. So does a song of the person's own (`i.…`)
   * between others, unless the player has it already.
   */
  const sendQueue = async <T>(
    queue: PlayerQueue,
    send: (queue: PlayerQueue, songIsGone: boolean) => Promise<T>,
    inPlayer: ReadonlySet<string> = new Set(),
  ): Promise<T> => {
    try {
      return await send(queue, false);
    } catch (error) {
      const sold = new Set(await args.api.availableSongIds(queue.ids).catch(() => queue.ids));
      const gone = queue.ids.filter((id) => !sold.has(id));
      if (list) ask(list, gone, "removed");
      const isGone = (id: string) => !sold.has(id) || (isOwnSong(id) && queue.ids.length > 1 && !inPlayer.has(id));
      const left = without(queue, isGone);
      if (!left.ids.length) throw new Error("NOT_FOUND");
      if (left.ids.length === queue.ids.length) throw error;
      return send(left, isGone(queue.ids[queue.index]!));
    }
  };

  /** Whether that much of the list was read: the song `id`, and `songs` more after it. */
  const readPast = (l: PlayedList, id: string | undefined, songs: number) => () => {
    const at = l.songs.findIndex((song) => song.id === id);
    return at >= 0 && l.songs.length > at + songs;
  };

  /** Read on in the list that plays until there is `enough` of it. */
  const readOn = async (l: PlayedList, enough: () => boolean): Promise<void> => {
    const { source } = l;
    if (!source) return;
    const done = () => list !== l || enough();
    while (l.more !== null && !done()) {
      for await (const { page, from, next } of readPages((offset, limit) => args.api.songPage(source, offset, limit), l.more)) {
        // Two readers of the same list: the other one was faster.
        if (l.more !== from) break;
        l.songs = uniqueSongs([...l.songs, ...page.songs]);
        l.more = next;
        if (done()) break;
      }
    }
  };

  /**
   * Change the player's queue around the song that plays: `all` of it, or only
   * more songs behind the ones it has. A station has no list, and the player
   * leaves it as it is.
   */
  const arrangePlayer = async (h: MusicHost, all: boolean): Promise<void> => {
    for (let tries = 0; tries < 4; tries += 1) {
      const { shuffle, repeat } = args.playback();
      const queue = await h.request<HostSnapshot>("snapshot", {}, 5_000);
      if (!queue || queue.index < 0 || !queue.ids.length || args.host() !== h) return;
      const has = new Set(queue.ids);
      const next = all ? arrangeQueue(list, queue, shuffle, heard) : list && extendQueue(list, queue, repeat === 2, heard);
      const wanted = next && without(next, (id) => isOwnSong(id) && !has.has(id));
      if (!wanted || wanted.ids.join() === queue.ids.join()) return;
      const { moved } = await sendQueue(wanted, ({ ids, index }) => h.request<{ moved: boolean }>("arrange", { ids, index }), has);
      // Shuffle was pressed again while the player loaded the songs.
      if (!moved && shuffle === args.playback().shuffle) return;
      // Up Next changed meanwhile, or another song is about to start: look again.
      if (moved) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  /**
   * Read what the player still needs of its list, and hand it over. To shuffle
   * that is the whole list, which is then mixed `again`; when the songs of a
   * part come to an end, the next part goes behind them.
   */
  const fillQueue = async (h: MusicHost, l: PlayedList, again: boolean): Promise<void> => {
    const { shuffle } = args.playback();
    const unread = l.more !== null;
    if (shuffle && again && !unread) return;
    const mine = {};
    filling = mine;
    const overtaken = () => filling !== mine || list !== l || args.host() !== h || shuffle !== args.playback().shuffle;
    try {
      let enough = () => false;
      if (!shuffle) {
        const queue = await h.request<HostSnapshot>("snapshot", {}, 5_000);
        const missing = queue ? SONGS_AFTER - (queue.ids.length - 1 - queue.index) : 0;
        if (missing <= 0) return;
        enough = readPast(l, lastOfList(l, queue), missing);
      }
      await readOn(l, () => overtaken() || enough());
      if (overtaken()) return;
      // The songs read just now are not in the mix yet.
      if (shuffle && (unread || !l.mix)) l.mix = [];
      await arrangePlayer(h, shuffle && again);
    } catch (error) {
      args.logger?.warn("music.queue_fill_failed", { error: getErrorMessage(error) });
    } finally {
      if (filling === mine) filling = null;
    }
  };

  /** Shuffle went on or off. What was read of the list is put in order at once, the rest when it is here. */
  const changeOrder = async (h: MusicHost): Promise<void> => {
    const l = list;
    const { shuffle } = args.playback();
    // After a new launch, or for a list that MusicKit opened, only its name is known.
    if (l && l.more !== null && (!shuffle || !l.songs.length)) {
      try {
        let enough = () => l.songs.length >= SONGS_AFTER;
        if (!shuffle) {
          // The list goes on after the song that plays, and that can be far down.
          const queue = await h.request<HostSnapshot>("snapshot", {}, 5_000);
          const from = queue && lastOfList(l, { ...queue, ids: queue.ids.slice(0, queue.index + 1) });
          if (from) enough = readPast(l, from, 0);
        }
        await readOn(l, () => shuffle !== args.playback().shuffle || enough());
      } catch (error) {
        // The songs in the player can be mixed without the list, but not be put back in its order.
        if (!args.playback().shuffle) {
          args.stillShuffled();
          throw error;
        }
      }
    }
    await arrangePlayer(h, true);
    if (l && l === list) void fillQueue(h, l, true);
  };

  /**
   * A list, and the songs to start it with: none when it has none that can be
   * queued. With shuffle on they come from any part of the list, so that the
   * music starts now and not after a long list was read.
   */
  const openList = async (source: MusicSongList): Promise<{ list: PlayedList; start: ListSong[] }> => {
    const first = await args.api.songPage(source, 0);
    const opened = playedList({ songs: uniqueSongs(first.songs), source, more: first.nextOffset });
    let start = opened.songs;
    if (args.playback().shuffle && first.nextOffset !== null && first.total) {
      const at = Math.floor(Math.random() * Math.min(first.total, MUSIC_MAX_COLLECTION_TRACKS));
      const page = at < PAGE_SONGS ? first : await args.api.songPage(source, at - (at % PAGE_SONGS)).catch(() => first);
      if (page.songs.length) start = uniqueSongs(page.songs);
    }
    return { list: opened, start: start.filter((song) => !isOwnSong(song.id)) };
  };

  /** Start the songs of a pick. Nothing comes back when something newer came first. */
  const play = async (
    h: MusicHost,
    cmd: Extract<MusicCommand, { type: "playItems" | "playCollection" }>,
    overtaken: () => boolean,
    /** The songs are in the player. */
    onLoaded: () => void,
  ): Promise<HostState | undefined> => {
    let start: ListSong[] = [];
    let chosen: string | undefined;
    let opened: PlayedList;
    if (cmd.type === "playItems") {
      start = uniqueSongs(cmd.ids.map((id, i) => ({ id, artist: cmd.artists?.[i] ?? "" })));
      opened = playedList({ songs: start, source: cmd.source ?? null, more: cmd.more ?? null });
      if (cmd.index !== undefined) chosen = cmd.ids[cmd.index];
    } else if (cmd.kind === "station") {
      opened = playedList({ station: cmd.id });
    } else {
      const source: MusicSongList = { kind: cmd.kind, id: cmd.id, library: cmd.kind === "songs" || /^[lp]\./.test(cmd.id) };
      opened = playedList({ source, more: 0 });
      if (args.playback().shuffle || cmd.kind === "songs") {
        ({ list: opened, start } = await openList(source));
        if (overtaken()) return undefined;
      }
    }
    list = opened;
    const { shuffle } = args.playback();
    const load = async (name: "playItems" | "playCollection", params: Record<string, unknown>): Promise<HostState> => {
      try {
        const playing = await h.request<HostState>(name, params, 60_000);
        onLoaded();
        return playing;
      } catch (error) {
        // They can be in the player also when the first of them does not start.
        if (error instanceof MusicHostError && error.newQueue) onLoaded();
        throw error;
      }
    };
    let result: HostState | undefined;
    if (start.length) {
      chosen ??= (shuffle ? shuffleSongs(start, heard) : start)[0]!.id;
      const queue = arrangeQueue(opened, { ids: [chosen], index: 0 }, shuffle, heard, start);
      result = await sendQueue(queue, async ({ ids, index }) => {
        if (overtaken()) return undefined;
        return load("playItems", { ids, index });
      });
    } else {
      if (cmd.type === "playItems" || cmd.kind === "songs") throw new Error("NOT_FOUND");
      // In its own order MusicKit starts it one request sooner. It has only
      // the first songs of a long playlist then; the rest is read behind it.
      result = await load("playCollection", { kind: cmd.kind, id: cmd.id });
    }
    if (overtaken()) return undefined;
    // Shuffle was pressed while the songs loaded.
    if (shuffle !== args.playback().shuffle) await changeOrder(h);
    else if (start.length || (result?.queueLength ?? 0) >= PAGE_SONGS) void fillQueue(h, opened, true);
    return result;
  };

  return {
    get list() {
      return list;
    },
    get heard() {
      return heard;
    },
    /** Another list plays, or none: what is kept between launches, or what a failed pick gives back. */
    use: (next: PlayedList | null, heardBefore = heard): void => {
      list = next;
      heard = heardBefore;
    },
    /** This song plays now. */
    played: (id: string): void => {
      if (id !== heard[0]) heard = [id, ...heard.filter((other) => other !== id)].slice(0, HEARD_SONGS);
    },
    play,
    giveMore,
    changeOrder,
    sendQueue,
    /** A queue that waits for a player, with shuffle on or off. With only the name of its list, that waits for the player too. */
    inOrder: (queue: PlayerQueue, shuffle: boolean): PlayerQueue =>
      list?.source && !list.songs.length ? queue : arrangeQueue(list, queue, shuffle, heard),
    /** The person put these songs next or last. */
    asked: (ids: readonly string[], where: "next" | "last"): void => {
      if (list) ask(list, ids, where);
    },
    /** The person changed Up Next; `song` is the one that was moved or taken out. */
    edited: (op: MusicQueueEdit["op"], now: { position: number; items: HostItem[]; song?: string }): void => {
      if (op === "clear") list = null;
      else if (list && now.song) ask(list, [now.song], op === "remove" ? "removed" : placeOf(list, now.song, now));
    },
  };
}
