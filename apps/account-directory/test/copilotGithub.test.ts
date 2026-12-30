import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COPILOT_GITHUB_PATHS, COPILOT_GITHUB_TOKEN_MARGIN_MS } from "../src/copilotGithub/contract";
import { handleCopilotGithubRequest, type CopilotGithubEnv } from "../src/copilotGithub/routes";
import { deleteCopilotGithubAccount, runCopilotGithubCron } from "../src/copilotGithub/grants";
import { handleGithubAppRequest, type GithubAppEnv } from "../src/githubApp/routes";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { openMigratedMemoryDb } from "./sqliteD1";

/**
 * Contract tests for DAEX's multi-account GitHub Copilot OAuth subsystem:
 * - Auto-upgrade from an existing `DAEX for GitHub` grant (all computers + DAEX Cloud)
 * - Disconnecting a reused `DAEX for GitHub` grant opts out without touching `github_app_grants`
 * - 1-click reuse re-enables the connected GitHub account
 * - Adding a second account via the dedicated `DAEX for Copilot` GitHub App
 * - Server-side `WhereScope` + `machines.kept_separate` enforcement on `/accounts` and `/token`
 * - 75-minute token refresh margin (satisfies Copilot SDK's 1-hour `tokenProvider` floor)
 * - Account erasure wipes Copilot grants, sign-ins, and preferences
 */

