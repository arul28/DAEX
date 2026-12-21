import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cursorStateDbPath,
  fetchFactorySessionCredits,
  openCodeAuthPaths,
  cursorSessionCookie,
  pollCopilotQuota,
  pollCursorQuota,
  pollGrokQuota,
  pollKimiQuota,
  pollOpenCodeQuota,
  readCopilotTokenFromHosts,
  readGrokBearer,
  readKimiAccessToken,
  readOpenCodeApiKey,
  readOpenCodeConsoleAccountFromDisk,
  resetQuotaIdentityCacheForTests,
} from "./extraProviderQuota";
import type { UsageSnapshot } from "../../../shared/types";

const NOW = Date.parse("2026-09-21T16:00:00.000Z");

const requireForTest = createRequire(path.join(process.cwd(), "extra-quota-test.cjs"));

/** A minimal `opencode.db`: the two tables the console account lives in. */
function writeOpenCodeDb(
  dbPath: string,
  accounts: Array<{ id: string; email: string; token: string; expiry: number; updated: number; refresh?: string }>,
  activeId: string,
  orgId: string,
): void {
  const { DatabaseSync } = requireForTest("node:sqlite") as {
    DatabaseSync: new (dbPath: string, options?: Record<string, unknown>) => {
      exec: (sql: string) => void;
      prepare: (sql: string) => { run: (...args: unknown[]) => void; get: (...args: unknown[]) => unknown };
      close: () => void;
    };
  };
  const db = new DatabaseSync(dbPath);
  db.exec("create table account (id text, email text, access_token text, refresh_token text, token_expiry integer, time_created integer, time_updated integer);");
  db.exec("create table account_state (id integer, active_account_id text, active_org_id text);");
  const insert = db.prepare("insert into account values (?, ?, ?, ?, ?, ?, ?)");
  for (const account of accounts) {
    insert.run(account.id, account.email, account.token, account.refresh ?? "rt", account.expiry, account.updated, account.updated);
  }
  db.prepare("insert into account_state values (1, ?, ?)").run(activeId, orgId);
  db.close();
}

function readOpenCodeDbRow(dbPath: string): { access: string; refresh: string; expiry: number } {
  const { DatabaseSync } = requireForTest("node:sqlite") as {
    DatabaseSync: new (dbPath: string) => {
      prepare: (sql: string) => { get: () => unknown };
      close: () => void;
    };
  };
  const db = new DatabaseSync(dbPath);
  const row = db.prepare("select access_token as access, refresh_token as refresh, token_expiry as expiry from account limit 1").get() as { access: string; refresh: string; expiry: number };
  db.close();
  return row;
}

/** A minimal OpenCode 2.0 store: the `credential` table and nothing else. */
function writeOpenCodeCredentialDb(
  dbPath: string,
  login: {
    type: "oauth" | "key";
    access?: string;
    key?: string;
    refresh?: string;
    expires?: number;
    orgId?: string;
    email?: string;
    active?: number;
  },
): void {
  insertOpenCodeCredentialRow(dbPath, "cred_1", "opencode", JSON.stringify({
    type: login.type,
    methodID: "device",
    ...(login.type === "oauth"
      ? { access: login.access, refresh: login.refresh, expires: login.expires }
      : { key: login.key }),
    metadata: { server: "https://opencode.ai/console", orgID: login.orgId, email: login.email },
  }), login.active);
}

/** One `credential` row, for stores that hold more than the fixture's first. */
function insertOpenCodeCredentialRow(
  dbPath: string,
  id: string,
  integration: string,
  value: string,
  active = 1,
): void {
  const { DatabaseSync } = requireForTest("node:sqlite") as {
    DatabaseSync: new (dbPath: string) => {
      exec: (sql: string) => void;
      prepare: (sql: string) => { run: (...args: unknown[]) => void };
      close: () => void;
    };
  };
  const db = new DatabaseSync(dbPath);
  db.exec("create table if not exists credential (id text primary key, integration_id text, label text, value text, connector_id text, method_id text, active integer, time_created integer, time_updated integer);");
  db.prepare("insert into credential values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    integration,
    "Personal",
    value,
    null,
    "device",
    active,
    1,
    1,
  );
  db.close();
}

function readOpenCodeCredentialValue(dbPath: string): {
  access?: string;
  refresh?: string;
  expires?: number;
  metadata: { orgID?: string; email?: string };
  methodID?: string;
} {
  const { DatabaseSync } = requireForTest("node:sqlite") as {
    DatabaseSync: new (dbPath: string) => {
      prepare: (sql: string) => { get: () => unknown };
      close: () => void;
    };
  };
  const db = new DatabaseSync(dbPath);
  const row = db.prepare("select value from credential limit 1").get() as { value: string };
  db.close();
  return JSON.parse(row.value);
}

/** No Copilot runtime on the machine: the meter reads a token instead. */
const noCopilotRuntime = async (): Promise<unknown> => { throw new Error("no Copilot runtime"); };

const kimiHomes: string[] = [];

/** A real `$KIMI_CODE_HOME`: the login resolver reads `config.toml` and the slot from disk. */
function kimiHome(files: Record<string, string>): string {
  const home = mkdtempSync(path.join(os.tmpdir(), "ade-kimi-quota-"));
  kimiHomes.push(home);
  for (const [relative, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(home, relative)), { recursive: true });
    writeFileSync(path.join(home, relative), text);
  }
  return home;
}

afterEach(() => {
  for (const home of kimiHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function jwt(expSeconds: number, extra: Record<string, unknown> = {}): string {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, ...extra })).toString("base64url");
  return `e30.${payload}.sig`;
}

