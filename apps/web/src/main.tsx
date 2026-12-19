import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
import { preloadClientRoute } from "./app/SiteRoutes";
import "./styles/globals.css";

// `index.html` sets `leaving` when it sends this visit to another address.
if (!document.documentElement.dataset.leaving) {
  const root = document.getElementById("root")!;
  // Scroll reveals hide only once this script can show them again (`styles/redesign.css`).
  document.documentElement.classList.add("dx-js");
  const app = (
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
  // `/`, `/pricing` and product pages arrive prerendered (`scripts/prerender.mjs`): keep that markup.
  const here = window.location.pathname.replace(/\/+$/, "") || "/";
  if (root.dataset.prerendered === here) {
    if (here === "/") {
      ReactDOM.hydrateRoot(root, app);
    } else {
      // Preload the matched prerendered subpage chunk before hydrating so
      // `SplitRoute` renders synchronously with zero Suspense flash or mismatch.
      void preloadClientRoute(here)
        .then(() => {
          ReactDOM.hydrateRoot(root, app);
        })
        .catch((error: unknown) => {
          console.warn("[ade-web] failed to preload prerendered route chunk; falling back to fresh render", error);
          root.replaceChildren();
          ReactDOM.createRoot(root).render(app);
        });
    }
  } else {
    root.replaceChildren();
    ReactDOM.createRoot(root).render(app);
  }
}
