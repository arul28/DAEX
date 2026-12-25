import React from "react";
import { CaretRight, Queue } from "@phosphor-icons/react";

import type { MusicItem, MusicQueue, MusicQueueEdit } from "../../../shared/types/music";
import { MusicEmpty, SongRow } from "./musicParts";
import { withQueueEdit } from "./musicQueue";
import { musicActions, useMusicState } from "./musicStore";
import { MusicLoadError, useLoad, ViewHeader, type RowProps } from "./musicViewParts";

/** Rows drawn; the rest is a count. */
const MAX_ROWS = 100;

/**
 * Up Next: the player's own queue (catalog songs), the current one first. The
 * songs that follow can be dragged, moved to the front, removed or cleared,
 * except on a station.
 */
export function QueueView({ nowPlayingId, isPlaying, visible, hostStatus }: RowProps & { visible: boolean; hostStatus: string }) {
  const revision = useMusicState((s) => s?.queueRevision ?? 0);
  /** What the queue was read for. Hidden under another page it is not read again. */
  const now = `${revision}:${nowPlayingId}:${hostStatus}`;
  const [readFor, setReadFor] = React.useState(now);
  if (visible && readFor !== now) setReadFor(now);
  const { data, error, reload } = useLoad<MusicQueue>(() => window.ade!.music!.queue(), [readFor]);
  const editable = data?.editable === true && hostStatus === "running";
  /** The list as an edit leaves it, until the player's own list lands. */
  const [edited, setEdited] = React.useState<MusicQueue | null>(null);
  React.useEffect(() => setEdited(null), [data]);
  const queue = edited ?? data;
  const position = queue?.position ?? -1;
  const items = queue?.items ?? [];
  const current = position >= 0 ? items[position] : undefined;
  const first = position + 1;
  const upcoming = items.slice(first);

  const listRef = React.useRef<HTMLDivElement>(null);
  /** The row whose Remove button takes the keyboard after one was removed. */
  const focusRow = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (focusRow.current === null) return;
    const buttons = listRef.current?.querySelectorAll<HTMLElement>("[data-remove]");
    buttons?.[Math.min(focusRow.current, buttons.length - 1)]?.focus();
    focusRow.current = null;
  }, [edited]);

  const edit = (change: MusicQueueEdit) => {
    if (!queue) return;
    if (change.op === "remove" && document.activeElement?.matches(":focus-visible")) focusRow.current = change.index - first;
    setEdited(withQueueEdit(queue, change));
    void musicActions.editQueue(change).then((result) => {
      if (!result.ok) setEdited(null);
    });
  };

  // Native drag and drop: one listener set per drag, nothing measured or animated.
  const [dragged, setDragged] = React.useState<number | null>(null);
  const [dropAt, setDropAt] = React.useState<number | null>(null);
  const endDrag = () => {
    setDragged(null);
    setDropAt(null);
  };
  // The song that is dragged starts to play: it left the list.
  React.useEffect(() => {
    if (dragged !== null && dragged <= position) endDrag();
  }, [dragged, position]);
  const drop = () => {
    const song = dragged === null ? undefined : items[dragged];
    if (song && dragged !== null && dragged > position && dropAt !== null) {
      // The gap below the song itself closes when it is taken out.
      const to = dropAt > dragged ? dropAt - 1 : dropAt;
      if (to !== dragged) edit({ op: "move", index: dragged, id: song.id, to });
    }
    endDrag();
  };

  // A row keeps its key when the songs above it change, so it is moved and not built again.
  const seen = new Map<string, number>();
  const rowKey = (item: MusicItem) => {
    const nth = seen.get(item.id) ?? 0;
    seen.set(item.id, nth + 1);
    return `${item.id}:${nth}`;
  };

  return (
    <div className="ade-music-view ade-music-queue" data-testid="music-queue">
      <ViewHeader title="Up Next">
        {hostStatus === "suspended" ? <span className="kit-tag">Resumes where you left off</span> : null}
        {editable && upcoming.length ? (
          <button type="button" className="ade-music-pill is-small" onClick={() => edit({ op: "clear" })}>Clear</button>
        ) : null}
      </ViewHeader>
      <div className="ade-music-scroll">
        {error ? <MusicLoadError what="queue" title="Couldn't read the queue" error={error} onRetry={reload} /> : null}
        {queue && !items.length && !error ? (
          <MusicEmpty icon={<Queue size={22} />} title="Nothing queued" hint="Play a song, album or playlist and what comes next shows here." />
        ) : null}
        {current ? (
          <section className="ade-music-section">
            <h3 className="kit-eyebrow">Now playing</h3>
            <div className="ade-music-songs" role="table">
              <SongRow item={current} index={position} current playing={isPlaying} onPlay={() => void musicActions.toggle()} />
            </div>
          </section>
        ) : null}
        {upcoming.length ? (
          <section className="ade-music-section">
            <h3 className="kit-eyebrow">
              Next <span className="kit-num">{upcoming.length}</span>
            </h3>
            <div
              ref={listRef}
              className="ade-music-songs"
              role="table"
              onDragOver={dragged === null ? undefined : (event) => event.preventDefault()}
              onDrop={dragged === null ? undefined : (event) => {
                event.preventDefault();
                drop();
              }}
            >
              {upcoming.slice(0, MAX_ROWS).map((item, i) => {
                const index = first + i;
                return (
                  <SongRow
                    key={rowKey(item)}
                    item={item}
                    index={i}
                    current={false}
                    playing={false}
                    onPlay={() => void musicActions.playAt(index)}
                    onPlayNext={editable && i > 0 ? () => edit({ op: "move", index, id: item.id, to: first }) : undefined}
                    onRemove={editable ? () => edit({ op: "remove", index, id: item.id }) : undefined}
                    drag={editable ? {
                      dragging: dragged === index,
                      line: dragged === null ? null : dropAt === index ? "above" : i === upcoming.length - 1 && dropAt === index + 1 ? "below" : null,
                      onStart: () => setDragged(index),
                      onOver: (below) => setDropAt(below ? index + 1 : index),
                      onEnd: endDrag,
                    } : undefined}
                  />
                );
              })}
            </div>
            {upcoming.length > MAX_ROWS ? (
              <div className="ade-music-more kit-num">
                and {upcoming.length - MAX_ROWS} more <CaretRight size={11} />
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}
