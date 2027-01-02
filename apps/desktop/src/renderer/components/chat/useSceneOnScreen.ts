import { useEffect, useRef, useState } from "react";

/**
 * When a scene's frame should be up: on (or about to come on) screen, without
 * delaying at-rest chat opens, while still gating mounts (and `scene.prepare` /
 * Three.js prefetch) during active user scroll — including for virtualized rows
 * that mount mid-scroll.
 */

/** Dwell before mounting while the user is actively scrolling: a fast scroll past mounts nothing. */
export const SCENE_ACTIVATE_DWELL_MS = 120;
/** Tighter dwell when no static still covers the box, so blank frames boot promptly once scrolling slows. */
export const SCENE_NO_STILL_DWELL_MS = 45;
/** Off screen this long before a frame unmounts back to its still (keeps brief scroll glances and tab switches warm). */
export const SCENE_DEACTIVATE_LINGER_MS = 15_000;
/** How far outside the transcript's viewport counts as "about to be on screen" for iframe mount. */
const SCENE_ACTIVATE_MARGIN = "240px 0px";
/** Wider prefetch runway for HTML document build / `scene.prepare` / three.js while resting near a scene. */
const SCENE_PREFETCH_MARGIN = "640px 0px";
/**
 * User-initiated scrolling must have paused this long before a frame mounts. A
 * reader moving through a transcript sees stills; frames load where they stop.
 * Measured: a steady scroll through six scenes cost the scene process 12% of a
 * core in mounts when frames loaded as they passed.
 */
export const SCENE_SCROLL_QUIET_MS = 150;
/** Tighter quiet gate when no static still covers the scene box. */
export const SCENE_NO_STILL_QUIET_MS = 60;
/** Window connecting a `scroll` event to a recent user scroll gesture (covers touch inertia). */
const USER_SCROLL_CONTINUATION_MS = 250;

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** The nearest ancestor that scrolls, or null for the viewport. */
function scrollParentOf(element: HTMLElement): HTMLElement | null {
  for (let el = element.parentElement; el && el !== document.body; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    if (/(auto|scroll|overlay)/.test(`${style.overflowY} ${style.overflowX}`)) return el;
  }
  return null;
}

/* ───────────── shared module-level user-scroll activity tracker ───────────── */

type ScrollerActivity = {
  lastUserScrollAt: number | null;
  pointerDown: boolean;
};

/**
 * Shared across all mounted (and freshly mounting virtualized) scene frames so
 * a row entering a virtualized transcript mid-scroll immediately sees ongoing
 * user scrolling instead of starting with cold per-hook state.
 *
 * WeakMap holds no strong references to detached scrollers, and a single
 * module-level passive listener set avoids attaching N×8 window listeners.
 */
let scrollerActivity = new WeakMap<EventTarget, ScrollerActivity>();
let lastUserGesture: { at: number; target: EventTarget | null } | null = null;
let pointerDownTarget: EventTarget | null = null;
let listenersInstalled = false;

function elapsedSince(timestamp: number | null, now: number): number {
  if (timestamp === null) return Number.POSITIVE_INFINITY;
  const delta = now - timestamp;
  // Guard against clock rewind (e.g. test fake-timer teardown).
  return delta >= 0 ? delta : Number.POSITIVE_INFINITY;
}

function getOrCreateActivity(target: EventTarget): ScrollerActivity {
  let state = scrollerActivity.get(target);
  if (!state) {
    state = { lastUserScrollAt: null, pointerDown: false };
    scrollerActivity.set(target, state);
  }
  return state;
}

function normalizeScrollTarget(target: EventTarget | null): EventTarget | null {
  if (!target) return null;
  if (
    target === window
    || target === document
    || target === document.defaultView
    || target === document.documentElement
    || target === document.body
  ) {
    return document;
  }
  return target instanceof Node ? target : null;
}

function gestureMatchesScroller(scrollerKey: EventTarget, gestureTarget: EventTarget | null): boolean {
  if (!gestureTarget) return false;
  if (
    gestureTarget === document
    || gestureTarget === window
    || gestureTarget === document.defaultView
    || gestureTarget === document.documentElement
    || gestureTarget === document.body
  ) {
    return true;
  }
  if (!(gestureTarget instanceof Node) || !gestureTarget.isConnected) return false;
  if (scrollerKey === document) return true;
  if (!(scrollerKey instanceof Node)) return false;
  return gestureTarget === scrollerKey
    || scrollerKey.contains(gestureTarget)
    || gestureTarget.contains(scrollerKey);
}

function clearPointerDown(): void {
  if (pointerDownTarget) {
    const state = scrollerActivity.get(pointerDownTarget);
    if (state) state.pointerDown = false;
    pointerDownTarget = null;
  }
}

function onGlobalUserScrollGesture(event: Event): void {
  lastUserGesture = { at: performance.now(), target: event.target };
}

