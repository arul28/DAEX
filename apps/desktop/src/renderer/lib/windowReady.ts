import { releaseBootShell } from "./bootShell";

/**
 * Signals Electron main that this window's initial interactive surface has
 * committed and painted, so a window created with `show: false` reveals only
 * once input controls are live (avoiding both blank boot flashes and OS
 * keystroke buffering before `<textarea>` mounts).
 *
 * Idempotent per page load.
 */
let notified = false;
let mounted = false;
let pendingTimer: number | null = null;
let fallbackTimer: number | null = null;

function sendNow(): void {
  if (notified) return;
  notified = true;
  if (fallbackTimer != null) {
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  try {
    window.ade?.app?.notifyRendererReady?.();
  } catch {
    // Best-effort boot signal.
  }
}

export function notifyDesktopWindowReady(): void {
  // Only a mounted surface can retire a draft. A slow Work import can
  // outlast the reveal timeout and still claim the original input.
  if (mounted || pendingTimer != null || typeof window === "undefined") return;
  // Do not gate on `requestAnimationFrame`: on macOS Chromium pauses rAF on a
  // `show: false` BrowserWindow until `win.show()` runs. A macrotask after
  // React's commit lets layout/paint flush without stalling on hidden rAF.
  pendingTimer = window.setTimeout(() => {
    pendingTimer = null;
    mounted = true;
    releaseBootShell();
    sendNow();
  }, 0);
}

export function scheduleDesktopWindowReadyFallback(delayMs = 900): () => void {
  if (notified || pendingTimer != null || typeof window === "undefined") return () => {};
  if (fallbackTimer != null) window.clearTimeout(fallbackTimer);
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = null;
    sendNow();
  }, delayMs);
  return () => {
    if (fallbackTimer != null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };
}
