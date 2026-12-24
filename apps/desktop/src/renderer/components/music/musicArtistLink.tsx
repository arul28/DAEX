import React from "react";

import type { MusicArtistRef, MusicItem, MusicNowPlaying } from "../../../shared/types/music";

/** Opens an artist's page. Null where there is none: the Spotify app's songs, and outside the Music tab. */
export const ArtistOpener = React.createContext<((ref: MusicArtistRef, name: string) => void) | null>(null);

/** Who made this song or album, or null when Apple cannot say (a library item with no catalog match). */
function artistOf(item: MusicItem | MusicNowPlaying): MusicArtistRef | null {
  if ("artistId" in item && item.artistId) return { by: "artist", id: item.artistId };
  const kind = "kind" in item ? item.kind : "song";
  if (kind !== "song" && kind !== "album") return null;
  const id = item.catalogId ?? (item.library ? null : item.id);
  return id ? { by: kind, id } : null;
}

/** The artist's name on a song or album. A link to their page where there is one, plain text elsewhere. */
export function ArtistName({ item, name, className }: { item: MusicItem | MusicNowPlaying; name: string; className: string }) {
  const open = React.useContext(ArtistOpener);
  const ref = open && name ? artistOf(item) : null;
  if (!open || !ref) return <span className={className} title={name}>{name}</span>;
  return (
    <button type="button" className={`${className} ade-music-artist-link`} onClick={() => open(ref, name)} title={`Go to ${name}`}>
      {name}
    </button>
  );
}
