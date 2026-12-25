import React, { Fragment, useEffect, useState, type ReactNode } from "react";
import { WorkerPoolContext } from "@pierre/diffs/react";
import {
  getOrCreateWorkerPoolSingleton,
  terminateWorkerPoolSingleton,
  type WorkerPoolManager,
} from "@pierre/diffs/worker";
import PierreDiffWorker from "@pierre/diffs/worker/worker.js?worker";
import { captureError } from "../../../shared/sentry/capture";
import { attachWorkerErrorHandlers, isOpaqueWorkerLoadError } from "../../lib/workerErrors";
import { isExpectedChunkReloadError } from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";

export const DIFF_THEMES = {
  dark: "pierre-dark",
  light: "pierre-light",
} as const;

export const DIFF_LINE_DIFF_TYPE = "word" as const;

const MAX_WORKER_POOL_SIZE = 2;
const TOTAL_AST_LRU_CACHE_SIZE = 100;
const IDLE_TEARDOWN_MS = 30_000;
const WORKER_INIT_TIMEOUT_MS = 10_000;

let activeViewers = 0;
let teardownTimer: ReturnType<typeof setTimeout> | null = null;
let initTimer: ReturnType<typeof setTimeout> | null = null;
let workerPoolDisabled = false;
let reportedWorkerInitFailure = false;
let activePoolInstance: WorkerPoolManager | undefined;
let activePoolReady = false;
const poolFailureListeners = new Set<() => void>();

function clearInitTimer(): void {
  if (initTimer !== null) {
    clearTimeout(initTimer);
    initTimer = null;
  }
}

function scheduleIdleTeardown(): void {
  if (workerPoolDisabled || !activePoolInstance || activeViewers > 0 || teardownTimer !== null) return;
  teardownTimer = setTimeout(() => {
    teardownTimer = null;
    if (activeViewers === 0) {
      clearInitTimer();
      activePoolInstance = undefined;
      activePoolReady = false;
      terminateWorkerPoolSingleton();
    }
  }, IDLE_TEARDOWN_MS);
}

function reportWorkerInitFailure(error: unknown): void {
  if (
    reportedWorkerInitFailure
    || (isWebClientMode() && isOpaqueWorkerLoadError(error))
    || isExpectedChunkReloadError(error)
  ) {
    return;
  }
  reportedWorkerInitFailure = true;
  captureError(error, {
    fingerprint: ["diff_viewer", "worker_pool", "init"],
    tags: { area: "diff_viewer", step: "worker_pool_init" },
    level: "warning",
    handled: true,
  });
}

function disableWorkerPool(error: unknown): void {
  if (workerPoolDisabled) return;
  workerPoolDisabled = true;
  activePoolInstance = undefined;
  activePoolReady = false;
  clearInitTimer();
  if (teardownTimer !== null) {
    clearTimeout(teardownTimer);
    teardownTimer = null;
  }
  reportWorkerInitFailure(error);
  terminateWorkerPoolSingleton();
  for (const notify of poolFailureListeners) {
    notify();
  }
}

function resolveWorkerPoolSize(): number {
  const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0;
  if (!Number.isFinite(cores) || cores <= 0) return MAX_WORKER_POOL_SIZE;
  return Math.max(1, Math.min(MAX_WORKER_POOL_SIZE, Math.floor(cores / 2)));
}

function createDiffWorker(): Worker {
  let worker: Worker;
  try {
    worker = new PierreDiffWorker();
  } catch (error) {
    disableWorkerPool(error);
    throw error;
  }
  return attachWorkerErrorHandlers(worker, "Diff highlighter worker", (error) => {
    disableWorkerPool(error);
  });
}

function acquireWorkerPool(): WorkerPoolManager | undefined {
  if (workerPoolDisabled || typeof window === "undefined" || typeof Worker === "undefined") {
    return undefined;
  }
  let pool: WorkerPoolManager;
  try {
    pool = getOrCreateWorkerPoolSingleton({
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
  } catch (error) {
    disableWorkerPool(error);
    return undefined;
  }
  if (pool !== activePoolInstance) {
    activePoolInstance = pool;
    activePoolReady = pool.isInitialized();
    if (!activePoolReady) {
      clearInitTimer();
      initTimer = setTimeout(() => {
        initTimer = null;
        if (activePoolInstance === pool && !activePoolReady) {
          disableWorkerPool(new Error("Diff highlighter worker pool timed out during initialization"));
        }
      }, WORKER_INIT_TIMEOUT_MS);
      void pool.initialize().then(
        () => {
          if (activePoolInstance !== pool) return;
          activePoolReady = true;
          clearInitTimer();
        },
        (error) => {
          if (activePoolInstance !== pool) return;
          disableWorkerPool(error);
        },
      );
    }
  }
  if (workerPoolDisabled) {
    return undefined;
  }
  // Keep an idle teardown armed until a viewer's effect actually commits, so
  // an aborted render (StrictMode, Suspense, or error boundary) never leaks workers.
  scheduleIdleTeardown();
  return pool;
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

/**
 * Lazy singleton `@pierre/diffs` worker pool provider.
 *
 * Workers spawn only when the first diff viewer mounts (zero startup cost) and
 * stay warm for 30 s after the last viewer unmounts so switching files or
 * expanding/collapsing PR files keeps Shiki grammars and the AST LRU cache hot.
 * If workers fail to initialize (sync error, async Worker error, or timeout),
 * mounted viewers fall back seamlessly to main-thread highlighting.
 */
export function AdeDiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  const [poolManager, setPoolManager] = useState<WorkerPoolManager | undefined>(() => acquireWorkerPool());

  useEffect(() => {
    if (!poolManager) return;
    if (workerPoolDisabled) {
      setPoolManager(undefined);
      return;
    }
    if (poolManager !== activePoolInstance) {
      const freshPool = acquireWorkerPool();
      if (freshPool !== poolManager) {
        setPoolManager(freshPool);
        return;
      }
    }
    const onPoolDisabled = () => setPoolManager(undefined);
    poolFailureListeners.add(onPoolDisabled);
    activeViewers += 1;
    if (teardownTimer !== null) {
      clearTimeout(teardownTimer);
      teardownTimer = null;
    }
    return () => {
      poolFailureListeners.delete(onPoolDisabled);
      activeViewers = Math.max(0, activeViewers - 1);
      scheduleIdleTeardown();
    };
  }, [poolManager]);

  return (
    <WorkerPoolContext.Provider value={poolManager}>
      <Fragment key={poolManager ? "worker" : "main"}>{children}</Fragment>
    </WorkerPoolContext.Provider>
  );
}
