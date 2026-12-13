import { Worker } from "node:worker_threads";

/**
 * A DAEX Cloud computer's brain memory, read back in on another thread the
 * moment the computer wakes.
 *
 * A DAEX Cloud computer is a container that is frozen when it sleeps. When it
 * resumes, its memory comes back only as it is touched, slowly: each 4 KB page
 * written before the sleep costs a millisecond or more the first time. The
 * brain's main thread pays that for every object it reaches, and a full
 * garbage collection walks the whole heap. A page another thread has already
 * read is fast for the main thread at once.
 *
 * Measured on a 4-core computer after 3-minute sleeps (2026-12-11), with a
 * 147 MB heap stand-in clicked every 250 ms: without a read-in, memory was
 * still slow 100 s after the wake (a full collection took 26 s, every click
 * waited over a second, half over 53 s). With it, the read-in was done 70 s
 * after the wake and the process was fast from then on (half the clicks under
 * 24 s, the full collection 1.3-6 s). Three readers finished no sooner than
 * one (74 s): the restore sets the pace, and more readers only competed with
 * the main thread.
 *
 * So one worker thread starts with the brain, looking every `TICK_MS` for a
 * wake: the wall clock running a minute past the monotonic clock (which stands
 * still while the container is frozen), or its own tick arriving a minute
 * late. Then it reads the brain's readable anonymous mappings through
 * `/proc/self/mem` (where the V8 heap and malloc live), 1 MB at a time. The
 * reads copy into a scratch buffer and change nothing: a page never written
 * reads as the shared zero page, so the brain's own memory does not grow
 * (measured: it did not; its page tables grew about 5 MB). Code is left out:
 * read in, the executable's pages added 64 MB to the RSS for little gain. A
 * mapping that cannot be read is skipped.
 *
 * Linux only (`/proc/self/mem`), and only on a DAEX Cloud computer: anywhere
 * else a wake brings the memory back as it was.
 * `ADE_WAKE_MEMORY_READ_IN=0` turns it off. Each wake logs
 * `brain.wake_memory_read_in` once the read-in is done.
 */

const TICK_MS = 2_000;
/** A gap this long between the clocks, or this late a tick, is a wake. */
const WAKE_JUMP_MS = 60_000;
const CHUNK_BYTES = 1024 * 1024;
/** No wake reads more than this, whatever the mappings add up to. */
const MAX_BYTES = 3 * 1024 * 1024 * 1024;
export const WAKE_MEMORY_READ_IN_ENV = "ADE_WAKE_MEMORY_READ_IN";

// A string, not a function's source: the bundle is minified, and a function
// stringified into a worker loses the names it reached outside itself.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const { tickMs, jumpMs, chunkBytes, maxBytes } = workerData;

function anonymousMappings() {
  const ranges = [];
  for (const line of fs.readFileSync("/proc/self/maps", "utf8").split("\\n")) {
    const m = /^([0-9a-f]+)-([0-9a-f]+) (\\S{4}) \\S+ \\S+ \\S+\\s*(.*)$/.exec(line);
    if (!m || m[3][0] !== "r" || m[3][3] !== "p") continue;
    const name = m[4];
    if (name === "" || name === "[heap]" || name === "[stack]") ranges.push([parseInt(m[1], 16), parseInt(m[2], 16)]);
  }
  return ranges;
}

function readIn(jumpedMs) {
  const startedAt = performance.now();
  let fd = -1;
  let bytes = 0;
  let failed = 0;
  try {
    fd = fs.openSync("/proc/self/mem", "r");
    const scratch = Buffer.allocUnsafe(chunkBytes);
    for (const [start, end] of anonymousMappings()) {
      for (let at = start; at < end && bytes < maxBytes; at += chunkBytes) {
        try {
          bytes += fs.readSync(fd, scratch, 0, Math.min(chunkBytes, end - at), at);
        } catch {
          failed += 1;
        }
      }
    }
  } catch (error) {
    parentPort.postMessage({ type: "failed", error: String((error && error.message) || error) });
    return;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  parentPort.postMessage({
    type: "done",
    jumpedMs,
    ms: Math.round(performance.now() - startedAt),
    mb: Math.round(bytes / 1048576),
    failedChunks: failed,
  });
}

let anchor = { wall: Date.now(), mono: performance.now() };
setInterval(() => {
  const wall = Date.now();
  const mono = performance.now();
  const jumped = (wall - anchor.wall) - (mono - anchor.mono);
  const late = mono - anchor.mono - tickMs;
  anchor = { wall, mono };
  if (jumped < jumpMs && late < jumpMs) return;
  parentPort.postMessage({ type: "wake" });
  readIn(Math.round(Math.max(jumped, late)));
  // The read-in's own time is not a sleep.
  anchor = { wall: Date.now(), mono: performance.now() };
}, tickMs);
`;

type ReadInMessage =
  | { type: "wake" }
  | { type: "done"; jumpedMs: number; ms: number; mb: number; failedChunks: number }
  | { type: "failed"; error: string };

type Logger = {
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
};

export function startWakeMemoryReadIn(args: {
  logger: Logger;
  /** Called (on the main thread, once it is free) when the reader sees a wake. */
  onWake?: () => void;
  env?: NodeJS.ProcessEnv;
}): () => void {
  const env = args.env ?? process.env;
  if (process.platform !== "linux") return () => {};
  if (env[WAKE_MEMORY_READ_IN_ENV]?.trim() === "0") return () => {};
  let warned = false;
  const warnOnce = (error: unknown) => {
    if (warned) return;
    warned = true;
    args.logger.warn("brain.wake_memory_read_in_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  };
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { tickMs: TICK_MS, jumpMs: WAKE_JUMP_MS, chunkBytes: CHUNK_BYTES, maxBytes: MAX_BYTES },
      // Small: it holds a regex, a line list and a 1 MB scratch buffer.
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
  } catch (error) {
    warnOnce(error);
    return () => {};
  }
  worker.unref();
  worker.on("error", warnOnce);
  worker.on("message", (message: ReadInMessage) => {
    if (message.type === "wake") {
      try {
        args.onWake?.();
      } catch {
        // A listener must not stop the read-in.
      }
    } else if (message.type === "failed") {
      warnOnce(message.error);
    } else {
      const { type: _type, ...meta } = message;
      args.logger.info("brain.wake_memory_read_in", meta);
    }
  });
  return () => {
    void worker.terminate().catch(() => undefined);
  };
}
