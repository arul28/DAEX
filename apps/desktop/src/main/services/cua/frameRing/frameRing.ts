/**
 * The frame ring: the newest frame plus a short ring of 64×64 tile deltas.
 *
 * Memory is bounded by construction. Each ring entry is a dirty-tile bitset
 * (255 bytes for a 4K screen) and, for small changes only, the new hashes of
 * the dirty tiles, which is what tells a spinner (hashes that come back) from
 * a progress bar. The newest frame is one slot, replaced, never queued.
 *
 * The ring answers four questions without a fresh capture:
 *   - has the screen settled (no dirty tiles, spinners aside, for N ms)?
 *   - did an action change anything (`mark` before, `effectSince` after)?
 *   - what moved recently (`summarizeMotion`, one line for a model)?
 *   - which regions need re-reading (`dirtyRegionsSince`)?
 */

import {
  CUA_FRAME_TILE_SIZE,
  type CuaFrameEffect,
  type CuaFrameMark,
  type CuaFrameMotionRegion,
  type CuaFrameMotionSummary,
  type CuaFrameRect,
  type CuaFrameRingStats,
  type CuaFrameSample,
  type CuaFrameSettleOptions,
  type CuaFrameSettleResult,
  type CuaFrameSource,
} from "../../../../shared/types/cuaFrameRing";
import {
  computeTileHashes,
  countTileBits,
  diffTileHashes,
  forEachTileBit,
  hasTileBit,
  newTileBits,
  rectTileBits,
  setTileBit,
  tileBitsToRects,
  tileClusters,
  tileGridShape,
  type TileGridShape,
} from "./tileGrid";

/** Changes larger than this keep no per-tile hashes: a page change is not a spinner. */
const MAX_TRACKED_HASHES = 256;
/** A cluster of frequently changing tiles this small reads as a spinner or caret. */
const SPINNER_MAX_TILES = 6;
const OSCILLATION_MIN_CHANGES = 3;
const MAX_MARKS = 8;

type RingEntry = {
  seq: number;
  atMs: number;
  dirty: Uint32Array;
  dirtyCount: number;
  /** New hashes of the dirty tiles, in tile order, when the change was small. */
  hashes: Uint32Array | null;
  resized: boolean;
  /** The ring's first frame: every tile is new, but nothing moved. */
  baseline: boolean;
};

export type FrameRingChange = {
  seq: number;
  atMs: number;
  dirty: Uint32Array;
  dirtyCount: number;
  shape: TileGridShape;
  resized: boolean;
};

/** The single newest frame a raw-pixel source (Linux) handed in; native drivers keep their own. */
export type FrameRingLatestFrame = {
  capturedAtMs: number;
  width: number;
  height: number;
  pixels: Uint8Array;
  format: "rgba" | "bgra";
};

