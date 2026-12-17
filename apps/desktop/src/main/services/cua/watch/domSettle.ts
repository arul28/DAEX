/**
 * Event-driven DOM settle & mutation watch for CDP-backed surfaces
 * (Built-in Browser and App Control).
 *
 * Combines an in-page `MutationObserver`, `requestAnimationFrame`, and an
 * idempotent `fetch`/`XMLHttpRequest` in-flight tracker with optional
 * host-side network-activity hooks so `settle` returns the exact millisecond
 * dynamic/SPA content stabilizes — with bounded quiet window, max timeout, and
 * structured telemetry.
 *
 * Security invariant: no untrusted agent string is ever interpolated into page
 * JavaScript. Only clamped numeric and boolean constants are embedded.
 */

export const DEFAULT_DOM_SETTLE_QUIET_MS = 120;
export const MIN_DOM_SETTLE_QUIET_MS = 16;
export const MAX_DOM_SETTLE_QUIET_MS = 5_000;

export const DEFAULT_DOM_SETTLE_TIMEOUT_MS = 5_000;
export const MIN_DOM_SETTLE_TIMEOUT_MS = 50;
export const MAX_DOM_SETTLE_TIMEOUT_MS = 30_000;

export const POST_ACTION_SETTLE_FAST_QUIET_MS = 12;
export const POST_ACTION_SETTLE_ACTIVE_QUIET_MS = 40;
export const POST_ACTION_SETTLE_TIMEOUT_MS = 500;

export type DomSettleReason = "quiet" | "timeout" | "navigation" | "context_destroyed";

export type DomSettleOptions = {
  /** Quiet duration required after last DOM mutation / network completion. Defaults to 120ms. */
  quietMs?: number | null;
  /** Maximum time to wait before returning `{ settled: false, reason: "timeout" }`. Defaults to 5000ms. */
  timeoutMs?: number | null;
  /** When true, only wait on DOM mutations + rAF, ignoring pending fetch/XHR requests. */
  ignoreNetwork?: boolean | null;
  /** Optional host-side signal that network requests or document loads are still in flight. */
  isHostBusy?: () => boolean;
};

export type DomSettleResult = {
  settled: boolean;
  reason: DomSettleReason;
  elapsedMs: number;
  quietMs: number;
  mutationCount: number;
  pendingNetworkCount: number;
  framesPainted: number;
};

type Evaluate = (source: string) => Promise<unknown>;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.max(min, Math.min(max, raw));
}

export function normalizeDomSettleQuietMs(value: unknown): number {
  return clampInt(value, DEFAULT_DOM_SETTLE_QUIET_MS, MIN_DOM_SETTLE_QUIET_MS, MAX_DOM_SETTLE_QUIET_MS);
}

export function normalizeDomSettleTimeoutMs(value: unknown): number {
  return clampInt(value, DEFAULT_DOM_SETTLE_TIMEOUT_MS, MIN_DOM_SETTLE_TIMEOUT_MS, MAX_DOM_SETTLE_TIMEOUT_MS);
}

/**
 * Idempotent in-page `fetch`/`XMLHttpRequest` in-flight activity tracker.
 *
 * Stored under a global Symbol so it installs at most once per document and
 * never double-wraps `fetch` or `XMLHttpRequest.prototype.send`. Never captures
 * URLs, headers, or bodies — only request count and timestamps, with a 30s
 * orphan expiry so hung streams never wedge settle forever.
 */
