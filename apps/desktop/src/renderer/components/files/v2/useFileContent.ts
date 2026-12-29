import type { PinnedFilesApi } from "./pinnedFilesApi";
import { useEffect, useState } from "react";
import type { FileContent } from "../../../../shared/types";
import { plainErrorText } from "../../../lib/plainError";
import { BRAND } from "../../../../shared/brand";
import {
  deleteAccountOwnedKeys,
  isReadStillOwned,
  registerAccountOwnedCache,
  useAccountOwnedReadEpoch,
} from "../../../state/accountOwnedCaches";
import { accountReadStamp } from "../../../state/accountScopedStorage";

type CachedFileEntry = {
  content: FileContent;
  bytes: number;
  revision: number;
};

/** Small byte-bounded LRU of the initial readFile payload, scoped by `${scopeKey}::${workspaceId}::${path}`. */
const cache = new Map<string, CachedFileEntry>();
const MAX_CACHE = 48;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
let totalCachedBytes = 0;

/**
 * Strictly monotonic viewer revision sequence shared across cache loads,
 * watcher reloads (`useFileContent`), and background revalidation
 * (`applyRevalidatedFileContent`) so revisions never collide even across cache
 * invalidation or same-size metadata updates on self-reading viewers (PDF/CSV/image).
 */
let fileContentRevisionSeq = 0;
function nextFileContentRevision(): number {
  fileContentRevisionSeq += 1;
  return fileContentRevisionSeq;
}

/**
 * Per-key mutation epoch bumped on cache invalidation (watcher), save, and
 * committed content reads so a delayed cross-view or pre-watcher revalidation
 * can never overwrite newer content in the shared cache or any mounted viewer.
 */
let fileContentEpochSeq = 0;
const contentEpochByKey = new Map<string, number>();
function bumpFileContentEpoch(key: string): number {
  fileContentEpochSeq += 1;
  contentEpochByKey.delete(key);
  contentEpochByKey.set(key, fileContentEpochSeq);
  while (contentEpochByKey.size > MAX_CACHE * 4) {
    const oldest = contentEpochByKey.keys().next().value;
    if (!oldest) break;
    contentEpochByKey.delete(oldest);
  }
  return fileContentEpochSeq;
}

export function getFileContentEpoch(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): number {
  return contentEpochByKey.get(cacheKey(scope, workspaceId, path)) ?? 0;
}

function estimateContentBytes(content: FileContent): number {
  const strBytes = typeof content.content === "string" ? content.content.length * 2 : 0;
  return Math.max(strBytes, typeof content.size === "number" && Number.isFinite(content.size) ? content.size : 0, 64);
}

function resolveScopeKey(scope: PinnedFilesApi | string | null | undefined): string {
  if (typeof scope === "string") return scope;
  return scope?.pin?.key ?? "local";
}

function cacheKey(scope: PinnedFilesApi | string | null | undefined, workspaceId: string, path: string): string {
  return `${encodeURIComponent(resolveScopeKey(scope))}::${encodeURIComponent(workspaceId)}::${encodeURIComponent(path)}`;
}

function copyKeyOfFileContentKey(key: string): string | null {
  const firstSep = key.indexOf("::");
  if (firstSep === -1) return null;
  try {
    const decoded = decodeURIComponent(key.slice(0, firstSep));
    return decoded === "local" ? null : decoded;
  } catch {
    return key.slice(0, firstSep);
  }
}

function deleteCacheEntry(key: string): void {
  const existing = cache.get(key);
  if (!existing) return;
  cache.delete(key);
  totalCachedBytes = Math.max(0, totalCachedBytes - existing.bytes);
}

export function invalidateFileContent(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): void {
  const key = cacheKey(scope, workspaceId, path);
  bumpFileContentEpoch(key);
  deleteCacheEntry(key);
}

/**
 * The cached `readFile` payload, if this file is still in the LRU. Openers use
 * it to skip a round trip for a file the user just closed or previewed — on the
 * web client that read crosses the relay.
 */
export function getCachedFileContent(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): FileContent | null {
  const key = cacheKey(scope, workspaceId, path);
  const entry = cache.get(key);
  if (!entry) return null;
  // LRU touch
  cache.delete(key);
  cache.set(key, entry);
  return entry.content;
}

