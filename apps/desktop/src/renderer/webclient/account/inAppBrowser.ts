/**
 * Detects embedded social/in-app webviews where Google OAuth refuses sign-in
 * with `403 disallowed_useragent`, and builds a safe Android Chrome intent URL
 * so visitors can open the sign-in page in a real browser.
 */

export const IN_APP_BROWSER_GOOGLE_HINT =
  "Google sign-in doesn't work inside this app's browser. Open in Safari/Chrome, or sign in with GitHub or email.";

const EMBEDDED_WEBVIEW_UA =
  /(?:Twitter|(?:^|[\s(])X\/\d|\bFB(?:AN|AV)\b|\bInstagram\b|\bLinkedInApp\b)/i;
const ANDROID_UA = /\bAndroid\b/i;
const ANDROID_WEBVIEW_TOKEN = /;\s*wv\)/i;

function resolveUserAgent(userAgent?: string): string {
  if (typeof userAgent === "string") return userAgent;
  return typeof navigator !== "undefined" ? (navigator.userAgent ?? "") : "";
}

/** True when the User-Agent belongs to an embedded in-app browser (X/Twitter, Facebook, Instagram, LinkedIn, Android WebView). */
export function isEmbeddedInAppBrowser(userAgent?: string): boolean {
  const ua = resolveUserAgent(userAgent);
  if (!ua) return false;
  if (EMBEDDED_WEBVIEW_UA.test(ua)) return true;
  return ANDROID_UA.test(ua) && ANDROID_WEBVIEW_TOKEN.test(ua);
}

export function isAndroidUserAgent(userAgent?: string): boolean {
  return ANDROID_UA.test(resolveUserAgent(userAgent));
}

/** Builds a safe `intent://` link targeting Chrome on Android for an `http:` or `https:` URL. */
export function androidChromeIntentUrl(href: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const scheme = parsed.protocol.slice(0, -1);
  // Keep fragment out of the pre-#Intent portion so `#` never splits Intent.parseUri;
  // fallback URL still preserves the full href.
  return `intent://${parsed.host}${parsed.pathname}${parsed.search}#Intent;scheme=${scheme};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(parsed.href)};end`;
}
