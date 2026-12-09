/**
 * The hosted web client's own PostHog path, for the steps before any computer
 * is connected: the page opening, the sign-in card, the sign-in itself, an
 * account with no computer yet, the first computer picked, and a DAEX Cloud
 * chat started from the web. Every other web event goes through the connected
 * computer (`adapter/analytics.ts`), which has nothing to send these through.
 *
 * - Production only, and only on the web client's own origin: events go to
 *   this origin's `/_t/` path, which `public/_worker.js` forwards to PostHog's
 *   capture endpoint (content blockers drop requests to PostHog's own host,
 *   as on the marketing site). Without `VITE_POSTHOG_PROJECT_TOKEN` (a public
 *   `phc_` token, set by deploy-web.yml) nothing is sent.
 * - The same consent as the rest of the web client: an earlier opt-out
 *   (`ade:web-product-analytics-enabled` set to `"false"`), the browser's Do
 *   Not Track, and automated browsers send nothing.
 * - A closed event and step list, closed property values, no URL, no text.
 *   Signed out, the distinct id is an anonymous id kept in this browser and no
 *   person profile is made; signed in, it is the account hash every DAEX client
 *   identifies with (`ade_user_…`).
 * - Budget: 20 events per browser per UTC day, a per-step dedupe window, and
 *   one request per batch (queued events go out together once the page is
 *   idle or hidden).
 *
 * It also keeps the marketing site's first-touch source (`?daex_src=`, a slug)
 * and the site button that opened the web app (`?daex_entry=`, a slug) for the
 * account sign-up, which passes them to Clerk as suggestions the account
 * server checks against its own lists. An ad campaign's slug (`?daex_campaign=`,
 * or a `?daex_src=` that is a campaign rather than a source, else
 * `utm_campaign`) and the first touch's `utm_source` / `utm_medium` /
 * `utm_campaign` are kept the same way, first one wins, as slugs only.
 */
import { resolveReleaseChannel } from "../../shared/packageChannel";
import { webClientVersion } from "../lib/webClientMode";

const OPT_OUT_KEY = "ade:web-product-analytics-enabled";
const ID_KEY = "ade:web-pre-connect-analytics-id";
const BUDGET_KEY = "ade:web-pre-connect-analytics-budget";
const HUMAN_KEY = "ade:web-pre-connect-analytics-human";
const INTERNAL_KEY = "ade:web-analytics-internal";
const SIGNUP_SOURCE_KEY = "ade:web-signup-source";
const SIGNUP_SOURCE_PARAM = "daex_src";
const SIGNUP_ENTRY_KEY = "ade:web-signup-entry";
const SIGNUP_ENTRY_PARAM = "daex_entry";
const SIGNUP_ATTRIBUTION_KEY = "ade:web-signup-attribution";
const SIGNUP_CAMPAIGN_PARAM = "daex_campaign";
const UTM_PARAMS = ["utm_source", "utm_medium", "utm_campaign"] as const;
/** A site button counts for a sign-up within this long of the click. */
const SIGNUP_ENTRY_TTL_MS = 7 * 24 * 60 * 60_000;
const FIRST_PARTY_HOSTS = new Set(["app.ade-app.dev", "app.daex.dev"]);
const DAILY_LIMIT = 20;
const FLUSH_DELAY_MS = 2_000;
const HUMAN_POINTER_MOVES = 3;
const HUMAN_SIGNALS = ["pointermove", "pointerdown", "touchstart", "keydown", "wheel"] as const;

export type WebPreConnectStep =
  | "gate_viewed"
  | "signed_in"
  | "no_machine"
  | "machine_picked"
  | "cloud_started";

/** Each step's dedupe window: the same step again inside it is not sent. */
const STEP_DEDUPE_MS: Record<WebPreConnectStep | "app_opened", number> = {
  app_opened: 30 * 60_000,
  gate_viewed: 30 * 60_000,
  signed_in: 5 * 60_000,
  no_machine: 6 * 60 * 60_000,
  machine_picked: 30 * 60_000,
  cloud_started: 5 * 60_000,
};

type BudgetState = { day: string; sent: number; last: Record<string, number> };

