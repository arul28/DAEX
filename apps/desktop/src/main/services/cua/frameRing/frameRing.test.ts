import { describe, expect, it } from "vitest";
import type { CuaFrameSample } from "../../../../shared/types/cuaFrameRing";
import { encodeTileHashes, parseDriverFrameSample } from "./driverSample";
import { FrameRing } from "./frameRing";
import { createFrameRingSampler } from "./sampler";
import { computeTileHashes, tileGridShape } from "./tileGrid";

/** A manual clock and timer queue: every test runs without wall-clock waits. */
function manualClock(start = 10_000) {
  let t = start;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise<void>((r) => setImmediate(r)); };
  return {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => {
      nextId += 1;
      timers.set(nextId, { at: t + Math.max(0, ms), fn });
      return nextId as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id: ReturnType<typeof setTimeout>) => { timers.delete(id as unknown as number); },
    pending: () => timers.size,
    async advance(ms: number) {
      const target = t + ms;
      for (;;) {
        await flush();
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = target;
      await flush();
    },
  };
}

const W = 640;
const H = 384; // 10 × 6 tiles

function grid(width = W, height = H, seed = 1): Uint32Array {
  const { cols, rows } = tileGridShape(width, height);
  return Uint32Array.from({ length: cols * rows }, (_, i) => (i + 1) * 2654435761 + seed >>> 0);
}

function sample(at: number, tiles: Uint32Array | null, width = W, height = H): CuaFrameSample {
  return tiles
    ? { capturedAtMs: at, width, height, changed: true, tiles: Uint32Array.from(tiles), costMs: 1 }
    : { capturedAtMs: at, width, height, changed: false, costMs: 0 };
}

describe("tile hashing", () => {
  it("is the FNV-1a over masked pixel words that the native drivers share", () => {
    // One 2×1 BGRA frame: alpha is ignored, so both drivers' alpha handling agrees.
    const pixels = Uint8Array.from([1, 2, 3, 255, 4, 5, 6, 0]);
    expect(Array.from(computeTileHashes(pixels, 2, 1))).toEqual([0x651aa218]);
  });

  it("flips exactly the tile a one-pixel caret lands in, with edge tiles and a padded stride", () => {
    const width = 130, height = 70, stride = 132 * 4;
    const pixels = new Uint8Array(stride * height).fill(200);
    const before = computeTileHashes(pixels, width, height, stride);
    expect(before.length).toBe(3 * 2);
    pixels[69 * stride + 129 * 4] = 0; // bottom-right edge tile
    pixels[0 * stride + 131 * 4] = 0; // padding past the width: not part of the frame
    const after = computeTileHashes(pixels, width, height, stride);
    expect(Array.from(after).map((h, i) => h !== before[i])).toEqual([false, false, false, false, false, true]);
  });
});

