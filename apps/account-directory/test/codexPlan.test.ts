import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../worker-common/src/crypto";
import { eraseAccountData } from "../src/accountErasure";
import { runCodexPlanCron } from "../src/codexPlan/plan";
import { CLOUD_INSTANCE_HEADER } from "../src/cloud/contract";
import { buildCloudHarness, DAY, INSTANCE, MINUTE, NOW, OWNER, OTHER, seedAccount, seedComputer, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

const SIGN_IN = "/cloud/sign-ins/codex-plan/sign-in";
const TOKEN = "/cloud/sign-ins/codex-plan/token";
const WORK = "codex-cloud-work1234";

describe("ChatGPT sign-in for every Cloud computer", () => {
  let harness: Harness;
  let clock: number;
  /** What ChatGPT's sign-in server was asked, and what it says next. */
  let asked: Array<{ path: string; body: Record<string, string> }>;
  let person: { email: string; account: string } | null;
  let renewal: "ok" | "refused" | "down";
  let issued: number;
  /** Runs while ChatGPT hands out a new login. */
  let duringExchange: (() => Promise<unknown>) | null;
  /** Runs while ChatGPT renews a refresh token. */
  let duringRenew: (() => Promise<unknown>) | null;

  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  const tokens = (who: { email: string; account: string }) => ({
    id_token: jwt({ email: who.email, "https://api.openai.com/auth": { chatgpt_account_id: who.account, chatgpt_user_id: `user-${who.email}`, chatgpt_plan_type: "plus" } }),
    access_token: jwt({ exp: Math.floor((clock + 10 * DAY) / 1000), n: ++issued }),
    refresh_token: `refresh-${issued}`,
  });
  async function openai(path: string, init: RequestInit): Promise<Response> {
    const raw = String(init.body);
    const body = (raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) as Record<string, string>;
    asked.push({ path, body });
    if (path === "/api/accounts/deviceauth/usercode") return Response.json({ device_auth_id: `device-${asked.length}`, user_code: `CODE-${asked.length}`, interval: "5" });
    if (path === "/api/accounts/deviceauth/token") return person ? Response.json({ authorization_code: "grant", code_verifier: "verifier" }) : new Response("{}", { status: 403 });
    if (path === "/oauth/revoke") return new Response(null, { status: 200 });
    if (body.grant_type === "authorization_code") {
      await duringExchange?.();
      return Response.json(tokens(person!));
    }
    if (body.grant_type === "refresh_token") await duringRenew?.();
    if (renewal === "down") return new Response("<html>blocked</html>", { status: 401 });
    return renewal === "refused" ? Response.json({ error: { code: "refresh_token_reused" } }, { status: 401 }) : Response.json(tokens({ email: "me@example.com", account: "personal" }));
  }

  beforeEach(async () => {
    clock = NOW;
    asked = [];
    person = null;
    renewal = "ok";
    issued = 0;
    duringExchange = null;
    duringRenew = null;
    const token = await mintToken({ sub: OWNER });
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.startsWith("https://auth.openai.com") ? openai(new URL(url).pathname, init!) : inner(input, init);
    });
    Object.assign(harness.env, {
      CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async () => Response.json({ items: [], settings: [] }) },
    });
    seedAccount(harness, OWNER);
    seedComputer(harness);
    harness.exec("update cloud_computers set machine_key = 'cloud-key' where instance_id = ?", INSTANCE);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const post = async (path: string, body: object = {}, headers: Record<string, string> = {}) => {
    const response = await harness.send(OWNER, "POST", path, body, headers);
    return { status: response.status, body: await response.json() as Record<string, never> & Record<string, unknown> };
  };
  const row = async () => {
    const response = await harness.send(OWNER, "GET", "/cloud/sign-ins");
    const text = await response.text();
    expect(text).not.toMatch(/refresh-|"h\./);
    return (JSON.parse(text).signIns as Array<Record<string, unknown>>).find((entry) => entry.id === "codex-plan")!;
  };
  async function signIn(who: { email: string; account: string }, id = "codex-plan") {
    const started = await post(`/cloud/sign-ins/${id}/sign-in`);
    person = who;
    clock += 6_000;
    const done = await post(`/cloud/sign-ins/${id}/sign-in/${started.body.signInId}`);
    person = null;
    return done.body;
  }
  const computer = { [CLOUD_INSTANCE_HEADER]: INSTANCE, "x-ade-machine-key": "cloud-key" };
  const me = { email: "me@example.com", account: "personal" };

  it("signs in with one code, and never makes a second copy of an account", async () => {
    const started = await post(SIGN_IN);
    expect(started.body).toMatchObject({ userCode: "CODE-1", verificationUrl: "https://auth.openai.com/codex/device", intervalSec: 5 });
    // A card closed and opened again shows the same code.
    expect((await post(SIGN_IN)).body).toMatchObject({ signInId: started.body.signInId, userCode: "CODE-1" });
    const poll = `${SIGN_IN}/${started.body.signInId}`;
    expect((await post(poll)).body).toEqual({ state: "waiting" });
    // Asked again at once, DAEX does not ask ChatGPT again.
    await post(poll);
    expect(asked.filter((call) => call.path.endsWith("/deviceauth/token"))).toHaveLength(1);
    expect(await row()).toMatchObject({ enabled: true, saved: false });
    person = me;
    clock += 6_000;
    expect((await post(poll)).body).toEqual({ state: "done", accountId: "codex-plan" });
    expect(await row()).toMatchObject({ saved: true, name: "me@example.com", accounts: [] });

    expect(await signIn({ email: "work@example.com", account: "team" }, WORK)).toEqual({ state: "done", accountId: WORK });
    // The main account signed in again under another id stays the main account.
    expect(await signIn(me, "codex-cloud-other123")).toEqual({ state: "done", accountId: "codex-plan" });
    expect(await row()).toMatchObject({ saved: true, accounts: [{ id: WORK, name: "work@example.com" }] });

    // A disconnect that lands while ChatGPT answers wins, and the new login is signed out there.
    duringExchange = () => harness.send(OWNER, "DELETE", "/cloud/sign-ins/codex-plan");
    expect(await signIn(me)).not.toMatchObject({ state: "done" });
    duringExchange = null;
    expect(await row()).toMatchObject({ saved: false });
    expect(asked.at(-1)).toMatchObject({ path: "/oauth/revoke", body: { token: `refresh-${issued}` } });

    // A D1 batch that commits before its response is lost must recognize its own write on retry instead of revoking it.
    const revokesBefore = asked.filter((call) => call.path === "/oauth/revoke").length;
    const rawBatch = harness.env.DB.batch.bind(harness.env.DB);
    let failFirstCommit = true;
    harness.env.DB.batch = (async (statements: Parameters<typeof rawBatch>[0]) => {
      const result = await rawBatch(statements);
      if (failFirstCommit) {
        failFirstCommit = false;
        throw new Error("simulated D1 response loss after commit");
      }
      return result;
    }) as typeof harness.env.DB.batch;
    try {
      expect(await signIn(me)).toEqual({ state: "done", accountId: "codex-plan" });
    } finally {
      harness.env.DB.batch = rawBatch;
    }
    expect(asked.filter((call) => call.path === "/oauth/revoke")).toHaveLength(revokesBefore);
    expect((await post(TOKEN, {}, computer)).status).toBe(200);

    // If a redirected renewal target is disconnected just before the D1 batch commits,
    // the sign-in row must not become `done`, the caller must receive `failed`, and the newly issued login must be revoked.
    const askedBeforeRedirectRace = asked.length;
    const rawBatch2 = harness.env.DB.batch.bind(harness.env.DB);
    let disconnectBeforeSaveBatch = true;
    harness.env.DB.batch = (async (statements: Parameters<typeof rawBatch2>[0]) => {
      if (disconnectBeforeSaveBatch) {
        disconnectBeforeSaveBatch = false;
        harness.env.DB.batch = rawBatch2;
        await harness.send(OWNER, "DELETE", "/cloud/sign-ins/codex-plan");
      }
      return rawBatch2(statements);
    }) as typeof harness.env.DB.batch;
    let raceOutcome: Record<string, unknown>;
    try {
      raceOutcome = await signIn(me, "codex-cloud-other123");
    } finally {
      harness.env.DB.batch = rawBatch2;
    }
    expect(raceOutcome).toMatchObject({ state: "failed" });
    expect(String(raceOutcome.message ?? "")).toContain("disconnected");
    expect(await row()).toMatchObject({ saved: false });
    const revokedInRace = asked.slice(askedBeforeRedirectRace)
      .filter((call) => call.path === "/oauth/revoke")
      .map((call) => call.body.token);
    expect(revokedInRace).toContain(`refresh-${issued}`);
  });

  it("gives the access token to the person's own Cloud computer only, and never the refresh token", async () => {
    await signIn(me);
    const served = await post(TOKEN, {}, computer);
    expect(served.status).toBe(200);
    expect(served.body).toMatchObject({ chatgptAccountId: "personal" });
    expect(JSON.stringify(served.body)).not.toContain("refresh");
    expect((await post(TOKEN, {})).status).toBe(403);
    expect((await post(TOKEN, {}, { ...computer, "x-ade-machine-key": "a-laptop" })).status).toBe(403);
    expect((await post(TOKEN, {}, { ...computer, origin: "https://app.ade.test" })).status).toBe(403);
    // Before a Cloud computer binds its machine_key, sleeping computers and keys already belonging to another machine are refused.
    harness.exec("update cloud_computers set machine_key = null, status = 'sleeping' where instance_id = ?", INSTANCE);
    expect((await post(TOKEN, {}, { [CLOUD_INSTANCE_HEADER]: INSTANCE, "x-ade-machine-key": "fresh-boot-key" })).status).toBe(403);
    harness.exec("update cloud_computers set status = 'running' where instance_id = ?", INSTANCE);
    harness.exec("insert into machines (user_id, machine_key) values (?, 'a-laptop')", OWNER);
    expect((await post(TOKEN, {}, { [CLOUD_INSTANCE_HEADER]: INSTANCE, "x-ade-machine-key": "a-laptop" })).status).toBe(403);
    expect((await post(TOKEN, {}, { [CLOUD_INSTANCE_HEADER]: INSTANCE, "x-ade-machine-key": "fresh-boot-key" })).status).toBe(200);
    harness.exec("update cloud_computers set user_id = ?, machine_key = 'cloud-key' where instance_id = ?", OTHER, INSTANCE);
    expect((await post(TOKEN, {}, computer)).status).toBe(403);
  });

  it("renews once for every computer that asks, and says when ChatGPT ended the sign-in", async () => {
    await signIn(me);
    const first = (await post(TOKEN, {}, computer)).body.accessToken;
    clock += 9 * DAY + MINUTE;
    const both = await Promise.all([post(TOKEN, {}, computer), post(TOKEN, {}, computer)]);
    expect(both.map((answer) => answer.status)).toEqual([200, 200]);
    expect(both[0].body.accessToken).toBe(both[1].body.accessToken);
    expect(both[0].body.accessToken).not.toBe(first);
    const refreshes = () => asked.filter((call) => call.body.grant_type === "refresh_token");
    expect(refreshes()).toHaveLength(1);

    // A token ChatGPT refuses early is renewed early.
    clock += 2 * MINUTE;
    const rejectedSha256 = await sha256Hex(String(both[0].body.accessToken));
    expect((await post(TOKEN, { rejectedSha256 }, computer)).body.accessToken).not.toBe(both[0].body.accessToken);
    expect(refreshes()).toHaveLength(2);

    // A slow renewal that finishes past its lease window still saves on the same generation instead of revoking the rotated token.
    clock += 9 * DAY + MINUTE;
    duringRenew = async () => { clock += 95_000; };
    const slow = await post(TOKEN, {}, computer);
    duringRenew = null;
    expect(slow.status).toBe(200);
    expect(asked.filter((call) => call.path === "/oauth/revoke")).toEqual([]);
    expect((await post(TOKEN, {}, computer)).body.accessToken).toBe(slow.body.accessToken);
    expect(refreshes()).toHaveLength(3);

    // A block page is not an answer: the token in hand still works, and DAEX waits before it asks again.
    renewal = "down";
    clock += 9 * DAY + MINUTE;
    expect((await post(TOKEN, {}, computer)).status).toBe(200);
    expect((await post(TOKEN, {}, computer)).status).toBe(200);
    expect(refreshes()).toHaveLength(4);
    renewal = "refused";
    clock += 2 * MINUTE;
    // The last token works until it ends or ChatGPT refuses it too. The person is asked to sign in at once.
    const last = await post(TOKEN, {}, computer);
    expect(last.status).toBe(200);
    expect(await row()).toMatchObject({ saved: true, needsSignIn: true });
    expect((await post(TOKEN, { rejectedSha256: await sha256Hex(String(last.body.accessToken)) }, computer)).status).toBe(409);
    expect((await post(TOKEN, {}, computer)).status).toBe(409);
    await signIn(me);
    expect(await row()).not.toHaveProperty("needsSignIn");
  });

  it("stops with the switch, and a disconnect or a deleted account signs the login out at ChatGPT", async () => {
    await signIn(me);
    await signIn({ email: "work@example.com", account: "team" }, WORK);
    Object.assign(harness.env, { CLOUD_CODEX_SUBSCRIPTION: "0" });
    expect(await row()).toMatchObject({ enabled: false, saved: true });
    expect((await post(SIGN_IN)).status).toBe(410);
    expect((await post(TOKEN, {}, computer)).status).toBe(410);
    clock += 9 * DAY + MINUTE;
    const hourly = Date.UTC(2026, 10, 18, 12, 41);
    await runCodexPlanCron(harness.env, hourly);
    expect(asked.some((call) => call.body.grant_type === "refresh_token")).toBe(false);
    const revoked = () => asked.filter((call) => call.path === "/oauth/revoke").map((call) => call.body.token);
    expect((await harness.send(OWNER, "DELETE", `/cloud/sign-ins/${WORK}`)).status).toBe(200);
    expect(revoked()).toEqual(["refresh-2"]);

    Object.assign(harness.env, { CLOUD_CODEX_SUBSCRIPTION: undefined });
    expect((await post(TOKEN, {}, computer)).status).toBe(200);
    clock += 9 * DAY + MINUTE;
    await runCodexPlanCron(harness.env, hourly);
    expect(asked.filter((call) => call.body.grant_type === "refresh_token")).toHaveLength(2);
    await eraseAccountData(harness.env as never, OWNER);
    expect(revoked()).toEqual(["refresh-2", "refresh-4"]);
    expect(harness.rows("select * from codex_plans")).toEqual([]);
  });
});