type SettleWaiter = {
  options: Required<Omit<CuaFrameSettleOptions, "region">> & { region: CuaFrameRect | null };
  startedAt: number;
  resolve: (result: CuaFrameSettleResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

export type FrameRingDeps = {
  /** Ring length in samples. Default 30. */
  capacity?: number;
  tileSize?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

export class FrameRing {
  private readonly capacity: number;
  private readonly tileSize: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<FrameRingDeps["setTimer"]>;
  private readonly clearTimer: NonNullable<FrameRingDeps["clearTimer"]>;
  private readonly entries: RingEntry[] = [];
  private readonly marks: CuaFrameMark[] = [];
  private readonly waiters = new Set<SettleWaiter>();
  private readonly listeners = new Set<(change: FrameRingChange) => void>();
  private grid: Uint32Array | null = null;
  private shape: TileGridShape | null = null;
  private seq = 0;
  private startedAtMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private lastChangeAtMs: number | null = null;
  private latest: FrameRingLatestFrame | null = null;
  private counters = { samples: 0, changedSamples: 0, idleSamples: 0, wakeCount: 0 };
  private lastCostMs: number | null = null;
  private lastSource: CuaFrameSource | null = null;
  private disposed = false;

  constructor(deps: FrameRingDeps = {}) {
    this.capacity = Math.max(2, Math.min(120, Math.floor(deps.capacity ?? 30)));
    this.tileSize = deps.tileSize ?? CUA_FRAME_TILE_SIZE;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  /** The current sequence number: the newest change, 0 before any. */
  get currentSeq(): number { return this.seq; }
  get warm(): boolean { return this.grid !== null; }
  get gridShape(): TileGridShape | null { return this.shape; }
  get source(): CuaFrameSource | null { return this.lastSource; }
  get hasWaiters(): boolean { return this.waiters.size > 0; }

  /** Called once per change, after the ring recorded it. Returns the unsubscribe. */
  onChange(listener: (change: FrameRingChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Records one sample. Returns the change, or null for an idle sample (the
   * capture API saw nothing drawn, or every tile hashed the same).
   */
  ingest(sample: CuaFrameSample): FrameRingChange | null {
    // A stale answer (the helper was busy with another capture) read nothing:
    // it must not count as a quiet sample, or a settle could pass unread.
    if (this.disposed || sample.stale) return null;
    const at = Number.isFinite(sample.capturedAtMs) ? sample.capturedAtMs : this.now();
    this.counters.samples += 1;
    this.startedAtMs ??= at;
    this.lastSampleAtMs = Math.max(this.lastSampleAtMs ?? at, at);
    if (typeof sample.costMs === "number" && Number.isFinite(sample.costMs)) this.lastCostMs = sample.costMs;
    if (sample.source) this.lastSource = sample.source;
    const tiles = sample.changed ? sample.tiles ?? null : null;
    const shape = tileGridShape(sample.width, sample.height, this.tileSize);
    if (!tiles || tiles.length !== shape.cols * shape.rows || tiles.length === 0) {
      this.counters.idleSamples += 1;
      this.checkWaiters();
      return null;
    }
    const resized = !this.grid || !this.shape || this.shape.cols !== shape.cols || this.shape.rows !== shape.rows
      || this.shape.width !== shape.width || this.shape.height !== shape.height;
    let dirty: Uint32Array;
    let dirtyCount: number;
    if (resized) {
      dirty = newTileBits(tiles.length);
      for (let i = 0; i < tiles.length; i += 1) setTileBit(dirty, i);
      dirtyCount = tiles.length;
    } else {
      ({ bits: dirty, count: dirtyCount } = diffTileHashes(this.grid!, tiles));
    }
    if (dirtyCount === 0) {
      this.counters.idleSamples += 1;
      this.checkWaiters();
      return null;
    }
    let hashes: Uint32Array | null = null;
    if (!resized && dirtyCount <= MAX_TRACKED_HASHES) {
      hashes = new Uint32Array(dirtyCount);
      let i = 0;
      forEachTileBit(dirty, (index) => { hashes![i++] = tiles[index]!; });
    }
    this.grid = Uint32Array.from(tiles);
    this.shape = shape;
    this.seq += 1;
    this.lastChangeAtMs = at;
    this.counters.changedSamples += 1;
    const entry: RingEntry = { seq: this.seq, atMs: at, dirty, dirtyCount, hashes, resized, baseline: this.seq === 1 };
    // Older bitsets index the old grid: drop them, so a read across the resize
    // reports the whole screen (incomplete) rather than misplaced tiles.
    if (resized) this.entries.length = 0;
    this.entries.push(entry);
    if (this.entries.length > this.capacity) this.entries.shift();
    const change: FrameRingChange = { seq: this.seq, atMs: at, dirty, dirtyCount, shape, resized };
    for (const listener of [...this.listeners]) {
      try { listener(change); } catch { /* a watcher's failure is its own */ }
    }
    this.checkWaiters();
    return change;
  }

  /**
   * Hashes raw pixels and records them, keeping them as the newest frame.
   * For a source that has pixels but no native tile summary (Linux, tests).
   * `damaged: false` (a clean XDamage) skips the hashing entirely.
   */
  ingestFrame(frame: {
    pixels: Uint8Array;
    width: number;
    height: number;
    stride?: number;
    format?: "rgba" | "bgra";
    capturedAtMs?: number;
    damaged?: boolean;
    source?: CuaFrameSource;
  }): FrameRingChange | null {
    const at = frame.capturedAtMs ?? this.now();
    if (frame.damaged === false && this.grid) {
      return this.ingest({ capturedAtMs: at, width: frame.width, height: frame.height, changed: false, source: frame.source ?? "xdamage", costMs: 0 });
    }
    const started = this.now();
    const tiles = computeTileHashes(frame.pixels, frame.width, frame.height, frame.stride);
    this.latest = { capturedAtMs: at, width: frame.width, height: frame.height, pixels: frame.pixels, format: frame.format ?? "rgba" };
    return this.ingest({
      capturedAtMs: at, width: frame.width, height: frame.height, changed: true, tiles,
      source: frame.source ?? "raw", costMs: this.now() - started,
    });
  }

  latestFrame(): FrameRingLatestFrame | null {
    return this.latest;
  }

  /** Puts a mark in the ring (before a click), for `effectSince` and the summary. */
  mark(label: string): CuaFrameMark {
    const mark = { seq: this.seq, atMs: this.now(), label: label.slice(0, 32) };
    this.marks.push(mark);
    if (this.marks.length > MAX_MARKS) this.marks.shift();
    return mark;
  }

  lastMark(): CuaFrameMark | null {
    return this.marks[this.marks.length - 1] ?? null;
  }

  /**
   * What changed after `sinceSeq`. Null when the ring no longer holds every
   * entry since then: the caller must treat the whole screen as changed.
   */
  private unionSince(sinceSeq: number, region: Uint32Array | null = null, ignore: Uint32Array | null = null,
    afterMs = -Infinity): { bits: Uint32Array; count: number } | null {
    if (!this.shape) return null;
    const oldest = this.entries[0];
    if (oldest && sinceSeq < oldest.seq - 1) return null;
    const bits = newTileBits(this.shape.cols * this.shape.rows);
    for (const entry of this.entries) {
      if (entry.seq <= sinceSeq || entry.atMs <= afterMs) continue;
      for (let i = 0; i < bits.length; i += 1) bits[i]! |= entry.dirty[i] ?? 0;
    }
    if (region) for (let i = 0; i < bits.length; i += 1) bits[i]! &= region[i] ?? 0;
    if (ignore) for (let i = 0; i < bits.length; i += 1) bits[i]! &= ~(ignore[i] ?? 0);
    return { bits, count: countTileBits(bits) };
  }

  /**
   * The before/after check of an action, from tile deltas alone. Given the
   * action's mark, a sample requested before the mark (still in flight when
   * the action began) is not counted as the action's effect.
   */
  effectSince(since: number | CuaFrameMark): CuaFrameEffect {
    const sinceSeq = typeof since === "number" ? since : since.seq;
    const shape = this.shape;
    if (!shape) return { changed: false, dirtyTiles: 0, dirtyRects: [], coverage: 0, sinceSeq };
    const union = this.unionSince(sinceSeq, null, null, typeof since === "number" ? -Infinity : since.atMs);
    const total = shape.cols * shape.rows;
    if (!union) {
      return { changed: true, dirtyTiles: total, dirtyRects: [{ x: 0, y: 0, width: shape.width, height: shape.height }], coverage: 1, sinceSeq };
    }
    return {
      changed: union.count > 0,
      dirtyTiles: union.count,
      dirtyRects: union.count ? tileBitsToRects(union.bits, shape) : [],
      coverage: total ? union.count / total : 0,
      sinceSeq,
    };
  }

  /**
   * Regions to re-read since `sinceSeq` (local OCR, for one). `complete:
   * false` means the ring wrapped and the whole screen is returned.
   */
  dirtyRegionsSince(sinceSeq: number): { seq: number; complete: boolean; rects: CuaFrameRect[] } {
    const shape = this.shape;
    if (!shape) return { seq: this.seq, complete: false, rects: [] };
    const union = this.unionSince(sinceSeq);
    if (!union) return { seq: this.seq, complete: false, rects: [{ x: 0, y: 0, width: shape.width, height: shape.height }] };
    return { seq: this.seq, complete: true, rects: union.count ? tileBitsToRects(union.bits, shape) : [] };
  }

  /**
   * Tiles that keep flipping inside the window: a small cluster changing at
   * least three times, or any tile whose hash came back to an earlier value.
   */
  oscillatingTiles(windowMs = 1_500): Uint32Array | null {
    const shape = this.shape;
    if (!shape) return null;
    const since = (this.lastSampleAtMs ?? this.now()) - windowMs;
    const counts = new Uint16Array(shape.cols * shape.rows);
    const repeated = newTileBits(counts.length);
    const seenHashes = new Map<number, Set<number>>();
    for (const entry of this.entries) {
      if (entry.atMs < since || entry.resized) continue;
      let i = 0;
      forEachTileBit(entry.dirty, (index) => {
        counts[index] = Math.min(65_535, counts[index]! + 1);
        if (entry.hashes) {
          const hash = entry.hashes[i]!;
          let seen = seenHashes.get(index);
          if (!seen) { seen = new Set(); seenHashes.set(index, seen); }
          if (seen.has(hash)) setTileBit(repeated, index);
          seen.add(hash);
        }
        i += 1;
      });
    }
    const frequent = newTileBits(counts.length);
    let any = false;
    for (let i = 0; i < counts.length; i += 1) {
      if (counts[i]! >= OSCILLATION_MIN_CHANGES) { setTileBit(frequent, i); any = true; }
    }
    const out = newTileBits(counts.length);
    if (!any) return out;
    for (const cluster of tileClusters(frequent, shape)) {
      const small = cluster.tiles.length <= SPINNER_MAX_TILES;
      for (const tile of cluster.tiles) if (small || hasTileBit(repeated, tile)) setTileBit(out, tile);
    }
    return out;
  }

  /**
   * How long the screen (or a region of it) has been still, as of the newest
   * sample. Null when nothing has been sampled.
   */
  quietFor(options: { ignoreOscillating?: boolean; region?: CuaFrameRect | null; oscillationWindowMs?: number } = {}):
    { quietForMs: number; ignoredTiles: number } | null {
    if (this.lastSampleAtMs === null || this.startedAtMs === null) return null;
    const shape = this.shape;
    const ignore = options.ignoreOscillating !== false && shape
      ? this.oscillatingTiles(options.oscillationWindowMs ?? 1_500)
      : null;
    const region = options.region && shape ? rectTileBits(options.region, shape) : null;
    let lastRelevant = this.startedAtMs;
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i]!;
      if (entry.resized) { lastRelevant = entry.atMs; break; }
      let relevant = false;
      for (let w = 0; w < entry.dirty.length && !relevant; w += 1) {
        let word = entry.dirty[w]!;
        if (region) word &= region[w] ?? 0;
        if (ignore) word &= ~(ignore[w] ?? 0);
        relevant = word !== 0;
      }
      if (relevant) { lastRelevant = entry.atMs; break; }
    }
    // A ring that wrapped without a relevant change has been quiet at least
    // since its oldest entry.
    if (lastRelevant === this.startedAtMs && this.entries.length >= this.capacity) {
      lastRelevant = Math.max(this.startedAtMs, this.entries[0]!.atMs);
    }
    return { quietForMs: Math.max(0, this.lastSampleAtMs - lastRelevant), ignoredTiles: ignore ? countTileBits(ignore) : 0 };
  }

  /**
   * Resolves once no dirty tiles (spinners aside) arrived for `quietMs`, by
   * the samples themselves, not a blind sleep. Needs a sampler feeding the
   * ring; `hasWaiters` tells it to sample at its active rate.
   */
  settle(options: CuaFrameSettleOptions = {}): Promise<CuaFrameSettleResult> {
    const waiter: SettleWaiter = {
      options: {
        quietMs: Math.max(0, options.quietMs ?? 300),
        timeoutMs: Math.max(0, options.timeoutMs ?? 5_000),
        ignoreOscillating: options.ignoreOscillating !== false,
        region: options.region ?? null,
      },
      startedAt: this.now(),
      resolve: () => {},
      timer: null,
    };
    return new Promise<CuaFrameSettleResult>((resolve) => {
      waiter.resolve = resolve;
      if (this.disposed) {
        resolve({ settled: false, waitedMs: 0, quietForMs: 0, ignoredTiles: 0 });
        return;
      }
      this.waiters.add(waiter);
      waiter.timer = this.setTimer(() => this.finishWaiter(waiter, false), waiter.options.timeoutMs);
      this.checkWaiters();
    });
  }

  private finishWaiter(waiter: SettleWaiter, settled: boolean): void {
    if (!this.waiters.delete(waiter)) return;
    if (waiter.timer) this.clearTimer(waiter.timer);
    const quiet = this.quietFor({ ignoreOscillating: waiter.options.ignoreOscillating, region: waiter.options.region });
    waiter.resolve({
      settled,
      waitedMs: Math.max(0, this.now() - waiter.startedAt),
      quietForMs: quiet?.quietForMs ?? 0,
      ignoredTiles: quiet?.ignoredTiles ?? 0,
    });
  }

  private checkWaiters(): void {
    if (!this.waiters.size) return;
    this.counters.wakeCount += 1;
    for (const waiter of [...this.waiters]) {
      // Only a sample taken after the wait began can prove stillness.
      if (this.lastSampleAtMs === null || this.lastSampleAtMs <= waiter.startedAt) continue;
      const quiet = this.quietFor({ ignoreOscillating: waiter.options.ignoreOscillating, region: waiter.options.region });
      if (quiet && quiet.quietForMs >= waiter.options.quietMs) this.finishWaiter(waiter, true);
    }
  }

  /**
   * One line of motion for a model: what settled, what keeps moving, what an
   * action changed. No pixels and no screen text.
   */
  summarizeMotion(windowMs = 500): CuaFrameMotionSummary {
    const shape = this.shape;
    const now = this.lastSampleAtMs ?? this.now();
    const since = now - windowMs;
    const inWindow = this.entries.filter((entry) => entry.atMs >= since && !entry.baseline);
    const samplesInWindow = inWindow.length;
    const regions: CuaFrameMotionRegion[] = [];
    if (shape && inWindow.length) {
      const counts = new Uint16Array(shape.cols * shape.rows);
      const union = newTileBits(counts.length);
      for (const entry of inWindow) {
        forEachTileBit(entry.dirty, (index) => { counts[index] = Math.min(65_535, counts[index]! + 1); });
        for (let i = 0; i < union.length; i += 1) union[i]! |= entry.dirty[i]!;
      }
      const oscillating = this.oscillatingTiles(Math.max(windowMs, 1_500));
      for (const cluster of tileClusters(union, shape).slice(0, 3)) {
        let changes = 0;
        let spinning = 0;
        for (const tile of cluster.tiles) {
          changes = Math.max(changes, counts[tile]!);
          if (oscillating && hasTileBit(oscillating, tile)) spinning += 1;
        }
        regions.push({ rect: cluster.rect, changes, likelySpinner: spinning > 0 && spinning * 2 >= cluster.tiles.length });
      }
    }
    // Spinners aside: a page with a busy indicator has still settled.
    const settledForMs = this.quietFor({ ignoreOscillating: true })?.quietForMs ?? null;
    const mark = this.lastMark();
    const markEffect = mark ? this.effectSince(mark) : null;
    const parts: string[] = [];
    if (settledForMs === null) parts.push("no frames sampled yet");
    else if (settledForMs > 0) parts.push(`screen settled ${settledForMs}ms ago`);
    else parts.push("screen is changing");
    for (const region of regions) {
      const { x, y, width, height } = region.rect;
      parts.push(`active region (${x},${y} ${width}×${height}) changed ${region.changes}× in ${windowMs}ms${region.likelySpinner ? " (likely spinner)" : ""}`);
    }
    if (mark && markEffect) {
      const n = markEffect.dirtyRects.length;
      parts.push(markEffect.changed
        ? `${n} dirty rect${n === 1 ? "" : "s"} changed after last ${mark.label}`
        : `nothing changed after last ${mark.label}`);
    }
    return {
      text: parts.join("; "),
      windowMs,
      settledForMs,
      samples: this.counters.samples,
      changedSamples: samplesInWindow,
      regions,
      changesSinceMark: markEffect ? markEffect.dirtyTiles : null,
    };
  }

  /** Counters only. */
  stats(): CuaFrameRingStats {
    let ringBytes = (this.grid?.byteLength ?? 0);
    for (const entry of this.entries) ringBytes += entry.dirty.byteLength + (entry.hashes?.byteLength ?? 0) + 32;
    return {
      samples: this.counters.samples,
      changedSamples: this.counters.changedSamples,
      idleSamples: this.counters.idleSamples,
      ringEntries: this.entries.length,
      ringBytes,
      cols: this.shape?.cols ?? 0,
      rows: this.shape?.rows ?? 0,
      lastSampleCostMs: this.lastCostMs,
      wakeCount: this.counters.wakeCount,
    };
  }

  /** Ends every pending settle (unsettled) and drops the ring. */
  dispose(): void {
    if (this.disposed) return;
    for (const waiter of [...this.waiters]) this.finishWaiter(waiter, false);
    this.disposed = true;
    this.listeners.clear();
    this.entries.length = 0;
    this.marks.length = 0;
    this.grid = null;
    this.latest = null;
  }
}
