import type * as Monaco from "monaco-editor";
import { captureError } from "../../shared/sentry/capture";
import { isInParkedSurface, observeSurfaceUnparked } from "./parkedSurface";
import { retryableLoad } from "./retryableLoad";
import { isExpectedWebChunkNoise } from "./staleChunkReload";
import { isWebClientMode } from "./webClientMode";
import { attachWorkerErrorHandlers, isOpaqueWorkerLoadError } from "./workerErrors";

const reportedMonacoWorkerErrors = new Set<string>();

function attachMonacoWorkerErrorHandlers(worker: Worker, label: string): Worker {
  return attachWorkerErrorHandlers(worker, `Monaco ${label} worker`, (error) => {
    if (
      reportedMonacoWorkerErrors.has(label)
      || isExpectedWebChunkNoise(error)
      || (isWebClientMode() && isOpaqueWorkerLoadError(error))
    ) {
      return;
    }
    reportedMonacoWorkerErrors.add(label);
    captureError(error, {
      fingerprint: ["monaco", "worker_error", label],
      tags: { area: "monaco", worker_label: label },
      level: "warning",
      handled: true,
    });
  });
}

/**
 * The worker for each Monaco language label. CSS, JSON and HTML run their
 * language features (colors, validation, formatting) in their own worker; the
 * plain editor worker answers them with "Missing requestHandler". Each is
 * imported only when a model of that language first needs it.
 */
async function createMonacoWorker(label: string): Promise<Worker> {
  let worker: Worker;
  switch (label) {
    case "typescript":
    case "javascript":
      worker = new (await import("monaco-editor/esm/vs/language/typescript/ts.worker?worker")).default();
      break;
    case "css":
    case "scss":
    case "less":
      worker = new (await import("monaco-editor/esm/vs/language/css/css.worker?worker")).default();
      break;
    case "json":
      worker = new (await import("monaco-editor/esm/vs/language/json/json.worker?worker")).default();
      break;
    case "html":
    case "handlebars":
    case "razor":
      worker = new (await import("monaco-editor/esm/vs/language/html/html.worker?worker")).default();
      break;
    default:
      worker = new (await import("monaco-editor/esm/vs/editor/editor.worker?worker")).default();
      break;
  }
  return attachMonacoWorkerErrorHandlers(worker, label);
}

/**
 * Lazy Monaco loader with worker wiring, shared by the v2 code editor and any
 * other Monaco surface. Mirrors the proven worker setup used elsewhere in the
 * app so language services (TS/JS) and the editor worker resolve correctly under
 * Vite + Electron CSP (workers are `'self'` / blob). A failed chunk load is not
 * kept: the next editor tries again rather than every editor staying blank
 * until a restart.
 */
export const loadMonaco = retryableLoad(async (): Promise<typeof Monaco> => {
  const globalAny = globalThis as typeof globalThis & {
    MonacoEnvironment?: { getWorker?: (workerId: string, label: string) => Promise<Worker> | Worker };
  };
  const existing = globalAny.MonacoEnvironment;
  globalAny.MonacoEnvironment = {
    ...existing,
    getWorker: existing?.getWorker ?? ((_workerId: string, label: string) => createMonacoWorker(label)),
  };
  const monaco = await import("monaco-editor");
  defineAdeThemes(monaco);
  return monaco;
}).get;

/**
 * The editor's surface, in the app's own colour rather than Monaco's.
 *
 * `vs-dark` paints #1e1e1e behind the code, its gutter and its minimap, which
 * inside the Work tools pane meant the file tree, the editor and the gutter
 * were three different greys stacked in a 447px column. Only the surfaces are
 * overridden — the syntax colours are still Monaco's, inherited from the base
 * theme, because re-tokenising a language set is not what "one background"
 * means.
 */
export const ADE_MONACO_DARK_THEME = "ade-dark";
export const ADE_MONACO_LIGHT_THEME = "ade-light";

/*
  The two surfaces, as literals rather than as the live `--color-surface` token.

  `defineAdeThemes` runs once, inside the memoized `monacoInit` promise, so a
  theme defined from the live token would freeze BOTH themes to whichever one
  happened to be active when the first editor opened — a light editor then
  paints `vs` syntax tokens on a near-black background. These are the same two
  values `index.css` gives `--color-surface` under `[data-theme="dark"]` (:46)
  and `[data-theme="light"]` (:243); keep them in step with that file.
*/
const DARK_SURFACE = "#16141E";
const LIGHT_SURFACE = "#faf8f5";

function defineAdeThemes(monaco: typeof Monaco): void {
  const surfaces = (background: string) => ({
    "editor.background": background,
    "editorGutter.background": background,
    "editorStickyScroll.background": background,
    "editorStickyScrollHover.background": background,
    "minimap.background": background,
    "editorOverviewRuler.background": background,
  });
  monaco.editor.defineTheme(ADE_MONACO_DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: surfaces(DARK_SURFACE),
  });
  monaco.editor.defineTheme(ADE_MONACO_LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [],
    colors: surfaces(LIGHT_SURFACE),
  });
}

export function adeMonacoTheme(theme: "light" | "dark"): string {
  return theme === "light" ? ADE_MONACO_LIGHT_THEME : ADE_MONACO_DARK_THEME;
}

/**
 * Replaces Monaco's `automaticLayout: true` (which polls container geometry on
 * an interval even inside hidden tabs) with a `ResizeObserver` that skips
 * parked surfaces and unchanged dimensions.
 */
export function observeMonacoContainerLayout(
  container: HTMLElement,
  editor: { layout(dimension?: { width: number; height: number }): void },
): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  let disposed = false;
  let lastWidth = 0;
  let lastHeight = 0;
  let unparkFrame = 0;
  const applyLayout = (rawWidth: number, rawHeight: number) => {
    const width = Math.round(rawWidth);
    const height = Math.round(rawHeight);
    if (width <= 0 || height <= 0 || (width === lastWidth && height === lastHeight)) return;
    lastWidth = width;
    lastHeight = height;
    editor.layout({ width, height });
  };
  const observer = new ResizeObserver((entries) => {
    if (disposed || isInParkedSurface(container)) return;
    const entry = entries[0];
    applyLayout(entry?.contentRect.width ?? container.clientWidth, entry?.contentRect.height ?? container.clientHeight);
  });
  observer.observe(container);
  const stopUnpark = observeSurfaceUnparked(container, () => {
    if (disposed || unparkFrame) return;
    unparkFrame = requestAnimationFrame(() => {
      unparkFrame = 0;
      if (disposed || isInParkedSurface(container)) return;
      applyLayout(container.clientWidth, container.clientHeight);
    });
  });
  return () => {
    disposed = true;
    if (unparkFrame) {
      cancelAnimationFrame(unparkFrame);
      unparkFrame = 0;
    }
    stopUnpark();
    observer.disconnect();
  };
}
