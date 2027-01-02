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
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Failed to load module script|Unable to preload CSS for|is not a valid JavaScript MIME type|Expected a JavaScript(?:-or-Wasm)? module script|Loading (?:CSS )?chunk [\w-]+ failed/i;

const CSS_PRELOAD_FAILURE = /Unable to preload CSS for/i;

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
let recordedCssPreloadFailure: Error | null = null;
let preloadErrorListener: ((event: Event) => void) | null = null;
const reloadingListeners = new Set<(reloading: boolean) => void>();

/** First Vite CSS preload failure recorded on this document, if any. */
export function getRecordedCssPreloadFailure(): Error | null {
  return recordedCssPreloadFailure;
}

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
 * Semantic marker for optional background dynamic imports (such as PostHog
 * session replay, speculative route warmups, or silent shell helpers). Global
 * `vite:preloadError` listeners never trigger page reloads, so callers simply
 * handle or drop any rejection locally without disrupting an active workspace.
 */
export async function withOptionalChunkImport<T>(load: () => Promise<T>): Promise<T> {
  return await load();
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (
    error
    && typeof error === "object"
    && "message" in error
    && typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return "";
}

function findChunkFailureMessage(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth <= 2 && current != null; depth++) {
    const message = extractErrorMessage(current);
    if (message && CHUNK_LOAD_FAILURE.test(message)) return message;
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

/** A lazy screen's file failed to load: only a page reload fetches it again. */
export function isChunkLoadFailure(error: unknown): boolean {
  return findChunkFailureMessage(error) !== null;
}

/** True when a chunk failure is expected browser churn (reload underway or browser offline). */
export function isExpectedChunkReloadError(error: unknown): boolean {
  if (!isWebClientMode() || !isChunkLoadFailure(error)) return false;
  if (reloading) return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * True for non-blocking/optional/degradable web dynamic imports (route warmups,
 * syntax/diff workers, KaTeX, provider logos, background polls) where a stale
 * deploy chunk intentionally does not trigger a page reload and should not
 * flood Sentry. Foreground boundaries still use `isExpectedChunkReloadError`
 * so genuinely broken assets after a guarded reload still report.
 */
export function isExpectedWebChunkNoise(error: unknown): boolean {
  return isWebClientMode() && isChunkLoadFailure(error);
}

/** Stable key identifying the failing chunk URL (or normalized message) for per-chunk loop guards. */
export function chunkFailureKey(error: unknown): string {
  const message = (findChunkFailureMessage(error) ?? extractErrorMessage(error)).trim();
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
  recordedCssPreloadFailure = null;
  if (preloadErrorListener && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("vite:preloadError", preloadErrorListener);
  }
  preloadErrorListener = null;
  reloadingListeners.clear();
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

/**
 * Vite's dynamic-import helper raises `vite:preloadError` before the import
 * promise rejects. We intentionally do NOT trigger an immediate full-page
 * reload from this global event: doing so resets an active workspace on any
 * hover preload, streaming syntax grammar, transient fetch hiccup, or
 * background helper import after a Cloudflare Pages deploy.
 *
 * We only record CSS preload failures here because Vite's preload helper marks
 * a stylesheet URL as seen on its first attempt, causing a subsequent import of
 * the same stylesheet during boot (`loadAppRoot`) to resolve without styles.
 * Leaving `event.defaultPrevented` false lets Vite rethrow every error so
 * foreground recovery boundaries (`WebClientBoot`, `WebClientRoot`,
 * `RendererErrorBoundary`, active `PageErrorBoundary`, and
 * `ContainedRenderBoundary`) own reloads when a required screen cannot render.
 */
export function installStaleChunkReload(): void {
  if (preloadErrorListener || typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return;
  }
  preloadErrorListener = (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    const message = payload instanceof Error ? payload.message : typeof payload === "string" ? payload : "";
    if (CSS_PRELOAD_FAILURE.test(message) && recordedCssPreloadFailure === null) {
      recordedCssPreloadFailure = payload instanceof Error ? payload : new Error(message);
    }
  };
  window.addEventListener("vite:preloadError", preloadErrorListener);
}
