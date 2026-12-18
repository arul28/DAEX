import { BrowserRouter } from "react-router-dom";
import { MotionConfig } from "framer-motion";
import { SiteLayout } from "./layout/SiteLayout";
import { SiteRoutes } from "./SiteRoutes";
import { pageTransition } from "../lib/motion";
import { MarketingAnalyticsBridge } from "../components/MarketingAnalyticsBridge";
import { PromoCodeBar } from "../components/PromoCodeBar";
import { InstallDialogProvider } from "../components/install/InstallDialogProvider";

/** The site inside a router: the browser's (`App`) or the prerender's (`entry-server.tsx`). */
export function AppContent() {
  return (
    <MotionConfig reducedMotion="user" transition={pageTransition}>
      <MarketingAnalyticsBridge />
      <InstallDialogProvider>
        <SiteLayout>
          <SiteRoutes />
        </SiteLayout>
        <PromoCodeBar />
      </InstallDialogProvider>
    </MotionConfig>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AppContent />
    </BrowserRouter>
  );
}
