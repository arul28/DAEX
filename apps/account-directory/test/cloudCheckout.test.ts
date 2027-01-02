import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCloudHarness, NOW, OWNER, providerCalls, seedAccount, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * DAEX Cloud's Checkout contract: the session a plan buy starts, the
 * idempotency key that keeps a second click from buying twice, and the return
 * URLs (docs/features/ade-cloud/README.md, "Plans, credits and sizes").
 */

const MONEY_ENV = { STRIPE_PRO_PRICE_ID: "price_pro" };
/** Each plan's own extra-hours price (Cloud 7); `price_extra` stays the first, graduated one older subscriptions hold. */
const EXTRA_PRICES = { STRIPE_MAX_PRICE_ID: "price_max", STRIPE_EXTRA_HOURS_PLUS_PRICE_ID: "price_extra_plus", STRIPE_EXTRA_HOURS_PRO_PRICE_ID: "price_extra_pro", STRIPE_EXTRA_HOURS_MAX_PRICE_ID: "price_extra_max" };

let clock = NOW;
let tokens: Record<string, string> = {};
let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  clock = NOW;
  // Minted against the real clock: the token check reads it, not the mocked one below.
  tokens = Object.fromEntries(await Promise.all([OWNER].map(async (sub) => [sub, await mintToken({ sub })])));
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: (caller) => tokens[caller], getClock: () => clock });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

