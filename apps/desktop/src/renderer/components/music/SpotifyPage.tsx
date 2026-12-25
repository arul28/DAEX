import React from "react";
import { ArrowClockwise, ArrowSquareOut, CircleNotch, DownloadSimple, Gear, PlugsConnected, WarningCircle } from "@phosphor-icons/react";

import { BRAND } from "../../../shared/brand";
import { openExternalUrl } from "../../lib/openExternal";
import { Banner } from "../ui/notice/Banner";
import { MusicFrame, MusicGate, useSpaceToggles } from "./MusicFrame";
import { MusicPlayerCard } from "./MusicPlayer";
import { SpotifyAppIcon } from "./musicProvider";
import { musicActions, useMusicLastError, useMusicState } from "./musicStore";

/** The person read that Spotify moved to its own app. News comes once, so not `bannerDismiss.ts`, which forgets after two weeks. */
const TOLD_KEY = "ade.music.spotifyMoved";
function wasTold(): boolean {
  try {
    return window.localStorage.getItem(TOLD_KEY) !== null;
  } catch {
    return false;
  }
}
function rememberTold(): true {
  try {
    window.localStorage.setItem(TOLD_KEY, "read");
  } catch {
    // Said again at the next start, then.
  }
  return true;
}

/**
 * The Music tab for Spotify: the player of the Spotify app on this computer.
 * Songs are chosen in that app; what it plays is shown and controlled here.
 */
export function SpotifyPage() {
  const status = useMusicState((s) => s?.app?.status ?? "idle");
  const unavailable = useMusicState((s) => (s?.availability === "ready" ? null : s?.message ?? "Try again in a moment."));
  const moved = useMusicState((s) => Boolean(s?.app?.moved));
  const [told, setTold] = React.useState(wasTold);
  const lastError = useMusicLastError();

  // What the app does not tell by itself (it was installed, its shuffle changed) is read again.
  React.useEffect(() => musicActions.warm(), []);
  useSpaceToggles(status === "ready");

  return (
    <MusicFrame>
      <div className="ade-music-spotify">
        {moved && !told ? (
          <Banner
            layout="inline"
            model={{
              id: "spotify-moved",
              tone: "info",
              title: "Spotify now plays in its own app",
              detail: `Search, playlists and your library are in the Spotify app. ${BRAND.NAME} shows the song and controls it, without a sign-in or Premium. You can delete the Spotify app you made for ${BRAND.NAME} on Spotify's website.`,
              actions: [{ label: "Open Spotify's website", onClick: () => openExternalUrl("https://developer.spotify.com/dashboard") }],
              dismiss: { onDismiss: () => setTold(rememberTold()) },
            }}
          />
        ) : null}
        {lastError && status !== "refused" ? (
          <Banner
            layout="inline"
            model={{
              id: "spotify-error",
              tone: "warning",
              title: lastError,
              dismiss: { onDismiss: musicActions.clearError },
              report: { surface: "music_spotify" },
            }}
          />
        ) : null}
        <div className="ade-music-center">
          {unavailable ? <Unavailable message={unavailable} /> : STATUS[status]()}
        </div>
      </div>
    </MusicFrame>
  );
}

const STATUS = {
  missing: () => (
    <MusicGate icon={<SpotifyAppIcon size={64} />} look="app" title="Spotify isn't on this computer" testId="spotify-missing">
      <p>Install the Spotify app and play a song there. It shows up here, with the player's buttons.</p>
      <div className="ade-music-gate-actions">
        <button type="button" className="ade-music-connect" onClick={() => openExternalUrl("https://www.spotify.com/download/")}>
          <DownloadSimple size={14} /> Get Spotify
        </button>
        <TryAgain />
      </div>
    </MusicGate>
  ),
  ask: () => <Ask />,
  refused: () => (
    <MusicGate icon={<SpotifyAppIcon size={64} />} look="app" title={`macOS doesn't let ${BRAND.NAME} control Spotify`} testId="spotify-refused">
      <p>{`Open System Settings, go to Privacy & Security › Automation, and turn Spotify on under ${BRAND.NAME}.`}</p>
      <div className="ade-music-gate-actions">
        <button type="button" className="ade-music-connect" onClick={() => void window.ade.app.openSystemSettingsPane("macos-automation")}>
          <Gear size={14} /> Open System Settings
        </button>
        <AllowButton label="Try again" />
      </div>
    </MusicGate>
  ),
  idle: () => (
    <MusicGate icon={<SpotifyAppIcon size={64} />} look="app" title="Nothing is playing in Spotify" testId="spotify-idle">
      <p>{`Play a song in the Spotify app. ${BRAND.NAME} shows it here, with the player's buttons.`}</p>
      <div className="ade-music-gate-actions">
        <button type="button" className="ade-music-connect" onClick={musicActions.openSpotify}>
          <ArrowSquareOut size={14} /> Open the Spotify app
        </button>
      </div>
    </MusicGate>
  ),
  ready: () => (
    <div className="ade-music-spotify-player">
      <MusicPlayerCard />
      <button type="button" className="ade-music-pill is-small" onClick={musicActions.openSpotify}>
        <ArrowSquareOut size={13} /> Choose songs in the Spotify app
      </button>
    </div>
  ),
};

function Ask() {
  return (
    <MusicGate icon={<SpotifyAppIcon size={64} />} look="app" title="Control Spotify from here" testId="spotify-ask">
      <p>{`macOS asks you once whether ${BRAND.NAME} may control Spotify. The music keeps playing in the Spotify app, with your own account.`}</p>
      <div className="ade-music-gate-actions">
        <AllowButton label="Connect Spotify" primary />
      </div>
    </MusicGate>
  );
}

/** Starts Spotify and brings up macOS's question, which can wait behind another window. */
function AllowButton({ label, primary }: { label: string; primary?: boolean }) {
  const [asking, setAsking] = React.useState(false);
  const allow = () => {
    setAsking(true);
    void musicActions.allowSpotify().finally(() => setAsking(false));
  };
  return (
    <button type="button" className={primary ? "ade-music-connect" : "ade-music-pill"} onClick={allow} disabled={asking} aria-busy={asking}>
      {asking ? <CircleNotch size={14} className="animate-spin" /> : primary ? <PlugsConnected size={14} /> : <ArrowClockwise size={13} />}
      {asking ? "Answer macOS's question…" : label}
    </button>
  );
}

function TryAgain() {
  return (
    <button type="button" className="ade-music-pill" onClick={() => void musicActions.refresh()}>
      <ArrowClockwise size={13} /> Try again
    </button>
  );
}

function Unavailable({ message }: { message: string }) {
  return (
    <MusicGate icon={<WarningCircle size={30} weight="fill" />} look="muted" title="Spotify can't be reached right now" testId="spotify-unavailable">
      <p>{message}</p>
      <div className="ade-music-gate-actions"><TryAgain /></div>
    </MusicGate>
  );
}
