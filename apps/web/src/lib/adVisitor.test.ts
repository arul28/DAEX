import assert from "node:assert/strict";
import { test } from "vitest";

import {
  createAdVisitorSession,
  isPaidAdLanding,
  isPaidAdSearch,
  readBrowserAdVisitor,
  readPaidAdLandingFromSessionStorage,
} from "./adVisitor";
import {
  captureGravityClickFromUrl,
  GRAVITY_ATTRIBUTION_STORAGE_NAME,
  hasStoredGravityAttribution,
  resolveGravityRegion,
  stopGravityMeasurement,
  subscribeGravityAttribution,
} from "./gravityPixel";
import { LANDING_STORAGE_KEY } from "./marketingAnalytics";

function createMemoryStorage() {
  const values = new Map<string, string>();
  let writes = 0;
  return {
    values,
    get writes() {
      return writes;
    },
    getItem(key: string): string | null {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      writes += 1;
      values.set(key, value);
    },
    removeItem(key: string): void {
      writes += 1;
      values.delete(key);
    },
  };
}

test("matches paid ad traffic from Gravity clicks, paid mediums, ad campaigns, and paid click IDs", () => {
  const positiveSearches = [
    "?grclid=gr_click_123",
    "?grcpid=camp_456&oppref=1",
    "?utm_source=gravity",
    "?utm_source=Gravity&utm_medium=ai_suggestion&utm_campaign=gravity-cloud",
    "?utm_medium=ai_suggestion",
    "?utm_medium=paid",
    "?utm_medium=cpc",
    "?utm_medium=PPC",
    "?utm_medium=paid_social",
    "?utm_medium=cpm",
    "?utm_medium=display",
    "?utm_campaign=gravity-cloud",
    "?utm_campaign=gravity-free",
    "?utm_campaign=gravity-ios",
    "?utm_campaign=gravity-mac",
    "?utm_source=x&utm_medium=social&utm_campaign=free-machines-ad",
    "?utm_campaign=FREE-MACHINES-AD",
    "?daex_src=free-machines-ad",
    "?daex_campaign=free-machines-ad",
    "?twclid=2-abc123",
    "?gclid=CjwKCAiA123",
    "?fbclid=IwAR0abc&utm_medium=paid_social",
    "?msclkid=ms123",
    "?ttclid=tt123",
  ];
  for (const search of positiveSearches) {
    assert.equal(isPaidAdSearch(search), true, `expected paid ad match for ${search}`);
  }

  assert.equal(isPaidAdLanding({ utm_source: "gravity" }), true);
  assert.equal(isPaidAdLanding({ utm_medium: "ai_suggestion" }), true);
  assert.equal(isPaidAdLanding({ utm_campaign: "gravity-mac" }), true);
  assert.equal(isPaidAdLanding({ daex_campaign: "free-machines-ad" }), true);
});

test("rejects organic, direct, referral, and plain social traffic", () => {
  const negativeSearches = [
    "",
    "?",
    "?utm_source=chatgpt.com",
    "?utm_source=producthunt&utm_medium=referral&utm_campaign=launch",
    "?utm_source=betalist",
    "?utm_source=discord&utm_medium=community",
    "?utm_source=email&utm_medium=newsletter",
    "?utm_source=hn",
    "?utm_source=github",
    "?utm_source=x&utm_medium=social",
    "?utm_source=x&utm_medium=social&utm_campaign=launch-thread",
    "?fbclid=organic_share",
    "?utm_source=facebook&utm_medium=social&fbclid=organic_click",
    "?daex_src=x",
    "?daex_src=google",
    "?daex_src=organic-download",
    "?daex_campaign=launch",
    "?oppref=1",
    "?twclid=&gclid=%20",
    "?utm_campaign=gravity-",
    "?utm_campaign=-ad",
    "?daex_src=-ad",
  ];
  for (const search of negativeSearches) {
    assert.equal(isPaidAdSearch(search), false, `expected non-ad for ${search}`);
  }

  assert.equal(isPaidAdLanding(null), false);
  assert.equal(isPaidAdLanding({ $referring_domain: "chatgpt.com" }), false);
  assert.equal(isPaidAdLanding({ utm_source: "x", utm_medium: "social" }), false);
  assert.equal(isPaidAdLanding({ utm_source: "producthunt", daex_campaign: "launch" }), false);
});

