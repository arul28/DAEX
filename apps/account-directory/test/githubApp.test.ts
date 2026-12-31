import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const sentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", async (original) => ({ ...(await original<typeof import("@sentry/cloudflare")>()), captureMessage: sentry }));
import { encodeGravityAttribution } from "../../desktop/src/shared/gravityAttribution";
import { sanitizeSignupMeta } from "../src/githubApp/clerkAccountAuth";
import { handleGithubAppRequest, type GithubAppEnv } from "../src/githubApp/routes";
import { runGithubAppCron } from "../src/githubApp/grants";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { openMigratedMemoryDb } from "./sqliteD1";

/**
 * The account's GitHub App sign-in, through its routes, on the real
 * migrations and SQL (`node:sqlite` stands in for D1). GitHub is the only
 * thing faked, at the network boundary.
 */

/** The slice of D1 the App routes use, over an in-memory SQLite with every migration applied. */
function sqliteD1() {
  const db = openMigratedMemoryDb();
  // One-shot failures, as D1 gives them: "before" fails the statement,
  // "after" commits it and then loses the answer. With `act`, the entry runs
  // another writer's change at that moment instead of failing.
  const faults: Array<{ when: "before" | "after"; match: (sql: string) => boolean; act?: () => void }> = [];
  const fault = (sql: string, when: "before" | "after") => {
    const index = faults.findIndex((entry) => entry.when === when && entry.match(sql));
    if (index < 0) return;
    const [entry] = faults.splice(index, 1);
    if (entry.act) return entry.act();
    throw new Error("D1_ERROR: Network connection lost.");
  };
  const statement = (sql: string, values: unknown[]) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      fault(sql, "before");
      return (db.prepare(sql).get(...values) ?? null) as T | null;
    },
    all: async <T>() => {
      fault(sql, "before");
      return { results: db.prepare(sql).all(...values) as T[], success: true, meta: {} };
    },
    run: async () => {
      fault(sql, "before");
      const changes = Number(db.prepare(sql).run(...values).changes);
      fault(sql, "after");
      return { success: true, meta: { changes } };
    },
  });
  return {
    raw: db,
    faults,
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      db.exec("begin");
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        db.exec("commit");
        return results;
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    },
  };
}

const WEB = "https://github.test";
const API = "https://api.github.test";
const BASE = "https://directory.test";

