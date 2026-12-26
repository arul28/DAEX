import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import react from "@vitejs/plugin-react";
import type { Plugin, PluginOption, Rolldown } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, "vite.reactCompilerWorker.mjs");

/** Directories that never contain React components or hooks. */
const NON_REACT_EXCLUDE = [
  /[/\\]node_modules[/\\]/,
  /[/\\]apps[/\\]desktop[/\\]src[/\\]shared[/\\]/,
  /[/\\]apps[/\\]ade-cli[/\\]/,
  /[/\\]apps[/\\]account-directory[/\\]/,
  /[/\\]packages[/\\]/,
];

const HOOK_OR_REACT_RE = /\buse[A-Z]|["']react(?:\/|["'])/;

// The worker runs Babel with no project config and no cross-file analysis.
// Reuse only its per-file result. Vite still resolves imports, transforms the
// rest of the module, builds chunks and validates the whole bundle normally.
function compilerCache(file: string, root: string) {
  const namespace = createHash("sha256")
    .update(fs.readFileSync(WORKER_SCRIPT))
    .update(fs.readFileSync(path.join(__dirname, "vite.reactCompiler.ts")))
    .update(fs.readFileSync(path.join(__dirname, "package-lock.json")))
    .update(JSON.stringify([root, process.version, process.platform, process.arch, process.env.NODE_ENV, process.env.BABEL_ENV]));
  const entries = new Map<string, string>();
  let cached = new Map<string, string>();
  let hits = 0;
  try {
    const snapshot = fs.readFileSync(file, "utf8");
    const separator = snapshot.indexOf("\n");
    const payload = snapshot.slice(separator + 1);
    if (separator > 0 && createHash("sha256").update(payload).digest("hex") === snapshot.slice(0, separator)) {
      cached = new Map(JSON.parse(payload));
    }
  } catch {
    // A missing or partial download is just a cold build.
  }
  return {
    key(code: string, id: string) {
      return namespace.copy().update(JSON.stringify(id)).update(code).digest("hex");
    },
    get(key: string) {
      const code = cached.get(key);
      if (typeof code !== "string") return undefined;
      hits++;
      entries.set(key, code);
      return code;
    },
    finish() {
      console.log(`[react-compiler] Reused ${hits} of ${entries.size} transforms`);
      if (process.env.ADE_CI_REACT_CACHE_WRITE !== "1") return;
      try {
        const payload = JSON.stringify([...entries]);
        fs.writeFileSync(file, createHash("sha256").update(payload).digest("hex") + "\n" + payload);
      } catch {
        console.warn("[react-compiler] Cannot save compiler cache");
      }
    },
    entries,
  };
}

type PendingJob = {
  cacheKey?: string;
  resolve: (value: { code: string; map: Rolldown.SourceMapInput } | null) => void;
  reject: (reason: unknown) => void;
};

type WorkerSlot = {
  worker: Worker;
  inflight: number;
};

function parallelReactCompilerPlugin(): Plugin {
  let projectRoot = process.cwd();
  let sourceMaps = false;
  let slots: WorkerSlot[] = [];
  let nextId = 1;
  const pending = new Map<number, PendingJob>();
  let cache: ReturnType<typeof compilerCache> | undefined;

  const ensurePool = () => {
    if (slots.length > 0) return;
    const parallelism = typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
    const workerCount = Math.max(1, Math.min(parallelism, 6));
    for (let i = 0; i < workerCount; i += 1) {
      const worker = new Worker(WORKER_SCRIPT);
      worker.unref();
      const slot: WorkerSlot = { worker, inflight: 0 };
      worker.on("message", (msg: { id: number; code?: string | null; map?: Rolldown.SourceMapInput; error?: { message: string; stack?: string } }) => {
        slot.inflight = Math.max(0, slot.inflight - 1);
        const job = pending.get(msg.id);
        if (!job) return;
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message);
          if (msg.error.stack) err.stack = msg.error.stack;
          job.reject(err);
        } else if (typeof msg.code === "string") {
          if (job.cacheKey) cache?.entries.set(job.cacheKey, msg.code);
          job.resolve({ code: msg.code, map: msg.map ?? null });
        } else {
          job.resolve(null);
        }
      });
      worker.on("error", (err) => {
        for (const [jobId, job] of pending) {
          pending.delete(jobId);
          job.reject(err);
        }
      });
      slots.push(slot);
    }
  };

  const shutdownPool = async () => {
    const active = slots;
    slots = [];
    await Promise.all(active.map((slot) => slot.worker.terminate().catch(() => undefined)));
  };

  return {
    name: "ade-react-compiler-pool",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      projectRoot = config.root;
      sourceMaps = Boolean(config.build.sourcemap);
      const file = process.env.ADE_CI_REACT_CACHE;
      if (file && !sourceMaps) cache = compilerCache(file, projectRoot);
    },
    transform: {
      filter: {
        id: {
          include: [/\.[tj]sx?(?:\?.*)?$/],
          exclude: NON_REACT_EXCLUDE,
        },
      },
      handler(code, id) {
        const [filepath] = id.split("?");
        const isJsx = filepath.endsWith(".tsx") || filepath.endsWith(".jsx");
        const isTs = filepath.endsWith(".ts") || filepath.endsWith(".tsx");
        // Pure non-React `.ts` modules without JSX, a `"react"` import, or any
        // `useX` hook reference are never transformed by react-compiler; skip
        // Babel so Rolldown's Rust Oxc strips types directly.
        if (!isJsx && !HOOK_OR_REACT_RE.test(code)) {
          return null;
        }
        const cacheKey = cache?.key(code, id);
        const compiled = cacheKey && cache?.get(cacheKey);
        if (compiled !== undefined) return { code: compiled, map: null };
        ensurePool();
        let chosen = slots[0]!;
        for (let i = 1; i < slots.length; i += 1) {
          if (slots[i]!.inflight < chosen.inflight) chosen = slots[i]!;
        }
        const jobId = nextId++;
        chosen.inflight += 1;
        return new Promise((resolve, reject) => {
          pending.set(jobId, { resolve, reject, cacheKey });
          chosen.worker.postMessage({
            id: jobId,
            code,
            filename: id,
            filepath,
            isTs,
            isJsx,
            sourceMaps,
            root: projectRoot,
          });
        });
      },
    },
    async buildEnd(error) {
      await shutdownPool();
      if (!error) cache?.finish();
    },
    async closeBundle() {
      await shutdownPool();
    },
  };
}

/**
 * React plugin configured with React Compiler (`target: "18"`).
 *
 * In dev (`serve`), delegates directly to `@vitejs/plugin-react` for Fast
 * Refresh and optimizeDeps. In production builds (`build`), runs React
 * Compiler across a `worker_threads` pool while skipping non-React `.ts` files
 * and avoiding unused Babel source-map generation when `build.sourcemap` is off.
 */
export function adeReactPlugins(command: "build" | "serve"): PluginOption[] {
  if (command === "serve") {
    return [
      react({
        exclude: NON_REACT_EXCLUDE,
        babel: {
          plugins: [["babel-plugin-react-compiler", { target: "18" }]],
        },
      }),
    ];
  }
  return [
    react({ exclude: NON_REACT_EXCLUDE }),
    parallelReactCompilerPlugin(),
  ];
}
