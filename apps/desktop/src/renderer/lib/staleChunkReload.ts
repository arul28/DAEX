/**
 * A deploy replaces the web client's hashed chunks. A tab opened before it
 * still asks for the old names, and the next lazy screen fails with "Failed to
 * fetch dynamically imported module" (ADE-WEB-5). Reloading picks up the new
 * build, so the client reloads once instead of showing the crash screen.
 *
 * The loop guard is keyed per failing chunk URL (with a short global cap across
 * distinct chunks) so back-to-back deploys still reload cleanly while a truly
 * missing asset never loops forever. Falls back to `window.name` if
 * `sessionStorage` is blocked by browser privacy settings.
 * Web client only; the desktop loads its chunks from app.asar, which a running
 * app never swaps under itself.
 */

import { isWebClientMode } from "./webClientMode";

const RELOAD_GUARD_KEY = "ade:stale-chunk-reload-v2";
const WINDOW_NAME_PREFIX = "ade:stale-chunk:";
const RELOAD_GUARD_MS = 60_000;
/**
 * Wait long enough for Cloudflare Pages edge propagation to finish after a
 * freshly-reloaded tab still received the prior `index.html` (ADE-WEB-5 / 1T).
 */
export const STALE_CHUNK_DELAYED_RETRY_MS = 25_000;
/** Keep delayed-retry stamps past the retry itself + full guard window so retries never loop. */
const DELAYED_RETRY_GUARD_MS = RELOAD_GUARD_MS + STALE_CHUNK_DELAYED_RETRY_MS;
const MAX_RELOADS_PER_WINDOW = 3;
const MAX_DELAYED_RETRIES_PER_WINDOW = 1;
const MAX_TRACKED_CHUNKS = 16;

// The host's `/assets/*` worker answers a missing chunk with a 404. Before
// it, the host sent the app's index.html (the SPA fallback), and Safari failed
// on the MIME type, not the fetch (ADE-WEB-6); a browser can still hold that.
const CHUNK_LOAD_FAILURE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for|is not a valid JavaScript MIME type|Expected a JavaScript(?:-or-Wasm)? module script/i;

const CHUNK_URL_RE = /(?:https?:\/\/[^\s"'()]+|\/assets\/[^\s"'()]+)/i;

type ReloadGuardRecord = {
  chunks: Record<string, number>;
  delayed: Record<string, number>;
};

let reloading = false;
let resetTimer: ReturnType<typeof setTimeout> | null = null;
let delayedReloadTimer: ReturnType<typeof setTimeout> | null = null;
let offlineWatcher: (() => void) | null = null;
let onlineReloadWatcher: (() => void) | null = null;
let optionalImportSuppressDepth = 0;
const reloadingListeners = new Set<(reloading: boolean) => void>();

function setReloading(next: boolean): void {
  if (reloading === next) return;
  reloading = next;
  for (const listener of reloadingListeners) {
    try {
      listener(next);
    } catch {
      // Never let a boundary listener break reload state transitions.
    }
  }
}

/** True once `reloadForStaleChunk` has started (or scheduled) reloading the page for a stale chunk. */
export function isStaleChunkReloading(): boolean {
  return reloading;
}

/** Subscribe to automatic stale-chunk reload state changes (e.g. cancelled reload or offline abort). */
export function subscribeStaleChunkReloading(listener: (active: boolean) => void): () => void {
  reloadingListeners.add(listener);
  return () => {
    reloadingListeners.delete(listener);
  };
}

function clearPendingDelayedTimers(): void {
  if (delayedReloadTimer !== null) {
    clearTimeout(delayedReloadTimer);
    delayedReloadTimer = null;
  }
  if (offlineWatcher) {
    offlineWatcher();
    offlineWatcher = null;
  }
  if (onlineReloadWatcher) {
    onlineReloadWatcher();
    onlineReloadWatcher = null;
  }
}

/**
 * Cancel any pending delayed stale-chunk retry or offline-recovery reload
 * (for example when the boundary unmounts or the user leaves the broken screen).
 */
export function cancelPendingStaleChunkReload(): void {
  clearPendingDelayedTimers();
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  setReloading(false);
}

/**
 * Manual reload initiated by the user ("Reload now" / "Reload"). Clears any
 * pending delayed timer first so cancelling navigation via `beforeunload`
 * ("Stay") never triggers a surprise delayed reload afterwards.
 */
export function triggerManualChunkReload(): void {
  clearPendingDelayedTimers();
  armReloadLatchReset();
  setReloading(true);
  window.location.reload();
}

/**
 * Suppress `vite:preloadError` automatic reloads while an optional background
 * chunk (such as PostHog session replay or silent shell helpers) is being
 * dynamically imported. Uses a ref-counted flag rather than URL matching
 * because Safari omits the failing module URL from its error message.
 */
export async function withOptionalChunkImport<T>(load: () => Promise<T>): Promise<T> {
  optionalImportSuppressDepth += 1;
  try {
    return await load();
  } finally {
    optionalImportSuppressDepth = Math.max(0, optionalImportSuppressDepth - 1);
  }
}

/** A lazy screen's file failed to load: only a page reload fetches it again. */
export function isChunkLoadFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return CHUNK_LOAD_FAILURE.test(message);
}

/** True when a chunk failure is expected browser churn (reload underway or browser offline). */
export function isExpectedChunkReloadError(error: unknown): boolean {
  if (!isWebClientMode() || !isChunkLoadFailure(error)) return false;
  if (reloading) return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/** Stable key identifying the failing chunk URL (or normalized message) for per-chunk loop guards. */
export function chunkFailureKey(error: unknown): string {
  const message = (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim();
  const urlMatch = CHUNK_URL_RE.exec(message);
  if (urlMatch) return urlMatch[0]!.slice(0, 200);
  return message.slice(0, 160) || "unknown-chunk";
}

function keepFreshStamps(
  raw: unknown,
  now: number,
  windowMs: number,
): Record<string, number> {
  if (!raw || typeof raw !== "object") return {};
  const fresh: Record<string, number> = {};
  for (const [key, stamp] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof stamp === "number" && Number.isFinite(stamp) && now - stamp < windowMs) {
      fresh[key] = stamp;
    }
  }
  return fresh;
}

function trimStamps(entries: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(entries)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_TRACKED_CHUNKS),
  );
}

