import { describe, expect, it } from "vitest";
import {
  cleanupAgentLedger,
  deleteAgentLedgerAccount,
  handleAccountLedgerRequest,
  handleOwnerLedger,
  isAccountLedgerRequest,
  type AccountLedgerEnv,
} from "../src/agentLedger/routes";
import { AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY, AGENT_LEDGER_RETENTION_DAYS, AGENT_LEDGER_SESSION_WINDOW_MS } from "../../desktop/src/shared/agentLedger";
import type { CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const ORIGIN = "https://account.ade-app.dev";
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);

function makeLedgerEnv() {
  const sqlite = sqliteD1();
  const env = {
    DB: sqlite.DB,
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
  } as unknown as AccountLedgerEnv & CloudEnv;
  return { sqlite, env };
}

async function authedRequest(
  path: string,
  userId: string,
  init: { method?: string; body?: unknown; origin?: string } = {},
): Promise<Request> {
  const token = await mintToken({ sub: userId });
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.origin) headers.origin = init.origin;
  return new Request(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

describe("agent feedback ledger Worker routes", () => {
  it("scopes owner resolution to existing reports across retries, recurrence and reopen", async () => {
    const { env } = makeLedgerEnv();
    const userId = "user_alpha";
    const owner = (action: string, fields = {}) => handleOwnerLedger(env, { action, ...fields }, NOW);
    const pull = async (fields = {}) => (await (await owner("pull", fields)).json() as { entries: unknown[] }).entries;
    const upload = async (sessionId: string, updatedAt: number, status = "open") => {
      const request = await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: { entries: [{
          sessionId, updatedAt, key: "lost-row", status, source: "agent_friction",
          category: "sync", severity: "annoying", surface: "Work", summary: "Missing chat",
        }] },
      });
      expect((await handleAccountLedgerRequest(request, env, NOW)).status).toBe(200);
    };
    await owner("set_account", { userId, enabled: true });
    await upload("old", NOW - 3, "resolved");
    await upload("old", NOW - 2);
    expect(await pull()).toMatchObject([{ status: "open" }]);
    for (const fields of [{}, { keys: [], entries: [] }, { keys: ["!!!"], before: NOW }, { before: "invalid" }]) {
      expect((await owner("resolve", fields)).status).toBe(400);
    }
    expect(await (await owner("resolve", { keys: ["Lost Row"], note: "fixed" })).json())
      .toEqual({ ok: true, updated: 1, status: "resolved" });
    expect(await pull({ status: "resolved" })).toMatchObject([{ updatedAt: NOW - 2 }]);
    await upload("old", NOW - 1);
    await upload("new", NOW);
    expect(await pull()).toMatchObject([{ sessionId: "new", status: "open" }]);
    const resolved = { sessionId: "old", updatedAt: NOW - 1, resolvedAt: NOW, resolvedNote: "fixed" };
    expect(await pull({ includeResolved: true })).toMatchObject([{ sessionId: "new" }, resolved]);
    expect(await pull({ status: "resolved" })).toMatchObject([resolved]);

    const entries = [{ userId, sessionId: "old", key: "lost-row" }];
    expect(await (await owner("resolve", { entries, reopen: true })).json())
      .toEqual({ ok: true, updated: 1, status: "open" });
    await upload("old", NOW - 1, "resolved");
    expect(await pull()).toMatchObject([{ sessionId: "new" }, { status: "open", resolvedAt: null, resolvedNote: null }]);
    await owner("resolve", { entries });
    expect(await pull()).toMatchObject([{ sessionId: "new" }]);
    await owner("resolve", { before: new Date(NOW).toISOString(), reopen: true });
    expect(await pull()).toHaveLength(2);
  });

  it("matches only the account ledger paths and rejects browser origins", async () => {
    expect(isAccountLedgerRequest(new URL(`${ORIGIN}/account/ledger/status`))).toBe(true);
    expect(isAccountLedgerRequest(new URL(`${ORIGIN}/account/ledger/entries`))).toBe(true);
    expect(isAccountLedgerRequest(new URL(`${ORIGIN}/account/spend`))).toBe(false);

    const { env } = makeLedgerEnv();
    const res = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/status", "user_alpha", { origin: "https://evil.example" }),
      env,
      NOW,
    );
    expect(res.status).toBe(403);
  });

  it("defaults to disabled, gates writes until owner enables account, upserts, and pulls with filters + pagination", async () => {
    const { env } = makeLedgerEnv();
    const userA = "user_alpha123";
    const userB = "user_beta456";

    // Default OFF
    const statusOff = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/status", userA),
      env,
      NOW,
    );
    expect(statusOff.status).toBe(200);
    expect(await statusOff.json()).toEqual({ ok: true, enabled: false, updatedAt: null, clearGeneration: 0 });

    const refused = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userA, {
        method: "POST",
        body: {
          machineKey: "mac-1",
          entries: [{
            sessionId: "sess-1",
            key: "prs-flag",
            category: "cli",
            source: "agent_friction",
            status: "open",
            severity: "annoying",
            surface: "daex prs create",
            summary: "Unknown --body-file flag",
          }],
        },
      }),
      env,
      NOW,
    );
    expect(refused.status).toBe(403);

    // Owner enables userA and userB
    const enableA = await handleOwnerLedger(env, { action: "set_account", userId: userA, enabled: true, note: "dogfood" }, NOW);
    expect(enableA.status).toBe(200);
    const enableB = await handleOwnerLedger(env, { action: "set_account", userId: userB, enabled: true }, NOW);
    expect(enableB.status).toBe(200);

    const statusOn = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/status", userA),
      env,
      NOW,
    );
    expect(await statusOn.json()).toEqual({ ok: true, enabled: true, updatedAt: NOW, clearGeneration: 0 });

    // Initial write + upsert update on same (sessionId, key)
    const firstWrite = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userA, {
        method: "POST",
        body: {
          machineKey: "mac-1",
          entries: [{
            sessionId: "sess-1",
            key: "prs-flag",
            category: "cli",
            source: "agent_friction",
            status: "open",
            severity: "annoying",
            surface: "daex prs create",
            summary: "Tried --body-file and hit usage error",
            wish: "Accept --body-file or document --body-file alternative",
            hitCount: 1,
            provider: "codex",
            os: "darwin",
            daexVersion: "1.2.3",
            firstSeenAt: NOW - 60_000,
            updatedAt: NOW - 60_000,
          }],
        },
      }),
      env,
      NOW,
    );
    expect(firstWrite.status).toBe(200);
    expect((await firstWrite.json() as { accepted: number }).accepted).toBe(1);

    // Update same key later in chat -> discoverability_gap, hitCount=2, preserves firstSeenAt
    const secondWrite = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userA, {
        method: "POST",
        body: {
          machineKey: "mac-1",
          entries: [{
            sessionId: "sess-1",
            key: "prs-flag",
            category: "cli",
            source: "agent_friction",
            status: "discoverability_gap",
            severity: "papercut",
            surface: "daex prs create",
            summary: "Found stdin flag in help text after retrying",
            hitCount: 2,
            provider: "codex",
            os: "darwin",
            daexVersion: "1.2.3",
            firstSeenAt: NOW,
            updatedAt: NOW,
          }],
        },
      }),
      env,
      NOW,
    );
    expect(secondWrite.status).toBe(200);

    // Out-of-order older upload must NOT overwrite newer discoverability_gap status
    const staleWrite = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userA, {
        method: "POST",
        body: {
          machineKey: "mac-1",
          entries: [{
            sessionId: "sess-1",
            key: "prs-flag",
            category: "cli",
            source: "agent_friction",
            status: "open",
            severity: "blocker",
            surface: "daex prs create",
            summary: "Delayed stale open overwrite",
            hitCount: 1,
            updatedAt: NOW - 30_000,
          }],
        },
      }),
      env,
      NOW,
    );
    expect((await staleWrite.json() as { accepted: number; ignored: number }).accepted).toBe(0);

    // Second user writes an app_ui user_sentiment entry
    const userBWrite = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userB, {
        method: "POST",
        body: {
          machineKey: "win-1",
          entries: [{
            sessionId: "sess-2",
            key: "sidebar-flicker",
            category: "app_ui",
            source: "user_sentiment",
            status: "open",
            severity: "annoying",
            surface: "Work sidebar",
            summary: "User noted the sidebar flickers when switching lanes",
            userSentiment: "Frustrated by repeated visual flicker",
            provider: "claude",
            os: "win32",
            updatedAt: NOW - 10_000,
          }],
        },
      }),
      env,
      NOW,
    );
    expect(userBWrite.status).toBe(200);

    // Owner pull with pagination (limit=1)
    const page1 = await (await handleOwnerLedger(env, { action: "pull", days: 7, limit: 1 }, NOW)).json() as {
      entries: Array<{ userId: string; key: string; status: string; hitCount: number; firstSeenAt: number }>;
      nextCursor: string | null;
    };
    expect(page1.entries).toHaveLength(1);
    expect(page1.entries[0]?.userId).toBe(userA);
    expect(page1.entries[0]?.status).toBe("discoverability_gap");
    expect(page1.entries[0]?.hitCount).toBe(2);
    expect(page1.entries[0]?.firstSeenAt).toBe(NOW - 60_000);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await (await handleOwnerLedger(env, { action: "pull", days: 7, limit: 1, cursor: page1.nextCursor }, NOW)).json() as {
      entries: Array<{ userId: string; key: string }>;
      nextCursor: string | null;
    };
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]?.userId).toBe(userB);
    expect(page2.nextCursor).toBeNull();

    // Category + OS filter
    const filtered = await (await handleOwnerLedger(env, { action: "pull", category: "app_ui", os: "win32" }, NOW)).json() as {
      entries: Array<{ key: string }>;
    };
    expect(filtered.entries.map((e) => e.key)).toEqual(["sidebar-flicker"]);
  });

  it("enforces per-session cap, self-service delete, account erasure, and 90-day retention cleanup", async () => {
    const { sqlite, env } = makeLedgerEnv();
    const userId = "user_cap789";
    await handleOwnerLedger(env, { action: "set_account", userId, enabled: true }, NOW);

    const overflowBatch = Array.from({ length: AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY + 3 }, (_, i) => ({
      sessionId: "sess-cap",
      key: `item-${i}`,
      category: "cli" as const,
      source: "agent_friction" as const,
      status: "open" as const,
      severity: "papercut" as const,
      surface: "daex",
      summary: `Friction ${i}`,
    }));
    const res = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: { entries: overflowBatch },
      }),
      env,
      NOW,
    );
    const body = await res.json() as { accepted: number; ignored: number };
    expect(body.accepted).toBe(AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY);
    expect(body.ignored).toBe(3);

    // A scout keeps one chat for good: the next day it can add new entries again.
    const nextDay = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: { entries: [{ ...overflowBatch[0]!, key: "next-day" }] },
      }),
      env,
      NOW + AGENT_LEDGER_SESSION_WINDOW_MS,
    );
    expect(await nextDay.json()).toMatchObject({ accepted: 1, ignored: 0 });

    // Newest first counts the same, and a late note from a quieter day still goes in.
    await handleOwnerLedger(env, { action: "set_account", userId: "user_backwards", enabled: true }, NOW);
    const backwards = overflowBatch.map((entry, i) => ({ ...entry, firstSeenAt: NOW - i * 1000 }));
    const late = { ...overflowBatch[0]!, key: "late", firstSeenAt: NOW - 2 * AGENT_LEDGER_SESSION_WINDOW_MS };
    const outOfOrder = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", "user_backwards", { method: "POST", body: { entries: [...backwards, late] } }),
      env,
      NOW,
    );
    expect(await outOfOrder.json()).toMatchObject({ accepted: AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY + 1, ignored: 3 });

    // Account mismatch guard on POST and DELETE prevents cross-account writes/deletes
    const mismatchPost = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: { expectedUserId: "user_other", entries: [] },
      }),
      env,
      NOW,
    );
    expect(mismatchPost.status).toBe(409);
    const mismatchDelete = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries?expectedUserId=user_other", userId, { method: "DELETE" }),
      env,
      NOW,
    );
    expect(mismatchDelete.status).toBe(409);

    // Self-service delete wipes entries, preserves access row + daily write counter,
    // and advances `clear_generation` so offline pre-clear retries cannot resurrect wiped entries
    // while clock-skewed post-clear machines can still upload cleanly.
    const delRes = await handleAccountLedgerRequest(
      await authedRequest(`/account/ledger/entries?expectedUserId=${userId}`, userId, { method: "DELETE" }),
      env,
      NOW,
    );
    expect(await delRes.json()).toEqual({ ok: true, deleted: AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY + 1, clearGeneration: 1 });
    expect(sqlite.rows("select * from account_ledger_access where user_id = ?", userId)).toHaveLength(1);
    expect(sqlite.rows("select count from agent_feedback_ledger_days where user_id = ?", userId)[0]?.count).toBe(AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY);

    const staleGenRes = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: {
          expectedUserId: userId,
          clearGeneration: 0,
          entries: [
            { sessionId: "s-pre", key: "stale-after-clear", category: "cli", source: "agent_friction", status: "open", severity: "papercut", surface: "daex", summary: "stale", updatedAt: NOW + 60_000, firstSeenAt: NOW + 60_000 },
          ],
        },
      }),
      env,
      NOW + 1_000,
    );
    expect(await staleGenRes.json()).toMatchObject({ accepted: 0, ignored: 1, deferredByQuota: 0, clearGeneration: 1 });

    // Even a machine whose clock lags behind the server succeeds once it uses clearGeneration: 1.
    const postClearSkewedRes = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", userId, {
        method: "POST",
        body: {
          expectedUserId: userId,
          clearGeneration: 1,
          entries: [
            { sessionId: "s-post", key: "fresh-after-clear", category: "cli", source: "agent_friction", status: "open", severity: "papercut", surface: "daex", summary: "fresh", updatedAt: NOW - 60_000, firstSeenAt: NOW - 60_000 },
          ],
        },
      }),
      env,
      NOW + 1_000,
    );
    expect(await postClearSkewedRes.json()).toMatchObject({ accepted: 1, ignored: 0, deferredByQuota: 0, clearGeneration: 1 });
    expect(sqlite.rows("select entry_key from agent_feedback_ledger where user_id = ?", userId).map((r) => r.entry_key)).toEqual(["fresh-after-clear"]);

    // Retention cleanup deletes entries past 90 days and keeps fresh entries (using a separate account without a recent cleared_at)
    const retentionUser = "user_ret90";
    await handleOwnerLedger(env, { action: "set_account", userId: retentionUser, enabled: true }, NOW);
    const oldTs = NOW - (AGENT_LEDGER_RETENTION_DAYS + 2) * 24 * 60 * 60_000;
    await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/entries", retentionUser, {
        method: "POST",
        body: {
          entries: [
            { sessionId: "s-old", key: "old", category: "cli", source: "agent_friction", status: "open", severity: "papercut", surface: "daex", summary: "old", updatedAt: oldTs, firstSeenAt: oldTs },
            { sessionId: "s-new", key: "new", category: "cli", source: "agent_friction", status: "open", severity: "papercut", surface: "daex", summary: "new", updatedAt: NOW, firstSeenAt: NOW },
          ],
        },
      }),
      env,
      NOW,
    );
    await cleanupAgentLedger(env, NOW);
    const remaining = sqlite.rows("select entry_key from agent_feedback_ledger where user_id = ?", retentionUser);
    expect(remaining.map((r) => r.entry_key)).toEqual(["new"]);

    // Full account erasure removes entries, day counters, and access row
    await deleteAgentLedgerAccount(env.DB, userId);
    expect(sqlite.rows("select * from agent_feedback_ledger where user_id = ?", userId)).toHaveLength(0);
    expect(sqlite.rows("select * from agent_feedback_ledger_days where user_id = ?", userId)).toHaveLength(0);
    expect(sqlite.rows("select * from account_ledger_access where user_id = ?", userId)).toHaveLength(0);

    // Pre-removal token from an account with a removed local machine is refused with account_token_stale.
    const staleUser = "user_stale_ledger";
    await handleOwnerLedger(env, { action: "set_account", userId: staleUser, enabled: true }, NOW);
    sqlite.exec(
      "insert into revoked_machines (user_id, machine_key, revoked_at, reason, sign_out) values (?, ?, ?, 'removed', 1)",
      staleUser,
      "mk-removed-ledger",
      Date.now() + 60_000,
    );
    const staleRes = await handleAccountLedgerRequest(
      await authedRequest("/account/ledger/status", staleUser),
      env,
      NOW,
    );
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toMatchObject({ code: "account_token_stale" });
  });
});
