import * as Sentry from "@sentry/cloudflare";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportRelayFailure, sentryOptions } from "../src/sentry";
import { handleAccountVaultRoute } from "../src/accountVault";
import { handleRequest, resetSpendGuardsForTests, signPushRelayRequest, type PushRelayEnv } from "../src/relay";
import { resetApnsJwtCache, sendApnsPush } from "../src/apns";
import { deliverAccountLiveActivity } from "../src/liveActivity";
import { sqliteD1 } from "./sqliteD1";

type MachineRow = { machine_key: string; secret: string; created_at: string; last_seen_at: string };
type DeviceRow = {
  machine_key: string;
  device_id: string;
  apns_token: string | null;
  push_to_start_token: string | null;
  bundle_id: string;
  aps_environment: string;
  platform: string | null;
  device_name: string | null;
  registered_at: string;
  updated_at: string;
  generation: string | null;
};
type ActivityTokenRow = { machine_key: string; device_id: string; activity_id: string; token: string; updated_at: string };
type SuppressionRow = { machine_key: string; suppression_key: string; content_hash: string; published_at: string };

type RateCounter = { window_start: number; count: number; updated_at: string };

/** The relay's D1 on the real schema, with the stored rows the assertions read as properties. */
class RelayD1 {
  private readonly data = sqliteD1();

  prepare = this.data.DB.prepare;
  readonly batch = this.data.DB.batch;
  readonly insert = this.data.insert;
  readonly failNextBatchAt = this.data.failNextBatchAt;
  readonly beforeFirst = this.data.beforeFirst;

  get machines() {
    return this.data.stored<MachineRow>("machines");
  }

  get devices() {
    return this.data.stored<DeviceRow>("device_registrations");
  }

  get activityTokens() {
    return this.data.stored<ActivityTokenRow>("live_activity_tokens");
  }

  get suppressions() {
    return this.data.stored<SuppressionRow>("publish_suppression");
  }

  get rateCounters(): ReadonlyMap<string, RateCounter> {
    return new Map(this.data.stored<RateCounter & { bucket: string }>("rate_counters").map(({ bucket, ...counter }) => [bucket, counter]));
  }
}

