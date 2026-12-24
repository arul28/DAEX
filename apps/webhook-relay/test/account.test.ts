import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { clearGitHubRepoAuthCacheForTests, handleRequest, verifyAccountToken, type RelayEnv } from "../src/relay";
import type { StoredRows } from "../../worker-common/test/sqliteD1";
import { sqliteD1 } from "./sqliteD1";

type RepositoryRow = {
  repository_key: string;
  repository_full_name: string;
  owner: string;
  name: string;
  installation_id: number | null;
  repository_selection: string | null;
  installed: number;
  last_seen_at: string;
  removed_at: string | null;
  account_id: string | null;
  account_verified_at: string | null;
  unlinked_account_id: string | null;
};

type GitHubEventRow = {
  event_id: string;
  github_event: string;
  github_delivery: string | null;
  repository_full_name: string;
  summary: string;
  payload_json: string;
  received_at: string;
  account_id: string | null;
};

type LinearOrganizationRow = {
  org_id: string;
  webhook_secret: string;
  registered_at: string;
  updated_at: string;
  account_id: string | null;
  account_verified_at: string | null;
  unlinked_account_id: string | null;
};

type LinearEventRow = {
  org_id: string;
  event_id: string;
  event_type: string;
  action: string;
  received_at: string;
  body: string;
  account_id: string | null;
};

/** The relay's D1 on the real schema, with the stored rows the assertions read as properties. */
class AccountD1 {
  private readonly data = sqliteD1();

  readonly prepare = this.data.DB.prepare;
  readonly batch = this.data.DB.batch;
  readonly insert = this.data.insert;
  readonly write = this.data.exec;

  get repositories() {
    return this.stored<RepositoryRow>("github_app_repositories");
  }

  get githubEvents() {
    return this.stored<GitHubEventRow>("github_events");
  }

  get linearOrganizations() {
    return this.stored<LinearOrganizationRow>("linear_organizations");
  }

  get linearEvents() {
    return this.stored<LinearEventRow>("linear_events");
  }

  private stored<T>(table: string): StoredRows<T> {
    return this.data.rows<T>(`select * from ${table} order by rowid`);
  }
}

const ISSUER = "https://clerk.test";
const OAUTH_CLIENT_ID = "client_ade";
const SECONDARY_ISSUER = "https://clerk.production.test";
const SECONDARY_OAUTH_CLIENT_ID = "client_ade_production";
let jwksUrl = "";
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

beforeAll(async () => {
  const keyPair = await generateKeyPair("RS256", { extractable: true });
  signingKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  const jwks = { keys: [{ ...publicJwk, alg: "RS256", kid: "account-test", use: "sig" }] };
  jwksUrl = `data:application/json,${encodeURIComponent(JSON.stringify(jwks))}`;
});

afterEach(() => {
  clearGitHubRepoAuthCacheForTests();
  vi.unstubAllGlobals();
});

