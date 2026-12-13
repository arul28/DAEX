import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";

// One passive listener for pinned scenes. Read all geometry before committing
// any styles. Unpinned entrances can run on the compositor's view timeline.
type Listener = () => void;
const listeners = new Set<Listener>();
const writes: Listener[] = [];
let frame = 0;
let observer: ResizeObserver | undefined;
const preference = "(prefers-reduced-motion: reduce)";

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(preference).matches;
}

function subscribe(change: Listener) {
  const media = window.matchMedia(preference);
  media.addEventListener("change", change);
  return () => media.removeEventListener("change", change);
}

export function useReducedMotion() {
  return useSyncExternalStore(subscribe, reducedMotion, () => true);
}

export function afterScrollRead(write: Listener) {
  writes.push(write);
}

function run(): void {
  frame = 0;
  for (const listener of listeners) listener();
  for (const write of writes) write();
  writes.length = 0;
}

function schedule(): void {
  if (!frame) frame = requestAnimationFrame(run);
}

export function onScrollFrame(listener: Listener): () => void {
  if (typeof window === "undefined") return () => {};
  if (!listeners.size) {
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    observer = new ResizeObserver(schedule);
    observer.observe(document.body);
  }
  listeners.add(listener);
  schedule();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      observer?.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}

export function useScrollFrame(read: Listener, { minWidth = 768 } = {}) {
  const ref = useRef(read);
  ref.current = read;
  const still = useReducedMotion();
  useEffect(() => {
    if (still) return;
    const wide = window.matchMedia(`(min-width: ${minWidth}px)`);
    return onScrollFrame(() => {
      if (wide.matches) ref.current();
    });
  }, [minWidth, still]);
}

export const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

/** Measure a stationary anchor. Only its descendants move, so revisiting a
 * scroll position always produces the same frame, including after a jump. */
export function useScrollVar<T extends HTMLElement>(ref: RefObject<T>, name = "--s") {
  useScrollFrame(() => {
    const node = ref.current;
    if (!node) return;
    const r = node.getBoundingClientRect();
    const vh = window.innerHeight;
    const value = clamp01((vh - r.top) / (vh + r.height)).toFixed(4);
    if (node.style.getPropertyValue(name) !== value) {
      afterScrollRead(() => node.style.setProperty(name, value));
    }
  }, { minWidth: 0 });
}