/** A GitHub that issues one token pair per code exchange or refresh, and records deletes. */
function fakeGithub() {
  let issued = 0;
  const live = new Set<string>();
  const deleted: string[] = [];
  const exchanges: URLSearchParams[] = [];
  let installations = 0;
  let clerkUser: unknown = null;
  let githubEmails: Array<{ email: string; verified: boolean; primary: boolean }> = [
    { email: "octo@example.com", verified: true, primary: true },
  ];
  let clerkUsersByEmail: unknown[] = [];
  let createdClerkUsers: Array<Record<string, unknown>> = [];
  let ticketCounter = 0;
  let onRefresh: (() => void) | null = null;
  let exchangeRetryAfterSec: number | null = null;
  const issue = () => {
    issued += 1;
    const access = `ghu_access_${issued}`;
    live.add(access);
    return { access_token: access, expires_in: 8 * 3600, refresh_token: `ghr_refresh_${issued}`, refresh_token_expires_in: 180 * 86400 };
  };
  const passThrough = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${WEB}/login/oauth/access_token`) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "refresh_token") onRefresh?.();
      else exchanges.push(form);
      if (exchangeRetryAfterSec !== null) return new Response("rate limited", { status: 429, headers: { "retry-after": String(exchangeRetryAfterSec) } });
      return Response.json(issue());
    }
    if (url === `${API}/user`) return Response.json({ id: 4242, login: "octo", name: "Octo Cat", created_at: "2020-01-01T00:00:00Z" });
    if (url === `${API}/user/emails`) return Response.json(githubEmails);
    if (url.startsWith(`${API}/user/installations`)) return Response.json({ total_count: installations, installations: [] });
    if (url.startsWith(`${API}/applications/`) && url.endsWith("/token") && init?.method === "POST") {
      return Response.json({ user: { id: 4242, login: "octo" } });
    }
    if (url.startsWith(`${API}/applications/`) && init?.method === "DELETE") {
      const token = (JSON.parse(String(init.body)) as { access_token: string }).access_token;
      deleted.push(token);
      live.delete(token);
      return new Response(null, { status: 204 });
    }
    if (url === "https://api.clerk.com/v1/sign_in_tokens" && init?.method === "POST") {
      ticketCounter += 1;
      const body = JSON.parse(String(init.body ?? "{}")) as { user_id?: string };
      return Response.json({ id: `st_${ticketCounter}`, token: `clerk_ticket_${body.user_id}_${ticketCounter}` });
    }
    if (url === "https://api.clerk.com/v1/users" && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      createdClerkUsers.push(body);
      return Response.json({ id: `user_new_${createdClerkUsers.length}` });
    }
    if (url.startsWith("https://api.clerk.com/v1/users?")) {
      return Response.json(clerkUsersByEmail);
    }
    if (clerkUser && url.startsWith("https://api.clerk.com/v1/users/")) return Response.json(clerkUser);
    if (url.startsWith(WEB) || url.startsWith(API)) return new Response("unexpected", { status: 500 });
    return passThrough(input, init);
  });
  return {
    spy,
    deleted,
    exchanges,
    /** GitHub answers every code exchange with a 429 and this `retry-after`; null lets them through. */
    limitExchanges: (retryAfterSec: number | null) => {
      exchangeRetryAfterSec = retryAfterSec;
    },
    setInstallations: (count: number) => {
      installations = count;
    },
    setClerkUser: (user: unknown) => {
      clerkUser = user;
    },
    setGithubEmails: (emails: Array<{ email: string; verified: boolean; primary: boolean }>) => {
      githubEmails = emails;
    },
    setClerkUsersByEmail: (users: unknown[]) => {
      clerkUsersByEmail = users;
    },
    createdClerkUsers,
    lastAccess: () => `ghu_access_${issued}`,
    isLive: (token: string) => live.has(token),
    onNextRefresh: (fn: () => void) => {
      onRefresh = () => {
        onRefresh = null;
        fn();
      };
    },
  };
}

type Db = ReturnType<typeof sqliteD1>;

describe("GitHub App sign-in", () => {
  let db: Db;
  let env: GithubAppEnv;
  let github: ReturnType<typeof fakeGithub>;
  const userId = "user_gh";

  beforeEach(() => {
    db = sqliteD1();
    github = fakeGithub();
    env = {
      DB: db,
      CLERK_JWKS_URL: jwksEndpoint(),
      CLERK_ISSUER: ISSUER,
      CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
      GITHUB_APP_CLIENT_ID: "Iv23test",
      GITHUB_APP_CLIENT_SECRET: "test-client-secret",
      GITHUB_APP_TOKEN_KEY: Buffer.alloc(32, 7).toString("base64"),
      GITHUB_WEB_BASE_URL: WEB,
      GITHUB_API_BASE_URL: API,
      GITHUB_APP_INSTALL_CALLBACK_ORIGIN: BASE,
    } as unknown as GithubAppEnv;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const bearer = () => mintToken({ sub: userId, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID });
  const grantLogin = () => (db.raw.prepare("select github_login from github_app_grants where user_id = ?").get(userId) as { github_login: string } | undefined)?.github_login ?? null;
  const call = async (method: string, path: string, body?: unknown) =>
    handleGithubAppRequest(new Request(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${await bearer()}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  const confirmForm = (fields: Record<string, string>) =>
    handleGithubAppRequest(new Request(`${BASE}/github/app/callback`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "null" },
      body: new URLSearchParams(fields).toString(),
    }), env);

  /** Starts a sign-in and follows GitHub's redirect back to the callback: the confirm page. */
  async function toConfirmPage() {
    const started = await call("POST", "/github/app/sign-in", { client: "desktop" });
    expect(started.status, "sign-in started").toBe(201);
    const { signInId, authorizeUrl } = await started.json() as { signInId: string; authorizeUrl: string };
    const state = new URL(authorizeUrl).searchParams.get("state");
    const page = await handleGithubAppRequest(new Request(`${BASE}/github/app/callback?code=one-time-code&state=${encodeURIComponent(state ?? "")}`), env);
    const html = await page.text();
    const field = (name: string) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? "";
    return { signInId, status: page.status, html, confirm: field("confirm"), heldToken: github.lastAccess() };
  }

  it("saves the grant only after this browser confirms with the page's one-time value", async () => {
    const page = await toConfirmPage();
    expect(page.status).toBe(200);
    expect(page.html).toContain("@octo");
    expect(page.confirm.length).toBeGreaterThanOrEqual(20);
    // GitHub came back, but nothing is connected yet: a forwarded link stops here.
    expect(grantLogin()).toBeNull();

    const wrong = await confirmForm({ signIn: page.signInId, confirm: "x".repeat(43), choice: "connect" });
    expect(await wrong.text()).not.toContain("GitHub is connected");
    expect(grantLogin()).toBeNull();

    const connected = await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    expect(connected.status).toBe(200);
    expect(await connected.text()).toContain("GitHub is connected");
    expect(grantLogin()).toBe("octo");
    expect(github.isLive(page.heldToken)).toBe(true);

    const replay = await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    expect(await replay.text()).not.toContain("GitHub is connected");
    const read = await call("GET", `/github/app/sign-in/${page.signInId}`);
    expect(await read.json()).toMatchObject({ status: "done", resultCode: "ok" });
  });

  it("pickAccount forces oauth_reauth with prompt=select_account and surfaces a free-plan conflict note only for Free accounts", async () => {
    Object.assign(env, { GITHUB_APP_INSTALL_URL: `${WEB}/apps/daex-test/installations/new` });
    const started = await call("POST", "/github/app/sign-in", { client: "desktop", mode: "auto", pickAccount: true });
    expect(started.status).toBe(201);
    const { authorizeUrl, connectMode } = await started.json() as { authorizeUrl: string; connectMode: string };
    const parsed = new URL(authorizeUrl);
    expect(connectMode).toBe("oauth_reauth");
    expect(parsed.pathname).toBe("/login/oauth/authorize");
    expect(parsed.searchParams.get("prompt")).toBe("select_account");

    // Another DAEX user already claimed GitHub id 4242 on the free plan.
    db.raw.prepare("insert into cloud_free_github_claims (github_user_id, user_id, claimed_at) values (?, ?, ?)")
      .run(4242, "user_other", Date.now());
    const page = await toConfirmPage();
    const connected = await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    expect(connected.status).toBe(200);
    const freeHtml = await connected.text();
    expect(freeHtml).toContain("already unlocked a free plan on another DAEX account");

    // Card-unlocked Free account gets the credits-only note (Free Models are already unlocked).
    const now = Date.now();
    db.raw.prepare("insert into cloud_accounts (user_id, plan, free_card_unlocked_at, included_milli, used_milli, period_start, period_end, created_at, updated_at) values (?, 'free', ?, 0, 0, ?, ?, ?, ?)")
      .run(userId, now, now, now + 86_400_000, now, now);
    const cardPage = await toConfirmPage();
    const cardConnected = await confirmForm({ signIn: cardPage.signInId, confirm: cardPage.confirm, choice: "connect" });
    expect(cardConnected.status).toBe(200);
    const cardHtml = await cardConnected.text();
    expect(cardHtml).toContain("won&#39;t unlock free cloud credits here");
    expect(cardHtml).not.toContain("DAEX Free Models");

    // Paid account connecting the same GitHub does not get the Free-plan hold note.
    db.raw.prepare("update cloud_accounts set plan = 'paid', paid_plan = 'pro', included_milli = 2000000 where user_id = ?")
      .run(userId);
    const paidPage = await toConfirmPage();
    const paidConnected = await confirmForm({ signIn: paidPage.signInId, confirm: paidPage.confirm, choice: "connect" });
    expect(paidConnected.status).toBe(200);
    expect(await paidConnected.text()).not.toContain("already unlocked a free plan on another DAEX account");
  });

  // GitHub answers as user 4242. The page protects an account from a forwarded link, so it may go only when
  // Clerk already verified that very GitHub user for this account.
  it.each([
    { label: "Clerk's verified GitHub id for the account: saved at once", externalId: "4242", status: "verified", connectedTo: null, asks: false },
    { label: "another verified GitHub id: the page asks", externalId: "777", status: "verified", connectedTo: null, asks: true },
    { label: "an unverified GitHub with the same id: the page asks", externalId: "4242", status: "unverified", connectedTo: null, asks: true },
    { label: "no GitHub in Clerk: the page asks", externalId: null, status: "", connectedTo: null, asks: true },
    { label: "a matching id that would replace another connected GitHub: the page asks", externalId: "4242", status: "verified", connectedTo: 555, asks: true },
  ])("the confirm page and Clerk: $label", async ({ externalId, status, connectedTo, asks }) => {
    Object.assign(env, { CLERK_SECRET_KEY: "sk_test" });
    github.setClerkUser({
      id: userId,
      email_addresses: [],
      external_accounts: externalId ? [{ provider: "oauth_github", provider_user_id: externalId, username: "octo", verification: { status } }] : [],
    });
    if (connectedTo != null) {
      db.raw.prepare("insert into github_app_grants (user_id, github_user_id, github_login, access_token_sealed, access_token_sha256, access_expires_at, origin, state, generation, created_at, updated_at) values (?, ?, 'work-octo', 'x', 'x', 1, 'web_flow', 'needs_reauth', 1, ?, ?)")
        .run(userId, connectedTo, Date.now(), Date.now());
    }
    const before = grantLogin();
    const page = await toConfirmPage();
    const read = await (await call("GET", `/github/app/sign-in/${page.signInId}`)).json() as { status: string };
    expect([page.confirm !== "", grantLogin(), read.status]).toEqual(asks ? [true, before, "pending"] : [false, "octo", "done"]);
    if (asks) return;
    expect(github.isLive(page.heldToken)).toBe(true);
    expect(db.raw.prepare("select tokens_sealed from github_app_sign_ins where id = ?").get(page.signInId)).toEqual({ tokens_sealed: null });
  });

  it.each([
    { label: "Cancel", choice: "cancel", late: false, readStatus: "failed" },
    { label: "a Connect after the link ran out", choice: "connect", late: true, readStatus: "expired" },
  ])("$label deletes the held token at GitHub and saves no grant", async ({ choice, late, readStatus }) => {
    const page = await toConfirmPage();
    if (late) {
      db.raw.prepare("update github_app_sign_ins set expires_at = ? where id = ?").run(Date.now() - 1000, page.signInId);
      const before = await call("GET", `/github/app/sign-in/${page.signInId}`);
      expect((await before.json() as { status: string }).status).toBe("expired");
    }
    const answer = await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice });
    expect(await answer.text()).not.toContain("GitHub is connected");
    expect(grantLogin()).toBeNull();
    expect(github.deleted).toContain(page.heldToken);
    const read = await call("GET", `/github/app/sign-in/${page.signInId}`);
    expect((await read.json() as { status: string }).status).toBe(readStatus);
  });

  it("the hourly cron ends an unanswered confirm and deletes its token at GitHub, retrying a sweep that failed", async () => {
    const page = await toConfirmPage();
    db.raw.prepare("update github_app_sign_ins set expires_at = ? where id = ?").run(Date.now() - 1000, page.signInId);
    const tick = new Date();
    tick.setUTCHours(tick.getUTCHours() === 3 ? 4 : tick.getUTCHours(), 17, 0, 0);
    // The first sweep claims the confirm, then its grant read fails.
    db.faults.push({ when: "before", match: (sql) => sql.includes("from github_app_grants") });
    await runGithubAppCron(env, tick.getTime());
    expect(github.deleted).not.toContain(page.heldToken);
    const claimed = db.raw.prepare("select status, tokens_sealed from github_app_sign_ins where id = ?").get(page.signInId) as { status: string; tokens_sealed: string | null };
    expect(claimed.status).toBe("expired");
    expect(claimed.tokens_sealed, "kept for the next sweep").not.toBeNull();

    await runGithubAppCron(env, tick.getTime());

    expect(github.deleted).toContain(page.heldToken);
    const row = db.raw.prepare("select status, tokens_sealed from github_app_sign_ins where id = ?").get(page.signInId) as { status: string; tokens_sealed: string | null };
    expect(row).toMatchObject({ status: "expired", tokens_sealed: null });
    const after = await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    expect(await after.text()).not.toContain("GitHub is connected");
    expect(grantLogin()).toBeNull();
  });

  it("an adoption retry with the token the account already holds answers adopted, so the machine drops its copy", async () => {
    const machineSignIn = {
      accessToken: "ghu_device_flow_access_0001",
      refreshToken: "ghr_device_flow_refresh_0001",
      expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
      refreshTokenExpiresAt: new Date(Date.now() + 180 * 86_400_000).toISOString(),
    };
    const first = await call("POST", "/github/app/adopt", machineSignIn);
    expect(first.status).toBe(201);
    expect(grantLogin()).toBe("octo");
    // The first answer was lost; the machine sends the same record again.
    const retry = await call("POST", "/github/app/adopt", machineSignIn);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ adopted: true, githubLogin: "octo" });
    // Another machine's different sign-in is still refused.
    const other = await call("POST", "/github/app/adopt", { ...machineSignIn, accessToken: "ghu_device_flow_access_0002" });
    expect(other.status).toBe(409);
  });

  it.each([
    ["the first answer", 1],
    ["every retry's answer", 3],
  ])("a renewal whose save committed but lost %s keeps and serves the saved token", async (_label, lost) => {
    const page = await toConfirmPage();
    await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    db.raw.prepare("update github_app_grants set access_expires_at = ? where user_id = ?").run(Date.now() - 60_000, userId);
    for (let i = 0; i < lost; i += 1) {
      db.faults.push({ when: "after", match: (sql) => sql.includes("update github_app_grants set") && sql.includes("access_token_sealed = ?") });
    }

    const answer = await call("POST", "/github/app/token", {});
    const renewedToken = github.lastAccess();
    expect(renewedToken).not.toBe(page.heldToken);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ accessToken: renewedToken });
    expect(github.deleted).not.toContain(renewedToken);
    expect(github.isLive(renewedToken)).toBe(true);
  });

  it("the cron keeps the token of a confirm whose grant was saved but whose last write failed", async () => {
    const page = await toConfirmPage();
    db.faults.push({ when: "before", match: (sql) => sql.includes("set status = 'done', result_code = 'ok', tokens_sealed = null") });
    await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" }).catch(() => undefined);
    expect(grantLogin(), "the grant was saved").toBe("octo");
    const stuck = db.raw.prepare("select status, tokens_sealed from github_app_sign_ins where id = ?").get(page.signInId) as { status: string; tokens_sealed: string | null };
    expect(stuck.status).toBe("exchanging");
    expect(stuck.tokens_sealed).not.toBeNull();
    db.raw.prepare("update github_app_sign_ins set expires_at = ? where id = ?").run(Date.now() - 11 * 60_000, page.signInId);

    const tick = new Date();
    tick.setUTCHours(tick.getUTCHours() === 3 ? 4 : tick.getUTCHours(), 17, 0, 0);
    await runGithubAppCron(env, tick.getTime());

    expect(github.deleted).not.toContain(page.heldToken);
    expect(grantLogin()).toBe("octo");
    const read = await call("GET", `/github/app/sign-in/${page.signInId}`);
    expect(await read.json()).toMatchObject({ status: "done", resultCode: "ok" });
  });

  it.each([
    ["the renewal is saved", 0],
    ["every save attempt fails", 8],
  ])("a renewal whose grant was disconnected meanwhile deletes its new token and serves nothing (%s)", async (_label, failedSaves) => {
    const page = await toConfirmPage();
    await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    expect(grantLogin(), "connected").toBe("octo");
    // The access token is spent, so the next token request renews it. While
    // GitHub answers that refresh, the person disconnects on another computer.
    db.raw.prepare("update github_app_grants set access_expires_at = ? where user_id = ?").run(Date.now() - 60_000, userId);
    github.onNextRefresh(() => {
      db.raw.prepare("delete from github_app_grants where user_id = ?").run(userId);
    });
    for (let index = 0; index < failedSaves; index += 1) {
      db.faults.push({ when: "before", match: (sql) => sql.includes("update github_app_grants set") && sql.includes("access_token_sealed = ?") });
    }

    const answer = await call("POST", "/github/app/token", {});
    const renewedToken = github.lastAccess();
    expect(renewedToken).not.toBe(page.heldToken);
    expect(answer.status).toBe(404);
    expect(JSON.stringify(await answer.json())).not.toContain(renewedToken);
    expect(github.deleted).toContain(renewedToken);
  });

  it("a disconnect while a renewal changes the row deletes the renewed token at GitHub", async () => {
    const page = await toConfirmPage();
    await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
    const before = db.raw.prepare("select * from github_app_grants where user_id = ?").get(userId) as Record<string, unknown>;
    db.raw.prepare("update github_app_grants set access_expires_at = ? where user_id = ?").run(Date.now() - 60_000, userId);
    expect((await call("POST", "/github/app/token", {})).status, "renewed").toBe(200);
    const renewedToken = github.lastAccess();
    const renewed = db.raw.prepare("select * from github_app_grants where user_id = ?").get(userId) as Record<string, unknown>;
    const put = (row: Record<string, unknown>) => {
      const columns = Object.keys(row);
      db.raw.prepare("delete from github_app_grants where user_id = ?").run(userId);
      db.raw.prepare(`insert into github_app_grants (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`).run(...columns.map((name) => row[name] as never));
    };
    // The disconnect reads the older row; the renewal saves the newer one just
    // before the disconnect's delete runs.
    put(before);
    db.faults.push({ when: "before", match: (sql) => sql.startsWith("delete from github_app_grants"), act: () => put(renewed) });

    const answer = await call("DELETE", "/github/app/grant");
    expect(answer.status).toBe(200);
    expect(grantLogin()).toBeNull();
    expect(github.deleted).toContain(renewedToken);
  });

  describe("GitHub's one-screen Install & Authorize", () => {
    const callback = (query: Record<string, string>) =>
      handleGithubAppRequest(new Request(`${BASE}/github/app/callback?${new URLSearchParams(query).toString()}`), env);
    const start = async (body: Record<string, unknown>) => {
      const answer = await call("POST", "/github/app/sign-in", body);
      expect(answer.status, "sign-in started").toBe(201);
      const started = await answer.json() as { signInId: string; authorizeUrl: string; connectMode: string };
      return { ...started, url: new URL(started.authorizeUrl) };
    };
    const connect = async () => {
      const page = await toConfirmPage();
      await confirmForm({ signIn: page.signInId, confirm: page.confirm, choice: "connect" });
      expect(grantLogin()).toBe("octo");
    };

    it("a first connect opens the install page with only the state, and exchanges its code with no PKCE verifier or redirect", async () => {
      const started = await start({ client: "desktop", mode: "auto" });
      expect(started.connectMode).toBe("install_and_auth");
      expect(`${started.url.origin}${started.url.pathname}`).toBe(`${WEB}/apps/daex-for-github/installations/new`);
      expect([...started.url.searchParams.keys()]).toEqual(["state"]);

      const state = started.url.searchParams.get("state") ?? "";
      const page = await callback({ code: "install-code", installation_id: "99", setup_action: "install", state });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("@octo");
      const exchange = github.exchanges.at(-1);
      expect(exchange?.get("code")).toBe("install-code");
      expect(exchange?.has("code_verifier")).toBe(false);
      expect(exchange?.has("redirect_uri")).toBe(false);
      const read = await call("GET", `/github/app/sign-in/${started.signInId}`);
      expect(await read.json()).toMatchObject({ status: "pending", setupAction: "install", connectMode: "install_and_auth" });
    });

    it("authorize mode keeps the PKCE sign-in and sends the verifier that matches its challenge", async () => {
      const started = await start({ client: "desktop", mode: "authorize" });
      expect(started.connectMode).toBe("oauth_reauth");
      expect(started.url.pathname).toBe("/login/oauth/authorize");
      const challenge = started.url.searchParams.get("code_challenge");
      expect(started.url.searchParams.get("code_challenge_method")).toBe("S256");
      await callback({ code: "auth-code", state: started.url.searchParams.get("state") ?? "" });
      const verifier = github.exchanges.at(-1)?.get("code_verifier") ?? "";
      const digest = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
      expect(digest).toBe(challenge);
      expect(github.exchanges.at(-1)?.get("redirect_uri")).toBe(`${BASE}/github/app/callback`);
    });

    it.each([
      ["an active grant that reaches an installation signs in again", 1, "oauth_reauth"],
      ["an active grant that reaches no installation installs", 0, "install_and_auth"],
    ])("auto: %s", async (_label, installs, mode) => {
      await connect();
      github.setInstallations(installs);
      expect((await start({ client: "desktop", mode: "auto" })).connectMode).toBe(mode);
    });

    it("a client from before the install flow (no mode), or a Worker with no install callback, only signs in", async () => {
      expect((await start({ client: "desktop" })).connectMode).toBe("oauth_reauth");
      env.GITHUB_APP_INSTALL_CALLBACK_ORIGIN = undefined;
      for (const mode of ["auto", "install"]) {
        const started = await start({ client: "desktop", mode });
        expect(started.connectMode).toBe("oauth_reauth");
        expect(started.url.pathname).toBe("/login/oauth/authorize");
      }
    });

    it("an install started on another hostname of this Worker expects GitHub at the App's first callback URL", async () => {
      env.GITHUB_APP_INSTALL_CALLBACK_ORIGIN = "https://first-callback.test";
      const started = await start({ client: "desktop", mode: "install" });
      const state = started.url.searchParams.get("state") ?? "";
      // GitHub returns to the first callback URL, not the hostname the client called.
      const page = await handleGithubAppRequest(new Request(`https://first-callback.test/github/app/callback?code=c&setup_action=install&state=${encodeURIComponent(state)}`), env);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("@octo");
    });

    it("an organization approval request with no code connects nothing and tells the phone and the web", async () => {
      const phone = await start({ client: "ios", mode: "auto" });
      const back = await callback({ setup_action: "request", state: phone.url.searchParams.get("state") ?? "" });
      expect(back.status).toBe(302);
      expect(back.headers.get("location")).toBe(`ade://github/connected?signIn=${phone.signInId}&status=requested&setup=request`);
      expect(github.exchanges).toHaveLength(0);
      expect(grantLogin()).toBeNull();
      const read = await call("GET", `/github/app/sign-in/${phone.signInId}`);
      expect(await read.json()).toMatchObject({ status: "failed", resultCode: "requested", setupAction: "request" });

      env.WEB_CLIENT_ORIGIN = "https://app.daex.test";
      const web = await start({ client: "web", mode: "auto", returnTo: "https://app.daex.test/?status=stale&setup=stale" });
      const webBack = await callback({ setup_action: "request", state: web.url.searchParams.get("state") ?? "" });
      const location = new URL(webBack.headers.get("location") ?? "");
      expect(location.origin).toBe("https://app.daex.test");
      expect(location.searchParams.getAll("status")).toEqual(["requested"]);
      expect(location.searchParams.getAll("setup")).toEqual(["request"]);
      expect(location.searchParams.get("githubSignIn")).toBe(web.signInId);
    });

    it("a confirmed install returns the phone with ok and GitHub's setup action", async () => {
      const phone = await start({ client: "ios", mode: "auto" });
      const page = await callback({ code: "install-code", installation_id: "7", setup_action: "install", state: phone.url.searchParams.get("state") ?? "" });
      const html = await page.text();
      const confirm = html.match(/name="confirm" value="([^"]*)"/)?.[1] ?? "";
      const done = await confirmForm({ signIn: phone.signInId, confirm, choice: "connect" });
      expect(done.status).toBe(303);
      expect(done.headers.get("location")).toBe(`ade://github/connected?signIn=${phone.signInId}&status=ok&setup=install`);
      expect(grantLogin()).toBe("octo");
    });

    it("an install DAEX did not start shows the installed page and never exchanges its code", async () => {
      const queries: Array<Record<string, string>> = [
        { code: "stray-code", installation_id: "5", setup_action: "install" },
        { code: "stray-code", installation_id: "5", setup_action: "update", state: "not-a-state-we-made" },
      ];
      for (const query of queries) {
        const page = await callback(query);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain("installed");
      }
      expect(github.exchanges).toHaveLength(0);
      // Without a setup action an unknown state is still a broken link.
      expect((await callback({ code: "stray-code", state: "not-a-state-we-made" })).status).toBe(400);
    });

    it("GitHub too busy to exchange the code: the same address finishes the sign-in later, and only once", async () => {
      const started = await start({ client: "desktop", mode: "auto" });
      const back = { code: "install-code", setup_action: "install", state: started.url.searchParams.get("state") ?? "" };
      github.limitExchanges(42);
      const busy = await callback(back);
      expect([busy.status, busy.headers.get("retry-after")]).toEqual([503, "42"]);
      const html = await busy.text();
      expect(html).toContain("42 seconds");
      // The page's button loads its own address: neither secret is written into the page.
      expect([html.includes(back.code), html.includes(back.state)]).toEqual([false, false]);
      expect(await (await call("GET", `/github/app/sign-in/${started.signInId}`)).json()).toMatchObject({ status: "pending" });

      github.limitExchanges(null);
      const page = await callback(back);
      expect(page.status).toBe(200);
      expect(github.exchanges.map((form) => form.get("code"))).toEqual(["install-code", "install-code"]);
      expect((await callback(back)).status).toBe(410);
      const confirm = (await page.text()).match(/name="confirm" value="([^"]*)"/)?.[1] ?? "";
      expect((await confirmForm({ signIn: started.signInId, confirm, choice: "connect" })).status).toBe(200);
      expect(grantLogin()).toBe("octo");
    });

    it("the install state is single-use like the sign-in's", async () => {
      const started = await start({ client: "desktop", mode: "auto" });
      const state = started.url.searchParams.get("state") ?? "";
      await callback({ code: "install-code", setup_action: "install", state });
      const again = await callback({ code: "install-code-2", setup_action: "install", state });
      expect(again.status).toBe(410);
      expect(github.exchanges).toHaveLength(1);
    });

    it("setup_action=update without code continues on the same signInId via PKCE OAuth without looping", async () => {
      const started = await start({ client: "desktop", mode: "auto" });
      expect(started.connectMode).toBe("install_and_auth");
      const firstState = started.url.searchParams.get("state") ?? "";

      // GitHub's Update/Save button redirects with installation_id & setup_action=update and omits code.
      const hop = await callback({ installation_id: "42", setup_action: "update", state: firstState });
      expect(hop.status).toBe(302);
      const nextUrl = new URL(hop.headers.get("location") ?? "");
      expect(`${nextUrl.origin}${nextUrl.pathname}`).toBe(`${WEB}/login/oauth/authorize`);
      expect(nextUrl.searchParams.get("redirect_uri")).toBe(`${BASE}/github/app/callback`);
      expect(nextUrl.searchParams.get("code_challenge_method")).toBe("S256");
      const nextState = nextUrl.searchParams.get("state") ?? "";
      expect(nextState).not.toBe("");
      expect(nextState).not.toBe(firstState);
      expect(github.exchanges).toHaveLength(0);

      // The polling client keeps seeing pending on the same signInId, and the old state cannot be replayed.
      const midRead = await call("GET", `/github/app/sign-in/${started.signInId}`);
      expect(await midRead.json()).toMatchObject({ status: "pending", connectMode: "oauth_reauth", setupAction: "update" });
      expect((await callback({ installation_id: "42", setup_action: "update", state: firstState })).status).toBe(200);

      // Completing the PKCE OAuth callback exchanges with code_verifier + redirect_uri and preserves setupAction=update.
      const page = await callback({ code: "reauth-code", state: nextState });
      expect(page.status).toBe(200);
      expect(github.exchanges).toHaveLength(1);
      expect(github.exchanges[0]?.get("code_verifier")).toBeTruthy();
      expect(github.exchanges[0]?.get("redirect_uri")).toBe(`${BASE}/github/app/callback`);
      const html = await page.text();
      const confirm = html.match(/name="confirm" value="([^"]*)"/)?.[1] ?? "";
      const done = await confirmForm({ signIn: started.signInId, confirm, choice: "connect" });
      expect(done.status).toBe(200);
      expect(grantLogin()).toBe("octo");
      const finalRead = await call("GET", `/github/app/sign-in/${started.signInId}`);
      expect(await finalRead.json()).toMatchObject({ status: "done", resultCode: "ok", setupAction: "update" });

      // Never loops: a second missing-code setup_action=update once in oauth_reauth fails cleanly.
      const startedLoop = await start({ client: "desktop", mode: "install" });
      const loopHop = await callback({ installation_id: "42", setup_action: "update", state: startedLoop.url.searchParams.get("state") ?? "" });
      expect(loopHop.status).toBe(302);
      const loopNextState = new URL(loopHop.headers.get("location") ?? "").searchParams.get("state") ?? "";
      const loopStop = await callback({ installation_id: "42", setup_action: "update", state: loopNextState });
      expect(loopStop.status).toBe(500);
      expect(await (await call("GET", `/github/app/sign-in/${startedLoop.signInId}`)).json()).toMatchObject({ status: "failed", resultCode: "error" });
    });
  });

  describe("One-step GitHub account auth", () => {
    beforeEach(() => {
      env.GITHUB_APP_INSTALL_CALLBACK_ORIGIN = BASE;
      env.CLERK_SECRET_KEY = "sk_test_clerk";
      env.WEB_CLIENT_ORIGIN = "https://app.daex.test";
      Object.assign(env, { CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") });
    });

    async function startAuth(body: Record<string, unknown>) {
      const res = await handleGithubAppRequest(new Request(`${BASE}/github/app/auth/start`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify(body),
      }), env);
      expect(res.status).toBe(201);
      const data = await res.json() as { signInId: string; authorizeUrl: string; redeemSecret: string; connectMode: string };
      return { ...data, url: new URL(data.authorizeUrl) };
    }

    async function redeemAuth(signInId: string, redeemSecret: string, callbackCode?: string) {
      return handleGithubAppRequest(new Request(`${BASE}/github/app/auth/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ signInId, redeemSecret, ...(callbackCode !== undefined ? { callbackCode } : {}) }),
      }), env);
    }

    async function authCallback(params: Record<string, string>) {
      const qs = new URLSearchParams(params).toString();
      return handleGithubAppRequest(new Request(`${BASE}/github/app/callback?${qs}`), env);
    }

    it("rejects clients without a verified callback target, proves both redeemSecret and callbackCode before touching Clerk/grants, and hands out a single-use ticket", async () => {
      // Unverified targets (desktop, cli, web without trusted returnTo) are refused at start.
      for (const badBody of [{ client: "desktop" }, { client: "cli" }, { client: "web" }]) {
        const res = await handleGithubAppRequest(new Request(`${BASE}/github/app/auth/start`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
          body: JSON.stringify(badBody),
        }), env);
        expect(res.status).toBe(400);
      }

      const adClick = encodeGravityAttribution({ click: { grclid: "3f2b8c1e-5d4a-4b7e-9c1f-2a6d8e0b7c45" }, capturedAt: Date.now() - 60_000 });
      const started = await startAuth({
        client: "web",
        returnTo: "https://app.daex.test/",
        signupOrigin: { surface: "web_client", source: "direct", gravity: adClick, gravityMeasure: true },
      });
      expect(started.connectMode).toBe("install_and_auth");
      expect(`${started.url.origin}${started.url.pathname}`).toBe(`${WEB}/apps/daex-for-github/installations/new`);
      const state = started.url.searchParams.get("state") ?? "";

      const cb = await authCallback({ code: "new-user-code", installation_id: "99", setup_action: "install", state });
      expect(cb.status).toBe(302);
      const back = new URL(cb.headers.get("location") ?? "");
      expect(back.origin).toBe("https://app.daex.test");
      expect(back.searchParams.get("githubAuth")).toBe(started.signInId);
      expect(back.searchParams.get("status")).toBe("ok");
      const callbackCode = back.searchParams.get("code") ?? "";
      expect(callbackCode.length).toBeGreaterThanOrEqual(32);
      // Ticket is never placed in URL query strings, and callback NEVER creates Clerk users or grants before redeem.
      expect(back.searchParams.get("ticket")).toBeNull();
      expect(github.createdClerkUsers).toHaveLength(0);
      expect(db.raw.prepare("select count(*) as n from github_app_grants").get()).toEqual({ n: 0 });

      // Wrong redeemSecret, missing callbackCode, wrong callbackCode, and POST /callback confirm bypass are all refused.
      expect((await redeemAuth(started.signInId, "x".repeat(40), callbackCode)).status).toBe(403);
      expect((await redeemAuth(started.signInId, started.redeemSecret)).status).toBe(403);
      expect((await redeemAuth(started.signInId, started.redeemSecret, "y".repeat(40))).status).toBe(403);
      const bypass = await handleGithubAppRequest(new Request("https://account.test/github/app/callback", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ signIn: started.signInId, confirm: callbackCode, choice: "connect" }).toString(),
      }), env);
      expect(bypass.status).toBe(400);
      expect(github.createdClerkUsers).toHaveLength(0);
      expect(db.raw.prepare("select count(*) as n from github_app_grants").get()).toEqual({ n: 0 });

      // Right redeemSecret + callbackCode creates the Clerk account, saves the grant, and yields a single-use ticket.
      const redeemed = await redeemAuth(started.signInId, started.redeemSecret, callbackCode);
      expect(redeemed.status).toBe(200);
      expect(await redeemed.json()).toMatchObject({
        status: "done",
        resultCode: "ok",
        ticket: "clerk_ticket_user_new_1_1",
        githubLogin: "octo",
        isNewAccount: true,
        setupAction: "install",
      });
      expect(github.createdClerkUsers).toHaveLength(1);
      expect(github.createdClerkUsers[0]).toMatchObject({
        email_address: ["octo@example.com"],
        first_name: "Octo",
        last_name: "Cat",
        private_metadata: { daex_signup_method: "github" },
        unsafe_metadata: { daex_signup_surface: "web_client", daex_signup_source: "direct", daex_gr: adClick, daex_gm: "1" },
      });
      // Anyone can call `auth/start`: what is no fresh Gravity click never reaches Clerk.
      const staleClick = encodeGravityAttribution({ click: { grclid: "old" }, capturedAt: Date.now() - 31 * 24 * 60 * 60_000 });
      expect([staleClick, "<script>", { click: 1 }].map((gravity) => sanitizeSignupMeta({ gravity, gravityMeasure: "yes" }))).toEqual([null, null, null]);

      // Second redeem cannot reuse the ticket or secret.
      const again = await redeemAuth(started.signInId, started.redeemSecret, callbackCode);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ status: "expired", resultCode: null });

      // Grant is saved on the newly created Clerk user.
      const savedGrant = db.raw.prepare("select user_id, github_login from github_app_grants where user_id = ?").get("user_new_1") as { user_id: string; github_login: string } | undefined;
      expect(savedGrant).toEqual({ user_id: "user_new_1", github_login: "octo" });
    });

    it("auto-links an existing Clerk account when verified email matches, and refuses 2FA accounts without bypassing MFA", async () => {
      github.setClerkUsersByEmail([{
        id: "user_existing_google",
        email_addresses: [{ email_address: "octo@example.com", verification: { status: "verified" } }],
      }]);
      const started = await startAuth({ client: "ios", mode: "authorize" });
      expect(started.connectMode).toBe("oauth_reauth");
      expect(started.url.pathname).toBe("/login/oauth/authorize");
      const state = started.url.searchParams.get("state") ?? "";

      const cb = await authCallback({ code: "existing-user-code", state });
      expect(cb.status).toBe(302);
      const back = new URL(cb.headers.get("location") ?? "");
      expect(`${back.protocol}//${back.host}${back.pathname}`).toBe("ade://github/auth");
      expect(back.searchParams.get("signIn")).toBe(started.signInId);
      expect(back.searchParams.get("status")).toBe("ok");
      const callbackCode = back.searchParams.get("code") ?? "";
      expect(callbackCode.length).toBeGreaterThanOrEqual(32);

      const redeemed = await redeemAuth(started.signInId, started.redeemSecret, callbackCode);
      expect(await redeemed.json()).toMatchObject({
        status: "done",
        ticket: "clerk_ticket_user_existing_google_1",
        isNewAccount: false,
        githubLogin: "octo",
      });
      expect(github.createdClerkUsers).toHaveLength(0);
      // Only a new account's address is kept, for the sign-up burst alarm.
      expect(db.raw.prepare("select * from cloud_signup_ips").all()).toEqual([]);

      // Matched account with 2FA enabled must NEVER receive a 1-step ticket (must fall back to Clerk MFA).
      db.raw.prepare("delete from github_app_grants").run();
      github.setClerkUsersByEmail([{
        id: "user_mfa",
        two_factor_enabled: true,
        email_addresses: [{ email_address: "octo@example.com", verification: { status: "verified" } }],
      }]);
      const mfaStarted = await startAuth({ client: "ios", mode: "authorize" });
      const mfaCb = await authCallback({ code: "mfa-code", state: mfaStarted.url.searchParams.get("state") ?? "" });
      const mfaCode = new URL(mfaCb.headers.get("location") ?? "").searchParams.get("code") ?? "";
      const mfaRedeem = await redeemAuth(mfaStarted.signInId, mfaStarted.redeemSecret, mfaCode);
      expect(await mfaRedeem.json()).toMatchObject({ status: "failed", resultCode: "two_factor_required" });
      expect(github.deleted).toContain(github.lastAccess());
      expect(db.raw.prepare("select count(*) as n from github_app_grants where user_id = 'user_mfa'").get()).toEqual({ n: 0 });

      // Cross-account repo-only grant must NEVER allow that GitHub account to sign into the victim's DAEX account.
      db.raw.prepare(`
        insert into github_app_grants (user_id, github_user_id, github_login, access_token_sealed, access_token_sha256, access_expires_at, refresh_token_sealed, refresh_expires_at, state, generation, origin, created_at, updated_at)
        values ('user_victim', 4242, 'octo', 's', '0000000000000000000000000000000000000000000000000000000000000000', 1, 's', 1, 'active', 1, 'web_flow', 1, 9999999999999)
      `).run();
      github.setClerkUser({
        id: "user_victim",
        email_addresses: [{ email_address: "victim@example.com", verification: { status: "verified" } }],
        external_accounts: [],
      });
      github.setClerkUsersByEmail([]);
      const crossStarted = await startAuth({ client: "ios", mode: "authorize" });
      const crossCb = await authCallback({ code: "cross-code", state: crossStarted.url.searchParams.get("state") ?? "" });
      const crossCode = new URL(crossCb.headers.get("location") ?? "").searchParams.get("code") ?? "";
      const crossRedeem = await redeemAuth(crossStarted.signInId, crossStarted.redeemSecret, crossCode);
      const crossJson = await crossRedeem.json() as { status: string; ticket?: string; isNewAccount?: boolean };
      expect(crossJson.status).toBe("done");
      expect(crossJson.isNewAccount).toBe(true);
      expect(db.raw.prepare("select count(distinct ip_hash) as addresses, count(*) as accounts from cloud_signup_ips").get()).toEqual({ addresses: 1, accounts: 1 });
      expect(crossJson.ticket).not.toContain("user_victim");
    });

    it("reports a Clerk creation refusal without its body and discards the GitHub token", async () => {
      const started = await startAuth({ client: "web", returnTo: "https://app.daex.test/" });
      const cb = await authCallback({ code: "private-code", setup_action: "install", state: started.url.searchParams.get("state") ?? "" });
      const callbackCode = new URL(cb.headers.get("location")!).searchParams.get("code")!;
      const answer = github.spy.getMockImplementation()!;
      github.spy.mockImplementation(async (input, init) => {
        if (String(input) === "https://api.clerk.com/v1/users" && init?.method === "POST") {
          return Response.json({ errors: [{ code: "private-refusal" }] }, { status: 403 });
        }
        return answer(input, init);
      });
      sentry.mockClear();
      const redeemed = await redeemAuth(started.signInId, started.redeemSecret, callbackCode);
      expect(await redeemed.json()).toMatchObject({ status: "failed", resultCode: "error" });
      expect(github.deleted).toContain(github.lastAccess());
      expect(db.raw.prepare("select count(*) as n from github_app_grants").get()).toEqual({ n: 0 });
      expect(sentry.mock.calls).toMatchObject([["github_app.account_auth_failed: transient", {
        tags: { "github_app.clerk_create_status": "403" },
      }]]);
      expect(JSON.stringify(sentry.mock.calls)).not.toMatch(/private-|octo|ghu_access/);
    });

    it("refuses unverified GitHub emails at redeem and deletes the issued token", async () => {
      github.setGithubEmails([{ email: "unverified@example.com", verified: false, primary: true }]);
      const started = await startAuth({ client: "ios" });
      const state = started.url.searchParams.get("state") ?? "";

      const cb = await authCallback({ code: "unverified-code", setup_action: "install", state });
      expect(cb.status).toBe(302);
      const back = new URL(cb.headers.get("location") ?? "");
      const callbackCode = back.searchParams.get("code") ?? "";
      expect(callbackCode.length).toBeGreaterThanOrEqual(32);

      const redeemed = await redeemAuth(started.signInId, started.redeemSecret, callbackCode);
      expect(await redeemed.json()).toMatchObject({ status: "failed", resultCode: "no_verified_email" });
      expect(github.createdClerkUsers).toHaveLength(0);
      expect(github.deleted).toContain(github.lastAccess());
    });
  });
});