function onGlobalKeyDown(event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!SCROLL_KEYS.has(event.key) || isEditableTarget(event.target)) return;
  lastUserGesture = { at: performance.now(), target: event.target };
}

function onGlobalPointerDown(event: PointerEvent): void {
  const target = normalizeScrollTarget(event.target);
  if (!target) return;
  clearPointerDown();
  pointerDownTarget = target;
  getOrCreateActivity(target).pointerDown = true;
}

function onGlobalPointerMove(event: PointerEvent): void {
  if (!pointerDownTarget) return;
  if (event.buttons === 0) {
    clearPointerDown();
    return;
  }
  const state = scrollerActivity.get(pointerDownTarget);
  if (state?.pointerDown && state.lastUserScrollAt !== null) {
    state.lastUserScrollAt = performance.now();
  }
}

function onGlobalScroll(event: Event): void {
  const scrollerKey = normalizeScrollTarget(event.target);
  if (!scrollerKey) return;
  const now = performance.now();
  const state = getOrCreateActivity(scrollerKey);
  const gestureActive = lastUserGesture !== null
    && elapsedSince(lastUserGesture.at, now) <= USER_SCROLL_CONTINUATION_MS
    && gestureMatchesScroller(scrollerKey, lastUserGesture.target);
  const inertiaActive = elapsedSince(state.lastUserScrollAt, now) <= USER_SCROLL_CONTINUATION_MS;
  if (state.pointerDown || gestureActive || inertiaActive) {
    state.lastUserScrollAt = now;
  }
}

function ensureScrollTrackerInstalled(): void {
  if (listenersInstalled || typeof window === "undefined") return;
  listenersInstalled = true;
  window.addEventListener("wheel", onGlobalUserScrollGesture, { capture: true, passive: true });
  window.addEventListener("touchmove", onGlobalUserScrollGesture, { capture: true, passive: true });
  window.addEventListener("keydown", onGlobalKeyDown, { capture: true, passive: true });
  window.addEventListener("pointerdown", onGlobalPointerDown, { capture: true, passive: true });
  window.addEventListener("pointermove", onGlobalPointerMove, { capture: true, passive: true });
  window.addEventListener("pointerup", clearPointerDown, { capture: true, passive: true });
  window.addEventListener("pointercancel", clearPointerDown, { capture: true, passive: true });
  window.addEventListener("blur", clearPointerDown);
  window.addEventListener("scroll", onGlobalScroll, { capture: true, passive: true });
}

// Install once at module load so even the very first virtualized scene mounting
// mid-scroll already sees ongoing user scrolling.
ensureScrollTrackerInstalled();

/**
 * How many milliseconds remain before `scroller` is quiet from user scrolling.
 * Returns `0` when the scroller is at rest (or only saw programmatic scrolls).
 */
function userScrollQuietRemainingMs(
  scroller: HTMLElement | null,
  quietMs = SCENE_SCROLL_QUIET_MS,
): number {
  const scrollerKey: EventTarget = scroller ?? document;
  const state = scrollerActivity.get(scrollerKey);
  if (state?.pointerDown) return quietMs;
  const now = performance.now();
  let remaining = 0;
  if (state) {
    const sinceScroll = elapsedSince(state.lastUserScrollAt, now);
    if (sinceScroll < quietMs) {
      remaining = Math.max(remaining, quietMs - sinceScroll);
    }
  }
  if (lastUserGesture !== null && gestureMatchesScroller(scrollerKey, lastUserGesture.target)) {
    const sinceGesture = elapsedSince(lastUserGesture.at, now);
    if (sinceGesture < quietMs) {
      remaining = Math.max(remaining, quietMs - sinceGesture);
    }
  }
  return remaining;
}

/** Test-only seam to clear shared scroll-tracker state between isolated tests. */
export function resetSceneScrollTrackerForTests(): void {
  scrollerActivity = new WeakMap<EventTarget, ScrollerActivity>();
  lastUserGesture = null;
  pointerDownTarget = null;
}

export type SceneViewportState = {
  /** True when the iframe itself should be mounted (0 ms at rest; gated during active user scroll). */
  onScreen: boolean;
  /** True when ready to prepare `doc`/`scene.prepare`/Three.js (gated off during active fast scroll). */
  nearScreen: boolean;
};

/**
 * Tracks whether a scene is near the viewport (for eager document preparation)
 * and ready to mount its live iframe (`onScreen`).
 *
 * Uses one shared module-level scroll tracker so newly mounted virtualized rows
 * immediately respect ongoing user scrolling (`wheel`, `touchmove`, scrollbar
 * drag, scroll keys), while programmatic `scrollTop` writes (chat open,
 * pin-to-bottom, virtualizer scroll restore) activate at **0 ms dwell**:
 * - At rest (chat just opened, programmatic pin-to-bottom): **0 ms dwell**.
 * - During active user scroll: holds `nearScreen` and `onScreen` behind the
 *   120 ms dwell + 150 ms quiet gate so fast scrolling through a transcript
 *   mounts zero frames and fires zero passing `scene.prepare` / Three.js loads.
 * - Off screen: lingers 15 s (avoids thrashing on small up/down glances and
 *   brief tab switches) before tearing down back to its still.
 */
