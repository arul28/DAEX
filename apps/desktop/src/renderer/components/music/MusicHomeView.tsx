import React from "react";
import { CircleNotch, House } from "@phosphor-icons/react";

import type { MusicItem, MusicShelf } from "../../../shared/types/music";
import { MusicEmpty } from "./musicParts";
import { MusicLoadError, TileSection, useLoad, ViewHeader } from "./musicViewParts";

/** What Apple Music recommends to this listener, row by row. One request; the covers load as they scroll into view. */
export function HomeView({ onOpen, onPlayContainer }: { onOpen: (item: MusicItem) => void; onPlayContainer: (item: MusicItem) => void }) {
  const { data, error, loading, reload } = useLoad<MusicShelf[]>(() => window.ade!.music!.home(), []);
  return (
    <div className="ade-music-view" data-testid="music-home">
      <ViewHeader title="Home" />
      <div className="ade-music-scroll">
        {error ? <MusicLoadError what="home" title="Couldn't load your recommendations" error={error} onRetry={reload} /> : null}
        {!data && loading ? <div className="ade-music-more"><CircleNotch size={16} className="animate-spin" /></div> : null}
        {data && !data.length ? (
          <MusicEmpty icon={<House size={22} />} title="Nothing recommended yet" hint="Play some music, and Apple Music fills this page with picks for you." />
        ) : null}
        {data?.map((shelf) => (
          <TileSection key={shelf.id} title={shelf.title} items={shelf.items} onOpen={onOpen} onPlay={onPlayContainer} shelf />
        ))}
      </div>
    </div>
  );
}