type QueuedEvent = {
  event: "ade_app_opened" | "ade_feature_used";
  properties: Record<string, string | boolean>;
  timestamp: string;
  uuid: string;
};

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const AUTOMATED_UA_PATTERN =
  /(?:(?:bot|crawler|spider|slurp|headless|scraper|fetcher)\b|HeadlessChrome|Playwright|Puppeteer|Selenium|PhantomJS|Perplexity-User|Claude-User|ChatGPT-User|OAI-SearchBot|GPTBot|Anthropic-AI|facebookexternalhit|TelegramBot|Slackbot|Discordbot|LinkedInBot|Applebot|bingbot|Googlebot|Embedly|Pinterestbot|redditbot)/i;
/** Legacy EdgeHTML (`Edge/12…18`) ended at Chrome/70; paired with Chrome/80+ it is a known scraper spoof. */
const IMPOSSIBLE_EDGEHTML_CHROME_UA = /\bChrome\/(?:[89]\d|[1-9]\d{2,})\b.*\bEdge\/1\d\./i;

function isAutomatedBrowser(): boolean {
  if (typeof navigator === "undefined") return true;
  if (navigator.webdriver === true) return true;
  const ua = navigator.userAgent ?? "";
  if (!ua.trim()) return true;
  return AUTOMATED_UA_PATTERN.test(ua) || IMPOSSIBLE_EDGEHTML_CHROME_UA.test(ua);
}

function captureUrl(): string | null {
  if (!import.meta.env.PROD || typeof window === "undefined") return null;
  if (window.location.protocol !== "https:" || !FIRST_PARTY_HOSTS.has(window.location.hostname)) return null;
  return `${window.location.origin}/_t/batch/`;
}

function projectToken(): string | null {
  const token = (import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined)?.trim() ?? "";
  return /^phc_[A-Za-z0-9_-]{8,}$/.test(token) ? token : null;
}

/** The web client's consent: an earlier opt-out, Do Not Track, or a bot means nothing is sent or kept. */
function allowed(): boolean {
  if (isAutomatedBrowser()) return false;
  if (typeof navigator !== "undefined" && navigator.doNotTrack === "1") return false;
  try {
    return storage()?.getItem(OPT_OUT_KEY) !== "false";
  } catch {
    return false;
  }
}

/**
 * `?ade_internal=1` marks this browser as the DAEX team's (`=0` forgets it), as
 * `?ade_no_replay` does on the marketing site. Read once at load, before the
 * shell rewrites the address bar.
 */
(function noteInternalMarker() {
  if (typeof window === "undefined") return;
  try {
    const param = new URLSearchParams(window.location.search).get("ade_internal");
    if (param === "1") storage()?.setItem(INTERNAL_KEY, "true");
    if (param === "0") storage()?.removeItem(INTERNAL_KEY);
  } catch {
    // No storage: the browser is not marked.
  }
})();

function isInternalBrowser(releaseChannel: string): boolean {
  if (releaseChannel === "development") return true;
  try {
    return storage()?.getItem(INTERNAL_KEY) === "true";
  } catch {
    return false;
  }
}

function randomId(): string {
  try {
    return crypto.randomUUID().replace(/-/g, "");
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  }
}

function anonymousId(): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const existing = store.getItem(ID_KEY);
    if (existing && /^adeweb_[A-Za-z0-9]{16,64}$/.test(existing)) return existing;
    const created = `adeweb_${randomId()}`;
    store.setItem(ID_KEY, created);
    return created;
  } catch {
    return null;
  }
}

let accountHash: { userId: string; hash: string } | null = null;

/** The one-way account hash (`ade_user_` + 32 hex of SHA-256), as in `webclient/sentry.ts`. */
async function hashAccount(userId: string): Promise<string | null> {
  if (accountHash?.userId === userId) return accountHash.hash;
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`ade-product-analytics-account-v1:${userId}`),
    );
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    accountHash = { userId, hash: `ade_user_${hex.slice(0, 32)}` };
    return accountHash.hash;
  } catch {
    return null;
  }
}

