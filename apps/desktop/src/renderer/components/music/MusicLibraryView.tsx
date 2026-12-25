import React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowClockwise, CircleNotch, ClockCounterClockwise, MusicNotesSimple, Shuffle, WarningCircle } from "@phosphor-icons/react";

import { MUSIC_MAX_COLLECTION_TRACKS, type MusicItem, type MusicLibraryKind } from "../../../shared/types/music";
import { useLatestCallback } from "../../lib/stableIdentity";
import { MusicListTools, ReadingList } from "./MusicListTools";
import { CollectionTile, MusicEmpty, SONG_ROW_HEIGHT, SongRow } from "./musicParts";
import { isNowPlayingItem, queueActions, queueFromList } from "./musicQueue";
import { librarySort, sortFields } from "./musicSort";
import { musicActions, musicPlaybackCommands } from "./musicStore";
import { PlacedSongRow, TileSection, useLoad, ViewHeader, type RowProps } from "./musicViewParts";
import { useListPages, useShownItems, useSort } from "./useMusicList";

const LIBRARY_LABELS: Record<MusicLibraryKind, string> = { playlists: "Playlists", albums: "Albums", songs: "Songs" };

/** What the account played recently, anywhere: containers to jump back into and songs. */
export function RecentView({ nowPlayingId, isPlaying, onOpen, onPlayContainer }: RowProps & { onOpen: (item: MusicItem) => void; onPlayContainer: (item: MusicItem) => void }) {
  const { data, error, loading, reload } = useLoad(() => window.ade!.music!.recent(), []);
  const tracks = data?.tracks ?? [];
  return (
    <div className="ade-music-view" data-testid="music-recent">
      <ViewHeader title="Recently played">
        <button type="button" className="kit-icon-btn" onClick={reload} aria-label="Refresh" title="Refresh">
          {loading ? <CircleNotch size={14} className="animate-spin" /> : <ArrowClockwise size={14} />}
        </button>
      </ViewHeader>
      <div className="ade-music-scroll">
        {error ? <MusicEmpty icon={<WarningCircle size={22} />} title="Couldn't load recently played" hint={error} /> : null}
        {data && !data.containers.length && !tracks.length ? (
          <MusicEmpty icon={<ClockCounterClockwise size={22} />} title="Nothing played yet" hint="What you play anywhere with Apple Music shows up here." />
        ) : null}
        {data?.containers.length ? <TileSection title="Jump back in" items={data.containers} onOpen={onOpen} onPlay={onPlayContainer} /> : null}
        {tracks.length ? (
          <section className="ade-music-section">
            <h3 className="ade-music-section-title">Songs</h3>
            <div className="ade-music-songs" role="table">
              {tracks.map((item, index) => (
                <SongRow
                  key={`${item.id}:${index}`}
                  item={item}
                  index={index}
                  current={isNowPlayingItem(item, nowPlayingId)}
                  playing={isPlaying}
                  onPlay={() => queueFromList(tracks, index)}
                  {...queueActions(item)}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** Memoized like its tiles, so that a song change does not even look at them. */
const Tiles = React.memo(function Tiles({ items, onOpen, onPlay }: { items: MusicItem[]; onOpen: (item: MusicItem) => void; onPlay: (item: MusicItem) => void }) {
  return items.map((item) => (
    <CollectionTile key={item.id} item={item} onOpen={onOpen} onPlay={onPlay} />
  ));
});

/** Library playlists and albums as a tile grid, songs as a virtual list; pages load as you scroll. */
export function LibraryView({
  kind,
  visible,
  nowPlayingId,
  isPlaying,
  onOpen,
  onPlayContainer,
}: RowProps & { kind: MusicLibraryKind; visible: boolean; onOpen: (item: MusicItem) => void; onPlayContainer: (item: MusicItem) => void }) {
  const fields = sortFields(kind);
  const [sort, setSort] = useSort(`apple:${kind}`, fields);
  const [filter, setFilter] = React.useState("");
  /** Shuffle was pressed and waits for the whole list; the number tells whether something else was played since. */
  const [shuffling, setShuffling] = React.useState<number | null>(null);
  const sorted = librarySort(kind, sort);
  const asked = sorted === "here" ? undefined : sorted.apple;
  const pages = useListPages(
    `${kind}:${asked ?? ""}`,
    (offset, limit) => window.ade!.music!.library({ kind, offset, limit, sort: asked }),
    (visible && (sorted === "here" || Boolean(filter.trim()))) || shuffling !== null,
    true,
  );
  const { error, loading, total, readOn } = pages;
  const items = useShownItems(pages, sorted === "here" ? sort : null, filter);

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const loadNearEnd = React.useCallback(() => {
    const el = scrollRef.current;
    // After a failed page only Try again reads on, not every scroll event.
    // Hidden under an album opened from here, it has no height and is always "near the end".
    if (el?.clientHeight && !error && el.scrollHeight - el.scrollTop - el.clientHeight < 600) readOn();
  }, [error, readOn]);
  // A page that does not fill a tall window leaves nothing to scroll: read on.
  React.useEffect(() => {
    if (items.length > 0) loadNearEnd();
  }, [items.length, loadNearEnd]);
  const showOther = (change: () => void) => {
    change();
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const play = (index?: number, shuffle?: boolean) => {
    // The order on the page is the order that plays.
    const more = sorted === "here" || filter.trim()
      ? undefined
      : { list: { kind: "songs" as const, id: "", library: true, sort: asked }, more: pages.next };
    queueFromList(items, index, shuffle, more);
  };
  // The whole library is mixed by the main process, which starts at once.
  // What only this page knows (the filter) is read first.
  const shuffleAll = () => {
    if (!filter.trim()) void musicActions.playCollection("songs", "", true);
    else {
      // After a failed page: try it again.
      readOn();
      setShuffling(musicPlaybackCommands());
    }
  };
  React.useEffect(() => {
    if (shuffling === null || (pages.next !== null && !error)) return;
    setShuffling(null);
    // A song picked, or a pause, while the library was read wins.
    if (!error && shuffling === musicPlaybackCommands()) queueFromList(items, undefined, true);
  }, [shuffling, error, pages.next, items]);

  const playRow = useLatestCallback((index: number) => play(index));

  const virtual = useVirtualizer({
    count: kind === "songs" ? items.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => SONG_ROW_HEIGHT,
    overscan: 12,
  });

  const found = filter.trim() && pages.next === null ? `${items.length.toLocaleString()} of ` : "";
  const count = total === null ? "" : `${found}${total > MUSIC_MAX_COLLECTION_TRACKS ? `the first ${MUSIC_MAX_COLLECTION_TRACKS.toLocaleString()} of ` : ""}${total.toLocaleString()} ${kind}`;
  const loadError = error ? (
    <MusicEmpty icon={<WarningCircle size={22} />} title={pages.items.length ? `Couldn't load all ${kind}` : `Couldn't load your ${kind}`} hint={error}>
      <button type="button" className="kit-btn" onClick={readOn}>
        <ArrowClockwise size={13} /> Try again
      </button>
    </MusicEmpty>
  ) : null;

  return (
    <div className="ade-music-view" data-testid={`music-library-${kind}`}>
      <ViewHeader eyebrow="Library" title={LIBRARY_LABELS[kind]}>
        <span className="kit-num ade-music-count">{count}</span>
        {pages.items.length || pages.next !== null ? (
          <MusicListTools
            what={kind}
            fields={fields}
            sort={sort}
            onSort={(next) => showOther(() => setSort(next))}
            filter={filter}
            onFilter={(next) => showOther(() => setFilter(next))}
          />
        ) : null}
        {kind === "songs" && items.length ? (
          <button type="button" className="ade-music-pill" onClick={shuffleAll} disabled={shuffling !== null} aria-busy={shuffling !== null}>
            {shuffling !== null ? <CircleNotch size={13} className="animate-spin" /> : <Shuffle size={13} />} Shuffle
          </button>
        ) : null}
      </ViewHeader>
      <div className="ade-music-scroll" ref={scrollRef} onScroll={loadNearEnd}>
        {items.length ? null : loadError}
        {!error && !loading && items.length === 0 ? (
          <MusicEmpty icon={<MusicNotesSimple size={22} />} title={pages.items.length ? `No ${kind} match the filter` : `No ${kind} in your library yet`} />
        ) : null}
        {loading && !items.length ? <ReadingList pages={pages} what={kind} /> : null}
        {kind === "songs" ? (
          <div className="ade-music-songs" role="table" style={{ height: virtual.getTotalSize(), position: "relative" }}>
            {virtual.getVirtualItems().map((row) => {
              const item = items[row.index]!;
              const current = isNowPlayingItem(item, nowPlayingId);
              return (
                <PlacedSongRow
                  key={`${item.id}:${row.index}`}
                  item={item}
                  index={row.index}
                  top={row.start}
                  current={current}
                  playing={current && isPlaying}
                  cover
                  onPlay={playRow}
                />
              );
            })}
          </div>
        ) : (
          <div className="ade-music-tiles is-grid is-long">
            <Tiles items={items} onOpen={onOpen} onPlay={onPlayContainer} />
          </div>
        )}
        {items.length ? loadError : null}
        {loading && items.length ? <div className="ade-music-more"><CircleNotch size={14} className="animate-spin" /></div> : null}
      </div>
    </div>
  );
}
