import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../logging/logger";
import { encodeTileHashes } from "../cua/frameRing/driverSample";
import { createMacDesktopFrameRings } from "./macDesktopFrameRings";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

describe("createMacDesktopFrameRings (N-05)", () => {
  it("does not stamp fresh sentAt onto frozen/repeated idle sck_stream frames so settle cannot be tricked", async () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000;
      const now = () => nowMs;
      const baselineTiles = encodeTileHashes(new Uint32Array([1, 2, 3, 4]));
      let poll = 0;

      const rings = createMacDesktopFrameRings({
        logger,
        now,
        hasDisplay: () => true,
        observe: async () => {
          throw new Error("observe should not be called during settle");
        },
        requestSample: async () => {
          poll += 1;
          if (poll === 1) {
            return {
              capturedAtMs: 1_000,
              frameSeq: 1,
              width: 128,
              height: 128,
              tileSize: 64,
              cols: 2,
              rows: 2,
              changed: true,
              tiles: baselineTiles,
              source: "sck_stream",
              costMs: 1,
            };
          }
          // Subsequent polls: SCStream is stalled/idle (same frameSeq: 1, old capturedAtMs: 1_000).
          return {
            capturedAtMs: 1_000,
            frameSeq: 1,
            width: 128,
            height: 128,
            tileSize: 64,
            cols: 2,
            rows: 2,
            changed: false,
            changedTiles: 0,
            source: "sck_stream",
            costMs: 1,
          };
        },
      });

      // Warm the ring with the initial real frame at t = 1_000.
      rings.touch("lane-1");
      await vi.advanceTimersByTimeAsync(10);
      expect(rings.frameAgeMs("lane-1")).toBe(0);

      // Advance clock past the baseline, then ask to settle while SCStream stays frozen on frameSeq 1.
      nowMs = 2_000;
      const settling = rings.settle("lane-1", { quietMs: 200, timeoutMs: 600 });

      for (let i = 0; i < 7; i += 1) {
        nowMs += 100;
        await vi.advanceTimersByTimeAsync(100);
      }

      const result = await settling;
      // Because no new frame arrived after settle began (t = 2_000), a stalled SCStream
      // must NOT falsely report `settled: true`.
      expect(result?.settled).toBe(false);
      // Frame age accurately reflects the last real captured frame (t = 1_000), not the poll time.
      expect(rings.frameAgeMs("lane-1")).toBe(nowMs - 1_000);
      rings.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