export const INSTALL_IN_PAGE_NETWORK_TRACKER_SNIPPET = String.raw`(() => {
  const sym = Symbol.for("__adeCuaNetTrackerV1");
  const existing = window[sym];
  if (existing && typeof existing.pendingCount === "function") return existing;
  const active = new Map();
  let nextId = 1;
  let lastActivityAt = performance.now();
  const ORPHAN_MS = 30000;
  const prune = () => {
    const now = performance.now();
    for (const [id, started] of active) {
      if (now - started > ORPHAN_MS) active.delete(id);
    }
  };
  const listeners = new Set();
  const notify = () => {
    lastActivityAt = performance.now();
    for (const fn of listeners) {
      try { fn(); } catch {}
    }
  };
  const begin = () => {
    prune();
    const id = nextId++;
    active.set(id, performance.now());
    notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active.delete(id);
      notify();
    };
  };
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    try {
      window.fetch = function(...args) {
        const end = begin();
        try {
          const promise = origFetch.apply(this, args);
          if (promise && typeof promise.then === "function") {
            promise.then(end, end);
          } else {
            end();
          }
          return promise;
        } catch (err) {
          end();
          throw err;
        }
      };
    } catch {}
  }
  if (typeof XMLHttpRequest === "function" && XMLHttpRequest.prototype && typeof XMLHttpRequest.prototype.send === "function") {
    const origSend = XMLHttpRequest.prototype.send;
    try {
      XMLHttpRequest.prototype.send = function(...args) {
        const end = begin();
        const finish = () => {
          this.removeEventListener("loadend", finish);
          this.removeEventListener("abort", finish);
          this.removeEventListener("error", finish);
          end();
        };
        this.addEventListener("loadend", finish, { once: true });
        this.addEventListener("abort", finish, { once: true });
        this.addEventListener("error", finish, { once: true });
        try {
          return origSend.apply(this, args);
        } catch (err) {
          finish();
          throw err;
        }
      };
    } catch {}
  }
  const tracker = {
    pendingCount: () => { prune(); return active.size; },
    lastActivityAt: () => lastActivityAt,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  try {
    Object.defineProperty(window, sym, { value: tracker, configurable: false, enumerable: false, writable: false });
  } catch {
    window[sym] = tracker;
  }
  return tracker;
})()`;

/**
 * Build a self-contained in-page settle expression with clamped numeric/boolean
 * parameters only.
 *
 * When `fastPostAction` is true (used after clicks/fills):
 * - If zero significant DOM mutations occur and zero fetch/XHR requests are in
 *   flight when the first painted animation frame lands (or `quietMs` elapses
 *   while hidden), resolve immediately instead of sleeping a full 40ms.
 * - If any mutation or network activity is observed, wait for `activeQuietMs`
 *   of quiet + paint, bounded by `timeoutMs`.
 */
