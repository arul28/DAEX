#!/usr/bin/env node
/**
 * Films shots from the real DAEX renderer.
 *   node capture/run.mjs <script> [shot ...] [--base http://127.0.0.1:5191]
 * <script> is a file in capture/shots/ (without .mjs); with no shot names every export runs.
 * VIEW_W=800 films a narrow window (bigger type in square cuts).
 * Needs the desktop preview running on the demo snapshot (see README).
 */
import { startSession } from "./lib.mjs";

const args = process.argv.slice(2);
const baseIndex = args.indexOf("--base");
const base = baseIndex === -1 ? "http://127.0.0.1:5191" : args.splice(baseIndex, 2)[1];
const [script, ...only] = args;
if (!script) {
  console.error("usage: node capture/run.mjs <script> [shot ...]");
  process.exit(1);
}
const shots = await import(`./shots/${script}.mjs`);
const names = only.length ? only : Object.keys(shots).filter((k) => typeof shots[k] === "function");
for (const name of names) {
  const app = await startSession({ base, width: Number(process.env.VIEW_W) || 1600 });
  const started = Date.now();
  try {
    await shots[name](app);
    console.log(`[run] ${name} done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } finally {
    await app.close();
  }
}