test("keeps SPA session ad state in memory without storage writes when analytics is off or GPC is set", () => {
  const sessionStorage = createMemoryStorage();
  sessionStorage.setItem(LANDING_STORAGE_KEY, JSON.stringify({ utm_source: "gravity" }));
  const writesBefore = sessionStorage.writes;

  // With analytics disabled or GPC set, sessionStorage landing attribution is not read.
  assert.equal(readPaidAdLandingFromSessionStorage(sessionStorage, false), false);
  // With analytics allowed, stored landing attribution is read cleanly without writing.
  assert.equal(readPaidAdLandingFromSessionStorage(sessionStorage, true), true);
  assert.equal(sessionStorage.writes, writesBefore);

  // Client-side navigation (/models?utm_source=gravity -> /pricing) stays ad-attributed in memory only.
  const session = createAdVisitorSession();
  let notifications = 0;
  const off = session.subscribe(() => {
    notifications += 1;
  });
  assert.equal(session.hasMatched(), false);
  assert.equal(session.rememberSearch("?utm_source=x&utm_medium=social"), false);
  assert.equal(notifications, 0);

  assert.equal(session.rememberSearch("?utm_source=gravity"), true);
  assert.equal(session.hasMatched(), true);
  assert.equal(notifications, 1);

  // Even without window/analytics, readBrowserAdVisitor returns true from the in-memory session alone.
  assert.equal(readBrowserAdVisitor("", session), true);
  assert.equal(sessionStorage.writes, writesBefore);
  off();
});

test("Gravity attribution respects GPC and analytics opt-out, clears on stopGravityMeasurement, handles corrupt storage, and notifies subscribers", async () => {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let gpc = false;

  const fakeWindow = {
    location: { hostname: "localhost", origin: "https://daex.dev", pathname: "/models", protocol: "https:", search: "" },
    localStorage,
    sessionStorage,
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent() {
      return true;
    },
  };
  const fakeNavigator = {
    get globalPrivacyControl() {
      return gpc;
    },
    userAgent: "Mozilla/5.0",
    webdriver: false,
  };
  const fakeDocument = { cookie: "" };

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: fakeNavigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });

  let notifications = 0;
  const unsubscribe = subscribeGravityAttribution(() => {
    notifications += 1;
  });

  try {
    await resolveGravityRegion();

    // GPC on: capture writes nothing to localStorage and stored check stays false.
    gpc = true;
    const nowMs = Date.now();
    captureGravityClickFromUrl({ search: "?grclid=gpc_blocked", pathname: "/models" }, nowMs);
    assert.equal(localStorage.writes, 0);
    assert.equal(hasStoredGravityAttribution(nowMs), false);

    // Analytics on + GPC off: capture writes once, notifies subscribers, and reports stored click.
    gpc = false;
    captureGravityClickFromUrl({ search: "?grclid=live_click_1", pathname: "/models" }, nowMs);
    assert.equal(localStorage.writes, 1);
    assert.ok(localStorage.getItem(GRAVITY_ATTRIBUTION_STORAGE_NAME));
    assert.equal(notifications, 1);
    assert.equal(hasStoredGravityAttribution(nowMs), true);
    assert.equal(readBrowserAdVisitor("", createAdVisitorSession()), true);

    // Turning on GPC immediately hides stored attribution and sessionStorage landing without writes.
    sessionStorage.setItem(LANDING_STORAGE_KEY, JSON.stringify({ utm_source: "gravity" }));
    gpc = true;
    assert.equal(hasStoredGravityAttribution(nowMs), false);
    assert.equal(readBrowserAdVisitor("", createAdVisitorSession()), false);
    assert.equal(localStorage.writes, 1);

    // Corrupt localStorage overwrite must not resurrect the previously cached valid Gravity click.
    gpc = false;
    localStorage.setItem(GRAVITY_ATTRIBUTION_STORAGE_NAME, "{corrupt");
    assert.equal(hasStoredGravityAttribution(nowMs), false);
    assert.equal(hasStoredGravityAttribution(nowMs), false);

    // Re-capture and verify stopGravityMeasurement clears stored attribution and notifies subscribers.
    captureGravityClickFromUrl({ search: "?grclid=live_click_2", pathname: "/models" }, nowMs);
    assert.equal(hasStoredGravityAttribution(nowMs), true);
    const beforeStop = notifications;
    stopGravityMeasurement();
    assert.equal(localStorage.getItem(GRAVITY_ATTRIBUTION_STORAGE_NAME), null);
    assert.equal(notifications, beforeStop + 1);
    assert.equal(hasStoredGravityAttribution(nowMs), false);

    // Cross-tab storage events notify subscribers too.
    const beforeStorageEvent = notifications;
    for (const fn of listeners.get("storage") ?? []) {
      fn({ key: GRAVITY_ATTRIBUTION_STORAGE_NAME });
    }
    assert.equal(notifications, beforeStorageEvent + 1);
  } finally {
    unsubscribe();
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete (globalThis as Record<string, unknown>).window;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else delete (globalThis as Record<string, unknown>).document;
  }
});
