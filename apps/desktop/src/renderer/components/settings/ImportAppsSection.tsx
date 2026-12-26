import { isAdeAvailable } from "../../lib/adeAvailability";
import { T3ImportEntry } from "../onboarding/T3ImportEntry";
import { ModernRow } from "./primitives";

/** Settings › Your projects › Import from another app: each app DAEX can read on this computer. */
export function ImportAppsRow() {
  const available = isAdeAvailable(window.ade?.app?.t3Import);
  return (
    <ModernRow
      anchor="import-apps"
      title="Import from another app"
      hint="T3 Code: projects, chats and matching preferences. You choose what comes over, and nothing there changes."
      control={available ? <T3ImportEntry /> : <span className="ade-modern-muted">Not available in this window</span>}
    />
  );
}
