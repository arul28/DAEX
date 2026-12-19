import { Suspense, lazy, useEffect, useRef, useState, type ComponentType, type LazyExoticComponent } from "react";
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
  return ROUTE_LOADERS[routeKey]()
    .then((mod) => {
      resolvedRoutes.set(routeKey, mod.default);
      return mod;
    })
    .catch((error: unknown) => {
      // React 18 caches rejected `React.lazy` wrappers forever; evict on chunk
      // load error so a subsequent navigation retries cleanly.
      lazyRoutes.delete(routeKey);
      throw error;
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

function scrollToHashTarget(hash: string): boolean {
  if (!hash) return false;
  const raw = hash.replace(/^#/, "");
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    id = raw;
  }
  const el = document.getElementById(id);
  if (!el) return false;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
  el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  return true;
}

/**
 * Mounted as a sibling of `<Lazy />` inside `<Suspense>` so its mount effect
 * runs immediately after a suspended chunk commits its DOM and can land on
 * `#hash` anchors (e.g. `/models#free`, `/desktop#tour`) on first navigation.
 */
function LazyRouteMountScroll() {
  const { hash } = useLocation();
  const hashRef = useRef(hash);
  hashRef.current = hash;

  useEffect(() => {
    const currentHash = hashRef.current;
    if (!currentHash) return;
    const raf = requestAnimationFrame(() => {
      scrollToHashTarget(currentHash);
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  return null;
}

function SplitRoute({ routeKey }: { routeKey: LazyRouteKey }) {
  // Snapshot the synchronous component at mount so first-time lazy navigation
  // stays inside `<Suspense><Lazy /></Suspense>` across same-route re-renders
  // (`#hash`, `?search`) instead of changing root element type and remounting.
  const [SyncComponent] = useState<ComponentType | null>(() => resolvedRoutes.get(routeKey) ?? null);
  if (SyncComponent) return <SyncComponent />;
  const Lazy = lazyRouteComponent(routeKey);
  return (
    <Suspense fallback={null}>
      <Lazy />
      <LazyRouteMountScroll />
    </Suspense>
  );
}

function useScrollRestoration() {
  const location = useLocation();

  useEffect(() => {
    const { hash } = location;

    // Allow the new route to render first.
    const raf = requestAnimationFrame(() => {
      if (scrollToHashTarget(hash)) return;
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    });
    return () => cancelAnimationFrame(raf);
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
