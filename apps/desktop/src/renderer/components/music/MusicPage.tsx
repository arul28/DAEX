import React from "react";
import {
  ArrowClockwise,
  CircleNotch,
  ClockCounterClockwise,
  Disc,
  House,
  MagnifyingGlass,
  MusicNotes,
  MusicNotesSimple,
  Playlist,
  Queue,
  WarningCircle,
} from "@phosphor-icons/react";

import type { MusicArtistRef, MusicArtwork, MusicItem, MusicLibraryKind } from "../../../shared/types/music";
import { Banner } from "../ui/notice/Banner";
import { MusicNowPlayingBar } from "./MusicNowPlayingBar";
import { MusicPlayerCard } from "./MusicPlayer";
import { queueFromList } from "./musicQueue";
import { friendlyMusicError, musicActions, musicAvailable, useMusicLastError, useMusicState } from "./musicStore";
import { ConnectButton, ConnectHero, SignInControls } from "./MusicWelcome";
import { MusicAccountArea } from "./MusicAccount";
import { ArtistView } from "./MusicArtistView";
import { DetailView } from "./MusicDetailView";
import { HomeView } from "./MusicHomeView";
import { LibraryView, RecentView } from "./MusicLibraryView";
import { QueueView } from "./MusicQueueView";
import { SearchView } from "./MusicSearchView";
import { MusicFrame, MusicGate, useSpaceToggles } from "./MusicFrame";
import { AppleMusicBadge } from "./musicParts";
import { useMusicProvider } from "./musicProvider";
import { SpotifyPage } from "./SpotifyPage";
import { BRAND } from "../../../shared/brand";

type View =
  /** Apple Music, connected: what Apple recommends. Anyone else gets search. */
  | { kind: "home" }
  /** `focus`: opened to type in, not returned to. */
  | { kind: "search"; focus?: boolean }
  | { kind: "recent" }
  /** `back`: what it covers. */
  | { kind: "queue"; back: View }
  | { kind: "library"; library: MusicLibraryKind }
  | { kind: "detail"; item: MusicItem; back: View }
  | { kind: "artist"; artist: MusicArtistRef; name: string; artwork: MusicArtwork | null; back: View };

/** Where the page was left, for this window: opening another tab of DAEX and coming back returns to it. */
let lastView: View = { kind: "home" };
/** Search shows the signed-out welcome until something is typed. */
const SIGNED_OUT_HOME: View = { kind: "search", focus: true };
const returnTo = (view: View): View => (view.kind === "search" ? { kind: "search" } : view);

const viewKey = (view: View): string => {
  if (view.kind === "library") return `library:${view.library}`;
  if (view.kind === "detail") return `${view.item.kind}:${view.item.id}`;
  if (view.kind === "artist") return `artist:${view.artist.by}:${view.artist.id}`;
  return view.kind;
};

/** Views under the one on top that stay mounted, hidden, so Back finds them as they were left. */
const KEPT_VIEWS = 4;

/** Whether the Now Playing card is shown (on wide windows) or folded into the bar. */
const PLAYER_CARD_KEY = "ade.music.playerCard";
function usePlayerCardPreference(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = React.useState(() => {
    try {
      return window.localStorage.getItem(PLAYER_CARD_KEY) !== "hidden";
    } catch {
      return true;
    }
  });
  const set = React.useCallback((next: boolean) => {
    setOpen(next);
    try {
      window.localStorage.setItem(PLAYER_CARD_KEY, next ? "shown" : "hidden");
    } catch {
      // Private storage is optional.
    }
  }, []);
  return [open, set];
}

/** The card needs this much page width; below it the bar takes over. */
const PLAYER_CARD_MIN_WIDTH = 1080;

/**
 * Whether the element is at least `minWidth` wide, and the ref to put on it. One
 * observer, no polling. The element is state, not a ref object: the page draws
 * without it until the music state has loaded.
 */