/**
 * The payload is the whole file, byte for byte, so comparing it compares the
 * file. A partial payload is not, nor is text decoded from another encoding:
 * a lossy decode can map different bytes to the same characters.
 */
function comparesExactly(content: FileContent): boolean {
  return !content.contentOmitted && !content.isPartial && !content.textDecoding;
}

/**
 * Whether a re-read produced the same payload as one already held: the
 * fields a viewer renders and, for a payload that does not compare exactly
 * (partial or decoded), when the file was last written. (An exact payload
 * needs no time, so a save that left the cache with an older time still
 * matches.)
 */
export function sameFileContent(a: FileContent, b: FileContent): boolean {
  return a.content === b.content
    && a.size === b.size
    && a.totalSize === b.totalSize
    && a.encoding === b.encoding
    && a.isBinary === b.isBinary
    && a.isPartial === b.isPartial
    && a.textDecoding === b.textDecoding
    && ((comparesExactly(a) && comparesExactly(b)) || a.modifiedAtMs === b.modifiedAtMs);
}

/**
 * Whether `sameFileContent` on this payload means the file is unchanged: it
 * compares exactly, or carries the time it was written. A host too old to
 * send that time, with a partial or decoded payload, cannot tell.
 */
function provesUnchanged(content: FileContent): boolean {
  return content.modifiedAtMs != null || comparesExactly(content);
}

export function primeFileContent(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
  content: FileContent,
  revision?: number,
): void {
  const key = cacheKey(scope, workspaceId, path);
  const existing = cache.get(key);
  const nextRevision = revision ?? (existing ? existing.revision : nextFileContentRevision());
  const bytes = estimateContentBytes(content);
  deleteCacheEntry(key);
  // Don't blow the entire LRU cache for a single payload larger than the budget.
  if (bytes > MAX_CACHE_BYTES) return;
  cache.set(key, { content, bytes, revision: nextRevision });
  totalCachedBytes += bytes;
  while (cache.size > MAX_CACHE || (totalCachedBytes > MAX_CACHE_BYTES && cache.size > 1)) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    deleteCacheEntry(oldest);
  }
}

// Mounted hooks subscribe so a save or background revalidation reaches them
// without issuing a duplicate `readFile` round trip.
const savedTextListeners = new Set<(key: string, text: string) => void>();
const revalidatedContentListeners = new Set<(key: string, content: FileContent, revision: number) => void>();
let savedTextVersionSeq = 0;
const lastSavedByKey = new Map<string, { version: number; text: string }>();

export function getSavedFileTextVersion(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): number {
  return lastSavedByKey.get(cacheKey(scope, workspaceId, path))?.version ?? 0;
}

/**
 * Apply a background revalidation payload to the cache and any mounted
 * `useFileContent` subscribers in place (no duplicate `readFile` round trip).
 * Rejects stale reads when a save, watcher invalidation, or newer cross-view
 * read landed after `savedVersionAtStart` / `contentEpochAtStart` BEFORE
 * touching the cache.
 */
export function applyRevalidatedFileContent(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
  content: FileContent,
  savedVersionAtStart: number,
  contentEpochAtStart?: number,
): { applied: boolean; changed: boolean } {
  const key = cacheKey(scope, workspaceId, path);
  const latestSaved = lastSavedByKey.get(key);
  if ((latestSaved?.version ?? 0) !== savedVersionAtStart) {
    return { applied: false, changed: false };
  }
  if (contentEpochAtStart !== undefined && (contentEpochByKey.get(key) ?? 0) !== contentEpochAtStart) {
    return { applied: false, changed: false };
  }
  const existing = cache.get(key);
  if (existing && sameFileContent(existing.content, content) && provesUnchanged(content)) {
    return { applied: true, changed: false };
  }
  const nextRevision = nextFileContentRevision();
  bumpFileContentEpoch(key);
  primeFileContent(scope, workspaceId, path, content, nextRevision);
  for (const listener of revalidatedContentListeners) listener(key, content, nextRevision);
  return { applied: true, changed: true };
}

