/**
 * The prompt typed in the site's box: its draft in this browser, and the
 * hand-off to DAEX Web. The words are the visitor's. They are kept here only,
 * travel after the `#` (`sitePrompt.ts`), and never go into analytics, a
 * query string or an error. The site never reads a prompt from its own address.
 */
import {
  parseSitePrompt,
  SITE_PROMPT_KEEP_MS,
  SITE_PROMPT_MAX_CHARS,
  sitePromptHash,
  type SitePrompt,
  type SitePromptComputer,
} from "../../../desktop/src/shared/sitePrompt";
import { decorateWebClientLinkWithGravity } from "./gravityPixel";
import { LINKS } from "./links";
import { isMarketingAnalyticsEnabled } from "./marketingAnalyticsBrowser";
import { CLOUD_SIGNUP_HREF } from "./planLinks";
import { decorateWebClientLinkWithPromo } from "./promoCode";
import { decorateWebClientLink } from "./signupSource";

/** `model` and `computer` are null until the visitor picks one, so each page keeps its own default. */
export type HomePromptDraft = { prompt: string; model: string | null; computer: SitePromptComputer | null };

const EMPTY: HomePromptDraft = { prompt: "", model: null, computer: null };
const DRAFT_KEY = "daex.home-prompt.v1";
/** This tab's prompt after it was handed over: Back brings it back, and so does a page that never left (`handOffUndone`). */
const SENT_KEY = "daex.home-prompt-sent.v1";
/** Longer text than DAEX Web takes stays in the box, but a huge paste is not kept. */
const KEEP_MAX_CHARS = 5 * SITE_PROMPT_MAX_CHARS;
/** Set by `index.html`: "true" once DAEX Web said this browser is signed in, "opened" after a link into it. */
const OPENED_APP_KEY = "daex.opened-web-app.v1";

let draft: HomePromptDraft | null = null;
/** The draft as it was handed over, until the page is left or the draft changes. */
let handedOver: HomePromptDraft | null = null;

function parseKept(raw: string | null): HomePromptDraft | null {
  if (!raw) return null;
  try {
    const row = JSON.parse(raw) as Record<string, unknown> | null;
    const age = Date.now() - (typeof row?.at === "number" ? row.at : 0);
    if (!row || typeof row.prompt !== "string" || age > SITE_PROMPT_KEEP_MS || age < -600_000) return null;
    return {
      prompt: row.prompt,
      model: typeof row.model === "string" ? row.model : null,
      computer: row.computer === "linux" || row.computer === "mac" ? row.computer : null,
    };
  } catch {
    return null;
  }
}

/** Reads one kept draft; anything old or unreadable is deleted. */
function read(storage: () => Storage, key: string): HomePromptDraft | null {
  try {
    const raw = storage().getItem(key);
    const kept = parseKept(raw);
    if (raw && !kept) storage().removeItem(key);
    return kept;
  } catch {
    return null;
  }
}

function write(storage: () => Storage, key: string, value: HomePromptDraft | null): void {
  try {
    const empty = !value || (!value.prompt && !value.model && !value.computer) || value.prompt.length > KEEP_MAX_CHARS;
    if (empty) storage().removeItem(key);
    else storage().setItem(key, JSON.stringify({ ...value, at: Date.now() }));
  } catch {
    // Storage blocked or full: kept for this page only.
  }
}

const local = () => window.localStorage;
const session = () => window.sessionStorage;

/** Back from DAEX Web, or DAEX Web never opened: the page was reloaded, or went on to another of this site's pages. */
function handOffUndone(): boolean {
  const entry = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (entry?.type === "back_forward" || entry?.type === "reload") return true;
  return document.referrer.startsWith(`${window.location.origin}/`);
}

/** The draft kept in this browser, read once a page load and then kept in memory across pages. */
export function homePromptDraft(): HomePromptDraft {
  if (draft) return draft;
  const sent = read(session, SENT_KEY);
  write(session, SENT_KEY, null);
  draft = read(local, DRAFT_KEY);
  if (!draft && sent && handOffUndone()) {
    draft = sent;
    write(local, DRAFT_KEY, sent);
  }
  draft ??= EMPTY;
  return draft;
}

export function keepHomePromptDraft(change: Partial<HomePromptDraft>): void {
  draft = { ...homePromptDraft(), ...change };
  handedOver = null;
  write(local, DRAFT_KEY, draft);
}

/** The page is being left. After a hand-off, DAEX Web has the prompt, so this browser's copy goes. */
function onPageHide(): void {
  if (!handedOver) return;
  write(session, SENT_KEY, handedOver);
  write(local, DRAFT_KEY, null);
}

/** Back from the browser's page cache: the box still holds the words, so they are a draft again. */
function onPageShow(event: PageTransitionEvent): void {
  if (!event.persisted || !handedOver) return;
  write(session, SENT_KEY, null);
  write(local, DRAFT_KEY, handedOver);
  handedOver = null;
}

/** The page did not leave after all, or the visitor went elsewhere on this site: the words are a draft again. */
export function cancelHomePromptHandOff(): void {
  handedOver = null;
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("pageshow", onPageShow);
}

/** DAEX Web told this site that this browser is signed in, so the site asks for no sign-in. */
export function signedInOnWebApp(): boolean {
  try {
    return window.localStorage.getItem(OPENED_APP_KEY) === "true";
  } catch {
    return false;
  }
}

function promptId(): string {
  // `randomUUID` exists only on secure pages.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The sign-up link with everything a pressed link carries: first touch, campaign, ad click, promo code, opt-out. */
function webAppHref(): string {
  const link = document.createElement("a");
  link.href = CLOUD_SIGNUP_HREF;
  decorateWebClientLink(link, LINKS.webClient, isMarketingAnalyticsEnabled());
  decorateWebClientLinkWithGravity(link, LINKS.webClient);
  decorateWebClientLinkWithPromo(link);
  const url = new URL(link.href);
  if (import.meta.env.DEV) {
    // Local previews open the local DAEX Web, never the live one.
    const local = new URL((import.meta.env.VITE_DAEX_WEB_APP_URL as string | undefined) ?? "http://127.0.0.1:5288/?mockWeb=1");
    url.searchParams.forEach((value, key) => local.searchParams.set(key, value));
    return local.toString();
  }
  return url.toString();
}

/**
 * Opens DAEX Web in this tab with the prompt. False when there is nothing it
 * could take. A null `computer` stays out of the link, and DAEX Web uses its own.
 */
export function openWebAppWithPrompt(choice: Omit<SitePrompt, "id" | "computer"> & { computer: SitePromptComputer | null }): boolean {
  const prompt = parseSitePrompt({ ...choice, id: promptId() });
  if (!prompt) return false;
  // Offline, DAEX Web cannot open: the words stay a draft.
  if (navigator.onLine) {
    handedOver = homePromptDraft();
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
  }
  try {
    if (!window.localStorage.getItem(OPENED_APP_KEY)) window.localStorage.setItem(OPENED_APP_KEY, "opened");
  } catch {
    // Only remembers that the web app was opened from here.
  }
  const { computer: _unknown, ...withoutComputer } = prompt;
  // DAEX Web reads the link with `parseSitePrompt`, which fills in a computer that is not there.
  const sent = choice.computer ? prompt : (withoutComputer as SitePrompt);
  window.location.assign(`${webAppHref()}#${sitePromptHash(sent)}`);
  return true;
}