async function mintToken(
  sub: string,
  audience: string | null = OAUTH_CLIENT_ID,
  authorizedParty: string | null = audience,
  expires = true,
  issuer = ISSUER,
  clientId?: string,
  sessionId?: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let token = new SignJWT({
    ...(authorizedParty ? { azp: authorizedParty } : {}),
    ...(clientId ? { client_id: clientId } : {}),
    ...(sessionId ? { sid: sessionId } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: "account-test" })
    .setIssuer(issuer)
    .setSubject(sub)
    .setIssuedAt(now);
  if (expires) token = token.setExpirationTime(now + 600);
  if (audience) token = token.setAudience(audience);
  return token.sign(signingKey);
}

function makeEnv(): RelayEnv & { DB: AccountD1 } {
  return {
    DB: new AccountD1(),
    GITHUB_WEBHOOK_SECRET: "github-secret",
    GITHUB_API_BASE_URL: "https://github.test",
    LINEAR_API_BASE_URL: "https://linear.test/graphql",
    CLERK_JWKS_URL: jwksUrl,
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
  } as unknown as RelayEnv & { DB: AccountD1 };
}

function seedRepository(db: AccountD1, accountId: string | null): void {
  db.insert("github_app_repositories", {
    repository_key: "acme/repo",
    repository_full_name: "acme/repo",
    owner: "acme",
    name: "repo",
    installation_id: 42,
    repository_selection: "selected",
    installed: 1,
    last_seen_at: "2026-07-15T00:00:00.000Z",
    removed_at: null,
    source_event: "installation",
    account_id: accountId,
    account_verified_at: accountId ? new Date().toISOString() : null,
    unlinked_account_id: null,
  });
  db.insert("github_events", {
    project_id: "github-app",
    event_id: "github-delivery-1",
    github_event: "pull_request",
    github_delivery: "github-delivery-1",
    repository_full_name: "acme/repo",
    summary: "GitHub pull_request · opened · acme/repo",
    payload_json: JSON.stringify({ action: "opened", repository: { full_name: "acme/repo" } }),
    received_at: "2026-07-15T00:00:00.000Z",
    account_id: accountId,
  });
}

function seedLinear(db: AccountD1, accountId: string | null): void {
  db.insert("linear_organizations", {
    org_id: "org-1",
    webhook_secret: "linear-secret",
    registered_at: "2026-07-15T00:00:00.000Z",
    updated_at: "2026-07-15T00:00:00.000Z",
    account_id: accountId,
    account_verified_at: accountId ? new Date().toISOString() : null,
    unlinked_account_id: null,
  });
  db.insert("linear_events", {
    org_id: "org-1",
    event_id: "linear-delivery-1",
    event_type: "Issue",
    action: "update",
    received_at: "2026-07-15T00:00:00.000Z",
    body: JSON.stringify({ organizationId: "org-1", type: "Issue", action: "update" }),
    account_id: accountId,
  });
}

function stubLegacyApis(): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://github.test/")) {
      return new Response(JSON.stringify({
        id: 101,
        permissions: { admin: false, push: true, pull: true },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "https://linear.test/graphql") {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization !== "lin_admin") {
        return new Response(JSON.stringify({ errors: [{ message: "unauthorized" }] }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const query = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      const payload = query.includes("webhooks(")
        ? { data: { webhooks: { nodes: [] } } }
        : { data: { viewer: { organization: { id: "org-1" } } } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }));
}

function request(pathname: string, args: {
  method?: string;
  authorization?: string;
  accountToken?: string;
  body?: unknown;
} = {}): Request {
  return new Request(`https://relay.test${pathname}`, {
    method: args.method ?? "GET",
    headers: {
      ...(args.authorization ? { authorization: args.authorization } : {}),
      ...(args.accountToken ? { "x-ade-account-token": args.accountToken } : {}),
      ...(args.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
  });
}

describe("account integration re-keying", () => {
  it("verifies the Clerk issuer, subject, expiry, and ADE client binding", async () => {
    const env = makeEnv();
    await expect(verifyAccountToken(await mintToken("user_1"), env)).resolves.toBe("user_1");
    await expect(verifyAccountToken(await mintToken("user_1", null, OAUTH_CLIENT_ID), env)).resolves.toBe("user_1");
    await expect(verifyAccountToken(await mintToken("user_1", null, null, true, ISSUER, OAUTH_CLIENT_ID), env))
      .resolves.toBe("user_1");
    await expect(verifyAccountToken(await mintToken("user_1", OAUTH_CLIENT_ID, OAUTH_CLIENT_ID, false), env))
      .rejects.toThrow('missing required "exp" claim');
    await expect(verifyAccountToken(await mintToken("user_1", "wrong-client"), env)).rejects.toThrow(
      "Token audience is not allowed",
    );
    await expect(verifyAccountToken(await mintToken("user_1", null, "wrong-client"), env)).rejects.toThrow(
      "Token audience is not allowed",
    );
    await expect(verifyAccountToken(await mintToken("user_1", null, null), env)).rejects.toThrow(
      "Token audience is not allowed",
    );
    // The iPhone app's Clerk session. Another OAuth client's token is no such session, whatever it claims.
    await expect(verifyAccountToken(await mintToken("user_1", null, null, true, ISSUER, undefined, "sess_1"), env)).resolves.toBe("user_1");
    await expect(verifyAccountToken(await mintToken("user_1", null, null, true, ISSUER, "wrong-client", "sess_1"), env)).rejects.toThrow(
      "Token audience is not allowed",
    );
  });

  it("accepts configured additional public OAuth clients through the client_id claim", async () => {
    const env = { ...makeEnv(), CLERK_EXTRA_OAUTH_CLIENT_IDS: " client_desktop , client_mobile " };
    await expect(verifyAccountToken(
      await mintToken("user_1", null, null, true, ISSUER, "client_mobile"),
      env,
    )).resolves.toBe("user_1");
    await expect(verifyAccountToken(
      await mintToken("user_1", null, null, true, ISSUER, "unconfigured-client"),
      env,
    )).rejects.toThrow("Token audience is not allowed");
  });

  it("accepts a fully pinned secondary Clerk instance without weakening either client binding", async () => {
    const env = {
      ...makeEnv(),
      CLERK_SECONDARY_JWKS_URL: jwksUrl,
      CLERK_SECONDARY_ISSUER: SECONDARY_ISSUER,
      CLERK_SECONDARY_OAUTH_CLIENT_ID: SECONDARY_OAUTH_CLIENT_ID,
    };
    const secondaryToken = await mintToken(
      "user_prod",
      SECONDARY_OAUTH_CLIENT_ID,
      SECONDARY_OAUTH_CLIENT_ID,
      true,
      SECONDARY_ISSUER,
    );
    const wrongSecondaryClient = await mintToken(
      "user_prod",
      "wrong-client",
      "wrong-client",
      true,
      SECONDARY_ISSUER,
    );

    await expect(verifyAccountToken(await mintToken("user_dev"), env)).resolves.toBe("user_dev");
    await expect(verifyAccountToken(secondaryToken, env)).resolves.toBe("user_prod");
    await expect(verifyAccountToken(wrongSecondaryClient, env)).rejects.toThrow("Token audience is not allowed");
    await expect(verifyAccountToken(
      await mintToken("user_unknown", OAUTH_CLIENT_ID, OAUTH_CLIENT_ID, true, "https://unknown.test"),
      env,
    )).rejects.toThrow("Token issuer is not allowed");
  });

  it("fails closed when the secondary Clerk instance is only partially configured", async () => {
    await expect(verifyAccountToken(await mintToken("user_1"), {
      ...makeEnv(),
      CLERK_SECONDARY_ISSUER: SECONDARY_ISSUER,
    })).rejects.toThrow("Secondary Clerk authentication is only partially configured");
  });

  it("keeps NULL account mappings on the byte-identical legacy register, status, and poll paths", async () => {
    const env = makeEnv();
    seedRepository(env.DB, null);
    stubLegacyApis();

    const status = await handleRequest(request("/github/repos/acme/repo/status", {
      authorization: "Bearer ghp_repo_token",
    }), env);
    const githubEvents = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
    }), env);
    const linearRegister = await handleRequest(request("/linear/orgs/register", {
      method: "POST",
      authorization: "lin_admin",
      body: { secret: "linear-secret" },
    }), env);
    const linearEvents = await handleRequest(request("/linear/orgs/org-1/events", {
      authorization: "lin_admin",
    }), env);

    expect(status.status).toBe(200);
    expect(await githubEvents.json()).toEqual({
      events: [expect.objectContaining({ eventId: "github-delivery-1" })],
      nextCursor: "seq:1",
      cursorExpired: false,
    });
    expect(await linearRegister.json()).toEqual({ organizationId: "org-1" });
    expect(await linearEvents.json()).toEqual({ events: [], nextCursor: null, cursorExpired: false });
    expect(env.DB.repositories[0]?.account_id).toBeNull();
    expect(env.DB.linearOrganizations[0]?.account_id).toBeNull();
  });

  it("binds an unassociated repository when the first account-authenticated request is an event poll", async () => {
    const env = makeEnv();
    seedRepository(env.DB, null);
    stubLegacyApis();
    const accountToken = await mintToken("user_1");

    const response = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghu_app_user_token",
      accountToken,
    }), env);

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(env.DB.repositories[0]?.account_id).toBe("user_1");
    expect(env.DB.githubEvents[0]?.account_id).toBe("user_1");
    expect((await response.json() as { events: Array<{ eventId: string }> }).events)
      .toEqual([expect.objectContaining({ eventId: "github-delivery-1" })]);
  });

  it("stamps account mappings, isolates account lists, supports both auth keys, and revokes only account access", async () => {
    const env = makeEnv();
    seedRepository(env.DB, null);
    env.DB.insert("linear_events", {
      org_id: "org-1",
      event_id: "linear-delivery-1",
      event_type: "Issue",
      action: "update",
      received_at: "2026-07-15T00:00:00.000Z",
      body: JSON.stringify({ organizationId: "org-1", type: "Issue", action: "update" }),
      account_id: null,
    });
    stubLegacyApis();
    const accountToken = await mintToken("user_1");
    const otherAccountToken = await mintToken("user_2");

    const status = await handleRequest(request("/github/repos/acme/repo/status", {
      authorization: "Bearer ghp_repo_token",
      accountToken,
    }), env);
    const registration = await handleRequest(request("/linear/orgs/register", {
      method: "POST",
      authorization: "lin_admin",
      accountToken,
      body: { secret: "linear-secret" },
    }), env);
    expect(status.status).toBe(200);
    expect(registration.status).toBe(200);
    expect(env.DB.repositories[0]?.account_id).toBe("user_1");
    expect(env.DB.githubEvents[0]?.account_id).toBe("user_1");
    expect(env.DB.linearOrganizations[0]?.account_id).toBe("user_1");
    expect(env.DB.linearEvents[0]?.account_id).toBe("user_1");
    env.DB.insert("github_events", {
      ...env.DB.githubEvents[0]!,
      event_id: "github-delivery-other-account",
      github_delivery: "github-delivery-other-account",
      account_id: "user_2",
    });
    env.DB.insert("linear_events", {
      ...env.DB.linearEvents[0]!,
      event_id: "linear-delivery-other-account",
      account_id: "user_2",
    });

    const accountStatus = await handleRequest(request("/github/repos/acme/repo/status", { accountToken }), env);
    const providerCallsBeforeAccountGitHub = vi.mocked(fetch).mock.calls.length;
    const accountGitHub = await handleRequest(request("/github/repos/acme/repo/events", { accountToken }), env);
    expect(fetch).toHaveBeenCalledTimes(providerCallsBeforeAccountGitHub);
    const providerCallsBeforeBearerAccountAuth = vi.mocked(fetch).mock.calls.length;
    const bearerAccountGitHub = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: `Bearer ${accountToken}`,
    }), env);
    const bearerAccountLinear = await handleRequest(request("/linear/orgs/org-1/events", {
      authorization: `Bearer ${accountToken}`,
    }), env);
    expect(bearerAccountGitHub.status).toBe(200);
    expect(bearerAccountLinear.status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(providerCallsBeforeBearerAccountAuth);
    const legacyGitHub = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
    }), env);
    const accountLinear = await handleRequest(request("/linear/orgs/org-1/events", { accountToken }), env);
    const legacyLinear = await handleRequest(request("/linear/orgs/org-1/events", {
      authorization: "lin_admin",
    }), env);
    expect(accountStatus.status).toBe(200);
    expect(accountGitHub.status).toBe(200);
    expect(legacyGitHub.status).toBe(200);
    expect(accountLinear.status).toBe(200);
    expect(legacyLinear.status).toBe(200);
    expect((await accountGitHub.json() as { events: Array<{ eventId: string }> }).events.map((event) => event.eventId))
      .toEqual(["github-delivery-1"]);
    expect((await legacyGitHub.json() as { events: Array<{ eventId: string }> }).events.map((event) => event.eventId))
      .toEqual(["github-delivery-other-account", "github-delivery-1"]);
    expect((await accountLinear.json() as { events: Array<{ eventId: string }> }).events.map((event) => event.eventId))
      .toEqual(["linear-delivery-1"]);
    expect((await legacyLinear.json() as { events: Array<{ eventId: string }> }).events.map((event) => event.eventId))
      .toEqual(["linear-delivery-other-account", "linear-delivery-1"]);

    const otherGitHub = await handleRequest(request("/github/repos/acme/repo/events", {
      accountToken: otherAccountToken,
    }), env);
    const otherLinear = await handleRequest(request("/linear/orgs/org-1/events", {
      accountToken: otherAccountToken,
    }), env);
    expect(otherGitHub.status).toBe(401);
    expect(otherLinear.status).toBe(401);

    const integrations = await handleRequest(request("/account/integrations", {
      authorization: `Bearer ${accountToken}`,
    }), env);
    const otherIntegrations = await handleRequest(request("/account/integrations", {
      authorization: `Bearer ${otherAccountToken}`,
    }), env);
    expect(await integrations.json()).toEqual({
      repositories: [{
        owner: "acme",
        name: "repo",
        fullName: "acme/repo",
        installationId: 42,
        repositorySelection: "selected",
        installed: true,
      }],
      linearOrganizations: [{ organizationId: "org-1" }],
    });
    expect(await otherIntegrations.json()).toEqual({ repositories: [], linearOrganizations: [] });

    const revoked = await handleRequest(request("/account/integrations", {
      method: "DELETE",
      authorization: `Bearer ${accountToken}`,
    }), env);
    expect(await revoked.json()).toEqual({ ok: true });
    expect(env.DB.repositories[0]?.account_id).toBeNull();
    expect(env.DB.githubEvents[0]?.account_id).toBeNull();
    expect(env.DB.linearOrganizations[0]?.account_id).toBeNull();
    expect(env.DB.linearEvents[0]?.account_id).toBeNull();
    expect(env.DB.repositories[0]?.unlinked_account_id).toBe("user_1");
    expect(env.DB.linearOrganizations[0]?.unlinked_account_id).toBe("user_1");

    const legacyStatusAfterRevoke = await handleRequest(request("/github/repos/acme/repo/status", {
      authorization: "Bearer ghp_repo_token",
      accountToken,
    }), env);
    const legacyRegistrationAfterRevoke = await handleRequest(request("/linear/orgs/register", {
      method: "POST",
      authorization: "lin_admin",
      accountToken,
      body: { secret: "linear-secret-after-revoke" },
    }), env);
    expect(legacyStatusAfterRevoke.status).toBe(200);
    expect(legacyRegistrationAfterRevoke.status).toBe(200);
    expect(env.DB.repositories[0]?.account_id).toBeNull();
    expect(env.DB.githubEvents[0]?.account_id).toBeNull();
    expect(env.DB.linearOrganizations[0]?.account_id).toBeNull();
    expect(env.DB.linearEvents[0]?.account_id).toBeNull();

    const revokedGitHub = await handleRequest(request("/github/repos/acme/repo/events", { accountToken }), env);
    const revokedGitHubWithProvider = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
      accountToken,
    }), env);
    const revokedLinear = await handleRequest(request("/linear/orgs/org-1/events", { accountToken }), env);
    expect(revokedGitHub.status).toBe(401);
    expect(revokedGitHubWithProvider.status).toBe(401);
    expect(revokedLinear.status).toBe(401);
    expect((await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
    }), env)).status).toBe(200);
    expect((await handleRequest(request("/linear/orgs/org-1/events", {
      authorization: "lin_admin",
    }), env)).status).toBe(200);
    expect(await (await handleRequest(request("/account/integrations", {
      authorization: `Bearer ${accountToken}`,
    }), env)).json()).toEqual({ repositories: [], linearOrganizations: [] });
  });

  it("preserves existing integration ownership for another legacy-authorized account", async () => {
    const env = makeEnv();
    seedRepository(env.DB, "user_1");
    seedLinear(env.DB, "user_1");
    stubLegacyApis();
    const otherAccountToken = await mintToken("user_2");

    const status = await handleRequest(request("/github/repos/acme/repo/status", {
      authorization: "Bearer ghp_repo_token",
      accountToken: otherAccountToken,
    }), env);
    const registration = await handleRequest(request("/linear/orgs/register", {
      method: "POST",
      authorization: "lin_admin",
      accountToken: otherAccountToken,
      body: { secret: "replacement-secret" },
    }), env);

    expect(status.status).toBe(200);
    expect(registration.status).toBe(200);
    expect(env.DB.repositories[0]?.account_id).toBe("user_1");
    expect(env.DB.githubEvents[0]?.account_id).toBe("user_1");
    expect(env.DB.linearOrganizations[0]?.account_id).toBe("user_1");
    expect(env.DB.linearEvents[0]?.account_id).toBe("user_1");
    expect(await (await handleRequest(request("/account/integrations", {
      authorization: `Bearer ${otherAccountToken}`,
    }), env)).json()).toEqual({ repositories: [], linearOrganizations: [] });
  });

  it("does not authorize account event reads after the GitHub App is removed", async () => {
    const env = makeEnv();
    seedRepository(env.DB, "user_1");
    env.DB.write("update github_app_repositories set installed = 0, removed_at = '2026-07-15T00:00:00.000Z'");
    stubLegacyApis();
    const accountToken = await mintToken("user_1");
    const providerCallsBeforeRead = vi.mocked(fetch).mock.calls.length;

    const response = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
      accountToken,
    }), env);

    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(providerCallsBeforeRead);
  });

  it("requires live provider re-attestation once account_verified_at expires or is missing", async () => {
    const env = makeEnv();
    seedRepository(env.DB, "user_1");
    seedLinear(env.DB, "user_1");
    stubLegacyApis();
    const accountToken = await mintToken("user_1");

    // Expire both mappings (even if webhook-updated `last_seen_at` / `updated_at` are fresh).
    const staleTimestamp = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
    const freshWebhookTimestamp = new Date().toISOString();
    env.DB.write("update github_app_repositories set account_verified_at = null, last_seen_at = ?", freshWebhookTimestamp);
    env.DB.write("update linear_organizations set account_verified_at = ?, updated_at = ?", staleTimestamp, freshWebhookTimestamp);

    // Account-only reads must fail closed once unverified/expired.
    expect((await handleRequest(request("/github/repos/acme/repo/events", { accountToken }), env)).status).toBe(401);
    expect((await handleRequest(request("/linear/orgs/org-1/events", { accountToken }), env)).status).toBe(401);

    // Supplying a live provider token re-attests and refreshes `account_verified_at`.
    const reattestedGitHub = await handleRequest(request("/github/repos/acme/repo/events", {
      authorization: "Bearer ghp_repo_token",
      accountToken,
    }), env);
    const reattestedLinear = await handleRequest(request("/linear/orgs/org-1/events", {
      authorization: "lin_admin",
      accountToken,
    }), env);
    expect(reattestedGitHub.status).toBe(200);
    expect(reattestedLinear.status).toBe(200);
    expect(env.DB.repositories[0]!.account_verified_at).not.toBeNull();
    expect(Date.parse(env.DB.linearOrganizations[0]!.account_verified_at!)).toBeGreaterThan(Date.parse(staleTimestamp));

    // Subsequent account-only reads within the fresh TTL succeed without hitting provider APIs.
    const callsBeforeFastPath = vi.mocked(fetch).mock.calls.length;
    expect((await handleRequest(request("/github/repos/acme/repo/events", { accountToken }), env)).status).toBe(200);
    expect((await handleRequest(request("/linear/orgs/org-1/events", { accountToken }), env)).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(callsBeforeFastPath);
  });
});
