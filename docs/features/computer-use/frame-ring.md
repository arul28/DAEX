# Frame Ring and Watch Mode

Each Mac, Windows and Linux lane screen can keep an always-warm picture of what
is moving on it, without storing video. The ring holds:

- the newest frame, once, in the native driver (Windows `StillCapture.latest`,
  Mac stream `lastBuffer`), so an observe after a sample reuses it;
- a ring of the last 30 samples as 64×64 dirty-tile bitsets, plus the new
  hashes of small changes (about 17 KB for a 4K screen; bounded under 150 KB
  even when every tile changes on every sample).

## Source file map

- `apps/desktop/src/shared/types/cuaFrameRing.ts`: the wire sample, settle,
  effect, motion summary, watch predicate and counters-only stats types.
- `apps/desktop/src/main/services/cua/frameRing/tileGrid.ts`: the shared tile
  hash (32-bit FNV-1a over pixel words with alpha masked off) and bitset
  helpers. The Windows driver (`ADEDesktopDriverWin/src/tileGrid.cpp`) and the
  Mac driver (`ADEDesktopDriverCore/FrameTiles.swift`) compute the same hash;
  each side's tests pin the same value.
- `apps/desktop/src/main/services/cua/frameRing/frameRing.ts`: `FrameRing`:
  `ingest`, event-driven `settle` (no dirty tiles, spinners aside, for N ms,
  proven by a sample taken after the wait began), `mark` + `effectSince`
  (given the mark, a sample requested before the action is not its effect),
  `dirtyRegionsSince`, `summarizeMotion` (one line, no pixels, no text). A
  resize drops the old grid's entries.
- `apps/desktop/src/main/services/cua/frameRing/sampler.ts`: runs only while
  something wants the ring; 100 ms when active, 500 ms when still, spaced to a
  1% (idle) or 5% (active) duty cycle of what each sample cost; one in flight;
  failures back off to 10 s. A touch (a settle starting) brings a pending idle
  sample forward to the active cadence.
- `apps/desktop/src/main/services/cua/frameRing/driverSample.ts`: reads the
  native `frame.sample` reply. A malformed grid reads as idle; a `stale`
  reply (the helper was busy with another capture) is not a sample at all.
- `apps/desktop/src/main/services/cua/watch/`: the watch engine and its regex
  guard.
- `apps/desktop/src/main/services/macDesktop/macDesktopFrameRings.ts`: one ring
  and one watch engine per lane, created lazily, dropped with the lane's screen
  (watches end `lane_stopped`). Exposed as `frameRings` on the lane-screen
  runtime service. Observe touches the ring; click, type, press, scroll and
  drag mark it.

## `frame.sample`

`{laneId, full?}` → `{laneId, capturedAtMs, width, height, tileSize: 64, cols,
rows, changed, changedTiles, tiles?, dirtyRects?, source, costMs}`. `tiles` is
the grid as base64 little-endian uint32, present only when `changed`. A ring
that is not warm yet sends `full: true` and gets the grid even when nothing
moved. `changed` counts every tile change since the last sample, including
ones a screenshot or observe captured in between; `dirtyRects` is left out
when such a capture spent the capture API's rectangles.

- Windows private screen: DXGI desktop duplication. A zero-wait
  `AcquireNextFrame` timeout is the idle answer (no readback, no hashing); a
  changed frame rehashes only the tiles its dirty and move-destination
  rectangles touch. The host neither logs nor rebuilds its status for a
  successful sample.
- Windows shared desktop: the PrintWindow composite, every tile hashed; the
  sampler spaces these out by cost.
- Mac with a live stream: ScreenCaptureKit's `.idle` frames carry no image and
  never reach the ring, so a still screen costs nothing; dirty rectangles are
  read in both points and pixels so Retina scaling can never hide a change.
  Without a stream, one still per sample, every tile hashed; while another
  capture is waiting the sample answers `stale` rather than nest.
- Linux: `ADEDesktopDriverLinux` implements `frame.sample` with the same
  32-bit FNV-1a 64×64 tile grid and monotonic `frameSeq`, so `screen watch`,
  `watches`, `unwatch`, and `settle` work identically across macOS, Windows,
  and Linux.

Sampling is not use: it does not touch the lane, so the idle sweep still stops
an unused screen.

## Watch mode

A watch (`frameRings.watch(laneId, {predicate, onFire})`) checks its predicate
only after the frame ring saw a change inside its region, after `debounceMs`,
`requireSettledMs` and `cooldownMs`. While the screen is still nothing runs but
the ring's idle samples: no accessibility walk and no model tokens.

- Predicate: `appBundleOrProcess`, `windowTitleRegex`, `textRegex`, `region`,
  `requireSettledMs`, `debounceMs` (default 250 ms), `cooldownMs` (default
  5 s), `maxFires` (default 1). At most 16 watches per lane; each ends after
  30 minutes unless given a `ttlMs` (at most 24 h).
- Debounce waits for a pause, but never longer than 4× `debounceMs` (at
  least 1 s), so a caret or spinner that never pauses cannot silence a watch.
  `requireSettledMs` is judged with spinners ignored.
- A lane's watches share one accessibility read (no screenshot), at most one
  every 1.5 s however many watches it has. The read is a background one: not
  retained for element handles, not counted as use and not emitted, so a
  watch never expires the handles an agent is about to click.
- Regexes: at most 256 characters, flags `imsu`; back-references and a
  repeated group that itself repeats or alternates (`(a+)+`, `(a|ab)*`) are
  refused. Each text a check reads is cut to 1,000 characters, and a check's
  matching runs under a 25 ms budget (a `vm` timeout, which stops a runaway
  backtrack), with one second try of 100 ms, because a busy computer uses up
  the first. A pattern that runs past both ends the watch with
  `pattern_too_slow`.
- A fire carries which parts matched (`app`, `window_title`, `text`,
  `region`) and the motion summary, never the matched text.

## Telemetry

Counters and closed words only, through the structured logger:
`cua.frame_ring.stats` (per lane, when its ring goes), `cua.frame_ring.settle`,
`cua.frame_ring.sample_failed` (first failure, then each doubling),
`cua.watch_registered`, `cua.watch_check`, `cua.watch_fire`, `cua.watch_end`,
`cua.watch_probe_failed` (a warning, first failure then each doubling; the
change stays pending and is re-read after a backoff of up to 30 s). Never
screen text, titles, app names or pixels.

## CLI surface (`daex screen`)

The frame ring and watch engine are wired through `mac_desktop` actions (`apps/ade-cli/src/cliMacDesktop.ts`):

- `daex screen settle [--quiet-ms <ms>] [--timeout-ms <ms>] [--ignore-oscillating] --text`
- `daex screen watch [--pattern <regex>] [--app <bundle|proc>] [--window-title <regex>] [--region x,y,w,h] [--require-settled-ms <ms>] [--debounce-ms <ms>] [--cooldown-ms <ms>] [--max-fires <n>] [--ttl-ms <ms>] --text`
- `daex screen watches --text`
- `daex screen unwatch <watchId> --text`

Delivering a watch fire autonomously into a Scout's chat remains a follow-up.
