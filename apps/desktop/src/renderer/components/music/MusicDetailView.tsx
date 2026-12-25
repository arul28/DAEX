import React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowClockwise, ArrowLeft, Play, Shuffle, WarningCircle } from "@phosphor-icons/react";

import type { MusicItem } from "../../../shared/types/music";
import { useLatestCallback } from "../../lib/stableIdentity";
import { Banner } from "../ui/notice/Banner";
import { ArtistName } from "./musicArtistLink";
import { MusicListTools, ReadingList } from "./MusicListTools";
import { MusicArtBackdrop } from "./MusicPlayer";
import { MusicArt, MusicCoverArt, MusicEmpty, SONG_ROW_HEIGHT, coverArts, loadableArtwork } from "./musicParts";
import { isNowPlayingItem, queueFromList } from "./musicQueue";
import { sortFields } from "./musicSort";
import { musicActions } from "./musicStore";
import { PlacedSongRow, type RowProps } from "./musicViewParts";
import { useListPages, useShownItems, useSort } from "./useMusicList";

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  return `${h} hr ${minutes % 60} min`;
}

/** "148 of 150 songs" when the list has some that can't be shown here (local files). */
function songCount(read: number, total: number | null, done: boolean): string | null {
  if (!read) return null;
  if (total === null || total <= read) return `${read.toLocaleString()} songs`;
  return done ? `${read.toLocaleString()} of ${total.toLocaleString()} songs` : `${total.toLocaleString()} songs`;
}

/** An album or playlist: its hero and every song, virtualized. */
export function DetailView({ item, visible, onBack, nowPlayingId, isPlaying }: RowProps & { item: MusicItem; visible: boolean; onBack: () => void }) {
  const kind = item.kind === "album" ? "album" : "playlist";
  const pages = useListPages(
    `${kind}:${item.id}`,
    (offset, limit) => window.ade!.music!.tracks({ kind, id: item.id, library: item.library, offset, limit }),
    visible,
  );
  const { error, loading, total, readOn } = pages;
  const fields = sortFields("playlist");
  const [sort, setSort] = useSort(`apple:${item.id}`, fields);
  const [filter, setFilter] = React.useState("");
  const inOwnOrder = sort.field === "list" && !sort.down;
  const tracks = useShownItems(pages, inOwnOrder ? null : sort, filter);
  const totalMs = React.useMemo(() => pages.items.reduce((sum, t) => sum + (t.durationMs ?? 0), 0), [pages.items]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  // The hero scrolls with the list, so rows are placed relative to where the list starts.
  const [listTop, setListTop] = React.useState(0);
  React.useLayoutEffect(() => setListTop(listRef.current?.offsetTop ?? 0), [tracks.length, error, loading]);
  const virtual = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => SONG_ROW_HEIGHT,
    overscan: 12,
    scrollMargin: listTop,
  });
  const play = (index?: number, shuffle?: boolean) => {
    const asListed = inOwnOrder && !filter.trim();
    // A long list that is still being read is mixed by the main process, which reads all of it.
    if (asListed && (!tracks.length || (shuffle && pages.next !== null))) {
      void musicActions.playCollection(kind, item.id, shuffle);
      return;
    }
    // The order on the page is the order that plays.
    queueFromList(tracks, index, shuffle, asListed ? { list: { kind, id: item.id, library: item.library }, more: pages.next } : undefined);
  };
  const playRow = useLatestCallback((index: number) => play(index));

  return (
    <div className="ade-music-view" data-testid="music-detail">
      <MusicArtBackdrop artwork={item.artwork} in="hero" />
      <div className="ade-music-scroll" ref={scrollRef}>
        <button type="button" className="ade-music-back" onClick={onBack}>
          <ArrowLeft size={13} /> Back
        </button>
        <header className="ade-music-hero">
          {kind === "playlist" && !loadableArtwork(item.artwork) ? (
            // Like its tile: the first four songs' covers, from the songs already read.
            <MusicCoverArt arts={coverArts(pages.items)} size={208} eager className="ade-music-hero-art" />
          ) : (
            <MusicArt artwork={item.artwork} size={208} eager className="ade-music-hero-art" />
          )}
          <div className="ade-music-hero-text">
            <div className="kit-eyebrow">{item.library ? `Library ${kind}` : kind}</div>
            <h1>{item.title}</h1>
            <ArtistName item={item} name={item.subtitle} className="ade-music-hero-sub" />
            <div className="ade-music-hero-meta kit-num">
              {[
                item.releaseYear ? String(item.releaseYear) : null,
                songCount(pages.items.length, total, pages.next === null),
                totalMs && pages.next === null ? formatDuration(totalMs) : null,
              ].filter(Boolean).join(" · ")}
            </div>
            <div className="ade-music-hero-actions">
              <button type="button" className="ade-music-connect" onClick={() => play()} disabled={!tracks.length && !(inOwnOrder && loading)}>
                <Play size={14} weight="fill" /> Play
              </button>
              <button type="button" className="ade-music-pill" onClick={() => play(undefined, true)} disabled={!tracks.length && !(inOwnOrder && loading)}>
                <Shuffle size={13} /> Shuffle
              </button>
            </div>
          </div>
        </header>
        {kind === "playlist" && pages.items.length ? (
          <MusicListTools what="songs" fields={fields} sort={sort} onSort={setSort} filter={filter} onFilter={setFilter} />
        ) : null}
        {error && !tracks.length ? (
          <MusicEmpty icon={<WarningCircle size={22} />} title="Couldn't load the songs" hint={error}>
            <button type="button" className="kit-btn" onClick={readOn}>
              <ArrowClockwise size={13} /> Try again
            </button>
          </MusicEmpty>
        ) : null}
        {loading && !tracks.length ? <ReadingList pages={pages} what="songs" /> : null}
        {!loading && !error && filter.trim() && !tracks.length ? <MusicEmpty icon={null} title="No songs match the filter" /> : null}
        <div ref={listRef} className="ade-music-songs" role="table" style={{ height: virtual.getTotalSize(), position: "relative" }}>
          {virtual.getVirtualItems().map((row) => {
            const track = tracks[row.index]!;
            const current = isNowPlayingItem(track, nowPlayingId);
            return (
              <PlacedSongRow
                key={`${track.id}:${row.index}`}
                item={track}
                index={row.index}
                top={row.start - listTop}
                current={current}
                playing={current && isPlaying}
                cover={kind === "playlist"}
                onPlay={playRow}
              />
            );
          })}
        </div>
        {error && tracks.length ? (
          <Banner
            layout="inline"
            model={{
              id: "music-tracks-partial",
              tone: "warning",
              title: "Couldn't load the rest of the songs",
              detail: error,
              actions: [{ label: "Try again", onClick: readOn }],
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
