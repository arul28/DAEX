import fs from "node:fs";

import type { MusicNowPlaying, MusicRepeatMode } from "../../../shared/types/music";
import { writeTextAtomic } from "../shared/utils";
import { playedList, type ListSong, type PlayedList } from "./appleQueue";

/** What Apple Music continues with after ADE was closed. */
export type MusicResume = {
  ids: string[];
  index: number;
  position: number;
  repeat: MusicRepeatMode;
  shuffle: boolean;
  nowPlaying: MusicNowPlaying;
  list: PlayedList | null;
  /** The songs played last, newest first: shuffle plays them last. */
  heard: string[];
};

/** A list that can't be read from Apple again is kept up to this many songs. */
const MAX_SONGS = 1_000;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/**
 * The queue between two launches, in one small file next to the other music
 * settings. It says what the person listened to, so Disconnect deletes it.
 */
export function createMusicResumeFile(file: string, logger?: { warn: (event: string, data?: Record<string, unknown>) => void }) {
  let written: string | null = null;
  const failed = (event: string, error: unknown) =>
    logger?.warn(event, { error: error instanceof Error ? error.message : String(error) });
  return {
    read: (): MusicResume | null => {
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (error) {
        // No file: nothing was played yet.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") failed("music.resume_unreadable", error);
        return null;
      }
      try {
        const saved = JSON.parse(text) as Partial<MusicResume>;
        const ids = strings(saved.ids);
        const index = saved.index;
        if (!Number.isInteger(index) || !ids[index!] || typeof saved.nowPlaying?.title !== "string") return null;
        const list = saved.list;
        const songs = Array.isArray(list?.songs) ? list.songs.filter((song): song is ListSong => typeof song?.id === "string" && typeof song.artist === "string") : [];
        return {
          ids,
          index: index!,
          position: Number.isFinite(saved.position) ? Math.max(0, saved.position!) : 0,
          repeat: saved.repeat === 1 || saved.repeat === 2 ? saved.repeat : 0,
          shuffle: saved.shuffle === true,
          nowPlaying: saved.nowPlaying,
          list: list ? playedList({
            songs,
            source: list.source ?? null,
            more: typeof list.more === "number" ? list.more : null,
            mix: Array.isArray(list.mix) ? [] : null,
            next: strings(list.next),
            last: strings(list.last),
            removed: strings(list.removed),
            station: typeof list.station === "string" ? list.station : null,
          }) : null,
          heard: strings(saved.heard),
        };
      } catch (error) {
        failed("music.resume_unreadable", error);
        return null;
      }
    },
    write: (resume: MusicResume): void => {
      const { list } = resume;
      // The mix can be long, and the part of it that comes next is in `ids`.
      const mix = list?.mix ? [] : null;
      const kept: PlayedList | null = !list ? null
        // Apple has the list: it is read again when it is needed.
        : list.source ? { ...list, mix, songs: [], more: 0 }
        : list.songs.length <= MAX_SONGS ? { ...list, mix } : null;
      const text = JSON.stringify({ ...resume, list: kept });
      if (text === written) return;
      try {
        writeTextAtomic(file, text);
        written = text;
      } catch (error) {
        failed("music.resume_save_failed", error);
      }
    },
    clear: (): void => {
      written = null;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        failed("music.resume_delete_failed", error);
      }
    },
  };
}

export type MusicResumeFile = ReturnType<typeof createMusicResumeFile>;
