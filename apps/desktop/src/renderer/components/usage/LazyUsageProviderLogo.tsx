import { useSyncExternalStore } from "react";
import { captureError } from "../../../shared/sentry/capture";
import type { UsageProvider } from "../../../shared/types";

type ToolLogosModule = typeof import("../terminals/ToolLogos");
let cachedToolLogos: ToolLogosModule | null = null;
let loading = false;
const waitingRings = new Set<() => void>();

function getToolLogos() {
  return cachedToolLogos;
}

function subscribeToToolLogos(notify: () => void) {
  if (cachedToolLogos) return () => {};
  waitingRings.add(notify);
  if (!loading) {
    loading = true;
    void import("../terminals/ToolLogos").then(
      (mod) => {
        cachedToolLogos = mod;
        loading = false;
        for (const update of waitingRings) update();
        waitingRings.clear();
      },
      (error: unknown) => {
        // Keep mounted rings subscribed so a later mount can retry for all of them.
        loading = false;
        captureError(error, {
          handled: true,
          tags: { area: "usage_provider_logo" },
          fingerprint: ["usage_provider_logo", "import_failed"],
        });
      },
    );
  }
  return () => {
    waitingRings.delete(notify);
  };
}

/**
 * Lazy provider logo for usage rings so TopBar and Home do not eagerly pull
 * `ToolLogos.tsx` -> `ProviderLogos.tsx` (240 KB) on initial workspace boot.
 */
export function LazyUsageProviderLogo({ provider, size = 14 }: { provider: UsageProvider; size?: number }) {
  const mod = useSyncExternalStore(subscribeToToolLogos, getToolLogos, () => null);
  if (!mod) return null;
  const Logo = mod.usageProviderLogo(provider);
  return <Logo size={size} />;
}
