import {
  Component,
  Fragment,
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type LazyExoticComponent,
  type ReactNode,
} from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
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
  "/free": () => import("./pages/product/FreePage").then((m) => ({ default: m.FreePage })),
  "/cloud": () => import("./pages/product/CloudPage").then((m) => ({ default: m.CloudPage })),
  "/ios-apps": () => import("./pages/product/IosAppsPage").then((m) => ({ default: m.IosAppsPage })),
  "/scouts": () => import("./pages/product/ScoutsPage").then((m) => ({ default: m.ScoutsPage })),
  "/models": () => import("./pages/product/ModelsPage").then((m) => ({ default: m.ModelsPage })),
  "/prs": () => import("./pages/product/PrsPage").then((m) => ({ default: m.PrsPage })),
  "/testing": () => import("./pages/product/TestingPage").then((m) => ({ default: m.TestingPage })),
  "/desktop": () => import("./pages/product/DesktopPage").then((m) => ({ default: m.DesktopPage })),
  "/web": () => import("./pages/product/WebPage").then((m) => ({ default: m.WebPage })),
  "/upstream": () => import("./pages/product/UpstreamPage").then((m) => ({ default: m.UpstreamPage })),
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

const SETTLE_MS = 3_000;
const VISITOR_SCROLLS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Mounted as a sibling of `<Lazy />` inside `<Suspense>` so its mount effect
 * runs immediately after a suspended chunk commits its DOM and can land on
 * `#hash` anchors (e.g. `/models#free`, `/desktop#tour`) on first navigation.
 * Fonts and live lists still move the page for a moment, so it aims again on
 * each change of the page's height until the visitor scrolls.
 */
function LazyRouteMountScroll() {
  const { hash } = useLocation();
  const hashRef = useRef(hash);
  hashRef.current = hash;

  useEffect(() => {
    const currentHash = hashRef.current;
    if (!currentHash) return;
    let height = 0;
    const aim = new ResizeObserver(() => {
      const now = document.documentElement.scrollHeight;
      if (now === height) return;
      height = now;
      scrollToHashTarget(currentHash);
    });
    const stop = () => {
      aim.disconnect();
      window.clearTimeout(timer);
      for (const type of VISITOR_SCROLLS) window.removeEventListener(type, stop);
    };
    const timer = window.setTimeout(stop, SETTLE_MS);
    for (const type of VISITOR_SCROLLS) window.addEventListener(type, stop, { passive: true });
    // The body keeps the window's height; `#main` is what grows.
    aim.observe(document.getElementById("main") ?? document.body);
    return stop;
  }, []);

  return null;
}

type RouteErrorBoundaryProps = {
  routeKey: LazyRouteKey;
  children: ReactNode;
};

type RouteErrorBoundaryState = {
  hasError: boolean;
  retryNonce: number;
};

/**
 * Isolates lazy route chunk failures inside `<SiteLayout>` so site navigation
 * stays intact and visitors can retry or reload without hitting a blank page.
 */
class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  state: RouteErrorBoundaryState = { hasError: false, retryNonce: 0 };

  static getDerivedStateFromError(): Partial<RouteErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidCatch(error: unknown): void {
    lazyRoutes.delete(this.props.routeKey);
    console.warn(`[ade-web] failed to load route chunk ${this.props.routeKey}`, error);
  }

  private handleRetry = () => {
    lazyRoutes.delete(this.props.routeKey);
    this.setState((prev) => ({ hasError: false, retryNonce: prev.retryNonce + 1 }));
  };

  private handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <section className="py-20">
          <div className="mx-auto max-w-2xl px-6">
            <div className="rounded-[26px] border border-border bg-card/60 p-10 shadow-glass-sm">
              <div className="text-sm font-semibold text-fg">Unable to load page</div>
              <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg">
                This page couldn’t finish loading.
              </h1>
              <p className="mt-3 text-sm leading-relaxed text-muted-fg">
                A network interruption or recent update prevented this section from loading. Try again or reload the page.
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={this.handleRetry}
                  className="inline-flex h-10 items-center justify-center rounded-full bg-fg px-5 text-sm font-medium text-bg transition hover:opacity-90"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="inline-flex h-10 items-center justify-center rounded-full border border-border bg-card px-5 text-sm font-medium text-fg transition hover:bg-muted/40"
                >
                  Reload page
                </button>
              </div>
            </div>
          </div>
        </section>
      );
    }
    return <Fragment key={this.state.retryNonce}>{this.props.children}</Fragment>;
  }
}

function SplitRouteContent({ routeKey }: { routeKey: LazyRouteKey }) {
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

function SplitRoute({ routeKey }: { routeKey: LazyRouteKey }) {
  return (
    <RouteErrorBoundary key={routeKey} routeKey={routeKey}>
      <SplitRouteContent routeKey={routeKey} />
    </RouteErrorBoundary>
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
        {/* Older clients linked to `/download`; redirect cleanly to `/desktop`. */}
        <Route path="/download" element={<Navigate to="/desktop" replace />} />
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
