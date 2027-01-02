import type { OnboardingProjectDiscovery } from "../../../shared/types";
import { isAdeAvailable } from "../../lib/adeAvailability";

/**
 * One discovery per setup run, started as early as the flow knows it will
 * need it, so "Bring your projects in" usually opens with its list already
 * there. `fresh` starts over (a replay from the help menu).
 */
let discoveryPromise: Promise<OnboardingProjectDiscovery> | null = null;

export function prefetchOnboardingDiscovery(options: { fresh?: boolean } = {}): Promise<OnboardingProjectDiscovery> | null {
  const discover = window.ade.app.discoverOnboardingProjects;
  // The hosted web client has no local folders to discover.
  if (!isAdeAvailable(discover)) return null;
  if (options.fresh || !discoveryPromise) {
    discoveryPromise = discover().catch((error: unknown) => {
      discoveryPromise = null;
      throw error;
    });
  }
  return discoveryPromise;
}
