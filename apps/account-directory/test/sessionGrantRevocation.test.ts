import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAccountSelfDeleteRequest } from "../src/accountSelfDelete";
import { handleCloudWakeRequest } from "../src/cloudWake";
import { handleComposioRequest } from "../src/composio/routes";
import { handleRequest, type Env } from "../src/directory";
import { handleJevBonusRequest } from "../src/jevBonus";
import { handleLaneShareRequest } from "../src/laneShares/routes";
import { handleLatestReleasesRequest } from "../src/latestReleases";
import { MACHINE_KEY_HEADER, runMachineGrantRevokes } from "../src/machineGrants";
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
  },
): Promise<{ deviceCode: string; tokenResponse: Response | null }> {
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

  const callback = await handleRequest(
    new Request(`https://directory.test/device/callback?code=code-1&state=${encodeURIComponent(state)}`),
    env,
    { now: () => args.now, fetchImpl: tokenExchange },
  );
  expect(callback.status).toBe(200);

  if (args.redeem === false) {
    return { deviceCode: device.device_code, tokenResponse: null };
  }

  const tokenResponse = await handleRequest(
    new Request("https://directory.test/device/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: device.device_code, device_secret: DEVICE_SECRET }),
    }),
    env,
    { now: () => args.now + 6_000 },
  );
  expect(tokenResponse.status).toBe(200);
  return { deviceCode: device.device_code, tokenResponse };
}

