import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
import { preloadClientRoute } from "./app/SiteRoutes";
import { dropOtherHero } from "./lib/homeBox";
import "./styles/globals.css";

// `index.html` sets `leaving` when it sends this visit to another address.
if (!document.documentElement.dataset.leaving) {
  const root = document.getElementById("root")!;
  const app = (
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
  // Scroll reveals hide only once React is ready to hydrate/mount observers
  // (`styles/redesign.css`), so slow chunk downloads never blank prerendered HTML.
  const enableScrollReveals = () => {
    document.documentElement.classList.add("dx-js");
  };
  // `/`, `/pricing` and product pages arrive prerendered (`scripts/prerender.mjs`): keep that markup.
  const here = window.location.pathname.replace(/\/+$/, "") || "/";
  if (root.dataset.prerendered === here) {
    if (here === "/") {
      enableScrollReveals();
      dropOtherHero(root);
      ReactDOM.hydrateRoot(root, app);
    } else {
      // Preload the matched prerendered subpage chunk before hydrating so
      // `SplitRoute` renders synchronously with zero Suspense flash or mismatch.
      void preloadClientRoute(here)
        .then(() => {
          enableScrollReveals();
          dropOtherHero(root);
          ReactDOM.hydrateRoot(root, app);
        })
        .catch((error: unknown) => {
          console.warn("[ade-web] failed to preload prerendered route chunk; falling back to fresh render", error);
          enableScrollReveals();
          root.replaceChildren();
          ReactDOM.createRoot(root).render(app);
        });
    }
  } else {
    enableScrollReveals();
    root.replaceChildren();
    ReactDOM.createRoot(root).render(app);
  }
}
