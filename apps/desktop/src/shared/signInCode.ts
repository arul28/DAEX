import { SITE_ATTRIBUTION_HOP_URL, WEB_CLIENT_BASE_URL, WEB_CLIENT_SIGN_IN_PATH } from "./webClientUrl";

/** The web app's param for a held invite or promo code (`WebClientBoot`). */
export const SIGN_IN_CODE_PARAM = "invite";

/**
 * A desktop sign-in's URL with the code typed on the desktop, so an account
 * made on that page has it, and so it wins over a code the browser kept from
 * an ad's link: `daex.dev/continue` never replaces one (`withSiteAttributionHop`).
 * Any other URL comes back as it was.
 */
export function withSignInCode(signInUrl: string, code: string | null): string {
  if (!code) return signInUrl;
  try {
    const url = new URL(signInUrl);
    const hop = new URL(SITE_ATTRIBUTION_HOP_URL);
    const viaHop = url.origin === hop.origin && url.pathname === hop.pathname;
    const page = viaHop ? new URL(url.searchParams.get("to") ?? "") : url;
    if (page.origin !== new URL(WEB_CLIENT_BASE_URL).origin || page.pathname !== WEB_CLIENT_SIGN_IN_PATH) return signInUrl;
    page.searchParams.set(SIGN_IN_CODE_PARAM, code);
    if (!viaHop) return page.toString();
    url.searchParams.set("to", page.toString());
    return url.toString();
  } catch {
    return signInUrl;
  }
}