describe("ADE Cloud checkout", () => {
  const checkout = (plan: string) => harness.send(OWNER, "POST", "/cloud/billing/checkout", { plan, knowsMax: true });

  it("Plus to Pro and straight back to Plus never hands out an expired Checkout session or replays a dead one", async () => {
    // A Checkout session is single-use: starting a second Checkout expires the
    // first. Its Stripe answer under the idempotency key is still remembered,
    // so the second Plus checkout must not replay the first (now expired) session.
    Object.assign(harness.env, MONEY_ENV, EXTRA_PRICES);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    const open = async (plan: string) => {
      const response = await checkout(plan);
      expect(response.status).toBe(200);
      return (await response.json() as { url: string }).url;
    };
    const plusFirst = await open("plus");
    const pro = await open("pro");
    const plusAgain = await open("plus");
    expect(new Set([plusFirst, pro, plusAgain]).size).toBe(3);
    // A double-submit while one session is still open hands out the same URL
    // and creates only one session: the second tab cannot buy twice.
    const double = await open("plus");
    expect(double).toBe(plusAgain);
    expect(providerCalls(harness, /POST .*\/checkout\/sessions$/)).toHaveLength(3);
  });

  it("a Stripe 5xx on Checkout is retried once under a new key, and a second click reuses the session that landed", async () => {
    Object.assign(harness.env, MONEY_ENV);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    // The first create fails on Stripe's side: the key stores the 500, so a
    // retry under the same key would replay it for a day.
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ error: { message: "internal" } }, 500) });
    const first = await checkout("plus");
    expect(first.status).toBe(200);
    const firstUrl = (await first.json() as { url: string }).url;
    // Stripe saved the 500 under the first key; the retry under a fresh key
    // created the session. A later click reuses that open session.
    const again = await checkout("plus");
    expect(again.status).toBe(200);
    expect((await again.json() as { url: string }).url).toBe(firstUrl);
    const creates = providerCalls(harness, /POST .*\/checkout\/sessions$/);
    expect(creates).toHaveLength(2);
    expect(creates[0]?.idempotencyKey).not.toBe(creates[1]?.idempotencyKey);
  });

  it("two tabs that both hit Stripe's 500 at once get the same Checkout session", async () => {
    Object.assign(harness.env, MONEY_ENV);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ error: { message: "internal" } }, 500) });
    // The second tab clicks 30 ms later, while the first tab's failing create
    // is still in flight. Both see the 500 and find no open session before
    // either retries; their retry creates are held until both have arrived, so
    // a retry key made from the millisecond clock differs for the two tabs and
    // creates two sessions.
    const fastFetch = harness.net.fetchStub;
    let firstKey: string | null = null;
    let secondTab: Promise<Response> | null = null;
    const retryWaiters: Array<() => void> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const isCreate = method === "POST" && /\/checkout\/sessions$/.test(url);
      if (!isCreate) return fastFetch(input, init);
      const key = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("idempotency-key");
      if (!firstKey) firstKey = key;
      if (key === firstKey) {
        const answer = await fastFetch(input, init);
        if (!secondTab) {
          clock += 30;
          secondTab = checkout("plus");
        }
        return answer;
      }
      // Stripe handles same-key creates one at a time: the second replays the
      // first answer. Hold both retries until both have arrived, then run them
      // in turn.
      await new Promise<void>((resolve) => {
        retryWaiters.push(resolve);
        if (retryWaiters.length === 2) retryWaiters.shift()!();
      });
      const answer = await fastFetch(input, init);
      retryWaiters.shift()?.();
      return answer;
    });
    const first = checkout("plus");
    const a = await first;
    expect(a.status).toBe(200);
    const url = (await a.json() as { url: string }).url;
    expect(secondTab).not.toBeNull();
    const b = await secondTab!;
    expect(b.status).toBe(200);
    expect((await b.json() as { url: string }).url).toBe(url);
    // Both tabs used the shared retry key, so Stripe created only one session.
    const creates = providerCalls(harness, /POST .*\/checkout\/sessions$/);
    expect(new Set(creates.map((call) => call.idempotencyKey)).size).toBe(2);
    expect(new Set(creates.map((call) => call.body?.customer))).toEqual(new Set(["cus_1"]));
  });

  it("two tabs whose 5xx retries cross a minute boundary still leave one Checkout session open", async () => {
    Object.assign(harness.env, MONEY_ENV);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    // Both tabs share the 10-minute primary key and receive its stored 500,
    // but their retries fall on either side of 12:01, so their fresh retry
    // keys differ. Reconciling after the retry keeps one payable session.
    clock = NOW + 59_999;
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ error: { message: "internal" } }, 500) });
    const fastFetch = harness.net.fetchStub;
    let secondTab: Promise<Response> | null = null;
    const retryWaiters: Array<() => void> = [];
    const doneWaiters: Array<() => void> = [];
    const holdUntilBothDone = () => new Promise<void>((resolve) => {
      doneWaiters.push(resolve);
      if (doneWaiters.length === 2) for (const release of doneWaiters.splice(0)) release();
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const isCreate = method === "POST" && /\/checkout\/sessions$/.test(url);
      if (!isCreate) return fastFetch(input, init);
      const key = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("idempotency-key");
      if (key && !key.includes("-retry-")) {
        const answer = await fastFetch(input, init);
        if (!secondTab) {
          clock = NOW + 60_029;
          secondTab = checkout("plus");
        }
        return answer;
      }
      await new Promise<void>((resolve) => {
        retryWaiters.push(resolve);
        if (retryWaiters.length === 2) retryWaiters.shift()!();
      });
      const answer = await fastFetch(input, init);
      retryWaiters.shift()?.();
      // Let both creates land before either tab reconciles the open sessions.
      await holdUntilBothDone();
      return answer;
    });
    const a = await checkout("plus");
    expect(a.status).toBe(200);
    const url = (await a.json() as { url: string }).url;
    expect(secondTab).not.toBeNull();
    const b = await secondTab!;
    expect(b.status).toBe(200);
    expect((await b.json() as { url: string }).url).toBe(url);
    expect(providerCalls(harness, /POST .*\/checkout\/sessions$/)).toHaveLength(4);
    expect(providerCalls(harness, /POST .*\/checkout\/sessions\/[^/]+\/expire$/).length).toBeGreaterThanOrEqual(1);
    // The surviving session is the one later clicks get.
    const later = await checkout("plus");
    expect((await later.json() as { url: string }).url).toBe(url);
    expect(providerCalls(harness, /POST .*\/checkout\/sessions$/)).toHaveLength(4);
  });

  it("a 409 in flight followed by a 500 still retries once under a fresh key", async () => {
    Object.assign(harness.env, MONEY_ENV);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ error: { message: "another request in flight" } }, 409) });
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ error: { message: "internal" } }, 500) });
    const response = await checkout("plus");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: expect.stringMatching(/^https:\/\/checkout\.stripe\.test\//) });
    const creates = providerCalls(harness, /POST .*\/checkout\/sessions$/);
    expect(creates).toHaveLength(3);
    // The 409 is retried under the same key (Stripe did not store it); the 5xx gets a key of its own.
    expect(creates[1]?.idempotencyKey).toBe(creates[0]?.idempotencyKey);
    expect(creates[2]?.idempotencyKey).not.toBe(creates[0]?.idempotencyKey);
  });

  it.each<[string, string, string]>([
    ["plus", "price_plan", "price_extra_plus"],
    ["pro", "price_pro", "price_extra_pro"],
    ["max", "price_max", "price_extra_max"],
  ])("a new %s subscription sells only the plan; extra hours join at that plan's own price when turned on, once", async (plan, planPrice, extraPrice) => {
    Object.assign(harness.env, MONEY_ENV, EXTRA_PRICES);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ url: "https://checkout.stripe.test/s" }) });

    const response = await harness.send(OWNER, "POST", "/cloud/billing/checkout", { plan });

    expect(response.status).toBe(200);
    const session = providerCalls(harness, /POST .*\/checkout\/sessions$/)[0]?.body ?? {};
    expect(Object.keys(session).filter((key) => key.startsWith("line_items[")).sort()).toEqual(["line_items[0][price]", "line_items[0][quantity]"]);
    expect(session["line_items[0][price]"]).toBe(planPrice);

    // Bought: the subscription holds the plan alone until extra hours go on.
    harness.exec("update cloud_accounts set plan = 'paid', paid_plan = ?, stripe_subscription_id = 'sub_1', stripe_status = 'active' where user_id = ?", plan, OWNER);
    harness.net.subscriptions.set("sub_1", { status: "active", customer: "cus_1", items: { data: [{ id: "si_plan", price: { id: planPrice } }] } });
    const extraHours = (enabled: boolean) => harness.send(OWNER, "POST", "/cloud/billing/extra-hours", { enabled });
    const added = () => providerCalls(harness, /POST .*\/subscription_items$/).map((call) => [call.body?.subscription, call.body?.price]);
    expect((await extraHours(true)).status).toBe(200);
    expect(added()).toEqual([["sub_1", extraPrice]]);
    // Off leaves the item at zero (what was used before still bills); on again adds nothing.
    expect((await extraHours(false)).status).toBe(200);
    expect((await extraHours(true)).status).toBe(200);
    expect(added()).toHaveLength(1);
    expect(providerCalls(harness, /DELETE .*\/subscription_items\//)).toHaveLength(0);
    expect(harness.row("select extra_enabled from cloud_accounts where user_id = ?", OWNER).extra_enabled).toBe(1);
  });

  // Where Stripe sends the person back comes only from this server's own settings, never from the request.
  it.each<[string, Row, Record<string, unknown>, { success: string; cancel: string } | null, Record<string, string>?]>([
    ["no returnTo: this server's page, on the request's origin", {}, {}, { success: "https://directory.test/billing/return?to=done&plan=plus", cancel: "https://directory.test/billing/return?to=cancelled" }],
    ["no returnTo with BILLING_RETURN_ORIGIN: the clean domain", { BILLING_RETURN_ORIGIN: "https://account.ade.test" }, {}, { success: "https://account.ade.test/billing/return?to=done&plan=plus", cancel: "https://account.ade.test/billing/return?to=cancelled" }],
    ["returnTo web: the web client's own origin (no Origin header)", { WEB_CLIENT_ORIGIN: "https://app.ade.test", WEB_CLIENT_EXTRA_ORIGINS: "https://app.daex.dev" }, { returnTo: "web" }, { success: "https://app.ade.test/?cloudReturn=done", cancel: "https://app.ade.test/?cloudReturn=cancelled" }],
    ["returnTo web: matching canonical Origin stays on canonical web client", { WEB_CLIENT_ORIGIN: "https://app.ade.test", WEB_CLIENT_EXTRA_ORIGINS: "https://app.daex.dev" }, { returnTo: "web" }, { success: "https://app.ade.test/?cloudReturn=done", cancel: "https://app.ade.test/?cloudReturn=cancelled" }, { origin: "https://app.ade.test" }],
    ["returnTo web: matching extra Origin returns to that web client", { WEB_CLIENT_ORIGIN: "https://app.ade.test", WEB_CLIENT_EXTRA_ORIGINS: "https://app.daex.dev" }, { returnTo: "web" }, { success: "https://app.daex.dev/?cloudReturn=done", cancel: "https://app.daex.dev/?cloudReturn=cancelled" }, { origin: "https://app.daex.dev" }],
    ["returnTo web with no web client set up is refused", {}, { returnTo: "web" }, null],
    ["a returnTo naming an address is refused", { WEB_CLIENT_ORIGIN: "https://app.ade.test" }, { returnTo: "https://evil.test" }, null],
  ])("checkout's way back: %s", async (_label, env, extra, expected, headers = {}) => {
    Object.assign(harness.env, MONEY_ENV, env);
    seedAccount(harness, OWNER, { stripe_customer_id: "cus_1" });
    harness.net.once.push({ match: /POST .*\/checkout\/sessions$/, reply: harness.net.reply({ url: "https://checkout.stripe.test/s" }) });

    const response = await harness.send(OWNER, "POST", "/cloud/billing/checkout", { plan: "plus", ...extra }, headers);

    const sessions = providerCalls(harness, /POST .*\/checkout\/sessions$/);
    if (!expected) {
      expect(response.status).toBe(400);
      expect(sessions).toHaveLength(0);
      return;
    }
    expect(response.status).toBe(200);
    expect(sessions[0]?.body?.success_url).toBe(expected.success);
    expect(sessions[0]?.body?.cancel_url).toBe(expected.cancel);
  });
});
