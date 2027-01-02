/**
 * A prompt typed on daex.dev, on its way to DAEX Web. The website puts it after
 * the `#` of the web app's address, which no server, log or referrer sees. DAEX
 * Web takes it off the address bar before anything else runs.
 *
 * The words are the visitor's: they never go into analytics, logs or errors.
 */

export const SITE_PROMPT_HASH_KEY = "daex_build";
export const SITE_PROMPT_MAX_CHARS = 8_000;
/** How long the site and the web app each keep a prompt nobody signed in for. */
export const SITE_PROMPT_KEEP_MS = 7 * 24 * 60 * 60_000;

export const SITE_PROMPT_SIGN_INS = ["github", "google", "apple", "email"] as const;
export type SitePromptSignIn = (typeof SITE_PROMPT_SIGN_INS)[number];
export type SitePromptComputer = "linux" | "mac";

export type SitePrompt = {
  /** One press of "Build it here": the same id is never sent twice. */
  id: string;
  prompt: string;
  /** A free model's alias, or null for the default one. */
  model: string | null;
  computer: SitePromptComputer;
  /** The sign-in picked on the website, started at once by DAEX Web. */
  signIn: SitePromptSignIn | null;
};

const ID = /^[a-z0-9-]{8,64}$/i;
const MODEL = /^[a-z0-9][a-z0-9._:/-]{0,79}$/i;

function toBase64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** Reads untrusted input: anything out of shape is null, never a partly read prompt. */
export function parseSitePrompt(value: unknown): SitePrompt | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const prompt = typeof row.prompt === "string" ? row.prompt.trim() : "";
  if (!prompt || prompt.length > SITE_PROMPT_MAX_CHARS) return null;
  if (typeof row.id !== "string" || !ID.test(row.id)) return null;
  return {
    id: row.id,
    prompt,
    model: typeof row.model === "string" && MODEL.test(row.model) ? row.model : null,
    computer: row.computer === "mac" ? "mac" : "linux",
    signIn: SITE_PROMPT_SIGN_INS.find((method) => method === row.signIn) ?? null,
  };
}

/** The part after `#` for a link into DAEX Web. */
export function sitePromptHash(prompt: SitePrompt): string {
  return `${SITE_PROMPT_HASH_KEY}=${toBase64Url(JSON.stringify(prompt))}`;
}

export function hasSitePromptHash(hash: string): boolean {
  return hash.replace(/^#/, "").startsWith(`${SITE_PROMPT_HASH_KEY}=`);
}

export function readSitePromptHash(hash: string): SitePrompt | null {
  if (!hasSitePromptHash(hash)) return null;
  try {
    return parseSitePrompt(JSON.parse(fromBase64Url(hash.replace(/^#/, "").slice(SITE_PROMPT_HASH_KEY.length + 1))));
  } catch {
    return null;
  }
}

const SITE_ORIGINS = new Set(["https://daex.dev", "https://www.daex.dev", "https://ade-app.dev", "https://www.ade-app.dev"]);

/**
 * Whether the browser says this page was opened from DAEX's own website.
 * Only then may a prompt send itself or start a sign-in: any other site can
 * link here with words of its own, and must never run an agent for somebody.
 * A page can hide its referrer but cannot claim another site's.
 */
export function isDaexSiteReferrer(referrer: string, allowLocal = false): boolean {
  try {
    const url = new URL(referrer);
    return SITE_ORIGINS.has(url.origin) || (allowLocal && (url.hostname === "127.0.0.1" || url.hostname === "localhost"));
  } catch {
    return false;
  }
}
