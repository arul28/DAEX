import type { MusicItem, MusicLibraryKind, MusicLibrarySort } from "../../../shared/types/music";

/** `list` is the order the list has by itself. */
export type SortField = "list" | "title" | "artist" | "album" | "genre" | "released" | "time" | "added";
export type MusicSort = { field: SortField; down: boolean };

const LETTERS = ["A to Z", "Z to A"] as const;
const DATES = ["Oldest first", "Newest first"] as const;
/** Each choice by name, and what its two directions mean. */
export const SORT_WORDS: Record<SortField, { name: string; directions: readonly [up: string, down: string] }> = {
  list: { name: "Playlist order", directions: ["First to last", "Last to first"] },
  title: { name: "Title", directions: LETTERS },
  artist: { name: "Artist", directions: LETTERS },
  album: { name: "Album", directions: LETTERS },
  genre: { name: "Genre", directions: LETTERS },
  released: { name: "Release date", directions: DATES },
  time: { name: "Time", directions: ["Shortest first", "Longest first"] },
  added: { name: "Date added", directions: DATES },
};

type SortedList = MusicLibraryKind | "playlist";

/** What a list can be sorted by: what Apple tells about its items. The first one is how it comes. */
const FIELDS: Record<SortedList, SortField[]> = {
  playlist: ["list", "title", "artist", "album", "genre", "released", "time"],
  songs: ["title", "artist", "album", "genre", "released", "time", "added"],
  albums: ["title", "artist", "released", "added"],
  playlists: ["title", "added"],
};
export const sortFields = (list: SortedList): SortField[] => FIELDS[list];

/**
 * Who puts a library list in order: `apple` with what to ask it for (nothing is
 * its own order, by title), so that the page can show the first songs at once,
 * or this page, which needs the whole list for it.
 */
export function librarySort(kind: MusicLibraryKind, sort: MusicSort): { apple: MusicLibrarySort | undefined } | "here" {
  // Apple's website sorts the playlists itself too, and not the way Apple sends them.
  if (kind === "playlists") return "here";
  if (sort.field === "title") return { apple: sort.down ? "-name" : undefined };
  if (sort.field === "added") return { apple: sort.down ? "-dateAdded" : "dateAdded" };
  return "here";
}

const letters = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const plain = new Intl.Collator();
const byDigit = (text: string) => (text[0]! >= "0" && text[0]! <= "9" ? 1 : 0);

/** A name as Apple Music sorts it: without its article. */
const nameKey = (text: string | null | undefined): string | null =>
  text?.trim().toLowerCase().replace(/^(?:the|an?)\s+(?=\S)/, "") || null;

type Key = string | number | null;
const KEYS: Record<Exclude<SortField, "list"> | "disc" | "track", (item: MusicItem) => Key> = {
  title: (item) => nameKey(item.title),
  artist: (item) => nameKey(item.subtitle),
  album: (item) => nameKey(item.album),
  genre: (item) => nameKey(item.genre),
  released: (item) => item.releaseDate ?? (item.releaseYear ? String(item.releaseYear) : null),
  time: (item) => item.durationMs,
  added: (item) => item.addedAt ?? null,
  disc: (item) => item.disc ?? null,
  track: (item) => item.track ?? null,
};
/** What decides between two items that are equal: an artist's songs stay by album, and an album in its order. */
const TIES: Record<Exclude<SortField, "list">, Array<keyof typeof KEYS>> = {
  title: ["artist"],
  artist: ["album", "disc", "track"],
  album: ["artist", "disc", "track"],
  genre: ["artist", "album", "disc", "track"],
  released: ["artist", "album", "disc", "track"],
  time: [],
  added: [],
};

/** Names with a number in front come after the letters, as in Apple Music. What is not known comes last, both ways. */
function compareKeys(a: Key, b: Key, down: boolean): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  const order = typeof a === "number" || typeof b === "number"
    ? Number(a) - Number(b)
    : byDigit(a) - byDigit(b) || letters.compare(a, b);
  return down ? -order : order;
}

/** The whole list in another order. */
export function sortItems(items: MusicItem[], { field, down }: MusicSort): MusicItem[] {
  if (field === "list") return down ? [...items].reverse() : items;
  if (field === "title" && items[0]?.kind === "playlist") {
    // As on Apple's website: the favorites, then every name as it is written.
    const way = down ? -1 : 1;
    return items
      .map((item) => ({ item, name: item.title.toLowerCase() }))
      .sort((a, b) => Number(Boolean(b.item.favorites)) - Number(Boolean(a.item.favorites)) || way * plain.compare(a.name, b.name))
      .map(({ item }) => item);
  }
  const keys = [field, ...TIES[field]].map((name) => KEYS[name]);
  return items
    .map((item) => ({ item, keys: keys.map((key) => key(item)) }))
    .sort((a, b) => {
      for (let i = 0; i < keys.length; i += 1) {
        const order = compareKeys(a.keys[i]!, b.keys[i]!, i === 0 && down);
        if (order) return order;
      }
      return 0;
    })
    .map(({ item }) => item);
}

const plainText = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const searchable = new WeakMap<MusicItem, string>();
const textOf = (item: MusicItem): string => {
  let text = searchable.get(item);
  if (text === undefined) {
    text = plainText(`${item.title} ${item.subtitle} ${item.album ?? ""}`);
    searchable.set(item, text);
  }
  return text;
};

/** The items that have every word of `filter` in their title, artist or album. */
export function filterItems(items: MusicItem[], filter: string): MusicItem[] {
  const words = plainText(filter).split(/\s+/).filter(Boolean);
  return words.length ? items.filter((item) => words.every((word) => textOf(item).includes(word))) : items;
}

/* ---------- The remembered choice ---------- */

const SORT_KEY = "ade.music.sort";
/** Lists whose order is remembered; the one changed longest ago is forgotten first. */
const MAX_REMEMBERED = 200;

function rememberedSorts(): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(SORT_KEY) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** The order chosen before for this list (`-artist`: by artist, from Z), or its own order. */
export function rememberedSort(place: string, fields: SortField[]): MusicSort {
  const saved = String(rememberedSorts()[place] ?? "");
  const field = fields.find((name) => name === saved.replace(/^-/, ""));
  return field ? { field, down: saved.startsWith("-") } : { field: fields[0]!, down: false };
}

export function rememberSort(place: string, fields: SortField[], { field, down }: MusicSort): void {
  const { [place]: _before, ...others } = rememberedSorts();
  const kept = Object.entries(others).slice(1 - MAX_REMEMBERED);
  if (field !== fields[0] || down) kept.push([place, `${down ? "-" : ""}${field}`]);
  try {
    window.localStorage.setItem(SORT_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Not remembered; the list is sorted all the same.
  }
}
