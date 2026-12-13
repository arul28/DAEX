/**
 * The prerender's entry (`scripts/prerender.mjs`): `/`, `/pricing` and the product pages as
 * HTML at build time, so the first response carries the real page for
 * search engines, link previews and a fast first paint. The browser then
 * hydrates the same tree (`main.tsx`).
 */
import React from "react";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { AppContent } from "./app/App";
import { HOME_TITLE } from "./app/pages/HomePage";
import { PRICING_TITLE } from "./app/pages/PricingPage";
import { PRODUCT_ROUTES } from "./app/pages/product/pages";

export const PRERENDERED_PAGES: ReadonlyArray<{ path: string; file: string; title: string; description: string }> = [
  {
    path: "/",
    file: "index.html",
    title: HOME_TITLE,
    description:
      "Every coding agent on every machine you own — free on your own computers, plus free cloud Linux, Mac and iOS simulators. Claude Code, Codex, Cursor, OpenCode and more.",
  },
  {
    path: "/pricing",
    file: "pricing.html",
    title: PRICING_TITLE,
    description:
      "DAEX is free on your own computers. DAEX Cloud plans: Free, Plus, Pro and Max, with credits for hosted Linux, the Cloud Mac and the Cloud iPhone.",
  },
  {
    path: "/ios",
    file: "ios.html",
    title: "DAEX for iPhone",
    description: "Follow coding agents, answer approvals and merge pull requests from the free DAEX iPhone app.",
  },
  ...PRODUCT_ROUTES.map((route) => ({
    path: route.path,
    file: `${route.path.slice(1)}.html`,
    title: route.title,
    description: route.description,
  })),
];

export function render(path: string): string {
  return renderToString(
    <React.StrictMode>
      <StaticRouter location={path}>
        <AppContent />
      </StaticRouter>
    </React.StrictMode>,
  );
}
