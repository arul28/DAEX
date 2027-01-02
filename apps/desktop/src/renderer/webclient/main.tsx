import React from "react";
import { createRoot } from "react-dom/client";
import "./gate.css";
import jetbrainsMonoUrl from "../../../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url";
import geistVariableUrl from "../../../node_modules/geist/dist/fonts/geist-sans/Geist-Variable.woff2?url";
import geistMonoVariableUrl from "../../../node_modules/geist/dist/fonts/geist-mono/GeistMono-Variable.woff2?url";
import { WebClientBoot } from "./shell/WebClientBoot";
import { WebBootErrorBoundary } from "./shell/WebBootErrorBoundary";
import { installScrollingIndicator } from "../lib/scrollingIndicator";
import { installAnimationPhaseAlignment } from "../lib/animationPhaseAlignment";
import { isAdeUnavailableError } from "../lib/adeAvailability";
import { takeSitePromptFromAddress } from "../lib/sitePromptArrival";
import { installStaleChunkReload, isChunkLoadFailure, withOptionalChunkImport } from "../lib/staleChunkReload";
import { rememberSignupSourceFromUrl, resolveWebGravityRegion } from "./preConnectAnalytics";

// A prompt typed on daex.dev arrives after the `#`. It leaves the address bar
// before analytics, error reports or the router can read it.
takeSitePromptFromAddress(true);
window.addEventListener("hashchange", () => takeSitePromptFromAddress(false));

// Mark web-client mode before any renderer module loads, so desktop-only chrome
// (extra tabs, onboarding tour, native window controls, updater) hides cleanly.
window.__adeWebClient = true;

// window.ade must exist before any renderer module (loaded later by the App) is
// evaluated. Install a pending placeholder; the shell overwrites it with the
// sync-backed adapter's implementation once a machine + project are connected.
Object.defineProperty(window, "ade", {
  configurable: true,
  writable: true,
  value: { __adeWebClientPending: true },
});

(function injectFontFaces() {
  const style = document.createElement("style");
  style.dataset.adeFonts = "true";
  style.textContent = `
    @font-face {
      font-family: 'JetBrains Mono';
      src: url('${jetbrainsMonoUrl}') format('woff2');
      font-weight: 100 800;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Geist';
      src: url('${geistVariableUrl}') format('woff2');
      font-weight: 100 900;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Geist Mono';
      src: url('${geistMonoVariableUrl}') format('woff2');
      font-weight: 100 900;
      font-style: normal;
      font-display: swap;
    }
  `;
  document.head.appendChild(style);
})();

// Default the palette to dark (the :root default) until the mounted App applies
// the user's persisted theme.
document.documentElement.setAttribute("data-theme", document.documentElement.getAttribute("data-theme") ?? "dark");

// The marketing site's first-touch slug (`?daex_src=`) and button
// (`?daex_entry=`), kept for the sign-up before the shell rewrites the address bar.
rememberSignupSourceFromUrl();
resolveWebGravityRegion();

// Scrollbars show only while you scroll the region under the pointer.
installScrollingIndicator();
installAnimationPhaseAlignment();

// A fire-and-forget call to a desktop-only `window.ade` member rejects with
// AdeUnavailableError. Nobody is waiting on it, so it is not an error worth a
// console line or a crash report.
window.addEventListener("unhandledrejection", (event) => {
  if (isAdeUnavailableError(event.reason)) event.preventDefault();
  // Background dynamic imports after a deploy must not force-reload an active
  // workspace; foreground routes and boot boundaries handle required reloads.
  else if (isChunkLoadFailure(event.reason)) {
    event.preventDefault();
    console.warn("[ade-web] suppressed background chunk load failure without reloading", event.reason);
  }
});
installStaleChunkReload();

createRoot(document.getElementById("root") as HTMLElement).render(
  <WebBootErrorBoundary>
    <WebClientBoot />
  </WebBootErrorBoundary>,
);

// Error tracking and privacy-masked session replay after the first paint, as their own chunks.
// `startSessionReplay` always installs consent/identity listeners while `getWebClientReplayConfig`
// prevents loading `posthog-js` or recording until analytics is enabled and human-verified.
const startDeferredTelemetry = () => {
  void withOptionalChunkImport(() => import("./sentry")).then((module) => module.initWebClientSentry()).catch(() => undefined);
  void withOptionalChunkImport(() => import("../lib/sessionReplay")).then((module) => module.startSessionReplay()).catch(() => undefined);
};
if ("requestIdleCallback" in window) window.requestIdleCallback(startDeferredTelemetry, { timeout: 3_000 });
else setTimeout(startDeferredTelemetry, 1_000);
