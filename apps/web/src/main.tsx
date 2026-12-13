import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app/App";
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
  // `/` and `/pricing` arrive prerendered (`scripts/prerender.mjs`): keep that markup.
  const here = window.location.pathname.replace(/\/+$/, "") || "/";
  if (root.dataset.prerendered === here) {
    ReactDOM.hydrateRoot(root, app);
  } else {
    root.replaceChildren();
    ReactDOM.createRoot(root).render(app);
  }
}