export function useSceneViewportState(
  target: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  options: { ignoreScroll?: boolean; hasStill?: boolean } = {},
): SceneViewportState {
  const [onScreen, setOnScreen] = useState(false);
  const [nearScreen, setNearScreen] = useState(false);
  const ignoreScrollRef = useRef(Boolean(options.ignoreScroll));
  ignoreScrollRef.current = Boolean(options.ignoreScroll);
  const hasStillRef = useRef(Boolean(options.hasStill));
  hasStillRef.current = Boolean(options.hasStill);

  useEffect(() => {
    const element = target.current;
    if (!enabled || !element) return;
    if (typeof IntersectionObserver !== "function") {
      // No way to tell (an old test host): behave as if always visible.
      setNearScreen(true);
      setOnScreen(true);
      return;
    }

    ensureScrollTrackerInstalled();
    const scroller = scrollParentOf(element);
    let intersecting = false;
    let prefetchIntersecting = false;

    const quietThresholdMs = () => (hasStillRef.current ? SCENE_SCROLL_QUIET_MS : SCENE_NO_STILL_QUIET_MS);
    const dwellThresholdMs = () => (hasStillRef.current ? SCENE_ACTIVATE_DWELL_MS : SCENE_NO_STILL_DWELL_MS);

    const createBandScheduler = (isActive: () => boolean, onActivate: () => void, onDeactivate: () => void) => {
      let timer: number | null = null;
      const clear = () => {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
      };
      const activateWhenQuiet = () => {
        if (!isActive()) {
          timer = null;
          return;
        }
        if (!ignoreScrollRef.current) {
          const remaining = userScrollQuietRemainingMs(scroller, quietThresholdMs());
          if (remaining > 0) {
            timer = window.setTimeout(activateWhenQuiet, remaining);
            return;
          }
        }
        timer = null;
        onActivate();
      };
      return {
        clear,
        scheduleActivate: () => {
          clear();
          if (ignoreScrollRef.current || userScrollQuietRemainingMs(scroller, quietThresholdMs()) === 0) {
            onActivate();
          } else {
            timer = window.setTimeout(activateWhenQuiet, dwellThresholdMs());
          }
        },
        scheduleDeactivate: () => {
          clear();
          timer = window.setTimeout(() => {
            timer = null;
            onDeactivate();
          }, SCENE_DEACTIVATE_LINGER_MS);
        },
      };
    };

    const prefetchScheduler = createBandScheduler(
      () => prefetchIntersecting,
      () => setNearScreen(true),
      () => {
        if (!intersecting && !prefetchIntersecting) setNearScreen(false);
      },
    );
    const activeScheduler = createBandScheduler(
      () => intersecting,
      () => {
        setNearScreen(true);
        setOnScreen(true);
      },
      () => {
        setOnScreen(false);
        if (!prefetchIntersecting) setNearScreen(false);
      },
    );

    // Rooted at the transcript's own scroller: a margin on the viewport root
    // is clipped by that scroller and would prefetch nothing.
    const prefetchObserver = new IntersectionObserver((entries) => {
      const near = entries.some((entry) => entry.isIntersecting);
      prefetchIntersecting = near;
      if (near) {
        prefetchScheduler.scheduleActivate();
      } else {
        prefetchScheduler.scheduleDeactivate();
      }
    }, { root: scroller, rootMargin: SCENE_PREFETCH_MARGIN, threshold: 0 });
    prefetchObserver.observe(element);

    const observer = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      intersecting = visible;
      if (visible) {
        activeScheduler.scheduleActivate();
      } else {
        activeScheduler.scheduleDeactivate();
      }
    }, { root: scroller, rootMargin: SCENE_ACTIVATE_MARGIN, threshold: 0 });
    observer.observe(element);

    return () => {
      activeScheduler.clear();
      prefetchScheduler.clear();
      prefetchObserver.disconnect();
      observer.disconnect();
    };
  }, [target, enabled]);

  return { onScreen, nearScreen };
}

/**
 * True while the element is on screen or about to be, with 0 ms activation at
 * rest, dwell/quiet gating during active user scroll, and linger before off-screen
 * teardown. A parked surface (`content-visibility: hidden`) reads as off screen.
 *
 * `ignoreScroll` drops the scroll-pause gate: while a turn streams, the
 * transcript pins itself to the bottom on every delta, so the scene the agent
 * just drew must appear without waiting.
 */
export function useSceneOnScreen(
  target: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  options: { ignoreScroll?: boolean } = {},
): boolean {
  return useSceneViewportState(target, enabled, options).onScreen;
}