registerAccountOwnedCache("files: file content cache", () => {
  for (const key of [...cache.keys()]) {
    const copyKey = copyKeyOfFileContentKey(key);
    if (copyKey && !copyKey.startsWith("local:") && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(copyKey)) {
      deleteCacheEntry(key);
    }
  }
  deleteAccountOwnedKeys(lastSavedByKey, copyKeyOfFileContentKey);
  deleteAccountOwnedKeys(contentEpochByKey, copyKeyOfFileContentKey);
});

function contentAcceptsTextUpdate(content: FileContent): boolean {
  return !content.isBinary && content.encoding !== "base64" && !content.isPartial;
}

/**
 * The payload after the editor wrote `text` (UTF-8) to disk, sizes included,
 * so the watcher's re-read of that write compares equal and re-reads nothing.
 * The file is UTF-8 now, so a decoding mark from an older read goes.
 */
function withSavedText(content: FileContent, text: string): FileContent {
  const size = new TextEncoder().encode(text).length;
  const { textDecoding: _written, ...rest } = content;
  return { ...rest, content: text, size, totalSize: size };
}

/**
 * Sync the cached payload (and every mounted `useFileContent` state for the
 * same file) with text the editor just wrote to disk. Keeps clean-model reads
 * (markdown preview, CSV table, fallback saves) consistent with the last save
 * during the gap before the watcher echoes the write back; the watcher-driven
 * reload remains the authoritative refresh.
 */
export function updateCachedFileContentText(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
  text: string,
): void {
  const key = cacheKey(scope, workspaceId, path);
  savedTextVersionSeq += 1;
  bumpFileContentEpoch(key);
  lastSavedByKey.delete(key);
  lastSavedByKey.set(key, { version: savedTextVersionSeq, text });
  while (lastSavedByKey.size > MAX_CACHE) {
    const oldest = lastSavedByKey.keys().next().value;
    if (!oldest) break;
    lastSavedByKey.delete(oldest);
  }
  const existing = cache.get(key);
  if (existing && contentAcceptsTextUpdate(existing.content)) {
    primeFileContent(scope, workspaceId, path, withSavedText(existing.content, text));
  }
  for (const listener of savedTextListeners) listener(key, text);
}

export type FileContentState =
  | { status: "loading" }
  /**
   * `revision` is the reload it was read under. It moves when a reload lands
   * with a changed file (or one it cannot prove unchanged), so a viewer that
   * reads the file itself knows to read it again.
   */
  | { status: "ready"; content: FileContent; revision: number }
  | { status: "error"; error: string };

/**
 * The hook's state, tagged with the file it belongs to: its cache key and the
 * account-drop epoch it was read under, so another account's bytes are never
 * kept on screen across a drop.
 */
type KeyedFileContentState = FileContentState & { key: string | null; epoch: number };

/**
 * Load (and cache) the initial `readFile` payload for a path. Viewers that need
 * more bytes stream them via `files.readFileRange` themselves.
 */
