import React from "react";
import { CaretUp, Queue } from "@phosphor-icons/react";

import { ArtistName } from "./musicArtistLink";
import { MusicArt } from "./musicParts";
import { MusicArtBackdrop, MusicLikeButton, MusicSeek, MusicTransport, MusicVolume, PlayerIconButton } from "./MusicPlayer";
import { useMusicState } from "./musicStore";

/**
 * The Music tab's bottom player: the compact form of the Now Playing card, shown
 * while the card is hidden or the window is too narrow for it. Artwork and
 * title, love, the transport pill over the scrubber, Up Next and volume.
 */
export function MusicNowPlayingBar({
  queueOpen,
  onToggleQueue,
  onExpand,
}: {
  queueOpen: boolean;
  onToggleQueue: () => void;
  /** Show the Now Playing card instead (absent when there is no room for it). */
  onExpand?: () => void;
}) {
  const nowPlaying = useMusicState((s) => s?.playback.nowPlaying ?? null);
  const hostStarting = useMusicState((s) => s?.host.status === "starting");
  const authorized = useMusicState((s) => Boolean(s?.authorized));
  const disabled = !authorized || !nowPlaying;

  return (
    <footer className="ade-music-bar ade-chat-scene-plane" data-testid="music-now-playing-bar" data-onboarding-anchor="music-player">
      <MusicArtBackdrop artwork={nowPlaying?.artwork} in="bar" />
      <div className="ade-music-bar-now">
        <button
          type="button"
          className="ade-music-bar-art"
          onClick={onExpand ?? onToggleQueue}
          title={onExpand ? "Show player" : "Up Next"}
          disabled={!nowPlaying}
        >
          <MusicArt artwork={nowPlaying?.artwork} size={52} eager />
        </button>
        <div className="ade-music-bar-titles">
          <div className="ade-music-bar-title" title={nowPlaying?.title}>
            {nowPlaying?.title ?? (hostStarting ? "Starting the player" : "Not playing")}
          </div>
          {nowPlaying ? (
            <div className="ade-music-bar-line">
              <ArtistName item={nowPlaying} name={nowPlaying.artist} className="ade-music-bar-artist" />
              {nowPlaying.album ? <span className="ade-music-bar-artist" title={nowPlaying.album}>— {nowPlaying.album}</span> : null}
            </div>
          ) : (
            <div className="ade-music-bar-artist">Pick something to play</div>
          )}
        </div>
        <MusicLikeButton size="sm" />
      </div>

      <div className="ade-music-bar-center">
        <MusicTransport disabled={disabled} />
        <div className="ade-music-bar-seek">
          <MusicSeek layout="inline" disabled={disabled} />
        </div>
      </div>

      <div className="ade-music-bar-side">
        <PlayerIconButton size="sm" label="Up Next" on={queueOpen} onClick={onToggleQueue}>
          <Queue size={15} />
        </PlayerIconButton>
        <MusicVolume className="ade-music-bar-volume" />
        {onExpand && nowPlaying ? (
          <PlayerIconButton size="sm" label="Show player" onClick={onExpand} className="ade-music-bar-expand">
            <CaretUp size={14} weight="bold" />
          </PlayerIconButton>
        ) : null}
      </div>
    </footer>
  );
}
