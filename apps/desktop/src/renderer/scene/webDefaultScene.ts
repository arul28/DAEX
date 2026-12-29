/**
 * DAEX Web's default picture: Twilight Sky, for a person who never picked a
 * scene. The page paints and takes its first keystrokes on the theme's flat
 * background. The picture's small copy is fetched at low priority once the
 * page is idle and nobody is typing, decoded off the main thread, and only
 * then shown on every surface together.
 *
 * A scene the person picked in Settings does not come through here.
 */

import { scheduleAfterIdleAndTyping } from "../lib/composerTypingActivity";
import { findBundledScene } from "./sceneLibrary";
import { DEFAULT_SCENE_IMAGE_ID, WEB_DEFAULT_SCENE_PREFERENCES } from "./scenePreferences";

/**
 * `off`: this browser keeps the flat background (see `pictureWanted`), or the
 * file did not load. `pending`: the picture is on its way. `shown`: decoded.
 */
export type WebDefaultPictureState = "off" | "pending" | "shown";

const picture = findBundledScene(DEFAULT_SCENE_IMAGE_ID)!;

/** The 1920 px copy (about 117 KB) on every screen. */
export const WEB_DEFAULT_PICTURE_URL = picture.copies?.[0]?.src ?? picture.src;
/** Keeps the horizon in frame in a wide browser window (docs/design/visual-language.md). */
export const WEB_DEFAULT_PICTURE_POSITION = "50% 100%";
/** The veil: in a light theme, dark ink sits straight on this night sky, so only a faint dawn shows through. */
export function webDefaultDim(theme: "dark" | "light"): number {
  return theme === "light" ? 78 : WEB_DEFAULT_SCENE_PREFERENCES.dim;
}

/** Phones keep the flat background: a decoded picture costs them 8 MB for a narrow strip of sky. */
const WIDE_QUERY = "(min-width: 640px)";
const REDUCED_TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce)";
/** The page's own code and first reads go first; continuous typing cannot hold the picture back for good. */
const FETCH_AFTER = { minDelayMs: 500, idleTimeoutMs: 1_000, maxWaitMs: 2_500 };
/** Showing it restyles the page once, so it always waits for a gap in the typing, however late that comes. */
const SHOW_AFTER = { minDelayMs: 0, maxWaitMs: Number.POSITIVE_INFINITY };

type Connection = EventTarget & { saveData?: boolean };

// Null until something reads it: the first render must already know whether a picture is coming.
let state: WebDefaultPictureState | null = null;
// The picture on show, held so the decoded file stays in the browser's image cache.
let decoded: HTMLImageElement | null = null;
let cancelWork: (() => void) | null = null;
let stopWatching: (() => void) | null = null;
let surfaces = 0;
const listeners = new Set<() => void>();

function connection(): Connection | undefined {
  return (navigator as Navigator & { connection?: Connection }).connection;
}

function matches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false;
}

function pictureWanted(): boolean {
  return matches(WIDE_QUERY) && !matches(REDUCED_TRANSPARENCY_QUERY) && !connection()?.saveData;
}

function setState(next: WebDefaultPictureState): void {
  if (state === next) return;
  state = next;
  for (const listener of listeners) listener();
}

function startLoad(): () => void {
  let live = true;
  let cancelStep: (() => void) | null = null;
  let loading: HTMLImageElement | null = null;
  // A tab opened in the background runs timers before it has painted a frame.
  const frame = requestAnimationFrame(() => {
    cancelStep = scheduleAfterIdleAndTyping(() => {
      const image = new Image();
      loading = image;
      image.fetchPriority = "low";
      image.decoding = "async";
      image.src = WEB_DEFAULT_PICTURE_URL;
      void image.decode().then(
        () => {
          if (!live) return;
          cancelStep = scheduleAfterIdleAndTyping(() => {
            decoded = image;
            loading = null;
            cancelWork = null;
            setState("shown");
          }, SHOW_AFTER);
        },
        () => {
          if (!live) return;
          cancelWork = null;
          setState("off");
        },
      );
    }, FETCH_AFTER);
  });
  return () => {
    live = false;
    cancelAnimationFrame(frame);
    cancelStep?.();
    // Ends a download in progress (the person turned on data saving, say).
    loading?.removeAttribute("src");
  };
}

function update(): void {
  if (!pictureWanted()) {
    cancelWork?.();
    cancelWork = null;
    setState("off");
  } else if (decoded) {
    setState("shown");
  } else if (!cancelWork) {
    setState("pending");
    cancelWork = startLoad();
  }
}

function watch(): () => void {
  const sources = [window.matchMedia?.(WIDE_QUERY), window.matchMedia?.(REDUCED_TRANSPARENCY_QUERY), connection()];
  for (const source of sources) source?.addEventListener?.("change", update);
  update();
  return () => {
    for (const source of sources) source?.removeEventListener?.("change", update);
    cancelWork?.();
    cancelWork = null;
  };
}

/** Hears about the picture without asking for it (the document's own attributes). */
export function observeWebDefaultPicture(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * For a surface that draws the picture: the first one starts the load and the
 * last one to leave stops it. The sign-in page draws a picture of its own and
 * has no such surface, so it does not fetch this one.
 */
export function subscribeWebDefaultPicture(listener: () => void): () => void {
  const stopObserving = observeWebDefaultPicture(listener);
  surfaces += 1;
  stopWatching ??= watch();
  return () => {
    stopObserving();
    surfaces -= 1;
    if (surfaces > 0) return;
    stopWatching?.();
    stopWatching = null;
  };
}

export function readWebDefaultPicture(): WebDefaultPictureState {
  return (state ??= pictureWanted() ? "pending" : "off");
}