export function buildDomSettleExpression(params: {
  quietMs: number;
  timeoutMs: number;
  ignoreNetwork: boolean;
  fastPostAction?: boolean;
  activeQuietMs?: number;
}): string {
  const quietMs = clampInt(params.quietMs, DEFAULT_DOM_SETTLE_QUIET_MS, 8, MAX_DOM_SETTLE_QUIET_MS);
  const activeQuietMs = clampInt(params.activeQuietMs ?? quietMs, quietMs, quietMs, MAX_DOM_SETTLE_QUIET_MS);
  const timeoutMs = clampInt(params.timeoutMs, DEFAULT_DOM_SETTLE_TIMEOUT_MS, 16, MAX_DOM_SETTLE_TIMEOUT_MS);
  const ignoreNetwork = params.ignoreNetwork === true;
  const fastPostAction = params.fastPostAction === true;

  return `new Promise((resolve) => {
  const startedAt = performance.now();
  const baseQuietMs = ${quietMs};
  const activeQuietMs = ${activeQuietMs};
  const maxTimeoutMs = ${timeoutMs};
  const ignoreNetwork = ${ignoreNetwork ? "true" : "false"};
  const fastPostAction = ${fastPostAction ? "true" : "false"};
  const tracker = ${INSTALL_IN_PAGE_NETWORK_TRACKER_SNIPPET};
  let mutationCount = 0;
  let framesPainted = 0;
  let quietTimer = null;
  let frameId = null;
  let painted = false;
  let elapsed = false;
  let sawActivity = false;
  let done = false;
  const pendingCount = () => (ignoreNetwork ? 0 : tracker.pendingCount());
  const finish = (reason) => {
    if (done) return;
    done = true;
    observer.disconnect();
    unsubscribeNet();
    window.removeEventListener("pagehide", onNav);
    window.removeEventListener("beforeunload", onNav);
    if (quietTimer != null) clearTimeout(quietTimer);
    clearTimeout(deadline);
    if (frameId != null) cancelAnimationFrame(frameId);
    resolve({
      settled: reason === "quiet",
      reason,
      elapsedMs: Math.max(0, Math.round((performance.now() - startedAt) * 10) / 10),
      quietMs: sawActivity ? activeQuietMs : baseQuietMs,
      mutationCount,
      pendingNetworkCount: pendingCount(),
      framesPainted,
    });
  };
  const onNav = () => finish("navigation");
  const canSettleNow = () => pendingCount() === 0 && (document.readyState === "complete" || document.readyState === "interactive");
  const maybeFinish = () => {
    if (done) return;
    if (!canSettleNow()) return;
    if (fastPostAction && !sawActivity && painted) {
      finish("quiet");
      return;
    }
    if (elapsed) {
      finish("quiet");
    }
  };
  const arm = () => {
    if (done) return;
    if (quietTimer != null) clearTimeout(quietTimer);
    if (frameId != null) cancelAnimationFrame(frameId);
    painted = false;
    elapsed = false;
    const waitMs = sawActivity ? activeQuietMs : baseQuietMs;
    if (!document.hidden && typeof requestAnimationFrame === "function") {
      frameId = requestAnimationFrame(() => {
        frameId = null;
        framesPainted += 1;
        painted = true;
        maybeFinish();
      });
    } else {
      painted = true;
    }
    quietTimer = setTimeout(() => {
      quietTimer = null;
      elapsed = true;
      maybeFinish();
    }, waitMs);
  };
  const onActivity = () => {
    sawActivity = true;
    arm();
  };
  const observer = new MutationObserver((records) => {
    let significant = false;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (record.type !== "attributes") {
        significant = true;
        break;
      }
      const node = record.target;
      if (node && node.nodeType === 1) {
        if (typeof node.matches === "function" && node.matches("dialog,[role=dialog],[role=alert],[role=alertdialog],[aria-modal=true]")) {
          significant = true;
          break;
        }
        if (typeof node.getBoundingClientRect === "function") {
          const box = node.getBoundingClientRect();
          if (box.width > 32 || box.height > 32) {
            significant = true;
            break;
          }
        }
      }
    }
    if (significant) {
      mutationCount += records.length;
      onActivity();
    }
  });
  const unsubscribeNet = ignoreNetwork ? () => {} : tracker.subscribe(() => {
    onActivity();
  });
  window.addEventListener("pagehide", onNav, { once: true });
  window.addEventListener("beforeunload", onNav, { once: true });
  const deadline = setTimeout(() => finish("timeout"), maxTimeoutMs);
  observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
  if (pendingCount() > 0) sawActivity = true;
  arm();
})`;
}

export const POST_ACTION_QUIET_WINDOW = buildDomSettleExpression({
  quietMs: POST_ACTION_SETTLE_FAST_QUIET_MS,
  activeQuietMs: POST_ACTION_SETTLE_ACTIVE_QUIET_MS,
  timeoutMs: POST_ACTION_SETTLE_TIMEOUT_MS,
  ignoreNetwork: false,
  fastPostAction: true,
});