function useWideEnough(minWidth: number): [React.RefCallback<HTMLElement>, boolean] {
  const [el, setEl] = React.useState<HTMLElement | null>(null);
  const [wide, setWide] = React.useState(true);
  React.useLayoutEffect(() => {
    if (!el) return undefined;
    setWide(el.clientWidth >= minWidth);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth;
      setWide(width >= minWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, minWidth]);
  return [setEl, wide];
}

export function MusicPage() {
  return useMusicProvider() === "spotify" ? <SpotifyPage /> : <AppleMusicPage />;
}

function AppleMusicPage() {
  // Field selectors, not the whole state: the main process pushes once a second
  // while playing, and only the scrubber needs that.
  const hasState = useMusicState((s) => s !== null);
  const availability = useMusicState((s) => s?.availability ?? null);
  const message = useMusicState((s) => s?.message ?? null);
  const hostStatus = useMusicState((s) => s?.host.status ?? "stopped");
  const authorized = useMusicState((s) => Boolean(s?.authorized));
  // Rows compare catalog ids; a library playlist plays under library ids.
  const nowPlayingId = useMusicState((s) => s?.playback.nowPlaying?.catalogId ?? s?.playback.nowPlaying?.id ?? null);
  const isPlaying = useMusicState((s) => Boolean(s?.playback.isPlaying));
  const lastError = useMusicLastError();
  const [chosenView, setView] = React.useState<View>(lastView);
  const drawn = React.useCallback((v: View): View => (v.kind === "home" && !authorized ? SIGNED_OUT_HOME : v), [authorized]);
  const view = drawn(chosenView);
  React.useEffect(() => {
    lastView = returnTo(chosenView);
  }, [chosenView]);
  /** The player's message the user closed; a new one shows again. */
  const [dismissed, setDismissed] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!message) setDismissed(null);
  }, [message]);
  const [cardOpen, setCardOpen] = usePlayerCardPreference();
  const [pageRef, wide] = useWideEnough(PLAYER_CARD_MIN_WIDTH);

  // Check that Music works, and start the player while the user is looking at
  // the tab, so the first play is instant. The main process unloads it again
  // after five idle minutes.
  React.useEffect(() => {
    if (hasState) musicActions.warm();
  }, [hasState, authorized]);

  useSpaceToggles(nowPlayingId !== null);

  const openArtist = React.useCallback((artist: MusicArtistRef, name: string, artwork: MusicArtwork | null = null) => {
    setView((current) => {
      // The page of the artist it was asked for. A song knows only the name.
      const here = current.kind === "artist"
        && (current.artist.by === "artist" && artist.by === "artist" ? current.artist.id === artist.id : current.name === name);
      return here ? current : { kind: "artist", artist, name, artwork, back: returnTo(drawn(current)) };
    });
  }, [drawn]);
  const openDetail = React.useCallback((item: MusicItem) => {
    if (item.kind === "artist") {
      openArtist({ by: "artist", id: item.id }, item.title, item.artwork);
      return;
    }
    if (item.kind === "song") return;
    // A station has no page: it plays.
    if (item.kind === "station") {
      void musicActions.playCollection("station", item.id);
      return;
    }
    setView((current) => ({ kind: "detail", item, back: returnTo(drawn(current)) }));
  }, [drawn, openArtist]);
  const openQueue = () => setView((current) => (current.kind === "queue" ? current : { kind: "queue", back: returnTo(drawn(current)) }));
  // Signed out, Home is the search page. Results on it stay when sign-in succeeds.
  const onSearched = React.useCallback(() => setView((current) => (current.kind === "home" ? { kind: "search" } : current)), []);
  /** The lowest page that was on top here. One under it is drawn when Back gets there. */
  const [lowest, setLowest] = React.useState(Infinity);

  const playContainer = React.useCallback((item: MusicItem, shuffle?: boolean) => {
    if (item.kind === "album" || item.kind === "playlist" || item.kind === "station") {
      void musicActions.playCollection(item.kind, item.id, shuffle);
    } else if (item.kind === "song") {
      queueFromList([item], 0);
    }
  }, []);

  if (!musicAvailable()) {
    return (
      <MusicFrame>
        <div className="ade-music-center">
          <MusicGate icon={<MusicNotes size={30} weight="fill" />} title="Music isn't available here" testId="music-no-bridge">
            <p>Open the {BRAND.NAME} desktop app on this computer to use Music.</p>
          </MusicGate>
        </div>
      </MusicFrame>
    );
  }

  if (!hasState) {
    return (
      <MusicFrame>
        <div className="ade-music-center">{lastError ? (
          <Banner
            layout="inline"
            style={{ maxWidth: 420 }}
            model={{
              id: "music-load-error",
              tone: "error",
              title: "Couldn't load Music",
              detail: lastError,
              actions: [{ label: "Try again", onClick: () => void musicActions.refresh() }],
              report: { surface: "music_load", technicalDetail: lastError },
              dismiss: { onDismiss: musicActions.clearError },
            }}
          />
        ) : <CircleNotch size={20} className="animate-spin text-muted-fg" />}</div>
      </MusicFrame>
    );
  }

  if (availability === "unsupported") {
    return (
      <MusicFrame>
        <div className="ade-music-center">
          <MusicGate icon={<MusicNotes size={30} weight="fill" />} title="Apple Music isn't available here" testId="music-unsupported">
            <p>{message ?? "Apple Music is available on Windows and macOS."}</p>
            <button type="button" className="kit-btn" onClick={() => void musicActions.selectProvider("spotify")}>
              Use Spotify
            </button>
            <AppleMusicBadge height={24} />
          </MusicGate>
        </div>
      </MusicFrame>
    );
  }

  if (availability === "unavailable") {
    return (
      <MusicFrame>
        <div className="ade-music-center">
          <MusicGate icon={<WarningCircle size={30} weight="fill" />} look="muted" title="Apple Music isn't available right now" testId="music-unavailable">
            <p>{message ?? `${BRAND.NAME} couldn't reach its music service.`}</p>
            {lastError ? (
              <Banner
                layout="inline"
                model={{
                  id: "music-unavailable-error",
                  tone: "error",
                  title: lastError,
                  report: { surface: "music_unavailable" },
                  dismiss: { onDismiss: musicActions.clearError },
                }}
              />
            ) : null}
            <button type="button" className="kit-btn" onClick={() => void musicActions.refresh()}>
              <ArrowClockwise size={13} /> Try again
            </button>
          </MusicGate>
        </div>
      </MusicFrame>
    );
  }

  const layers: Array<{ key: string; view: View }> = [];
  for (let at: View | null = view; at; at = "back" in at ? drawn(at.back) : null) layers.unshift({ key: viewKey(at), view: at });
  layers.forEach((layer, depth) => {
    layer.key = `${depth}:${layer.key}`;
  });
  const from = Math.min(lowest, layers.length - 1);
  if (from !== lowest) setLowest(from);

  /** A page under the one that is `visible` keeps its place, and reads no further. */
  const draw = (view: View, visible: boolean) => {
    switch (view.kind) {
      case "home":
        return <HomeView onOpen={openDetail} onPlayContainer={playContainer} />;
      case "search":
        return (
          <SearchView
            authorized={authorized}
            focusOnOpen={Boolean(view.focus)}
            onSearched={onSearched}
            nowPlayingId={nowPlayingId}
            isPlaying={isPlaying}
            onOpen={openDetail}
            onPlayContainer={playContainer}
          />
        );
      case "recent":
        return authorized ? (
          <RecentView nowPlayingId={nowPlayingId} isPlaying={isPlaying} onOpen={openDetail} onPlayContainer={playContainer} />
        ) : <div className="ade-music-scroll"><ConnectHero compact /></div>;
      case "queue":
        return <QueueView nowPlayingId={nowPlayingId} isPlaying={isPlaying} visible={visible} hostStatus={hostStatus} />;
      case "library":
        return authorized ? (
          <LibraryView kind={view.library} visible={visible} nowPlayingId={nowPlayingId} isPlaying={isPlaying} onOpen={openDetail} onPlayContainer={playContainer} />
        ) : <div className="ade-music-scroll"><ConnectHero compact /></div>;
      case "detail":
        return (
          <DetailView
            item={view.item}
            visible={visible}
            onBack={() => setView(view.back)}
            nowPlayingId={nowPlayingId}
            isPlaying={isPlaying}
          />
        );
      case "artist":
        return (
          <ArtistView
            artist={view.artist}
            name={view.name}
            artwork={view.artwork}
            authorized={authorized}
            onBack={() => setView(view.back)}
            nowPlayingId={nowPlayingId}
            isPlaying={isPlaying}
            onOpen={openDetail}
            onPlayContainer={playContainer}
          />
        );
    }
  };
  const main = layers.slice(Math.max(from, layers.length - 1 - KEPT_VIEWS)).map((layer) => (
    <div key={layer.key} style={{ display: layer.view === view ? "contents" : "none" }}>{draw(layer.view, layer.view === view)}</div>
  ));

  const isActive = (kind: View["kind"], library?: MusicLibraryKind) =>
    view.kind === kind && (view.kind !== "library" || view.library === library);

  // Closing Up Next goes back to what it covered.
  const toggleQueue = () => (view.kind === "queue" ? setView(view.back) : openQueue());
  // One player form at a time, so only one scrubber ticks: the card on wide
  // pages (unless the user folded it away), the bar otherwise.
  const showCard = cardOpen && wide && Boolean(nowPlayingId);
  const alertText = lastError ?? (message === dismissed ? null : friendlyMusicError(message) ?? message) ?? "";
  const showBar = !showCard && (Boolean(nowPlayingId) || hostStatus === "starting");

  return (
    <MusicFrame pageRef={pageRef} openArtist={openArtist}>
      <div className="ade-music-layout">
        <aside className="ade-music-rail ade-chat-scene-plane" aria-label="Music">
          <div className="ade-music-rail-head">
            <AppleMusicBadge height={24} />
          </div>
          <nav className="ade-music-nav">
            {authorized ? <RailItem icon={<House size={15} />} label="Home" active={isActive("home")} onClick={() => setView({ kind: "home" })} /> : null}
            <RailItem icon={<MagnifyingGlass size={15} />} label="Search" active={isActive("search")} onClick={() => setView({ kind: "search", focus: true })} />
            <RailItem icon={<ClockCounterClockwise size={15} />} label="Recently played" active={isActive("recent")} onClick={() => setView({ kind: "recent" })} />
            <RailItem icon={<Queue size={15} />} label="Up Next" active={isActive("queue")} onClick={openQueue} />
            <div className="ade-music-nav-label kit-eyebrow">Library</div>
            <RailItem icon={<Playlist size={15} />} label="Playlists" active={isActive("library", "playlists")} onClick={() => setView({ kind: "library", library: "playlists" })} />
            <RailItem icon={<Disc size={15} />} label="Albums" active={isActive("library", "albums")} onClick={() => setView({ kind: "library", library: "albums" })} />
            <RailItem icon={<MusicNotesSimple size={15} />} label="Songs" active={isActive("library", "songs")} onClick={() => setView({ kind: "library", library: "songs" })} />
          </nav>
          <div className="ade-music-rail-foot">
            {authorized ? (
              <MusicAccountArea />
            ) : (
              <>
                <ConnectButton compact />
                <div className="ade-music-rail-signin"><SignInControls compact /></div>
              </>
            )}
          </div>
        </aside>
        <main className="ade-music-main ade-chat-scene-plane" data-testid="music-main">
          {alertText ? (
            <Banner
              layout="inline"
              style={{ margin: "10px 14px 0", flex: "none" }}
              model={{
                id: "music-alert",
                tone: "warning",
                title: alertText,
                // Trying again cannot fix a sign-in that ended; connecting can.
                actions: [!authorized && /connect again/i.test(alertText)
                  ? { label: "Connect", onClick: () => { musicActions.clearError(); void musicActions.connect(); } }
                  : { label: "Try again", onClick: musicActions.retry }],
                dismiss: { onDismiss: () => { musicActions.clearError(); setDismissed(message); } },
                report: lastError ? { surface: "music" } : false,
              }}
            />
          ) : null}
          {main}
        </main>
        {showCard ? (
          <MusicPlayerCard queue={{ open: view.kind === "queue", onToggle: toggleQueue }} onCollapse={() => setCardOpen(false)} />
        ) : null}
      </div>
      {showBar ? (
        <MusicNowPlayingBar
          queueOpen={view.kind === "queue"}
          onToggleQueue={toggleQueue}
          onExpand={!cardOpen && wide ? () => setCardOpen(true) : undefined}
        />
      ) : null}
    </MusicFrame>
  );
}

function RailItem({ icon, label, active, onClick }: { icon: React.ReactNode; label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" className="ade-music-nav-item" aria-label={label} title={label} data-active={active ? "true" : undefined} aria-current={active ? "page" : undefined} onClick={onClick}>
      {icon}
      <span>{label}</span>
    </button>
  );
}
