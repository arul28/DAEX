#!/usr/bin/env node
/**
 * Renders review stills of a composition at chosen frames into .review/<id>/.
 *   node scripts/stills.mjs <CompositionId> <frame> [frame ...]
 *   node scripts/stills.mjs <CompositionId> --every 15
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const [id, ...rest] = process.argv.slice(2);
let frames = rest.map(Number).filter((n) => !Number.isNaN(n));
const every = rest.indexOf("--every");
if (every !== -1) {
  const step = Number(rest[every + 1]);
  const total = Number(rest[rest.indexOf("--total") + 1] || 576);
  frames = [];
  for (let f = 0; f < total; f += step) frames.push(f);
}
fs.mkdirSync(`.review/${id}`, { recursive: true });
for (const f of frames) {
  const r = spawnSync("npx", ["remotion", "still", "src/index.ts", id, `.review/${id}/${String(f).padStart(4, "0")}.jpg`, `--frame=${f}`, "--image-format=jpeg", "--log=error"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
