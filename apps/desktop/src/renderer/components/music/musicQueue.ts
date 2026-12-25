import { queueableId, type MusicItem, type MusicQueue, type MusicQueueEdit, type MusicSongList } from "../../../shared/types/music";
import { musicActions } from "./musicStore";

/**
 * Every song the Music page plays goes through here.
 *
 * MusicKit's queue takes catalog ids: a list with a library id (`i.…`) in it
 * fails with REQUEST_ERROR, and Play Next / Play Later reject one too. Library
 * songs carry their catalog id, so they are queued by that. The player then
 * reports catalog ids, so "is this row playing" compares catalog ids as well.
 */

/** Whether this row is the song the player reports as now playing. */
export function isNowPlayingItem(item: MusicItem, nowPlayingId: string | null): boolean {
  return nowPlayingId !== null && (item.catalogId ?? item.id) === nowPlayingId;
}

/**
 * Play a list the page shows, from the song at `index`, or without one from the
 * start (from any song when shuffle is on). The whole list goes along: the main
 * process gives the player the part it needs, and mixes all of it for shuffle.
 * Songs with no queueable id are left out (the chosen one still plays on its own).
 *
 * `source`: the list as Apple has it, in the same order, and in `more` where the
 * songs start that the page has not read yet.
 */
export function queueFromList(
  items: readonly MusicItem[],
  index?: number,
  shuffle?: boolean,
  source?: { list: MusicSongList; more: number | null },
): void {
  const chosen = index === undefined ? undefined : items[index];
  const chosenId = chosen && queueableId(chosen);
  if (chosen && !chosenId) {
    void musicActions.playItems({ ids: [chosen.id], index: 0 });
    return;
  }
  const ids: string[] = [];
  const artists: string[] = [];
  let at: number | undefined;
  items.forEach((item, i) => {
    const id = queueableId(item);
    if (!id) return;
    if (i === index) at = ids.length;
    ids.push(id);
    artists.push(item.subtitle);
  });
  if (ids.length) void musicActions.playItems({ ids, artists, index: at, shuffle, source: source?.list, more: source?.more ?? undefined });
}

/**
 * Play Next / Play Later handlers for one song row, or undefined (no menu
 * entries) when the song has nothing MusicKit can queue.
 */
export function queueActions(item: MusicItem): { onPlayNext?: () => void; onPlayLater?: () => void } {
  const id = queueableId(item);
  if (!id) return {};
  return {
    onPlayNext: () => void musicActions.playNext([id]),
    onPlayLater: () => void musicActions.playLater([id]),
  };
}

/** The list as it will be after an edit, so the page does not wait for the player to say so. */
export function withQueueEdit(queue: MusicQueue, edit: MusicQueueEdit): MusicQueue {
  if (edit.op === "clear") return { ...queue, items: queue.items.slice(0, queue.position + 1) };
  const items = [...queue.items];
  const [song] = items.splice(edit.index, 1);
  if (song && edit.op === "move") items.splice(edit.to, 0, song);
  return { ...queue, items };
}
