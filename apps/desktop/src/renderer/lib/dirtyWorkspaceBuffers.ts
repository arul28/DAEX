/**
 * In-memory map of absolute file path → unsaved editor text for workspace file UIs.
 * The main process reads this via `window.__ADE_GET_DIRTY_FILE_TEXT__` during provider file reads.
 */
import { isWindowsAbsolutePath, normalizePath, normalizePathForComparison } from "./pathUtils";
import { captureError } from "../../shared/sentry/capture";

// Files and the Work pane can mount for the same root. Each owns only
// its own models, even when another pane publishes under the same path.
const editors = new Set<{ count: number; textByPath: Map<string, string> }>();
let lastReportedDirtyCount = 0;
let flushScheduled = false;
let reportErrorCaptured = false;

function currentTotalDirtyCount(): number {
  let total = 0;
  for (const editor of editors) total += editor.count;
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

/** Count every unsaved editor for quit and update protection. Only text with
 * a confirmed local workspace is available to local agent reads. */
export function registerDirtyEditors(
  count: number,
  buffers: ReadonlyArray<{ rootPath: string; path: string; content: string }>,
): () => void {
  const textByPath = new Map<string, string>();
  for (const buffer of buffers) {
    const abs = isAbsolutePath(buffer.path)
      ? normalizeDirtyPath(buffer.path)
      : joinDirtyPath(buffer.rootPath, buffer.path);
    textByPath.set(abs, buffer.content);
  }
  const editor = { count, textByPath };
  editors.add(editor);
  scheduleDirtyBufferCountSync();
  return () => {
    editors.delete(editor);
    scheduleDirtyBufferCountSync();
  };
}

/** Called from main via executeJavaScript — must stay synchronous. */
export function getDirtyFileTextForWindow(absPath: string): string | undefined {
  const key = normalizeDirtyPath(absPath);
  let text: string | undefined;
  for (const editor of editors) text = editor.textByPath.get(key) ?? text;
  return text;
}
