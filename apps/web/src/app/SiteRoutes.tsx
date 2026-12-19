import { Suspense, lazy, useEffect, type ComponentType, type LazyExoticComponent } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { HomePage } from "./pages/HomePage";
import { PRODUCT_ROUTE_META, type ProductRoutePath } from "./pages/product/routeMeta";

type LazyRouteKey =
  | "/_og"
  | "/open"
  | "/pair"
  | "/ios"
  | "/pricing"
  | "/invite"
  | "/privacy"
  | "/security"
  | "/terms"
  | "*"
  | ProductRoutePath;

type RouteLoader = () => Promise<{ default: ComponentType }>;

const ROUTE_LOADERS: Record<LazyRouteKey, RouteLoader> = {
  "/_og": () => import("../components/OgImage").then((m) => ({ default: m.OgImage })),
  "/open": () => import("./pages/OpenPage").then((m) => ({ default: m.OpenPage })),
  "/pair": () => import("./pages/PairPage").then((m) => ({ default: m.PairPage })),
  "/ios": () => import("./pages/IosPage").then((m) => ({ default: m.IosPage })),
  "/pricing": () => import("./pages/PricingPage").then((m) => ({ default: m.PricingPage })),
  "/cloud": () => import("./pages/product/CloudPage").then((m) => ({ default: m.CloudPage })),
  "/ios-apps": () => import("./pages/product/IosAppsPage").then((m) => ({ default: m.IosAppsPage })),
  "/scouts": () => import("./pages/product/ScoutsPage").then((m) => ({ default: m.ScoutsPage })),
  "/models": () => import("./pages/product/ModelsPage").then((m) => ({ default: m.ModelsPage })),
  "/prs": () => import("./pages/product/PrsPage").then((m) => ({ default: m.PrsPage })),
  "/testing": () => import("./pages/product/TestingPage").then((m) => ({ default: m.TestingPage })),
  "/desktop": () => import("./pages/product/DesktopPage").then((m) => ({ default: m.DesktopPage })),
  "/web": () => import("./pages/product/WebPage").then((m) => ({ default: m.WebPage })),
  "/invite": () => import("./pages/InvitePage").then((m) => ({ default: m.InvitePage })),
  "/privacy": () => import("./pages/PrivacyPage").then((m) => ({ default: m.PrivacyPage })),
  "/security": () => import("./pages/SecurityPage").then((m) => ({ default: m.SecurityPage })),
  "/terms": () => import("./pages/TermsPage").then((m) => ({ default: m.TermsPage })),
  "*": () => import("./pages/NotFoundPage").then((m) => ({ default: m.NotFoundPage })),
};

const resolvedRoutes = new Map<LazyRouteKey, ComponentType>();
const lazyRoutes = new Map<LazyRouteKey, LazyExoticComponent<ComponentType>>();

function loadRouteComponent(routeKey: LazyRouteKey): Promise<{ default: ComponentType }> {
  const existing = resolvedRoutes.get(routeKey);
  if (existing) return Promise.resolve({ default: existing });
  return ROUTE_LOADERS[routeKey]().then((mod) => {
    resolvedRoutes.set(routeKey, mod.default);
    return mod;
  });
}

function lazyRouteComponent(routeKey: LazyRouteKey): LazyExoticComponent<ComponentType> {
  let cached = lazyRoutes.get(routeKey);
  if (!cached) {
    cached = lazy(() => loadRouteComponent(routeKey));
    lazyRoutes.set(routeKey, cached);
  }
  return cached;
}

function matchLazyRouteKey(pathname: string): LazyRouteKey | null {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (normalized === "/") return null;
  if (normalized in ROUTE_LOADERS && normalized !== "*" && normalized !== "/invite") {
    return normalized as LazyRouteKey;
  }
  if (/^\/invite\/[^/]+$/.test(normalized)) return "/invite";
  return "*";
}

/**
 * Preloads the matched client route chunk into the synchronous component cache
 * before `hydrateRoot` runs on prerendered subpages (`/pricing`, `/cloud`, etc.),
 * preventing any Suspense flash or hydration mismatch while keeping `/` free of
 * secondary-route JavaScript.
 */
export async function preloadClientRoute(pathname: string): Promise<void> {
  const routeKey = matchLazyRouteKey(pathname);
  if (!routeKey) return;
  await loadRouteComponent(routeKey);
}

function SplitRoute({ routeKey }: { routeKey: LazyRouteKey }) {
  const Resolved = resolvedRoutes.get(routeKey);
  if (Resolved) return <Resolved />;
  const Lazy = lazyRouteComponent(routeKey);
  return (
    <Suspense fallback={null}>
      <Lazy />
    </Suspense>
  );
}

function useScrollRestoration() {
  const location = useLocation();

  useEffect(() => {
    const { hash } = location;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

    // Allow the new route to render first.
    requestAnimationFrame(() => {
      if (hash) {
        const id = decodeURIComponent(hash.replace(/^#/, ""));
        const el = document.getElementById(id);
        if (el) {
          el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
          return;
        }
      }

      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    });
  }, [location]);
}

export function SiteRoutes() {
  const location = useLocation();
  useScrollRestoration();

  return (
    <AnimatePresence mode="wait">
      <Routes location={location} key={location.pathname}>
        <Route path="/" element={<HomePage />} />
        <Route path="/_og" element={<SplitRoute routeKey="/_og" />} />
        <Route path="/open" element={<SplitRoute routeKey="/open" />} />
        <Route path="/pair" element={<SplitRoute routeKey="/pair" />} />
        {/* The one page every "get the iPhone app" link opens. */}
        <Route path="/ios" element={<SplitRoute routeKey="/ios" />} />
        <Route path="/pricing" element={<SplitRoute routeKey="/pricing" />} />
        {PRODUCT_ROUTE_META.map(({ path }) => (
          <Route key={path} path={path} element={<SplitRoute routeKey={path} />} />
        ))}
        {/* Until the Scouts page ships: the home page's Scouts section. */}
        {/* ADE Cloud invites, opened from the link an account shares. */}
        <Route path="/invite/:code" element={<SplitRoute routeKey="/invite" />} />
        <Route path="/privacy" element={<SplitRoute routeKey="/privacy" />} />
        <Route path="/security" element={<SplitRoute routeKey="/security" />} />
        <Route path="/terms" element={<SplitRoute routeKey="/terms" />} />
        <Route path="*" element={<SplitRoute routeKey="*" />} />
      </Routes>
    </AnimatePresence>
  );
}
