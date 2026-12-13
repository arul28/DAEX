import { webAnalyticsAllowed } from "../preConnectAnalytics";

/**
 * The X (Twitter) ads "Sign up" conversion, sent once when this page completes
 * a new account. The id is the event's oct.js website tag id, set at build
 * time (`VITE_X_PIXEL_SIGNUP`); without it nothing is sent. It goes out as the
 * tag's own no-script request (`/i/adsct?txn_id=…`), so no X script runs on
 * this page, and only with the web client's analytics consent
 * (`webAnalyticsAllowed`: no opt-out, no Do Not Track, not automated).
 */
const X_TAG_ID = /^[a-z0-9]{1,16}$/i;
const SENT_KEY = "ade:web-x-signup-conversion-sent";

export function sendXSignupConversion(): void {
  if (typeof window === "undefined" || !webAnalyticsAllowed()) return;
  const tagId = (import.meta.env.VITE_X_PIXEL_SIGNUP as string | undefined)?.trim() ?? "";
  if (!X_TAG_ID.test(tagId)) return;
  try {
    if (window.sessionStorage.getItem(SENT_KEY)) return;
    window.sessionStorage.setItem(SENT_KEY, "1");
  } catch {
    // Without session storage a reload could send it again; X counts it once per click anyway.
  }
  const query = new URLSearchParams({ txn_id: tagId, p_id: "Twitter", tw_sale_amount: "0", tw_order_quantity: "0" });
  for (const host of ["https://analytics.twitter.com", "https://t.co"]) {
    // keepalive: the sign-up's next step navigates away at once.
    void fetch(`${host}/i/adsct?${query}`, {
      mode: "no-cors",
      credentials: "include",
      keepalive: true,
      referrerPolicy: "origin",
    }).catch(() => undefined);
  }
}
