/**
 * A popped-out chat's startup (`main.tsx` picks it for its route). The same
 * page, preload and styles as a DAEX window, without the app shell.
 */
import { createRoot } from "react-dom/client";
import "../index.css";
import "./popout.css";
import { RendererErrorBoundary } from "../components/app/RendererErrorBoundary";
import { rendererPlatformAttribute } from "../lib/platform";
import { installCaretRest } from "../lib/caretRest";
import { injectFontFaces } from "../lib/fontFaces";
import { PopoutApp } from "./PopoutWindow";

document.documentElement.dataset.adePlatform = rendererPlatformAttribute();
injectFontFaces();
installCaretRest();

createRoot(document.getElementById("root")!).render(
  <RendererErrorBoundary>
    <PopoutApp />
  </RendererErrorBoundary>,
);
