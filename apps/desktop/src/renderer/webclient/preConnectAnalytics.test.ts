import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error Cloudflare Pages worker is plain ESM JS without a .d.ts file.
import workerModule from "./public/_worker.js";
import { encodeGravityAttribution } from "../../shared/gravityAttribution";

const worker = workerModule as {
  fetch: (request: Request, env: { ASSETS: { fetch: (req: Request) => Promise<Response> } }) => Promise<Response>;
};

const VALID_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// Allowlisted synthetic PostHog token fixture from .gitleaks.toml.
const TEST_POSTHOG_TOKEN = "phc_abcdefgh12345678";

function analyticsRequest(overrides: {
  url?: string;
  method?: string;
  headers?: Record<string, string | null>;
  body?: string;
  cf?: Record<string, unknown>;
} = {}): Request {
  const url = overrides.url ?? "https://app.ade-app.dev/_t/batch/";
  const defaultHeaders: Record<string, string> = {
    Origin: "https://app.ade-app.dev",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Content-Type": "application/json",
    "User-Agent": VALID_UA,
  };
  const headers = new Headers();
  for (const [k, v] of Object.entries({ ...defaultHeaders, ...(overrides.headers ?? {}) })) {
    if (v !== null) headers.set(k, v);
  }
  const req = new Request(url, {
    method: overrides.method ?? "POST",
    headers,
    body: overrides.method === "GET" ? undefined : (overrides.body ?? JSON.stringify({ api_key: TEST_POSTHOG_TOKEN, batch: [] })),
  });
  if (overrides.cf) {
    Object.defineProperty(req, "cf", { value: overrides.cf, configurable: true });
  }
  return req;
}

