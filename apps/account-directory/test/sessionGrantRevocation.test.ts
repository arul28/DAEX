import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAccountSelfDeleteRequest } from "../src/accountSelfDelete";
import { handleCloudWakeRequest } from "../src/cloudWake";
import { handleComposioRequest } from "../src/composio/routes";
import { handleRequest, type Env } from "../src/directory";
import { handleJevBonusRequest } from "../src/jevBonus";
import { handleLaneShareRequest } from "../src/laneShares/routes";
import { handleLatestReleasesRequest } from "../src/latestReleases";
import {
  ACCOUNT_TOKEN_STALE_CODE,
  checkGrantSessions,
  MACHINE_KEY_HEADER,
  MACHINE_SIGNED_OUT_CODE,
  runMachineGrantRevokes,
  SESSION_CHECK_INTERVAL_MS,
} from "../src/machineGrants";
import { handleMusicDeveloperTokenRequest } from "../src/musicDeveloperToken";
import { handleSignupAnalyticsRequest, type SignupAnalyticsEnv } from "../src/signupAnalytics";
import { handleAccountSpendRequest } from "../src/spendCap/routes";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const SEAL_KEY = Buffer.alloc(32, 7).toString("base64");
const WEBHOOK_SECRET_BYTES = Buffer.from("session-cleanup-webhook-secret-32");
const WEBHOOK_SECRET = `whsec_${WEBHOOK_SECRET_BYTES.toString("base64")}`;
const DEVICE_SECRET = "device-secret-at-least-thirty-two-bytes-long";

function signedWebhook(body: unknown, nowSeconds = Math.floor(Date.now() / 1000)): Request {
  const text = JSON.stringify(body);
  const id = "msg_session_1";
  const timestamp = String(nowSeconds);
  const signature = createHmac("sha256", WEBHOOK_SECRET_BYTES).update(`${id}.${timestamp}.${text}`).digest("base64");
  return new Request("https://directory.test/webhooks/clerk", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
    body: text,
  });
}

