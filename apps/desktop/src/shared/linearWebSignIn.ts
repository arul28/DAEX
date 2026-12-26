/**
 * Linear's browser sign-in for DAEX Web. Linear returns every phone and web
 * sign-in to one registered address, the webhook relay's `/linear/oauth/callback`.
 * The computer that makes the sign-in puts a mark in front of its `state`, and
 * the relay sends the browser on by that mark alone: to one of the pages below,
 * or to the phone app when there is no mark. No address in a request counts.
 */
const WEB_RETURN_ORIGINS: Readonly<Record<string, string>> = {
  "web-ade": "https://app.ade-app.dev",
  "web-daex": "https://app.daex.dev",
};

/** DAEX Web's page that takes Linear's answer (`renderer/linear-return.html`). */
const LINEAR_WEB_RETURN_PATH = "/linear-return";

/** The mark for a sign-in that started on this DAEX Web origin. Null when Linear's answer can't come back to it. */
export function linearWebStateMark(origin: unknown): string | null {
  return Object.keys(WEB_RETURN_ORIGINS).find((mark) => WEB_RETURN_ORIGINS[mark] === origin) ?? null;
}

/** The page a marked state goes back to. Null for the phone's states, which have no mark. */
export function linearWebReturnPage(state: string): string | null {
  const mark = state.slice(0, Math.max(0, state.indexOf(".")));
  return Object.hasOwn(WEB_RETURN_ORIGINS, mark) ? `${WEB_RETURN_ORIGINS[mark]}${LINEAR_WEB_RETURN_PATH}` : null;
}