const dummyEnv = {
  ASSETS: {
    fetch: vi.fn(async () => new Response("ok", { status: 200 })),
  },
};

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function installFakeBrowser(userAgent: string) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const docListeners = new Map<string, Set<(event: Event) => void>>();
  const localStorage = createMemoryStorage();
  const fakeWindow = {
    location: {
      protocol: "https:",
      hostname: "app.ade-app.dev",
      origin: "https://app.ade-app.dev",
      href: "https://app.ade-app.dev/",
      search: "",
    },
    localStorage,
    history: { state: null, replaceState: vi.fn() },
    addEventListener: (type: string, fn: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener: (type: string, fn: (event: Event) => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
  };
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("navigator", { userAgent, webdriver: false, doNotTrack: null });
  const dispatch = (type: string, init: Record<string, unknown>) => {
    for (const fn of [...(listeners.get(type) ?? [])]) {
      fn({ type, ...init } as unknown as Event);
    }
  };
  return { localStorage, dispatch };
}

describe("webclient Cloudflare Pages _worker.js analytics guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards a same-origin browser POST /_t/batch/ to PostHog", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: 1 }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const response = await worker.fetch(analyticsRequest(), dummyEnv);
    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://us.i.posthog.com/batch/");
  });

  it("forwards same-origin Session Replay config, flags, and snapshot routes while rejecting unknown /_t/ paths", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );

    const configRes = await worker.fetch(analyticsRequest({
      url: `https://app.ade-app.dev/_t/array/${TEST_POSTHOG_TOKEN}/config`,
      method: "GET",
      headers: { Origin: null, "Content-Type": null },
    }), dummyEnv);
    expect(configRes.status).toBe(200);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(`https://us-assets.i.posthog.com/array/${TEST_POSTHOG_TOKEN}/config`);

    const flagsRes = await worker.fetch(analyticsRequest({
      url: "https://app.ade-app.dev/_t/flags/?v=2",
      headers: { "Content-Type": "text/plain" },
      body: "eyJ0b2tlbiI6InBoY18xIn0=",
    }), dummyEnv);
    expect(flagsRes.status).toBe(200);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://us.i.posthog.com/flags/?v=2");

    const snapRes = await worker.fetch(analyticsRequest({
      url: "https://app.ade-app.dev/_t/s/?ip=0&compression=gzip-js",
      headers: { "Content-Type": "text/plain", "Sec-Fetch-Mode": "no-cors" },
      body: "compressed-snapshot",
    }), dummyEnv);
    expect(snapRes.status).toBe(200);
    expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://us.i.posthog.com/s/?ip=0&compression=gzip-js");

    const unknownRes = await worker.fetch(analyticsRequest({
      url: "https://app.ade-app.dev/_t/other/",
    }), dummyEnv);
    expect(unknownRes.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["missing Origin", { headers: { Origin: null } }],
    ["cross-origin Origin", { headers: { Origin: "https://evil.example" } }],
    ["missing Sec-Fetch-Site", { headers: { "Sec-Fetch-Site": null } }],
    ["cross-site Sec-Fetch-Site", { headers: { "Sec-Fetch-Site": "cross-site" } }],
    ["navigate Sec-Fetch-Mode", { headers: { "Sec-Fetch-Mode": "navigate" } }],
    ["non-JSON Content-Type", { headers: { "Content-Type": "text/plain" } }],
    ["empty User-Agent", { headers: { "User-Agent": "" } }],
    ["spoofed Chrome/125 + Edge/12.246 bot", {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.60 Safari/537.36 Edge/12.246",
      },
    }],
    ["Perplexity-User crawler", { headers: { "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0)" } }],
    ["Claude-User crawler", { headers: { "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)" } }],
    ["HeadlessChrome", { headers: { "User-Agent": "Mozilla/5.0 HeadlessChrome/130.0.0.0 Safari/537.36" } }],
    ["curl client", { headers: { "User-Agent": "curl/8.7.1" } }],
    ["Cloudflare verifiedBot", { cf: { botManagement: { verifiedBot: true, score: 99 } } }],
    ["Cloudflare low bot score", { cf: { botManagement: { verifiedBot: false, score: 12 } } }],
    ["Cloudflare low clientTrustScore", { cf: { clientTrustScore: 10 } }],
  ])("rejects %s with 403 and never forwards upstream", async (_label, overrides) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await worker.fetch(analyticsRequest(overrides), dummyEnv);
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("preConnectAnalytics human-interaction gate", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("sends only closed account deletion outcomes without a computer and honors opt-out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PROD", true as unknown as string);
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", TEST_POSTHOG_TOKEN);
    const { localStorage, dispatch } = installFakeBrowser(VALID_UA);
    const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const mod = await import("./preConnectAnalytics");
    mod.noteWebClientHumanInteraction();
    const capture = (outcome: string, reason: string) => mod.tryCaptureWebDirectFeature({
      event: "ade_feature_used",
      properties: { feature: "account", action: "delete_account", outcome, reason, email: "private@example.test", userId: "private-user" },
    });
    capture("failed", "timeout");
    capture("failed", "private error");
    mod.resetWebClientAnalyticsIdentity();
    capture("completed", "network");
    dispatch("pagehide", { isTrusted: true });
    expect(send).toHaveBeenCalledOnce();
    const payload = String(send.mock.calls[0]?.[1]?.body);
    expect(payload).not.toContain("private");
    const { batch } = JSON.parse(payload);
    expect(batch.map(({ properties }: { properties: Record<string, string> }) => [properties.outcome, properties.reason]))
      .toEqual([["failed", "timeout"], ["failed", "unknown"], ["completed", undefined]]);
    // The next sign-in can claim the browser's anonymous ID, never this event.
    expect(mod.webSignupAnonId()).toBeNull();
    expect(batch[2].properties.distinct_id).toBeTruthy();
    expect(batch[2].properties.$session_id).toBeUndefined();
    localStorage.setItem("ade:web-product-analytics-enabled", "false");
    capture("failed", "network");
    dispatch("pagehide", { isTrusted: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it("holds signed-out boot/gate events in memory until human interaction, then flushes on timer or pagehide", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PROD", true as unknown as string);
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", TEST_POSTHOG_TOKEN);
    const { localStorage, dispatch } = installFakeBrowser(VALID_UA);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));

    const mod = await import("./preConnectAnalytics");
    mod.captureWebClientOpened(null);
    mod.captureWebPreConnectStep("gate_viewed", null);
    await Promise.resolve();

    // No interaction yet (and untrusted events or pagehide must not flush held events).
    dispatch("pointermove", { isTrusted: false, pointerType: "mouse", screenX: 1, screenY: 1 });
    dispatch("pagehide", { isTrusted: true });
    vi.advanceTimersByTime(5_000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);

    // Three trusted mouse moves verify a human and release held events.
    dispatch("pointermove", { isTrusted: true, pointerType: "mouse", screenX: 10, screenY: 10 });
    dispatch("pointermove", { isTrusted: true, pointerType: "mouse", screenX: 20, screenY: 20 });
    expect(fetchSpy).not.toHaveBeenCalled();
    dispatch("pointermove", { isTrusted: true, pointerType: "mouse", screenX: 30, screenY: 30 });
    vi.advanceTimersByTime(2_500);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const payload = JSON.parse(String((fetchSpy.mock.calls[0]?.[1] as RequestInit).body)) as {
      batch: Array<{ event: string; properties: Record<string, unknown> }>;
    };
    expect(payload.batch.map((e) => e.event)).toEqual(["ade_app_opened", "ade_feature_used"]);
    expect(payload.batch[0]?.properties.source).toBe("web_client_boot");
    expect(payload.batch[1]?.properties.action).toBe("web_gate_viewed");
  });

  it("flushes held events synchronously on explicit sign-in click before pagehide and blocks spoofed bot UAs", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PROD", true as unknown as string);
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", TEST_POSTHOG_TOKEN);

    // Spoofed bot UA sends nothing even if interaction is triggered.
    installFakeBrowser("Mozilla/5.0 Chrome/125.0.6422.60 Safari/537.36 Edge/12.246");
    const botFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    const botMod = await import("./preConnectAnalytics");
    botMod.captureWebClientOpened(null);
    botMod.noteWebClientHumanInteraction();
    vi.advanceTimersByTime(5_000);
    expect(botFetch).not.toHaveBeenCalled();

    // Real browser explicit sign-in click releases held events immediately before pagehide.
    vi.resetModules();
    botFetch.mockClear();
    const { dispatch } = installFakeBrowser(VALID_UA);
    const mod = await import("./preConnectAnalytics");
    mod.captureWebClientOpened(null);
    mod.captureWebPreConnectStep("gate_viewed", null);
    await Promise.resolve();
    mod.noteWebClientHumanInteraction();
    dispatch("pagehide", { isTrusted: true });

    expect(botFetch).toHaveBeenCalledOnce();
  });
});

