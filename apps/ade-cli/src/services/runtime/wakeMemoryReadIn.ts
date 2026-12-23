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
 * reads copy into a scratch buffer and change nothing. A page in swap (zram on
 * a full DAEX Cloud computer) would come back into memory, so
 * `/proc/self/pagemap` is read first and those pages are left where they are.
 *
 * On Linux a page never written reads as the shared zero page, so the brain's
 * memory does not grow. gVisor (a Small computer) has no such page and no
 * pagemap: a read there gives the page real memory. V8 reserves 512 MB of code
 * space for each isolate and uses a few, so reading everything took 1.6 GB of
 * a 4 GB computer after each wake, and the memory guard then killed the
 * agents (2026-12-23). With no pagemap, only a mapping at least half in memory
 * (`Rss` in `/proc/self/smaps`) is read.
 * Code is left out: read in, the executable's pages added 64 MB to the RSS for
 * little gain. A mapping that cannot be read is skipped.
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

/** Each readable anonymous mapping, with the bytes of it in memory (null in maps, which does not say). */
function anonymousMappings(file) {
  const found = [];
  let current = null;
  for (const line of fs.readFileSync(file, "utf8").split("\\n")) {
    const m = /^([0-9a-f]+)-([0-9a-f]+) (\\S{4}) \\S+ \\S+ \\S+\\s*(.*)$/.exec(line);
    if (!m) {
      const rss = current && /^Rss:\\s+(\\d+) kB/.exec(line);
      if (rss) current.resident = Number(rss[1]) * 1024;
      continue;
    }
    current = null;
    if (m[3][0] !== "r" || m[3][3] !== "p") continue;
    if (m[4] !== "" && m[4] !== "[heap]" && m[4] !== "[stack]") continue;
    current = { start: parseInt(m[1], 16), end: parseInt(m[2], 16), resident: null };
    found.push(current);
  }
  return found;
}

/** The kernel's page size: /proc/self/pagemap holds one 8-byte entry per page. */
function pageSize() {
  let fd = -1;
  try {
    fd = fs.openSync("/proc/self/smaps", "r");
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    const m = /KernelPageSize:\\s+(\\d+) kB/.exec(head.toString("utf8", 0, n));
    return m ? Number(m[1]) * 1024 : 4096;
  } catch {
    return 4096;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readIn(jumpedMs) {
  const startedAt = performance.now();
  let fd = -1;
  let mapFd = -1;
  let bytes = 0;
  let swapped = 0;
  let skipped = 0;
  let pagemapMisses = 0;
  let failed = 0;
  try {
    fd = fs.openSync("/proc/self/mem", "r");
    // A page in swap would be read back into memory: it stays in swap.
    try { mapFd = fs.openSync("/proc/self/pagemap", "r"); } catch {}
    const page = pageSize();
    const scratch = Buffer.allocUnsafe(chunkBytes);
    const entries = Buffer.allocUnsafe(Math.ceil(chunkBytes / page) * 8);
    const read = (at, length) => {
      try {
        bytes += fs.readSync(fd, scratch, 0, length, at);
      } catch {
        failed += 1;
      }
    };
    // No pagemap: a read gives a page never used real memory, so a mapping mostly out of memory is left out.
    for (const { start, end, resident } of anonymousMappings(mapFd >= 0 ? "/proc/self/maps" : "/proc/self/smaps")) {
      if (mapFd < 0 && (resident === null || resident * 2 < end - start)) {
        skipped += end - start;
        continue;
      }
      for (let at = start; at < end && bytes < maxBytes; at += chunkBytes) {
        const length = Math.min(chunkBytes, end - at);
        const pages = Math.ceil(length / page);
        let got = 0;
        if (mapFd >= 0) {
          try { got = fs.readSync(mapFd, entries, 0, pages * 8, (at / page) * 8); } catch {}
          if (got < pages * 8) pagemapMisses += 1;
        }
        if (got < pages * 8) {
          read(at, length);
          continue;
        }
        // Bit 62 of each little-endian entry: the page is in swap. Read the runs between.
        let run = -1;
        for (let i = 0; i <= pages; i += 1) {
          const inSwap = i < pages && (entries[i * 8 + 7] & 0x40) !== 0;
          if (i < pages && !inSwap) {
            if (run < 0) run = i;
            continue;
          }
          if (run >= 0) {
            const from = at + run * page;
            read(from, Math.min((i - run) * page, end - from));
            run = -1;
          }
          if (inSwap) swapped += page;
        }
      }
    }
  } catch (error) {
    parentPort.postMessage({ type: "failed", error: String((error && error.message) || error) });
    return;
  } finally {
    for (const open of [fd, mapFd]) {
      if (open >= 0) {
        try { fs.closeSync(open); } catch {}
      }
    }
  }
  parentPort.postMessage({
    type: "done",
    jumpedMs,
    ms: Math.round(performance.now() - startedAt),
    mb: Math.round(bytes / 1048576),
    swappedMb: Math.round(swapped / 1048576),
    skippedMb: Math.round(skipped / 1048576),
    pagemap: mapFd >= 0,
    // Chunks read whole because their pagemap read failed (swapped pages came back with them).
    pagemapMisses,
    failedReads: failed,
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
  readIn(Math.round(Math.max(jumped, late)));
  // The read-in's own time is not a sleep.
  anchor = { wall: Date.now(), mono: performance.now() };
}, tickMs);
`;

type ReadInMessage =
  | { type: "done"; jumpedMs: number; ms: number; mb: number; swappedMb: number; skippedMb: number; pagemap: boolean; pagemapMisses: number; failedReads: number }
  | { type: "failed"; error: string };

type Logger = {
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
};

export function startWakeMemoryReadIn(args: {
  logger: Logger;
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
    if (message.type === "failed") {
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
