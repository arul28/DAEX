# Music

Apple Music and Spotify are two apps on the home page. Each opens the one
Music tab (`/music`).

- **Apple Music** plays in DAEX, with DAEX's own UI: a Home page, search,
  library, artist pages, recently played, an Up Next that can be changed, and a
  player.
- **Spotify** is the person's own Spotify app on this computer. The tab shows the
  song it plays and controls it. Songs are chosen in that app. See
  [Spotify](#spotify).

The tab shows the service its button opened (the last one is remembered on this
computer); opening the other one pauses the first. **Customize home page → Apps**
hides either button (`hiddenApps` in the home layout). The tab is machine-level
like Chats and Browser, exists only while music is on, and is itself the mini
player. The home page's Now Playing widget reads the same renderer store.

Apple Music works on macOS and Windows, Spotify also on Linux: opening Music there
shows Spotify, unless Apple Music was picked since DAEX started (`provider` in
`music-settings.json` is null until a choice, and a saved `apple` is none on Linux).
The hosted web client, iPhone and CLI have no Music surface, and choosing a remote
project never moves music to that machine.

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/shared/types/music.ts` | IPC channels, `MusicState`, items, commands, the bridge type, `musicArtworkUrl`, `musicPositionNow`, `MUSIC_MAX_COLLECTION_TRACKS` (10,000, Apple). |
| `apps/desktop/src/shared/musicPages.ts` | `readPages`: a long list page by page, in order, without a hole. The page and the player both read with it. |
| `apps/desktop/src/main/services/music/musicService.ts` | Apple Music state, on-demand host start, idle unload and resume, Connect/Disconnect, browse calls. |
| `apps/desktop/src/main/services/music/appleQueue.ts` | The list that plays and the order of its songs (`arrangeQueue`, `extendQueue`, `shuffleSongs`). |
| `apps/desktop/src/main/services/music/appleQueueFeeder.ts` | Reads that list from Apple and hands the player its part of it: at a pick, when shuffle changes, and when its songs come to an end. |
| `apps/desktop/src/main/services/music/musicHostState.ts` | What the player process reports, as types, and the same in DAEX's own words. |
| `apps/desktop/src/main/services/music/musicResumeFile.ts` | The queue between two launches (`<userData>/music-player/resume.json`). |
| `apps/desktop/src/main/services/music/musicMakeWay.ts` | Pauses the music for dictation, voice calls and browser tabs with sound. |
| `apps/desktop/src/main/services/music/musicHostProcess.ts` | Spawns the host, request/reply over stdio, quit-then-kill-tree stop. |
| `apps/desktop/src/main/services/music/appleMusicApi.ts` | Apple Music API client and item normalization. |
| `apps/desktop/src/main/services/music/answerCache.ts` | The 60 s cache of Apple's answers; old ones leave by themselves, and all of them when the player unloads. |
| `apps/desktop/src/main/services/music/musicDeveloperToken.ts` | Dev-only local minting and the account-server fetch. |
| `apps/desktop/src/main/services/music/musicTokenStore.ts` | The encrypted Music-User-Token file. |
| `apps/desktop/src/main/services/music/spotifyApp.ts` | The Spotify app's state and commands, wherever they come from. |
| `apps/desktop/src/main/services/home/mediaHelper.ts` | The one helper process (Windows, Linux) that knows every player of this computer; Now Playing and the Music tab share it. |
| `apps/desktop/src/main/services/home/macSpotify.ts` | The Spotify app on a Mac: its notification, AppleScript and macOS's permission. |
| `apps/desktop/src/main/services/music/spotifyLeftovers.ts` | Deletes the Spotify sign-in that earlier versions kept. |
| `apps/desktop/src/main/services/music/musicProviderRouter.ts`, `musicVolume.ts` | Which service is selected, the settings file, and Apple Music's remembered volume. |
| `apps/desktop/src/main/services/music/musicNowPlayingBridge.ts` | Puts the Music tab's player in the home Now Playing list while it has a track loaded. |
| `apps/desktop/src/main/services/music/registerMusicIpc.ts` | IPC handlers (DAEX renderer only) and wiring. |
| `apps/desktop/src/renderer/components/music/` | `MusicPage` (Apple Music: rail, alert, player card or bar), `SpotifyPage`, `MusicFrame` (what both pages share), one file per view (`MusicHomeView`, `MusicSearchView`, `MusicLibraryView`, `MusicDetailView`, `MusicArtistView`, `MusicQueueView`), `musicArtistLink` (an artist name that opens its page), `musicViewParts`, `musicQueue`, `useMusicList` (a list read by page, sorted and filtered), `musicSort` (the sort choices and rules), `MusicListTools` (filter and sort above a list), `musicPaletteCommands` (the command palette), `BlurredArt` (artwork blurred once, into a canvas), `MusicPlayer`, `MusicNowPlayingBar`, `MusicTabContent` (the tab as player), `MusicWelcome`, `MusicAccount`, `musicApps.tsx` (home-page apps), `musicProvider.tsx`, `musicParts`, `musicStore`, `musicTab` (`shell.music.open`, Mod+Shift+M), `music*.css`, `assets/`. |
| `apps/desktop/native/ADEMusicHostWin/` | Windows player host (`src/AdeMusicHost.cs`) and the page both hosts run (`page/`). |
| `apps/desktop/native/ADEMusicHostMac/` | macOS player host (Swift, WKWebView). |
| `apps/desktop/scripts/build-music-host-win.mjs`, `build-music-host-mac.mjs` | Host builds. |
| `apps/desktop/native/ADENowPlayingWin/`, `native/ADEDesktopDriverLinux/src/now_playing.rs` | The media helper: Windows' media controls, and MPRIS on Linux. |
| `apps/account-directory/src/musicDeveloperToken.ts` | The account-server route that mints developer tokens. |
| `scripts/perf/ui/music-host.sh`, `music.mjs`, `music-library.mjs` | Host CPU and memory, time to first play, state pushes, playlist timings. |

## Gotchas / fragile areas

- **Never pass `--disable-component-update` to WebView2.** It removes the
  Widevine CDM and only previews play.
- **The Windows sign-in window needs an explicit `SW_SHOW`.** DAEX spawns the
  host with `windowsHide`, so the first plain `Form.Show()` stays hidden while
  reporting Visible. `Present()` uses `SW_SHOW` and attaches to the foreground
  thread's input (flashing the taskbar if refused).
- **Never inline the macOS icon link as a data URL.** MusicKit copies the
  icon link into the authorize URL; a 41 KB URL left Apple's sign-in blank. So
  Apple's Allow screen shows no icon on macOS.
- **MusicKit drops a seek before the song loads.** A restored queue loads with
  `play:false`; `player.js` keeps `awaitingFirstPlay` / `pendingSeek` and gives
  the next play that second as its start time (a seek after it lets the
  song's first moment be heard). WebKit still plays that first moment before it
  jumps, so `quietUntil` mutes the element until it is at the second.
- **A pause or a skip can come while a song still loads.** `lastStart` in
  `player.js` is the newest play, song change or skip, and says if it is over
  (`done`) and if a pause came in (`paused`). A paused start loads the song
  again at the next Play. MusicKit never ends a start that was cut off, and its
  next stop (so each play and each new queue) waits for it for ever:
  `endFailedStarts` ends it. MusicKit makes its player during the first play, so the
  fix goes on at that moment, not before. Next and Previous right after a list was picked wait for that
  list (`skipInNewQueue`); MusicKit would skip in the old one.
- **MusicKit moves to the next song itself.** Signed out it does so only with
  `mk.continuous = true`. Never start the next song from the page: right after
  a song ends MusicKit is `stopped` at the *next* index while it loads, and a
  page that reads that as "stuck" skips every second song after a blip of it.
- **MusicKit can play a second of the wrong next song.** It loads the next song
  while the current one plays. When the queue, shuffle or repeat then changes, it
  keeps the old choice if the new next song was loaded before, or if there is no
  next song. `nameNextSong` in `player.js` names it again after each change, and
  once more in the last 8 seconds, because an old choice that still loads can
  land later. It uses inner parts of MusicKit; without them only this fix is lost.
- **Change only the songs after the current one.** MusicKit's `clearQueue()` also
  empties the history (Next and Play then do nothing), and taking out an earlier
  song leaves the position one too far. A station cannot be changed at all: it
  stops at the next skip, so `player.js` refuses and `queue().editable` is false.
- **No song twice in the queue.** MusicKit's queue cannot hold a repeat. Play Next
  and Play Later move a song that is already further down.
- **Never turn on MusicKit's own shuffle.** It mixes only the songs it has (a
  playlist's first hundred), so the same few came again and again. DAEX keeps the
  whole list, gives the player 300 songs of it, and mixes them itself. With 20
  songs left it hands over the next part (`extendQueue`), so a long list plays to
  its end and every song comes once. `arrange` in `player.js` changes the order
  around the song that plays, without a gap. When Up Next changed while it loaded
  songs, it answers `moved` and `appleQueueFeeder` works the order out again.
- **What the person did in Up Next stays.** The list remembers the songs that were
  put next, put last and taken out (`next`, `last`, `removed`), because shuffle and
  a longer part make the queue again from the list. After a launch the file has
  only the list's name; the songs are read again when shuffle needs them.
- **A song of the person's own (`i.…`) loads only with its playlist.** Between other
  songs it fails the whole queue, so `appleQueueFeeder` leaves it out there.
- **Apple's pages can be short or missing.** Where the next page starts is what
  `next` says, not how many songs came, and "not found" in the middle of a list is
  asked again before it is an error. Counting songs lost or repeated some.
- **MusicKit's `pause()` does nothing while a song buffers** (`waiting`,
  `stalled`, `seeking`). `player.js` pauses the audio element itself, and
  reports those states as playing so the button still says Pause.
- **Find the chosen song by id, not index, after `setQueue`.** MusicKit drops
  unplayable songs. Give it `startWith` whenever the song is known.
- **One song that left the catalog fails the whole queue** (`NOT_FOUND`, at once,
  and the old song plays on). Only then does `musicService` ask Apple which songs
  are left. Asking first made every play wait for one or two requests.
- **Time must be state in the renderer.** The React Compiler keeps a result until
  an input changes, so a hook that reads `Date.now()` while it draws stands
  still (`useMusicPosition` did).
- **Position pushes are sparse.** The host ticks once a second; the main
  process re-anchors only on a >1.25 s disagreement, a play-state or duration
  change, or a seek reply. Only `MusicSeek` and the tab's progress line
  re-render on the tick. The progress line steps without a CSS transition (a
  restarted 1 s transition kept the compositor busy all song).
- **A host keeps the developer token it was configured with** (MusicKit cannot
  swap it). Tokens always arrive with 24 h+ left; a host that never unloaded
  for longer would hit an expired token until the next restart.
- **Resume after unload** restores the queue in the order it had, and repeat. A queue that cannot be put back (no
  network yet) is kept, and the next Play tries again. So is the queue that a pick
  replaced, when the pick fails before its songs are in the player (`giveBack`).
  The player says so in its answer (`newQueue`): when they are in and the first
  does not start, the new list stays. A station comes back as the songs it had,
  and starts again after them.
- **The length of the player's queue does not say whether a list is all in it.**
  The person can add songs, so `giveMore` compares the songs themselves.
- **A player that crashes or hangs.** `musicService` reads the queue a second
  after each change (`lastQueue`), because a dead player cannot be asked. A crash
  keeps that queue for the next Play. A Pause with no answer in 3 seconds stops
  the player, so Pause always ends the sound.
- **Sleep.** Apple Music pauses when the computer goes to sleep, and its player
  stops when it wakes: its audio output may be gone. Play then starts a new
  player at the same second. The music does not start again by itself.
- **Pause wins over a play that is still starting.** `playGen` drops a play that
  a pause or a newer song overtook.
- **Branding.** Apple allows only official, unmodified artwork. The Music tab
  and welcome card use `AppleMusicAppIcon` in `musicParts.tsx`, a hand-drawn
  SVG; swap it for the official icon from Apple Music Marketing Tools before a
  public release. Attribution uses Apple's unmodified "Listen on Apple Music"
  badge (`music/assets/listen-on-apple-music-badge.svg`). DAEX ships no Spotify
  artwork: Spotify is the word, with the icon read from the installed app.
- **Apple's Allow screen** takes the app name from the page
  (`apple-music-app-name` = DAEX) and the line under it from the Media ID's
  description in the Apple Developer portal (`media.com.ade.music`), not code.

## How it works

```
Renderer (Music tab, mini player, Now Playing widget)
   │  window.ade.music  (IPC, typed in shared/types/music.ts)
Main process: musicProviderRouter
   ├─ Apple Music: musicService
   │    ├─ browsing ──► api.music.apple.com
   │    └─ playback ──► player host, stdio JSON
   │                      Windows: ade-music-host.exe (WebView2, hidden window)
   │                      macOS:   ade-music-host (WKWebView, never shown)
   │                        └─ https://music.ade.local/index.html → MusicKit JS v3
   └─ Spotify: spotifyApp ──► the Spotify app on this computer
                          Windows, Linux: media helper (mediaHelper.ts)
                          macOS: notification and AppleScript (macSpotify.ts)
```

- **Browsing never needs the player.** Search, library, recently played, track
  lists and ratings are main-process `fetch` calls, cached 60 s.
- **Nobody pays for Music before they open it.** The home page and the top tab
  read the state at every launch, so `getState` answers from memory. `warm` (the
  tab opened) checks that Music works and starts the player. With Spotify selected
  that first read also starts to follow the app: on Windows and Linux with the media
  helper, one small process that waits for the system's messages.
- **Keep a scroll frame cheap.** No CSS `blur()` behind a list (`BlurredArt`),
  memoized rows and tiles with stable handlers (`PlacedSongRow`,
  `CollectionTile`), covers no larger than the screen shows (`coverPixels`), and
  `content-visibility` on rows and library tiles out of view. With 2,000 songs
  in software drawing, the blur alone took a frame from 17 to 83 ms.
- **Back finds the page as it was left.** Up to four views under the open one stay
  mounted and hidden (`KEPT_VIEWS` in `MusicPage`), with their scroll place and
  loaded pages. A hidden view must not load more.
- **Lists load by page.** An album or playlist shows its first page, then reads
  four pages at a time and stops when you leave. The library reads on as you
  scroll. The page tells the player which list its songs are from and where the
  unread part starts (`source`, `more`), and the main process reads on by itself.
- **Order.** Songs, albums and playlists can be sorted either way and filtered. The
  choice is kept per list (`ade.music.sort` in localStorage), and the shown order is
  the order that plays. Apple sorts library songs and albums by title and by date
  added (its website's `sort`, not in Apple's documentation), so those show at once.
  Every other order is made on the page, and like a filter it needs the whole list
  first. Playlists
  come as on Apple's website: the favorites, then by name; Apple's folders are not
  shown. Apple's web API does not tell plays, last played, ratings, or when a song
  was added to a playlist.
- **Shuffle** plays the songs played last (`HEARD_SONGS`) at the end, for up to half
  of the list, and keeps two songs of one artist apart where it can.
- **After a restart** the last song shows paused, and Play goes on at the same
  second (Apple Music). The file says what was listened to, so Disconnect deletes it.
- **Making way.** Music pauses while someone dictates or is in a voice call, and goes
  on after it, unless it was touched meanwhile. A browser tab in DAEX that starts to
  play sound pauses it for good. Settings, Dictation has the switch (`makeWay` in
  `music-settings.json`).
- **Controls elsewhere.** All of these work on the selected service. The command palette plays, pauses and skips. Play or pause,
  next and previous can get keys under Settings, Keyboard; they have none by
  default. The focus timer can play music while a focus block runs (off by default).
- **Home** (`/v1/me/recommendations`) and an **artist page** (the artist with its
  views) are one request each. A song or album does not say which artist id it
  belongs to, so a click on the name asks for that first; the playing song
  usually knows it. Albums and singles hold Apple's first part; **Show all**
  reads the rest.
- **Playlist covers.** A playlist with no loadable artwork (no art, or an
  uploaded `*.blobstore.apple.com` cover the renderer's CSP blocks) shows a
  2x2 grid of its first songs' covers (`PlaylistCoverArt`, `coverArts`); the
  read happens once the tile is visible, at most four at a time, in a 300-entry
  ten-minute LRU.
- **The host starts on demand** (tab opens while connected, a play, Connect)
  and **unloads after 5 minutes** without playback, keeping a snapshot (queue
  ids, index, second); `host.status` is `"suspended"` meanwhile. Closing the
  tab pauses and unloads (no confirm; nothing is lost).
- **An update waits for the music.** An automatic restart that waits for a quiet
  moment does not count one while Apple Music plays (`music_playing` in
  `main.ts`); the Spotify app plays on through a restart. With "Wait until active work finishes" off it does not wait.
- **Volume** of Apple Music is remembered in
  `<userData>/music-player/music-settings.json` (100% until set).
- **Errors** go through `friendlyMusicError` in `musicStore.ts`; the alert
  offers Try again.
- **Before Connect**, Apple Music catalog search, album and playlist pages and
  charts work with the developer token alone, and MusicKit plays 30-second
  previews.
- **Dev preview.** In a dev build, `window.__adeMusicPreview("<term>")` in
  DevTools loads the first catalog song without playing
  (`ade.music.devPreview` in localStorage; `null` turns it off). Packaged
  builds compile it out.

## Spotify

DAEX controls the Spotify app that is installed on this computer. The app plays
the sound, with its own account, its own ads and its own rules. DAEX has no
Spotify sign-in, asks Spotify's servers for nothing but the cover picture (Mac and
Linux), keeps nothing about what was played, and offers agents no way to control
it. Until December 2026 DAEX played Spotify itself, with a sign-in, a
developer app of the person's own, and Premium; `spotifyLeftovers.ts` deletes what
that left on the computer, and `SpotifyPage` says once that it moved
(`spotifyMoved` in `music-settings.json`).

**Where the state comes from.** `spotifyApp.ts` has one source per system
(`SpotifySource`). Nothing is polled.

| System | State | Commands | Permission |
|---|---|---|---|
| Windows | The media helper, from the system's media controls | The same | None |
| Linux | The media helper (`ade-desktop-driver now-playing`), from MPRIS | The same | None |
| macOS | Spotify's notification `com.spotify.client.PlaybackStateChanged`, then one AppleScript read per song | AppleScript | macOS asks once |

**What the app allows** (`MusicAppState.can`) decides which buttons work. Windows' media
controls have no volume, and Spotify for Linux ignores a volume that another app sets,
so the slider is only on a Mac. On a Mac repeat is only on or off, and a change of
shuffle, repeat or volume in Spotify itself comes with no message: it is read when the
person comes back to DAEX. A Spotify that quits without a message is noticed because
macOS tells DAEX that an app has quit. Between two albums the Mac app says Stopped and
up to 0.4 seconds later the next song, so DAEX waits a second before it says that
nothing is playing. Search, playlists, the queue and Liked Songs are in the Spotify app:
no system tells other apps about them.

**The Mac permission.** The first AppleScript makes macOS ask "DAEX wants access to
control Spotify". So none runs until the person presses Connect Spotify or a button
of the player; without it the title, artist and Play state still show. macOS
remembers a no, and then only System Settings › Privacy & Security › Automation
changes it. `spotifyAllowed` in `music-settings.json` remembers the yes, so the next
launch can read at once. The app has the entitlement
`com.apple.security.automation.apple-events`: without it macOS refuses an Apple event
that a hardened app sends itself, and never asks. (`osascript`, which DAEX uses,
brings its own permission to ask.) `validate-mac-artifacts.mjs` fails a release that
lost it.

**DAEX does not start or stop Spotify by itself.** Closing the tab, quitting and
sleep leave it alone. What pauses it: making way for dictation, a call or sound in a
DAEX browser tab; opening Apple Music; and the home page's focus timer, when the
person turned its music on.

**`spotify_cli` is not used.** The Mac app contains this command line tool, which
can search and play. Spotify gives no documentation or terms for it, and it is known
to fail while Spotify is open.

**The media helper** writes one JSON line per change (`{"type":"sessions",…}`) and
reads one command per line (`<command> <id>`), each answered with
`{"type":"result","ok":…}`. A song's clock alone is no change. The home page's Now
Playing and the Music tab share one process (`createMediaHelper`), which runs while
one of them listens.

## Tokens and secrets (Apple Music)

| Token | Source | Where it lives |
|---|---|---|
| MusicKit private key (`.p8`) | Apple Developer account (key `3NNQ5Y43RA`, team `VQ372F39G6`, media id `media.com.ade.music`) | Production: account-server secret `MUSICKIT_PRIVATE_KEY`. Dev only: `~/.ade/secrets/musickit/AuthKey_3NNQ5Y43RA.p8` or `ADE_MUSICKIT_KEY_PATH`. Never in the app, repo or logs. |
| Developer token (ES256 JWT, 30 days) | Production: `GET /music/developer-token` on the account server, signed-in users only. Dev builds mint locally; a packaged build never reads a local key. | Main-process memory; refreshed with 24 h left. Logged only as its first 6 characters. |
| Music-User-Token | MusicKit `authorize()` in the host | `<userData>/music-player/apple-music-user-token.enc` (safeStorage), sent to the host on each start. `player.js` deletes MusicKit's localStorage copy on load and after `configure` / `authorize` / `unauthorize`. |

Disconnect calls `unauthorize()` when the host runs, deletes the stored token
and stops the host without a snapshot.

**Refused calls.** Apple answers 401 for a bad *developer* token and 403 for a
bad *Music-User-Token*, but also 403 without a subscription. On a 401 the client
takes a fresh developer token once and tries again. The saved sign-in is dropped
only when a second call proves it dead: `/v1/test` passes while the 401 stays,
or `/v1/me/storefront` also answers 403.

## Player hosts

Wire format: one JSON object per line over stdio (`{"rid":"r1","cmd":"seek","position":60}` in; `{"reply":"r1","ok":true,…}` or `{"event":"time",…}` out). The command and event lists live in `page/player.js` and in `musicHostProcess.ts`.

Both hosts exit on stdin EOF, `{"cmd":"quit"}`, or when `--parent-pid` exits.
Navigation is limited to the page, `https://*.apple.com` and
`https://*.icloud.com`; only the page's origin may post to DAEX.
`ADE_MUSIC_HOST_PATH` overrides the binary; `ADE_MUSIC_HOST_SHOW=1` shows the
player window with dev tools.

**Windows** (`ADEMusicHostWin`): a C# 5 WinForms program around WebView2,
hidden off-screen, serving `page/` on `https://music.ade.local`
(`SetVirtualHostNameToFolderMapping`), persistent profile in
`<userData>/music-player`. Apple's sign-in opens as a real popup sharing the
environment (`NewWindowRequested`), light colour scheme. Runs with
`--disable-gpu --renderer-process-limit=1 --disable-extensions`
(`ADE_MUSIC_HOST_GPU=1` keeps the GPU; `ADE_MUSIC_HOST_MUTED=1` mutes). Built by
`npm --prefix apps/desktop run build:music-host:win` (part of `dist:win*`) with
the in-box `csc.exe`, downloading `Microsoft.Web.WebView2` from nuget.org and
checking its SHA-512; output `resources/native/ade-music-host/`. The WebView2
runtime is not bundled; without it the host reports `webview2_missing`.

**macOS** (`ADEMusicHostMac`, product `ade-music-host`): an accessory
`NSApplication` with one never-shown WKWebView. The page is loaded with
`loadSimulatedRequest` as `https://music.ade.local/index.html` (EME needs a
secure context); `player.js` is injected behind a `window.chrome.webview` shim.
Needs macOS 14 (per-profile WebKit store); below that it emits `hostError
unsupported_os` and exits 6. The profile is `WKWebsiteDataStore(forIdentifier:)`
derived from `--udf`, so builds never share Apple's sign-in. Sign-in opens in a
floating light window with an Edit menu (Cmd-V). A dead WebContent process
reports `process_failed` and exits. Writes ignore closed pipes, so a host whose
DAEX was killed exits 0. Built by `build:music-host:mac` (part of
`build:mac-native`): universal via `lipo`, signed with the app, checked by
`validate-mac-artifacts.mjs`. Memory: see `docs/perf/macos-baseline.md`.

## Renderer API (for widgets)

`apps/desktop/src/renderer/components/music/musicStore.ts` exports the hooks a widget needs (`useMusicNowPlaying`, `useMusicPosition`, `useMusicState`, `useMusicLike`), `musicActions.*` and `friendlyMusicError`. Every hook shares one IPC subscription. The home widget is `home/widgets/NowPlayingWidget.tsx`.

## Failure modes

- **No developer token:** signed out (production), the account server has no
  key (503 `music_unavailable`), or offline. The tab says "Music isn't
  available right now" with Try again.
- **Host binary missing:** dev builds name the build script; installs say to
  reinstall.
- **WebView2 missing or broken:** `webview2_missing` or `process_failed`; the
  host exits when its page's process dies, and the next play starts a fresh one.
- **MusicKit CDN unreachable:** `loadFailed` after 20 s.
- **Sign-in window closed:** the wait ends after 2.5 s as cancelled (MusicKit's
  promise can hang). Any other tokenless end (10-minute timeout, error) closes
  Apple's window.
- **Apple rate limits** (429) show as a message.
