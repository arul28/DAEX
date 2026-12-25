import React from "react";
import { CircleNotch, Play } from "@phosphor-icons/react";

import type { MusicItem, MusicPage } from "../../../shared/types/music";
import { CollectionTile, MusicArt, SongRow } from "./musicParts";
import { queueActions } from "./musicQueue";
import { Banner } from "../ui/notice/Banner";
import { friendlyMusicError } from "./musicStore";

/** What every view that lists songs needs to mark the playing row. */
export type RowProps = { nowPlayingId: string | null; isPlaying: boolean };

/**
 * One song of a long, virtualized list. Memoized, or each scroll step would
 * redraw every row on screen: `onPlay` must stay the same function.
 */
export const PlacedSongRow = React.memo(function PlacedSongRow({
  item,
  index,
  top,
  current,
  playing,
  cover,
  onPlay,
}: {
  item: MusicItem;
  index: number;
  top: number;
  current: boolean;
  playing: boolean;
  /** The songs are of more than one album: show each one's cover and album. */
  cover: boolean;
  onPlay: (index: number) => void;
}) {
  return (
    <SongRow
      item={item}
      index={index}
      current={current}
      playing={playing}
      showArt={cover}
      showAlbum={cover}
      // A music video has its place in the list, but does not play here.
      onPlay={item.video ? undefined : () => onPlay(index)}
      {...queueActions(item)}
      style={{ position: "absolute", top: 0, left: 0, right: 0, transform: `translateY(${top}px)` }}
    />
  );
});

export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return friendlyMusicError(raw) ?? "Something went wrong with Apple Music. Try again.";
}

/** A page, or a part of one, that Apple Music did not send. */
export function MusicLoadError({ what, title, error, onRetry }: { what: string; title: string; error: string; onRetry: () => void }) {
  return (
    <Banner
      layout="inline"
      style={{ margin: "12px 0" }}
      model={{
        id: `music-${what}`,
        tone: "error",
        title,
        detail: error,
        actions: [{ label: "Try again", onClick: onRetry }],
        report: { surface: `music_${what}` },
      }}
    />
  );
}

/** Run an async read whenever `deps` change; keep the last result while the next loads. */
export function useLoad<T>(load: (() => Promise<T>) | null, deps: React.DependencyList) {
  const [data, setData] = React.useState<T | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [nonce, setNonce] = React.useState(0);
  React.useEffect(() => {
    if (!load) {
      // Nothing to read now: no spinner, error or answer may stay from before.
      setData(null);
      setError(null);
      setLoading(false);
      return undefined;
    }
    let live = true;
    setLoading(true);
    setError(null);
    load().then(
      (value) => {
        if (!live) return;
        setData(value);
        setLoading(false);
      },
      (err: unknown) => {
        if (!live) return;
        setError(errorText(err));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);
  return { data, error, loading, reload: () => setNonce((n) => n + 1) };
}

export function ViewHeader({ title, eyebrow, children }: { title: string; eyebrow?: string; children?: React.ReactNode }) {
  return (
    <header className="ade-music-view-head">
      <div className="min-w-0">
        {eyebrow ? <div className="kit-eyebrow">{eyebrow}</div> : null}
        <h2>{title}</h2>
      </div>
      {children}
    </header>
  );
}

/** One item shown large, beside a list of songs: the best search match, an artist's latest release. */
export function FeatureCard({
  item,
  tag,
  detail,
  onOpen,
  onPlay,
}: {
  item: MusicItem;
  tag: string;
  detail: string | null;
  onOpen: () => void;
  onPlay?: () => void;
}) {
  const artist = item.kind === "artist";
  return (
    <div
      className={`ade-music-top-result${artist ? " is-artist" : ""}`}
      style={item.artwork?.bgColor ? ({ "--music-tint": `#${item.artwork.bgColor}` } as React.CSSProperties) : undefined}
    >
      <button type="button" className="ade-music-top-open" onClick={onOpen}>
        <MusicArt artwork={item.artwork} size={104} round={artist} eager className="ade-music-top-art" />
        <span className="ade-music-top-title">{item.title}</span>
        <span className="ade-music-top-sub">
          <span className="kit-tag">{tag}</span>
          {detail ? <span className="truncate">{detail}</span> : null}
        </span>
      </button>
      {onPlay ? (
        <button type="button" className="ade-music-top-play" onClick={onPlay} aria-label={`Play ${item.title}`} title="Play">
          <Play size={18} weight="fill" />
        </button>
      ) : null}
    </div>
  );
}

/** Tiles drawn before "Show all". */
const FIRST_TILES = 12;

export function TileSection({
  title,
  items,
  onOpen,
  onPlay,
  shelf = false,
  more,
}: {
  title: string;
  items: MusicItem[];
  onOpen: (item: MusicItem) => void;
  onPlay?: (item: MusicItem) => void;
  /** One scrolling row instead of a grid, until all are shown. */
  shelf?: boolean;
  /** Where the items go on, when there are more than `items`. */
  more?: { from: number; load: (offset: number) => Promise<MusicPage> };
}) {
  const [all, setAll] = React.useState(false);
  const [rest, setRest] = React.useState<MusicItem[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [failed, setFailed] = React.useState<string | null>(null);
  const next = React.useRef<number | null>(more?.from ?? null);
  const live = React.useRef(true);
  React.useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const readOn = async () => {
    if (!more || loading) return;
    setLoading(true);
    setFailed(null);
    try {
      while (live.current && next.current !== null) {
        const page = await more.load(next.current);
        next.current = page.nextOffset;
        // A release that came out in between moves the pages by one.
        const isNew = (had: MusicItem[]) => (item: MusicItem) => ![...items, ...had].some((other) => other.id === item.id);
        if (live.current) setRest((had) => [...had, ...page.items.filter(isNew(had))]);
      }
    } catch (error) {
      // What came so far stays; trying again goes on from there.
      if (live.current) setFailed(errorText(error));
    }
    if (live.current) setLoading(false);
  };
  const list = all ? [...items, ...rest] : items.slice(0, FIRST_TILES);
  return (
    <section className={`ade-music-section${shelf && !all ? " is-row" : ""}`}>
      <h3 className="ade-music-section-title">
        {title}
        {loading && all ? <CircleNotch size={13} className="animate-spin" /> : null}
        {items.length > FIRST_TILES || more ? (
          <button
            type="button"
            className="ade-music-section-more"
            aria-expanded={all}
            onClick={() => {
              setAll(!all);
              if (!all) void readOn();
            }}
          >
            {all ? "Show fewer" : "Show all"}
          </button>
        ) : null}
      </h3>
      <div className={shelf && !all ? "ade-music-tiles is-shelf" : "ade-music-tiles is-grid"}>
        {list.map((item) => (
          <CollectionTile key={`${item.kind}:${item.id}`} item={item} onOpen={onOpen} onPlay={onPlay} />
        ))}
      </div>
      {failed && all ? (
        <MusicLoadError what="shelf" title="Couldn't load the rest" error={failed} onRetry={() => void readOn()} />
      ) : null}
    </section>
  );
}
