import { BRAND } from "../../../../../desktop/src/shared/brand";

export type ProductRoutePath =
  | "/free"
  | "/cloud"
  | "/ios-apps"
  | "/scouts"
  | "/models"
  | "/prs"
  | "/testing"
  | "/desktop"
  | "/web"
  | "/upstream";

export type ProductRouteMeta = {
  path: ProductRoutePath;
  title: string;
  description: string;
};

/**
 * Lightweight product route metadata with zero page component imports so layout
 * code (`SiteLayout.tsx`) can check product paths without pulling every product
 * page module into the landing page's main client chunk.
 */
export const PRODUCT_ROUTE_META: readonly ProductRouteMeta[] = [
  { path: "/free", title: `Free AI coding models & cloud computers — ${BRAND.NAME}`, description: "7 free AI coding models (3 unlimited, no key needed), unlimited Small Linux cloud hours, 500 free cloud credits/mo, and $0 forever on your own computers." },
  { path: "/cloud", title: `${BRAND.CLOUD_NAME}: cloud computers for your agents`, description: "Linux and macOS computers in DAEX Cloud. Your agents keep working when your laptop is closed. Free to start." },
  { path: "/ios-apps", title: "Build and ship iOS apps without a Mac", description: "Build iOS apps without a Mac: preview on a live Cloud iPhone, share an install link, and upload to TestFlight from Windows, Linux or a browser." },
  { path: "/scouts", title: BRAND.BOTS_NAME, description: "Scouts are always-on agents with their own computer, your apps, a memory and a schedule. Free on DAEX Cloud." },
  { path: "/models", title: `Agents and models in ${BRAND.NAME}`, description: "Claude Code, Codex, Grok Build and 9 more agents, with 200+ model providers and free models that need no key." },
  { path: "/prs", title: "From chat to merged PR", description: "Branches, checks, reviews, merges and automations in DAEX, with agents that fix what fails." },
  { path: "/testing", title: "Let agents test your app", description: "Agents use real browsers, simulators and screens, sign in for you and bring back proof." },
  { path: "/desktop", title: `${BRAND.NAME} for Mac, Windows and Linux`, description: "One app for every coding agent, on every computer you own. Free on your own computers." },
  { path: "/web", title: `${BRAND.NAME} in any browser`, description: "Every chat, computer and pull request in a browser tab. Nothing to install." },
  { path: "/upstream", title: `${BRAND.UPSTREAM_NAME}: give your spare AI to open source`, description: "Pick an open issue from an open source project. Your agent fixes it on a free cloud computer, and the pull request comes from your GitHub account." },
];
