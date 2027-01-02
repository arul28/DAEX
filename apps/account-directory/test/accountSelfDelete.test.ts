import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleAccountSelfDeleteRequest, type AccountSelfDeleteEnv } from "../src/accountSelfDelete";
import { handleInviteLookup } from "../src/cloud/referrals";
import { buildCloudHarness, DAY, NOW, OTHER, OWNER, seedAccount, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  const tokens = Object.fromEntries(await Promise.all([OWNER, OTHER].map(async (sub) => [sub, await mintToken({ sub })])));
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  harness = buildCloudHarness({ getToken: (caller) => tokens[caller], getClock: () => NOW });
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
});

it("account deletion accepts the web client's correlation header only from trusted origins and rejects unexpected headers", async () => {
  const web = "https://app.ade.test";
  const headers = "Authorization, Content-Type, X-ADE-Correlation-Id";
  const preflight = (origin: string, requested: string) => handleAccountSelfDeleteRequest(
    new Request("https://directory.test/account/delete", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": requested },
    }),
    { ...(harness.env as unknown as AccountSelfDeleteEnv), WEB_CLIENT_ORIGIN: web },
  );
  const allowed = await preflight(web, headers);
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(web);
  expect(allowed.headers.get("access-control-allow-headers")?.split(/,\s*/).sort()).toEqual(["authorization", "content-type", "x-ade-correlation-id"]);
  for (const denied of [await preflight("https://other.test", headers), await preflight(web, headers + ", x-unexpected")]) {
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "origin_not_allowed" } });
  }
});

it("an erasure racing an account read prevents invite creation even after the erasure queue clears", async () => {
  harness.injectFault((sql) => {
    if (/insert into cloud_invite_codes/i.test(sql)) {
      harness.injectFault(null);
      harness.insert("account_erasures", { user_id: OWNER, deleted_at: NOW });
    }
    return false;
  });
  const check = async () => {
    const account = await harness.send(OWNER, "GET", "/cloud/account");
    expect(account.status).toBe(200);
    expect(await account.json()).not.toHaveProperty("referral");
    expect((await harness.send(OWNER, "GET", "/cloud/referrals")).status).toBe(404);
    expect(harness.rows("select user_id from cloud_invite_codes")).toEqual([]);
  };
  await check();
  expect(harness.rows("select user_id from account_erasures")).toEqual([{ user_id: OWNER }]);
  harness.exec("update cloud_accounts set deleted_at = ? where user_id = ?", NOW, OWNER);
  harness.exec("delete from account_erasures where user_id = ?", OWNER);
  await check();
});

it("retires an invite even when the inviter's erasure races redemption and cleanup is pending", async () => {
  seedAccount(harness, OWNER);
  seedAccount(harness, OTHER, { created_at: NOW - DAY, updated_at: NOW - DAY });
  const { code } = await (await harness.send(OWNER, "GET", "/cloud/referrals")).json() as { code: string };
  harness.injectFault((sql) => {
    if (/insert into cloud_referrals/i.test(sql)) {
      harness.injectFault(null);
      harness.insert("account_erasures", { user_id: OWNER, deleted_at: NOW });
    }
    return false;
  });
  const attempt = await harness.send(OTHER, "POST", "/cloud/referrals/redeem", { code });
  expect(await attempt.json()).toMatchObject({ error: { reason: "unknown_code" } });
  expect(harness.rows("select 1 from cloud_referrals")).toEqual([]);
  expect((await handleInviteLookup(new Request(`https://directory.test/invites/${code}`), harness.env)).status).toBe(404);
});
