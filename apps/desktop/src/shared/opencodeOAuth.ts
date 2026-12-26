import { parseLoopbackUrl } from "./remoteLoopbackUrl";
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
 * OpenCode opens on its own computer (`http://localhost:…`), so only a browser
 * on that computer finishes it. Read from OpenCode 2.5.1. The other sign-ins
 * (OpenCode, xAI, GitHub Copilot) show a code and work in any browser.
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

/** ChatGPT also has a sign-in that shows a code; its label is all that tells it apart on every DAEX version. */
const DEVICE_CODE_LABEL = /\b(?:device|headless)\b/iu;

/** Whether this method is known to need a browser on the computer OpenCode runs on. */
export function openCodeSignInReturnsToLocalhost(
  providerId: string,
  method: Pick<OpenCodeProviderAuthMethod, "type" | "label">,
): boolean {
  return method.type === "oauth"
    && LOCALHOST_SIGN_IN_PROVIDER_IDS.has(providerId)
    && !DEVICE_CODE_LABEL.test(method.label);
}

/**
 * The same answer from a started sign-in's link, for a method the list above
 * does not know (a custom identity provider, a newer OpenCode).
 */
export function openCodeOAuthUrlReturnsToLocalhost(url: string): boolean {
  if (parseLoopbackUrl(url)) return true;
  try {
    return parseLoopbackUrl(new URL(url).searchParams.get("redirect_uri")) !== null;
  } catch {
    return false;
  }
}