export function useFileContent(
  files: PinnedFilesApi,
  workspaceId: string,
  path: string | null,
  reloadToken = 0,
): FileContentState {
  const [state, setState] = useState<KeyedFileContentState>({ status: "loading", key: null, epoch: 0 });
  const scopeKey = resolveScopeKey(files);
  const accountReadEpoch = useAccountOwnedReadEpoch(scopeKey);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    const stamp = accountReadStamp();
    const key = cacheKey(scopeKey, workspaceId, path);
    const tag = { key, epoch: accountReadEpoch };
    const isThisFile = (prev: KeyedFileContentState) => prev.key === key && prev.epoch === accountReadEpoch;
    const cachedEntry = reloadToken === 0 ? cache.get(key) : undefined;
    if (cachedEntry) {
      setState({ status: "ready", content: cachedEntry.content, revision: cachedEntry.revision, ...tag });
      return;
    }
    const savedVersionAtStart = lastSavedByKey.get(key)?.version ?? 0;
    // A reload of the file already on screen (it changed on disk) keeps it
    // there until the new bytes land, so a file that keeps being written is
    // never stuck behind a loading screen that restarts on every change. The
    // new `revision` then tells viewers that read the file themselves to
    // read it again (see ViewerHost).
    setState((prev) => (isThisFile(prev) && prev.status === "ready" ? prev : { status: "loading", ...tag }));
    files
      .readFile({ workspaceId, path })
      .then((content) => {
        if (cancelled || !isReadStillOwned(scopeKey, stamp)) return;
        // If a save completed while this read was in flight, never replace the
        // saved text with pre-save bytes returned by the earlier read.
        const latestSaved = lastSavedByKey.get(key);
        const resolved = latestSaved && latestSaved.version !== savedVersionAtStart && contentAcceptsTextUpdate(content)
          ? withSavedText(content, latestSaved.text)
          : content;
        const freshRevision = nextFileContentRevision();
        bumpFileContentEpoch(key);
        primeFileContent(scopeKey, workspaceId, path, resolved, freshRevision);
        setState((prev) => {
          if (!isThisFile(prev) || prev.status !== "ready") {
            return { status: "ready", content: resolved, revision: freshRevision, ...tag };
          }
          if (!sameFileContent(prev.content, resolved)) {
            const nextRevision = Math.max(freshRevision, prev.revision + 1);
            return { status: "ready", content: resolved, revision: nextRevision, ...tag };
          }
          // Unchanged: nothing redraws. When the payload cannot show that, a
          // strictly monotonic revision has self-reading viewers read it again.
          if (provesUnchanged(resolved)) return prev;
          const nextRevision = Math.max(freshRevision, prev.revision + 1);
          return { ...prev, content: resolved, revision: nextRevision };
        });
      })
      .catch((err: unknown) => {
        if (cancelled || !isReadStillOwned(scopeKey, stamp)) return;
        setState({ status: "error", error: plainErrorText(err, `${BRAND.NAME} couldn't open the file.`), ...tag });
      });
    return () => {
      cancelled = true;
    };
  }, [accountReadEpoch, files, scopeKey, workspaceId, path, reloadToken]);

  // Apply just-saved editor text directly to this hook's state so viewers stay
  // in sync with the write even when the cache was bypassed (forced reload) or
  // the LRU entry was evicted.
  useEffect(() => {
    if (!path) return;
    const key = cacheKey(scopeKey, workspaceId, path);
    const onSavedText = (updatedKey: string, text: string) => {
      if (updatedKey !== key) return;
      setState((prev) => (
        prev.status === "ready" && prev.key === key && contentAcceptsTextUpdate(prev.content)
          ? { ...prev, content: withSavedText(prev.content, text) }
          : prev
      ));
    };
    const onRevalidatedContent = (updatedKey: string, content: FileContent, revision: number) => {
      if (updatedKey !== key) return;
      setState((prev) => {
        const sameCurrentFile = prev.key === key && prev.epoch === accountReadEpoch;
        if (sameCurrentFile && prev.status === "ready" && sameFileContent(prev.content, content) && provesUnchanged(content)) {
          return prev;
        }
        const nextRevision = sameCurrentFile && prev.status === "ready"
          ? Math.max(revision, prev.revision + 1)
          : revision;
        return { status: "ready", content, revision: nextRevision, key, epoch: accountReadEpoch };
      });
    };
    savedTextListeners.add(onSavedText);
    revalidatedContentListeners.add(onRevalidatedContent);
    return () => {
      savedTextListeners.delete(onSavedText);
      revalidatedContentListeners.delete(onRevalidatedContent);
    };
  }, [accountReadEpoch, scopeKey, workspaceId, path]);

  // Synchronous cache short-circuit: when the active path changes, the effect
  // hasn't updated `state` yet for the new path. If the content is already
  // cached (the common case — openFile primes it before opening the tab), return
  // it on this render so a persistent viewer never renders the previous file's
  // content for a frame. Uncached/forced-reload paths fall through to `state`.
  if (!path) return state;
  const currentKey = cacheKey(scopeKey, workspaceId, path);
  if (reloadToken === 0) {
    const cachedEntry = cache.get(currentKey);
    if (cachedEntry) return { status: "ready", content: cachedEntry.content, revision: cachedEntry.revision };
  }
  // State left from another file (the effect for this one has not run yet)
  // is never shown as this file's.
  if (state.key !== currentKey || state.epoch !== accountReadEpoch) return { status: "loading" };
  return state;
}