/** Reserves room in the day's budget and the step's dedupe window; false when it is spent or a repeat. */
function reserve(key: string, dedupeMs: number, nowMs: number): boolean {
  const store = storage();
  if (!store) return false;
  const day = new Date(nowMs).toISOString().slice(0, 10);
  let state: BudgetState = { day, sent: 0, last: {} };
  try {
    const parsed = JSON.parse(store.getItem(BUDGET_KEY) ?? "null") as Partial<BudgetState> | null;
    if (parsed && parsed.day === day && typeof parsed.sent === "number" && parsed.last && typeof parsed.last === "object") {
      state = { day, sent: parsed.sent, last: parsed.last };
    } else if (parsed?.last && typeof parsed.last === "object") {
      // A new day keeps the dedupe windows, so midnight does not resend a step.
      state = { day, sent: 0, last: parsed.last };
    }
  } catch {
    // A broken record starts over.
  }
  if (state.sent >= DAILY_LIMIT) return false;
  const last = state.last[key];
  if (typeof last === "number" && nowMs - last < dedupeMs) return false;
  state.sent += 1;
  state.last[key] = nowMs;
  try {
    store.setItem(BUDGET_KEY, JSON.stringify(state));
    return true;
  } catch {
    // Without a durable budget a reload could resend: send nothing.
    return false;
  }
}

type PendingCapture = {
  event: QueuedEvent["event"];
  key: WebPreConnectStep | "app_opened";
  properties: Record<string, string | boolean>;
  userId: string | null;
  nowMs: number;
};

let held: PendingCapture[] = [];
let queue: QueuedEvent[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let hideListenerInstalled = false;
let humanVerified = false;
let humanWatchInstalled = false;
let pointerMoves = 0;
let lastPointer = "";

function readHumanFlag(): boolean {
  try {
    return storage()?.getItem(HUMAN_KEY) === "true";
  } catch {
    return false;
  }
}

function stopHumanWatch(): void {
  if (typeof window === "undefined") return;
  for (const type of HUMAN_SIGNALS) {
    window.removeEventListener(type, onHumanSignal, { capture: true });
  }
}

function markHuman(): void {
  if (humanVerified) return;
  humanVerified = true;
  stopHumanWatch();
  if (allowed()) {
    try {
      storage()?.setItem(HUMAN_KEY, "true");
    } catch {
      // Remembered for this page load only.
    }
  }
  if (held.length === 0) return;
  const pending = held;
  held = [];
  for (const entry of pending) {
    void admit(entry).catch(() => undefined);
  }
}

function onHumanSignal(event: Event): void {
  if (!event.isTrusted) return;
  if (event.type === "pointermove" || event.type === "pointerdown") {
    const pointer = event as PointerEvent;
    if (pointer.pointerType === "touch") return markHuman();
    if (event.type === "pointerdown") {
      // An automated click moves the pointer once, straight to its target, then
      // presses: the moves have to come between presses, never add up across them.
      pointerMoves = 0;
      return;
    }
    const position = `${pointer.screenX},${pointer.screenY}`;
    if (position === lastPointer) return;
    lastPointer = position;
    pointerMoves += 1;
    if (pointerMoves >= HUMAN_POINTER_MOVES) markHuman();
    return;
  }
  markHuman();
}

function watchForHuman(): void {
  if (humanWatchInstalled || typeof window === "undefined") return;
  humanWatchInstalled = true;
  if (readHumanFlag()) {
    humanVerified = true;
    return;
  }
  for (const type of HUMAN_SIGNALS) {
    window.addEventListener(type, onHumanSignal, { capture: true, passive: true });
  }
}

/**
 * Marks this page as human-verified after an explicit sign-in interaction
 * (clicking a provider button, submitting email, or starting hosted OAuth) so
 * held `web_client_boot` / `web_gate_viewed` events flush before navigation.
 */
export function noteWebClientHumanInteraction(): void {
  if (typeof window === "undefined" || !allowed()) return;
  watchForHuman();
  markHuman();
}

function flush(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const url = captureUrl();
  const token = projectToken();
  const batch = queue;
  queue = [];
  if (!url || !token || batch.length === 0 || !allowed() || !humanVerified) return;
  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: token, batch }),
      credentials: "omit",
      keepalive: true,
      referrerPolicy: "no-referrer",
    }).catch(() => undefined);
  } catch {
    // A capture never breaks the page.
  }
}

function scheduleFlush(): void {
  if (!hideListenerInstalled && typeof window !== "undefined") {
    hideListenerInstalled = true;
    // The sign-in card leaves the page for Clerk: send what is queued first.
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }
  if (flushTimer) return;
  flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
}

