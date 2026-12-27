import { THIS_MACHINE_ID } from "../../../../shared/machineIdentity";
import { settingsRouteFor } from "../settingsManifest";

// getPressure is desktop IPC, even with a remote tab. Only this in-app
// shortcut overrides the project copy saved for ordinary Disk space visits.
export function localDiskRoute(hasProject = true): string {
  if (!hasProject) return settingsRouteFor("machines.disk", THIS_MACHINE_ID);
  const url = new URL(settingsRouteFor("storage.usage"), "ade://settings");
  url.searchParams.set("machine", THIS_MACHINE_ID);
  return url.pathname + url.search + url.hash;
}