describe("session-linked grant cleanup and signed-out route enforcement", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeEnv() {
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
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    };
    return { db, env, relayDeletes };
  }

  it("links verified id_token sid on device sign-in and revokes grant + signs out machine on session.revoked", async () => {
    const { db, env, relayDeletes } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const idToken = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_abc123" });

    await completeDeviceSignIn(env, {
      machineKey: "machine-1",
      accessToken,
      refreshToken: "rt_machine_1",
      idToken,
      now,
    });

    const grantsBefore = db.rows("select user_id, machine_key, clerk_session_id from machine_grants");
    expect(grantsBefore).toEqual([{ user_id: "user_1", machine_key: "machine-1", clerk_session_id: "sess_abc123" }]);
    const authRows = db.rows("select status, clerk_session_id from device_authorizations");
    expect(authRows).toEqual([{ status: "consumed", clerk_session_id: null }]);

    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        const body = JSON.parse(String(init?.body)) as { token: string };
        revokedAtClerk.push(body.token);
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
    expect(db.rows("select user_id, machine_key, reason, sign_out from revoked_machines")).toEqual([
      { user_id: "user_1", machine_key: "machine-1", reason: "session_revoked", sign_out: 1 },
    ]);
    expect(relayDeletes).toEqual(["https://relay.test/directory/accounts/user_1/machines/machine-1"]);
  });

  it("ignores id_token sid when subject disagrees with access_token subject", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const mismatchedIdToken = await mintToken({ sub: "user_other", audience: [OAUTH_CLIENT_ID], sid: "sess_other" });

    await completeDeviceSignIn(env, {
      machineKey: "machine-2",
      accessToken,
      refreshToken: "rt_machine_2",
      idToken: mismatchedIdToken,
      now,
    });

    expect(db.rows("select machine_key, clerk_session_id from machine_grants")).toEqual([
      { machine_key: "machine-2", clerk_session_id: null },
    ]);
  });

  it("handles session.removed with data.id, revokes non-machine grants and unconsumed approvals, and spares machines with a newer active grant", async () => {
    const { db, env } = makeEnv();
    const now = Date.now();
    const accessToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID });
    const idTokenOld = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_old" });
    const idTokenNew = await mintToken({ sub: "user_1", audience: [OAUTH_CLIENT_ID], sid: "sess_new" });

    // Machine-A signs in on sess_old, then re-signs in on sess_new.
    await completeDeviceSignIn(env, { machineKey: "machine-a", accessToken, refreshToken: "rt_old", idToken: idTokenOld, now });
    await completeDeviceSignIn(env, { machineKey: "machine-a", accessToken, refreshToken: "rt_new", idToken: idTokenNew, now: now + 10_000 });
    // Non-machine login on sess_old.
    await completeDeviceSignIn(env, { machineKey: null, accessToken, refreshToken: "rt_cli", idToken: idTokenOld, now: now + 20_000 });
    // Approved but not yet redeemed device code on sess_old.
    await completeDeviceSignIn(env, { machineKey: "machine-unconsumed", accessToken, refreshToken: "rt_pending", idToken: idTokenOld, now: now + 30_000, redeem: false });

    const revokedAtClerk: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/oauth_applications/oa_test_app/revoke_token")) {
        revokedAtClerk.push((JSON.parse(String(init?.body)) as { token: string }).token);
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const res = await handleSignupAnalyticsRequest(
      signedWebhook({ type: "session.removed", data: { id: "sess_old", user_id: "user_1" } }),
      env,
    );
    expect(res.status).toBe(200);
    expect(revokedAtClerk.sort()).toEqual(["rt_cli", "rt_old", "rt_pending"]);

    // machine-a keeps its newer sess_new grant and is NOT marked signed out;
    // machine-unconsumed has no active grant left and IS marked signed out;
    // non-machine login (machine_key = "") never writes to revoked_machines.
    expect(db.rows("select machine_key, clerk_session_id from machine_grants")).toEqual([
      { machine_key: "machine-a", clerk_session_id: "sess_new" },
    ]);
    expect(db.rows("select machine_key, reason, sign_out from revoked_machines")).toEqual([
      { machine_key: "machine-unconsumed", reason: "session_revoked", sign_out: 1 },
    ]);
    const expiredUnconsumed = db.rows("select status, refresh_token, clerk_session_id from device_authorizations where machine_key = ?", "machine-unconsumed");
    expect(expiredUnconsumed).toEqual([{ status: "expired", refresh_token: null, clerk_session_id: null }]);
  });

  it("retries failed Clerk revocation on the minute cron", async () => {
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
    await runMachineGrantRevokes(env, Date.now() + 5 * 60_000);
    expect(db.rows("select * from machine_grants")).toEqual([]);
  });

  it("refuses signed-out machines and pre-removal tokens across all guarded account routes", async () => {
    const { db, env } = makeEnv();
    const nowSec = Math.floor(Date.now() / 1000);
    const staleToken = await mintToken({ sub: "user_1", audience: OAUTH_CLIENT_ID, iat: nowSec - 120 });
    db.exec(
      "insert into revoked_machines (user_id, machine_key, revoked_at, reason, sign_out) values (?, ?, ?, ?, 1)",
      "user_1",
      "machine-removed",
      (nowSec - 10) * 1_000,
      "removed",
    );

    const withMachineKey = (method: string, path: string, body?: unknown) => new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${staleToken}`,
        [MACHINE_KEY_HEADER]: "machine-removed",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const withoutMachineKey = (method: string, path: string, body?: unknown) => new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${staleToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    // Named removed machine key -> 403 machine_signed_out on every route.
    expect((await handleAccountSelfDeleteRequest(withMachineKey("POST", "/account/delete", { confirm: "delete" }), env)).status).toBe(403);
    expect((await handleRequest(withMachineKey("GET", "/device/approve?user_code=ABCD-EFGH"), env)).status).toBe(403);
    expect((await handleComposioRequest(withMachineKey("GET", "/composio/connections"), env as Parameters<typeof handleComposioRequest>[1])).status).toBe(403);
    expect((await handleMusicDeveloperTokenRequest(withMachineKey("GET", "/music/developer-token"), env)).status).toBe(403);
    expect((await handleCloudWakeRequest(withMachineKey("DELETE", "/cloud/wake", { instanceId: "inst_1" }), env)).status).toBe(403);
    expect((await handleJevBonusRequest(withMachineKey("POST", "/jev/systemone", { questions: [] }), env)).status).toBe(403);
    expect((await handleLaneShareRequest(withMachineKey("GET", "/lane-shares/given"), env)).status).toBe(403);
    expect((await handleLatestReleasesRequest(withMachineKey("GET", "/releases/latest"), env)).status).toBe(403);
    expect((await handleAccountSpendRequest(withMachineKey("GET", "/account/spend"), env)).status).toBe(403);

    // Header stripped on high-privilege / credential routes -> 401 account_token_stale.
    expect((await handleAccountSelfDeleteRequest(withoutMachineKey("POST", "/account/delete", { confirm: "delete" }), env)).status).toBe(401);
    expect((await handleRequest(withoutMachineKey("GET", "/device/approve?user_code=ABCD-EFGH"), env)).status).toBe(401);
    expect((await handleComposioRequest(withoutMachineKey("GET", "/composio/connections"), env as Parameters<typeof handleComposioRequest>[1])).status).toBe(401);
    expect((await handleMusicDeveloperTokenRequest(withoutMachineKey("GET", "/music/developer-token"), env)).status).toBe(401);
  });
});
