#!/usr/bin/env node
/**
 * Renders compositions to H.264 MP4s.
 *   node scripts/render.mjs                      (the launch ad, both cuts, into ../../out/)
 *   node scripts/render.mjs <CompositionId> <out.mp4>
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const jobs = process.argv[2]
  ? [[process.argv[2], process.argv[3] ?? `../../out/${process.argv[2]}.mp4`]]
  : [
      ["LaunchAd16x9", "../../out/daex-launch-ad-16x9.mp4"],
      ["LaunchAd1x1", "../../out/daex-launch-ad-1x1.mp4"],
    ];
for (const [id, out] of jobs) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const r = spawnSync(
    "npx",
    ["remotion", "render", "src/index.ts", id, out, "--codec=h264", "--crf=16", "--pixel-format=yuv420p", "--x264-preset=slow", "--log=error", "--concurrency=6"],
    { stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(`[render] ${id} -> ${out}`);
}
