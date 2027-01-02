/**
 * Detects embedded social/in-app webviews where Google OAuth refuses sign-in
 * with `403 disallowed_useragent`, and builds a safe Android Chrome intent URL
 * so visitors can open the sign-in page in a real browser.
 */

export const IN_APP_BROWSER_GOOGLE_HINT =
  "Google sign-in doesn't work inside this app's browser. Open in Safari/Chrome, or sign in with GitHub or email.";

const EMBEDDED_WEBVIEW_UA =
  /(?:Twitter|(?:^|[\s(])X\/\d|\bFB(?:AN|AV)\b|\bInstagram\b|\bLinkedInApp\b)/i;
/** Every iOS browser, and Apple's own web sheet, names itself after `AppleWebKit`; a bare web view inside an app does not. */
const IOS_WEBKIT_UA = /\b(?:iPhone|iPad|iPod)\b.*\bAppleWebKit\b/i;
const IOS_BROWSER_TOKEN = /\b(?:Safari|CriOS|FxiOS|EdgiOS|OPiOS)\b/i;
const ANDROID_UA = /\bAndroid\b/i;
const ANDROID_WEBVIEW_TOKEN = /;\s*wv\)/i;

function resolveUserAgent(userAgent?: string): string {
  if (typeof userAgent === "string") return userAgent;
  return typeof navigator !== "undefined" ? (navigator.userAgent ?? "") : "";
}

/** A web app opened from the iPhone's Home Screen: it has no Safari token either, and is no other app's browser. */
function isHomeScreenWebApp(): boolean {
  if (typeof window === "undefined") return false;
  return (navigator as Navigator & { standalone?: boolean }).standalone === true
    || window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/** True when the User-Agent belongs to an embedded in-app browser (X/Twitter, Facebook, Instagram, LinkedIn, any other iOS or Android web view). */
export function isEmbeddedInAppBrowser(userAgent?: string): boolean {
  const ua = resolveUserAgent(userAgent);
  if (!ua) return false;
  if (EMBEDDED_WEBVIEW_UA.test(ua)) return true;
  if (IOS_WEBKIT_UA.test(ua) && !IOS_BROWSER_TOKEN.test(ua)) return !isHomeScreenWebApp();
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
