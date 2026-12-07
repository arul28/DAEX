import React, { useEffect, useState, type ReactNode } from "react";
import { WorkerPoolContext } from "@pierre/diffs/react";
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
} from "@pierre/diffs/worker";
import PierreDiffWorker from "@pierre/diffs/worker/worker.js?worker";
import { captureError } from "../../../shared/sentry/capture";

export const DIFF_THEMES = {
  dark: "pierre-dark",
  light: "pierre-light",
} as const;

export const DIFF_LINE_DIFF_TYPE = "word" as const;

const MAX_WORKER_POOL_SIZE = 2;
const TOTAL_AST_LRU_CACHE_SIZE = 100;
const IDLE_TEARDOWN_MS = 30_000;

let activeViewers = 0;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
let reportedWorkerInitFailure = false;

function reportWorkerInitFailure(error: unknown): void {
  if (reportedWorkerInitFailure) return;
  reportedWorkerInitFailure = true;
  captureError(error, {
    fingerprint: ["diff_viewer", "worker_pool", "init"],
    tags: { area: "diff_viewer", step: "worker_pool_init" },
    level: "warning",
    handled: true,
  });
}

function resolveWorkerPoolSize(): number {
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0;
  if (!Number.isFinite(cores) || cores <= 0) return MAX_WORKER_POOL_SIZE;
  return Math.max(1, Math.min(MAX_WORKER_POOL_SIZE, Math.floor(cores / 2)));
}

function createDiffWorker(): Worker {
  try {
    return new PierreDiffWorker();
  } catch (error) {
    reportWorkerInitFailure(error);
    throw error;
  }
}

function acquireWorkerPool(): WorkerPoolManager | undefined {
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    return undefined;
  }
  if (teardownTimer !== null) {
    clearTimeout(teardownTimer);
    teardownTimer = null;
  }
  return getOrCreateWorkerPoolSingleton({
    poolOptions: {
      workerFactory: createDiffWorker,
      poolSize: resolveWorkerPoolSize(),
      totalASTLRUCacheSize: TOTAL_AST_LRU_CACHE_SIZE,
    },
    highlighterOptions: {
      theme: DIFF_THEMES,
      lineDiffType: DIFF_LINE_DIFF_TYPE,
      preferredHighlighter: "shiki-js",
    },
  });
}

/**
 * Fast deterministic 64-bit content hash (two independent 32-bit mixing lanes)
 * prefixed with exact string length. Runs in <1 ms on large files and prevents
 * same-length edits from colliding in Pierre's AST LRU cache.
 */
export function hashDiffContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function makeDiffCacheKey(path: string, suffix: string, contents: string): string {
  return `${path}:${suffix}:${hashDiffContent(contents)}`;
}

/**
 * Lazy singleton `@pierre/diffs` worker pool provider.
 *
 * Workers spawn only when the first diff viewer mounts (zero startup cost) and
 * stay warm for 30 s after the last viewer unmounts so switching files or
 * expanding/collapsing PR files keeps Shiki grammars and the AST LRU cache hot.
 */
export function AdeDiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  const [poolManager] = useState<WorkerPoolManager | undefined>(() => acquireWorkerPool());

  useEffect(() => {
    if (!poolManager) return;
    activeViewers += 1;
    if (teardownTimer !== null) {
      clearTimeout(teardownTimer);
      teardownTimer = null;
    }
    return () => {
      activeViewers = Math.max(0, activeViewers - 1);
      if (activeViewers === 0 && teardownTimer === null) {
        teardownTimer = setTimeout(() => {
          teardownTimer = null;
          if (activeViewers === 0) {
            terminateWorkerPoolSingleton();
          }
        }, IDLE_TEARDOWN_MS);
      }
    };
  }, [poolManager]);

  return (
    <WorkerPoolContext.Provider value={poolManager}>
      {children}
    </WorkerPoolContext.Provider>
  );
}
