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
const MAX_RELOADS_PER_WINDOW = 3;
const MAX_TRACKED_CHUNKS = 16;

// The host's `/assets/*` worker answers a missing chunk with a 404. Before
// it, the host sent the app's index.html (the SPA fallback), and Safari failed
// on the MIME type, not the fetch (ADE-WEB-6); a browser can still hold that.
const CHUNK_LOAD_FAILURE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for|is not a valid JavaScript MIME type|Expected a JavaScript(?:-or-Wasm)? module script/i;

const CHUNK_URL_RE = /(?:https?:\/\/[^\s"'()]+|\/assets\/[^\s"'()]+)/i;

type ReloadGuardRecord = {
  chunks: Record<string, number>;
};

let reloading = false;

/** True once `reloadForStaleChunk` has started reloading the page for a stale chunk. */
export function isStaleChunkReloading(): boolean {
  return reloading;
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

function parseGuardRecord(raw: string | null, now: number): ReloadGuardRecord {
  if (!raw) return { chunks: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<ReloadGuardRecord> | null;
    const rawChunks = parsed && typeof parsed === "object" && parsed.chunks && typeof parsed.chunks === "object"
      ? parsed.chunks
      : {};
    const fresh: Record<string, number> = {};
    for (const [key, stamp] of Object.entries(rawChunks)) {
      if (typeof stamp === "number" && Number.isFinite(stamp) && now - stamp < RELOAD_GUARD_MS) {
        fresh[key] = stamp;
      }
    }
    return { chunks: fresh };
  } catch {
    return { chunks: {} };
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

function mergeGuardRecords(a: ReloadGuardRecord, b: ReloadGuardRecord): ReloadGuardRecord {
  const merged: Record<string, number> = { ...a.chunks };
  for (const [key, stamp] of Object.entries(b.chunks)) {
    if (merged[key] === undefined || stamp > merged[key]!) {
      merged[key] = stamp;
    }
  }
  return { chunks: merged };
}

function readGuardRecord(now: number): { record: ReloadGuardRecord; write: (next: ReloadGuardRecord) => boolean } | null {
  const windowNameGuard = readWindowNameGuard(now);
  let storage: Storage | null = null;
  let storageRecord: ReloadGuardRecord = { chunks: {} };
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

/**
 * Reload for a failed chunk when the guard allows (web client only). True when
 * a reload is under way for this kind of failure, so the caller can skip its
 * crash report. A reload the user cancelled ("Stay" on beforeunload) leaves
 * the latch set, so only chunk failures are excused by it, never other crashes.
 */
export function reloadForStaleChunk(error: unknown): boolean {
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
  const recentCount = Object.keys(guard.record.chunks).length;
  if ((existing !== undefined && now - existing < RELOAD_GUARD_MS) || recentCount >= MAX_RELOADS_PER_WINDOW) {
    return false;
  }

  const nextEntries = Object.entries({ ...guard.record.chunks, [key]: now })
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TRACKED_CHUNKS);
  if (!guard.write({ chunks: Object.fromEntries(nextEntries) })) return false;

  reloading = true;
  // If the user cancels navigation via `beforeunload` ("Stay"), clear the latch
  // after a short window so error boundaries don't stay stuck on "Updating…".
  const resetTimer = setTimeout(() => {
    reloading = false;
  }, 5_000);
  (resetTimer as { unref?: () => void }).unref?.();
  window.location.reload();
  return true;
}

/** Test-only reset for unit tests. */
export function resetStaleChunkReloadForTest(): void {
  reloading = false;
}

/**
 * Vite's dynamic-import helper raises `vite:preloadError` for a failed chunk
 * or preload. The event is not cancelled: the import still rejects, and the
 * error boundary skips its report while the reload is pending.
 */
export function installStaleChunkReload(): void {
  window.addEventListener("vite:preloadError", (event) => {
    reloadForStaleChunk((event as Event & { payload?: unknown }).payload);
  });
}