function parseDomSettleResult(value: unknown, fallbackQuietMs: number, fallbackElapsedMs: number): DomSettleResult {
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const reason = rec.reason === "quiet" || rec.reason === "timeout" || rec.reason === "navigation" || rec.reason === "context_destroyed"
      ? rec.reason
      : "quiet";
    return {
      settled: rec.settled === true,
      reason,
      elapsedMs: typeof rec.elapsedMs === "number" && Number.isFinite(rec.elapsedMs) ? rec.elapsedMs : fallbackElapsedMs,
      quietMs: typeof rec.quietMs === "number" && Number.isFinite(rec.quietMs) ? rec.quietMs : fallbackQuietMs,
      mutationCount: typeof rec.mutationCount === "number" && Number.isFinite(rec.mutationCount) ? rec.mutationCount : 0,
      pendingNetworkCount: typeof rec.pendingNetworkCount === "number" && Number.isFinite(rec.pendingNetworkCount) ? rec.pendingNetworkCount : 0,
      framesPainted: typeof rec.framesPainted === "number" && Number.isFinite(rec.framesPainted) ? rec.framesPainted : 0,
    };
  }
  return {
    settled: true,
    reason: "quiet",
    elapsedMs: fallbackElapsedMs,
    quietMs: fallbackQuietMs,
    mutationCount: 0,
    pendingNetworkCount: 0,
    framesPainted: 0,
  };
}

/**
 * Wait for a CDP-backed document to stabilize using in-page MutationObserver +
 * requestAnimationFrame + pending fetch/XHR tracking, plus optional host-side
 * network activity checks.
 */
export async function settleDomPage(
  evaluate: Evaluate,
  options: DomSettleOptions = {},
): Promise<DomSettleResult> {
  const quietMs = normalizeDomSettleQuietMs(options.quietMs);
  const timeoutMs = normalizeDomSettleTimeoutMs(options.timeoutMs);
  const ignoreNetwork = options.ignoreNetwork === true;
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  let totalMutations = 0;
  let totalFrames = 0;
  let lastPendingNetwork = 0;

  while (true) {
    const remainingMs = Math.max(16, Math.round(deadline - performance.now()));
    const expression = buildDomSettleExpression({
      quietMs: Math.min(quietMs, remainingMs),
      timeoutMs: remainingMs,
      ignoreNetwork,
    });
    let hostTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOutOnHost = false;
    let raw: unknown;
    try {
      raw = await Promise.race([
        evaluate(expression),
        new Promise<null>((resolve) => {
          hostTimer = setTimeout(() => {
            timedOutOnHost = true;
            resolve(null);
          }, remainingMs + 50);
        }),
      ]);
    } catch {
      return {
        settled: false,
        reason: "context_destroyed",
        elapsedMs: Math.round((performance.now() - startedAt) * 10) / 10,
        quietMs,
        mutationCount: totalMutations,
        pendingNetworkCount: lastPendingNetwork,
        framesPainted: totalFrames,
      };
    } finally {
      clearTimeout(hostTimer);
    }

    const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;
    if (timedOutOnHost) {
      return {
        settled: false,
        reason: "timeout",
        elapsedMs,
        quietMs,
        mutationCount: totalMutations,
        pendingNetworkCount: lastPendingNetwork,
        framesPainted: totalFrames,
      };
    }

    const parsed = parseDomSettleResult(raw, quietMs, elapsedMs);
    totalMutations += parsed.mutationCount;
    totalFrames += parsed.framesPainted;
    lastPendingNetwork = parsed.pendingNetworkCount;

    if (parsed.reason === "navigation") {
      return {
        ...parsed,
        settled: false,
        elapsedMs,
        mutationCount: totalMutations,
        framesPainted: totalFrames,
      };
    }

    // If the host knows a network request or navigation is still in flight
    // (for example one started before the in-page tracker was installed), keep
    // waiting until both host and page are quiet or the timeout expires.
    if (!ignoreNetwork && options.isHostBusy?.() && performance.now() < deadline) {
      const pauseMs = Math.min(Math.max(16, Math.floor(quietMs / 2)), Math.max(1, Math.round(deadline - performance.now())));
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
      continue;
    }

    return {
      settled: parsed.settled && (ignoreNetwork || !options.isHostBusy?.()),
      reason: parsed.settled && (ignoreNetwork || !options.isHostBusy?.()) ? "quiet" : "timeout",
      elapsedMs,
      quietMs,
      mutationCount: totalMutations,
      pendingNetworkCount: !ignoreNetwork && options.isHostBusy?.() ? Math.max(1, lastPendingNetwork) : lastPendingNetwork,
      framesPainted: totalFrames,
    };
  }
}
