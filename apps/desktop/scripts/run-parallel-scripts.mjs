#!/usr/bin/env node
/**
 * Runs a list of independent Node build scripts under `apps/desktop/scripts/`
 * concurrently with bounded parallelism, buffering each child's output so logs
 * stay readable and exiting non-zero if any script fails.
 *
 * Usage:
 *   node ./scripts/run-parallel-scripts.mjs --concurrency=3 ./scripts/a.mjs ./scripts/b.mjs
 */
import { spawn } from "node:child_process";
import os from "node:os";

let concurrency = Math.max(1, Math.min(4, os.availableParallelism?.() ?? os.cpus().length));
const scripts = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--concurrency=")) {
    const parsed = Number.parseInt(arg.slice("--concurrency=".length), 10);
    if (Number.isFinite(parsed) && parsed > 0) concurrency = parsed;
  } else {
    scripts.push(arg);
  }
}

if (scripts.length === 0) {
  console.error("Usage: run-parallel-scripts.mjs [--concurrency=N] <script>...");
  process.exit(2);
}

function runScript(scriptPath) {
  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    const child = spawn(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => chunks.push(d));
    child.on("error", (err) => {
      resolve({ scriptPath, code: 1, ms: Date.now() - started, output: String(err) });
    });
    child.on("close", (code, signal) => {
      resolve({
        scriptPath,
        code: code ?? (signal ? 1 : 0),
        ms: Date.now() - started,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

let cursor = 0;
const results = [];
const workerCount = Math.min(concurrency, scripts.length);
await Promise.all(
  Array.from({ length: workerCount }, async () => {
    while (cursor < scripts.length) {
      const idx = cursor++;
      const res = await runScript(scripts[idx]);
      results[idx] = res;
      const status = res.code === 0 ? "ok" : `FAILED (exit ${res.code})`;
      console.log(`[parallel] ${res.scriptPath}: ${status} (${(res.ms / 1000).toFixed(1)}s)`);
      if (res.output.trim()) {
        process.stdout.write(res.output);
        if (!res.output.endsWith("\n")) process.stdout.write("\n");
      }
    }
  }),
);

const failed = results.filter((r) => r.code !== 0);
if (failed.length > 0) {
  console.error(`[parallel] ${failed.length} script(s) failed: ${failed.map((f) => f.scriptPath).join(", ")}`);
  process.exit(1);
}
