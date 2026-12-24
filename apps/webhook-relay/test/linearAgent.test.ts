import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { handleLinearAgentRequest, routeLinearAgentSessionEvent } from "../src/linearAgent";
import { encryptLinearAgentToken, importLinearAgentTokenKey, linearAgentGraphql } from "../src/linearAgentCore";
import type { RelayEnv } from "../src/relay";
import { sqliteD1 } from "./sqliteD1";

const ACCOUNT_ISSUER = "https://clerk.linear-agent.test";
const ACCOUNT_CLIENT = "linear-agent-desktop";
let jwksUrl = "";
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwksUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [{ ...jwk, alg: "RS256", kid: "agent-test", use: "sig" }] }))}`;
});

async function accountToken(accountId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({ client_id: ACCOUNT_CLIENT })
    .setProtectedHeader({ alg: "RS256", kid: "agent-test" })
    .setIssuer(ACCOUNT_ISSUER)
    .setSubject(accountId)
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(signingKey);
}

const SEEDED_AT = "2026-09-29T12:00:00.000Z";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Linear agent session routing", () => {
  it.each([
    { name: "registered creator", memberAccountId: "account-member", fallbackMode: "runner", runnerAccountId: "account-runner", expectedAccountId: "account-member", expectedReason: "member" },
    { name: "configured runner", memberAccountId: null, fallbackMode: "runner", runnerAccountId: "account-runner", expectedAccountId: "account-runner", expectedReason: "runner" },
    { name: "unrouted creator", memberAccountId: null, fallbackMode: "reply", runnerAccountId: null, expectedAccountId: null, expectedReason: "unrouted" },
  ])("routes a created session to the $name", async ({ memberAccountId, fallbackMode, runnerAccountId, expectedAccountId, expectedReason }) => {
    const db = sqliteD1();
    db.insert("linear_agent_installs", {
      org_id: "org-1",
      app_user_id: "linear-agent-app",
      access_token_enc: "encrypted-token",
      fallback_mode: fallbackMode,
      runner_account_id: runnerAccountId,
      installed_at: SEEDED_AT,
      updated_at: SEEDED_AT,
    });
    if (memberAccountId) {
      db.insert("linear_agent_members", {
        org_id: "org-1",
        linear_user_id: "linear-user-1",
        account_id: memberAccountId,
        registered_at: SEEDED_AT,
        last_seen_at: SEEDED_AT,
      });
    }

    const result = await routeLinearAgentSessionEvent(
      { DB: db.DB } as unknown as RelayEnv,
      "org-1",
      "created",
      {
        agentSession: {
          id: "session-1",
          creator: { id: "linear-user-1", name: "Ada" },
          issue: { id: "issue-1", identifier: "ADE-123" },
        },
      },
      // The route also deletes sessions older than 90 days, so a fixed date would delete this one.
      new Date().toISOString(),
    );

    expect(result).toMatchObject({ routed: expectedAccountId != null, ...(expectedAccountId ? { accountId: expectedAccountId } : {}) });
    expect(db.row("select * from linear_agent_sessions where session_id = 'session-1'")).toMatchObject({
      routed_account_id: expectedAccountId,
      route_reason: expectedReason,
      issue_identifier: "ADE-123",
    });
  });

  it.each([
    { name: "an unclaimed session", claimedBy: null, claimedAt: null, machineId: "machine-a", expectedClaimed: true },
    { name: "a claim already held by this machine", claimedBy: "machine-a", claimedAt: new Date().toISOString(), machineId: "machine-a", expectedClaimed: true },
    { name: "a stale claim", claimedBy: "machine-old", claimedAt: new Date(Date.now() - 20 * 60_000).toISOString(), machineId: "machine-new", expectedClaimed: true },
    { name: "another machine's active claim", claimedBy: "machine-a", claimedAt: new Date().toISOString(), machineId: "machine-b", expectedClaimed: false },
  ])("protects session ownership when claiming $name", async ({ claimedBy, claimedAt, machineId, expectedClaimed }) => {
    const db = sqliteD1();
    const claimedByMachine = () => db.row("select claimed_by_machine_id from linear_agent_sessions where session_id = 'session-1'").claimed_by_machine_id;
    db.insert("linear_agent_sessions", {
      session_id: "session-1",
      org_id: "org-1",
      issue_id: "issue-1",
      issue_identifier: "ADE-123",
      creator_linear_user_id: "linear-user-1",
      routed_account_id: "account-owner",
      claimed_by_machine_id: claimedBy,
      claimed_at: claimedAt,
      route_reason: "member",
      created_at: SEEDED_AT,
      updated_at: SEEDED_AT,
    });
    const env = {
      DB: db.DB,
      CLERK_ISSUER: ACCOUNT_ISSUER,
      CLERK_JWKS_URL: jwksUrl,
      CLERK_OAUTH_CLIENT_ID: ACCOUNT_CLIENT,
    } as unknown as RelayEnv;
    const makeClaimRequest = async (accountId: string) => new Request(
      "https://relay.test/linear/agent/sessions/session-1/claim",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ade-account-token": `Bearer ${await accountToken(accountId)}`,
        },
        body: JSON.stringify({ machineId }),
      },
    );

    const forbidden = await handleLinearAgentRequest(await makeClaimRequest("account-other"), env, "/linear/agent/sessions/session-1/claim");
    expect(forbidden.status).toBe(403);
    expect(claimedByMachine()).toBe(claimedBy);

    const response = await handleLinearAgentRequest(await makeClaimRequest("account-owner"), env, "/linear/agent/sessions/session-1/claim");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ claimed: expectedClaimed });
    expect(claimedByMachine()).toBe(expectedClaimed ? machineId : claimedBy);
  });
});

describe("Linear agent token refresh", () => {
  it("shares one refresh across concurrent requests so an invalid_grant cannot erase a rotation", async () => {
    const db = sqliteD1();
    const keyBytes = Buffer.alloc(32, 7);
    const env = {
      DB: db.DB,
      LINEAR_API_BASE_URL: "https://linear.test/graphql",
      LINEAR_APP_CLIENT_ID: "linear-agent-test-client",
      LINEAR_AGENT_TOKEN_KEY: keyBytes.toString("base64"),
    } as unknown as RelayEnv;
    const encryptionKey = await importLinearAgentTokenKey(env);
    if (!encryptionKey) throw new Error("test encryption key is invalid");
    const priorAccess = await encryptLinearAgentToken(encryptionKey, "org-1", "old-access");
    const priorRefresh = await encryptLinearAgentToken(encryptionKey, "org-1", "old-refresh");
    db.insert("linear_agent_installs", {
      org_id: "org-1",
      org_name: "ADE",
      app_user_id: "linear-agent-app",
      access_token_enc: priorAccess,
      refresh_token_enc: priorRefresh,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      installed_by_account_id: "account-owner",
      installed_by_linear_user_id: "linear-user-1",
      fallback_mode: "reply",
      runner_account_id: null,
      installed_at: "2026-09-01T00:00:00.000Z",
      updated_at: "2026-09-01T00:00:00.000Z",
    });
    const bothInstallReads = db.holdReads(/from linear_agent_installs/, 2);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
    let refreshCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://linear.test/oauth/token") {
        refreshCount += 1;
        markRefreshStarted();
        if (refreshCount === 1) {
          await refreshGate;
          return new Response(JSON.stringify({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return new Response(JSON.stringify({ data: { viewer: { id: "viewer-1" } } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = linearAgentGraphql(env, "org-1", "query { viewer { id } }", {});
    const second = linearAgentGraphql(env, "org-1", "query { viewer { id } }", {});
    await bothInstallReads;
    await refreshStarted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRefresh();

    const results = await Promise.all([first, second]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(refreshCount).toBe(1);
    const install = db.row("select access_token_enc, refresh_token_enc, expires_at from linear_agent_installs");
    expect(install.access_token_enc).not.toBe(priorAccess);
    expect(install.refresh_token_enc).not.toBe(priorRefresh);
    expect(Date.parse(String(install.expires_at))).toBeGreaterThan(Date.now());
  });
});
