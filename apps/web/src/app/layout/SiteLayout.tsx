import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { DxNav } from "../../components/dx/DxNav";
import { DxFooter } from "../../components/dx/DxFooter";
import { PRODUCT_ROUTE_META } from "../pages/product/routeMeta";

const PRODUCT_PATHS = new Set<string>(PRODUCT_ROUTE_META.map((route) => route.path));

/** Pages in the light editorial system (`styles/redesign.css`); the rest keep the dark one. */
export function isLightPage(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, "") || "/";
  return path === "/" || path === "/pricing" || path === "/ios" || PRODUCT_PATHS.has(path);
}

export function SiteLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  // /_og is a bare 1200×630 card for screenshotting, and /open is a hand-off
  // screen that looks like the ADE app's own start screens. Both skip the
  // header and footer every other page shares.
  const bare = pathname === "/_og" || pathname === "/open";
  if (isLightPage(pathname)) {
    return (
      <div className="dx flex min-h-screen flex-col">
        <DxNav />
        <main id="main" className="flex-1">
          {children}
        </main>
        <DxFooter />
      </div>
    );
  }

  if (bare) {
    return (
      <div className="flex min-h-screen flex-col">
        <main id="main" className="flex-1">
          {children}
        </main>
      </div>
    );
  }
  // Every other page (privacy, terms, invite, pair, not found) keeps its own dark content under the same header and footer.
  return (
    <div className="dx flex min-h-screen flex-col">
      <DxNav />
      <main id="main" className="flex-1 pt-[calc(var(--dx-nav-h)+12px)] text-white">
        {children}
      </main>
      <DxFooter />
    </div>
  );
}
