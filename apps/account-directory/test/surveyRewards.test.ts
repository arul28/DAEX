import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import {
  CLOUD_COMPUTER_HEADER,
  CLOUD_PATHS,
  CLOUD_SURVEY_REWARD_COOLDOWN_DAYS,
  CLOUD_SURVEY_REWARD_MILLI,
  CLOUD_SURVEY_REWARD_REASON,
} from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { loadAccount, type CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY_MS = 24 * 60 * 60_000;
const CLERK = "https://api.clerk.com/v1";
const RELAY = "https://relay.test";
const GOOD_FEEDBACK = "Copilot needs persistent pre-approvals so I stop clicking allow on every build command.";
const COMPUTER_A = "a".repeat(64);
const COMPUTER_B = "b".repeat(64);

function makeEnv(db: ReturnType<typeof sqliteD1>): CloudEnv {
  return {
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLERK_SECRET_KEY: "sk_test_survey",
    CLOUD_CHAT_MASTER_KEY: "hmac-secret-survey-test",
    PUSH_RELAY_URL: RELAY,
    DIRECTORY_AUTH_SECRET: "relay-secret-test",
    ACTIVITY_RELAY: { fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) },
    DB: db.DB,
  } as unknown as CloudEnv;
}

function stubClerkAge(agesByUser: Record<string, number>) {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(`${RELAY}/`)) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (!url.startsWith(`${CLERK}/users/`)) return realFetch(input, init);
    const userId = decodeURIComponent(url.slice(`${CLERK}/users/`.length));
    const createdAt = agesByUser[userId] ?? (NOW - 14 * DAY_MS);
    return new Response(JSON.stringify({ id: userId, created_at: createdAt }), { status: 200 });
  });
}

function seedActiveMachine(db: ReturnType<typeof sqliteD1>, userId: string, machineKey: string): void {
  db.exec(
    "insert into machines (user_id, machine_key, name, created_at, last_seen_at) values (?, ?, ?, ?, ?)",
    userId,
    machineKey,
    "MacBook Pro",
    NOW - 10 * DAY_MS,
    NOW - DAY_MS,
  );
}

