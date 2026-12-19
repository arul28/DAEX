import type { ReactNode } from "react";
import { MotionConfig } from "framer-motion";
import { SiteLayout } from "./layout/SiteLayout";
import { pageTransition } from "../lib/motion";
import { MarketingAnalyticsBridge } from "../components/MarketingAnalyticsBridge";
import { PromoCodeBar } from "../components/PromoCodeBar";
import { InstallDialogProvider } from "../components/install/InstallDialogProvider";

/** Shared site chrome inside a router: the browser's (`App.tsx`) or the prerender's (`entry-server.tsx`). */
export function AppContent({ routes }: { routes: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={pageTransition}>
      <MarketingAnalyticsBridge />
      <InstallDialogProvider>
        <SiteLayout>{routes}</SiteLayout>
        <PromoCodeBar />
      </InstallDialogProvider>
    </MotionConfig>
  );
}
