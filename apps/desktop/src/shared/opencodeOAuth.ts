import { signInReturnOf } from "./signInReach";
import type { OpenCodeProviderAuthMethod } from "./types/config";

export function isAllowedOpenCodeOAuthUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol !== "http:") return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === "localhost"
      || hostname === "[::1]"
      || hostname === "::1"
      || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

/**
 * OpenCode integrations whose browser sign-in comes back to a port that
 * OpenCode opens on its own computer (`http://localhost:…`). The desktop app
 * passes that callback on to another computer; a web page cannot
 * (`signInReach.ts`). Read from OpenCode 2.5.1. The other sign-ins (OpenCode,
 * xAI, GitHub Copilot) show a code and work in any browser.
 */
const LOCALHOST_SIGN_IN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "digitalocean",
  "gitlab",
  "google-ai-plan",
  "litellm",
  "openai",
  "poe",
  "snowflake-cortex",
]);

/** The sign-in shows a code to type on the page, in place of a page that comes back by itself. Its label is all that tells it apart on every DAEX version. */
export function isDeviceCodeSignIn(label: string): boolean {
  return /\b(?:device|headless)\b/iu.test(label);
}

/** Whether this method is known to come back to a localhost address on the computer OpenCode runs on. */
export function openCodeSignInReturnsToLocalhost(
  providerId: string,
  method: Pick<OpenCodeProviderAuthMethod, "type" | "label">,
): boolean {
  return method.type === "oauth"
    && LOCALHOST_SIGN_IN_PROVIDER_IDS.has(providerId)
    && !isDeviceCodeSignIn(method.label);
}

/**
 * The same answer from a started sign-in's link, for a method the list above
 * does not know (a custom identity provider, a newer OpenCode).
 */
export function openCodeOAuthUrlReturnsToLocalhost(url: string): boolean {
  return signInReturnOf(url) !== "any-browser";
}