describe("FrameRing", () => {
  it("settles on samples, ignoring a spinner, and times out while the page keeps changing", async () => {
    const clock = manualClock();
    const ring = new FrameRing(clock);
    let tiles = grid();
    ring.ingest(sample(clock.now(), tiles));
    const settling = ring.settle({ quietMs: 300, timeoutMs: 5_000 });
    // A two-state spinner at tile 12 keeps flipping every 100 ms.
    for (let step = 1; step <= 8; step += 1) {
      await clock.advance(100);
      tiles = Uint32Array.from(tiles);
      tiles[12] = step % 2 ? 0xdead : 0xbeef;
      ring.ingest(sample(clock.now(), tiles));
    }
    const result = await settling;
    expect(result.settled).toBe(true);
    expect(result.ignoredTiles).toBeGreaterThan(0);
    expect(result.waitedMs).toBeLessThan(1_000);

    const busy = ring.settle({ quietMs: 300, timeoutMs: 1_000 });
    for (let step = 0; step < 12; step += 1) {
      await clock.advance(100);
      ring.ingest(sample(clock.now(), grid(W, H, step + 100)));
    }
    await expect(busy).resolves.toMatchObject({ settled: false });
  });

  it("does not call a screen settled without a sample taken after the wait began", async () => {
    const clock = manualClock();
    const ring = new FrameRing(clock);
    ring.ingest(sample(clock.now(), grid()));
    await clock.advance(5_000);
    const settled = ring.settle({ quietMs: 300, timeoutMs: 1_000 });
    await clock.advance(999);
    expect(ring.hasWaiters).toBe(true);
    // A helper busy with another capture read nothing: still not settled.
    ring.ingest({ ...sample(clock.now(), null), stale: true });
    expect(ring.hasWaiters).toBe(true);
    ring.ingest(sample(clock.now(), null));
    await expect(settled).resolves.toMatchObject({ settled: true });
  });

  it("measures an action's effect from the tile delta and says so in the motion summary", async () => {
    const clock = manualClock();
    const ring = new FrameRing(clock);
    const tiles = grid();
    ring.ingest(sample(clock.now(), tiles));
    const mark = ring.mark("click");
    // A sample requested before the click lands after the mark: not its effect.
    const before = Uint32Array.from(tiles);
    before[30] = 9;
    ring.ingest(sample(mark.atMs - 10, before));
    expect(ring.effectSince(mark.seq)).toMatchObject({ changed: true, dirtyTiles: 1 });
    await clock.advance(50);
    ring.ingest(sample(clock.now(), null));
    expect(ring.effectSince(mark)).toMatchObject({ changed: false, dirtyTiles: 0 });
    const next = Uint32Array.from(before);
    next[0] = 1; next[1] = 2; // one 128×64 region
    next[59] = 3; // and the bottom-right tile
    await clock.advance(50);
    ring.ingest(sample(clock.now(), next));
    const effect = ring.effectSince(mark);
    expect(effect).toMatchObject({ changed: true, dirtyTiles: 3 });
    expect(effect.dirtyRects).toEqual([{ x: 0, y: 0, width: 128, height: 64 }, { x: 576, y: 320, width: 64, height: 64 }]);
    await clock.advance(140);
    ring.ingest(sample(clock.now(), null));
    const summary = ring.summarizeMotion(500);
    expect(summary.text).toContain("screen settled 140ms ago");
    expect(summary.text).toContain("2 dirty rects changed after last click");
  });

  it("names a small region that keeps flipping a likely spinner", async () => {
    const clock = manualClock();
    const ring = new FrameRing(clock);
    let tiles = grid();
    ring.ingest(sample(clock.now(), tiles));
    for (let step = 1; step <= 6; step += 1) {
      await clock.advance(80);
      tiles = Uint32Array.from(tiles);
      tiles[23] = 1_000 + (step % 3);
      ring.ingest(sample(clock.now(), tiles));
    }
    const summary = ring.summarizeMotion(500);
    expect(summary.regions[0]).toMatchObject({ rect: { x: 192, y: 128, width: 64, height: 64 }, likelySpinner: true });
    expect(summary.text).toMatch(/active region \(192,128 64×64\) changed 6× in 500ms \(likely spinner\)/);
  });

  it("stays under 150 KB for a 4K screen that changes completely on every sample", () => {
    const clock = manualClock();
    const ring = new FrameRing({ ...clock, capacity: 30 });
    for (let i = 0; i < 200; i += 1) ring.ingest(sample(clock.now() + i * 10, grid(3840, 2160, i), 3840, 2160));
    const stats = ring.stats();
    expect(stats.ringEntries).toBe(30);
    expect(stats.cols * stats.rows).toBe(60 * 34);
    expect(stats.ringBytes).toBeLessThan(150 * 1024);
  });

  it("reports the whole screen dirty once the ring no longer covers the asked-for sequence", () => {
    const clock = manualClock();
    const ring = new FrameRing({ ...clock, capacity: 4 });
    for (let i = 0; i < 10; i += 1) ring.ingest(sample(clock.now() + i, grid(W, H, i)));
    expect(ring.dirtyRegionsSince(1)).toMatchObject({ complete: false, rects: [{ x: 0, y: 0, width: W, height: H }] });
    expect(ring.dirtyRegionsSince(ring.currentSeq)).toMatchObject({ complete: true, rects: [] });

    // A resize drops the old grid's bitsets: nothing is read in the new shape.
    const beforeResize = ring.currentSeq;
    ring.ingest(sample(clock.now() + 20, grid(64, 64, 3), 64, 64));
    expect(ring.dirtyRegionsSince(beforeResize - 1)).toMatchObject({ complete: false, rects: [{ x: 0, y: 0, width: 64, height: 64 }] });
    const summary = ring.summarizeMotion(10_000);
    expect(summary.regions.every((r) => r.rect.height > 0 && r.rect.width > 0 && Number.isFinite(r.changes))).toBe(true);
  });

  it("reads a native frame.sample reply and refuses a malformed grid as idle", () => {
    const tiles = grid();
    const parsed = parseDriverFrameSample({
      width: W, height: H, changed: true, tileSize: 64, tiles: encodeTileHashes(tiles), source: "dxgi", costMs: 2,
      dirtyRects: [{ x: 0, y: 0, width: 10, height: 10 }],
    });
    expect(parsed?.changed).toBe(true);
    expect(Array.from(parsed!.tiles!)).toEqual(Array.from(tiles));
    expect(parsed?.source).toBe("dxgi");
    expect(parseDriverFrameSample({ width: W, height: H, changed: true, tiles: "AAAA" })?.changed).toBe(false);
    expect(parseDriverFrameSample({ width: W, height: H, changed: true, tiles: encodeTileHashes(tiles), source: "secret" })?.source).toBeNull();
  });
});