async function signInUrlFrom(response: Response): Promise<URL> {
  const html = await response.text();
  const match = html.match(/url=([^"]+)"/i);
  if (!match?.[1]) throw new Error("missing redirect url");
  return new URL(match[1].replace(/&amp;/g, "&"));
}

async function completeDeviceSignIn(
  env: Env,
  args: {
    machineKey: string | null;
    accessToken: string;
    refreshToken: string;
    idToken?: string;
    now: number;
    redeem?: boolean;
    expectCallbackStatus?: number;
    escrowGrant?: () => Promise<boolean>;
  },
): Promise<{ deviceCode: string; callbackResponse: Response; tokenResponse: Response | null }> {
  const created = await handleRequest(
    new Request("https://directory.test/device/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        device_secret: DEVICE_SECRET,
        ...(args.machineKey ? { machine_key: args.machineKey } : {}),
      }),
    }),
    env,
    { now: () => args.now },
  );
  expect(created.status).toBe(200);
  const device = await created.json() as { device_code: string; user_code: string };

  const form = new URLSearchParams({ user_code: device.user_code });
  const approval = await handleRequest(
    new Request("https://directory.test/device", {
      method: "POST",
      headers: {
        origin: "https://directory.test",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    }),
    env,
    { now: () => args.now },
  );
  const state = (await signInUrlFrom(approval)).searchParams.get("state")!;

  const tokenExchange = (async () => new Response(JSON.stringify({
    access_token: args.accessToken,
    refresh_token: args.refreshToken,
    ...(args.idToken ? { id_token: args.idToken } : {}),
    token_type: "Bearer",
    expires_in: 3600,
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  const callbackResponse = await handleRequest(
    new Request(`https://directory.test/device/callback?code=code-1&state=${encodeURIComponent(state)}`),
    env,
    { now: () => args.now, fetchImpl: tokenExchange },
  );
  expect(callbackResponse.status).toBe(args.expectCallbackStatus ?? 200);

  if (args.redeem === false || callbackResponse.status !== 200) {
    return { deviceCode: device.device_code, callbackResponse, tokenResponse: null };
  }

  const tokenResponse = await handleRequest(
    new Request("https://directory.test/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: device.device_code, device_secret: DEVICE_SECRET }),
    }),
    env,
    { now: () => args.now + 6_000, ...(args.escrowGrant ? { escrowGrant: args.escrowGrant } : {}) },
  );
  expect(tokenResponse.status).toBe(200);
  return { deviceCode: device.device_code, callbackResponse, tokenResponse };
}

async function expectErrorCode(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = await response.json() as { code?: unknown };
  expect(body.code).toBe(code);
}

describe("session-linked grant cleanup and signed-out route enforcement", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeEnv(options: { relayStatus?: () => number } = {}) {
    const db = sqliteD1();
    const relayDeletes: string[] = [];
    const env: Env & SignupAnalyticsEnv = {
      DB: db.DB,
      CLERK_JWKS_URL: jwksEndpoint(),
      CLERK_ISSUER: ISSUER,
      CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
      CLERK_OAUTH_APPLICATION_ID: "oa_test_app",
      CLERK_SECRET_KEY: "sk_test_clerk",
      MACHINE_GRANT_SEAL_KEY: SEAL_KEY,
      CLERK_WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET,
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "dir-secret",
      ACTIVITY_RELAY: {
        fetch: (async (input: RequestInfo | URL) => {
          relayDeletes.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          return new Response("{}", { status: options.relayStatus ? options.relayStatus() : 200 });
        }) as typeof fetch,
      },
    };
    return { db, env, relayDeletes };
  }

  it("links verified id_token sid on device sign-in, revokes grant, removes machine row, and upserts push-relay sign-out on session.revoked", async () => {
    const { db, env, relayDeletes } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const idToken = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_abc123" });

    db.exec(
      "insert into machines (user_id, machine_key, name, device_id, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?)",
      "user_1",
      "machine-1",
      "MacBook",
      "dev-1",
      now,
      now,
    );

    await completeDeviceSignIn(env, {
      machineKey: "machine-1",
      accessToken,
      refreshToken: "rt_machine_1",
      idToken,
      now,
    });

    expect(db.rows("select user_id, machine_key, clerk_session_id from machine_grants")).toEqual([
      { user_id: "user_1", machine_key: "machine-1", clerk_session_id: "sess_abc123" },
    ]);

    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        revokedAtClerk.push((JSON.parse(String(init?.body)) as { token: string }).token);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const webhookRes = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.revoked", data: { user_id: "user_1", revoked_session_id: "sess_abc123" } }),
      env,
    );
    expect(webhookRes.status).toBe(200);
    expect(await webhookRes.json()).toEqual({
      sessionRevoked: true,
      grantsRevoked: 1,
      grantsPending: 0,
      machinesSignedOut: 1,
    });
    expect(revokedAtClerk).toEqual(["rt_machine_1"]);
    expect(db.rows("select * from machine_grants")).toEqual([]);
    expect(db.rows("select * from machines where machine_key = ?", "machine-1")).toEqual([]);
    expect(db.rows("select user_id, machine_key, device_id, reason, sign_out from revoked_machines")).toEqual([
      { user_id: "user_1", machine_key: "machine-1", device_id: "dev-1", reason: "session_revoked", sign_out: 1 },
    ]);
    expect(relayDeletes).toHaveLength(1);
    expect(relayDeletes[0]).toMatch(/^https:\/\/relay\.test\/directory\/accounts\/user_1\/machines\/machine-1\?upsert=1&at=\d+$/);
    expect(db.rows("select * from pending_relay_sign_outs")).toEqual([]);
  });

  it("ignores id_token sid when subject disagrees or aud lacks CLERK_OAUTH_CLIENT_ID", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const mismatchedSubIdToken = await mintToken({ sub: "user_other", audience: [OAUTH_CLIENT_ID], sid: "sess_other" });
    const missingAudIdToken = await mintToken({ sub: "user_1", sid: "sess_no_aud" });

    await completeDeviceSignIn(env, { machineKey: "machine-2", accessToken, refreshToken: "rt_2", idToken: mismatchedSubIdToken, now });
    await completeDeviceSignIn(env, { machineKey: "machine-3", accessToken, refreshToken: "rt_3", idToken: missingAudIdToken, now: now + 10_000 });

    expect(db.rows("select machine_key, clerk_session_id from machine_grants order by machine_key")).toEqual([
      { machine_key: "machine-2", clerk_session_id: null },
      { machine_key: "machine-3", clerk_session_id: null },
    ]);
  });

  it("a revoke Clerk answers 404: done only when the token is what's gone; under a missing or another OAuth app than its own the grant is kept, and wrong settings spend no try and are reported once a day", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    await completeDeviceSignIn(env, {
      machineKey: "machine-1",
      accessToken: await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID }),
      refreshToken: "rt_1",
      now,
    });
    db.exec("update machine_grants set revoke_requested_at = ?1, revoke_next_at = ?1", now);
    vi.useFakeTimers({ toFake: ["Date"] });
    const notFound = () => Response.json({ errors: [{ code: "resource_not_found", message: "Resource not found" }] }, { status: 404 });
    let revoke = notFound;
    let application = notFound;
    const asked = { revoke: 0, application: 0 };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input).split("/oauth_applications/oa_test_app")[1];
      expect(path).toMatch(/^(\/revoke_token)?$/);
      asked[path ? "revoke" : "application"] += 1;
      return path ? revoke() : application();
    }));
    const logged = vi.spyOn(console, "log");
    const misconfigured = () => logged.mock.calls.filter(([line]) => String(line).includes("directory.grant_revoke_misconfigured")).length;
    const grant = () => db.rows("select revoke_attempts, revoke_next_at from machine_grants")[0] as { revoke_attempts: number; revoke_next_at: number } | undefined;
    const retry = (settings: Partial<typeof env> = {}) => {
      const at = grant()!.revoke_next_at;
      vi.setSystemTime(at);
      return runMachineGrantRevokes({ ...env, ...settings }, at);
    };

    // The app id is wrong, however long it stays so: the sign-in may still be live, so it is never given up.
    for (let run = 0; run < 15; run += 1) await retry();
    application = () => Response.json({ object: "oauth_application", id: "oa_test_app", client_id: "another-app" });
    await retry();
    expect(grant()).toEqual({ revoke_attempts: 0, revoke_next_at: expect.any(Number) });
    await retry({ CLERK_OAUTH_APPLICATION_ID: undefined });
    expect(grant()?.revoke_attempts).toBe(0);
    const logLines = 17 + 2; // Each try's own, two hours apart, and one report a day.
    expect(misconfigured()).toBe(logLines);

    // Clerk can't say, or something else answered: an ordinary failed try.
    application = () => new Response("busy", { status: 503 });
    await retry();
    revoke = () => new Response("<html>Not found</html>", { status: 404 });
    application = () => Response.json({ client_id: OAUTH_CLIENT_ID });
    const applicationAsked = asked.application;
    await retry();
    expect([grant()?.revoke_attempts, asked.application]).toEqual([2, applicationAsked]);

    // The right app now, but the sign-in was made with an earlier one: it may still be live there.
    revoke = notFound;
    db.exec("update machine_grants set oauth_client_id = 'earlier-app'");
    await retry();
    expect([grant()?.revoke_attempts, misconfigured()]).toEqual([3, logLines]);
    db.exec("update machine_grants set oauth_client_id = ?", OAUTH_CLIENT_ID);

    // The sign-in's own app, and Clerk has no such token: the grant is over, in one try.
    asked.revoke = 0;
    await retry();
    expect([grant(), asked.revoke]).toEqual([undefined, 1]);
  });

  it("blocks early session revocation before callback and catches session-only logins past 10 grants", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });

    // Early webhook arrives BEFORE callback completes for sess_early.
    const earlyWebhook = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.revoked", data: { user_id: "user_1", revoked_session_id: "sess_early" } }),
      env,
    );
    expect(earlyWebhook.status).toBe(200);
    expect(db.rows("select user_id, clerk_session_id from revoked_sessions")).toEqual([
      { user_id: "user_1", clerk_session_id: "sess_early" },
    ]);

    const earlyIdToken = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_early" });
    await completeDeviceSignIn(env, {
      machineKey: "machine-early",
      accessToken,
      refreshToken: "rt_early",
      idToken: earlyIdToken,
      now: now + 5_000,
      expectCallbackStatus: 400,
    });
    // Refresh token was queued for Clerk revocation even though callback refused approval.
    expect(db.rows("select machine_key, clerk_session_id, revoke_requested_at is not null as queued from machine_grants")).toEqual([
      { machine_key: "machine-early", clerk_session_id: "sess_early", queued: 1 },
    ]);

    // 12 non-machine logins on sess_cli bypass MAX_GRANTS_PER_MACHINE (10) and all revoke together.
    const cliIdToken = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_cli" });
    for (let i = 0; i < 12; i += 1) {
      await completeDeviceSignIn(env, {
        machineKey: null,
        accessToken,
        refreshToken: `rt_cli_${i}`,
        idToken: cliIdToken,
        now: now + 65_000 + i * 65_000,
      });
    }
    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        revokedAtClerk.push((JSON.parse(String(init?.body)) as { token: string }).token);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const cliRes = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.removed", data: { id: "sess_cli", user_id: "user_1" } }),
      env,
    );
    expect(cliRes.status).toBe(200);
    expect(revokedAtClerk).toHaveLength(12);
    expect(db.rows("select * from revoked_machines")).toEqual([]);
  });

  it("handles relay failure 502 retry, blocks first-time unregistered devices under their own account, and spares machines with a newer active grant", async () => {
    let relayOk = false;
    const { db, env } = makeEnv({ relayStatus: () => (relayOk ? 200 : 503) });
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const idTokenOld = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_old" });
    const idTokenNew = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_new" });

    // Machine-A (registered) signs in on sess_old, then re-signs in on sess_new.
    db.exec(
      "insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, ?, ?, ?, ?)",
      "user_1",
      "machine-a",
      "Laptop",
      now,
      now,
    );
    await completeDeviceSignIn(env, { machineKey: "machine-a", accessToken, refreshToken: "rt_old", idToken: idTokenOld, now });
    await completeDeviceSignIn(env, { machineKey: "machine-a", accessToken, refreshToken: "rt_new", idToken: idTokenNew, now: now + 10_000 });

    // Machine-B (registered) signs in on sess_old only.
    db.exec(
      "insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, ?, ?, ?, ?)",
      "user_1",
      "machine-b",
      "Studio",
      now,
      now,
    );
    await completeDeviceSignIn(env, { machineKey: "machine-b", accessToken, refreshToken: "rt_b", idToken: idTokenOld, now: now + 20_000 });

    // First-time device that redeemed its token before registering in `machines` still
    // gets marked signed out under its own account (cannot register after session ends).
    await completeDeviceSignIn(env, { machineKey: "machine-first-time", accessToken, refreshToken: "rt_first", idToken: idTokenOld, now: now + 30_000 });

    // First webhook attempt sees relay 503 -> returns 502 while keeping grants queued for retry.
    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        revokedAtClerk.push((JSON.parse(String(init?.body)) as { token: string }).token);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const first = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.removed", data: { id: "sess_old", user_id: "user_1" } }),
      env,
    );
    expect(first.status).toBe(502);
    expect(revokedAtClerk.sort()).toEqual(["rt_b", "rt_first", "rt_old"]);
    expect(db.rows("select machine_key from pending_relay_sign_outs order by machine_key")).toEqual([
      { machine_key: "machine-b" },
      { machine_key: "machine-first-time" },
    ]);
    expect(db.rows("select machine_key from revoked_machines order by machine_key")).toEqual([
      { machine_key: "machine-b" },
      { machine_key: "machine-first-time" },
    ]);

    // Relay recovers -> webhook retry drains pending_relay_sign_outs independently of grant rows, spares machine-a.
    relayOk = true;
    const second = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.removed", data: { id: "sess_old", user_id: "user_1" } }),
      env,
    );
    expect(second.status).toBe(200);
    expect(db.rows("select * from pending_relay_sign_outs")).toEqual([]);
    expect(db.rows("select machine_key, clerk_session_id from machine_grants")).toEqual([
      { machine_key: "machine-a", clerk_session_id: "sess_new" },
    ]);
    expect(db.rows("select machine_key, reason, sign_out from revoked_machines order by machine_key")).toEqual([
      { machine_key: "machine-b", reason: "session_revoked", sign_out: 1 },
      { machine_key: "machine-first-time", reason: "session_revoked", sign_out: 1 },
    ]);
  });

  it("retries failed Clerk revocation on the minute cron and prunes old revoked_sessions", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const idToken = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_retry" });
    await completeDeviceSignIn(env, { machineKey: "machine-r", accessToken, refreshToken: "rt_retry", idToken, now });

    let clerkOk = false;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: clerkOk ? 204 : 503 })));

    const first = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.revoked", data: { user_id: "user_1", revoked_session_id: "sess_retry" } }),
      env,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ sessionRevoked: true, grantsRevoked: 0, grantsPending: 1 });
    expect(db.rows("select revoke_attempts, revoke_next_at from machine_grants")).toHaveLength(1);

    clerkOk = true;
    await runMachineGrantRevokes(env, Date.now() + 8 * 24 * 60 * 60_000);
    expect(db.rows("select * from machine_grants")).toEqual([]);
    expect(db.rows("select * from revoked_sessions")).toEqual([]);
  });

  it("ends a device's grant on the session check once Clerk reports its session revoked, and also when Clerk no longer has the session of a live user, and leaves grants of open or ended sessions alone", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const signIn = async (machineKey: string, sid: string, refreshToken: string) => completeDeviceSignIn(env, {
      machineKey,
      accessToken,
      refreshToken,
      idToken: await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid }),
      now,
    });
    await signIn("machine-gone", "sess_gone", "rt_gone");
    await signIn("machine-open", "sess_open", "rt_open");
    await signIn("machine-ended", "sess_ended", "rt_ended");
    await signIn("machine-lost", "sess_lost", "rt_lost");

    const sessionStatus: Record<string, string> = { sess_gone: "revoked", sess_open: "active", sess_ended: "ended" };
    const sessionReads: string[] = [];
    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const session = url.match(/\/v1\/sessions\/([^/?]+)$/)?.[1];
      if (session) {
        sessionReads.push(session);
        const status = sessionStatus[session];
        return status ? Response.json({ id: session, user_id: "user_1", status }) : new Response("{}", { status: 404 });
      }
      if (url.endsWith("/v1/users/user_1")) return Response.json({ id: "user_1" });
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        revokedAtClerk.push((JSON.parse(String(init?.body)) as { token: string }).token);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    await checkGrantSessions(env, now + 60_000);
    expect(sessionReads.sort()).toEqual(["sess_ended", "sess_gone", "sess_lost", "sess_open"]);
    expect(revokedAtClerk.sort()).toEqual(["rt_gone", "rt_lost"]);
    expect(db.rows("select machine_key from machine_grants order by machine_key")).toEqual([
      { machine_key: "machine-ended" },
      { machine_key: "machine-open" },
    ]);
    const refused = await handleRequest(
      new Request("https://directory.test/account/machines", {
        headers: { authorization: `Bearer ${accessToken}`, [MACHINE_KEY_HEADER]: "machine-gone" },
      }),
      env,
    );
    await expectErrorCode(refused, 403, MACHINE_SIGNED_OUT_CODE);

    // A later delivery of the same event changes nothing.
    const late = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.revoked", data: { user_id: "user_1", revoked_session_id: "sess_gone" } }),
      env,
    );
    expect(late.status).toBe(200);
    expect(revokedAtClerk).toEqual(["rt_gone", "rt_lost"]);

    // Within the interval nothing is read again; after it only the open session is.
    sessionReads.length = 0;
    await checkGrantSessions(env, now + 2 * 60_000);
    expect(sessionReads).toEqual([]);
    sessionStatus.sess_open = "revoked";
    await checkGrantSessions(env, now + 60_000 + SESSION_CHECK_INTERVAL_MS + 1);
    expect(sessionReads).toEqual(["sess_open"]);
    expect(revokedAtClerk).toEqual(["rt_gone", "rt_lost", "rt_open"]);
    expect(db.rows("select machine_key from machine_grants")).toEqual([{ machine_key: "machine-ended" }]);
  });

  it("refuses signed-out machines and pre-removal tokens with exact codes across all guarded account routes", async () => {
    const { db, env } = makeEnv();
    const nowSec = Math.floor(Date.now() / 1000);
    const staleToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID, iat: nowSec - 120 });
    const freshToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID, iat: nowSec });
    db.exec(
      "insert into revoked_machines (user_id, machine_key, revoked_at, reason, sign_out) values (?, ?, ?, ?, 1)",
      "user_1",
      "machine-removed",
      (nowSec - 10) * 1_000,
      "removed",
    );

    const buildReq = (token: string, method: string, path: string, machineKey: string | null, body?: unknown) =>
      new Request(`https://directory.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(machineKey ? { [MACHINE_KEY_HEADER]: machineKey } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // Named removed machine key -> 403 machine_signed_out on every route.
    await expectErrorCode(await handleAccountSelfDeleteRequest(buildReq(staleToken, "POST", "/account/delete", "machine-removed", { confirm: "delete" }), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleRequest(buildReq(staleToken, "GET", "/device/approve?user_code=ABCD-EFGH", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleComposioRequest(buildReq(staleToken, "GET", "/composio/connections", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleMusicDeveloperTokenRequest(buildReq(staleToken, "GET", "/music/developer-token", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleCloudWakeRequest(buildReq(staleToken, "DELETE", "/cloud/wake", "machine-removed", { instanceId: "inst_1" }), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleJevBonusRequest(buildReq(staleToken, "POST", "/jev/systemone", "machine-removed", { questions: [] }), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleLaneShareRequest(buildReq(staleToken, "GET", "/lane-shares/given", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleLatestReleasesRequest(buildReq(staleToken, "GET", "/releases/latest", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);
    await expectErrorCode(await handleAccountSpendRequest(buildReq(staleToken, "GET", "/account/spend", "machine-removed"), env), 403, MACHINE_SIGNED_OUT_CODE);

    // Header stripped on high-privilege / credential routes -> 401 account_token_stale.
    await expectErrorCode(await handleAccountSelfDeleteRequest(buildReq(staleToken, "POST", "/account/delete", null, { confirm: "delete" }), env), 401, ACCOUNT_TOKEN_STALE_CODE);
    await expectErrorCode(await handleRequest(buildReq(staleToken, "GET", "/device/approve?user_code=ABCD-EFGH", null), env), 401, ACCOUNT_TOKEN_STALE_CODE);
    await expectErrorCode(await handleComposioRequest(buildReq(staleToken, "GET", "/composio/connections", null), env), 401, ACCOUNT_TOKEN_STALE_CODE);
    await expectErrorCode(await handleMusicDeveloperTokenRequest(buildReq(staleToken, "GET", "/music/developer-token", null), env), 401, ACCOUNT_TOKEN_STALE_CODE);

    // Positive control: a token renewed AFTER the removal passes without X-ADE-Machine-Key (reaches route logic, not 401).
    const renewedApproval = await handleRequest(buildReq(freshToken, "GET", "/device/approve?user_code=ABCD-EFGH", null), env);
    expect(renewedApproval.status).toBe(404);

    // Auth misconfiguration on Composio returns 503 auth_unavailable, not 401.
    const misconfigured = await handleComposioRequest(
      buildReq(freshToken, "GET", "/composio/connections", null),
      { ...env, CLERK_JWKS_URL: "" },
    );
    expect(misconfigured.status).toBe(503);
    expect(await misconfigured.json()).toMatchObject({ error: { code: "auth_unavailable" } });
  });
});
