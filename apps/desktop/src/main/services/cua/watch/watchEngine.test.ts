import { describe, expect, it } from "vitest";
import type { CuaWatchFire, CuaWatchInfo } from "../../../../shared/types/cuaFrameRing";
import { FrameRing } from "../frameRing/frameRing";
import { createFrameRingSampler } from "../frameRing/sampler";
import { tileGridShape } from "../frameRing/tileGrid";
import { compileWatchRegex, matchesAnyWatchText, WatchPatternTooSlowError, WatchPredicateError } from "./safeRegex";
import { buildDomSettleExpression, settleDomPage } from "./domSettle";
import { createWatchEngine, type WatchProbeResult } from "./watchEngine";

function manualClock(start = 50_000) {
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
const H = 384;

function setup(seen: WatchProbeResult) {
  const clock = manualClock();
  const ring = new FrameRing(clock);
  const { cols, rows } = tileGridShape(W, H);
  let tiles = Uint32Array.from({ length: cols * rows }, (_, i) => i + 1);
  let demands = 0;
  const sampler = createFrameRingSampler({ ring, ...clock, sample: async () => null });
  const countingSampler = {
    ...sampler,
    demand() {
      demands += 1;
      const release = sampler.demand();
      return () => { demands -= 1; release(); };
    },
  };
  const probes: Array<{ region: unknown; needsText: boolean }> = [];
  let failing = 0;
  const engine = createWatchEngine({
    laneId: "lane-1",
    ring,
    sampler: countingSampler,
    ...clock,
    probe: async (request) => {
      probes.push(request);
      if (failing > 0) { failing -= 1; throw new Error("helper restarting"); }
      return seen;
    },
  });
  ring.ingest({ capturedAtMs: clock.now(), width: W, height: H, changed: true, tiles });
  return {
    clock, ring, engine, probes,
    demands: () => demands,
    failProbes: (n: number) => { failing = n; },
    idle: () => ring.ingest({ capturedAtMs: clock.now(), width: W, height: H, changed: false }),
    change: (...indices: number[]) => {
      tiles = Uint32Array.from(tiles);
      for (const index of indices) tiles[index] = (tiles[index]! * 31 + 7) >>> 0;
      ring.ingest({ capturedAtMs: clock.now(), width: W, height: H, changed: true, tiles });
    },
  };
}

describe("watch engine", () => {
  it("costs nothing while the screen is still, then fires once when an error toast appears", async () => {
    const seen: WatchProbeResult = { windows: [{ appName: "Xcode", title: "Build" }], texts: [] };
    const t = setup(seen);
    const fires: CuaWatchFire[] = [];
    const ends: CuaWatchInfo[] = [];
    t.engine.register({
      predicate: { appBundleOrProcess: "xcode", textRegex: "/build (failed|succeeded)/i", debounceMs: 200 },
      onFire: (fire) => fires.push(fire),
      onEnd: (info) => ends.push(info),
    });
    for (let i = 0; i < 100; i += 1) {
      await t.clock.advance(500);
      t.idle();
    }
    expect(t.probes).toHaveLength(0);

    // The screen moves but the text is not there yet: one probe, no fire.
    t.change(5);
    await t.clock.advance(250);
    expect(t.probes).toHaveLength(1);
    expect(fires).toHaveLength(0);

    // The toast appears, but the probe fails: the change stays pending and is
    // read again after a backoff, though the screen does not move again.
    seen.texts.push({ text: "Build Failed — 3 errors", appName: "Xcode", rect: { x: 0, y: 0, width: 100, height: 20 } });
    t.failProbes(1);
    t.change(6);
    await t.clock.advance(250);
    expect(t.probes).toHaveLength(2);
    expect(fires).toHaveLength(0);
    await t.clock.advance(1_000);
    expect(t.probes).toHaveLength(3);
    expect(fires).toHaveLength(1);
    expect(fires[0]).toMatchObject({ laneId: "lane-1", matched: ["app", "text"] });
    expect(JSON.stringify(fires[0])).not.toContain("Failed");
    expect(ends[0]).toMatchObject({ active: false, endReason: "max_fires" });
    expect(t.engine.activeCount).toBe(0);
    expect(t.demands()).toBe(0);
  });

  it("ignores changes outside its region, debounces a burst into one check, and honors the cooldown", async () => {
    const t = setup({ windows: [], texts: [] });
    const fires: CuaWatchFire[] = [];
    // Tiles 0..1 are the region (0,0 128×64).
    t.engine.register({
      predicate: { region: { x: 0, y: 0, width: 128, height: 64 }, debounceMs: 100, cooldownMs: 2_000, maxFires: 5 },
      onFire: (fire) => fires.push(fire),
    });
    t.change(30);
    await t.clock.advance(500);
    expect(fires).toHaveLength(0);

    for (let i = 0; i < 5; i += 1) {
      t.change(0);
      await t.clock.advance(40);
    }
    await t.clock.advance(200);
    expect(fires).toHaveLength(1);
    expect(fires[0]!.matched).toEqual(["region"]);

    t.change(1);
    await t.clock.advance(500);
    expect(fires).toHaveLength(1);
    await t.clock.advance(1_600);
    expect(fires).toHaveLength(2);

    // A spinner that never pauses still gets checked: debounce gives way after maxWait.
    for (let i = 0; i < 75; i += 1) {
      t.change(0);
      await t.clock.advance(40);
    }
    expect(fires).toHaveLength(3);
  });

  it("waits for the region to settle before it checks", async () => {
    const t = setup({ windows: [{ appName: "Terminal", title: "npm test — done" }], texts: [] });
    const fires: CuaWatchFire[] = [];
    t.engine.register({
      predicate: { windowTitleRegex: "done|failed", requireSettledMs: 400, debounceMs: 0 },
      onFire: (fire) => fires.push(fire),
    });
    // The output scrolls (a large region) for a second.
    for (let i = 0; i < 10; i += 1) {
      t.change(10, 11, 12, 13, 14, 15, 16, 17, 18, 19);
      await t.clock.advance(100);
    }
    expect(fires).toHaveLength(0);
    for (let i = 0; i < 6; i += 1) {
      await t.clock.advance(100);
      t.idle();
    }
    expect(fires).toHaveLength(1);
    expect(fires[0]!.matched).toEqual(["window_title"]);
  });

  it("ends every watch and releases the sampler when the lane stops", () => {
    const t = setup({ windows: [], texts: [] });
    const ends: CuaWatchInfo[] = [];
    for (let i = 0; i < 3; i += 1) t.engine.register({ predicate: {}, onFire: () => {}, onEnd: (info) => ends.push(info) });
    expect(t.demands()).toBe(3);
    t.engine.dispose("lane_stopped");
    expect(ends.map((info) => info.endReason)).toEqual(["lane_stopped", "lane_stopped", "lane_stopped"]);
    expect(t.demands()).toBe(0);
    expect(() => t.engine.register({ predicate: {}, onFire: () => {} })).toThrow(WatchPredicateError);
  });
});

describe("watch regex guard", () => {
  it("refuses the catastrophic shapes and back-references, and accepts ordinary patterns", () => {
    for (const bad of ["(a+)+$", "(a|ab)*c", "(\\w+\\s?){2,}", "((x)*)+", "(a)\\1", "x{1,5000}", "[", "/x/g", "a".repeat(300)]) {
      expect(() => compileWatchRegex(bad), bad).toThrow(WatchPredicateError);
    }
    expect(compileWatchRegex("/error|failed|ready/i").test("Build FAILED")).toBe(true);
    expect(compileWatchRegex("(?:build )?(succeeded|failed)").test("Build succeeded")).toBe(true);
    expect(compileWatchRegex("(?<status>done)?\\s+[a-z]+").flags).toBe("i");
    expect(compileWatchRegex("(error)+").test("errorerror")).toBe(true);
    expect(matchesAnyWatchText(compileWatchRegex("error|failed"), ["ok", "Build failed"])).toBe(true);
  });

  it("ends a watch whose pattern passes the screen but runs past its time budget", async () => {
    // Polynomial backtracking the static screen lets through.
    const slow = compileWatchRegex("a*a*a*a*a*a*a*a*b");
    expect(() => matchesAnyWatchText(slow, ["a".repeat(1_000)])).toThrow(WatchPatternTooSlowError);
    const t = setup({ windows: [], texts: [{ text: "a".repeat(5_000) }] });
    const ends: CuaWatchInfo[] = [];
    t.engine.register({ predicate: { textRegex: "a*a*a*a*a*a*a*a*b" }, onFire: () => {}, onEnd: (info) => ends.push(info) });
    t.change(3);
    await t.clock.advance(1_000);
    expect(ends.map((info) => info.endReason)).toEqual(["pattern_too_slow"]);
    expect(t.demands()).toBe(0);
  });
});

describe("DOM settle engine", () => {
  it("clamps quiet/timeout bounds, returns structured quiet/timeout/context_destroyed results, and waits on host network busy", async () => {
    const expr = buildDomSettleExpression({ quietMs: 5, timeoutMs: 999_999, ignoreNetwork: false });
    expect(expr).toContain("const baseQuietMs = 8;");
    expect(expr).toContain("const maxTimeoutMs = 30000;");
    expect(expr).toContain("MutationObserver");
    expect(expr).toContain("requestAnimationFrame");

    // Host busy on first pass forces a follow-up settle before resolving quiet.
    let busyChecks = 0;
    const evals: string[] = [];
    const settled = await settleDomPage(async (source) => {
      evals.push(source);
      return {
        settled: true,
        reason: "quiet",
        elapsedMs: 18,
        quietMs: 40,
        mutationCount: 2,
        pendingNetworkCount: 0,
        framesPainted: 1,
      };
    }, {
      quietMs: 40,
      timeoutMs: 1_000,
      isHostBusy: () => ++busyChecks === 1,
    });
    expect(evals).toHaveLength(2);
    expect(settled).toMatchObject({ settled: true, reason: "quiet", mutationCount: 4, framesPainted: 2 });

    // Torn-down execution context resolves cleanly with context_destroyed instead of throwing.
    const destroyed = await settleDomPage(async () => {
      throw new Error("Execution context was destroyed");
    });
    expect(destroyed).toMatchObject({ settled: false, reason: "context_destroyed" });
  });
});
