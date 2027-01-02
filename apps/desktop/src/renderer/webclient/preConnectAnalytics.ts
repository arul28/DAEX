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
 * Likewise the Gravity ad click that brought the person (`?daex_gr=` from the
 * site, or Gravity's own click parameters when an ad lands here directly;
 * `gravityAttribution.ts`), under the same consent plus Global Privacy
 * Control, for the account server to report that sign-up to Gravity. A
 * sign-up with no click is marked for Gravity too (`daex_gm`). Both happen
 * only in the US and Canada (`/_r`; a click waits in session storage until it
 * answers, and is dropped anywhere else), and never after daex.dev passed this
 * browser's analytics-off or GPC along (`?daex_gm=0`).
 */
import { accountDeleteAnalyticsProperties } from "../../shared/accountDelete";
import {
  decodeGravityAttribution,
  encodeGravityAttribution,
  GRAVITY_ATTRIBUTION_PARAM,
  GRAVITY_CLICK_PARAMS,
  GRAVITY_LINK_TIME_PARAM,
  GRAVITY_MEASURE_PARAM,
  gravityClickFromSearch,
  sanitizeGravityAttribution,
} from "../../shared/gravityAttribution";
import { GITHUB_CONNECT_FUNNEL_VALUES } from "../../shared/githubConnectFunnel";
import { resolveReleaseChannel } from "../../shared/packageChannel";
import {
  HOME_CHECKLIST_STEPS,
  HOME_CHECKOUT_MODES,
  HOME_FIRST_PAGE_CARDS,
  HOME_FIRST_PAGE_GROUPS,
  HOME_LANDING_GATE_MODES,
  HOME_SAMPLE_PROMPT_GROUPS,
  HOME_SAMPLE_PROMPTS,
  HOME_PROMPT_DESTINATIONS,
  WEB_NO_MACHINE_HOME_CTAS,
  WEB_NO_MACHINE_HOME_SURFACES,
  normalizeReplaySessionId,
  PUBLISH_CREDENTIAL_SOURCES,
  PUBLISH_FAILURE_KINDS,
  PUBLISH_STORAGE_KINDS,
  PUBLISH_TRIGGERS,
  TOUR_TRIGGERS,
  type ProductAnalyticsCapture,
  type ProductAnalyticsReplayConfig,
} from "../../shared/types/productAnalytics";
import { webClientVersion } from "../lib/webClientMode";

const OPT_OUT_KEY = "ade:web-product-analytics-enabled";
const ID_KEY = "ade:web-pre-connect-analytics-id";
const MARKETING_ANON_ID_KEY = "ade:web-marketing-anon-id";
const IDENTIFIED_KEY = "ade:web-analytics-identified";
const NO_REPLAY_KEY = "ade:web-analytics-no-replay";
const BUDGET_KEY = "ade:web-pre-connect-analytics-budget";
const HUMAN_KEY = "ade:web-pre-connect-analytics-human";
const INTERNAL_KEY = "ade:web-analytics-internal";
const SIGNUP_SOURCE_KEY = "ade:web-signup-source";
const SIGNUP_SOURCE_PARAM = "daex_src";
const SIGNUP_ENTRY_KEY = "ade:web-signup-entry";
const SIGNUP_ENTRY_PARAM = "daex_entry";
const GRAVITY_ATTRIBUTION_KEY = "ade:web-gravity-attribution";
/** `"1"`: daex.dev said this browser turned website analytics off or sends GPC (`?daex_gm=0`). Kept until daex.dev passes a fresh click. */
const GRAVITY_MEASURE_OFF_KEY = "ade:web-gravity-measure-off";
/** This session's `/_r` answer: `"1"` the US or Canada, `"0"` anywhere else or unknown. */
const GRAVITY_REGION_SESSION_KEY = "ade:web-gravity-measure-region";
/** A click that arrived this session, held until the region answer says it may be kept. */
const GRAVITY_PENDING_SESSION_KEY = "ade:web-gravity-pending-click";
const SIGNUP_ATTRIBUTION_KEY = "ade:web-signup-attribution";
const SIGNUP_CAMPAIGN_PARAM = "daex_campaign";
const SIGNUP_ANON_ID_PARAM = "daex_aid";
const VALID_ANON_ID = /^[A-Za-z0-9_-]{16,128}$/;
const UTM_PARAMS = ["utm_source", "utm_medium", "utm_campaign"] as const;
/** A site button counts for a sign-up within this long of the click. */
const SIGNUP_ENTRY_TTL_MS = 7 * 24 * 60 * 60_000;
const FIRST_PARTY_HOSTS = new Set(["app.ade-app.dev", "app.daex.dev"]);
const DAILY_LIMIT = 20;
/** The key steps may go this far past `DAILY_LIMIT`, so a busy first day still shows whether the person got going. */
const KEY_STEP_RESERVE = 20;
const KEY_STEP_ACTIONS: ReadonlySet<unknown> = new Set([
  "web_gate_viewed", "web_signed_in", "web_sign_in", "site_prompt", "web_no_machine", "web_machine_picked", "web_cloud_started",
  "home_landing_seen", "home_prompt_attempted", "home_prompt_blocked", "home_prompt_sent", "instant_project_created",
  "cloud_computer_create", "free_plan_github_connect", "ads_answered", "delete_account",
]);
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
  event: "ade_app_opened" | "ade_feature_used" | "$identify";
  properties: Record<string, unknown>;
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
    const params = new URLSearchParams(window.location.search);
    const param = params.get("ade_internal");
    if (param === "1") storage()?.setItem(INTERNAL_KEY, "true");
    if (param === "0") storage()?.removeItem(INTERNAL_KEY);
    const noReplay = params.get("ade_no_replay");
    if (noReplay === "1") storage()?.setItem(NO_REPLAY_KEY, "true");
    if (noReplay === "0") storage()?.removeItem(NO_REPLAY_KEY);
  } catch {
    // No storage: the browser is not marked.
  }
})();