async function claimReward(
  env: CloudEnv,
  args: {
    userId?: string;
    computer?: string | null;
    surveyId?: string;
    surveyKey?: "pmf" | "returning" | "early";
    answeredCount?: number;
    openResponses?: readonly string[];
    shownForMs?: number | null;
    now?: number;
  } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${await mintToken({ sub: args.userId ?? "user_alpha" })}`,
  };
  if (args.computer !== null) {
    headers[CLOUD_COMPUTER_HEADER] = args.computer ?? COMPUTER_A;
  }
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(args.now ?? NOW);
  try {
    const response = await handleCloudRequest(
      new Request(`https://directory.test${CLOUD_PATHS.surveysReward}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          surveyId: args.surveyId ?? "survey-pmf-1",
          surveyKey: args.surveyKey ?? "pmf",
          answeredCount: args.answeredCount ?? 2,
          openResponses: args.openResponses ?? [GOOD_FEEDBACK],
          ...(args.shownForMs === null ? {} : { shownForMs: args.shownForMs ?? 12_000 }),
        }),
      }),
      env,
    );
    expect(response).not.toBeNull();
    return { status: response!.status, body: await response!.json() as Record<string, unknown> };
  } finally {
    nowSpy.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /cloud/surveys/reward", () => {
  it("grants 5 earned cloud hours into cloud_earned_hours and cloud_accounts for genuine feedback", async () => {
    const db = sqliteD1();
    const env = makeEnv(db);
    seedActiveMachine(db, "user_alpha", "mach_1");
    stubClerkAge({ user_alpha: NOW - 10 * DAY_MS });

    const res = await claimReward(env);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "granted", milli: CLOUD_SURVEY_REWARD_MILLI, hours: 5 });

    const earned = db.rows("select user_id, milli, reason from cloud_earned_hours where user_id = ?", "user_alpha");
    expect(earned).toEqual([{ user_id: "user_alpha", milli: CLOUD_SURVEY_REWARD_MILLI, reason: CLOUD_SURVEY_REWARD_REASON }]);

    const account = db.rows("select earned_granted_milli from cloud_accounts where user_id = ?", "user_alpha");
    expect(account).toEqual([{ earned_granted_milli: CLOUD_SURVEY_REWARD_MILLI }]);
  });

  it.each([
    ["short filler feedback", { openResponses: ["looks good"] }, "needs_detail", "needs_detail"],
    ["repeated character gibberish", { openResponses: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }, "needs_detail", "needs_detail"],
    ["repeated word spam", { openResponses: ["great great great great great great great great"] }, "needs_detail", "needs_detail"],
    ["automated fast submit", { shownForMs: 500 }, "ineligible", "too_fast"],
    ["omitted dwell time", { shownForMs: null }, "ineligible", "too_fast"],
    ["missing physical computer header", { computer: null }, "ineligible", "computer_required"],
  ] as const)("rejects %s without crediting hours", async (_label, overrides, expectedStatus, expectedReason) => {
    const db = sqliteD1();
    const env = makeEnv(db);
    seedActiveMachine(db, "user_alpha", "mach_1");
    stubClerkAge({ user_alpha: NOW - 10 * DAY_MS });

    const res = await claimReward(env, overrides);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: expectedStatus, milli: 0, hours: 0, reason: expectedReason });
    expect(db.rows("select * from cloud_earned_hours")).toHaveLength(0);
  });

  it("refuses brand-new accounts, accounts with no product activity, and free-plan-refused accounts", async () => {
    const db = sqliteD1();
    const env = makeEnv(db);
    seedActiveMachine(db, "user_new", "mach_new");
    seedActiveMachine(db, "user_refused", "mach_refused");
    await loadAccount(env, "user_refused", NOW - 10 * DAY_MS);
    db.exec("update cloud_accounts set free_refused_at = ? where user_id = ?", NOW - DAY_MS, "user_refused");
    stubClerkAge({
      user_new: NOW - DAY_MS, // < 3 days old
      user_idle: NOW - 10 * DAY_MS, // old enough, no machines/activity
      user_refused: NOW - 10 * DAY_MS,
    });

    expect((await claimReward(env, { userId: "user_new" })).body).toMatchObject({ status: "ineligible", reason: "account_too_new" });
    expect((await claimReward(env, { userId: "user_idle" })).body).toMatchObject({ status: "ineligible", reason: "no_activity" });
    expect((await claimReward(env, { userId: "user_refused" })).body).toMatchObject({ status: "ineligible", reason: "computer_already_claimed" });
    expect(db.rows("select * from cloud_earned_hours")).toHaveLength(0);
  });

  it("blocks duplicate claims, multi-account farming on the same computer, 60d cooldown, and lifetime cap", async () => {
    const db = sqliteD1();
    const env = makeEnv(db);
    seedActiveMachine(db, "user_alpha", "mach_a");
    seedActiveMachine(db, "user_alt", "mach_b");
    stubClerkAge({
      user_alpha: NOW - 30 * DAY_MS,
      user_alt: NOW - 30 * DAY_MS,
    });

    // 1st claim succeeds.
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-1", computer: COMPUTER_A, now: NOW })).body)
      .toEqual({ status: "granted", milli: CLOUD_SURVEY_REWARD_MILLI, hours: 5 });

    // Same user & same survey is idempotently rejected.
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-1", computer: COMPUTER_A, now: NOW + 1_000 })).body)
      .toEqual({ status: "already_claimed", milli: 0, hours: 0, reason: "already_claimed" });

    // Second account on the SAME physical computer cannot farm the same survey.
    expect((await claimReward(env, { userId: "user_alt", surveyId: "s-1", computer: COMPUTER_A, now: NOW + 2_000 })).body)
      .toEqual({ status: "already_claimed", milli: 0, hours: 0, reason: "already_claimed" });

    // Different survey within 60 days is blocked by cooldown (for both same user and same computer).
    const withinCooldown = NOW + (CLOUD_SURVEY_REWARD_COOLDOWN_DAYS - 1) * DAY_MS;
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-2", computer: COMPUTER_B, now: withinCooldown })).body)
      .toEqual({ status: "ineligible", milli: 0, hours: 0, reason: "cooldown" });
    expect((await claimReward(env, { userId: "user_alt", surveyId: "s-2", computer: COMPUTER_A, now: withinCooldown })).body)
      .toEqual({ status: "ineligible", milli: 0, hours: 0, reason: "cooldown" });

    // 2nd and 3rd claims after cooldown succeed; 4th hits lifetime cap (3).
    const t2 = NOW + (CLOUD_SURVEY_REWARD_COOLDOWN_DAYS + 1) * DAY_MS;
    const t3 = t2 + (CLOUD_SURVEY_REWARD_COOLDOWN_DAYS + 1) * DAY_MS;
    const t4 = t3 + (CLOUD_SURVEY_REWARD_COOLDOWN_DAYS + 1) * DAY_MS;
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-2", computer: COMPUTER_A, now: t2 })).body.status).toBe("granted");
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-3", computer: COMPUTER_A, now: t3 })).body.status).toBe("granted");
    expect((await claimReward(env, { userId: "user_alpha", surveyId: "s-4", computer: COMPUTER_A, now: t4 })).body)
      .toEqual({ status: "ineligible", milli: 0, hours: 0, reason: "cap_reached" });

    // Account deletion preserves computer_hash so recreating an account on COMPUTER_A still hits the cap.
    await deleteCloudAccount(env, "user_alpha");
    expect((await claimReward(env, { userId: "user_alt", surveyId: "s-5", computer: COMPUTER_A, now: t4 + 2_000 })).body)
      .toEqual({ status: "ineligible", milli: 0, hours: 0, reason: "cap_reached" });
  });

  it("verifies active PostHog surveys when POSTHOG_PROJECT_TOKEN is configured and rejects fabricated IDs", async () => {
    const db = sqliteD1();
    const env = { ...makeEnv(db), POSTHOG_PROJECT_TOKEN: "phc_live_survey_check", POSTHOG_HOST: "https://posthog.test" };
    seedActiveMachine(db, "user_alpha", "mach_ph");
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(`${CLERK}/users/`)) {
        return new Response(JSON.stringify({ id: "user_alpha", created_at: NOW - 10 * DAY_MS }), { status: 200 });
      }
      if (url === "https://posthog.test/api/surveys/?token=phc_live_survey_check") {
        return new Response(JSON.stringify({
          surveys: [
            { id: "real-pmf-survey", name: "[ade:pmf] How would you feel without DAEX?", start_date: new Date(NOW - DAY_MS).toISOString(), end_date: null, archived: false },
          ],
        }), { status: 200 });
      }
      return realFetch(input, init);
    });

    const forged = await claimReward(env, { userId: "user_alpha", surveyId: "invented-id", surveyKey: "pmf" });
    expect(forged.body).toEqual({ status: "ineligible", milli: 0, hours: 0, reason: "invalid_survey" });
    expect(db.rows("select * from cloud_earned_hours")).toHaveLength(0);

    const real = await claimReward(env, { userId: "user_alpha", surveyId: "real-pmf-survey", surveyKey: "pmf" });
    expect(real.body).toEqual({ status: "granted", milli: CLOUD_SURVEY_REWARD_MILLI, hours: 5 });
  });
});
