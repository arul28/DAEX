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
import { accountReadStamp, type AccountReadStamp } from "../../../state/accountScopedStorage";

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

type DeferredFallbackRead = {
  ticket: number;
  content: FileContent;
  invalidationSeqAtStart: number;
  savedVersionAtStart: number;
  scopeKey: string;
  workspaceId: string;
  path: string;
  stamp: AccountReadStamp;
};

type DeferredFailureRead = {
  ticket: number;
  errorMessage: string;
  savedVersionAtStart: number;
  scopeKey: string;
  stamp: AccountReadStamp;
};

type FileReadOrderState = {
  /**
   * Hard floor: highest ticket of any committed read, authoritative terminal
   * read error, explicit watcher invalidation, or save. No read with
   * `ticket < floorSeq` may commit or publish an error.
   */
  floorSeq: number;
  /** Currently in-flight (non-abandoned, non-settled) read tickets for this key. */
  activeTickets: Set<number>;
  /**
   * Explicit watcher invalidation counter (`invalidateFileContent`). A
   * partial/decoded reload started at or after an invalidation must advance
   * viewer `revision` even when `size` and `modifiedAtMs` match.
   */
  invalidationSeq: number;
  /** Highest `invalidationSeq` already surfaced to viewers via a committed read. */
  appliedInvalidationSeq: number;
  /**
   * Latest valid (`ticket >= floorSeq`) payload that resolved while a strictly
   * newer read was still in flight. Promoted only if the newer read is
   * abandoned (e.g. concurrent viewer unmounts) so no live viewer is stranded
   * in `"loading"`; discarded on commit, explicit failure, invalidation, or save.
   */
  deferredFallback: DeferredFallbackRead | null;
  /**
   * Latest valid (`ticket >= floorSeq`) error that rejected while a strictly
   * newer read was still in flight. Promoted to waiting `"loading"` viewers
   * only if the newer read is abandoned; discarded on commit, invalidation, or save.
   */
  deferredError: DeferredFailureRead | null;
};

let fileOrderSeq = 0;
const orderStateByKey = new Map<string, FileReadOrderState>();

function trimOrderStates(protectKey?: string): void {
  if (orderStateByKey.size <= MAX_CACHE * 4) return;
  for (const [candidateKey, candidateState] of orderStateByKey) {
    if (orderStateByKey.size <= MAX_CACHE * 4) break;
    if (candidateKey === protectKey || candidateState.activeTickets.size > 0) continue;
    orderStateByKey.delete(candidateKey);
  }
}

function getOrCreateOrderState(key: string): FileReadOrderState {
  const existing = orderStateByKey.get(key);
  if (existing) {
    orderStateByKey.delete(key);
    orderStateByKey.set(key, existing);
    return existing;
  }
  const created: FileReadOrderState = {
    floorSeq: 0,
    activeTickets: new Set(),
    invalidationSeq: 0,
    appliedInvalidationSeq: 0,
    deferredFallback: null,
    deferredError: null,
  };
  orderStateByKey.set(key, created);
  // Protect the just-created key so 192 simultaneous active distinct paths
  // never prune the 193rd entry before its ticket is added.
  trimOrderStates(key);
  return created;
}

function hasNewerActiveTicket(state: FileReadOrderState, ticket: number): boolean {
  for (const activeTicket of state.activeTickets) {
    if (activeTicket > ticket) return true;
  }
  return false;
}

export type FileContentReadToken = {
  readonly key: string;
  readonly scopeKey: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly ticket: number;
  readonly savedVersionAtStart: number;
  readonly invalidationSeqAtStart: number;
  readonly stamp: AccountReadStamp;
  settled: boolean;
};

/**
 * Claim a per-file start-time ordering ticket BEFORE issuing `files.readFile`.
 * Shared across `useFileContent`, `revalidateOpenedFile`, and uncached
 * `openFile` so an earlier read can never overwrite or reject over a newer one
 * in either completion order.
 */