function isReplayOptedOut(): boolean {
  try {
    return storage()?.getItem(NO_REPLAY_KEY) === "true";
  } catch {
    return false;
  }
}

function isValidAnonId(value: string | null | undefined): value is string {
  return typeof value === "string" && VALID_ANON_ID.test(value) && !value.startsWith("ade_user_");
}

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
    if (isValidAnonId(existing)) return existing;
    const fromMarketing = store.getItem(MARKETING_ANON_ID_KEY);
    if (isValidAnonId(fromMarketing)) {
      store.setItem(ID_KEY, fromMarketing);
      return fromMarketing;
    }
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
function reserve(key: string, dedupeMs: number, nowMs: number, keyStep = false): boolean {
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
  if (state.sent >= DAILY_LIMIT + (keyStep ? KEY_STEP_RESERVE : 0)) return false;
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
  event: "ade_app_opened" | "ade_feature_used";
  key: string;
  dedupeMs: number;
  properties: Record<string, string | number | boolean>;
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
let currentUserId: string | null = null;
let identityGeneration = 0;
let activeWebReplaySessionId: string | null = null;
const pendingIdentifyPairs = new Set<string>();
const stateListeners = new Set<() => void>();

/** Updates the active hosted-web PostHog replay `$session_id`, or clears it when replay stops/opts out. */
export function setActiveWebReplaySessionId(sessionId: string | null): void {
  if (!allowed() || isReplayOptedOut()) {
    activeWebReplaySessionId = null;
    return;
  }
  activeWebReplaySessionId = normalizeReplaySessionId(sessionId);
}

/** Active hosted-web PostHog replay `$session_id`, or null when replay is off/opted out. */
export function getActiveWebReplaySessionId(): string | null {
  if (!allowed() || isReplayOptedOut()) return null;
  return activeWebReplaySessionId;
}

function identifyPairKey(userHash: string, anonId: string): string {
  return `${userHash}:${anonId}`;
}

function notifyStateListeners(): void {
  for (const listener of [...stateListeners]) {
    try {
      listener();
    } catch {
      // A listener never breaks analytics.
    }
  }
}

/** Subscribes to web analytics human verification, sign-in/out, and opt-out changes. */
export function onWebClientAnalyticsStateChange(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

/** Notifies web analytics/replay listeners after a browser-local opt-out toggle. */
export function notifyWebClientAnalyticsPreferenceChanged(): void {
  if (!allowed() || isReplayOptedOut()) activeWebReplaySessionId = null;
  notifyStateListeners();
}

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
  notifyStateListeners();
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
  const identifyPairs: Array<{ userHash: string; anonId: string }> = [];
  for (const item of batch) {
    if (
      item.event === "$identify"
      && typeof item.properties.distinct_id === "string"
      && typeof item.properties.$anon_distinct_id === "string"
    ) {
      identifyPairs.push({
        userHash: item.properties.distinct_id,
        anonId: item.properties.$anon_distinct_id,
      });
    }
  }
  const clearPendingIdentify = () => {
    for (const pair of identifyPairs) {
      pendingIdentifyPairs.delete(identifyPairKey(pair.userHash, pair.anonId));
    }
  };
  if (!url || !token || batch.length === 0 || !allowed() || !humanVerified) {
    clearPendingIdentify();
    return;
  }
  // If replay initialized between enqueue and flush for the same signed-in state,
  // attach its active `$session_id` to queued events that don't have one yet.
  const activeReplayId = getActiveWebReplaySessionId();
  if (activeReplayId) {
    const isCurrentlySignedIn = currentUserId != null;
    for (const item of batch) {
      if (item.properties.action === "delete_account") continue;
      if (item.properties.$session_id == null && item.properties.signed_in === isCurrentlySignedIn) {
        item.properties.$session_id = activeReplayId;
      }
    }
  }
  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: token, batch }),
      credentials: "omit",
      keepalive: true,
      referrerPolicy: "no-referrer",
    }).then((response) => {
      clearPendingIdentify();
      if (!response?.ok || identifyPairs.length === 0) return;
      const store = storage();
      if (!store) return;
      const identified = readIdentifiedPairs(store);
      for (const { userHash, anonId } of identifyPairs) {
        const known = new Set(identified[userHash] ?? []);
        known.add(anonId);
        identified[userHash] = [...known].slice(-5);
      }
      writeIdentifiedPairs(store, identified);
    }).catch(() => {
      clearPendingIdentify();
    });
  } catch {
    // A capture never breaks the page.
    clearPendingIdentify();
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
  const replaySessionId = entry.properties.action === "delete_account" ? null : getActiveWebReplaySessionId();
  queue.push({
    event: entry.event,
    uuid: crypto.randomUUID(),
    timestamp: new Date(entry.nowMs).toISOString(),
    properties: {
      distinct_id: distinctId,
      ...(replaySessionId ? { $session_id: replaySessionId } : {}),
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
  const keyStep = entry.event === "ade_app_opened" || KEY_STEP_ACTIONS.has(entry.properties.action);
  if (!reserve(entry.key, entry.dedupeMs, entry.nowMs, keyStep)) return;
  if (!entry.userId) {
    // Anonymous events enqueue synchronously so a sign-in click that navigates
    // immediately still flushes them on `pagehide`.
    // Sign-out rotates the browser ID before completion. Never let a later
    // sign-in claim that event via $identify, even on a delayed fallback.
    const distinctId = entry.properties.action === "delete_account" ? `adeweb_${randomId()}` : anonymousId();
    if (!distinctId) return;
    pushQueuedEvent(entry, distinctId);
    return;
  }
  const distinctId = await hashAccount(entry.userId);
  if (!distinctId) return;
  pushQueuedEvent(entry, distinctId);
}

async function enqueue(
  event: "ade_app_opened" | "ade_feature_used",
  key: string,
  dedupeMs: number,
  properties: Record<string, string | number | boolean>,
  userId: string | null,
): Promise<void> {
  if (!captureUrl() || !projectToken() || !allowed()) return;
  watchForHuman();
  const entry: PendingCapture = { event, key, dedupeMs, properties, userId, nowMs: Date.now() };
  // A signed-in session already holds a valid account token and is not an anonymous bot.
  if (userId != null) {
    if (!currentUserId) {
      currentUserId = userId;
      notifyStateListeners();
    }
    markHuman();
  }
  if (!humanVerified) {
    if (held.length < DAILY_LIMIT) held.push(entry);
    return;
  }
  await admit(entry);
}

function readIdentifiedPairs(store: Storage): Record<string, string[]> {
  try {
    const parsed = JSON.parse(store.getItem(IDENTIFIED_KEY) ?? "null") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [userHash, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^ade_user_[0-9a-f]{32}$/.test(userHash) || !Array.isArray(list)) continue;
      out[userHash] = list.filter((id): id is string => isValidAnonId(id as string)).slice(-5);
    }
    return out;
  } catch {
    return {};
  }
}

function writeIdentifiedPairs(store: Storage, pairs: Record<string, string[]>): void {
  try {
    const entries = Object.entries(pairs).slice(-5);
    store.setItem(IDENTIFIED_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Best-effort dedupe cache.
  }
}

/**
 * Stitches pre-sign-in anonymous ids (`adeweb_*` and any marketing site id
 * carried via `?daex_aid=`) to the signed-in account hash via PostHog `$identify`,
 * once per `(userHash, anonId)` pair, and switches web Session Replay to the
 * signed-in identity.
 */
export function identifyWebClientAccount(userId: string | null): Promise<void> {
  const normalized = userId?.trim() || null;
  if (normalized !== currentUserId) {
    identityGeneration += 1;
    currentUserId = normalized;
    activeWebReplaySessionId = null;
    notifyStateListeners();
  }
  if (!normalized) return Promise.resolve();
  markHuman();
  if (!captureUrl() || !projectToken() || !allowed()) return Promise.resolve();
  const store = storage();
  if (!store) return Promise.resolve();
  // Capture the generation and candidate anonymous IDs synchronously before
  // awaiting `hashAccount` so a concurrent sign-out/rotation can never link
  // newly created anonymous activity to the previous account.
  const generation = identityGeneration;
  const candidates = new Set<string>();
  const localAnon = store.getItem(ID_KEY);
  if (isValidAnonId(localAnon)) candidates.add(localAnon);
  const marketingAnon = store.getItem(MARKETING_ANON_ID_KEY);
  if (isValidAnonId(marketingAnon)) candidates.add(marketingAnon);
  if (candidates.size === 0) return Promise.resolve();

  return (async () => {
    const userHash = await hashAccount(normalized);
    if (!userHash || !allowed() || identityGeneration !== generation || currentUserId !== normalized) return;

    const identified = readIdentifiedPairs(store);
    const known = new Set(identified[userHash] ?? []);
    const unstitched = [...candidates].filter(
      (id) => !known.has(id) && !pendingIdentifyPairs.has(identifyPairKey(userHash, id)),
    );
    if (unstitched.length === 0) return;

    const version = webClientVersion();
    const releaseChannel = resolveReleaseChannel({ env: {}, packaged: import.meta.env.PROD, version });
    const nowIso = new Date().toISOString();
    let sentAny = false;
    for (const anonId of unstitched) {
      if (!reserve(`identify:${userHash}:${anonId}`, 60_000, Date.now(), true)) continue;
      pendingIdentifyPairs.add(identifyPairKey(userHash, anonId));
      const replaySessionId = getActiveWebReplaySessionId();
      queue.push({
        event: "$identify",
        uuid: crypto.randomUUID(),
        timestamp: nowIso,
        properties: {
          distinct_id: userHash,
          $anon_distinct_id: anonId,
          ...(replaySessionId ? { $session_id: replaySessionId } : {}),
          surface: "web",
          client: "web",
          interactive: true,
          runtime_mode: "web",
          platform: "web",
          entry_point: "hosted_web_client",
          release_channel: releaseChannel,
          environment: import.meta.env.PROD ? "production" : "development",
          is_internal: isInternalBrowser(releaseChannel),
          signed_in: true,
          ...(version ? { app_version: version } : {}),
          $set: {
            clerk_user_id: normalized,
            platform: "web",
            ...(version ? { app_version: version } : {}),
          },
          $geoip_disable: true,
        },
      });
      sentAny = true;
    }
    if (sentAny) {
      scheduleFlush();
    }
  })().catch(() => undefined);
}

/** Rotates anonymous ids on web sign-out so a later account cannot merge with the previous one. */
export function resetWebClientAnalyticsIdentity(): void {
  identityGeneration += 1;
  currentUserId = null;
  accountHash = null;
  activeWebReplaySessionId = null;
  pendingIdentifyPairs.clear();
  queue = queue.filter((item) => item.event !== "$identify");
  try {
    const store = storage();
    store?.removeItem(ID_KEY);
    store?.removeItem(MARKETING_ANON_ID_KEY);
  } catch {
    // Ignore unavailable storage.
  }
  notifyStateListeners();
}

/**
 * Config for hosted web Session Replay (`sessionReplay.ts`), or null when
 * replay must stay off (dev/preview host, missing token, opt-out, DNT, bot,
 * internal browser, `?ade_no_replay=1`, or before human verification).
 */
export async function getWebClientReplayConfig(): Promise<ProductAnalyticsReplayConfig | null> {
  if (!import.meta.env.PROD || typeof window === "undefined") return null;
  if (window.location.protocol !== "https:" || !FIRST_PARTY_HOSTS.has(window.location.hostname)) return null;
  const token = projectToken();
  if (!token || !allowed() || isReplayOptedOut()) return null;
  const version = webClientVersion();
  const releaseChannel = resolveReleaseChannel({ env: {}, packaged: import.meta.env.PROD, version });
  if (isInternalBrowser(releaseChannel)) return null;
  watchForHuman();
  if (!humanVerified && currentUserId == null) return null;
  const distinctId = currentUserId ? await hashAccount(currentUserId) : anonymousId();
  if (!distinctId) return null;
  return {
    projectToken: token,
    apiHost: `${window.location.origin}/_t`,
    distinctId,
    appVersion: version || "unknown",
    releaseChannel,
  };
}

/** One web client open, sent whether or not any computer answers (`source: web_client_boot`). */
export function captureWebClientOpened(userId: string | null): void {
  void enqueue("ade_app_opened", "app_opened", STEP_DEDUPE_MS.app_opened, { source: "web_client_boot" }, userId).catch(() => undefined);
}

/** One step of the web client's way in, as `ade_feature_used` with `feature: onboarding`, `action: web_<step>`. */
export function captureWebPreConnectStep(step: WebPreConnectStep, userId: string | null, facts: { sitePrompt?: boolean } = {}): void {
  void enqueue(
    "ade_feature_used",
    step,
    STEP_DEDUPE_MS[step],
    { feature: "onboarding", action: `web_${step}`, outcome: "success", source: "web_pre_connect", ...(facts.sitePrompt ? { site_prompt: true } : {}) },
    userId,
  ).catch(() => undefined);
}

/** Why a prompt from daex.dev did not send itself: `not_trusted` and `too_old` never try, `draft_kept` found other words in the box. */
export const SITE_PROMPT_BLOCKS = [
  "not_trusted", "too_old", "draft_kept", "edited", "left", "offline", "account", "account_unread", "projects", "models", "model_unavailable",
  "mac_unavailable", "connection", "other_prompt", "cloud_gate", "account_notice", "terms", "send_refused",
] as const;
export type SitePromptBlock = (typeof SITE_PROMPT_BLOCKS)[number];

/**
 * One step of a prompt typed on daex.dev, as `site_prompt`: it arrived
 * (`arrival_trust`: whether daex.dev itself opened the page), its sign-in
 * started by itself and came to nothing, and how the send ended. Never its
 * words, its length, its model or its id.
 */
export function captureWebSitePrompt(
  step:
    | { outcome: "arrived"; trusted: boolean }
    | { outcome: "sign_in_started" | "sign_in_failed" | "sign_in_cancelled"; signIn: "github" | "google" | "apple" | "email" }
    | { outcome: "sent" }
    | { outcome: "blocked"; reason: SitePromptBlock },
  userId: string | null = currentUserId,
): void {
  const detail: Record<string, string> = "trusted" in step
    ? { arrival_trust: step.trusted ? "trusted" : "untrusted" }
    : "signIn" in step ? { auth_method: step.signIn } : "reason" in step ? { reason: step.reason } : {};
  void enqueue(
    "ade_feature_used",
    `site_prompt:${step.outcome}:${Object.values(detail)[0] ?? ""}`,
    5_000,
    { feature: "onboarding", action: "site_prompt", outcome: step.outcome, source: "web_pre_connect", ...detail },
    userId,
  ).catch(() => undefined);
}

/** How someone tried to sign in. `hosted`: Clerk's own page, when this card cannot run. */
export type WebSignInMethod = "github" | "google" | "apple" | "email" | "existing_session" | "hosted";

/**
 * One step of a sign-in on the web card, as `web_sign_in`: the way pressed (`started`), an emailed code
 * (`code_sent`), and how it ended. `code` is Clerk's or DAEX's own error name, never its message or the email.
 */
export function captureWebSignIn(
  outcome: "started" | "code_sent" | "completed" | "failed" | "handed_off",
  method: WebSignInMethod,
  failure?: { reason: string; code: string },
): void {
  const errorCode = failure && /^[a-z0-9_]{1,64}$/.test(failure.code) ? failure.code : undefined;
  void enqueue(
    "ade_feature_used",
    `web_sign_in:${outcome}:${method}:${failure?.reason ?? ""}`,
    30_000,
    {
      feature: "onboarding",
      action: "web_sign_in",
      outcome,
      source: "web_pre_connect",
      auth_method: method,
      ...(failure ? { reason: failure.reason } : {}),
      ...(errorCode ? { error_code: errorCode } : {}),
    },
    null,
  ).catch(() => undefined);
}

/**
 * Pre-connect / web-direct `ade_feature_used` for signed-in onboarding steps
 * that happen on `app.daex.dev` before any computer is connected (cloud
 * computer create clicked/failed, free-plan GitHub hold connect, provider setup).
 */
export function captureWebPreConnectFeature(input: {
  feature: "onboarding" | "connections";
  action: "provider_setup" | "cloud_computer_create" | "free_plan_github_connect" | "github_connect_fallback_used";
  outcome: string;
  provider?: string;
  reason?: string;
  errorCode?: string;
  /** Closed GitHub-connect facts (`onboardingAnalytics.ts` builds them from closed unions). */
  extra?: Record<string, string>;
  dedupeKey?: string;
  dedupeMs?: number;
}): void {
  const userId = currentUserId;
  const key = input.dedupeKey ?? `${input.feature}:${input.action}:${input.outcome}:${input.provider ?? ""}:${input.reason ?? ""}`;
  void enqueue(
    "ade_feature_used",
    key,
    input.dedupeMs ?? 5 * 60_000,
    {
      feature: input.feature,
      action: input.action,
      outcome: input.outcome,
      source: "web_pre_connect",
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.errorCode ? { error_code: input.errorCode } : {}),
      ...webGithubConnectProps(input.extra),
    },
    userId,
  ).catch(() => undefined);
}

/** Only the GitHub connect funnel's closed keys and values (`githubConnectFunnel.ts`) cross from the web client. */
function webGithubConnectProps(extra: Record<string, string> | undefined): Record<string, string> {
  if (!extra) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (GITHUB_CONNECT_FUNNEL_VALUES[key]?.includes(value)) out[key] = value;
  }
  return out;
}

const WEB_DIRECT_FEATURES = new Set(["home", "onboarding", "projects", "artifacts", "account", "cloud_ads"]);
const WEB_DIRECT_ACTIONS = new Set([
  "ads_notice_shown",
  "ads_question_shown",
  "ads_answered",
  "delete_account",
  "home_landing_seen",
  "home_sample_prompt_used",
  "home_card_pressed",
  "home_checklist",
  "home_code_import",
  "home_prompt_attempted",
  "home_prompt_blocked",
  "home_prompt_sent",
  "prompt_sent",
  "instant_project_created",
  "cloud_chat_auto_opened",
  "web_no_machine_home_seen",
  "web_no_machine_cta_clicked",
  "onboarding_tour_started",
  "onboarding_tour_completed",
  "onboarding_tour_skipped",
  "publish_started",
  "publish_completed",
  "publish_failed",
  "auto_save_approaching_limit",
]);
const WEB_DIRECT_STRING_ALLOWLIST: Record<string, ReadonlySet<string>> = {
  outcome: new Set([
    "opened", "started", "completed", "cancelled", "failed", "blocked",
    "timed_out", "dismissed",
    "dest_local", "dest_remote", "dest_cloud", "dest_personal",
    // The ads notice, question and answer (`cloudAdsAnalytics.ts`).
    "starts_on", "ask_first", "granted", "declined",
    // Web "no machine" Home surface impressions and CTA clicks (shared with productAnalyticsPolicy).
    ...WEB_NO_MACHINE_HOME_SURFACES,
    ...WEB_NO_MACHINE_HOME_CTAS,
  ]),
  project_count_bucket: new Set(["0", "1", "2_5", "6_plus"]),
  count_bucket: new Set(["0", "1", "2_5", "6_plus"]),
  free_github_gate_mode: new Set(HOME_LANDING_GATE_MODES),
  sample_prompt_group: new Set(HOME_SAMPLE_PROMPT_GROUPS),
  sample_prompt: new Set(HOME_SAMPLE_PROMPTS),
  first_page_group: new Set(HOME_FIRST_PAGE_GROUPS),
  first_page_card: new Set(HOME_FIRST_PAGE_CARDS),
  checklist_step: new Set(HOME_CHECKLIST_STEPS),
  destination: new Set(HOME_PROMPT_DESTINATIONS),
  checkout_mode: new Set(HOME_CHECKOUT_MODES),
  model_family: new Set([
    "gpt_5", "openai_reasoning", "claude_sonnet", "claude_opus", "claude_haiku", "gemini", "grok", "muse", "local", "other",
  ]),
  trigger: new Set([...TOUR_TRIGGERS, ...PUBLISH_TRIGGERS]),
  storage_kind: new Set(PUBLISH_STORAGE_KINDS),
  credential_source: new Set(PUBLISH_CREDENTIAL_SOURCES),
  failure_kind: new Set(PUBLISH_FAILURE_KINDS),
  reason: new Set([
    "cancelled", "timeout", "expired", "denied", "refused", "network", "auth",
    "permission", "rate_limited", "unavailable", "unsupported", "signed_out",
    "out_of_hours", "github_missing", "github_too_new", "github_used",
    "github_checking", "computer_limit", "disk_limit", "tier_limit", "owner_limit",
    "over_plan_limits", "creates_paused", "free_cap", "missing_origin",
    "start_failed", "wrong_account", "cli_missing", "requested", "in_progress",
    "no_destination", "cloud_gate", "account_notice", "project_create_failed", "git_missing", "initial_push_failed",
    "project_open_failed", "launch_not_applied", "launch_mismatch", "send_blocked",
    "push_too_large", "file_too_large", "storage_quota", "other",
  ]),
};

/**
 * Fallback direct-to-PostHog capture for zero-GitHub / zero-machine hosted web
 * sessions when no computer is connected yet. Strictly validates against closed
 * feature, action, and property allowlists so no free text can leave the browser.
 */
export function tryCaptureWebDirectFeature(input: Omit<ProductAnalyticsCapture, "surface">): boolean {
  if (input.event !== "ade_feature_used" || !input.properties) return false;
  const feature = typeof input.properties.feature === "string" ? input.properties.feature : "";
  const action = typeof input.properties.action === "string" ? input.properties.action : "";
  if (!WEB_DIRECT_FEATURES.has(feature) || !WEB_DIRECT_ACTIONS.has(action)) return false;
  if (feature === "account" || action === "delete_account") {
    const deletion = accountDeleteAnalyticsProperties(input.properties);
    if (!deletion) return false;
    // Keep retries distinct under the daily budget, with one fixed key in local storage.
    void enqueue("ade_feature_used", "web_direct:account:delete_account", 0,
      { ...deletion, source: "web_pre_connect" }, deletion.outcome === "completed" ? null : currentUserId).catch(() => undefined);
    return true;
  }
  const sanitized: Record<string, string | number | boolean> = {
    feature,
    action,
    source: "web_pre_connect",
  };
  for (const [key, value] of Object.entries(input.properties)) {
    if (key === "feature" || key === "action" || key === "source") continue;
    if (typeof value === "string") {
      const allowedSet = WEB_DIRECT_STRING_ALLOWLIST[key];
      if (allowedSet?.has(value)) sanitized[key] = value;
    } else if (typeof value === "boolean" && (key === "has_projects" || key === "site_prompt")) {
      sanitized[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value) && (key === "duration_ms" || key === "wait_ms")) {
      sanitized[key] = Math.max(0, Math.min(1_000_000_000, Math.round(value)));
    }
  }
  const dedupeKey = input.dedupeKey ?? `web_direct:${feature}:${action}:${String(sanitized.outcome ?? "")}`;
  const dedupeMs = typeof input.minimumIntervalMs === "number" && Number.isFinite(input.minimumIntervalMs)
    ? Math.max(1_000, input.minimumIntervalMs)
    : 60_000;
  void enqueue("ade_feature_used", dedupeKey, dedupeMs, sanitized, currentUserId).catch(() => undefined);
  return true;
}

const SIGNUP_SOURCE = /^[a-z]{1,24}$/;
/** The site's first-touch slugs (`SIGNUP_SOURCES` in apps/account-directory/src/signupAnalytics.ts). */
const KNOWN_SIGNUP_SOURCES = new Set([
  "google", "bing", "chatgpt", "perplexity", "claude", "producthunt", "github", "x", "reddit", "hn",
  "youtube", "linkedin", "direct", "other",
]);

/**
 * In-memory fallback for attribution params stripped from `window.location`
 * during load, so hardened in-app WebViews that block `localStorage` still
 * preserve attribution when handing off to a real browser (`webBrowserHandoffHref`).
 */
let memorySignupSource: string | null = null;
let memorySignupEntry: { entry: string; at: number } | null = null;
let memorySignupAttribution: Record<string, string> | null = null;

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
  const anonId = url.searchParams.get(SIGNUP_ANON_ID_PARAM);
  const attribution = signupAttributionFromParams(url.searchParams, source);
  // daex.dev's "no" first, so it also covers a click on this same address and any click kept before.
  if (url.searchParams.get(GRAVITY_MEASURE_PARAM) === "0") turnGravityOffFromSite();
  const gravity = rememberGravityAttributionFromUrl(url);
  if (
    !url.searchParams.has(GRAVITY_MEASURE_PARAM)
    && source === null
    && entry === null
    && anonId === null
    && !gravity
    && !url.searchParams.has(SIGNUP_CAMPAIGN_PARAM)
    && !UTM_PARAMS.some((key) => url.searchParams.has(key))
  ) return;
  for (const key of [SIGNUP_SOURCE_PARAM, SIGNUP_ENTRY_PARAM, SIGNUP_CAMPAIGN_PARAM, SIGNUP_ANON_ID_PARAM, GRAVITY_MEASURE_PARAM, ...UTM_PARAMS]) {
    url.searchParams.delete(key);
  }
  if (gravity) {
    url.searchParams.delete(GRAVITY_ATTRIBUTION_PARAM);
    url.searchParams.delete(GRAVITY_LINK_TIME_PARAM);
    for (const key of GRAVITY_CLICK_PARAMS) url.searchParams.delete(key);
  }
  try {
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // The slugs stay in the address bar; nothing else depends on them.
  }
  if (!allowed()) return;
  if (source && KNOWN_SIGNUP_SOURCES.has(source) && !memorySignupSource) {
    memorySignupSource = source;
  }
  if (entry && SIGNUP_ENTRY.test(entry)) {
    memorySignupEntry = { entry, at: Date.now() };
  }
  if (Object.keys(attribution).length > 0 && !memorySignupAttribution) {
    memorySignupAttribution = attribution;
  }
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
    if (store && isValidAnonId(anonId)) {
      store.setItem(MARKETING_ANON_ID_KEY, anonId);
      if (!store.getItem(ID_KEY)) {
        store.setItem(ID_KEY, anonId);
      }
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
  const fromMemory = (): Record<string, string> | null => (memorySignupAttribution ? { ...memorySignupAttribution } : null);
  try {
    const store = storage();
    if (!store) return fromMemory();
    const raw = store.getItem(SIGNUP_ATTRIBUTION_KEY);
    if (raw === null) return fromMemory();
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return fromMemory();
    const out: Record<string, string> = {};
    for (const key of ["campaign", ...UTM_PARAMS]) {
      const value = parsed[key];
      if (typeof value === "string" && signupCampaignSlug(value) === value) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : fromMemory();
  } catch {
    return fromMemory();
  }
}

/** Whether this browser may send analytics (and ad conversions): no opt-out, no Do Not Track, not automated. */
export function webAnalyticsAllowed(): boolean {
  return allowed();
}

/** The site button that opened the web app in the last week, for the sign-up's metadata. */
export function webSignupEntry(): string | null {
  if (!allowed()) return null;
  const fallback = (): string | null => {
    if (!memorySignupEntry) return null;
    if (Date.now() - memorySignupEntry.at > SIGNUP_ENTRY_TTL_MS || !SIGNUP_ENTRY.test(memorySignupEntry.entry)) return null;
    return memorySignupEntry.entry;
  };
  try {
    const store = storage();
    if (!store) return fallback();
    const raw = store.getItem(SIGNUP_ENTRY_KEY);
    if (raw === null) return fallback();
    const parsed = JSON.parse(raw) as { entry?: unknown; at?: unknown } | null;
    if (!parsed || typeof parsed.entry !== "string" || typeof parsed.at !== "number") return fallback();
    if (memorySignupEntry && memorySignupEntry.at > parsed.at) {
      const fresher = fallback();
      if (fresher) return fresher;
    }
    if (Date.now() - parsed.at > SIGNUP_ENTRY_TTL_MS || !SIGNUP_ENTRY.test(parsed.entry)) return null;
    return parsed.entry;
  } catch {
    return fallback();
  }
}

/** When daex.dev's "no" (`?daex_gm=0`) arrived, held in memory too: a failed write still counts for this page. */
let gravityOffFromSiteAt: number | null = null;

/** daex.dev passed this browser's "no" along: nothing more goes to Gravity from here, and any kept click is dropped. */
function turnGravityOffFromSite(): void {
  gravityOffFromSiteAt = Date.now();
  try {
    storage()?.setItem(GRAVITY_MEASURE_OFF_KEY, String(gravityOffFromSiteAt));
    storage()?.removeItem(GRAVITY_ATTRIBUTION_KEY);
    window.sessionStorage.removeItem(GRAVITY_PENDING_SESSION_KEY);
  } catch {
    // The in-memory "no" holds for this page.
  }
}

/**
 * Gravity measurement needs the same consent, no Global Privacy Control
 * signal, and no "no" carried from daex.dev. Unreadable storage counts as a no.
 */
function gravityAllowed(): boolean {
  if (!allowed() || gravityOffFromSiteAt !== null) return false;
  if (typeof navigator !== "undefined" && (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true) return false;
  try {
    return storage()?.getItem(GRAVITY_MEASURE_OFF_KEY) == null;
  } catch {
    return false;
  }
}

/**
 * A "no" from daex.dev is lifted only by a click on a link daex.dev made after
 * it (`?daex_gt=`), which it does only once website analytics is back on there.
 * An older saved link, or a "no" whose time can't be read, keeps it.
 */
function liftGravityOffFromSite(url: URL, nowMs: number): void {
  const linkTime = Number(url.searchParams.get(GRAVITY_LINK_TIME_PARAM));
  if (!Number.isSafeInteger(linkTime) || linkTime > nowMs + 10 * 60_000) return;
  let offAt = gravityOffFromSiteAt;
  try {
    const stored = storage()?.getItem(GRAVITY_MEASURE_OFF_KEY);
    if (stored != null) offAt = Math.max(offAt ?? 0, /^\d{1,16}$/.test(stored) ? Number(stored) : Number.POSITIVE_INFINITY);
  } catch {
    return;
  }
  if (offAt !== null && linkTime <= offAt) return;
  gravityOffFromSiteAt = null;
  try {
    storage()?.removeItem(GRAVITY_MEASURE_OFF_KEY);
  } catch {
    // The earlier "no" stays.
  }
}

/** The visitor's region answer (`/_r`, once per session): "1" for the US or Canada, "0" otherwise or unknown. */
function gravityRegion(): "1" | "0" | null {
  try {
    const value = window.sessionStorage.getItem(GRAVITY_REGION_SESSION_KEY);
    return value === "1" || value === "0" ? value : null;
  } catch {
    return "0";
  }
}

/**
 * Moves a click that waited for the region answer into the kept one, or drops
 * it: a click is kept only for a visitor in the US or Canada (the campaign's
 * countries; never the EU, the EEA, the UK or Switzerland).
 */
function settlePendingGravityClick(): void {
  try {
    const pending = window.sessionStorage.getItem(GRAVITY_PENDING_SESSION_KEY);
    if (pending === null) return;
    const region = gravityRegion();
    if (region === null) return;
    window.sessionStorage.removeItem(GRAVITY_PENDING_SESSION_KEY);
    if (region !== "1" || !gravityAllowed()) return;
    const attribution = decodeGravityAttribution(pending, Date.now());
    if (!attribution) return;
    // A newer click kept before stays (`capturedAt`).
    const keptValue = storage()?.getItem(GRAVITY_ATTRIBUTION_KEY) ?? null;
    const kept = keptValue ? decodeGravityAttribution(keptValue, Date.now()) : null;
    if (kept && kept.capturedAt > attribution.capturedAt) return;
    storage()?.setItem(GRAVITY_ATTRIBUTION_KEY, pending);
  } catch {
    // Without storage the sign-up carries no click.
  }
}

/**
 * Keeps the Gravity ad click on this address: `?daex_gr=` from the marketing
 * site, else Gravity's own click parameters when an ad landed here directly.
 * A newer click replaces an older one. Answers whether the address carried
 * any (so the caller takes them off the address bar), kept or not.
 */
function rememberGravityAttributionFromUrl(url: URL): boolean {
  const carried = url.searchParams.get(GRAVITY_ATTRIBUTION_PARAM);
  const direct = GRAVITY_CLICK_PARAMS.some((key) => url.searchParams.has(key));
  if (carried === null && !direct) return false;
  const now = Date.now();
  // A valid click on a link daex.dev made after its earlier "no" lifts that "no" (one on this same address still wins).
  if (carried !== null && url.searchParams.get(GRAVITY_MEASURE_PARAM) !== "0" && decodeGravityAttribution(carried, now)) liftGravityOffFromSite(url, now);
  if (!gravityAllowed()) return true;
  const attribution = carried !== null
    ? decodeGravityAttribution(carried, now)
    : sanitizeGravityAttribution({
      click: gravityClickFromSearch(url.search),
      capturedAt: now,
      landingUrl: `${url.origin}${url.pathname}`,
    }, now);
  if (!attribution) return true;
  // Held for this session until `/_r` says where the visitor is (`settlePendingGravityClick`).
  try {
    window.sessionStorage.setItem(GRAVITY_PENDING_SESSION_KEY, encodeGravityAttribution(attribution));
  } catch {
    // Without storage the sign-up carries no click.
  }
  settlePendingGravityClick();
  return true;
}

/** The kept Gravity ad click (`?daex_gr=` form), for the sign-up's metadata; the account server checks it again. */
export function webGravityAttribution(): string | null {
  if (!gravityAllowed() || gravityRegion() !== "1") return null;
  try {
    const value = storage()?.getItem(GRAVITY_ATTRIBUTION_KEY) ?? null;
    if (!value) return null;
    if (decodeGravityAttribution(value, Date.now())) return value;
    storage()?.removeItem(GRAVITY_ATTRIBUTION_KEY);
    return null;
  } catch {
    return null;
  }
}

/**
 * This page's address for the person's real browser ("Open in Chrome", "Copy
 * link" in an in-app browser, which has its own storage): the kept ad click
 * was taken off the address bar when it arrived, so it goes along again, under
 * the same consent, Global Privacy Control and region checks. A browser that
 * may not measure passes its "no" instead, as daex.dev's links do. The other
 * browser checks its own consent and region before it keeps the click. Never
 * `?daex_gt=`: only a link daex.dev made lifts an earlier "no".
 */
export function webBrowserHandoffHref(): string {
  const url = new URL(window.location.href);
  const source = webSignupSource();
  if (source && !url.searchParams.has(SIGNUP_SOURCE_PARAM)) {
    url.searchParams.set(SIGNUP_SOURCE_PARAM, source);
  }
  const entry = webSignupEntry();
  if (entry && !url.searchParams.has(SIGNUP_ENTRY_PARAM)) {
    url.searchParams.set(SIGNUP_ENTRY_PARAM, entry);
  }
  const attribution = webSignupAttribution();
  if (attribution) {
    if (
      attribution.campaign
      && attribution.campaign !== attribution.utm_campaign
      && !url.searchParams.has(SIGNUP_CAMPAIGN_PARAM)
    ) {
      url.searchParams.set(SIGNUP_CAMPAIGN_PARAM, attribution.campaign);
    }
    for (const key of UTM_PARAMS) {
      const value = attribution[key];
      if (value && !url.searchParams.has(key)) url.searchParams.set(key, value);
    }
  }
  const gravity = webGravityAttribution();
  if (gravity) url.searchParams.set(GRAVITY_ATTRIBUTION_PARAM, gravity);
  else if (!gravityAllowed()) url.searchParams.set(GRAVITY_MEASURE_PARAM, "0");
  return url.href;
}

/**
 * Asks this origin's `/_r` (`public/_worker.js`) once per browser session
 * whether the visitor is in the US or Canada, the only places DAEX reports a
 * sign-up to Gravity without an ad click. Production on DAEX's own web origin
 * only; any failure counts as no.
 */
export function resolveWebGravityRegion(): void {
  if (!import.meta.env.PROD || typeof window === "undefined") return;
  if (window.location.protocol !== "https:" || !FIRST_PARTY_HOSTS.has(window.location.hostname)) return;
  if (!gravityAllowed()) return;
  try {
    if (window.sessionStorage.getItem(GRAVITY_REGION_SESSION_KEY) !== null) return;
  } catch {
    return;
  }
  void fetch("/_r", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(5_000) })
    .then(async (response) => (response.ok ? ((await response.json()) as { gravityMeasure?: unknown }) : null))
    .catch(() => null)
    .then((body) => {
      try {
        window.sessionStorage.setItem(GRAVITY_REGION_SESSION_KEY, body?.gravityMeasure === true ? "1" : "0");
      } catch {
        // Asked again next load.
      }
      settlePendingGravityClick();
    });
}

/**
 * Whether a sign-up from this browser may be reported to Gravity without an ad
 * click (`daex_gm` in the sign-up's metadata): the same consent as the click,
 * no "no" carried from daex.dev, and a visitor in the US or Canada.
 */
export function webGravityMeasure(): boolean {
  return gravityAllowed() && gravityRegion() === "1";
}

/** A finished sign-in or sign-up used the kept click (or the person already had an account): it is not used again. */
export function forgetWebGravityAttribution(): void {
  try {
    storage()?.removeItem(GRAVITY_ATTRIBUTION_KEY);
    window.sessionStorage.removeItem(GRAVITY_PENDING_SESSION_KEY);
  } catch {
    // Nothing kept.
  }
}

/** The kept first-touch slug, for the sign-up's metadata; the account server checks it against its list. */
export function webSignupSource(): string | null {
  if (!allowed()) return null;
  const fromMemory = (): string | null => (memorySignupSource && SIGNUP_SOURCE.test(memorySignupSource) ? memorySignupSource : null);
  try {
    const store = storage();
    if (!store) return fromMemory();
    const value = store.getItem(SIGNUP_SOURCE_KEY);
    if (value === null) return fromMemory();
    return SIGNUP_SOURCE.test(value) ? value : fromMemory();
  } catch {
    return fromMemory();
  }
}

/**
 * The anonymous marketing or web distinct id for post-sign-up PostHog stitching
 * (`daex_signup_anon_id` in Clerk sign-up `unsafe_metadata`), validated as a
 * random token and never an account id or PII.
 */
export function webSignupAnonId(): string | null {
  if (!allowed()) return null;
  try {
    const store = storage();
    const marketing = store?.getItem(MARKETING_ANON_ID_KEY) ?? null;
    if (isValidAnonId(marketing)) return marketing;
    const local = store?.getItem(ID_KEY) ?? null;
    return isValidAnonId(local) ? local : null;
  } catch {
    return null;
  }
}