describe("FrameRing sampler", () => {
  it("samples only on demand, keeps the idle duty cycle, and stops for a lane with no screen", async () => {
    const clock = manualClock();
    const ring = new FrameRing(clock);
    const calls: number[] = [];
    let costMs = 0.2;
    let screen = true;
    const sampler = createFrameRingSampler({
      ring,
      ...clock,
      sample: async () => {
        calls.push(clock.now());
        return screen ? { capturedAtMs: clock.now(), width: W, height: H, changed: calls.length === 1, tiles: calls.length === 1 ? grid() : null, costMs } : null;
      },
    });
    await clock.advance(5_000);
    expect(calls).toHaveLength(0);

    const release = sampler.demand();
    await clock.advance(5_000);
    // Idle DXGI-style answers: the idle cadence, ~2 Hz after the first second.
    expect(calls.length).toBeGreaterThanOrEqual(10);
    expect(calls.length).toBeLessThanOrEqual(20);

    // An expensive composite (50 ms) is spaced out to a 1% duty cycle.
    calls.length = 0;
    costMs = 50;
    await clock.advance(20_000);
    expect(calls.length).toBeLessThanOrEqual(5);

    // A settle brings the next sample forward to the active cadence instead of
    // waiting out the idle gap (here ~5 s), so it can settle in time.
    calls.length = 0;
    while (!calls.length) await clock.advance(50); // just after an idle sample
    calls.length = 0;
    const settled = ring.settle({ quietMs: 300, timeoutMs: 3_000 });
    sampler.touch();
    await clock.advance(1_000); // 950 ms: the active duty-cycle gap for a 50 ms sample
    expect(calls).toHaveLength(1);
    expect(ring.hasWaiters).toBe(false);
    await expect(settled).resolves.toMatchObject({ settled: true });

    release();
    await clock.advance(30_000); // the touch's warm window runs out
    calls.length = 0;
    await clock.advance(30_000);
    expect(calls.length).toBeLessThanOrEqual(1);

    sampler.demand();
    screen = false;
    await clock.advance(10_000);
    const afterStop = calls.length;
    await clock.advance(10_000);
    expect(calls.length).toBe(afterStop);
    expect(sampler.running).toBe(false);
  });
});
