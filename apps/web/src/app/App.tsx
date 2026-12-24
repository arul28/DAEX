import { BrowserRouter } from "react-router-dom";
import { AppContent } from "./AppShell";
import { SiteRoutes } from "./SiteRoutes";

export { AppContent };

export function App() {
  return (
    <BrowserRouter>
      <AppContent routes={<SiteRoutes />} />
    </BrowserRouter>
  );
}
