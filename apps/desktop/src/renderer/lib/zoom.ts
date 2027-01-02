import { isMac } from "./platform";
import { isWebClientMode } from "./webClientMode";
import { zoomFactorForDisplay } from "../../shared/displayZoom";

export * from "./zoomLevel";

/**
 * Physical clearance (in DIP) reserved at the start of the title bar for the
 * native macOS traffic lights. Matches the legacy 80px CSS value at the default
 * zoom (80px × factor 1.1 ≈ 88 DIP).
 */
export const SHELL_HEADER_TRAFFIC_LIGHT_DIP = 88;

/**
 * CSS px to reserve at the start of the title bar so the macOS traffic lights
 * clear the ADE logo at the given display zoom.
 *
 * Electron's `webFrame` zoom scales the whole renderer, but the native traffic
 * lights are drawn by the OS at a fixed screen position and do NOT scale. A
 * static CSS reservation therefore shrinks on screen as the page zooms out,
 * letting the logo slide under the lights. Dividing the fixed DIP clearance by
 * the live zoom factor keeps the on-screen reservation constant at every level.
 */
export function shellHeaderInsetPx(displayZoom: number): number {
  const factor = zoomFactorForDisplay(displayZoom);
  if (!Number.isFinite(factor) || factor <= 0) {
    return SHELL_HEADER_TRAFFIC_LIGHT_DIP;
  }
  return Math.round(SHELL_HEADER_TRAFFIC_LIGHT_DIP / factor);
}

/**
 * Sync the title bar's start padding to the current zoom so the macOS traffic
 * lights never overlap the logo. No-op off macOS (no native traffic lights) and
 * outside a DOM; there the static `--shell-header-inset-start` default stands.
 *
 * Writes `--shell-header-inset-start` (the macOS clearance token the header
 * reads with `--shell-header-padding-start` as its fallback), not the padding
 * token itself. Only `<html>` carries `data-theme`; the inset token is also
 * declared on `<html>`, so an inline value on the same element wins. See the
 * platform-inset block in index.css.
 */
export function applyShellHeaderInset(displayZoom: number): void {
  if (!isMac) return;
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty(
    "--shell-header-inset-start",
    // A browser tab has no traffic lights to clear.
    isWebClientMode() ? "var(--shell-header-padding-start)" : `${shellHeaderInsetPx(displayZoom)}px`,
  );
}
