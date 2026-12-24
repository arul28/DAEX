/**
 * The prerender's entry (`scripts/prerender.mjs`): `/`, `/pricing` and the product pages as
 * HTML at build time, so the first response carries the real page for
 * search engines, link previews and a fast first paint. The browser then
 * hydrates the same tree (`main.tsx`).
 */
import React from "react";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { AppContent } from "./app/AppShell";
import { SiteRoutesServer } from "./app/SiteRoutesServer";
import { HOME_TITLE } from "./app/pages/HomePage";
import { PRICING_TITLE } from "./app/pages/PricingPage";
import { PRODUCT_ROUTES } from "./app/pages/product/pages";

// Pages without a dedicated card inherit the shared image and alt text in index.html.
const cardAlts: Record<string, string> = {
  "/cloud": "DAEX Cloud offers free Linux and macOS boxes. Two agents run a Linux checkout test and Xcode with an iPhone simulator.",
  "/ios-apps": "Build and ship iOS apps without a Mac. A DAEX Cloud iPhone preview beside App Store Connect and TestFlight.",
  "/models": "Free AI coding models in DAEX: GPT-6.2 Sol, GPT-6.1 Terra, DeepSeek, GLM and Muse Ember need no API key, with a fresh allowance every day. DAEX supports 13 agents and 200+ model providers.",
  "/scouts": "Always-on helpers work while you sleep. Fox, owl and penguin Scouts above a research report in DAEX Cloud.",
  "/testing": "DAEX agents test your app and record video proof. An agent tests a recipe app on a folding iPhone Duo.",
  "/upstream": "Give your spare AI to open source. An otter asks which open issue you want, above the DAEX Upstream issue list with its Launch button.",
};

export const PRERENDERED_PAGES: ReadonlyArray<{ path: string; file: string; title: string; description: string; cardAlt?: string }> = [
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
    cardAlt: cardAlts[route.path],
  })),
];

export function render(path: string): string {
  return renderToString(
    <React.StrictMode>
      <StaticRouter location={path}>
        <AppContent routes={<SiteRoutesServer />} />
      </StaticRouter>
    </React.StrictMode>,
  );
}
