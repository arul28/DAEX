import { Route, Routes, useLocation } from "react-router-dom";
import { AnimatePresence } from "framer-motion";
import { HomePage } from "./pages/HomePage";
import { OpenPage } from "./pages/OpenPage";
import { PairPage } from "./pages/PairPage";
import { IosPage } from "./pages/IosPage";
import { InvitePage } from "./pages/InvitePage";
import { PricingPage } from "./pages/PricingPage";
import { PrivacyPage } from "./pages/PrivacyPage";
import { SecurityPage } from "./pages/SecurityPage";
import { TermsPage } from "./pages/TermsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { OgImage } from "../components/OgImage";
import { PRODUCT_ROUTES } from "./pages/product/pages";

/**
 * Synchronous route table for build-time SSR prerendering (`entry-server.tsx`).
 * Mirrors `SiteRoutes.tsx` without `React.lazy` so `renderToString` outputs the
 * complete page markup directly, while the client bundle code-splits every
 * non-home route.
 */
export function SiteRoutesServer() {
  const location = useLocation();

  return (
    <AnimatePresence mode="wait">
      <Routes location={location} key={location.pathname}>
        <Route path="/" element={<HomePage />} />
        <Route path="/_og" element={<OgImage />} />
        <Route path="/open" element={<OpenPage />} />
        <Route path="/pair" element={<PairPage />} />
        <Route path="/ios" element={<IosPage />} />
        <Route path="/pricing" element={<PricingPage />} />
        {PRODUCT_ROUTES.map(({ path, Page }) => (
          <Route key={path} path={path} element={<Page />} />
        ))}
        <Route path="/invite/:code" element={<InvitePage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AnimatePresence>
  );
}