// A real Worker SDK client with an in-memory transport. Both the request and the
// outbound breadcrumb carry synthetic markers that must never reach an issue.
async function relayEvents(work: () => Promise<void>, environment = "production") {
  const events: Sentry.Event[] = [];
  let attachments = 0;
  const pending: Promise<unknown>[] = [];
  const options: Sentry.CloudflareOptions = {
    ...sentryOptions({ SENTRY_ENVIRONMENT: environment, SENTRY_RELEASE: "fixture", SENTRY_DSN: "https://test@ingest.invalid/1" }),
    cacheClient: false,
    transport: () => ({
      send: async ([, items]) => {
        for (const [header, body] of items) {
          if (header.type === "event") events.push(body as Sentry.Event);
          if (header.type === "attachment") attachments++;
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  };
  const worker = Sentry.withSentry(() => options, {
    async fetch(_request: Request, _env: unknown, _ctx: ExecutionContext) {
      const scope = Sentry.getCurrentScope();
      scope.setUser({ id: "private-user" });
      scope.setTag("worker", "private-worker");
      scope.setExtra("detail", "private-extra");
      scope.setContext("fixture", { source: "private-context" });
      scope.addAttachment({ filename: "private-file", data: "private-bytes" });
      Sentry.addBreadcrumb({ category: "fetch", data: { url: "https://example.test/private-device" } });
      await work();
      return new Response("ok");
    },
  });
  const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException() {}, props: {} };
  await (await worker.fetch(new Request("https://relay.test/directory/accounts/private-account"), {}, ctx as ExecutionContext)).text();
  for (const task of pending) await task;
  expect(attachments).toBe(0);
  expect(JSON.stringify(events)).not.toMatch(/:repeat|private-|user_fixture|abababababababab/);
  return events;
}

const MACHINE_KEY = "a".repeat(32);
const SECRET = "s".repeat(48);
const P8_TEST_KEY = ""; // populated in beforeEach with a fresh generated key

async function generateTestP8(): Promise<string> {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  const bytes = new Uint8Array(pkcs8);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const body = btoa(binary).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
}

function makeEnv(db: RelayD1, apnsKey: string | undefined): PushRelayEnv {
  return {
    DB: db as unknown as D1Database,
    APNS_KEY: apnsKey,
    APNS_KEY_ID: apnsKey ? "TESTKEY123" : undefined,
    APNS_TEAM_ID: apnsKey ? "TESTTEAM12" : undefined,
  };
}

async function signedRequest(args: {
  method: string;
  path: string;
  body?: unknown;
  secret?: string;
  timestamp?: string;
}): Promise<Request> {
  const bodyText = args.body === undefined ? "" : JSON.stringify(args.body);
  const timestamp = args.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature = await signPushRelayRequest(args.secret ?? SECRET, {
    timestamp,
    method: args.method,
    pathname: args.path,
    body: bodyText,
  });
  return new Request(`https://push.example${args.path}`, {
    method: args.method,
    headers: {
      "content-type": "application/json",
      "x-ade-push-timestamp": timestamp,
      "x-ade-push-signature": signature,
    },
    body: args.body === undefined ? undefined : bodyText,
  });
}

function ipRequest(path: string, ip: string, init: RequestInit = {}): Request {
  return new Request(`https://push.example${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), "cf-connecting-ip": ip },
  });
}

async function claimMachine(db: RelayD1, env: PushRelayEnv): Promise<void> {
  const response = await handleRequest(
    new Request(`https://push.example/machines/${MACHINE_KEY}/claim`, {
      method: "POST",
      body: JSON.stringify({ secret: SECRET }),
    }),
    env,
  );
  expect(response.status).toBe(201);
}

describe("push relay", () => {
  let db: RelayD1;
  let apnsKey: string;

  beforeEach(async () => {
    db = new RelayD1();
    apnsKey = P8_TEST_KEY || (await generateTestP8());
    resetApnsJwtCache();
    resetSpendGuardsForTests();
  });

  it("reports account authentication readiness without exposing binding values", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      CLERK_JWKS_URL: "https://clerk.example/.well-known/jwks.json",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_OAUTH_CLIENT_ID: "prod-client",
      CLERK_SECONDARY_JWKS_URL: "https://clerk-dev.example/.well-known/jwks.json",
      CLERK_SECONDARY_ISSUER: "https://clerk-dev.example",
      CLERK_SECONDARY_OAUTH_CLIENT_ID: "dev-client",
    };
    const response = await handleRequest(new Request("https://push.example/health"), env);
    expect(response.status).toBe(200);
    const health = await response.json() as Record<string, unknown>;
    expect(health).toMatchObject({
      ok: true,
      accountAuthConfigured: true,
      primaryAccountAuthConfigured: true,
      secondaryAccountAuthConfigured: true,
      accountAuthConfigurationErrors: [],
    });
    expect(JSON.stringify(health)).not.toContain("clerk.example");
    expect(JSON.stringify(health)).not.toContain("prod-client");
  });

  it("allows only the configured hosted origin to preflight account Attention", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      WEB_CLIENT_ORIGIN: "https://app.ade-app.dev",
      WEB_CLIENT_EXTRA_ORIGINS: "https://app.daex.dev",
    };
    const allowed = await handleRequest(
      new Request("https://push.example/attention/account/snapshot", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.ade-app.dev",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
      env,
    );
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin"))
      .toBe("https://app.ade-app.dev");

    const allowedExtra = await handleRequest(
      new Request("https://push.example/attention/account/snapshot", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.daex.dev",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
      env,
    );
    expect(allowedExtra.status).toBe(204);
    expect(allowedExtra.headers.get("access-control-allow-origin"))
      .toBe("https://app.daex.dev");

    const hostile = await handleRequest(
      new Request("https://push.example/attention/account/snapshot", {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
      env,
    );
    expect(hostile.status).toBe(403);
    expect(hostile.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("keeps allowed browser account errors readable across early relay gates", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      WEB_CLIENT_ORIGIN: "https://app.ade-app.dev",
    };
    const response = await handleRequest(
      new Request("https://push.example/attention/account/ack", {
        method: "POST",
        headers: {
          origin: "https://app.ade-app.dev",
          "content-length": String(2 * 1024 * 1024),
        },
      }),
      env,
    );

    expect(response.status).toBe(413);
    expect(response.headers.get("access-control-allow-origin"))
      .toBe("https://app.ade-app.dev");
    expect(await response.json()).toMatchObject({ error: "payload too large" });
  });

  // The trust boundary for secrets: a page on the ADE Web origin holds a valid
  // session, so only routes that never return a secret may answer a browser.
  it.each([
    ["GET", "/attention/account/vault", 403],
    ["PUT", "/attention/account/vault", 403],
    ["GET", "/attention/account/vault/item?scope=all&kind=integration&key=github", 403],
    ["GET", "/attention/account/vault/keys?scope=all", 403],
    ["POST", "/attention/account/passwords/key", 403],
    ["POST", "/attention/account/passwords/reset", 403],
    ["GET", "/attention/account/passwords/items", 403],
    ["DELETE", "/attention/account/machines/abc", 403],
    ["PUT", "/attention/account/devices/abc", 403],
    ["POST", "/attention/account/notify", 403],
    ["DELETE", "/attention/account/settings", 403],
    ["PUT", "/attention/account/settings/mcp", 403],
    ["OPTIONS:GET", "/attention/account/vault", 403],
    ["OPTIONS:POST", "/attention/account/passwords/key", 403],
    ["OPTIONS:PUT", "/attention/account/snapshot", 405],
    ["OPTIONS:PATCH", "/attention/account/preferences/machines/abc", 204],
    ["OPTIONS:GET", "/attention/account/devices", 204],
    ["OPTIONS:DELETE", "/attention/account/settings/all/chat.launchDefaults.v1", 204],
    ["OPTIONS:PUT", "/attention/account/settings", 204],
  ])("answers a browser %s %s with %i before auth", async (method, path, status) => {
    const env: PushRelayEnv = { ...makeEnv(db, undefined), WEB_CLIENT_ORIGIN: "https://app.ade-app.dev" };
    const [verb, preflightFor] = method.split(":");
    const response = await handleRequest(
      new Request(`https://push.example${path}`, {
        method: verb,
        headers: {
          origin: "https://app.ade-app.dev",
          authorization: "Bearer not-checked",
          ...(preflightFor ? { "access-control-request-method": preflightFor } : {}),
        },
      }),
      env,
    );
    expect(response.status).toBe(status);
    if (status === 403) expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("lets a native caller (no Origin) reach the vault's auth", async () => {
    const env: PushRelayEnv = { ...makeEnv(db, undefined), WEB_CLIENT_ORIGIN: "https://app.ade-app.dev" };
    const response = await handleRequest(
      new Request("https://push.example/attention/account/vault", { headers: { authorization: "Bearer x" } }),
      env,
    );
    expect(response.status).not.toBe(403);
    expect(await response.text()).not.toBe("origin not allowed");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports the daily latch once across concurrent requests, excluding passive probes and local throttles", async () => {
    const env = { ...makeEnv(db, undefined), DAILY_REQUEST_BUDGET: "2", IP_RATE_LIMIT_PER_MIN: "1" };
    const events = await relayEvents(async () => {
      const ping = () => handleRequest(new Request("https://push.example/unknown"), env);
      expect((await handleRequest(new Request("https://push.example/health"), env)).status).toBe(200);
      expect((await ping()).status).toBe(404);
      expect((await ping()).headers.get("retry-after")).toBe("60");
      // Another isolate has already reserved past the cap before this one latches.
      await db.prepare("update rate_counters set count = 100 where bucket like 'budget:%'").run();
      resetSpendGuardsForTests();
      const blocked = await Promise.all([ping(), ping(), ping()]);
      expect(blocked.map((r) => [r.status, r.headers.get("retry-after")])).toEqual(Array(3).fill([429, "3600"]));
    });
    expect(events).toMatchObject([{ fingerprint: ["push-relay", "daily_budget_exceeded"], tags: { outcome: "http_429", retry: "next_utc_day" } }]);
  });

  it("reports provider rejection behind HTTP 200 without reporting invalid devices, transient responses or each push", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    const register = () => signedRequest({ method: "PUT", path: `/machines/${MACHINE_KEY}/devices/phone-1`,
      body: { apnsToken: "ab".repeat(32), bundleId: "private-bundle", apsEnvironment: "production" } }).then((r) => handleRequest(r, env));
    const publish = () => signedRequest({ method: "POST", path: `/machines/${MACHINE_KEY}/publish`,
      body: { notifications: [{ title: "private-title" }] } }).then((r) => handleRequest(r, env));
    const events = await relayEvents(async () => {
      await register();
      for (const [status, reason] of [[410, "Unregistered"], [500, "private-error"], [429, "TooManyRequests"], [403, "InvalidProviderToken"], [403, "InvalidProviderToken"]] as const) {
        vi.stubGlobal("fetch", async () => Response.json({ reason }, { status }));
        const response = await publish();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ failed: 1 });
        if (status === 410) await register();
      }
    });
    expect(events).toMatchObject([{ fingerprint: ["push-relay", "apns_provider_rejected"],
      tags: { operation: "legacy_publish", reason: "InvalidProviderToken", stage: "apns" } }]);
  });

  it("identifies silent Live Activity configuration loss and preserves the attention signing error", async () => {
    const events = await relayEvents(async () => {
      expect(await deliverAccountLiveActivity(makeEnv(db, undefined), "user_fixture")).toEqual({});
      await expect(sendApnsPush({ keyPem: "private-invalid", teamId: "fixture", keyId: "fixture" }, {
        operation: "attention_alert", environment: "production", pushType: "alert", topic: "private-topic",
        priority: 10, deviceToken: "private-device", expiration: 0, payload: {},
      })).rejects.toThrow();
    });
    expect(events.map((event) => [event.fingerprint?.[1], event.tags?.operation])).toEqual([
      ["apns_not_configured", "live_activity"], ["apns_signing_failed", "attention_alert"],
    ]);
  });

  it("keeps 503 and unreadable vault outcomes intact, including disabled or throwing telemetry", async () => {
    const env = { ...makeEnv(db, undefined), VAULT_ENCRYPTION_KEY: "" };
    const url = new URL("https://relay.test/attention/account/vault");
    const vault = (method = "GET", body?: unknown) => handleAccountVaultRoute(
      new Request(url, { method, body: JSON.stringify(body) }), env, url, "user_fixture", ["vault"]);
    expect(await relayEvents(async () => { expect((await vault())?.status).toBe(503); }, "development")).toEqual([]);
    const events = await relayEvents(async () => {
      expect((await vault())?.status).toBe(503);
      env.VAULT_ENCRYPTION_KEY = btoa("a".repeat(32));
      expect((await vault("PUT", { items: [{ scope: "all", kind: "provider_key", key: "anthropic", value: "private-value" }], deviceId: "private-device" }))?.status).toBe(200);
      env.VAULT_ENCRYPTION_KEY = btoa("b".repeat(32));
      expect(await (await vault())?.json()).toMatchObject({ items: [{ value: null }] });
      const denied = await handleRequest(new Request("https://relay.test/directory/accounts/private-account", { method: "DELETE" }), env);
      expect(denied.status).toBe(503);
      const capture = vi.spyOn(Sentry.getClient()!, "captureMessage").mockImplementationOnce(() => { throw new Error("fixture"); });
      expect((await handleRequest(new Request(url), env)).status).toBe(503);
      expect(capture).toHaveBeenCalledOnce();
    });
    expect(events.map((event) => event.fingerprint?.[1])).toEqual(["vault_not_configured", "vault_unreadable", "directory_auth_not_configured"]);
  });

  it("keeps consecutive admitted warnings across UTC days and hours on one SDK client", async () => {
    const events = await relayEvents(async () => {
      const hour = 3_600_000;
      const day = 24 * hour;
      const midnight = (Math.floor(Date.now() / day) + 3) * day;
      const clock = vi.spyOn(Date, "now");
      try {
        for (const offset of [-2, -1, 0, 1, day]) {
          clock.mockReturnValue(midnight + offset);
          reportRelayFailure("daily_budget_exceeded", "daily_budget");
        }
        for (const offset of [0, hour - 1, hour, 2 * hour]) {
          clock.mockReturnValue(midnight + day + offset);
          reportRelayFailure("vault_not_configured", "vault_access");
        }
        expect(Sentry.getCurrentScope().getScopeData().attachments).toHaveLength(1);
      } finally { clock.mockRestore(); }
    });
    const daily = "daily_budget_exceeded";
    const hourly = "vault_not_configured";
    expect(events.map(event => event.fingerprint?.[1])).toEqual([daily, daily, daily, hourly, hourly, hourly]);
    for (const event of events) {
      const code = event.fingerprint![1];
      expect(event).toMatchObject({
        message: `push_relay.${code}`, level: "warning", platform: "javascript", fingerprint: ["push-relay", code],
        tags: { worker: "ade-push-relay", reason: code, retry: code === daily ? "next_utc_day" : "after_configuration" },
      });
    }
  });

  it("reports only sustained storage failures on a publish endpoint and preserves retry instructions", async () => {
    const env = makeEnv(db, apnsKey);
    const events = await relayEvents(async () => {
      const start = Date.now();
      const capture = vi.spyOn(Sentry.getClient()!, "captureMessage");
      const clock = vi.spyOn(Date, "now");
      db.prepare = () => { throw new Error("generating too much load on D1 private-detail"); };
      try {
        for (const offset of [0, 0, 0, 0, 0, 1, 2, 3, 4, 5]) {
          clock.mockReturnValue(start + offset * 30_000);
          const response = await handleRequest(new Request(`https://push.example/machines/${MACHINE_KEY}/attention`, { method: "POST" }), env);
          expect(response.status).toBe(503);
          expect(response.headers.has("retry-after")).toBe(true);
          if (offset < 4) expect(capture).not.toHaveBeenCalled();
        }
      } finally {
        clock.mockRestore();
      }
    });
    expect(events).toMatchObject([{ tags: { operation: "attention_publish", reason: "d1-account-overloaded", retry: "retry_after" } }]);
  });

  it("matches the cross-app golden signature vector (must equal ade-cli's)", async () => {
    // Pinned in BOTH apps (see apps/ade-cli/src/services/push/
    // pushPublisherService.test.ts). If either side's canonical string
    // drifts, exactly one of the two tests breaks.
    const signature = await signPushRelayRequest("ade-parity-secret-0123456789abcdef0123456789", { // gitleaks:allow — golden test vector
      timestamp: "1751712000",
      method: "POST",
      pathname: "/machines/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/publish",
      body: '{"notifications":[{"title":"parity","phase":"waiting"}]}',
    });
    expect(signature).toBe("sha256=5c5c3a3081a0c6bec96c4191a88ab17b59382b902c6071672ea6d8daa30764f3"); // gitleaks:allow
  });

  it("rolls back a D1 batch when a later statement fails", async () => {
    db.failNextBatchAt(1);
    await expect(db.batch([
      db.prepare("insert into machines(machine_key, secret, created_at, last_seen_at) values (?, ?, ?, ?)")
        .bind(MACHINE_KEY, SECRET, "2026-07-28T08:00:00.000Z", "2026-07-28T08:00:00.000Z"),
      db.prepare("insert into publish_suppression(machine_key, suppression_key, content_hash, published_at) values (?, ?, ?, ?)")
        .bind(MACHINE_KEY, "attention", "fingerprint", "2026-07-28T08:00:00.000Z"),
    ])).rejects.toThrow("injected batch failure at statement 1");

    expect(db.machines).toEqual([]);
    expect(db.suppressions).toEqual([]);
  });

  it("claims a machine once and allows an idempotent re-claim", async () => {
    const env = makeEnv(db, undefined);
    await claimMachine(db, env);

    const reclaim = await handleRequest(
      new Request(`https://push.example/machines/${MACHINE_KEY}/claim`, {
        method: "POST",
        body: JSON.stringify({ secret: SECRET }),
      }),
      env,
    );
    expect(reclaim.status).toBe(200);

    const conflict = await handleRequest(
      new Request(`https://push.example/machines/${MACHINE_KEY}/claim`, {
        method: "POST",
        body: JSON.stringify({ secret: "x".repeat(48) }),
      }),
      env,
    );
    expect(conflict.status).toBe(409);
  });

  it("rejects unsigned and badly signed device registrations", async () => {
    const env = makeEnv(db, undefined);
    await claimMachine(db, env);

    const unsigned = await handleRequest(
      new Request(`https://push.example/machines/${MACHINE_KEY}/devices/phone-1`, {
        method: "PUT",
        body: JSON.stringify({ bundleId: "com.ade.ios", apsEnvironment: "sandbox" }),
      }),
      env,
    );
    expect(unsigned.status).toBe(401);

    const badSecret = await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
        secret: "wrong".padEnd(48, "w"),
      }),
      env,
    );
    expect(badSecret.status).toBe(401);

    const staleTimestamp = await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
        timestamp: String(Math.floor(Date.now() / 1000) - 3600),
      }),
      env,
    );
    expect(staleTimestamp.status).toBe(401);
  });

  it("registers a device and lists it back", async () => {
    const env = makeEnv(db, undefined);
    await claimMachine(db, env);

    const register = await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: {
          apnsToken: "ab".repeat(32),
          bundleId: "com.ade.ios",
          apsEnvironment: "sandbox",
          platform: "iOS",
          deviceName: "Arul iPhone",
        },
      }),
      env,
    );
    expect(register.status).toBe(200);

    const list = await handleRequest(
      await signedRequest({ method: "GET", path: `/machines/${MACHINE_KEY}/devices` }),
      env,
    );
    const payload = (await list.json()) as { devices: Array<{ deviceId: string; hasApnsToken: boolean }> };
    expect(payload.devices).toHaveLength(1);
    expect(payload.devices[0]).toMatchObject({ deviceId: "phone-1", hasApnsToken: true });
  });

  it("preserves an omitted push-to-start token and clears it only explicitly", async () => {
    const env = makeEnv(db, undefined);
    await claimMachine(db, env);
    const path = `/machines/${MACHINE_KEY}/devices/phone-1`;
    const route = async (body: Record<string, unknown>) => handleRequest(
      await signedRequest({ method: "PUT", path, body }),
      env,
    );

    expect((await route({
      pushToStartToken: "cd".repeat(32),
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
    })).status).toBe(200);
    expect((await route({
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
    })).status).toBe(200);
    expect(db.devices[0]?.push_to_start_token).toBe("cd".repeat(32));

    expect((await route({
      clearPushToStartToken: true,
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
    })).status).toBe(200);
    expect(db.devices[0]?.push_to_start_token).toBeNull();

    expect((await route({
      pushToStartToken: "ef".repeat(32),
      clearPushToStartToken: true,
      bundleId: "com.ade.ios",
      apsEnvironment: "sandbox",
    })).status).toBe(400);
  });

  it("publishes an alert push with phase TTL and clears dead tokens", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
      }),
      env,
    );

    const apnsCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("push.apple.com")) {
        apnsCalls.push({
          url,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: String(init?.body ?? ""),
        });
        return new Response(null, { status: 200, headers: { "apns-id": "apns-1" } });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const publish = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          notifications: [{
            title: "Claude needs input",
            body: "fix-login-flow · approve the plan",
            deepLink: "ade://session/abc123",
            phase: "waiting",
            collapseId: "session-abc123",
          }],
        },
      }),
      env,
    );
    expect(publish.status).toBe(200);
    const result = (await publish.json()) as { delivered: number };
    expect(result.delivered).toBe(1);
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]?.url).toContain("api.sandbox.push.apple.com");
    expect(apnsCalls[0]?.headers["apns-topic"]).toBe("com.ade.ios");
    expect(apnsCalls[0]?.headers["apns-push-type"]).toBe("alert");
    const expiration = Number(apnsCalls[0]?.headers["apns-expiration"]);
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(expiration).toBeGreaterThan(nowSeconds + 23 * 60 * 60);
    expect(expiration).toBeLessThan(nowSeconds + 25 * 60 * 60);
    const body = JSON.parse(apnsCalls[0]?.body ?? "{}") as { aps: { alert: { title: string } }; deepLink: string };
    expect(body.aps.alert.title).toBe("Claude needs input");
    expect(body.deepLink).toBe("ade://session/abc123");

    // Dead token: next publish returns 410 and the registration's token clears.
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("push.apple.com")) {
        return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const second = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ title: "Turn failed", phase: "terminal" }] },
      }),
      env,
    );
    expect(second.status).toBe(200);
    expect(db.devices[0]?.apns_token).toBeNull();
  });

  it("passes actionable fields through: category into aps, sessionId/itemId top-level, badge count", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
      }),
      env,
    );

    const apnsCalls: Array<{ body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      apnsCalls.push({ body: String(init?.body ?? "") });
      return new Response(null, { status: 200 });
    }));

    const publish = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          notifications: [{
            title: "Claude needs your approval",
            deepLink: "ade://session/s-1",
            sessionId: "s-1",
            itemId: "item-42",
            category: "ADE_APPROVAL",
            badge: 2,
            phase: "waiting",
          }],
        },
      }),
      env,
    );
    expect(publish.status).toBe(200);
    const body = JSON.parse(apnsCalls[0]?.body ?? "{}") as {
      aps: { category?: string; badge?: number };
      sessionId?: string;
      itemId?: string;
    };
    expect(body.aps.category).toBe("ADE_APPROVAL");
    expect(body.aps.badge).toBe(2);
    expect(body.sessionId).toBe("s-1");
    expect(body.itemId).toBe("item-42");
  });

  it("delivers a silent badge-only item (no title) and rejects a bare empty item", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
      }),
      env,
    );

    const apnsCalls: Array<{ body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      apnsCalls.push({ body: String(init?.body ?? "") });
      return new Response(null, { status: 200 });
    }));

    const badgeOnly = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ title: "", sound: null, badge: 0, phase: "terminal" }] },
      }),
      env,
    );
    expect(badgeOnly.status).toBe(200);
    expect(((await badgeOnly.json()) as { delivered: number }).delivered).toBe(1);
    const body = JSON.parse(apnsCalls[0]?.body ?? "{}") as { aps: { badge?: number; alert?: unknown; sound?: unknown } };
    expect(body.aps.badge).toBe(0);
    expect(body.aps.alert).toBeUndefined();
    expect(body.aps.sound).toBeUndefined();

    // Title-less AND badge-less item is invalid → nothing to publish.
    const empty = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ body: "no title", phase: "waiting" }] },
      }),
      env,
    );
    expect(empty.status).toBe(400);
  });

  it("suppresses redundant publishes by dedupe key content hash", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "production" },
      }),
      env,
    );

    let sends = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      sends += 1;
      return new Response(null, { status: 200 });
    }));

    const publishOnce = async () => handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          notifications: [{
            title: "Awaiting input",
            body: "same content",
            dedupeKey: "session-abc123:awaiting",
            phase: "waiting",
          }],
        },
      }),
      env,
    );

    const first = (await (await publishOnce()).json()) as { delivered: number; suppressed: number };
    expect(first.delivered).toBe(1);
    const second = (await (await publishOnce()).json()) as { delivered: number; suppressed: number };
    expect(second.suppressed).toBe(1);
    expect(sends).toBe(1);

    // One publish, several items: the delivered key above is suppressed, a key
    // whose content changed and a new key are sent, and a key repeated with
    // the same content later in the same publish sees the earlier delivery.
    const notification = (dedupeKey: string, body: string) => ({ title: "Awaiting input", body, dedupeKey, phase: "waiting" });
    const batch = (await (await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          notifications: [
            notification("session-abc123:awaiting", "same content"),
            notification("session-def456:awaiting", "first"),
            notification("session-abc123:awaiting", "changed content"),
            notification("session-def456:awaiting", "first"),
          ],
        },
      }),
      env,
    )).json()) as { delivered: number; suppressed: number };
    expect(batch).toMatchObject({ delivered: 2, suppressed: 2 });
    expect(sends).toBe(3);
  });

  it("lets an older brain end its Live Activity but never start or update one", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: {
          pushToStartToken: "cd".repeat(32),
          bundleId: "com.ade.ios",
          apsEnvironment: "sandbox",
        },
      }),
      env,
    );

    const apnsCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      apnsCalls.push({
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: String(init?.body ?? ""),
      });
      return new Response(null, { status: 200 });
    }));

    const start = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          liveActivity: [{
            event: "start",
            activityId: "agent-runs",
            attributesType: "ADEAgentRunsAttributes",
            attributes: { machineName: "MacBook" },
            contentState: { runs: [{ title: "fix-login", phase: "running" }] },
            phase: "running",
          }],
        },
      }),
      env,
    );
    expect(start.status).toBe(200);
    // The account route owns the only Live Activity: a per-machine start is
    // reported as suppressed (so the brain stops retrying) and never sent.
    expect(apnsCalls).toHaveLength(0);
    expect(await start.json()).toMatchObject({
      delivered: 0,
      suppressed: 1,
      outcomes: [{ deviceId: "phone-1", kind: "liveactivity", suppressed: true }],
    });

    // The phone still holds an activity an older build started.
    const tokenUpsert = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/live-activity-tokens`,
        body: { deviceId: "phone-1", activityId: "agent-runs", token: "ef".repeat(32) },
      }),
      env,
    );
    expect(tokenUpsert.status).toBe(200);

    const update = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          liveActivity: [{
            event: "update",
            activityId: "agent-runs",
            contentState: { runs: [{ title: "fix-login", phase: "waiting_for_input" }] },
            phase: "waiting",
          }],
        },
      }),
      env,
    );
    expect(update.status).toBe(200);
    expect(apnsCalls).toHaveLength(0);

    // End still reaches that activity's token, so the duplicate goes away,
    // and the delivered end removes the stored token.
    const end = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          liveActivity: [{
            event: "end",
            activityId: "agent-runs",
            contentState: { runs: [] },
            dismissalDate: Math.floor(Date.now() / 1000) + 60,
            phase: "terminal",
          }],
        },
      }),
      env,
    );
    expect(end.status).toBe(200);
    expect(apnsCalls).toHaveLength(1);
    expect(apnsCalls[0]?.url).toContain(`/3/device/${"ef".repeat(32)}`);
    expect(apnsCalls[0]?.headers["apns-push-type"]).toBe("liveactivity");
    expect(JSON.parse(apnsCalls[0]?.body ?? "{}").aps.event).toBe("end");
    expect(db.activityTokens).toHaveLength(0);
  });

  it("retains a Live Activity token until a transient end retry succeeds", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    expect((await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: {
          pushToStartToken: "ab".repeat(32),
          bundleId: "com.ade.ios",
          apsEnvironment: "sandbox",
        },
      }),
      env,
    )).status).toBe(200);
    expect((await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/live-activity-tokens`,
        body: {
          deviceId: "phone-1",
          activityId: "agent-runs",
          token: "ef".repeat(32),
        },
      }),
      env,
    )).status).toBe(200);

    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      attempts += 1;
      return attempts === 1
        ? Response.json({ reason: "InternalServerError" }, { status: 500 })
        : new Response(null, { status: 200 });
    }));
    const publishEnd = async () => handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: {
          liveActivity: [{
            deviceIds: ["phone-1"],
            event: "end",
            activityId: "agent-runs",
            contentState: { runs: [] },
            dedupeKey: "agent-runs",
            phase: "terminal",
          }],
        },
      }),
      env,
    );

    const first = await publishEnd();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ delivered: 0, failed: 1 });
    expect(db.activityTokens).toHaveLength(1);

    const retry = await publishEnd();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ delivered: 1, failed: 0 });
    expect(db.activityTokens).toHaveLength(0);
  });

  it("returns 503 from publish when the APNs key is not configured", async () => {
    const env = makeEnv(db, undefined);
    await claimMachine(db, env);
    const publish = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ title: "x" }] },
      }),
      env,
    );
    expect(publish.status).toBe(503);
  });

  it("rate limits /claim per IP and stops writing new machine rows past the limit", async () => {
    const env: PushRelayEnv = { ...makeEnv(db, undefined), CLAIM_RATE_LIMIT_PER_MIN: "3", IP_RATE_LIMIT_PER_MIN: "1000" };
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const key = "a".repeat(39) + i; // 40 hex chars, distinct machine per attempt
      const res = await handleRequest(
        ipRequest(`/machines/${key}/claim`, "9.9.9.9", { method: "POST", body: JSON.stringify({ secret: SECRET }) }),
        env,
      );
      statuses.push(res.status);
    }
    // First 3 claims succeed (201, new machine each); the rest are rate-limited.
    expect(statuses).toEqual([201, 201, 201, 429, 429]);
    // The 429s never reached the DB insert — the machines table stopped growing.
    expect(db.machines).toHaveLength(3);
  });

  it("uses one fail-closed bucket when cf-connecting-ip is absent (never bypasses the claim gate)", async () => {
    const env: PushRelayEnv = { ...makeEnv(db, undefined), CLAIM_RATE_LIMIT_PER_MIN: "2", IP_RATE_LIMIT_PER_MIN: "1000" };
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const key = "b".repeat(39) + (i % 10);
      const res = await handleRequest(
        new Request(`https://push.example/machines/${key}/claim`, { method: "POST", body: JSON.stringify({ secret: "x" }) }),
        env,
      );
      statuses.push(res.status);
    }
    // No IP header → shared `unknown` bucket, still gated. On the real edge
    // Cloudflare always sets the header; off-edge (dev) we fail closed so the
    // unauthenticated /claim write is never bypassed.
    expect(statuses).toEqual([400, 400, 429, 429, 429]);
  });

  it("counts rate-limited requests against the daily budget (the cap bounds abuse traffic)", async () => {
    // A flooding IP is 429'd by the IP gate, but each 429 still ran the Worker —
    // so it must advance the budget. With budget 3 and IP limit 1, the 4th
    // request from the same IP flips from a rate-limit 429 to a budget 429.
    const env: PushRelayEnv = { ...makeEnv(db, undefined), IP_RATE_LIMIT_PER_MIN: "1", DAILY_REQUEST_BUDGET: "3" };
    const ping = () =>
      handleRequest(ipRequest(`/machines/${"e".repeat(40)}/devices`, "8.8.8.8", { method: "GET" }), env);
    const bodies: unknown[] = [];
    for (let i = 0; i < 4; i += 1) bodies.push(await (await ping()).json());
    // First request passes the IP gate (then 401); #2 and #3 are rate-limited;
    // #4 is over the daily budget — proving 429s were counted against the cap.
    expect(bodies[1]).toMatchObject({ error: "rate limited" });
    expect(bodies[2]).toMatchObject({ error: "rate limited" });
    expect(bodies[3]).toMatchObject({ error: "relay daily budget reached" });
  });

  it("answers a request whose shared budget wait belonged to a request that ended", async () => {
    // Workers settles a promise only in the request that made it. When the
    // request that started the shared reservation ends first, the others'
    // wait fails with this error; each must then reserve on its own, not 503.
    const realPrepare = db.prepare.bind(db);
    let failed = false;
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      IP_RATE_LIMIT_PER_MIN: "1000",
      DB: {
        ...db,
        prepare: (sql: string) => {
          const statement = realPrepare(sql);
          const bind = statement.bind.bind(statement);
          statement.bind = (...values: unknown[]) => {
            const bound = bind(...values);
            if (!failed && String(values[0]).startsWith("budget:")) {
              failed = true;
              bound.first = async () => {
                throw new Error("This promise was created by a request that has since ended, so it can never settle.");
              };
            }
            return bound;
          };
          return statement;
        },
      } as unknown as PushRelayEnv["DB"],
    };
    const response = await handleRequest(ipRequest(`/machines/${"f".repeat(40)}/devices`, "9.9.9.9", { method: "GET" }), env);
    expect(failed).toBe(true);
    expect(response.status).not.toBe(503);
  });

  it("rate limits a flooding IP without affecting a different IP", async () => {
    const env: PushRelayEnv = { ...makeEnv(db, undefined), IP_RATE_LIMIT_PER_MIN: "2", CLAIM_RATE_LIMIT_PER_MIN: "1000" };
    const hit = (ip: string) =>
      handleRequest(ipRequest(`/machines/${"c".repeat(40)}/devices`, ip, { method: "GET" }), env);
    // Under the limit the IP gate passes; auth then rejects with 401 (not 429).
    expect((await hit("1.1.1.1")).status).not.toBe(429);
    expect((await hit("1.1.1.1")).status).not.toBe(429);
    expect((await hit("1.1.1.1")).status).toBe(429); // 3rd from this IP is over limit 2
    expect((await hit("2.2.2.2")).status).not.toBe(429); // a different IP is unaffected
  });

  it("enforces the daily request budget and then rejects every source", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      DAILY_REQUEST_BUDGET: "2",
      IP_RATE_LIMIT_PER_MIN: "1000",
      CLAIM_RATE_LIMIT_PER_MIN: "1000",
    };
    const ping = (ip: string) =>
      handleRequest(ipRequest(`/machines/${"d".repeat(40)}/devices`, ip, { method: "GET" }), env);
    expect((await ping("5.5.5.5")).status).not.toBe(429);
    expect((await ping("6.6.6.6")).status).not.toBe(429);
    // Budget of 2 is now exceeded — the 3rd request is rejected regardless of IP.
    const blown = await ping("7.7.7.7");
    expect(blown.status).toBe(429);
    expect(await blown.json()).toMatchObject({ error: "relay daily budget reached" });
    // /health always bypasses every gate so monitoring never trips the budget.
    const health = await handleRequest(new Request("https://push.example/health"), env);
    expect(health.status).toBe(200);
  });

  it("counts every request against the budget with growing reserved blocks, never behind real traffic", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      DAILY_REQUEST_BUDGET: "60",
      IP_RATE_LIMIT_PER_MIN: "1000",
    };
    const budgetWrites = vi.spyOn(db, "prepare");
    const statuses: number[] = [];
    for (let index = 0; index < 61; index += 1) {
      const response = await handleRequest(
        ipRequest(`/machines/${"d".repeat(40)}/devices`, `9.9.9.${index % 200}`, { method: "GET" }),
        env,
      );
      statuses.push(response.status);
    }
    const flushes = budgetWrites.mock.calls.filter(([sql]) =>
      String(sql).startsWith("insert into rate_counters")).length;
    // Exactly the 61st request is over a budget of 60, across distinct IPs.
    expect(statuses.slice(0, 60).every((status) => status !== 429)).toBe(true);
    expect(statuses[60]).toBe(429);
    // Blocks grow 1, 2, 4, 8, 16, 32: six counter writes for 61 requests, not
    // one per request. The shared row holds what was reserved, so it runs
    // ahead of real traffic but never behind it — and an isolate that stops
    // early wastes at most about what it used, not a fixed 50.
    expect(flushes).toBe(6);
    const stored = [...db.rateCounters.entries()].find(([bucket]) => bucket.startsWith("budget:"));
    expect(stored?.[1].count).toBe(63);
  });

  it("judges a burst on a fresh isolate against the shared count, not against zero", async () => {
    const env: PushRelayEnv = {
      ...makeEnv(db, undefined),
      DAILY_REQUEST_BUDGET: "100",
      IP_RATE_LIMIT_PER_MIN: "1000",
    };
    // Other isolates already spent today's budget.
    const today = new Date().toISOString().slice(0, 10);
    db.insert("rate_counters", { bucket: `budget:${today}`, window_start: 0, count: 100, updated_at: new Date().toISOString() });
    const burst = await Promise.all(Array.from({ length: 20 }, (_, index) => handleRequest(
      ipRequest(`/machines/${"d".repeat(40)}/devices`, `7.7.7.${index}`, { method: "GET" }),
      env,
    )));
    expect(burst.map((response) => response.status)).toEqual(Array.from({ length: 20 }, () => 429));
    // The whole burst waited on one reservation instead of each writing; a
    // fresh isolate's first block is a single request.
    expect(db.rateCounters.get(`budget:${today}`)?.count).toBe(101);
  });

  // D1 has short Cloudflare-side outages. Reads and the budget reservation are
  // retried through them; what still fails is a 503 the client retries, and a
  // real query error still surfaces as one.
  describe("when D1 fails", () => {
    const failing = (pattern: RegExp, failures: number, message: string) => {
      const thrown = vi.fn(() => {
        throw new Error(message, { cause: new Error(message.replace(/^D1_ERROR: /, "")) });
      });
      db.beforeFirst(pattern, failures, thrown);
      return thrown;
    };
    const settle = async (requests: Array<Promise<Response>>) => {
      const settled = Promise.all(requests.map((request) => request.then(
        async (response) => ({ status: response.status, retryAfter: response.headers.get("retry-after") }),
        (error: Error) => ({ thrown: error.message }),
      )));
      await vi.runAllTimersAsync();
      return await settled;
    };
    const hit = (ip: string) => handleRequest(
      ipRequest(`/machines/${"d".repeat(40)}/devices`, ip, { method: "GET" }),
      makeEnv(db, undefined),
    );

    it.each([
      ["a read blip is retried", /from machines/, 1, "D1_ERROR: internal error; reference = 0f3a9c", { status: 401, retryAfter: null }],
      ["a reset outlasting the retries is a 503", /from machines/, 99, "D1_ERROR: Internal error in D1 DB storage caused object to be reset; reference = r", { status: 503, retryAfter: "5" }],
      ["an overloaded database backs off immediately with 503 without retrying", /from machines/, 1, "D1_ERROR: D1 DB is overloaded. Requests queued for too long.", { status: 503, retryAfter: "5" }],
      ["a query error is not retried or hidden", /from machines/, 1, "D1_ERROR: no such column: secret", { thrown: "D1_ERROR: no such column: secret" }],
    ] as const)("%s", async (_label, pattern, failures, message, expected) => {
      vi.useFakeTimers();
      try {
        const thrown = failing(pattern, failures, message);
        // An unknown machine is a 401: the request ran to its real answer.
        expect(await settle([hit("6.6.6.1")])).toEqual([expected]);
        expect(thrown).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps every request waiting on a budget reservation through a blip", async () => {
      vi.useFakeTimers();
      try {
        const thrown = failing(/insert into rate_counters/, 1, "D1_ERROR: Internal error in D1 DB storage caused object to be reset; reference = n");
        const results = await settle(Array.from({ length: 5 }, (_, index) => hit(`6.6.7.${index}`)));
        expect(results).toEqual(Array.from({ length: 5 }, () => ({ status: 401, retryAfter: null })));
        expect(thrown).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does not carry yesterday's budget into today when a flush straddles UTC midnight", async () => {
    vi.useFakeTimers();
    try {
      const env: PushRelayEnv = {
        ...makeEnv(db, undefined),
        DAILY_REQUEST_BUDGET: "10",
        IP_RATE_LIMIT_PER_MIN: "1000",
      };
      // Yesterday finished over its cap on other isolates.
      db.insert("rate_counters", { bucket: "budget:2026-10-07", window_start: 0, count: 50, updated_at: "2026-10-07T23:59:00.000Z" });
      let releaseLateFlush: () => void = () => {};
      const lateFlush = vi.fn(() => new Promise<void>((resolve) => { releaseLateFlush = resolve; }));
      db.beforeFirst(/^insert into rate_counters/, 1, lateFlush);
      const hit = () => handleRequest(
        ipRequest(`/machines/${"d".repeat(40)}/devices`, "8.8.8.8", { method: "GET" }),
        env,
      );

      vi.setSystemTime(new Date("2026-10-07T23:59:59.900Z"));
      const lastOfYesterday = hit();
      vi.setSystemTime(new Date("2026-10-08T00:00:00.100Z"));
      expect((await hit()).status).not.toBe(429);
      expect(lateFlush).toHaveBeenCalled();
      // Yesterday's flush resolves after today began, carrying yesterday's 51.
      releaseLateFlush();
      await lastOfYesterday;
      expect((await hit()).status).not.toBe(429);
      expect((await hit()).status).not.toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a removed machine delivering through the legacy signed routes", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    const register = async () => handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-1`,
        body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
      }),
      env,
    );
    expect((await register()).status).toBe(200);

    const apnsCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("push.apple.com")) {
        apnsCalls.push(url);
        return new Response(null, { status: 200, headers: { "apns-id": "apns-1" } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const publish = async () => handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ title: "Claude needs input", phase: "waiting" }] },
      }),
      env,
    );
    const activityToken = async () => handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/live-activity-tokens`,
        body: { deviceId: "phone-1", activityId: "agent-runs", token: "ef".repeat(32) },
      }),
      env,
    );
    expect((await publish()).status).toBe(200);
    expect(apnsCalls).toHaveLength(1);

    // The account route purges this machine's device_registrations /
    // live_activity_tokens rows when it revokes, but nothing stops an older or
    // modified binary from re-creating them with values it still holds locally,
    // so every legacy write path is gated on the revocation too.
    db.insert("attention_revoked_machines", {
      user_id: "account-a",
      machine_key: MACHINE_KEY,
      revoked_at: "2026-08-05T08:00:00.000Z",
    });

    const blockedPublish = await publish();
    expect(blockedPublish.status).toBe(403);
    expect(await blockedPublish.json()).toMatchObject({
      code: "machine_revoked",
      revokedAt: "2026-08-05T08:00:00.000Z",
    });
    // Terminal, and no push escaped: the alert must not reach the owner's phone.
    expect(apnsCalls).toHaveLength(1);

    const blockedToken = await activityToken();
    expect(blockedToken.status).toBe(403);
    expect(await blockedToken.json()).toMatchObject({ code: "machine_revoked" });
    expect(db.activityTokens).toHaveLength(0);

    // Registration is how a device becomes a delivery target at all. A revoked
    // machine must not be able to stage one and wait for the revocation to be
    // cleared — which an ownership transfer legitimately does.
    const registeredDevices = db.devices.length;
    const blockedRegistration = await handleRequest(
      await signedRequest({
        method: "PUT",
        path: `/machines/${MACHINE_KEY}/devices/phone-2`,
        body: { bundleId: "com.ade.ios", apsEnvironment: "sandbox", apnsToken: "ab".repeat(32) },
      }),
      env,
    );
    expect(blockedRegistration.status).toBe(403);
    expect(await blockedRegistration.json()).toMatchObject({ code: "machine_revoked" });
    expect(db.devices).toHaveLength(registeredDevices);
  });

  it("blocks a machine key revoked on any account, not only the removing one", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    // A machine key is machine identity, not account identity. This is a
    // de-authorization path, so "revoked somewhere" is the safe read: the cost
    // of over-blocking is a re-pair, the cost of under-blocking is a stolen
    // machine still pushing to its former owner's phone.
    db.insert("attention_revoked_machines", {
      user_id: "some-other-account",
      machine_key: MACHINE_KEY,
      revoked_at: "2026-08-05T08:00:00.000Z",
    });
    const blocked = await handleRequest(
      await signedRequest({
        method: "POST",
        path: `/machines/${MACHINE_KEY}/publish`,
        body: { notifications: [{ title: "still here", phase: "waiting" }] },
      }),
      env,
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: "machine_revoked" });
  });

  it("never runs the fan-out Attention sweeps from a user-facing request", async () => {
    const env = makeEnv(db, apnsKey);
    await claimMachine(db, env);
    // The sweeps issue per-account revision commits and outbound APNs pushes.
    // They are cron-only; a device re-registration or publish must not pay for
    // them. Both would touch `attention_items` — proving they never run means
    // proving the request path never queries it.
    const attentionReads: string[] = [];
    const originalPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (/attention_items|attention_machine_links|attention_revisions/.test(sql)) {
        attentionReads.push(sql.replace(/\s+/g, " ").trim().slice(0, 60));
      }
      return originalPrepare(sql);
    }) as typeof db.prepare;
    try {
      expect((await handleRequest(
        await signedRequest({
          method: "PUT",
          path: `/machines/${MACHINE_KEY}/devices/phone-1`,
          body: { apnsToken: "ab".repeat(32), bundleId: "com.ade.ios", apsEnvironment: "sandbox" },
        }),
        env,
      )).status).toBe(200);

      vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(null, { status: 200, headers: { "apns-id": "apns-1" } })
      ));
      expect((await handleRequest(
        await signedRequest({
          method: "POST",
          path: `/machines/${MACHINE_KEY}/publish`,
          body: { notifications: [{ title: "hello", phase: "waiting" }] },
        }),
        env,
      )).status).toBe(200);

      expect(attentionReads).toEqual([]);
    } finally {
      db.prepare = originalPrepare;
    }
  });
});
