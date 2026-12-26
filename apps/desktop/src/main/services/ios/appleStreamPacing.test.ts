import { describe, expect, it, vi } from "vitest";

import {
  APPLE_STREAM_LAG_BUDGET_MS,
  APPLE_STREAM_SOFT_LAG_MS,
  createAppleStreamBitrateAdapter,
  createAppleStreamViewerPacer,
} from "./appleStreamPacing";

/** A viewer with a measured 20 ms round trip, past the time a keyframe gets to settle. */
function pacedViewer(buffered: () => number = () => 0) {
  let at = 0;
  const pacer = createAppleStreamViewerPacer(() => at, buffered);
  pacer.admit(true);
  pacer.recordSent(1_000);
  at = 20;
  pacer.ack(1);
  at = 1_000;
  return { pacer, wait: (ms: number) => { at += ms; } };
}

describe("apple stream pacing", () => {
  it("asks for a small step past 60 ms of lag, and skips deltas only past 120 ms", () => {
    const { pacer, wait } = pacedViewer();
    pacer.admit(false);
    pacer.recordSent(1_000);
    wait(20 + APPLE_STREAM_SOFT_LAG_MS + 1);
    // One late ack is not a slow link: it has to last.
    expect(pacer.admit(false)).toEqual({ send: true, stalled: false, lagging: false });
    wait(APPLE_STREAM_LAG_BUDGET_MS - APPLE_STREAM_SOFT_LAG_MS - 1);
    expect(pacer.admit(false)).toEqual({ send: true, stalled: false, lagging: true });
    wait(1);
    expect(pacer.admit(false)).toEqual({ send: false, stalled: true, lagging: false });
  });

  it("does not read the keyframe that ends a stall as the next stall", () => {
    const { pacer, wait } = pacedViewer();
    expect(pacer.admit(true).send).toBe(true);
    pacer.recordSent(60_000);
    // 200 ms to cross a slow link: past the budget, within what a keyframe gets.
    wait(20 + 200);
    expect(pacer.admit(false)).toEqual({ send: true, stalled: false, lagging: false });
    wait(51);
    expect(pacer.admit(false).stalled).toBe(true);
  });

  it("paces a viewer that never acks by its socket's send buffer", () => {
    let buffered = 0;
    let at = 0;
    const pacer = createAppleStreamViewerPacer(() => at, () => buffered);
    pacer.admit(true);
    at = 1_000;
    buffered = 500_000;
    expect(pacer.admit(false).send).toBe(true);
    at += APPLE_STREAM_LAG_BUDGET_MS + 1;
    expect(pacer.admit(false).stalled).toBe(true);
    expect(pacer.wantsKeyframe).toBe(false);
    buffered = 0;
    expect(pacer.wantsKeyframe).toBe(true);
  });

  it("steps the cap down by 18% at most twice a second while it lags, and a stall still takes its full step", () => {
    let at = 0;
    const apply = vi.fn((_kbps: number, generation: number) => adapter.confirmApplied(generation));
    const adapter = createAppleStreamBitrateAdapter({ now: () => at, ceilingKbps: () => 8_000, apply });
    adapter.lagging();
    at = 499;
    adapter.lagging();
    expect(apply.mock.calls.map(([kbps]) => kbps)).toEqual([6_560]);
    at = 500;
    adapter.lagging();
    at = 510;
    adapter.stalled();
    expect(apply.mock.calls.map(([kbps]) => kbps)).toEqual([6_560, 5_379, 3_227]);
  });
});