describe("extra provider credential readers", () => {
  it("reads a Grok bearer and rejects management keys, cookies, and expired sessions", () => {
    const auth = {
      "https://auth.x.ai::super": {
        key: "good-token",
        email: "ada@example.com",
        expires_at: "2026-09-28T00:00:00.000Z",
      },
      "https://accounts.x.ai/sign-in": { key: "xai-management" },
    };
    expect(readGrokBearer(auth, NOW)).toEqual({ token: "good-token", email: "ada@example.com" });
    expect(readGrokBearer({
      key: "session=abc",
      expires_at: "2026-09-28T00:00:00.000Z",
    }, NOW)).toBeNull();
    expect(readGrokBearer({
      key: "expired",
      expires_at: "2026-09-01T00:00:00.000Z",
    }, NOW, "pasted-bearer")).toEqual({ token: "pasted-bearer", email: null });
  });

  it("reads Copilot and OpenCode credentials without taking another provider's key", () => {
    expect(readCopilotTokenFromHosts(JSON.stringify({
      "github.com": { oauth_token: "gho_example" },
    }))).toBe("gho_example");
    expect(readOpenCodeApiKey({
      anthropic: { type: "api", key: "sk-ant-not-this" },
      opencode: { type: "api", key: "oc-key" },
    })).toBe("oc-key");
  });
});

