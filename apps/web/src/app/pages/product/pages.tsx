import type { ComponentType } from "react";
import { CloudPage } from "./CloudPage";
import { DesktopPage } from "./DesktopPage";
import { FreePage } from "./FreePage";
import { IosAppsPage } from "./IosAppsPage";
import { ModelsPage } from "./ModelsPage";
import { PrsPage } from "./PrsPage";
import { ScoutsPage } from "./ScoutsPage";
import { TestingPage } from "./TestingPage";
import { UpstreamPage } from "./UpstreamPage";
import { WebPage } from "./WebPage";
import { PRODUCT_ROUTE_META, type ProductRouteMeta, type ProductRoutePath } from "./routeMeta";

export type ProductRoute = ProductRouteMeta & { Page: ComponentType };

const PRODUCT_PAGE_COMPONENTS: Record<ProductRoutePath, ComponentType> = {
  "/free": FreePage,
  "/cloud": CloudPage,
  "/ios-apps": IosAppsPage,
  "/scouts": ScoutsPage,
  "/models": ModelsPage,
  "/prs": PrsPage,
  "/testing": TestingPage,
  "/desktop": DesktopPage,
  "/web": WebPage,
  "/upstream": UpstreamPage,
};

/** Every product page: its address, the title and description the prerender writes, and the page. Used by synchronous SSR prerender. */
export const PRODUCT_ROUTES: ProductRoute[] = PRODUCT_ROUTE_META.map((meta) => ({
  ...meta,
  Page: PRODUCT_PAGE_COMPONENTS[meta.path],
}));