export function beginFileContentRead(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): FileContentReadToken {
  const scopeKey = resolveScopeKey(scope);
  const key = cacheKey(scopeKey, workspaceId, path);
  const order = getOrCreateOrderState(key);
  fileOrderSeq += 1;
  const ticket = fileOrderSeq;
  order.activeTickets.add(ticket);
  return {
    key,
    scopeKey,
    workspaceId,
    path,
    ticket,
    savedVersionAtStart: lastSavedByKey.get(key)?.version ?? 0,
    invalidationSeqAtStart: order.invalidationSeq,
    stamp: accountReadStamp(),
    settled: false,
  };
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
  const order = getOrCreateOrderState(key);
  fileOrderSeq += 1;
  order.floorSeq = Math.max(order.floorSeq, fileOrderSeq);
  order.invalidationSeq += 1;
  order.deferredFallback = null;
  order.deferredError = null;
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
const savedTextListeners = new Set<(key: string, text: string, fallbackContent?: FileContent) => void>();
const revalidatedContentListeners = new Set<(key: string, content: FileContent, revision: number, forceRefresh: boolean) => void>();
const revalidatedErrorListeners = new Set<(key: string, errorMessage: string) => void>();
let savedTextVersionSeq = 0;
const lastSavedByKey = new Map<string, { version: number; text: string }>();

export function getSavedFileTextVersion(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
): number {
  return lastSavedByKey.get(cacheKey(scope, workspaceId, path))?.version ?? 0;
}

function publishCommittedFileContent(
  scopeKey: string,
  workspaceId: string,
  path: string,
  key: string,
  order: FileReadOrderState,
  ticket: number,
  invalidationSeqAtStart: number,
  content: FileContent,
  broadcast: boolean,
): { changed: boolean; revision: number; forceRefresh: boolean } {
  order.floorSeq = Math.max(order.floorSeq, ticket);
  order.deferredFallback = null;
  order.deferredError = null;
  const forceRefresh = !comparesExactly(content) && invalidationSeqAtStart > order.appliedInvalidationSeq;
  if (invalidationSeqAtStart > order.appliedInvalidationSeq) {
    order.appliedInvalidationSeq = invalidationSeqAtStart;
  }
  const existing = cache.get(key);
  if (!forceRefresh && existing && sameFileContent(existing.content, content) && provesUnchanged(content)) {
    return { changed: false, revision: existing.revision, forceRefresh: false };
  }
  const nextRevision = nextFileContentRevision();
  bumpFileContentEpoch(key);
  primeFileContent(scopeKey, workspaceId, path, content, nextRevision);
  if (broadcast) {
    for (const listener of revalidatedContentListeners) listener(key, content, nextRevision, forceRefresh);
  }
  return { changed: true, revision: nextRevision, forceRefresh };
}

/**
 * Release an in-flight read ticket when its caller unmounts, parks, or aborts
 * before settling (including non-authoritative background revalidation aborts).
 * If an older still-valid read already resolved or failed while this read was
 * in flight (and no newer read/invalidation/save supersedes it), promote that
 * outcome so concurrent mounted viewers are never stranded in `"loading"`.
 */
export function abandonFileContentRead(token: FileContentReadToken): void {
  if (token.settled) return;
  token.settled = true;
  const order = orderStateByKey.get(token.key);
  if (!order) return;
  order.activeTickets.delete(token.ticket);
  const currentSavedVersion = lastSavedByKey.get(token.key)?.version ?? 0;
  const deferredOk = order.deferredFallback;
  const okValid = Boolean(
    deferredOk
    && deferredOk.ticket >= order.floorSeq
    && !hasNewerActiveTicket(order, deferredOk.ticket)
    && currentSavedVersion === deferredOk.savedVersionAtStart
    && isReadStillOwned(deferredOk.scopeKey, deferredOk.stamp),
  );
  if (deferredOk && (deferredOk.ticket < order.floorSeq || !isReadStillOwned(deferredOk.scopeKey, deferredOk.stamp))) {
    order.deferredFallback = null;
  }
  const deferredErr = order.deferredError;
  const errValid = Boolean(
    deferredErr
    && deferredErr.ticket >= order.floorSeq
    && !hasNewerActiveTicket(order, deferredErr.ticket)
    && currentSavedVersion === deferredErr.savedVersionAtStart
    && isReadStillOwned(deferredErr.scopeKey, deferredErr.stamp),
  );
  if (deferredErr && (deferredErr.ticket < order.floorSeq || !isReadStillOwned(deferredErr.scopeKey, deferredErr.stamp))) {
    order.deferredError = null;
  }

  if (okValid && (!errValid || deferredOk!.ticket >= deferredErr!.ticket)) {
    publishCommittedFileContent(
      deferredOk!.scopeKey,
      deferredOk!.workspaceId,
      deferredOk!.path,
      token.key,
      order,
      deferredOk!.ticket,
      deferredOk!.invalidationSeqAtStart,
      deferredOk!.content,
      true,
    );
  } else if (errValid) {
    const errToPublish = deferredErr!;
    order.floorSeq = Math.max(order.floorSeq, errToPublish.ticket);
    order.deferredFallback = null;
    order.deferredError = null;
    for (const listener of revalidatedErrorListeners) listener(token.key, errToPublish.errorMessage);
  }
  if (order.activeTickets.size === 0) trimOrderStates();
}

/**
 * Commit a `readFile` result under its start-time ordering ticket. Rejects
 * stale completions (when an invalidation, save, authoritative terminal error,
 * or newer read started/landed after this read began) BEFORE touching the
 * shared cache or any viewer.
 */
export function commitFileContentRead(
  token: FileContentReadToken,
  content: FileContent,
  options: { broadcast?: boolean } = {},
): { committed: boolean; changed: boolean; content: FileContent; revision: number | null; forceRefresh: boolean } {
  if (token.settled) {
    return { committed: false, changed: false, content, revision: null, forceRefresh: false };
  }
  token.settled = true;
  if (!isReadStillOwned(token.scopeKey, token.stamp)) {
    const order = orderStateByKey.get(token.key);
    order?.activeTickets.delete(token.ticket);
    if (order && order.activeTickets.size === 0) trimOrderStates();
    return { committed: false, changed: false, content, revision: null, forceRefresh: false };
  }
  const order = getOrCreateOrderState(token.key);
  order.activeTickets.delete(token.ticket);
  const latestSaved = lastSavedByKey.get(token.key);
  if ((latestSaved?.version ?? 0) !== token.savedVersionAtStart) {
    if (order.activeTickets.size === 0) trimOrderStates();
    return { committed: false, changed: false, content, revision: null, forceRefresh: false };
  }
  if (token.ticket < order.floorSeq) {
    if (order.activeTickets.size === 0) trimOrderStates();
    return { committed: false, changed: false, content, revision: null, forceRefresh: false };
  }
  if (hasNewerActiveTicket(order, token.ticket)) {
    // A strictly newer read is still in flight. Never publish these older
    // bytes now; retain only as a fallback in case the newer read is abandoned
    // (e.g. a concurrent viewer unmounts before settling).
    if (!order.deferredFallback || token.ticket > order.deferredFallback.ticket) {
      order.deferredFallback = {
        ticket: token.ticket,
        content,
        invalidationSeqAtStart: token.invalidationSeqAtStart,
        savedVersionAtStart: token.savedVersionAtStart,
        scopeKey: token.scopeKey,
        workspaceId: token.workspaceId,
        path: token.path,
        stamp: token.stamp,
      };
    }
    return { committed: false, changed: false, content, revision: null, forceRefresh: false };
  }
  const published = publishCommittedFileContent(
    token.scopeKey,
    token.workspaceId,
    token.path,
    token.key,
    order,
    token.ticket,
    token.invalidationSeqAtStart,
    content,
    options.broadcast !== false,
  );
  if (order.activeTickets.size === 0) trimOrderStates();
  return {
    committed: true,
    changed: published.changed,
    content,
    revision: published.revision,
    forceRefresh: published.forceRefresh,
  };
}

/**
 * Decide whether an authoritative failed `readFile` may surface a terminal
 * error state to viewers.
 * - Returns `false` when superseded by an invalidation, save, or committed read
 *   (`ticket < floorSeq`), so a late rejection never replaces newer content.
 * - When a strictly newer read is still active, records `deferredError` (if
 *   `errorMessage` is provided) so an abandoned newer viewer never strands the
 *   older viewer in `"loading"`.
 * - When this IS the newest authoritative read, advances `floorSeq` (blocking
 *   older still-in-flight reads from later publishing stale bytes) and notifies
 *   waiting `"loading"` viewers via `revalidatedErrorListeners`.
 */
export function shouldPublishFileContentError(
  token: FileContentReadToken,
  errorMessage?: string,
): boolean {
  if (token.settled) return false;
  token.settled = true;
  const order = orderStateByKey.get(token.key);
  if (!order) return isReadStillOwned(token.scopeKey, token.stamp);
  order.activeTickets.delete(token.ticket);
  if (!isReadStillOwned(token.scopeKey, token.stamp)) {
    if (order.activeTickets.size === 0) trimOrderStates();
    return false;
  }
  if ((lastSavedByKey.get(token.key)?.version ?? 0) !== token.savedVersionAtStart) {
    if (order.activeTickets.size === 0) trimOrderStates();
    return false;
  }
  if (token.ticket < order.floorSeq) {
    if (order.activeTickets.size === 0) trimOrderStates();
    return false;
  }
  if (hasNewerActiveTicket(order, token.ticket)) {
    if (errorMessage && (!order.deferredError || token.ticket > order.deferredError.ticket)) {
      order.deferredError = {
        ticket: token.ticket,
        errorMessage,
        savedVersionAtStart: token.savedVersionAtStart,
        scopeKey: token.scopeKey,
        stamp: token.stamp,
      };
    }
    return false;
  }
  // This is the latest authoritative read and it genuinely failed: advance the
  // floor so an older in-flight read resolving later cannot resurrect stale
  // bytes, clear deferred payloads, and wake waiting `"loading"` viewers.
  order.floorSeq = Math.max(order.floorSeq, token.ticket);
  order.deferredFallback = null;
  order.deferredError = null;
  if (errorMessage) {
    for (const listener of revalidatedErrorListeners) listener(token.key, errorMessage);
  }
  if (order.activeTickets.size === 0) trimOrderStates();
  return true;
}

/**
 * Apply a background revalidation payload to the cache and any mounted
 * `useFileContent` subscribers in place (no duplicate `readFile` round trip).
 * Rejects stale reads when a save, watcher invalidation, or newer read started
 * or landed after `savedVersionAtStart` / `contentEpochAtStart` / `readToken`
 * BEFORE touching the cache.
 */
export function applyRevalidatedFileContent(
  scope: PinnedFilesApi | string,
  workspaceId: string,
  path: string,
  content: FileContent,
  savedVersionAtStart: number,
  contentEpochAtStart?: number,
  readToken?: FileContentReadToken,
): { applied: boolean; changed: boolean } {
  const key = cacheKey(scope, workspaceId, path);
  const latestSaved = lastSavedByKey.get(key);
  if ((latestSaved?.version ?? 0) !== savedVersionAtStart) {
    if (readToken) abandonFileContentRead(readToken);
    return { applied: false, changed: false };
  }
  if (contentEpochAtStart !== undefined && (contentEpochByKey.get(key) ?? 0) !== contentEpochAtStart) {
    if (readToken) abandonFileContentRead(readToken);
    return { applied: false, changed: false };
  }
  if (readToken) {
    const result = commitFileContentRead(readToken, content, { broadcast: true });
    return { applied: result.committed, changed: result.changed };
  }
  const order = getOrCreateOrderState(key);
  if (order.activeTickets.size > 0) {
    return { applied: false, changed: false };
  }
  fileOrderSeq += 1;
  const published = publishCommittedFileContent(
    resolveScopeKey(scope),
    workspaceId,
    path,
    key,
    order,
    fileOrderSeq,
    order.invalidationSeq,
    content,
    true,
  );
  return { applied: true, changed: published.changed };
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
  deleteAccountOwnedKeys(orderStateByKey, copyKeyOfFileContentKey);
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
  const order = getOrCreateOrderState(key);
  const deferred = order.deferredFallback;
  fileOrderSeq += 1;
  order.floorSeq = Math.max(order.floorSeq, fileOrderSeq);
  order.deferredFallback = null;
  order.deferredError = null;
  bumpFileContentEpoch(key);
  lastSavedByKey.delete(key);
  lastSavedByKey.set(key, { version: savedTextVersionSeq, text });
  while (lastSavedByKey.size > MAX_CACHE) {
    const oldest = lastSavedByKey.keys().next().value;
    if (!oldest) break;
    lastSavedByKey.delete(oldest);
  }
  const existing = cache.get(key);
  let fallbackContent: FileContent | undefined;
  if (existing && contentAcceptsTextUpdate(existing.content)) {
    fallbackContent = withSavedText(existing.content, text);
    primeFileContent(scope, workspaceId, path, fallbackContent);
  } else if (
    deferred
    && contentAcceptsTextUpdate(deferred.content)
    && isReadStillOwned(deferred.scopeKey, deferred.stamp)
  ) {
    fallbackContent = withSavedText(deferred.content, text);
  }
  for (const listener of savedTextListeners) listener(key, text, fallbackContent);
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
    const readToken = beginFileContentRead(scopeKey, workspaceId, path);
    // A reload of the file already on screen (it changed on disk) keeps it
    // there until the new bytes land, so a file that keeps being written is
    // never stuck behind a loading screen that restarts on every change. The
    // new `revision` then tells viewers that read the file themselves to
    // read it again (see ViewerHost).
    setState((prev) => (isThisFile(prev) && prev.status === "ready" ? prev : { status: "loading", ...tag }));
    files
      .readFile({ workspaceId, path })
      .then((content) => {
        if (cancelled || !isReadStillOwned(scopeKey, stamp)) {
          abandonFileContentRead(readToken);
          return;
        }
        const committed = commitFileContentRead(readToken, content, { broadcast: true });
        if (!committed.committed) {
          // Superseded by a newer read, invalidation, or save. Never regress a
          // ready viewer or poison the cache; if this viewer is still loading
          // after a concurrent save/commit, adopt the newer cached/saved text
          // so it is never stranded in `"loading"`.
          setState((prev) => {
            if (isThisFile(prev) && prev.status === "ready") return prev;
            const cachedNow = cache.get(key);
            if (cachedNow) {
              return { status: "ready", content: cachedNow.content, revision: cachedNow.revision, ...tag };
            }
            const latestSaved = lastSavedByKey.get(key);
            if (latestSaved && latestSaved.version !== readToken.savedVersionAtStart && contentAcceptsTextUpdate(content)) {
              return { status: "ready", content: withSavedText(content, latestSaved.text), revision: nextFileContentRevision(), ...tag };
            }
            return prev;
          });
          return;
        }
        const resolved = committed.content;
        const freshRevision = committed.revision ?? nextFileContentRevision();
        setState((prev) => {
          if (!isThisFile(prev) || prev.status !== "ready") {
            return { status: "ready", content: resolved, revision: freshRevision, ...tag };
          }
          if (!committed.forceRefresh && !committed.changed && sameFileContent(prev.content, resolved) && provesUnchanged(resolved)) {
            return prev;
          }
          const nextRevision = Math.max(freshRevision, prev.revision + 1);
          return { status: "ready", content: resolved, revision: nextRevision, ...tag };
        });
      })
      .catch((err: unknown) => {
        if (cancelled || !isReadStillOwned(scopeKey, stamp)) {
          abandonFileContentRead(readToken);
          return;
        }
        const errorMessage = plainErrorText(err, `${BRAND.NAME} couldn't open the file.`);
        if (!shouldPublishFileContentError(readToken, errorMessage)) return;
        setState({ status: "error", error: errorMessage, ...tag });
      });
    return () => {
      cancelled = true;
      abandonFileContentRead(readToken);
    };
  }, [accountReadEpoch, files, scopeKey, workspaceId, path, reloadToken]);

  // Apply just-saved editor text directly to this hook's state so viewers stay
  // in sync with the write even when the cache was bypassed (forced reload) or
  // the LRU entry was evicted.
  useEffect(() => {
    if (!path) return;
    const key = cacheKey(scopeKey, workspaceId, path);
    const onSavedText = (updatedKey: string, text: string, fallbackContent?: FileContent) => {
      if (updatedKey !== key) return;
      setState((prev) => {
        if (prev.status === "ready" && prev.key === key && contentAcceptsTextUpdate(prev.content)) {
          return { ...prev, content: withSavedText(prev.content, text) };
        }
        if (prev.status === "loading" && prev.key === key && prev.epoch === accountReadEpoch && fallbackContent) {
          return { status: "ready", content: fallbackContent, revision: nextFileContentRevision(), key, epoch: accountReadEpoch };
        }
        return prev;
      });
    };
    const onRevalidatedContent = (updatedKey: string, content: FileContent, revision: number, forceRefresh: boolean) => {
      if (updatedKey !== key) return;
      setState((prev) => {
        const sameCurrentFile = prev.key === key && prev.epoch === accountReadEpoch;
        if (!forceRefresh && sameCurrentFile && prev.status === "ready" && sameFileContent(prev.content, content) && provesUnchanged(content)) {
          return prev;
        }
        const nextRevision = sameCurrentFile && prev.status === "ready"
          ? Math.max(revision, prev.revision + 1)
          : revision;
        return { status: "ready", content, revision: nextRevision, key, epoch: accountReadEpoch };
      });
    };
    const onRevalidatedError = (updatedKey: string, errorMessage: string) => {
      if (updatedKey !== key) return;
      setState((prev) => {
        const sameCurrentFile = prev.key === key && prev.epoch === accountReadEpoch;
        // Propagate terminal failure to waiting ("loading") viewers without
        // overwriting an already-ready viewer or dirty editor buffer.
        if (sameCurrentFile && prev.status === "ready") return prev;
        return { status: "error", error: errorMessage, key, epoch: accountReadEpoch };
      });
    };
    savedTextListeners.add(onSavedText);
    revalidatedContentListeners.add(onRevalidatedContent);
    revalidatedErrorListeners.add(onRevalidatedError);
    return () => {
      savedTextListeners.delete(onSavedText);
      revalidatedContentListeners.delete(onRevalidatedContent);
      revalidatedErrorListeners.delete(onRevalidatedError);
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
