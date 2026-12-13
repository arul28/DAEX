import { useEffect } from "react";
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
        <Route path="/_og" element={<OgImage />} />
        <Route path="/open" element={<OpenPage />} />
        <Route path="/pair" element={<PairPage />} />
        {/* The one page every "get the iPhone app" link opens. */}
        <Route path="/ios" element={<IosPage />} />
        <Route path="/pricing" element={<PricingPage />} />
        {PRODUCT_ROUTES.map(({ path, Page }) => (
          <Route key={path} path={path} element={<Page />} />
        ))}
        {/* Until the Scouts page ships: the home page's Scouts section. */}
        {/* ADE Cloud invites, opened from the link an account shares. */}
        <Route path="/invite/:code" element={<InvitePage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </AnimatePresence>
  );
}
