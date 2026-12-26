import { brandDocument, escapeHtml } from "../../../../../account-directory/src/brandPage";
import { BRAND } from "../../../shared/brand";

/** Headers of a page that a local sign-in listener answers the browser with. The page loads nothing. */
export const SIGN_IN_RETURN_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
} as const;

/**
 * The browser tab a Linear or MCP sign-in ends on: the same glass card as
 * DAEX's own sign-in. "Open DAEX" only brings the app forward.
 */
export function signInReturnPage(input: { title: string; detail: string }): string {
  return brandDocument({
    title: input.title,
    card: `<p class="sub">${escapeHtml(input.detail)}</p>
<a class="primary" href="${BRAND.LINK_SCHEME_FOR_NEW_LINKS}://open/home">Open ${BRAND.NAME}</a>`,
  });
}
