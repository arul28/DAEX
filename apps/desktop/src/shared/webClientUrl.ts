import { buildDeeplink, type DeeplinkTarget } from "./deeplinks";
import { encodePairingQrUrl } from "./pairingQr";
import type { SyncPairingQrPayload } from "./types/sync";

export const WEB_CLIENT_BASE_URL = "https://app.ade-app.dev";

function withWebClientOrigin(rawUrl: string): string {
  const url = new URL(rawUrl);
  const base = new URL(WEB_CLIENT_BASE_URL);
  url.protocol = base.protocol;
  url.host = base.host;
  return url.toString();
}

export function buildWebClientUrl(target: DeeplinkTarget): string {
  return withWebClientOrigin(buildDeeplink(target, { form: "https" }));
}

// Still consumed by the runtime pairing-info commands and the CLI: the QR wire
// encoding remains a smart pairing URL even though no user-facing "pairing
// link" surface exists anymore.
export function buildWebClientPairUrl(payload: SyncPairingQrPayload): string {
  return withWebClientOrigin(encodePairingQrUrl(payload));
}

/**
 * ADE Web's own sign-in page, for a sign-in started on a computer (the desktop
 * app or `ade login`). It runs the Clerk sign-in in ADE's card, then goes on to
 * the authorize URL in `?continue=`, which comes back to that computer.
 */
import { WEB_CLIENT_SIGN_IN_PATH, WEB_CLIENT_SIGN_IN_RETURN_PATH } from "./webClientPaths";
export { WEB_CLIENT_SIGN_IN_PATH, WEB_CLIENT_SIGN_IN_RETURN_PATH } from "./webClientPaths";

export function buildWebClientSignInUrl(authorizeUrl: string): string {
  const url = new URL(WEB_CLIENT_SIGN_IN_PATH, WEB_CLIENT_BASE_URL);
  url.searchParams.set("continue", authorizeUrl);
  return url.toString();
}

/**
 * Names the client a sign-in page is opened for (`?surface=desktop|cli`), so a
 * sign-up made there records where it came from. Only DAEX Web's own
 * `/sign-in` page is changed; any other URL (Clerk's own page) comes back as
 * it was.
 */
export function withWebSignInSurface(signInUrl: string, surface: "desktop" | "cli"): string {
  try {
    const url = new URL(signInUrl);
    const base = new URL(WEB_CLIENT_BASE_URL);
    if (url.origin !== base.origin || url.pathname !== WEB_CLIENT_SIGN_IN_PATH) return signInUrl;
    url.searchParams.set("surface", surface);
    return url.toString();
  } catch {
    return signInUrl;
  }
}

/** The marketing site's hop page (`apps/web/index.html`, `/continue`). */
export const SITE_ATTRIBUTION_HOP_URL = "https://daex.dev/continue";

/**
 * Sends a desktop or CLI sign-in through `daex.dev/continue` first, which
 * adds the Gravity ad click this browser kept on daex.dev (`?daex_gr=`, see
 * `gravityAttribution.ts`) and goes straight on to DAEX Web's `/sign-in`. The
 * two sites are on different domains, so this is the only way a person who
 * downloaded DAEX after an ad can have their sign-up counted. The hop page
 * forwards only to DAEX Web's `/sign-in`. Any other URL comes back as it was.
 */
export function withSiteAttributionHop(signInUrl: string): string {
  try {
    const url = new URL(signInUrl);
    if (url.origin !== new URL(WEB_CLIENT_BASE_URL).origin || url.pathname !== WEB_CLIENT_SIGN_IN_PATH) return signInUrl;
    const hop = new URL(SITE_ATTRIBUTION_HOP_URL);
    hop.searchParams.set("to", url.toString());
    return hop.toString();
  } catch {
    return signInUrl;
  }
}
