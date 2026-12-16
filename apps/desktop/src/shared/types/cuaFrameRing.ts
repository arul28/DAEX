/**
 * The always-on frame ring and the watch mode built on it.
 *
 * A lane screen keeps the newest frame and a short ring of 64×64 tile-hash
 * samples, never a stack of full bitmaps. Every reader works from the tile
 * deltas: a settle wait, a before/after effect check, a text digest of recent
 * motion, and watch predicates that cost no model tokens while nothing moves.
 *
 * Nothing in these types carries screen text or pixels across a log, Sentry or
 * analytics boundary: {@link CuaFrameRingStats} is counters only.
 */

/** Side of one tile, in frame pixels. Shared by every native driver. */
export const CUA_FRAME_TILE_SIZE = 64;

/** A rectangle in frame pixels, top-left origin. */
export type CuaFrameRect = { x: number; y: number; width: number; height: number };

/** Where a sample's pixels came from. Closed, so it is safe to log. */
export const CUA_FRAME_SOURCES = [
  "dxgi", "wgc", "gdi", "printwindow", "sck_stream", "sck_still", "xdamage", "raw",
] as const;
export type CuaFrameSource = (typeof CUA_FRAME_SOURCES)[number];

/**
 * One sample as a native driver reports it (`frame.sample`) or a TypeScript
 * caller hashes it (`computeTileHashes`).
 *
 * `changed: false` is the idle answer: the capture API said nothing was drawn
 * (DXGI timeout, a ScreenCaptureKit `.idle` frame, a clean XDamage), so no tile
 * was hashed and `tiles` is absent.
 */
export type CuaFrameSample = {
  capturedAtMs: number;
  width: number;
  height: number;
  changed: boolean;
  /** Row-major tile hashes, `cols × rows`, present when `changed`. */
  tiles?: Uint32Array | null;
  /** The capture API's own dirty rectangles, when it reports them. */
  dirtyRects?: CuaFrameRect[] | null;
  source?: CuaFrameSource | null;
  /** What the sample cost the driver, for the sampler's duty-cycle budget. */
  costMs?: number | null;
  /**
   * The helper was busy with another capture and read nothing: not a quiet
   * sample, so the ring ignores it.
   */
  stale?: boolean;
};

/** A mark an actor puts in the ring (a click, a keypress) to measure its effect. */
export type CuaFrameMark = { seq: number; atMs: number; label: string };

export type CuaFrameSettleOptions = {
  /** How long the screen must stay still. Default 300 ms. */
  quietMs?: number;
  /** Give up after this long. Default 5 000 ms. */
  timeoutMs?: number;
  /** Ignore tiles that keep flipping (spinners, carets). Default true. */
  ignoreOscillating?: boolean;
  /** Only tiles inside this region count. */
  region?: CuaFrameRect | null;
};

export type CuaFrameSettleResult = {
  settled: boolean;
  /** How long the wait took. */
  waitedMs: number;
  /** How long the screen had been still when the wait ended. */
  quietForMs: number;
  /** Tiles ignored because they oscillate. */
  ignoredTiles: number;
};

/** The before/after check of one action, from the tile deltas alone. */
export type CuaFrameEffect = {
  changed: boolean;
  dirtyTiles: number;
  dirtyRects: CuaFrameRect[];
  /** Share of the screen's tiles that changed, 0..1. */
  coverage: number;
  sinceSeq: number;
};

export type CuaFrameMotionRegion = {
  rect: CuaFrameRect;
  changes: number;
  likelySpinner: boolean;
};

export type CuaFrameMotionSummary = {
  /** One line for a model, no pixels and no screen text. */
  text: string;
  windowMs: number;
  settledForMs: number | null;
  samples: number;
  changedSamples: number;
  regions: CuaFrameMotionRegion[];
  changesSinceMark: number | null;
};

/** Counters only. Safe for logs, Sentry and analytics. */
export type CuaFrameRingStats = {
  samples: number;
  changedSamples: number;
  idleSamples: number;
  ringEntries: number;
  /** Approximate bytes held by the ring and the current grid. */
  ringBytes: number;
  cols: number;
  rows: number;
  lastSampleCostMs: number | null;
  wakeCount: number;
};

/**
 * A watch predicate. Everything is optional; an empty predicate fires on the
 * first settled change anywhere on the screen.
 */
export type CuaWatchPredicate = {
  /** Window or app owner, matched against the window's app name (case-insensitive substring). */
  appBundleOrProcess?: string | null;
  /** Matched against window titles. Bounded and checked for catastrophic patterns. */
  windowTitleRegex?: string | null;
  /** Matched against accessibility text (and OCR text when a reader is wired). */
  textRegex?: string | null;
  /** Only changes inside this region wake the check. */
  region?: CuaFrameRect | null;
  /** The region must be still this long before the check runs. */
  requireSettledMs?: number | null;
  /** Minimum gap between two checks. Default 250 ms. */
  debounceMs?: number | null;
  /** Minimum gap between two fires. Default 5 000 ms. */
  cooldownMs?: number | null;
  /** Dispose after this many fires. Default 1. */
  maxFires?: number | null;
};

export type CuaWatchFire = {
  watchId: string;
  laneId: string;
  firedAtMs: number;
  fireCount: number;
  /** Which predicate parts matched. Never the matched text itself. */
  matched: Array<"app" | "window_title" | "text" | "region">;
  motion: string;
};

export const CUA_WATCH_END_REASONS = ["max_fires", "cancelled", "lane_stopped", "disposed", "expired", "pattern_too_slow"] as const;
export type CuaWatchEndReason = (typeof CUA_WATCH_END_REASONS)[number];

export type CuaWatchInfo = {
  watchId: string;
  laneId: string;
  createdAtMs: number;
  fireCount: number;
  checks: number;
  active: boolean;
  endReason: CuaWatchEndReason | null;
};