describe("extra provider quota polls", () => {
  const home = "/tmp/ade-extra-quota-home";
  const env = {} as NodeJS.ProcessEnv;

  beforeEach(() => {
    resetQuotaIdentityCacheForTests();
  });

  function fetchMock(body: unknown, status = 200) {
    return vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }));
  }

  it("does not call the network when Cursor has no local session", async () => {
    const fetchImpl = fetchMock({});
    const result = await pollCursorQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readCursorSession: async () => ({ token: null, unreadable: false }),
    });
    expect(result).toEqual({ disposition: "not_signed_in", windows: [], errors: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("skips an expired Cursor session token", async () => {
    const fetchImpl = fetchMock({});
    const result = await pollCursorQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readCursorSession: async () => ({ token: jwt(Math.floor(NOW / 1000) - 120), unreadable: false }),
    });
    expect(result.disposition).toBe("not_signed_in");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the Cursor session as a cookie and never echoes it in an error", async () => {
    const token = "super-secret-cursor-token";
    const fetchImpl = fetchMock({}, 401);
    const result = await pollCursorQuota({ reason: "user" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "linux",
      fetchImpl,
      readCursorSession: async () => ({ token, unreadable: false }),
    });
    expect(result.errors.join(" ")).not.toContain(token);
    expect(result.errorKind).toBe("auth");
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.stringify(init?.headers)).toContain(encodeURIComponent(token));
    expect(init?.credentials).toBe("omit");
  });

  it("sends a Cursor access token as userId::token, which is the cookie the API accepts", async () => {
    const token = jwt(Math.floor(NOW / 1000) + 3600, { sub: "github|12345678" });
    expect(cursorSessionCookie(token)).toBe(`12345678::${token}`);
    expect(cursorSessionCookie(`12345678::${token}`)).toBe(`12345678::${token}`);
    expect(cursorSessionCookie("opaque-token")).toBe("opaque-token");

    const fetchImpl = fetchMock({
      membershipType: "pro",
      individualUsage: { plan: { totalPercentUsed: 29 } },
    });
    const result = await pollCursorQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readCursorSession: async () => ({ token, unreadable: false }),
    });
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Cookie).toBe(`WorkosCursorSessionToken=${encodeURIComponent(`12345678::${token}`)}`);
    expect(result.windows[0]?.percentUsed).toBe(29);
    expect(result.errors.join(" ")).not.toContain(token);
  });

  it("polls Copilot only after a token exists, and skips gh when nothing is installed", async () => {
    const fetchImpl = fetchMock({});
    const readGhToken = vi.fn(async () => "gh-token");
    const absent = await pollCopilotQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readGhToken,
      readCopilotRuntimeAuth: noCopilotRuntime,
    });
    expect(absent.disposition).toBe("not_signed_in");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readGhToken).not.toHaveBeenCalled();

    const authed = await pollCopilotQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: { ...env, GH_TOKEN: "gho_from_env" },
      homeDir: home,
      platform: "darwin",
      fetchImpl: fetchMock({ quotaSnapshots: { premiumInteractions: { percentRemaining: 80 } } }),
      readText: async () => null,
      readGhToken,
      readCopilotRuntimeAuth: noCopilotRuntime,
    });
    expect(authed.windows[0]?.percentUsed).toBe(20);
  });

  it("names the account Copilot's own login uses, never the GitHub CLI's, and asks its runtime sparingly", async () => {
    // `copilot login` is one person, the GitHub CLI another (a borrowed seat).
    const config = JSON.stringify({ loggedInUsers: [{ host: "https://github.com", login: "copilot-seat" }], lastLoggedInUser: { host: "https://github.com", login: "copilot-seat" } });
    const readText = async (file: string) => (file.endsWith("config.json") ? config : null);
    const fetchImpl = fetchMock({ quotaSnapshots: { premiumInteractions: { percentRemaining: 10 } } });
    const readGhToken = vi.fn(async () => "gh-cli-token");
    const runtime = vi.fn(async () => ({
      authInfo: { type: "user", login: "copilot-seat", copilotUser: { copilot_plan: "business", quota_snapshots: { premium_interactions: { percent_remaining: 60 } } } },
    }));
    const io = { nowMs: NOW, env, homeDir: home, platform: "darwin" as const, fetchImpl, readText, readGhToken, readCopilotRuntimeAuth: runtime };
    const first = await pollCopilotQuota({ reason: "automatic" }, io);
    expect(first.accountEmail).toBe("copilot-seat");
    expect(first.windows[0]?.percentUsed).toBe(40);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readGhToken).not.toHaveBeenCalled();
    // An automatic poll inside the window reuses the answer; a Refresh asks again.
    await pollCopilotQuota({ reason: "automatic" }, { ...io, nowMs: NOW + 60_000 });
    expect(runtime).toHaveBeenCalledTimes(1);
    await pollCopilotQuota({ reason: "user" }, { ...io, nowMs: NOW + 120_000 });
    expect(runtime).toHaveBeenCalledTimes(2);

    // Signed in with no Copilot record: the card says so for that login, it does not read the other account's token.
    resetQuotaIdentityCacheForTests();
    const noRecord = await pollCopilotQuota({ reason: "automatic" }, { ...io, readCopilotRuntimeAuth: async () => ({ authInfo: { type: "user", login: "copilot-seat" } }) });
    expect(noRecord.windows).toEqual([]);
    expect(noRecord.errors.join(" ")).toContain("copilot-seat");
    expect(readGhToken).not.toHaveBeenCalled();

    // A failed read is kept too, so automatic polls fall back to a token without starting a runtime each time.
    resetQuotaIdentityCacheForTests();
    const failing = vi.fn(noCopilotRuntime);
    await pollCopilotQuota({ reason: "automatic" }, { ...io, readCopilotRuntimeAuth: failing });
    await pollCopilotQuota({ reason: "automatic" }, { ...io, readCopilotRuntimeAuth: failing, nowMs: NOW + 60_000 });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(readGhToken).toHaveBeenCalled();

    // No `copilot login` saved: the runtime would sign in as the token read does, so it is not started.
    resetQuotaIdentityCacheForTests();
    const unused = vi.fn(noCopilotRuntime);
    await pollCopilotQuota({ reason: "automatic" }, { ...io, readText: async () => null, env: { ...env, GH_TOKEN: "gho_env" }, readCopilotRuntimeAuth: unused });
    expect(unused).not.toHaveBeenCalled();
  });

  it("polls Kimi from its credentials file, honors the region, and stamps its identity", async () => {
    const kimiCodeHome = kimiHome({
      "credentials/kimi-code.json": JSON.stringify({ access_token: "kimi-access", expires_at: "2026-09-28T00:00:00.000Z" }),
      region: "global\n",
    });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/usages")) {
        return new Response(JSON.stringify({
          limits: [{
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { used: 2, limit: 10, resetTime: "2026-09-21T20:00:00.000Z" },
          }],
        }));
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer kimi-access");
      return new Response(JSON.stringify({ email: "kimi@example.com", name: "Kimi User" }));
    });
    const result = await pollKimiQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: { KIMI_CODE_HOME: kimiCodeHome },
      homeDir: home,
      platform: "darwin",
      fetchImpl,
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.kimi.ai/coding/v1/usages",
      "https://api.kimi.ai/coding/v1/me",
    ]);
    expect(result.windows[0]).toMatchObject({
      provider: "kimi",
      windowType: "five_hour",
      percentUsed: 20,
      accountId: "kimi:kimi@example.com",
    });
    expect(result.accountEmail).toBe("kimi@example.com");
  });

  // The bug: a `kimi login --region global` token lives in its own scoped file
  // named by `config.toml`, and ADE read only `kimi-code.json`.
  it("polls a --region global Kimi login from the slot config.toml names", async () => {
    const kimiCodeHome = kimiHome({
      "config.toml": [
        "[providers.\"managed:kimi-code\"]",
        "type = \"kimi\"",
        "base_url = \"https://api.kimi.ai/coding/v1\"",
        "",
        "[providers.\"managed:kimi-code\".oauth]",
        "storage = \"file\"",
        "key = \"oauth/kimi-code-env-0e4f99c69cc27850\"",
        "oauth_host = \"https://auth.kimi.ai\"",
        "",
      ].join("\n"),
      "credentials/kimi-code-env-0e4f99c69cc27850.json": JSON.stringify({ access_token: "global-access" }),
    });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer global-access");
      return new Response(JSON.stringify(url.endsWith("/usages") ? { usage: { used: 1, limit: 4 } } : { email: "g@example.com" }));
    });
    const result = await pollKimiQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: { KIMI_CODE_HOME: kimiCodeHome },
      homeDir: home,
      platform: "linux",
      fetchImpl,
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.kimi.ai/coding/v1/usages",
      "https://api.kimi.ai/coding/v1/me",
    ]);
    expect(result.windows[0]).toMatchObject({ windowType: "weekly", percentUsed: 25, accountId: "kimi:g@example.com" });
  });

  // The bug: a failed identity call stamped the windows `<provider>:local`, a
  // different account to the burn-rate history, which lost the join for its
  // whole retention window.
  it("keeps the last known identity when the identity call fails", async () => {
    const kimiCodeHome = kimiHome({ "credentials/kimi-code.json": JSON.stringify({ access_token: "kimi-access" }) });
    const kimiIo = (meStatus: number) => ({
      nowMs: NOW,
      env: { KIMI_CODE_HOME: kimiCodeHome },
      homeDir: home,
      platform: "darwin" as const,
      fetchImpl: vi.fn(async (url: string) => url.endsWith("/usages")
        ? new Response(JSON.stringify({ usage: { used: "30", limit: "100", resetTime: "2026-09-28T00:00:00.000Z" } }))
        : new Response(JSON.stringify({ user_id: "u1", email: "kimi@example.com" }), { status: meStatus })),
    });
    await pollKimiQuota({ reason: "automatic" }, kimiIo(200));
    const kimi = await pollKimiQuota({ reason: "automatic" }, kimiIo(503));
    expect(kimi.windows[0]).toMatchObject({ windowType: "weekly", percentUsed: 30, accountId: "kimi:kimi@example.com" });
    expect(kimi.accountEmail).toBe("kimi@example.com");

    const copilotIo = (userStatus: number) => ({
      nowMs: NOW,
      env: { GH_TOKEN: "gho-test" },
      homeDir: home,
      platform: "darwin" as const,
      readText: async () => null,
      readGhToken: async () => null,
      readCopilotRuntimeAuth: noCopilotRuntime,
      fetchImpl: vi.fn(async (url: string) => url.includes("copilot_internal")
        ? new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 75 } } }))
        : new Response(JSON.stringify({ login: "ada", email: "ada@example.com" }), { status: userStatus })),
    });
    await pollCopilotQuota({ reason: "automatic" }, copilotIo(200));
    const copilot = await pollCopilotQuota({ reason: "automatic" }, copilotIo(500));
    expect(copilot.windows[0]?.accountId).toBe("copilot:ada@example.com");
    expect(copilot.accountEmail).toBe("ada@example.com");
  });

  // The bug: the remembered identity was keyed only by provider, so switching
  // accounts and then one failed `/me` or `/user` stamped the new account with
  // the old account's email.
  it("never reuses a remembered identity for a different credential", async () => {
    const kimiCodeHome = kimiHome({ "credentials/kimi-code.json": JSON.stringify({ access_token: "first-account" }) });
    const kimiIo = (meStatus: number) => ({
      nowMs: NOW,
      env: { KIMI_CODE_HOME: kimiCodeHome },
      homeDir: home,
      platform: "darwin" as const,
      fetchImpl: vi.fn(async (url: string) => url.endsWith("/usages")
        ? new Response(JSON.stringify({ usage: { used: 1, limit: 10 } }))
        : new Response(JSON.stringify({ email: "first@example.com" }), { status: meStatus })),
    });
    await pollKimiQuota({ reason: "automatic" }, kimiIo(200));
    writeFileSync(path.join(kimiCodeHome, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "second-account" }));
    const kimi = await pollKimiQuota({ reason: "automatic" }, kimiIo(503));
    expect(kimi.windows[0]?.accountId).toBe("kimi:local");
    expect(kimi.accountEmail).toBeUndefined();

    const copilotIo = (token: string, userStatus: number) => ({
      nowMs: NOW,
      env: { GH_TOKEN: token },
      homeDir: home,
      platform: "darwin" as const,
      readText: async () => null,
      readGhToken: async () => null,
      readCopilotRuntimeAuth: noCopilotRuntime,
      fetchImpl: vi.fn(async (url: string) => url.includes("copilot_internal")
        ? new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 75 } } }))
        : new Response(JSON.stringify({ email: "first@example.com" }), { status: userStatus })),
    });
    await pollCopilotQuota({ reason: "automatic" }, copilotIo("gho-first", 200));
    const copilot = await pollCopilotQuota({ reason: "automatic" }, copilotIo("gho-second", 500));
    expect(copilot.windows[0]?.accountId).toBe("copilot:local");
    expect(copilot.accountEmail).toBeUndefined();
  });

  it("forgets a remembered identity once the provider is signed out", async () => {
    const kimiCodeHome = kimiHome({});
    const credentialPath = path.join(kimiCodeHome, "credentials", "kimi-code.json");
    const signIn = () => {
      mkdirSync(path.dirname(credentialPath), { recursive: true });
      writeFileSync(credentialPath, JSON.stringify({ access_token: "kimi-access" }));
    };
    const io = (meStatus: number) => ({
      nowMs: NOW,
      env: { KIMI_CODE_HOME: kimiCodeHome },
      homeDir: home,
      platform: "darwin" as const,
      fetchImpl: vi.fn(async (url: string) => url.endsWith("/usages")
        ? new Response(JSON.stringify({ usage: { used: 1, limit: 10 } }))
        : new Response(JSON.stringify({ email: "kimi@example.com" }), { status: meStatus })),
    });
    signIn();
    await pollKimiQuota({ reason: "automatic" }, io(200));
    rmSync(credentialPath);
    expect((await pollKimiQuota({ reason: "automatic" }, io(200))).disposition).toBe("not_signed_in");
    signIn();
    const result = await pollKimiQuota({ reason: "automatic" }, io(503));
    expect(result.windows[0]?.accountId).toBe("kimi:local");
    expect(result.accountEmail).toBeUndefined();
  });

  it("uses the same Copilot token for GitHub account identity and reset date", async () => {
    const fetchImpl = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes("copilot_internal")
        ? {
          quota_snapshots: { premium_interactions: { percent_remaining: 75 } },
          quota_reset_date: "2026-10-01",
        }
        : { login: "ada-lovelace", email: "ada@example.com" },
    )));
    const result = await pollCopilotQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: { GH_TOKEN: "gho-test" },
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readGhToken: async () => null,
      readCopilotRuntimeAuth: noCopilotRuntime,
    });
    expect(result.accountEmail).toBe("ada@example.com");
    expect(result.windows[0]).toMatchObject({
      percentUsed: 25,
      resetsAt: "2026-10-01",
      accountId: "copilot:ada@example.com",
    });
  });

  it("polls Grok from auth.json and OpenCode from OPENCODE_API_KEY", async () => {
    const grokFetch = fetchMock({
      config: {
        creditUsagePercent: 15,
        subscriptionTier: "SuperGrok",
        currentPeriod: { start: "2026-09-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z" },
      },
    });
    const grokIo = {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin" as const,
      fetchImpl: grokFetch,
      readText: async () => JSON.stringify({
        "https://auth.x.ai::s": {
          key: "grok-bearer",
          email: "ada@example.com",
          expires_at: "2026-09-28T00:00:00.000Z",
        },
      }),
    };
    // A sign-in this computer does not use sends no request, and keeps a
    // current reading of its own account only.
    const heldBack = async (accountEmail: string | undefined, resetsAt: string) => (await pollGrokQuota({
      reason: "automatic",
      localOnly: true,
      previousSnapshot: {
        windows: [{ provider: "grok", resetsAt }],
        providerStatus: { grok: { state: "ok", ...(accountEmail ? { accountEmail } : {}) } },
      } as unknown as UsageSnapshot,
    }, grokIo)).disposition;
    const nextReset = new Date(NOW + 60_000).toISOString();
    expect(await heldBack("Ada@example.com", nextReset)).toBe("preserve_previous");
    expect(await heldBack("bob@example.com", nextReset)).toBe("not_signed_in");
    expect(await heldBack(undefined, nextReset)).toBe("not_signed_in");
    expect(await heldBack("ada@example.com", "")).toBe("not_signed_in");
    expect(grokFetch).not.toHaveBeenCalled();
    const grok = await pollGrokQuota({ reason: "automatic" }, grokIo);
    expect(grok.windows[0]).toMatchObject({
      provider: "grok",
      percentUsed: 15,
      accountId: "grok:ada@example.com",
    });
    expect(grok.accountEmail).toBe("ada@example.com");
    expect(grok.accountPlan).toBe("SuperGrok");
    const grokInit = grokFetch.mock.calls[0]?.[1];
    expect(JSON.stringify(grokInit?.headers)).toContain("Bearer grok-bearer");

    const openCodeFetch = fetchMock({
      usage: { rolling: { percent: 1, resetInSec: 10 }, weekly: { percent: 1 }, monthly: { percent: 1 } },
    });
    const openCode = await pollOpenCodeQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: { OPENCODE_API_KEY: "oc-live" },
      homeDir: home,
      platform: "win32",
      fetchImpl: openCodeFetch,
      readText: async () => {
        throw new Error("should not read auth.json when the env key is set");
      },
    });
    expect(openCode.windows.map((window) => window.percentUsed)).toEqual([1, 1, 1]);
    expect(String(openCodeFetch.mock.calls[0]?.[0])).toBe("https://opencode.ai/zen/go/v1/usage");
  });

  it("falls back to the OpenCode console login for OpenCode Go when no API key exists", async () => {
    const fetchImpl = fetchMock({
      product: "go",
      access: {
        endsAt: "2026-10-25T18:37:51.000Z",
        meters: {
          fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
          week: { resetsAt: "2026-09-28T00:00:00.000Z", limitMicroCents: "3000000000", usedMicroCents: "300000000" },
          month: { limitMicroCents: "6000000000", usedMicroCents: "1200000000" },
        },
      },
    });
    const result = await pollOpenCodeQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readOpenCodeConsoleAccount: async () => ({
        accessToken: "st_console-token",
        orgId: "org_123",
        email: "ada@example.com",
      }),
    });
    expect(result.windows.map((window) => window.percentUsed)).toEqual([50, 10, 20]);
    expect(result.windows[0]?.accountId).toBe("opencode:ada@example.com");
    expect(result.accountEmail).toBe("ada@example.com");
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://opencode.ai/console/api/go/status");
    expect(JSON.stringify(init?.headers)).toContain("Bearer st_console-token");
    expect(JSON.stringify(init?.headers)).toContain("org_123");
  });

  it("reads OpenCode 2.0's credential login when the account table holds no token", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    writeOpenCodeCredentialDb(path.join(dbDir, "opencode.db"), {
      type: "oauth",
      access: "st_credential",
      refresh: "rt_credential",
      expires: NOW + 86_400_000,
      orgId: "org_credential",
      email: "ada@example.com",
    });
    const fetchImpl = fetchMock({
      product: "go",
      access: {
        meters: {
          fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
          week: { resetsAt: "2026-09-28T00:00:00.000Z", limitMicroCents: "3000000000", usedMicroCents: "300000000" },
          month: { limitMicroCents: "6000000000", usedMicroCents: "1200000000" },
        },
      },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([50, 10, 20]);
      expect(result.accountEmail).toBe("ada@example.com");
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/console/api/go/status");
      expect(JSON.stringify(init?.headers)).toContain("Bearer st_credential");
      expect(JSON.stringify(init?.headers)).toContain("org_credential");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("renews an expired credential login and writes the rotated pair into its JSON value", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-refresh-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeCredentialDb(dbPath, {
      type: "oauth",
      access: "st_old",
      refresh: "rt_old",
      expires: NOW - 1_000,
      orgId: "org_credential",
      email: "ada@example.com",
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url) === "https://opencode.ai/console/auth/device/token") {
        return new Response(JSON.stringify({ access_token: "st_new", refresh_token: "rt_new", expires_in: 2_592_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        product: "go",
        access: {
          meters: {
            fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([50]);
      expect(calls.map((call) => call.url)).toEqual([
        "https://opencode.ai/console/auth/device/token",
        "https://opencode.ai/console/api/go/status",
      ]);
      expect(JSON.stringify(calls[1]?.init?.headers)).toContain("Bearer st_new");
      expect(readOpenCodeCredentialValue(dbPath)).toMatchObject({
        access: "st_new",
        refresh: "rt_new",
        expires: NOW + 2_592_000_000,
        methodID: "device",
        metadata: { orgID: "org_credential", email: "ada@example.com" },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("says an expired credential login expired instead of hiding OpenCode", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-expired-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    writeOpenCodeCredentialDb(path.join(dbDir, "opencode.db"), {
      type: "oauth",
      access: "st_old",
      expires: NOW - 1_000,
      email: "ada@example.com",
    });
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.errorKind).toBe("auth");
      expect(result.errors).toContain("opencode: console session expired");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads a pasted Zen key from the credential table through the Zen endpoint", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-key-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    writeOpenCodeCredentialDb(path.join(dbDir, "opencode.db"), {
      type: "key",
      key: "sk-zen-pasted",
      email: "ada@example.com",
    });
    const fetchImpl = fetchMock({
      usage: { rolling: { percent: 4, resetInSec: 10 }, weekly: { percent: 8 }, monthly: { percent: 12 } },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([4, 8, 12]);
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/zen/go/v1/usage");
      expect(JSON.stringify(init?.headers)).toContain("Bearer sk-zen-pasted");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the console meters when the Zen key is not the active login", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-console-over-key-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeDb(dbPath, [
      { id: "user_a", email: "ada@example.com", token: "st_account", expiry: NOW + 86_400_000, updated: 99 },
    ], "user_a", "org_account");
    writeOpenCodeCredentialDb(dbPath, { type: "key", key: "sk-zen-pasted", email: "ada@example.com", active: 0 });
    const fetchImpl = fetchMock({
      product: "go",
      access: {
        meters: {
          fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
          week: { resetsAt: "2026-09-28T00:00:00.000Z", limitMicroCents: "3000000000", usedMicroCents: "300000000" },
          month: { limitMicroCents: "6000000000", usedMicroCents: "1200000000" },
        },
      },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([50, 10, 20]);
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/console/api/go/status");
      expect(JSON.stringify(init?.headers)).toContain("Bearer st_account");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the email an OpenCode 2.0 store left on its token-less account row", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-email-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeDb(dbPath, [
      { id: "user_a", email: "saved@example.com", token: "", expiry: 0, updated: 99 },
    ], "user_a", "org_saved");
    writeOpenCodeCredentialDb(dbPath, {
      type: "oauth",
      access: "st_credential",
      refresh: "rt_credential",
      expires: NOW + 86_400_000,
      orgId: "org_credential",
    });
    const fetchImpl = fetchMock({
      product: "go",
      access: {
        meters: {
          fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
        },
      },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.accountEmail).toBe("saved@example.com");
      expect(result.windows[0]?.accountId).toBe("opencode:saved@example.com");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses a saved Zen key when the console login cannot renew itself", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-key-fallback-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeCredentialDb(dbPath, { type: "oauth", access: "st_dead", expires: NOW - 1_000, active: 0 });
    insertOpenCodeCredentialRow(dbPath, "cred_key", "opencode-go", JSON.stringify({
      type: "key",
      key: "sk-zen-fallback",
      metadata: { email: "ada@example.com" },
    }), 1);
    const fetchImpl = fetchMock({
      usage: { rolling: { percent: 4, resetInSec: 10 }, weekly: { percent: 8 }, monthly: { percent: 12 } },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([4, 8, 12]);
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/zen/go/v1/usage");
      expect(JSON.stringify(init?.headers)).toContain("Bearer sk-zen-fallback");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("skips a damaged credential row instead of hiding the valid login beside it", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-credential-damaged-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeCredentialDb(dbPath, {
      type: "oauth",
      access: "st_credential",
      refresh: "rt_credential",
      expires: NOW + 86_400_000,
      orgId: "org_credential",
      email: "ada@example.com",
    });
    insertOpenCodeCredentialRow(dbPath, "cred_damaged", "opencode-go", "{not json");
    const fetchImpl = fetchMock({
      product: "go",
      access: {
        meters: {
          fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
        },
      },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows).toHaveLength(1);
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/console/api/go/status");
      expect(JSON.stringify(init?.headers)).toContain("Bearer st_credential");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("follows the active Zen key over an older inactive console login", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-active-key-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeCredentialDb(dbPath, {
      type: "oauth",
      access: "st_old_account",
      refresh: "rt_old_account",
      expires: NOW + 86_400_000,
      orgId: "org_old",
      email: "old@example.com",
      active: 0,
    });
    insertOpenCodeCredentialRow(dbPath, "cred_key", "opencode-go", JSON.stringify({
      type: "key",
      key: "sk-zen-active",
      metadata: { email: "ada@example.com" },
    }), 1);
    const fetchImpl = fetchMock({
      usage: { rolling: { percent: 4, resetInSec: 10 }, weekly: { percent: 8 }, monthly: { percent: 12 } },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([4, 8, 12]);
      expect(result.accountEmail).toBe("ada@example.com");
      expect(result.windows[0]?.accountId).toBe("opencode:ada@example.com");
      const [url, init] = fetchImpl.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://opencode.ai/zen/go/v1/usage");
      expect(JSON.stringify(init?.headers)).toContain("Bearer sk-zen-active");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to the saved Zen key when the console refresh is rejected", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-key-after-reject-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeCredentialDb(dbPath, {
      type: "oauth",
      access: "st_expired",
      refresh: "rt_revoked",
      expires: NOW - 1_000,
      active: 1,
    });
    insertOpenCodeCredentialRow(dbPath, "cred_key", "opencode-go", JSON.stringify({
      type: "key",
      key: "sk-zen-after-reject",
      metadata: { email: "ada@example.com" },
    }), 1);
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      if (String(url) === "https://opencode.ai/console/auth/device/token") {
        return new Response(JSON.stringify({ _tag: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      void init;
      return new Response(JSON.stringify({
        usage: { rolling: { percent: 4, resetInSec: 10 }, weekly: { percent: 8 }, monthly: { percent: 12 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([4, 8, 12]);
      expect(calls).toEqual([
        "https://opencode.ai/console/auth/device/token",
        "https://opencode.ai/zen/go/v1/usage",
      ]);
      expect(JSON.stringify(fetchImpl.mock.calls[1]?.[1]?.headers)).toContain("Bearer sk-zen-after-reject");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves a Zen key unnamed instead of borrowing the console account's email", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-key-no-email-"));
    const dbDir = path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeDb(dbPath, [
      { id: "user_a", email: "console@example.com", token: "", expiry: 0, updated: 99 },
    ], "user_a", "org_console");
    writeOpenCodeCredentialDb(dbPath, { type: "key", key: "sk-zen-anonymous", active: 0 });
    const fetchImpl = fetchMock({
      usage: { rolling: { percent: 4, resetInSec: 10 }, weekly: { percent: 8 }, monthly: { percent: 12 } },
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.accountEmail).toBeUndefined();
      expect(result.windows[0]?.accountId).toBe("opencode:local");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("renews an expired OpenCode console login and writes the rotated pair back", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-refresh-"));
    const dbDir = path.join(home, ".ade", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "opencode.db");
    writeOpenCodeDb(dbPath, [
      { id: "user_a", email: "ada@example.com", token: "st_expired", expiry: NOW - 1_000, updated: 99, refresh: "rt_old" },
    ], "user_a", "org_123");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (String(url) === "https://opencode.ai/console/auth/device/token") {
        return new Response(JSON.stringify({ access_token: "st_new", refresh_token: "rt_new", expires_in: 2_592_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        product: "go",
        access: {
          meters: {
            fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
            week: { resetsAt: "2026-09-28T00:00:00.000Z", limitMicroCents: "3000000000", usedMicroCents: "300000000" },
            month: { limitMicroCents: "6000000000", usedMicroCents: "1200000000" },
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.windows.map((window) => window.percentUsed)).toEqual([50, 10, 20]);
      expect(calls.map((call) => call.url)).toEqual([
        "https://opencode.ai/console/auth/device/token",
        "https://opencode.ai/console/api/go/status",
      ]);
      const refreshBody = String(calls[0]?.init?.body);
      expect(refreshBody).toContain("grant_type=refresh_token");
      expect(refreshBody).toContain("refresh_token=rt_old");
      expect(refreshBody).toContain("client_id=opencode-cli");
      expect(JSON.stringify(calls[1]?.init?.headers)).toContain("Bearer st_new");
      expect(readOpenCodeDbRow(dbPath)).toEqual({
        access: "st_new",
        refresh: "rt_new",
        expiry: NOW + 2_592_000_000,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not report a refresh outage as an expired OpenCode login", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "ade-oc-outage-"));
    const dbDir = path.join(home, ".ade", "opencode-runtime", "xdg-v1", "data", "opencode");
    mkdirSync(dbDir, { recursive: true });
    writeOpenCodeDb(path.join(dbDir, "opencode.db"), [
      { id: "user_a", email: "ada@example.com", token: "st_expired", expiry: NOW - 1_000, updated: 99, refresh: "rt_old" },
    ], "user_a", "org_123");
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ _tag: "Unavailable" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    }));
    try {
      const result = await pollOpenCodeQuota({ reason: "automatic" }, {
        nowMs: NOW,
        env: {},
        homeDir: home,
        platform: "darwin",
        fetchImpl,
        readText: async () => null,
      });
      expect(result.errorKind).toBe("unavailable");
      expect(result.authMessage).toBeUndefined();
      expect(result.errors[0]).toContain("opencode");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the winner's pair when another process refreshed first", async () => {
    const expired = {
      id: "user_a",
      accessToken: "st_expired",
      refreshToken: "rt_old",
      expired: true,
      orgId: "org_123",
      email: "ada@example.com",
    };
    const fresh = {
      id: "user_a",
      accessToken: "st_winner",
      refreshToken: "rt_winner",
      orgId: "org_123",
      email: "ada@example.com",
    };
    let reads = 0;
    const fetchImpl = vi.fn(async (url: string, _init?: RequestInit) => {
      if (String(url) === "https://opencode.ai/console/auth/device/token") {
        return new Response(JSON.stringify({ _tag: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        product: "go",
        access: {
          meters: {
            fiveHour: { resetsAt: "2026-09-26T00:18:07.400Z", limitMicroCents: "1200000000", usedMicroCents: "600000000" },
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const result = await pollOpenCodeQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env: {},
      homeDir: "/tmp/ade-oc-race-home",
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readOpenCodeConsoleAccount: async () => {
        reads += 1;
        return reads >= 3 ? fresh : expired;
      },
    });
    expect(result.windows).toHaveLength(1);
    const statusCall = fetchImpl.mock.calls.find(([url]) => String(url).includes("/go/status"));
    expect(JSON.stringify(statusCall?.[1]?.headers)).toContain("Bearer st_winner");
  });

  it("treats an OpenCode console account without a Go plan as signed out, not an error", async () => {
    const fetchImpl = fetchMock({ access: null });
    const result = await pollOpenCodeQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readOpenCodeConsoleAccount: async () => ({
        accessToken: "st_console-token",
        orgId: "org_123",
        email: "ada@example.com",
      }),
    });
    expect(result).toEqual({ disposition: "not_signed_in", windows: [], errors: [] });
  });

  it("keeps a malformed OpenCode console 200 from clearing existing limits", async () => {
    const fetchImpl = fetchMock({ unexpected: true });
    const result = await pollOpenCodeQuota({ reason: "automatic" }, {
      nowMs: NOW,
      env,
      homeDir: home,
      platform: "darwin",
      fetchImpl,
      readText: async () => null,
      readOpenCodeConsoleAccount: async () => ({
        accessToken: "st_console-token",
        orgId: "org_123",
        email: "ada@example.com",
      }),
    });
    expect(result.disposition).toBeUndefined();
    expect(result.errorKind).toBe("invalid_response");
  });

  it("fetches a Droid session's Factory credits, without treating a missing key as an error", async () => {
    const fetchImpl = vi.fn(async (_url: string) => new Response(JSON.stringify({ tokenUsage: { factoryCredits: 3.5 } })));
    const io = {
      nowMs: NOW,
      env: {},
      homeDir: home,
      platform: "darwin" as const,
      fetchImpl,
      readFactoryApiKey: () => "fk-test",
    };
    await expect(fetchFactorySessionCredits("session/123", io)).resolves.toBe(3.5);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/api/v0/sessions/session%2F123");
    await expect(fetchFactorySessionCredits("session/123", { ...io, readFactoryApiKey: () => null })).resolves.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("looks for OpenCode's auth.json where OpenCode keeps its data, ADE's owned store first", () => {
    const adeAuth = (home: string) =>
      path.join(home, ".daex", "opencode-runtime", "xdg-v1", "data", "opencode", "auth.json");
    expect(openCodeAuthPaths({ homeDir: "/home/ada", platform: "linux", env: {} })).toEqual([
      adeAuth("/home/ada"),
      path.join("/home/ada", ".local", "share", "opencode", "auth.json"),
    ]);
    expect(openCodeAuthPaths({ homeDir: "/home/ada", platform: "linux", env: { XDG_DATA_HOME: "/xdg/data" } })).toEqual([
      adeAuth("/home/ada"),
      path.join("/xdg/data", "opencode", "auth.json"),
      path.join("/home/ada", ".local", "share", "opencode", "auth.json"),
    ]);
    expect(openCodeAuthPaths({ homeDir: "/Users/ada", platform: "darwin", env: {} })).toEqual([
      adeAuth("/Users/ada"),
      path.join("/Users/ada", ".local", "share", "opencode", "auth.json"),
      path.join("/Users/ada", "Library", "Application Support", "opencode", "auth.json"),
    ]);
  });

  it("does not use an expired Kimi access token", () => {
    expect(readKimiAccessToken({
      access_token: "expired",
      expires_at: "2026-09-21T15:00:00.000Z",
    }, NOW)).toBeNull();
  });

  it("places the Cursor session database per platform", () => {
    expect(cursorStateDbPath({ homeDir: "/Users/ada", platform: "darwin", env: {} })).toContain(
      "Library/Application Support/Cursor/User/globalStorage/state.vscdb",
    );
    expect(cursorStateDbPath({
      homeDir: "/home/ada",
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/xdg" },
    })).toBe("/xdg/Cursor/User/globalStorage/state.vscdb");
    expect(cursorStateDbPath({
      homeDir: "C:\\Users\\ada",
      platform: "win32",
      env: { APPDATA: "C:\\Users\\ada\\AppData\\Roaming" },
    })).toContain("Cursor");
  });
});

describe("OpenCode console account reader", () => {
  it("prefers the active OpenCode account over a more recently updated inactive one", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ade-oc-console-"));
    try {
      const dbPath = path.join(dir, "opencode.db");
      writeOpenCodeDb(dbPath, [
        { id: "user_a", email: "active@example.com", token: "st_active", expiry: NOW + 86_400_000, updated: 1 },
        { id: "user_b", email: "inactive@example.com", token: "st_inactive", expiry: NOW + 86_400_000, updated: 99 },
      ], "user_a", "org_a");
      await expect(readOpenCodeConsoleAccountFromDisk(dbPath, NOW)).resolves.toEqual({
        id: "user_a",
        accessToken: "st_active",
        refreshToken: "rt",
        orgId: "org_a",
        email: "active@example.com",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an expired console token with its refresh token for renewal", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ade-oc-console-"));
    try {
      const dbPath = path.join(dir, "opencode.db");
      writeOpenCodeDb(dbPath, [
        { id: "user_a", email: "active@example.com", token: "st_expired", expiry: NOW - 1_000, updated: 99 },
      ], "user_a", "org_a");
      await expect(readOpenCodeConsoleAccountFromDisk(dbPath, NOW)).resolves.toEqual({
        id: "user_a",
        accessToken: "st_expired",
        refreshToken: "rt",
        expired: true,
        orgId: "org_a",
        email: "active@example.com",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads no account from a missing database", async () => {
    await expect(readOpenCodeConsoleAccountFromDisk("/tmp/ade-oc-missing-dir/opencode.db", NOW)).resolves.toBeNull();
  });
});
