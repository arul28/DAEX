import { useSyncExternalStore } from "react";
import { isAdeAvailable } from "./adeAvailability";

/**
 * Whether the ADE window is the focused app.
 *
 * The desktop reports the OS window's focus: the page's own `blur` also fires
 * when the built-in browser pane (its own web view) takes focus, while ADE is
 * still in front. The web client, which has no such event, reads the page's
 * focus. One subscription lives as long as the page, so the value never goes
 * stale between the moments something reads it.
 */
let windowFocused = typeof document === "undefined" ? true : document.hasFocus();
const listeners = new Set<() => void>();
let started = false;

function syncWindowBlurAttribute(focused: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement?.toggleAttribute("data-window-blurred", !focused);
}

function setWindowFocused(next: boolean): void {
  if (next === windowFocused) return;
  windowFocused = next;
  syncWindowBlurAttribute(next);
  for (const listener of listeners) listener();
}

function start(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  syncWindowBlurAttribute(windowFocused);
  // The page taking focus means the window has it, on every host.
  window.addEventListener("focus", () => setWindowFocused(true));
  const onWindowFocusChanged = window.ade?.app?.onWindowFocusChanged;
  if (isAdeAvailable(onWindowFocusChanged)) {
    onWindowFocusChanged(setWindowFocused);
    return;
  }
  window.addEventListener("blur", () => setWindowFocused(false));
}

// Listen from the first import, so the desktop's post-load focus report is not
// missed by a chat that mounts later.
start();

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function read(): boolean {
  return windowFocused;
}

/** For code outside a render: the current answer, and its changes. */
export const isWindowFocused = read;
export const subscribeWindowFocus = subscribe;

/**
 * Whether the window is both visible and focused. On macOS,
 * `document.visibilityState` stays `"visible"` even when another app covers
 * the window, so background pollers and watchdogs gate on this combined state.
 */
export function isWindowActive(): boolean {
  return (typeof document === "undefined" || document.visibilityState === "visible")
    && isWindowFocused();
}

export function subscribeWindowActive(listener: () => void): () => void {
  const unsubscribeFocus = subscribeWindowFocus(listener);
  if (typeof document === "undefined") return unsubscribeFocus;
  document.addEventListener("visibilitychange", listener);
  return () => {
    unsubscribeFocus();
    document.removeEventListener("visibilitychange", listener);
  };
}

export function useWindowFocused(): boolean {
  return useSyncExternalStore(subscribe, read, () => true);
}