function sqliteD1() {
  const db = openMigratedMemoryDb();
  let failRefreshWrite = false;
  let afterGrantRead: (() => Promise<void>) | undefined;
  const statement = (sql: string, values: unknown[]) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async <T>() => {
      const snapshot = (db.prepare(sql).get(...values) ?? null) as T | null;
      if (afterGrantRead && sql.includes("from copilot_github_grants")) {
        const run = afterGrantRead;
        afterGrantRead = undefined;
        await run();
      }
      return snapshot;
    },
    all: async <T>() => ({ results: db.prepare(sql).all(...values) as T[], success: true, meta: {} }),
    run: async () => {
      if (failRefreshWrite && sql.includes("set access_token_sealed")) {
        failRefreshWrite = false;
        throw new Error("D1 temporarily unavailable");
      }
      const changes = Number(db.prepare(sql).run(...values).changes);
      return { success: true, meta: { changes } };
    },
  });
  return {
    raw: db,
    failNextRefreshWrite: () => { failRefreshWrite = true; },
    afterNextGrantRead: (run: () => Promise<void>) => { afterGrantRead = run; },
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

function createTestWorld() {
  const db = sqliteD1();
  const sealKey = Buffer.alloc(32, 7).toString("base64");
  const env: CopilotGithubEnv & GithubAppEnv = {
    DB: db as unknown as D1Database,
    CLERK_ISSUER: ISSUER,
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    GITHUB_APP_CLIENT_ID: "Iv23liGithubApp",
    GITHUB_APP_CLIENT_SECRET: "gh_app_secret",
    COPILOT_GITHUB_APP_CLIENT_ID: "Iv23liCopilotApp",
    COPILOT_GITHUB_APP_CLIENT_SECRET: "copilot_app_secret",
    GITHUB_APP_TOKEN_KEY: sealKey,
    GITHUB_WEB_BASE_URL: WEB,
    GITHUB_API_BASE_URL: API,
    GITHUB_APP_INSTALL_CALLBACK_ORIGIN: BASE,
    WEB_CLIENT_ORIGIN: "https://web.ade-app.dev",
  };

  let issued = 0;
  let currentUser: { id: number; login: string } = { id: 1001, login: "personal-octo" };
  let nextExpiresInSec = 8 * 3600;
  const revokedTokens: string[] = [];
  let tokenFailure: number | null = null;
  let userFailure = false;
  let onNextRotation: (() => Promise<void>) | undefined;

  const passThrough = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${WEB}/login/oauth/access_token`) {
      if (tokenFailure) return Response.json({ error: tokenFailure === 400 ? "bad_refresh_token" : "busy" }, { status: tokenFailure });
      const sequence = ++issued;
      if (onNextRotation) {
        const run = onNextRotation;
        onNextRotation = undefined;
        await run();
      }
      return Response.json({
        access_token: `ghu_tok_${sequence}`,
        expires_in: nextExpiresInSec,
        refresh_token: `ghr_ref_${sequence}`,
        refresh_token_expires_in: 180 * 86400,
      });
    }
    if (url === `${API}/user`) {
      if (userFailure) return new Response(null, { status: 503 });
      return Response.json({ id: currentUser.id, login: currentUser.login, name: currentUser.login, created_at: "2020-01-01T00:00:00Z" });
    }
    if (url === `${API}/user/emails`) {
      return Response.json([{ email: `${currentUser.login}@example.com`, verified: true, primary: true }]);
    }
    if (url.startsWith(`${API}/user/installations`)) {
      return Response.json({ total_count: 0, installations: [] });
    }
    if (url.startsWith(`${API}/applications/`) && init?.method === "POST") {
      return new Response(null, { status: 404 });
    }
    if (url.startsWith(`${API}/applications/`) && init?.method === "DELETE") {
      const body = JSON.parse(String(init.body ?? "{}")) as { access_token?: string };
      if (body.access_token) revokedTokens.push(body.access_token);
      return new Response(null, { status: 204 });
    }
    return passThrough(input, init);
  });

  const authHeader = async (userId = "user_1") => ({
    Authorization: `Bearer ${await mintToken({ sub: userId, audience: OAUTH_CLIENT_ID, azp: OAUTH_CLIENT_ID })}`,
  });

  const callCopilot = async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
    userId = "user_1",
    machineKey?: string,
  ) => {
    const headers: Record<string, string> = { ...(await authHeader(userId)) };
    if (machineKey) headers["x-ade-machine-key"] = machineKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await handleCopilotGithubRequest(
      new Request(`${BASE}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );
    const text = await res!.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* HTML */ }
    return { status: res!.status, body: parsed, headers: res!.headers };
  };

  const connectGithubApp = async (userId = "user_1", user: { id: number; login: string }) => {
    currentUser = user;
    const headers = await authHeader(userId);
    const startRes = await handleGithubAppRequest(
      new Request(`${BASE}/github/app/sign-in`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ client: "desktop" }),
      }),
      env,
    );
    const started = (await startRes!.json()) as { signInId: string; authorizeUrl: string };
    const state = new URL(started.authorizeUrl).searchParams.get("state")!;
    const cbRes = await handleGithubAppRequest(
      new Request(`${BASE}/github/app/callback?code=gh_code_1&state=${encodeURIComponent(state)}`),
      env,
    );
    const html = await cbRes!.text();
    const confirmMatch = /name="confirm"\s+value="([^"]+)"/.exec(html);
    if (confirmMatch) {
      await handleGithubAppRequest(
        new Request(`${BASE}/github/app/callback`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", origin: "null" },
          body: new URLSearchParams({ signIn: started.signInId, confirm: confirmMatch[1]!, choice: "connect" }).toString(),
        }),
        env,
      );
    }
  };

  const beginCopilot = async (userId: string, user: { id: number; login: string }, client = "desktop") => {
    currentUser = user;
    const start = await callCopilot("POST", COPILOT_GITHUB_PATHS.signIn, { client }, userId);
    expect(start.status).toBe(200);
    const { signInId, authorizeUrl } = start.body as { signInId: string; authorizeUrl: string };
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const cb = await handleCopilotGithubRequest(
      new Request(`${BASE}${COPILOT_GITHUB_PATHS.callback}?code=cp_code_1&state=${encodeURIComponent(state)}`),
      env,
    );
    expect(cb.status).toBe(userFailure ? 500 : 200);
    const html = await cb!.text();
    const confirmMatch = /name="confirm"\s+value="([^"]+)"/.exec(html);
    const post = (choice = "connect") => handleCopilotGithubRequest(
      new Request(`${BASE}${COPILOT_GITHUB_PATHS.callback}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", origin: "null" },
        body: new URLSearchParams({ signIn: signInId, confirm: confirmMatch![1]!, choice }).toString(),
      }),
      env,
    );
    return { signInId, post, confirm: confirmMatch?.[1] };
  };

  const connectCopilotApp = async (userId = "user_1", user: { id: number; login: string }) => {
    const { signInId, post } = await beginCopilot(userId, user);
    expect((await post()).status).toBe(200);
    const read = await callCopilot("GET", `${COPILOT_GITHUB_PATHS.signIn}/${signInId}`, undefined, userId);
    expect(read.body).toMatchObject({ status: "done", githubLogin: user.login, githubUserId: user.id });
    return signInId;
  };

  return {
    db,
    env,
    fetchSpy,
    revokedTokens,
    beginCopilot,
    duringNextRotation: (run: () => Promise<void>) => { onNextRotation = run; },
    failTokens: (status: number) => { tokenFailure = status; },
    failUser: () => { userFailure = true; },
    setExpiresInSec: (sec: number) => { nextExpiresInSec = sec; },
    callCopilot,
    connectGithubApp,
    connectCopilotApp,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GitHub Copilot multi-account OAuth routes", () => {
  it("auto-upgrades a connected DAEX for GitHub account and lets the user disconnect/re-enable without touching Git/PR", async () => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "personal-octo" });

    // 1. Listing Copilot accounts automatically exposes the connected GitHub account everywhere + Cloud.
    const listed = await w.callCopilot("GET", `${COPILOT_GITHUB_PATHS.accounts}?isCloud=true`);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      copilotAppConfigured: true,
      reusableGithubApp: null,
      accounts: [
        {
          githubUserId: 1001,
          login: "personal-octo",
          source: "github_app",
          state: "active",
          where: { mode: "everywhere", machines: [] },
          availableHere: true,
          availableOnCloud: true,
        },
      ],
    });

    // 2. Minting a Copilot token for that delegated account works and meets the > 1h floor.
    const tok = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 1001, isCloud: true });
    expect(tok.status).toBe(200);
    expect(tok.body).toMatchObject({
      githubUserId: 1001,
      githubLogin: "personal-octo",
      source: "github_app",
    });
    expect((tok.body as { useForSec: number }).useForSec).toBeGreaterThan(3600);

    const selected = await w.callCopilot("PUT", "/github/copilot/default-cloud", { githubUserId: 1001 });
    expect(selected.status).toBe(200);
    expect(selected.body).toMatchObject({ defaultCloudGithubUserId: 1001 });
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.accounts)).body).toMatchObject({ defaultCloudGithubUserId: 1001 });

    // 3. Disconnecting it from Copilot opts out of reuse WITHOUT deleting `github_app_grants`.
    const removed = await w.callCopilot("DELETE", `${COPILOT_GITHUB_PATHS.accounts}/1001`);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({
      defaultCloudGithubUserId: null,
      accounts: [],
      reusableGithubApp: { githubUserId: 1001, login: "personal-octo" },
    });
    const ghGrant = w.db.raw.prepare("select github_login from github_app_grants where user_id = ?").get("user_1") as { github_login: string } | undefined;
    expect(ghGrant?.github_login).toBe("personal-octo");

    // 4. Token request is now refused since the account opted out.
    const refused = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 1001, isCloud: true, purpose: "existing_chat" });
    expect(refused.status).toBe(404);

    // 5. 1-click reuse immediately restores Copilot access everywhere + Cloud.
    const reused = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.reuseGithub, {});
    expect(reused.status).toBe(200);
    expect(reused.body).toMatchObject({
      defaultCloudGithubUserId: null,
      reusableGithubApp: null,
      accounts: [{ githubUserId: 1001, login: "personal-octo", source: "github_app", availableOnCloud: true }],
    });
  });

  it("withholds tokens when the machine isolation lookup fails", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 2002, login: "work-corp" });
    const prepare = w.db.prepare;
    vi.spyOn(w.db, "prepare").mockImplementation(sql => {
      if (sql.includes("select kept_separate")) throw new Error("D1 temporarily unavailable");
      return prepare(sql);
    });
    await expect(w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { machineKey: "laptop", githubUserId: 2002 }))
      .rejects.toThrow("D1 temporarily unavailable");
  });

  it("disconnects and revokes the winning generation when a renewal races deletion", async () => {
    const w = createTestWorld();
    const githubUserId = 2002;
    await w.connectCopilotApp("user_1", { id: githubUserId, login: "work" });
    expect((await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.defaultCloud, { githubUserId })).status).toBe(200);
    w.db.raw.prepare("update copilot_github_grants set access_expires_at = ?").run(Date.now() + 60 * 60_000);
    w.db.afterNextGrantRead(async () => {
      const renewed = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId });
      expect(renewed.body).toMatchObject({ accessToken: "ghu_tok_2" });
    });
    const removed = await w.callCopilot("DELETE", COPILOT_GITHUB_PATHS.accounts + "/2002");
    expect(removed.body).toMatchObject({ accounts: [], defaultCloudGithubUserId: null, revokedAtGitHub: true });
    expect(w.revokedTokens).toContain("ghu_tok_2");
  });

  it("persists a rotated token pair after a transient write failure without repeating the exchange", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 2002, login: "work" });
    w.db.raw.prepare("update copilot_github_grants set access_expires_at = ?").run(Date.now() + 60 * 60_000);
    w.db.failNextRefreshWrite();
    const token = () => w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002 });
    expect((await token()).body).toMatchObject({ accessToken: "ghu_tok_2", generation: 2 });
    expect((await token()).body).toMatchObject({ accessToken: "ghu_tok_2", generation: 2 });
    expect(w.revokedTokens).not.toContain("ghu_tok_2");
  });

  it.each(["disconnect", "reconnect"])("revokes an orphaned refresh after a concurrent %s", async operation => {
    const w = createTestWorld();
    const user = { id: 2002, login: "work" };
    await w.connectCopilotApp("user_1", user);
    w.db.raw.prepare("update copilot_github_grants set access_expires_at = ?").run(Date.now() + 60 * 60_000);
    w.duringNextRotation(async () => {
      if (operation === "disconnect") await w.callCopilot("DELETE", COPILOT_GITHUB_PATHS.accounts + "/2002");
      else await w.connectCopilotApp("user_1", user);
    });
    const result = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002 });
    expect(w.revokedTokens).toContain("ghu_tok_2");
    if (operation === "disconnect") {
      expect(result.status).toBe(404);
      expect(result.body).not.toHaveProperty("accessToken");
    } else {
      expect(result.body).toMatchObject({ accessToken: "ghu_tok_3", generation: 2 });
      expect(w.revokedTokens).not.toContain("ghu_tok_3");
    }
  });

  it("checks a rejected token and renews it before its nominal expiry", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 2002, login: "work-corp" });
    const token = (rejectedSha256?: string) => w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002, rejectedSha256 });
    const first = (await token()).body as { accessToken: string };
    const digest = createHash("sha256").update(first.accessToken).digest("hex");
    const renewed = await token(digest);
    expect(renewed.body).toMatchObject({ generation: 2 });
    expect(renewed.body).not.toMatchObject({ accessToken: first.accessToken });
    expect((await token(digest)).body).toMatchObject({ generation: 2 });
  });

  it("binds token scope to the registered machine while allowing metadata queries for other computers", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 2002, login: "work" });
    w.db.raw.exec(`
      insert into machines (user_id, machine_key, name, created_at, last_seen_at) values ('user_1', 'personal', 'Laptop', 1, 1);
      insert into cloud_computers (instance_id, user_id, machine_key, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
      values ('instance', 'user_1', 'cloud', 'linux', 2, 8, 40, 1000, 'running', 1, 1);
    `);
    const token = (key: string, body: Record<string, unknown>) =>
      w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002, ...body }, "user_1", key);
    expect((await token("personal", {})).status).toBe(200);
    for (const body of [{ machineKey: "another" }, { isCloud: true }]) {
      expect(await token("personal", body)).toMatchObject({ status: 403, body: { error: { code: "scope_excluded" } } });
    }
    await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.accounts + "/2002/where", { where: { mode: "only", machines: ["__ade_cloud__"] } });
    expect((await token("personal", {})).status).toBe(403);
    expect((await token("cloud", { isCloud: false })).status).toBe(200);
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.accounts + "?isCloud=1", undefined, "user_1", "personal")).body)
      .toMatchObject({ accounts: [{ availableHere: true }] });
  });

  it.each(["copilot_app", "github_app"])("merges concurrent switches on two computers for a %s account", async source => {
    const w = createTestWorld();
    const user = { id: 2002, login: "work" };
    await (source === "copilot_app" ? w.connectCopilotApp : w.connectGithubApp)("user_1", user);
    const path = COPILOT_GITHUB_PATHS.accounts + "/2002/where";
    const knownMachineKeys = ["a", "b"];
    const change = (targetKey: string, enabled: boolean) => w.callCopilot("PUT", path, { targetKey, enabled, knownMachineKeys });
    // Let b commit while a is still holding the original scope (or no row
    // for a virtual grant). The first writer must replay its edit on b's row.
    w.db.afterNextGrantRead(async () => {
      expect((await change("b", false)).status).toBe(200);
    });
    expect((await change("a", false)).status).toBe(200);
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.accounts)).body)
      .toMatchObject({ accounts: [{ where: { mode: "except", machines: ["a", "b"] } }] });
    expect((await change("a", true)).body).toMatchObject({ accounts: [{ where: { mode: "except", machines: ["b"] } }] });
    expect((await w.callCopilot("PUT", path, { targetKey: "b", enabled: "false" })).status).toBe(400);
  });

  it("supports multiple GitHub accounts with server-side WhereScope and kept_separate enforcement", async () => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "personal-octo" });
    await w.connectCopilotApp("user_1", { id: 2002, login: "work-corp" });

    // Seed two machines: normal Mac Studio and a `kept_separate = 1` laptop.
    const now = Date.now();
    w.db.raw.prepare(`
      insert into machines (user_id, machine_key, name, kept_separate, created_at, last_seen_at)
      values (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)
    `).run(
      "user_1", "mk-studio", "Mac Studio", 0, now, now,
      "user_1", "mk-sep", "Work Laptop", 1, now, now,
    );

    // Restrict `work-corp` to ONLY `mk-sep`.
    const scoped = await w.callCopilot("PUT", `${COPILOT_GITHUB_PATHS.accounts}/2002/where`, {
      where: { mode: "only", machines: ["mk-sep"] },
    });
    expect(scoped.status).toBe(200);

    // On `mk-studio`: `personal-octo` is available, `work-corp` is excluded (403 on /token).
    const onStudio = await w.callCopilot("GET", `${COPILOT_GITHUB_PATHS.accounts}?machineKey=mk-studio`);
    const studioAccounts = (onStudio.body as { accounts: Array<{ githubUserId: number; availableHere: boolean }> }).accounts;
    expect(studioAccounts.find((a) => a.githubUserId === 1001)?.availableHere).toBe(true);
    expect(studioAccounts.find((a) => a.githubUserId === 2002)?.availableHere).toBe(false);
    const studioDenied = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002, machineKey: "mk-studio" });
    expect(studioDenied.status).toBe(403);

    for (const target of [{ machineKey: "mk-studio" }, { isCloud: true }]) {
      const request = { ...target, githubUserId: 2002 };
      expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { ...request, purpose: "new_chat" })).status).toBe(403);
      const resumed = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { ...request, purpose: "existing_chat" });
      expect(resumed.status).toBe(200);
      expect(resumed.body).toMatchObject({ githubUserId: 2002 });
    }

    // On `mk-sep` (`kept_separate = 1`): `personal-octo` (mode: everywhere) is excluded, `work-corp` (explicitly listed) is allowed!
    const onSep = await w.callCopilot("GET", `${COPILOT_GITHUB_PATHS.accounts}?machineKey=mk-sep`);
    const sepAccounts = (onSep.body as { accounts: Array<{ githubUserId: number; availableHere: boolean }> }).accounts;
    expect(sepAccounts.find((a) => a.githubUserId === 1001)?.availableHere).toBe(false);
    expect(sepAccounts.find((a) => a.githubUserId === 2002)?.availableHere).toBe(true);
    const sepDenied = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 1001, machineKey: "mk-sep" });
    expect(sepDenied.status).toBe(403);
    const sepAllowed = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 2002, machineKey: "mk-sep" });
    expect(sepAllowed.status).toBe(200);
    const unbound = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { machineKey: "mk-other", purpose: "existing_chat" });
    expect(unbound.body).toMatchObject({ githubUserId: 1001 });
  });

  it("keeps Cloud defaults account-scoped and refuses a disconnected or expired account even on resume", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 2002, login: "work-corp" });
    const path = "/github/copilot/default-cloud";
    const choice = { githubUserId: 2002 };
    expect((await w.callCopilot("PUT", path, choice, "user_2")).status).toBe(404);
    expect((await w.callCopilot("PUT", path, choice)).status).toBe(200);
    expect((await w.callCopilot("PUT", path, {})).status).toBe(400);
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.accounts)).body).toMatchObject({ defaultCloudGithubUserId: 2002 });
    expect((await w.callCopilot("PUT", path, { githubUserId: null })).body).toMatchObject({ defaultCloudGithubUserId: null });
    await w.callCopilot("PUT", path, choice);
    const resume = { ...choice, isCloud: true, purpose: "existing_chat" };
    await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.accounts + "/2002/where", { where: { mode: "only", machines: [] } });
    expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { isCloud: true, purpose: "existing_chat" })).status).toBe(403);
    w.db.raw.prepare("update copilot_github_grants set state = 'needs_reauth' where github_user_id = ?").run(2002);
    expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, resume)).status).toBe(401);
    expect((await w.callCopilot("PUT", path, choice)).status).toBe(409);
    const removed = await w.callCopilot("DELETE", COPILOT_GITHUB_PATHS.accounts + "/2002");
    expect(removed.body).toMatchObject({ defaultCloudGithubUserId: null });
    expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, resume)).status).toBe(404);
  });

  it("prefers the active Cloud default for unpinned requests and rejects excluded defaults", async () => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "first" });
    await w.connectCopilotApp("user_1", { id: 2002, login: "preferred" });
    const choice = { githubUserId: 2002 };
    expect((await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.defaultCloud, choice)).status).toBe(200);
    const token = (body: Record<string, unknown>) => w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, body);
    expect((await token({ isCloud: true })).body).toMatchObject(choice);
    expect((await token({ isCloud: true, githubUserId: 1001 })).body).toMatchObject({ githubUserId: 1001 });
    expect((await token({})).body).toMatchObject({ githubUserId: 1001 });
    await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.accounts + "/2002/where", { where: { mode: "only", machines: [] } });
    expect((await w.callCopilot("PUT", COPILOT_GITHUB_PATHS.defaultCloud, choice)).status).toBe(403);
    expect((await token({ isCloud: true })).body).toMatchObject({ githubUserId: 1001 });
  });

  it("uses the Copilot renewal margin on a refreshed delegated grant", async () => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "delegated" });
    w.db.raw.prepare("update github_app_grants set access_expires_at = ?").run(Date.now() + 70 * 60_000);
    const token = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { isCloud: true });
    expect(token.body).toMatchObject({ generation: 2, source: "github_app" });
    const max = 8 * 3600 - COPILOT_GITHUB_TOKEN_MARGIN_MS / 1000;
    expect((token.body as { useForSec: number }).useForSec).toBeLessThanOrEqual(max);
    expect((token.body as { useForSec: number }).useForSec).toBeGreaterThan(max - 10);
  });

  it.each([429, 503])("keeps usable delegated tokens during HTTP %s backoff, respecting the SDK floor", async status => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "delegated" });
    const expires = w.db.raw.prepare("update github_app_grants set access_expires_at = ?");
    expires.run(Date.now() + 70 * 60_000);
    w.failTokens(status);
    const token = () => w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { isCloud: true });
    expect((await token()).body).toMatchObject({ generation: 1, degraded: true });
    expect((await token()).body).toMatchObject({ generation: 1, degraded: true });
    expires.run(Date.now() + 50 * 60_000);
    expect((await token()).status).toBe(503);
  });

  it("records a bad refresh token accurately on an early delegated refresh", async () => {
    const w = createTestWorld();
    await w.connectGithubApp("user_1", { id: 1001, login: "delegated" });
    w.db.raw.prepare("update github_app_grants set access_expires_at = ?").run(Date.now() + 70 * 60_000);
    w.failTokens(400);
    expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { isCloud: true })).status).toBe(401);
    expect(w.db.raw.prepare("select state_reason from github_app_grants").get()).toMatchObject({ state_reason: "bad_refresh_token" });
  });

  it("claims a confirmation once and retires just the previous token on reauthorization", async () => {
    const w = createTestWorld();
    const user = { id: 2002, login: "work" };
    await w.connectCopilotApp("user_1", user);
    const { post } = await w.beginCopilot("user_1", user, "ios");
    const results = await Promise.all([post(), post()]);
    expect(results.filter(r => r.status === 303)).toHaveLength(1);
    expect(w.revokedTokens).toEqual(["ghu_tok_1"]);
    expect((await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, {})).body)
      .toMatchObject({ generation: 2, accessToken: "ghu_tok_2" });
  });

  it.each(["expired", "denied"])("revokes the held token and redirects after a %s confirmation", async status => {
    const w = createTestWorld();
    const { post, signInId } = await w.beginCopilot("user_1", { id: 2002, login: "work" }, "ios");
    if (status === "expired") w.db.raw.prepare("update copilot_github_sign_ins set expires_at = 0").run();
    const res = await post(status === "expired" ? "connect" : "cancel");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("status=" + status);
    expect(w.revokedTokens).toEqual(["ghu_tok_1"]);
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.signIn + "/" + signInId)).body)
      .toMatchObject({ status: status === "expired" ? "expired" : "failed" });
  });

  it("revokes tokens for pruned confirmations and failed identity reads", async () => {
    const w = createTestWorld();
    const user = { id: 2002, login: "work" };
    const abandoned = await w.beginCopilot("user_1", user);
    w.db.raw.prepare("update copilot_github_sign_ins set expires_at = 0, created_at = 0").run();
    await runCopilotGithubCron(w.env, Date.UTC(2026, 6, 1, 9, 21));
    expect((await w.callCopilot("GET", COPILOT_GITHUB_PATHS.signIn + "/" + abandoned.signInId)).status).toBe(404);
    w.failUser();
    expect((await w.beginCopilot("user_1", user)).confirm).toBeUndefined();
    expect(w.revokedTokens).toEqual(["ghu_tok_1", "ghu_tok_2"]);
  });

  it("proactively refreshes tokens within the 75-minute margin and wipes data on account erasure", async () => {
    const w = createTestWorld();
    await w.connectCopilotApp("user_1", { id: 3003, login: "margin-octo" });

    // Force the stored access_expires_at inside the 75-minute refresh window (e.g. 50 min left).
    const fiftyMinFromNow = Date.now() + 50 * 60_000;
    expect(50 * 60_000).toBeLessThan(COPILOT_GITHUB_TOKEN_MARGIN_MS);
    w.db.raw.prepare("update copilot_github_grants set access_expires_at = ? where user_id = ? and github_user_id = ?")
      .run(fiftyMinFromNow, "user_1", 3003);

    // Serving a token must refresh proactively so Copilot SDK always gets > 6h usable lifetime (8h - 75m margin = 24300s).
    const refreshed = await w.callCopilot("POST", COPILOT_GITHUB_PATHS.token, { githubUserId: 3003, isCloud: true });
    expect(refreshed.status).toBe(200);
    expect((refreshed.body as { useForSec: number }).useForSec).toBeGreaterThan(6 * 3600);

    // Keepalive cron succeeds cleanly.
    await expect(runCopilotGithubCron(w.env)).resolves.toBeUndefined();

    // Account erasure deletes every Copilot row for that user.
    await deleteCopilotGithubAccount(w.env, "user_1");
    const remaining = w.db.raw.prepare("select count(*) as n from copilot_github_grants where user_id = ?").get("user_1") as { n: number };
    expect(remaining.n).toBe(0);
  });
});