function pushQueuedEvent(entry: PendingCapture, distinctId: string): void {
  const version = webClientVersion();
  const releaseChannel = resolveReleaseChannel({ env: {}, packaged: import.meta.env.PROD, version });
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent.slice(0, 512);
  queue.push({
    event: entry.event,
    uuid: crypto.randomUUID(),
    timestamp: new Date(entry.nowMs).toISOString(),
    properties: {
      distinct_id: distinctId,
      surface: "web",
      client: "web",
      interactive: true,
      runtime_mode: "web",
      platform: "web",
      entry_point: "hosted_web_client",
      release_channel: releaseChannel,
      environment: import.meta.env.PROD ? "production" : "development",
      is_internal: isInternalBrowser(releaseChannel),
      signed_in: entry.userId != null,
      ...(version ? { app_version: version } : {}),
      // PostHog reads the browser, OS and bots from it; never the page address.
      ...(userAgent ? { $raw_user_agent: userAgent } : {}),
      $geoip_disable: true,
      ...(entry.userId ? {} : { $process_person_profile: false }),
      ...entry.properties,
    },
  });
  scheduleFlush();
}

async function admit(entry: PendingCapture): Promise<void> {
  if (!captureUrl() || !projectToken() || !allowed()) return;
  if (!reserve(entry.key, STEP_DEDUPE_MS[entry.key], entry.nowMs)) return;
  if (!entry.userId) {
    // Anonymous events enqueue synchronously so a sign-in click that navigates
    // immediately still flushes them on `pagehide`.
    const distinctId = anonymousId();
    if (!distinctId) return;
    pushQueuedEvent(entry, distinctId);
    return;
  }
  const distinctId = await hashAccount(entry.userId);
  if (!distinctId) return;
  pushQueuedEvent(entry, distinctId);
}

async function enqueue(
  event: QueuedEvent["event"],
  key: WebPreConnectStep | "app_opened",
  properties: Record<string, string | boolean>,
  userId: string | null,
): Promise<void> {
  if (!captureUrl() || !projectToken() || !allowed()) return;
  watchForHuman();
  const entry: PendingCapture = { event, key, properties, userId, nowMs: Date.now() };
  // A signed-in session already holds a valid account token and is not an anonymous bot.
  if (userId != null) markHuman();
  if (!humanVerified) {
    if (held.length < DAILY_LIMIT) held.push(entry);
    return;
  }
  await admit(entry);
}

/** One web client open, sent whether or not any computer answers (`source: web_client_boot`). */
export function captureWebClientOpened(userId: string | null): void {
  void enqueue("ade_app_opened", "app_opened", { source: "web_client_boot" }, userId).catch(() => undefined);
}

/** One step of the web client's way in, as `ade_feature_used` with `feature: onboarding`, `action: web_<step>`. */
export function captureWebPreConnectStep(step: WebPreConnectStep, userId: string | null): void {
  void enqueue(
    "ade_feature_used",
    step,
    { feature: "onboarding", action: `web_${step}`, outcome: "success", source: "web_pre_connect" },
    userId,
  ).catch(() => undefined);
}

const SIGNUP_SOURCE = /^[a-z]{1,24}$/;
/** The site's first-touch slugs (`SIGNUP_SOURCES` in apps/account-directory/src/signupAnalytics.ts). */
const KNOWN_SIGNUP_SOURCES = new Set([
  "google", "bing", "chatgpt", "perplexity", "claude", "producthunt", "github", "x", "reddit", "hn",
  "youtube", "linkedin", "direct", "other",
]);

/**
 * Keeps the marketing site's first-touch slug (`?daex_src=`, the first one this
 * browser saw wins) and the site button that opened this page (`?daex_entry=`,
 * the latest wins, for a week) for the sign-up, and takes both off the address
 * bar. Nothing is kept for a browser that opted out.
 */