function parseGuardRecord(raw: string | null, now: number): ReloadGuardRecord {
  if (!raw) return { chunks: {}, delayed: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadGuardRecord> | null;
    if (!parsed || typeof parsed !== "object") return { chunks: {}, delayed: {} };
    return {
      chunks: keepFreshStamps(parsed.chunks, now, RELOAD_GUARD_MS),
      delayed: keepFreshStamps(parsed.delayed, now, DELAYED_RETRY_GUARD_MS),
    };
  } catch {
    return { chunks: {}, delayed: {} };
  }
}

function readWindowNameGuard(now: number): { record: ReloadGuardRecord; write: (next: ReloadGuardRecord) => boolean } | null {
  try {
    const currentName = window.name ?? "";
    if (currentName !== "" && !currentName.startsWith(WINDOW_NAME_PREFIX)) return null;
    const raw = currentName.startsWith(WINDOW_NAME_PREFIX)
      ? currentName.slice(WINDOW_NAME_PREFIX.length)
      : null;
    const record = parseGuardRecord(raw, now);
    return {
      record,
      write: (next) => {
        try {
          window.name = `${WINDOW_NAME_PREFIX}${JSON.stringify(next)}`;
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch {
    return null;
  }
}

function mergeStampMaps(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const merged: Record<string, number> = { ...a };
  for (const [key, stamp] of Object.entries(b)) {
    if (merged[key] === undefined || stamp > merged[key]!) {
      merged[key] = stamp;
    }
  }
  return merged;
}

function mergeGuardRecords(a: ReloadGuardRecord, b: ReloadGuardRecord): ReloadGuardRecord {
  return {
    chunks: mergeStampMaps(a.chunks, b.chunks),
    delayed: mergeStampMaps(a.delayed, b.delayed),
  };
}

function readGuardRecord(now: number): { record: ReloadGuardRecord; write: (next: ReloadGuardRecord) => boolean } | null {
  const windowNameGuard = readWindowNameGuard(now);
  let storage: Storage | null = null;
  let storageRecord: ReloadGuardRecord = { chunks: {}, delayed: {} };
  try {
    storage = window.sessionStorage;
    storageRecord = parseGuardRecord(storage.getItem(RELOAD_GUARD_KEY), now);
  } catch {
    storage = null;
  }
  if (!storage && !windowNameGuard) return null;
  // Always merge `window.name` with `sessionStorage` so a previous reload that
  // fell back to `window.name` (e.g. `sessionStorage.setItem` threw
  // `QuotaExceededError` while `getItem` succeeded) is still honored after reload.
  const record = windowNameGuard ? mergeGuardRecords(storageRecord, windowNameGuard.record) : storageRecord;
  return {
    record,
    write: (next) => {
      if (storage) {
        try {
          storage.setItem(RELOAD_GUARD_KEY, JSON.stringify(next));
          try {
            if ((window.name ?? "").startsWith(WINDOW_NAME_PREFIX)) window.name = "";
          } catch {
            // Ignore if `window.name` cannot be cleared.
          }
          return true;
        } catch {
          // `QuotaExceededError` or private-mode write block: fall back to `window.name`.
        }
      }
      return windowNameGuard?.write(next) ?? false;
    },
  };
}

function armReloadLatchReset(): void {
  if (resetTimer !== null) clearTimeout(resetTimer);
  // If the user cancels navigation via `beforeunload` ("Stay"), clear the latch
  // after a short window and notify boundaries so they leave "Updating…".
  resetTimer = setTimeout(() => {
    resetTimer = null;
    setReloading(false);
  }, 5_000);
  (resetTimer as { unref?: () => void }).unref?.();
}

function waitForOnlineThenReload(): void {
  if (onlineReloadWatcher) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const onOnline = () => {
    clearPendingDelayedTimers();
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    setReloading(true);
    armReloadLatchReset();
    window.location.reload();
  };
  window.addEventListener("online", onOnline);
  onlineReloadWatcher = () => {
    window.removeEventListener?.("online", onOnline);
  };
}

/**
 * Reload for a failed chunk when the guard allows (web client only). True when
 * an immediate or single delayed retry reload is under way for this kind of
 * failure, so the caller can keep "Updating DAEX…" up and skip its crash report.
 *
 * Delayed retries (`allowDelayed: true`) are opt-in for callers that show an
 * explicit "Updating DAEX…" screen (`RendererErrorBoundary`, `PageErrorBoundary`,
 * `WebClientBoot`) so background imports (`vite:preloadError`) never reload a
 * working tab 25 s later without warning.
 */
export function reloadForStaleChunk(
  error: unknown,
  options: { allowDelayed?: boolean } = {},
): boolean {
  if (!isWebClientMode()) return false;
  if (reloading) return isChunkLoadFailure(error);
  if (!isChunkLoadFailure(error)) return false;
  // Never wipe an offline tab onto the browser's offline page.
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

  const now = Date.now();
  const guard = readGuardRecord(now);
  if (!guard) return false;
  const key = chunkFailureKey(error);
  const existing = guard.record.chunks[key];
  const existingDelayed = guard.record.delayed[key];
  const recentCount = Object.keys(guard.record.chunks).length;
  const recentDelayedCount = Object.keys(guard.record.delayed).length;

  // Immediate reload on first miss within the guard window (unless this chunk
  // already exhausted a delayed retry in the current propagation window).
  if (existing === undefined && existingDelayed === undefined && recentCount < MAX_RELOADS_PER_WINDOW) {
    const nextChunks = trimStamps({ ...guard.record.chunks, [key]: now });
    if (!guard.write({ chunks: nextChunks, delayed: guard.record.delayed })) return false;
    clearPendingDelayedTimers();
    setReloading(true);
    armReloadLatchReset();
    window.location.reload();
    return true;
  }

  // Guarded reload failure (e.g. tab reloaded a few seconds after Pages upload
  // before the edge served the new index.html): keep "Updating DAEX…" up and
  // retry once after ~25 s, strictly capped so a broken asset never loops.
  if (
    options.allowDelayed === true
    && existingDelayed === undefined
    && recentDelayedCount < MAX_DELAYED_RETRIES_PER_WINDOW
  ) {
    const nextDelayed = trimStamps({ ...guard.record.delayed, [key]: now });
    if (!guard.write({ chunks: guard.record.chunks, delayed: nextDelayed })) return false;
    clearPendingDelayedTimers();
    setReloading(true);

    const handleOfflineBeforeRetry = () => {
      clearPendingDelayedTimers();
      setReloading(false);
      waitForOnlineThenReload();
    };
    if (typeof window.addEventListener === "function") {
      window.addEventListener("offline", handleOfflineBeforeRetry);
      offlineWatcher = () => {
        window.removeEventListener?.("offline", handleOfflineBeforeRetry);
      };
    }

    delayedReloadTimer = setTimeout(() => {
      delayedReloadTimer = null;
      if (offlineWatcher) {
        offlineWatcher();
        offlineWatcher = null;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setReloading(false);
        waitForOnlineThenReload();
        return;
      }
      armReloadLatchReset();
      window.location.reload();
    }, STALE_CHUNK_DELAYED_RETRY_MS);
    (delayedReloadTimer as { unref?: () => void }).unref?.();
    return true;
  }

  return false;
}

/** Test-only reset for unit tests. */
export function resetStaleChunkReloadForTest(): void {
  clearPendingDelayedTimers();
  reloading = false;
  optionalImportSuppressDepth = 0;
  reloadingListeners.clear();
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

/**
 * Vite's dynamic-import helper raises `vite:preloadError` for a failed chunk
 * or preload. The event is not cancelled: the import still rejects, and the
 * error boundary skips its report while the reload is pending.
 */
export function installStaleChunkReload(): void {
  window.addEventListener("vite:preloadError", (event) => {
    if (optionalImportSuppressDepth > 0) return;
    reloadForStaleChunk((event as Event & { payload?: unknown }).payload);
  });
}
