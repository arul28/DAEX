import React from "react";
import { MusicNotesSimple } from "@phosphor-icons/react";

import { AppleMusicAppIcon, AppleMusicBadge } from "./musicParts";
import { useMusicState } from "./musicStore";
// The home page shows the icon without the rest of the Music tab's styles.
import "./musicProvider.css";

export function useMusicProvider() {
  return useMusicState((state) => state?.provider ?? "apple");
}

export function useMusicProviderName(): string {
  return useMusicProvider() === "spotify" ? "Spotify" : "Apple Music";
}

/** Read once per window; asked again as long as there is none, so an app installed later gets its icon. */
let spotifyIcon: string | null = null;
let reading: Promise<string | null> | null = null;

/**
 * The icon of the Spotify app on this computer, as its own files have it. DAEX
 * ships no Spotify artwork: without the app it is a plain note.
 */
export function SpotifyAppIcon({ size = 16, className }: { size?: number; className?: string }) {
  const [icon, setIcon] = React.useState(spotifyIcon);
  // Another status can mean that Spotify was installed just now.
  const status = useMusicState((state) => state?.app?.status);
  React.useEffect(() => {
    if (spotifyIcon) return undefined;
    let live = true;
    reading ??= (window.ade?.music?.spotifyIcon() ?? Promise.resolve(null)).catch(() => null).finally(() => {
      reading = null;
    });
    void reading.then((found) => {
      spotifyIcon ??= found;
      if (live) setIcon(found);
    });
    return () => {
      live = false;
    };
  }, [status]);
  if (icon) return <img src={icon} width={size} height={size} className={className} alt="" aria-hidden draggable={false} />;
  return (
    <span className={`ade-music-app-tile${className ? ` ${className}` : ""}`} style={{ width: size, height: size }} aria-hidden>
      <MusicNotesSimple size={Math.round(size * 0.6)} weight="fill" />
    </span>
  );
}

export function MusicProviderIcon({ size = 16, className }: { size?: number; className?: string }) {
  return useMusicProvider() === "spotify"
    ? <SpotifyAppIcon size={size} className={className} />
    : <AppleMusicAppIcon size={size} className={className} />;
}

/** Whose music this is: Apple's badge, or the Spotify app by its icon and name. */
export function MusicProviderBadge({ height = 28, className }: { height?: number; className?: string }) {
  if (useMusicProvider() === "apple") return <AppleMusicBadge height={height} className={className} />;
  return (
    <span className={`ade-music-app-name${className ? ` ${className}` : ""}`} style={{ height }}>
      <SpotifyAppIcon size={Math.round(height * 0.72)} />
      Spotify
    </span>
  );
}