describe("preConnectAnalytics sign-up attribution", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // An ad links straight to the web app with its campaign in `daex_src`; a coarse source slug stays a source.
  it("keeps an ad's daex_src as the campaign, not the source, and the utm values as slugs", async () => {
    installFakeBrowser(VALID_UA);
    (window.location as { href: string }).href =
      "https://app.ade-app.dev/?daex_src=Free-Machines-Ad&utm_source=X&utm_campaign=Free%20Machines%20Ad&keep=1";
    const mod = await import("./preConnectAnalytics");
    mod.rememberSignupSourceFromUrl();

    expect(mod.webSignupSource()).toBeNull();
    expect(mod.webSignupAttribution()).toEqual({
      campaign: "free-machines-ad",
      utm_source: "x",
      utm_campaign: "free-machines-ad",
    });
    expect(window.history.replaceState).toHaveBeenCalledWith(null, "", "/?keep=1");
  });

  it("preserves daex_src, daex_entry, daex_campaign, and utm_* params across webBrowserHandoffHref after replaceState strips them", async () => {
    installFakeBrowser(VALID_UA);
    (window.location as { href: string }).href =
      "https://app.ade-app.dev/?daex_src=x&daex_entry=hero&daex_campaign=surge-13&utm_source=twitter&utm_medium=social&utm_campaign=launch";
    const mod = await import("./preConnectAnalytics");
    mod.rememberSignupSourceFromUrl();
    // Simulate replaceState having stripped the query string from location.href.
    (window.location as { href: string }).href = "https://app.ade-app.dev/";

    const handoff = new URL(mod.webBrowserHandoffHref()).searchParams;
    expect(handoff.get("daex_src")).toBe("x");
    expect(handoff.get("daex_entry")).toBe("hero");
    expect(handoff.get("daex_campaign")).toBe("surge-13");
    expect(handoff.get("utm_source")).toBe("twitter");
    expect(handoff.get("utm_medium")).toBe("social");
    expect(handoff.get("utm_campaign")).toBe("launch");

    // Also survives when localStorage.getItem succeeds (returning null) while setItem throws QuotaExceededError.
    vi.resetModules();
    const { localStorage: quotaStore } = installFakeBrowser(VALID_UA);
    vi.spyOn(quotaStore, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    (window.location as { href: string }).href =
      "https://app.ade-app.dev/?daex_src=x&daex_entry=hero&daex_campaign=surge-13&utm_source=twitter";
    const quotaMod = await import("./preConnectAnalytics");
    quotaMod.rememberSignupSourceFromUrl();
    (window.location as { href: string }).href = "https://app.ade-app.dev/";
    const quotaHandoff = new URL(quotaMod.webBrowserHandoffHref()).searchParams;
    expect(quotaHandoff.get("daex_src")).toBe("x");
    expect(quotaHandoff.get("daex_entry")).toBe("hero");
    expect(quotaHandoff.get("daex_campaign")).toBe("surge-13");
    expect(quotaHandoff.get("utm_source")).toBe("twitter");
  });

  // Privacy policy, Ads section: a Gravity click is kept only in the US or Canada, and daex.dev's "no" drops it.
  it("keeps a Gravity ad click only once /_r says the US or Canada, drops it elsewhere, and drops a kept one when daex.dev passes a no", async () => {
    const click = "grclid=3f2b8c1e-5d4a-4b7e-9c1f-2a6d8e0b7c45&grcpid=camp-1&grsig=c2lnbmF0dXJl";
    const land = async (query: string, region: "0" | "1", fresh = true) => {
      if (fresh) {
        installFakeBrowser(VALID_UA);
        vi.stubGlobal("window", { ...window, sessionStorage: createMemoryStorage() });
        vi.resetModules();
      }
      window.sessionStorage.setItem("ade:web-gravity-measure-region", region);
      (window.location as { href: string }).href = `https://app.ade-app.dev/?${query}`;
      const mod = await import("./preConnectAnalytics");
      mod.rememberSignupSourceFromUrl();
      return mod;
    };
    // Outside the US and Canada: nothing kept, anywhere.
    const eu = await land(click, "0");
    expect(eu.webGravityAttribution()).toBeNull();
    expect([window.localStorage.length, window.sessionStorage.getItem("ade:web-gravity-pending-click")]).toEqual([0, null]);

    const us = await land(click, "1");
    expect(us.webGravityAttribution()).toEqual(expect.any(String));
    // "Open in Chrome" and "Copy link" from an in-app browser: the click goes along only where it may be kept, and a "no" goes instead.
    const handoff = (mod: typeof us) => new URL(mod.webBrowserHandoffHref()).searchParams;
    expect([handoff(us).get("daex_gr"), handoff(us).has("daex_gm")]).toEqual([us.webGravityAttribution(), false]);
    window.sessionStorage.setItem("ade:web-gravity-measure-region", "0");
    expect([...handoff(us).keys()].filter((key) => key.startsWith("daex_"))).toEqual([]);
    // daex.dev's "no" (website analytics off or GPC) drops the kept click and stops measuring.
    const off = await land("daex_gm=0", "1", false);
    expect([off.webGravityAttribution(), off.webGravityMeasure(), window.localStorage.getItem("ade:web-gravity-attribution")]).toEqual([null, false, null]);
    expect([handoff(off).get("daex_gr"), handoff(off).get("daex_gm")]).toEqual([null, "0"]);
    // A link daex.dev made before that "no" (saved, reopened) keeps it; one made after (analytics back on there) lifts it.
    const carried = encodeGravityAttribution({ click: { grclid: "9a1b2c3d-0000-4000-8000-000000000001" }, capturedAt: Date.now() - 120_000 });
    const old = await land(`daex_gr=${carried}&daex_gt=${Date.now() - 60_000}`, "1", false);
    expect(old.webGravityAttribution()).toBeNull();
    const back = await land(`daex_gr=${carried}&daex_gt=${Date.now() + 1}`, "1", false);
    expect(back.webGravityAttribution()).toBe(carried);
  });

  it("treats a one-word daex_src outside the source list as a campaign", async () => {
    installFakeBrowser(VALID_UA);
    (window.location as { href: string }).href = "https://app.ade-app.dev/?daex_src=summer";
    const mod = await import("./preConnectAnalytics");
    mod.rememberSignupSourceFromUrl();
    expect(mod.webSignupSource()).toBeNull();
    expect(mod.webSignupAttribution()).toEqual({ campaign: "summer" });
  });

  it("adopts ?daex_aid= from the marketing site, strips it from the URL, and stitches it via $identify on sign-in", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PROD", true as unknown as string);
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", TEST_POSTHOG_TOKEN);
    installFakeBrowser(VALID_UA);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    (window.location as { href: string }).href = "https://app.ade-app.dev/?daex_aid=mkt_anon_1234567890abcdef&keep=1";

    const mod = await import("./preConnectAnalytics");
    mod.rememberSignupSourceFromUrl();
    expect(window.history.replaceState).toHaveBeenCalledWith(null, "", "/?keep=1");
    expect(mod.webSignupAnonId()).toBe("mkt_anon_1234567890abcdef");

    await mod.identifyWebClientAccount("user_clerk_999");
    vi.advanceTimersByTime(2_500);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const payload = JSON.parse(String((fetchSpy.mock.calls[0]?.[1] as RequestInit).body)) as {
      batch: Array<{ event: string; properties: Record<string, unknown> }>;
    };
    expect(payload.batch).toHaveLength(1);
    expect(payload.batch[0]?.event).toBe("$identify");
    expect(payload.batch[0]?.properties.$anon_distinct_id).toBe("mkt_anon_1234567890abcdef");
    expect(payload.batch[0]?.properties.distinct_id).toMatch(/^ade_user_[0-9a-f]{32}$/);
    expect(payload.batch[0]?.properties).not.toHaveProperty("$process_person_profile");

    // Replay config returns the signed-in account hash and same-origin /_t host.
    const replay = await mod.getWebClientReplayConfig();
    expect(replay).toMatchObject({
      projectToken: TEST_POSTHOG_TOKEN,
      apiHost: "https://app.ade-app.dev/_t",
      distinctId: payload.batch[0]?.properties.distinct_id,
    });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("attaches active replay $session_id to pre-connect events and clears it on opt-out or sign-out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PROD", true as unknown as string);
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", TEST_POSTHOG_TOKEN);
    const { localStorage } = installFakeBrowser(VALID_UA);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));

    const mod = await import("./preConnectAnalytics");
    mod.noteWebClientHumanInteraction();
    // Queue event before replay starts, then start replay before flush fires -> flush backfills $session_id.
    mod.captureWebClientOpened(null);
    await Promise.resolve();
    mod.setActiveWebReplaySessionId("0193c4f1-7a8b-7000-8000-0000000000aa");
    expect(mod.getActiveWebReplaySessionId()).toBe("0193c4f1-7a8b-7000-8000-0000000000aa");
    vi.advanceTimersByTime(2_500);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const firstBatch = JSON.parse(String((fetchSpy.mock.calls[0]?.[1] as RequestInit).body)) as {
      batch: Array<{ event: string; properties: Record<string, unknown> }>;
    };
    expect(firstBatch.batch[0]?.properties.$session_id).toBe("0193c4f1-7a8b-7000-8000-0000000000aa");

    // Sign-out clears the active replay session id.
    mod.resetWebClientAnalyticsIdentity();
    expect(mod.getActiveWebReplaySessionId()).toBeNull();
    mod.captureWebPreConnectStep("gate_viewed", null);
    await Promise.resolve();
    vi.advanceTimersByTime(2_500);
    const secondBatch = JSON.parse(String((fetchSpy.mock.calls[1]?.[1] as RequestInit).body)) as {
      batch: Array<{ event: string; properties: Record<string, unknown> }>;
    };
    expect(secondBatch.batch[0]?.properties).not.toHaveProperty("$session_id");

    // Opt-out clears and prevents setting $session_id.
    mod.setActiveWebReplaySessionId("0193c4f1-7a8b-7000-8000-0000000000bb");
    expect(mod.getActiveWebReplaySessionId()).toBe("0193c4f1-7a8b-7000-8000-0000000000bb");
    localStorage.setItem("ade:web-product-analytics-enabled", "false");
    mod.notifyWebClientAnalyticsPreferenceChanged();
    expect(mod.getActiveWebReplaySessionId()).toBeNull();

    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
});
