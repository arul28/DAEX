import React from "react";
import { ArrowClockwise, ArrowLeft, Broadcast, CircleNotch, Play, Shuffle, WarningCircle } from "@phosphor-icons/react";

import type { MusicArtistPage, MusicArtistRef, MusicArtistShelf, MusicArtwork, MusicItem } from "../../../shared/types/music";
import { MusicArtBackdrop } from "./MusicPlayer";
import { MusicArt, MusicEmpty, SongRow } from "./musicParts";
import { isNowPlayingItem, queueActions, queueFromList } from "./musicQueue";
import { musicActions } from "./musicStore";
import { ArtistOpener } from "./musicArtistLink";
import { FeatureCard, TileSection, useLoad, type RowProps } from "./musicViewParts";

/** Songs beside the latest release, before "Show all". */
const FIRST_SONGS = 5;

/**
 * An artist (Apple Music): top songs, the latest release, then their albums,
 * singles, playlists and similar artists. One request reads the whole page, and
 * the name that was clicked shows until it lands.
 */
export function ArtistView({
  artist: ref,
  name,
  artwork,
  authorized,
  onBack,
  nowPlayingId,
  isPlaying,
  onOpen,
  onPlayContainer,
}: RowProps & {
  artist: MusicArtistRef;
  name: string;
  artwork: MusicArtwork | null;
  authorized: boolean;
  onBack: () => void;
  onOpen: (item: MusicItem) => void;
  onPlayContainer: (item: MusicItem) => void;
}) {
  const { data, error, loading, reload } = useLoad<MusicArtistPage | null>(() => window.ade!.music!.artist(ref), [ref.by, ref.id]);
  const [allSongs, setAllSongs] = React.useState(false);
  const songs = data?.topSongs ?? [];
  const shown = allSongs ? songs : songs.slice(0, FIRST_SONGS);
  const art = data?.artist.artwork ?? artwork;
  const { station, latestRelease } = data ?? { station: null, latestRelease: null };
  const releases = (title: string, shelf: MusicArtistShelf) => {
    if (!data?.[shelf].items.length) return null;
    const { items, nextOffset } = data[shelf];
    const id = data.artist.id;
    const more = nextOffset === null
      ? undefined
      : { from: nextOffset, load: (offset: number) => window.ade!.music!.artistShelf({ id, shelf, offset }) };
    return <TileSection key={`${id}:${shelf}`} title={title} items={items} more={more} onOpen={onOpen} onPlay={onPlayContainer} shelf />;
  };
  return (
    <div className="ade-music-view" data-testid="music-artist">
      <MusicArtBackdrop artwork={art} in="hero" />
      <div className="ade-music-scroll">
        <button type="button" className="ade-music-back" onClick={onBack}>
          <ArrowLeft size={13} /> Back
        </button>
        <header className="ade-music-hero is-artist">
          <MusicArt artwork={art} size={168} round eager className="ade-music-hero-art" />
          <div className="ade-music-hero-text">
            <div className="kit-eyebrow">Artist</div>
            <h1>{data?.artist.title ?? name}</h1>
            <div className="ade-music-hero-actions">
              <button type="button" className="ade-music-connect" onClick={() => queueFromList(songs)} disabled={!songs.length}>
                <Play size={14} weight="fill" /> Play
              </button>
              <button type="button" className="ade-music-pill" onClick={() => queueFromList(songs, undefined, true)} disabled={!songs.length}>
                <Shuffle size={13} /> Shuffle
              </button>
              {station && authorized ? (
                <button type="button" className="ade-music-pill" onClick={() => void musicActions.playCollection("station", station.id)}>
                  <Broadcast size={13} /> Station
                </button>
              ) : null}
            </div>
          </div>
        </header>
        {error ? (
          <MusicEmpty icon={<WarningCircle size={22} />} title="Couldn't load this artist" hint={error}>
            <button type="button" className="kit-btn" onClick={reload}>
              <ArrowClockwise size={13} /> Try again
            </button>
          </MusicEmpty>
        ) : null}
        {!data && loading ? <div className="ade-music-more"><CircleNotch size={16} className="animate-spin" /></div> : null}
        {!data && !loading && !error ? <MusicEmpty icon={<WarningCircle size={22} />} title="Apple Music has no page for this artist" /> : null}
        {data ? (
          <>
            {/* The songs' artist is the page's own: no links back to it. */}
            <ArtistOpener.Provider value={null}>
              <div className={latestRelease && songs.length ? "ade-music-results-top" : undefined}>
                {latestRelease ? (
                  <section className="ade-music-section ade-music-latest">
                    <h3 className="ade-music-section-title">Latest release</h3>
                    <FeatureCard
                      item={latestRelease}
                      tag={latestRelease.releaseYear ? String(latestRelease.releaseYear) : "New"}
                      detail={latestRelease.trackCount ? `${latestRelease.trackCount} ${latestRelease.trackCount === 1 ? "song" : "songs"}` : null}
                      onOpen={() => onOpen(latestRelease)}
                      onPlay={() => onPlayContainer(latestRelease)}
                    />
                  </section>
                ) : null}
                {songs.length ? (
                  <section className="ade-music-section ade-music-results-songs">
                    <h3 className="ade-music-section-title">
                      Top songs
                      {songs.length > FIRST_SONGS ? (
                        <button type="button" className="ade-music-section-more" onClick={() => setAllSongs(!allSongs)} aria-expanded={allSongs}>
                          {allSongs ? "Show fewer" : `Show all ${songs.length}`}
                        </button>
                      ) : null}
                    </h3>
                    <div className="ade-music-songs" role="table">
                      {shown.map((item, index) => (
                        <SongRow
                          key={item.id}
                          item={item}
                          index={index}
                          current={isNowPlayingItem(item, nowPlayingId)}
                          playing={isPlaying}
                          showAlbum={!latestRelease}
                          onPlay={() => queueFromList(songs, index)}
                          {...(authorized ? queueActions(item) : {})}
                        />
                      ))}
                    </div>
                  </section>
                ) : null}
              </div>
            </ArtistOpener.Provider>
            {releases("Albums", "albums")}
            {releases("Singles and EPs", "singles")}
            {data.playlists.length ? <TileSection title="Playlists" items={data.playlists} onOpen={onOpen} onPlay={onPlayContainer} shelf /> : null}
            {data.similar.length ? <TileSection title="Similar artists" items={data.similar} onOpen={onOpen} shelf /> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