export function rememberSignupSourceFromUrl(): void {
  if (typeof window === "undefined") return;
  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return;
  }
  const source = url.searchParams.get(SIGNUP_SOURCE_PARAM);
  const entry = url.searchParams.get(SIGNUP_ENTRY_PARAM);
  const attribution = signupAttributionFromParams(url.searchParams, source);
  if (source === null && entry === null && !url.searchParams.has(SIGNUP_CAMPAIGN_PARAM) && !UTM_PARAMS.some((key) => url.searchParams.has(key))) return;
  for (const key of [SIGNUP_SOURCE_PARAM, SIGNUP_ENTRY_PARAM, SIGNUP_CAMPAIGN_PARAM, ...UTM_PARAMS]) url.searchParams.delete(key);
  try {
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // The slugs stay in the address bar; nothing else depends on them.
  }
  if (!allowed()) return;
  try {
    const store = storage();
    if (store && source && KNOWN_SIGNUP_SOURCES.has(source) && !store.getItem(SIGNUP_SOURCE_KEY)) {
      store.setItem(SIGNUP_SOURCE_KEY, source);
    }
    if (store && entry && SIGNUP_ENTRY.test(entry)) {
      store.setItem(SIGNUP_ENTRY_KEY, JSON.stringify({ entry, at: Date.now() }));
    }
    if (store && Object.keys(attribution).length > 0 && !store.getItem(SIGNUP_ATTRIBUTION_KEY)) {
      store.setItem(SIGNUP_ATTRIBUTION_KEY, JSON.stringify(attribution));
    }
  } catch {
    // Without storage the sign-up carries neither.
  }
}

const SIGNUP_ENTRY = /^[a-z_]{1,32}$/;

/**
 * A campaign slug: lowercase, runs of anything outside `[a-z0-9]` become one
 * hyphen, at most 64 characters; null when nothing is left. The account server
 * keeps only values already in this shape (`signupCampaignSlug`).
 */
export function signupCampaignSlug(value: string | null | undefined): string | null {
  const slug = (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
  return slug || null;
}

/** The sign-up's campaign and first-touch utm values in this page's address, as slugs. */
function signupAttributionFromParams(params: URLSearchParams, source: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  // `?daex_src=` is a first-touch source (`x`, `google`) from the site's links;
  // anything else there, such as an ad's `free-machines-ad` or `summer`, is a campaign.
  const srcCampaign = source !== null && !KNOWN_SIGNUP_SOURCES.has(source) ? source : null;
  const campaign = signupCampaignSlug(params.get(SIGNUP_CAMPAIGN_PARAM))
    ?? signupCampaignSlug(srcCampaign)
    ?? signupCampaignSlug(params.get("utm_campaign"));
  if (campaign) out.campaign = campaign;
  for (const key of UTM_PARAMS) {
    const value = signupCampaignSlug(params.get(key));
    if (value) out[key] = value;
  }
  return out;
}

/** The kept campaign and first-touch utm values, for the sign-up's metadata (`daex_signup_campaign`, `daex_signup_utm_*`). */
export function webSignupAttribution(): Record<string, string> | null {
  if (!allowed()) return null;
  try {
    const parsed = JSON.parse(storage()?.getItem(SIGNUP_ATTRIBUTION_KEY) ?? "null") as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const out: Record<string, string> = {};
    for (const key of ["campaign", ...UTM_PARAMS]) {
      const value = parsed[key];
      if (typeof value === "string" && signupCampaignSlug(value) === value) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** Whether this browser may send analytics (and ad conversions): no opt-out, no Do Not Track, not automated. */
export function webAnalyticsAllowed(): boolean {
  return allowed();
}

/** The site button that opened the web app in the last week, for the sign-up's metadata. */
export function webSignupEntry(): string | null {
  if (!allowed()) return null;
  try {
    const parsed = JSON.parse(storage()?.getItem(SIGNUP_ENTRY_KEY) ?? "null") as { entry?: unknown; at?: unknown } | null;
    if (!parsed || typeof parsed.entry !== "string" || typeof parsed.at !== "number") return null;
    if (Date.now() - parsed.at > SIGNUP_ENTRY_TTL_MS || !SIGNUP_ENTRY.test(parsed.entry)) return null;
    return parsed.entry;
  } catch {
    return null;
  }
}

/** The kept first-touch slug, for the sign-up's metadata; the account server checks it against its list. */
export function webSignupSource(): string | null {
  if (!allowed()) return null;
  try {
    const value = storage()?.getItem(SIGNUP_SOURCE_KEY) ?? null;
    return value && SIGNUP_SOURCE.test(value) ? value : null;
  } catch {
    return null;
  }
}
