/**
 * In-memory map of absolute file path → unsaved editor text for workspace file UIs.
 * The main process reads this via `window.__ADE_GET_DIRTY_FILE_TEXT__` during provider file reads.
 */
import { isPathEqualOrDescendant, isWindowsAbsolutePath, normalizePath, normalizePathForComparison } from "./pathUtils";
import { captureError } from "../../shared/sentry/capture";

const dirtyByAbsPath = new Map<string, string>();
const remoteDirtyCountByScope = new Map<string, number>();
let lastReportedDirtyCount = 0;
let flushScheduled = false;
let reportErrorCaptured = false;

function currentTotalDirtyCount(): number {
  let total = dirtyByAbsPath.size;
  for (const count of remoteDirtyCountByScope.values()) total += count;
  return total;
}

function flushDirtyBufferCountToMain(): void {
  flushScheduled = false;
  if (typeof window === "undefined") return;
  const report = window.ade?.app?.reportDirtyBufferCount;
  if (!report) return;
  const count = currentTotalDirtyCount();
  if (count === lastReportedDirtyCount) return;
  lastReportedDirtyCount = count;
  try {
    report(count);
  } catch (error) {
    if (!reportErrorCaptured) {
      reportErrorCaptured = true;
      captureError(error, {
        level: "warning",
        tags: { area: "auto_update", step: "dirty_buffer_sync" },
        fingerprint: ["auto_update", "dirty_buffer_sync_failed"],
      });
    }
  }
}

function scheduleDirtyBufferCountSync(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flushDirtyBufferCountToMain);
}

function isAbsolutePath(value: string): boolean {
  const normalized = normalizePath(value);
  return normalized.startsWith("/") || isWindowsAbsolutePath(normalized);
}

function normalizeDirtyPath(value: string): string {
  return normalizePathForComparison(value);
}

function joinDirtyPath(rootPath: string, relativePath: string): string {
  const root = normalizePath(rootPath);
  const rel = normalizePath(relativePath).replace(/^\/+/g, "");
  return normalizeDirtyPath(root.length ? `${root}/${rel}` : rel);
}

function clearWorkspaceEntries(rootPath: string): void {
  const rootNorm = normalizePath(rootPath);
  if (!rootNorm.length) return;
  for (const key of [...dirtyByAbsPath.keys()]) {
    if (isPathEqualOrDescendant(key, rootNorm)) {
      dirtyByAbsPath.delete(key);
    }
  }
}

/**
 * Replace dirty entries for paths under `rootPath` using the current open tab set for that workspace.
 */
export function replaceDirtyBuffersForWorkspace(
  rootPath: string,
  tabs: ReadonlyArray<{ path: string; content: string; savedContent: string }>,
): void {
  replaceDirtyBufferValuesForWorkspace(
    rootPath,
    tabs.flatMap((tab) => (
      tab.content !== tab.savedContent ? [{ path: tab.path, content: tab.content }] : []
    )),
  );
}

export function replaceDirtyBufferValuesForWorkspace(
  rootPath: string,
  buffers: ReadonlyArray<{ path: string; content: string }>,
): void {
  const rootNorm = normalizeDirtyPath(rootPath);
  clearWorkspaceEntries(rootNorm);
  for (const buffer of buffers) {
    const abs = isAbsolutePath(buffer.path)
      ? normalizeDirtyPath(buffer.path)
      : joinDirtyPath(rootNorm, buffer.path);
    dirtyByAbsPath.set(abs, buffer.content);
  }
  scheduleDirtyBufferCountSync();
}

export function clearDirtyBuffersForWorkspace(rootPath: string): void {
  clearWorkspaceEntries(rootPath);
  scheduleDirtyBufferCountSync();
}

/**
 * Report the unsaved editor count for a remote-pinned workspace scope.
 * Remote dirty text is intentionally excluded from `dirtyByAbsPath` so local
 * agent file reads never receive another machine's buffer, while main still
 * needs the count so auto-updates and quit prompts never discard unsaved edits.
 */
export function setRemoteDirtyEditorCountForScope(scopeKey: string, count: number): void {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (normalized > 0) remoteDirtyCountByScope.set(scopeKey, normalized);
  else remoteDirtyCountByScope.delete(scopeKey);
  scheduleDirtyBufferCountSync();
}

/** Called from main via executeJavaScript — must stay synchronous. */
export function getDirtyFileTextForWindow(absPath: string): string | undefined {
  const n = normalizeDirtyPath(absPath);
  return dirtyByAbsPath.get(n);
}
