import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleOwnerLifecycleRequest, isHeldOut, runLifecycleEmails } from "../src/lifecycleEmail/engine";
import { handleUnsubscribeRequest, runWelcomeEmails } from "../src/welcomeEmail";
import { sqliteD1 } from "./sqliteD1";

/**
 * The lifecycle email engine's guards, through the owner's route on the real
 * migrations: who may never get an email (opted out, deleted, internal,
 * already sent, over the frequency cap, held out), and that a dry run or a
 * campaign that is off sends nothing. Only the network is faked.
 */

const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);
/** The real clock's, from before the fake one: WebCrypto answers on real threads. */
const realSetTimeout = globalThis.setTimeout;

/** Moves the fake clock until `work` ends. Real time goes by between two steps, so a slow machine doesn't turn a wait for WebCrypto into hours. */
async function untilDone<T>(work: Promise<T>, stepMs = 600): Promise<T> {
  let done = false;
  const pending = work.finally(() => { done = true; });
  while (!done) {
    await vi.advanceTimersByTimeAsync(stepMs);
    if (!done) await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
  return await pending;
}
const DAY = 24 * 60 * 60_000;
const OWNER_TOKEN = "owner-token-for-test";

function environment(DB: D1Database) {
  return {
    DB,
    POSTHOG_PROJECT_TOKEN: "phc_public_project_token",
    RESEND_API_KEY: "re_test",
    CLERK_SECRET_KEY: "sk_test",
    CLOUD_CHAT_MASTER_KEY: "master-key-for-test-0123456789abcdef",
    BILLING_RETURN_ORIGIN: "https://account.ade-app.dev",
    CLOUD_OWNER_TOKEN: OWNER_TOKEN,
  };
}

const ownerCall = (env: ReturnType<typeof environment>, body: unknown, token = OWNER_TOKEN) =>
  handleOwnerLifecycleRequest(new Request("https://account.ade-app.dev/cloud/owner/lifecycle", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env);

/** Fixture accounts, picked once: the first ids the campaign holds out and sends to. */
async function pickIds(prefix: string, heldOut: boolean, count: number, campaign = "winback"): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; ids.length < count; index += 1) {
    const id = `user_${prefix}${index}`;
    if (await isHeldOut(campaign, id) === heldOut) ids.push(id);
  }
  return ids;
}

describe("lifecycle email guards", () => {
  let resendCalls: Array<{ to: string; from: string; html: string; subject: string; text: string; headers: Record<string, string> }>;
  let events: Array<{ event: string; variant: string }>;
  let clerk: Record<string, { status?: number; internal?: boolean; github?: boolean }>;
  /** Accounts whose email Resend takes while its answer times out. */
  let answerLost: Set<string>;
  /** Every Clerk account, oldest first, for the list call. */
  let clerkList: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resendCalls = [];
    events = [];
    clerk = {};
    answerLost = new Set();
    clerkList = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      if (String(url).startsWith("https://api.clerk.com/v1/users?")) {
        const query = new URL(String(url)).searchParams;
        expect(query.get("order_by")).toBe("+created_at");
        const offset = Number(query.get("offset"));
        return Response.json(clerkList.slice(offset, offset + Number(query.get("limit"))).map((id) => ({ id })));
      }
      if (String(url).startsWith("https://api.clerk.com/v1/users/")) {
        const account = decodeURIComponent(String(url).split("/").pop()!);
        if (clerk[account]?.status) return new Response("{}", { status: clerk[account]!.status });
        return Response.json({
          primary_email_address_id: "e1",
          email_addresses: [{ id: "e1", email_address: `${account}@example.test` }],
          private_metadata: clerk[account]?.internal ? { ade_internal: true } : {},
          external_accounts: clerk[account]?.github ? [{ provider: "oauth_github", provider_user_id: "501", username: "octo", verification: { status: "verified" } }] : [],
        });
      }
      if (String(url) === "https://api.resend.com/emails") {
        const body = JSON.parse(String(init.body));
        resendCalls.push({
          to: String(body.to[0]).split("@")[0]!,
          from: String(body.from),
          html: String(body.html),
          subject: String(body.subject),
          text: String(body.text),
          headers: body.headers,
        });
        if (answerLost.has(String(body.to[0]).split("@")[0]!)) throw new DOMException("timed out", "TimeoutError");
        return new Response("{}", { status: 200 });
      }
      if (String(url).includes("/i/v0/e/")) {
        const body = JSON.parse(String(init.body));
        events.push({ event: body.event, variant: body.properties.variant });
      }
      return Response.json({});
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a dry run and an off campaign send nothing; confirm sends once, and only to accounts every guard passes", async () => {
    const data = sqliteD1();
    const env = environment(data.DB);
    const [ok, optedOut, categoryOut, gone, erased, team, welcomed, busy, welcoming] = await pickIds("a", false, 9);
    const [held] = await pickIds("h", true, 1);
    const all = [ok, optedOut, categoryOut, gone, erased, team, welcomed, busy, welcoming, held] as string[];
    data.exec("insert into email_opt_outs (user_id, opted_out_at) values (?, ?)", optedOut, NOW - DAY);
    data.exec("insert into email_category_opt_outs (user_id, category, opted_out_at) values (?, 'winback', ?)", categoryOut, NOW - DAY);
    data.exec("insert into account_erasures (user_id, deleted_at) values (?, ?)", erased, NOW - 60_000);
    clerk[gone!] = { status: 404 };
    clerk[team!] = { internal: true };
    // The day-2 welcome email a day ago: inside the 3-day cap.
    data.exec("insert into welcome_emails (user_id, signed_up_at, due_at, finished_at, outcome) values (?, ?, ?, ?, 'sent')", welcomed, NOW - 3 * DAY, NOW - 2 * DAY, NOW - DAY);
    // The welcome email being sent right now (claimed, not finished): counts too.
    data.exec("insert into welcome_emails (user_id, signed_up_at, due_at, claimed_at, attempts) values (?, ?, ?, ?, 1)", welcoming, NOW - DAY, NOW, NOW - 60_000);
    // Two other lifecycle emails this week, neither in the last 3 days: the 7-day cap of 2.
    data.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values (?, 'weekly_digest', '2026-W47', 'sent', ?, ?)", busy, NOW - 6 * DAY, NOW - 6 * DAY);
    data.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values (?, 'no_computer_day3', '', 'sent', ?, ?)", busy, NOW - 4 * DAY, NOW - 4 * DAY);
    const logBefore = data.rows("select * from lifecycle_email_log order by user_id, campaign_id");

    expect((await ownerCall(env, { action: "send", campaign: "winback", userIds: all }, "wrong")).status).toBe(401);

    // A dry run: what would happen, and nothing happens.
    const dry = await (await ownerCall(env, { action: "send", campaign: "winback", userIds: all })).json() as { dryRun: boolean; recipients: Array<{ userId: string; result: string; reason?: string }> };
    expect(dry.dryRun).toBe(true);
    const outcome = (list: typeof dry.recipients) => Object.fromEntries(list.map((entry) => [entry.userId, entry.reason ? `${entry.result}:${entry.reason}` : entry.result]));
    expect(outcome(dry.recipients)).toEqual({
      [ok!]: "would_send",
      [optedOut!]: "skipped:opted_out",
      [categoryOut!]: "skipped:category_opted_out",
      [gone!]: "skipped:deleted",
      [erased!]: "skipped:deleted",
      [team!]: "skipped:internal",
      [welcomed!]: "skipped:frequency_cap",
      [busy!]: "skipped:frequency_cap",
      [welcoming!]: "skipped:frequency_cap",
      [held!]: "would_hold_out",
    });
    expect(resendCalls).toEqual([]);
    expect(events).toEqual([]);
    expect(data.rows("select * from lifecycle_email_log order by user_id, campaign_id")).toEqual(logBefore);

    // confirm with the campaign off: refused, nothing sent.
    expect((await ownerCall(env, { action: "send", campaign: "winback", userIds: all, confirm: true })).status).toBe(409);
    expect(resendCalls).toEqual([]);

    expect((await ownerCall(env, { action: "set", campaign: "winback", enabled: true })).status).toBe(200);
    const sent = await (await ownerCall(env, { action: "send", campaign: "winback", userIds: all, confirm: true })).json() as typeof dry;
    expect(outcome(sent.recipients)).toMatchObject({ [ok!]: "sent", [held!]: "held_out", [welcomed!]: "skipped:frequency_cap", [busy!]: "skipped:frequency_cap" });
    expect(resendCalls.map((call) => call.to)).toEqual([ok]);
    expect(resendCalls[0]!.from).toBe("DAEX Support <support@daex.dev>");
    expect(events.sort((a, b) => a.variant.localeCompare(b.variant))).toEqual([
      { event: "ade_lifecycle_email_sent", variant: "held_out" },
      { event: "ade_lifecycle_email_sent", variant: "sent" },
    ]);
    // A deleted account gets no row written back.
    expect(data.rows("select user_id from lifecycle_email_log where user_id in (?, ?)", gone, erased)).toEqual([]);

    // The same list again: nobody gets it twice, the held-out account included.
    const again = await (await ownerCall(env, { action: "send", campaign: "winback", userIds: all, confirm: true })).json() as typeof dry;
    expect(outcome(again.recipients)).toMatchObject({ [ok!]: "skipped:already_sent", [held!]: "skipped:already_held_out" });
    expect(resendCalls.map((call) => call.to)).toEqual([ok]);
  });

  it("the unsubscribe page stops one category or all tips, and the next send honours it", async () => {
    const data = sqliteD1();
    const env = environment(data.DB);
    const [first, second, third] = await pickIds("u", false, 3);
    await ownerCall(env, { action: "set", campaign: "winback", enabled: true });
    // Earlier campaigns wrote rows for these accounts (an unsubscribe needs one).
    for (const id of [first, second]) {
      data.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values (?, 'weekly_digest', '2026-W40', 'sent', ?, ?)", id, NOW - 60 * DAY, NOW - 60 * DAY);
    }
    // The link of the email `third` gets carries its category.
    await ownerCall(env, { action: "send", campaign: "winback", userIds: [third], confirm: true });
    expect(resendCalls.map((call) => call.to)).toEqual([third]);
    const { unsubscribeUrl } = await import("../src/welcomeEmail");
    const link = async (id: string) => unsubscribeUrl(env, "https://account.ade-app.dev", id, "winback");

    // "Stop come-back reminders" for `first`; a one-click POST (no scope) for `second` stops all tips.
    const categoryLink = new URL(await link(first!));
    categoryLink.searchParams.set("scope", "category");
    expect((await handleUnsubscribeRequest(new Request(categoryLink, { method: "POST" }), env)).status).toBe(200);
    expect((await handleUnsubscribeRequest(new Request(await link(second!), { method: "POST" }), env)).status).toBe(200);
    expect(data.rows("select user_id, category from email_category_opt_outs")).toEqual([{ user_id: first, category: "winback" }]);
    expect(data.rows("select user_id from email_opt_outs")).toEqual([{ user_id: second }]);

    const answer = await (await ownerCall(env, { action: "send", campaign: "winback", userIds: [first, second], confirm: true })).json() as { recipients: Array<{ result: string; reason?: string }> };
    expect(answer.recipients.map((entry) => entry.reason)).toEqual(["category_opted_out", "opted_out"]);
    expect(resendCalls.map((call) => call.to)).toEqual([third]);
  });

  it("launch_live: every eligible Clerk account, no holdout, the launch exclusions, a log row per send, and no send without the Product Hunt link", async () => {
    const data = sqliteD1();
    const env = environment(data.DB);
    // More emails in one day than the free Resend plan has room for: the owner lifts the soft cap first.
    data.exec("insert into cloud_settings (key, value, updated_at) values ('resend_daily_soft_cap', 'off', 1)");
    const [ok, optedOut, newsOut, team, winbackSent, winbackHeld, recentLifecycle, oldLifecycle, recentWelcome, pendingWelcome, oldWelcome] = await pickIds("l", false, 11, "launch_live");
    // In the 10% every other campaign holds out: this one has no holdout, so it gets the email.
    const [held] = await pickIds("lh", true, 1, "launch_live");
    const named = [ok, held, optedOut, newsOut, team, winbackSent, winbackHeld, recentLifecycle, oldLifecycle, recentWelcome, pendingWelcome, oldWelcome] as string[];
    const filler = Array.from({ length: 45 }, (_, index) => `user_fill${index}`);
    clerkList = [...named, ...filler];
    data.exec("insert into email_opt_outs (user_id, opted_out_at) values (?, ?)", optedOut, NOW - 30 * DAY);
    data.exec("insert into email_category_opt_outs (user_id, category, opted_out_at) values (?, 'product_news', ?)", newsOut, NOW - 30 * DAY);
    clerk[team!] = { internal: true };
    const logRow = "insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values (?, ?, ?, ?, ?, ?)";
    data.exec(logRow, winbackSent, "winback", "", "sent", NOW - 9 * DAY, NOW - 9 * DAY);
    data.exec(logRow, winbackHeld, "winback", "", "held_out", NOW - 9 * DAY, null);
    data.exec(logRow, recentLifecycle, "weekly_digest", "2026-W48", "sent", NOW - 5 * DAY, NOW - 5 * DAY);
    data.exec(logRow, oldLifecycle, "weekly_digest", "2026-W46", "sent", NOW - 10 * DAY, NOW - 10 * DAY);
    const welcomeRow = "insert into welcome_emails (user_id, signed_up_at, due_at, finished_at, outcome) values (?, ?, ?, ?, ?)";
    data.exec(welcomeRow, recentWelcome, NOW - 5 * DAY, NOW - 4 * DAY, NOW - 4 * DAY, "sent");
    data.exec(welcomeRow, pendingWelcome, NOW - 60_000, NOW + DAY, null, null);
    data.exec(welcomeRow, oldWelcome, NOW - 20 * DAY, NOW - 19 * DAY, NOW - 19 * DAY, "sent");
    const logBefore = data.rows("select * from lifecycle_email_log order by user_id, campaign_id");
    const expected = {
      [ok!]: "sent",
      [held!]: "sent",
      [oldLifecycle!]: "sent",
      [oldWelcome!]: "sent",
      [optedOut!]: "skipped:opted_out",
      [newsOut!]: "skipped:category_opted_out",
      [team!]: "skipped:internal",
      [winbackSent!]: "skipped:winback_recipient",
      [winbackHeld!]: "skipped:winback_held_out",
      [recentLifecycle!]: "skipped:recent_lifecycle_email",
      [recentWelcome!]: "skipped:recent_welcome_email",
      [pendingWelcome!]: "skipped:welcome_pending",
    };
    type Page = { dryRun: boolean; listed: number; nextOffset: number | null; from: string; holdout: boolean; preview?: { subject: string; text: string }; recipients: Array<{ userId: string; result: string; reason?: string }> };
    const outcome = (list: Page["recipients"]) => Object.fromEntries(list.map((entry) => [entry.userId, entry.reason ? `${entry.result}:${entry.reason}` : entry.result]));
    const run = async (extra: Record<string, unknown>) => {
      const pages: Page[] = [];
      for (let offset: number | null = 0; offset !== null; offset = pages.at(-1)!.nextOffset) {
        // A real send spaces its emails (Resend's rate limit): move the fake clock until the page answers.
        const response = await untilDone(ownerCall(env, { action: "send", campaign: "launch_live", offset, ...extra }));
        expect(response.status).toBe(200);
        pages.push(await response.json() as Page);
      }
      return pages;
    };

    // The dry run: every page read, what each account would get, and nothing happens.
    const dry = await run({});
    expect(dry.map((page) => [page.listed, page.nextOffset])).toEqual([[50, 50], [7, null]]);
    expect(dry[0]!).toMatchObject({ dryRun: true, holdout: false, from: "DAEX Support <support@daex.dev>" });
    expect(dry[0]!.preview!.subject).toBe("DAEX is now fully public at daex.dev");
    expect(dry[0]!.preview!.text).toContain("we're live on Product Hunt today:\n[PH_LINK]\n");
    expect(dry[0]!.preview!.text).toContain("/email/unsubscribe?u=<account id>&t=<signature>&c=product_news");
    const dryOutcomes = outcome(dry.flatMap((page) => page.recipients));
    expect(dryOutcomes).toEqual({
      ...Object.fromEntries(Object.entries(expected).map(([id, value]) => [id, value === "sent" ? "would_send" : value])),
      ...Object.fromEntries(filler.map((id) => [id, "would_send"])),
    });
    expect(resendCalls).toEqual([]);
    expect(events).toEqual([]);
    expect(data.rows("select * from lifecycle_email_log order by user_id, campaign_id")).toEqual(logBefore);

    // No real send without the link, or with the placeholder, even with the campaign on.
    await ownerCall(env, { action: "set", campaign: "launch_live", enabled: true });
    expect((await ownerCall(env, { action: "send", campaign: "launch_live", confirm: true })).status).toBe(400);
    expect((await ownerCall(env, { action: "send", campaign: "launch_live", confirm: true, phLink: "[PH_LINK]" })).status).toBe(400);
    expect((await ownerCall(env, { action: "send", campaign: "launch_live", confirm: true, phLink: "https://daex.dev/" })).status).toBe(400);
    expect(resendCalls).toEqual([]);
    expect(data.rows("select * from lifecycle_email_log order by user_id, campaign_id")).toEqual(logBefore);

    const phLink = "https://www.producthunt.com/products/daex";
    const sent = await run({ confirm: true, phLink });
    expect(outcome(sent.flatMap((page) => page.recipients))).toEqual({ ...expected, ...Object.fromEntries(filler.map((id) => [id, "sent"])) });
    const sentTo = [ok, held, oldLifecycle, oldWelcome, ...filler].sort();
    expect(resendCalls.map((call) => call.to).sort()).toEqual(sentTo);
    // Every send is a normal log row, so the shared cap and the unsubscribe page see it.
    expect(data.rows("select user_id from lifecycle_email_log where campaign_id = 'launch_live' and outcome = 'sent' order by user_id").map((row) => row.user_id)).toEqual(sentTo);
    const email = resendCalls.find((call) => call.to === ok)!;
    expect(email.from).toBe("DAEX Support <support@daex.dev>");
    expect(email.subject).toBe("DAEX is now fully public at daex.dev");
    expect(email.text).toContain(`we're live on Product Hunt today:\n${phLink}\n`);
    expect(email.text).not.toContain("PH_LINK");
    expect(email.html).toContain(`href="${phLink}"`);
    expect(email.headers["List-Unsubscribe"]).toMatch(/^<https:\/\/account\.ade-app\.dev\/email\/unsubscribe\?u=.+&c=product_news>$/);
    expect(email.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(events.every((event) => event.variant === "sent")).toBe(true);

    // A second run emails nobody twice.
    const again = await run({ confirm: true, phLink });
    expect(again.flatMap((page) => page.recipients).filter((entry) => entry.result === "sent")).toEqual([]);
    expect(resendCalls).toHaveLength(sentTo.length);
  });

  it("day-1 nudges: each reaches only its stall point, never an active (on the server or a computer of its own), opted-out or welcomed account, once, and holds back the welcome email", async () => {
    // A tick of the lifecycle cron (minute 7) and, later, of the welcome email's (minute 4).
    const tick = Date.UTC(2026, 11, 2, 15, 7, 0);
    vi.setSystemTime(tick);
    const HOUR = 60 * 60_000;
    const data = sqliteD1();
    const env = environment(data.DB);
    const [bare, bareOptedOut, bareCategoryOut, bareWelcomed, bareTooOld, bareTooNew, bareWorked, removedComputer] = await pickIds("b", false, 8, "no_computer_day1");
    const [bareHeld] = await pickIds("bh", true, 1, "no_computer_day1");
    const [cloud, project, cloudChatted, desktopOld, freeModels, laned, paidTurn, launched, cloudInternal, refusedOnly, desktopIdle, desktopChatted] = await pickIds("c", false, 12, "no_chat_day1");
    const signup = (id: string, ageMs: number, welcome?: "sent") =>
      data.exec("insert into welcome_emails (user_id, signed_up_at, due_at, finished_at, outcome) values (?, ?, ?, ?, ?)",
        id, tick - ageMs, tick - ageMs + DAY, welcome ? tick - ageMs + DAY : null, welcome ?? null);
    for (const id of [bare, bareOptedOut, bareCategoryOut, bareHeld, bareWorked, removedComputer, cloud, project, cloudChatted, desktopOld, freeModels, laned, paidTurn, launched, cloudInternal, refusedOnly, desktopIdle, desktopChatted]) signup(id!, 20 * HOUR);
    signup(bareWelcomed!, 20 * HOUR, "sent");
    signup(bareTooOld!, 37 * HOUR);
    signup(bareTooNew!, 17 * HOUR);
    data.exec("insert into email_opt_outs (user_id, opted_out_at) values (?, ?)", bareOptedOut, tick - HOUR);
    data.exec("insert into email_category_opt_outs (user_id, category, opted_out_at) values (?, 'onboarding', ?)", bareCategoryOut, tick - HOUR);
    clerk[cloudInternal!] = { internal: true };
    // Work with nothing set up: a DAEX Free Models call on a computer that is gone.
    data.exec("insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at) values (?, 'chat-x', ?, ?)", bareWorked, tick - HOUR, tick - HOUR);
    // Set up on DAEX Cloud: the computer's brain signs in as a machine with the computer's key.
    const cloudComputer = (id: string, key: string) => {
      data.exec("insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, machine_key) values (?, ?, 'small', 2, 4, 20, 1000, 'running', ?, ?, ?)",
        `inst-${id}`, id, tick - HOUR, tick - HOUR, key);
      data.exec("insert into machines (user_id, machine_key, last_seen_at, created_at) values (?, ?, ?, ?)", id, key.toUpperCase(), tick, tick - HOUR);
    };
    for (const id of [cloud, cloudChatted, freeModels, paidTurn, launched, cloudInternal, refusedOnly]) cloudComputer(id!, `mk-${id}`);
    for (const id of [project, laned]) {
      data.exec("insert into account_projects (id, user_id, host, repo_key, owner, name, added_at, change_seq, updated_at) values (?, ?, 'github.com', 'repo:github.com/acme/web', 'acme', 'web', ?, 1, ?)", `p-${id}`, id, tick - HOUR, tick - HOUR);
    }
    // Computers of their own: their chats never reach the server, so each says on its heartbeat
    // whether an agent ran there (`chat_started`). One too old to say keeps its account out.
    data.exec("insert into machines (user_id, machine_key, last_seen_at, created_at) values (?, 'mk-laptop', ?, ?)", desktopOld, tick, tick - HOUR);
    data.exec("insert into machines (user_id, machine_key, last_seen_at, created_at, chat_started) values (?, 'mk-laptop', ?, ?, 0)", desktopIdle, tick, tick - HOUR);
    data.exec("insert into machines (user_id, machine_key, last_seen_at, created_at, chat_started) values (?, 'mk-laptop', ?, ?, 1)", desktopChatted, tick, tick - HOUR);
    // A computer removed from the account: its row (and its answer) is gone, a revocation stays.
    data.exec("insert into revoked_machines (user_id, machine_key, revoked_at, reason) values (?, 'mk-laptop', ?, 'removed')", removedComputer, tick - HOUR);
    // The work the server sees.
    data.exec("insert into cloud_chat_copies (user_id, machine_key, chat_id, r2_key, updated_at) values (?, ?, 'chat-1', 'r2/chat-1', ?)", cloudChatted, `mk-${cloudChatted}`, tick - HOUR);
    data.exec("insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at) values (?, 'chat-2', ?, ?)", freeModels, tick - HOUR, tick - HOUR);
    data.exec("insert into account_lane_index (user_id, machine_key, lane_id, name, is_primary, updated_at) values (?, 'mk-web', 'lane-2', 'fix-login', 0, ?)", laned, tick - HOUR);
    data.exec("insert into account_spend_turns (user_id, turn_key, repo_key, provider, cost_usd, finished_at, updated_at) values (?, 't-1', 'repo:github.com/acme/web', 'openai', 0.01, ?, ?)", paidTurn, tick - HOUR, tick - HOUR);
    // A refused DAEX Free Models call, the UTC day after sign-up: the only trace is the account's day count.
    data.exec("insert into cloud_sponsored_days (day, user_id, kind, count) values ('2026-12-02', ?, 'fm_refused:free_models_consent:gate', 1)", refusedOnly);
    data.exec("insert into cloud_launches (launch_id, user_id, state, kind, created_at, updated_at, expires_at) values (?, ?, 'running', 'chat', ?, ?, ?)", `l-${launched}`, launched, tick - HOUR, tick - HOUR, tick + DAY);

    const runTick = (at: number) => untilDone(runLifecycleEmails(env, at));
    const log = () => Object.fromEntries(data.rows("select user_id, campaign_id, outcome from lifecycle_email_log order by user_id")
      .map((row) => [row.user_id as string, `${row.campaign_id as string}:${row.outcome as string}`]));

    // Both off (every campaign starts off): nothing read, written or sent.
    await runTick(tick);
    expect(resendCalls).toEqual([]);
    expect(log()).toEqual({});

    await ownerCall(env, { action: "set", campaign: "no_computer_day1", enabled: true });
    await ownerCall(env, { action: "set", campaign: "no_chat_day1", enabled: true });
    await runTick(tick);
    expect(log()).toEqual({
      [bare!]: "no_computer_day1:sent",
      [bareHeld!]: "no_computer_day1:held_out",
      [bareOptedOut!]: "no_computer_day1:skipped_opted_out",
      [bareCategoryOut!]: "no_computer_day1:skipped_category_opted_out",
      [cloud!]: "no_chat_day1:sent",
      [project!]: "no_chat_day1:sent",
      [desktopIdle!]: "no_chat_day1:sent",
      [cloudInternal!]: "no_chat_day1:skipped_internal",
    });
    expect(resendCalls.map((call) => call.to).sort()).toEqual([bare, cloud, project, desktopIdle].sort());
    const byTo = (id: string) => resendCalls.find((call) => call.to === id)!;
    const setUp = byTo(bare!);
    expect(setUp.from).toBe("DAEX Support <support@daex.dev>");
    expect(setUp.text).toContain("https://app.ade-app.dev/?utm_source=email&utm_medium=lifecycle&utm_campaign=no_computer_day1");
    expect(setUp.text).toContain("https://daex.dev/?utm_source=email&utm_medium=lifecycle&utm_campaign=no_computer_day1");
    expect(setUp.html).toContain('href="https://app.ade-app.dev/?utm_source=email&amp;utm_medium=lifecycle&amp;utm_campaign=no_computer_day1"');
    // DAEX Cloud (its brain's machine row is the cloud computer's) gets the browser link; a computer of its own doesn't.
    const chat = byTo(cloud!);
    expect(chat.text).toContain("https://app.ade-app.dev/?utm_source=email&utm_medium=lifecycle&utm_campaign=no_chat_day1");
    const desktopChat = byTo(desktopIdle!);
    expect(desktopChat.subject).toBe(chat.subject);
    expect(desktopChat.text).not.toContain("utm_campaign=no_chat_day1");
    for (const email of [setUp, chat, desktopChat]) {
      // The onboarding category's signed unsubscribe link, and the one-click headers.
      expect(email.headers["List-Unsubscribe"]).toMatch(/^<https:\/\/account\.ade-app\.dev\/email\/unsubscribe\?u=.+&c=onboarding>$/);
      expect(email.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      expect(email.text).toMatch(/Unsubscribe: https:\/\/account\.ade-app\.dev\/email\/unsubscribe\?u=.+&c=onboarding$/);
    }
    expect(events.filter((event) => event.event === "ade_lifecycle_email_sent").map((event) => event.variant).sort()).toEqual(["held_out", "sent", "sent", "sent", "sent"]);

    // The next ticks email nobody twice.
    await runTick(tick + 10 * 60_000);
    await runTick(tick + 3 * HOUR);
    expect(resendCalls).toHaveLength(4);

    // The welcome email comes due at 24 hours: a nudge that went holds it back (one tip email in 3 days);
    // the held-out account gets it, so the holdout compares the nudge with the welcome email. An account
    // that already ran an agent (its own computer says so, or the server saw it) gets none.
    const welcomeTick = tick + 5 * HOUR - 3 * 60_000;
    vi.setSystemTime(welcomeTick);
    await runWelcomeEmails(env, welcomeTick);
    const welcome = Object.fromEntries(data.rows("select user_id, outcome from welcome_emails where user_id in (?, ?, ?, ?, ?)", bare, bareHeld, cloud, desktopChatted, freeModels)
      .map((row) => [row.user_id as string, row.outcome as string]));
    expect(welcome).toEqual({ [bare!]: "skipped_cap", [cloud!]: "skipped_cap", [bareHeld!]: "sent", [desktopChatted!]: "skipped_active", [freeModels!]: "skipped_active" });
    expect(resendCalls.map((call) => call.to)).toContain(bareHeld);
    expect(resendCalls.filter((call) => call.to === bare)).toHaveLength(1);
  });

  it("no_github_day1 reaches only accounts whose free credits wait for GitHub, and never sends one account two day-1 emails", async () => {
    const tick = Date.UTC(2026, 11, 2, 15, 7, 0);
    vi.setSystemTime(tick);
    const HOUR = 60 * 60_000;
    const data = sqliteD1();
    const env = environment(data.DB);
    const [bare, setUp, connected, claimed, linkedInClerk, paid, blocked, refused, worked, tooNew, released, lost] = await pickIds("g", false, 12, "no_github_day1");
    const all = [bare, setUp, connected, claimed, linkedInClerk, paid, blocked, refused, worked, tooNew, released, lost] as string[];
    const signup = (id: string, ageMs: number) =>
      data.exec("insert into welcome_emails (user_id, signed_up_at, due_at) values (?, ?, ?)", id, tick - ageMs, tick - ageMs + DAY);
    for (const id of all) {
      signup(id, id === released ? 35 * HOUR : 20 * HOUR);
      data.exec("insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at, free_github_hold) values (?, ?, 0, ?, ?, ?, ?, ?)",
        id, id === paid ? "paid" : "free", tick, tick + 30 * DAY, tick, tick, id === tooNew ? "github_too_new" : id === released ? null : "no_github");
    }
    // Matches `no_chat_day1` as well: a project and no work. `bare` matches `no_computer_day1` as well.
    data.exec("insert into account_projects (id, user_id, host, repo_key, owner, name, added_at, change_seq, updated_at) values ('p-1', ?, 'github.com', 'repo:github.com/acme/web', 'acme', 'web', ?, 1, ?)", setUp, tick - HOUR, tick - HOUR);
    data.exec("insert into github_app_grants (user_id, github_user_id, github_login, access_token_sealed, access_token_sha256, access_expires_at, origin, state, generation, created_at, updated_at) values (?, 61, 'a', 'x', 'x', 1, 'web_flow', 'active', 1, ?, ?)", connected, tick, tick);
    data.exec("insert into cloud_free_github_claims (github_user_id, user_id, claimed_at) values (62, ?, ?)", claimed, tick);
    clerk[linkedInClerk!] = { github: true };
    answerLost.add(lost!);
    data.exec("insert into cloud_blocks (user_id, reason, created_at) values (?, 'abuse', ?)", blocked, tick);
    data.exec("update cloud_accounts set free_refused_at = ? where user_id = ?", tick, refused);
    data.exec("insert into cloud_free_model_chats (user_id, chat_id, first_at, last_at) values (?, 'chat-1', ?, ?)", worked, tick - HOUR, tick - HOUR);
    const runTick = async (at: number) => {
      vi.setSystemTime(at);
      await untilDone(runLifecycleEmails(env, at));
    };

    await ownerCall(env, { action: "set", campaign: "no_github_day1", enabled: true });
    await runTick(tick);
    expect(resendCalls.map((call) => call.to).sort()).toEqual([bare, setUp, lost].sort());
    expect(data.rows("select outcome from lifecycle_email_log where user_id = ?", linkedInClerk)).toEqual([{ outcome: "skipped_github_settled" }]);
    expect(resendCalls[0]!.text).toContain("https://app.ade-app.dev/?cloudPlan=free&utm_source=email&utm_medium=lifecycle&utm_campaign=no_github_day1");
    expect(resendCalls[0]!.headers["List-Unsubscribe"]).toContain("c=onboarding");

    // Every day-1 campaign on, for the rest of the window: the ones already emailed get no other email (a lost answer's own retry goes under its first idempotency key).
    await ownerCall(env, { action: "set", campaign: "no_computer_day1", enabled: true });
    await ownerCall(env, { action: "set", campaign: "no_chat_day1", enabled: true });
    for (const hours of [0.5, 3, 8, 15]) await runTick(tick + hours * HOUR);
    const perAccount = new Map<string, Set<string>>();
    for (const call of resendCalls) perAccount.set(call.to, (perAccount.get(call.to) ?? new Set()).add(call.subject));
    expect([bare, setUp, lost].map((id) => resendCalls.filter((call) => call.to === id).length > 0 && perAccount.get(id!)!.size)).toEqual([1, 1, 1]);
    expect(Math.max(...[...perAccount.values()].map((subjects) => subjects.size))).toBe(1);
  });

  it("no_github_unlocked: only Free accounts the GitHub rule stopped and that never came back, once each, and nothing while the gate is closed or new computers are paused", async () => {
    const now = Date.UTC(2026, 11, 26, 15, 0, 0);
    const unlocked = Date.UTC(2026, 11, 23, 3, 52, 21);
    vi.setSystemTime(now);
    const data = sqliteD1();
    const env = environment(data.DB);
    // More emails in one day than the free Resend plan has room for: the owner lifts the soft cap first.
    data.exec("insert into cloud_settings (key, value, updated_at) values ('resend_daily_soft_cap', 'off', 1)");
    const reached = ["ok", "dormantComputer", "lost", "lostAgain", ...Array.from({ length: 50 }, (_, index) => `fill${index}`)].map((name) => `user_${name}`);
    // In the 10% other campaigns hold out: this one has no holdout.
    reached.push(...await pickIds("uh", true, 1, "no_github_unlocked"));
    const skipped = { optedOut: "opted_out", winbackOut: "category_opted_out", team: "internal", clerkLinked: "github_linked", capped: "frequency_cap" };
    const outside = ["paid", "gifted", "deleted", "blocked", "refused", "connected", "claimed", "tooNew", "returned", "cloudUser", "active", "signedUpAfter"];
    for (const id of [...reached, ...[...Object.keys(skipped), ...outside].map((name) => `user_${name}`)]) {
      const createdAt = id === "user_signedUpAfter" ? unlocked + 1 : unlocked - 10 * DAY;
      data.exec("insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at, free_github_hold) values (?, ?, 0, ?, ?, ?, ?, ?)",
        id, id === "user_paid" ? "paid" : "free", now, now + 30 * DAY, createdAt, createdAt, id === "user_tooNew" ? "github_too_new" : id === "user_returned" ? null : "no_github");
    }
    data.exec("update cloud_accounts set comp_plan = 'pro' where user_id = 'user_gifted'");
    data.exec("update cloud_accounts set deleted_at = ? where user_id = 'user_deleted'", now);
    data.exec("update cloud_accounts set free_refused_at = ? where user_id = 'user_refused'", now);
    data.exec("insert into cloud_blocks (user_id, reason, created_at) values ('user_blocked', 'abuse', ?)", now);
    data.exec("insert into github_app_grants (user_id, github_user_id, github_login, access_token_sealed, access_token_sha256, access_expires_at, origin, state, generation, created_at, updated_at) values ('user_connected', 61, 'a', 'x', 'x', 1, 'web_flow', 'active', 1, ?, ?)", now, now);
    data.exec("insert into cloud_free_github_claims (github_user_id, user_id, claimed_at) values (62, 'user_claimed', ?)", now);
    data.exec("insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, updated_at) values ('i-1', 'user_cloudUser', 'small', 2, 4, 20, 1000, 'deleted', ?1, ?1, ?1)", unlocked - 9 * DAY);
    const machine = "insert into machines (user_id, machine_key, name, last_seen_at, created_at) values (?, ?, 'Mac', ?, ?)";
    data.exec(machine, "user_active", "mk-1", unlocked + DAY, unlocked - 9 * DAY);
    data.exec(machine, "user_dormantComputer", "mk-2", unlocked - 5 * DAY, unlocked - 9 * DAY);
    data.exec("insert into email_opt_outs (user_id, opted_out_at) values ('user_optedOut', ?)", now - DAY);
    data.exec("insert into email_category_opt_outs (user_id, category, opted_out_at) values ('user_winbackOut', 'winback', ?)", now - DAY);
    data.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values ('user_capped', 'weekly_digest', '2026-W51', 'sent', ?, ?)", now - DAY, now - DAY);
    clerk.user_team = { internal: true };
    clerk.user_clerkLinked = { github: true };
    answerLost.add("user_lost").add("user_lostAgain");

    type Page = { listed: number; nextAfter: string | null; preview?: { subject: string; text: string; html: string }; recipients: Array<{ userId: string; result: string; reason?: string }> };
    const run = async (extra: Record<string, unknown> = {}, worker = env) => {
      const pages: Page[] = [];
      for (let after: string | null | undefined; after !== null; after = pages.at(-1)!.nextAfter) {
        const response = await untilDone(ownerCall(worker, { action: "send", campaign: "no_github_unlocked", ...(after ? { after } : {}), ...extra }));
        expect(response.status).toBe(200);
        pages.push(await response.json() as Page);
      }
      const recipients = pages.flatMap((page) => page.recipients);
      return { pages, outcomes: Object.fromEntries(recipients.map((entry) => [entry.userId, entry.reason ? `${entry.result}:${entry.reason}` : entry.result])) };
    };
    const expected = (outcome: string) => ({
      ...Object.fromEntries(reached.map((id) => [id, outcome])),
      ...Object.fromEntries(Object.entries(skipped).map(([name, reason]) => [`user_${name}`, `skipped:${reason}`])),
    });
    const logged = () => data.rows("select user_id from lifecycle_email_log where campaign_id = 'no_github_unlocked'");

    // The spend backstop can close the gate again: the letter would be untrue, so nobody is emailed or settled.
    await ownerCall(env, { action: "set", campaign: "no_github_unlocked", enabled: true });
    expect((await run({ confirm: true })).outcomes.user_ok).toBe("retry_later:github_gate_closed");
    expect(logged().map((row) => row.user_id)).not.toContain("user_ok");
    data.exec("delete from lifecycle_email_log where campaign_id = 'no_github_unlocked'");
    data.exec("insert into cloud_settings (key, value, updated_at) values ('free_github_gate', 'open', ?)", now);
    const pausedEnv = { ...env, CLOUD_CREATES_PAUSED: "1" };
    expect((await run({ confirm: true }, pausedEnv)).outcomes.user_ok).toBe("retry_later:creates_paused");
    expect(logged().map((row) => row.user_id)).not.toContain("user_ok");
    data.exec("delete from lifecycle_email_log where campaign_id = 'no_github_unlocked'");

    const dry = await run();
    expect(dry.outcomes).toEqual(expected("would_send"));
    expect(dry.pages.map((page) => [page.listed, page.nextAfter !== null])).toEqual([[50, true], [10, false]]);
    expect(dry.pages[0]!.preview!.subject).toBe("No GitHub needed for DAEX Cloud");
    expect(dry.outcomes).toEqual(expected("would_send"));
    expect(resendCalls).toEqual([]);
    expect(logged()).toEqual([]);

    await ownerCall(env, { action: "set", campaign: "no_github_unlocked", enabled: false });
    expect((await ownerCall(env, { action: "send", campaign: "no_github_unlocked", confirm: true })).status).toBe(409);
    await ownerCall(env, { action: "set", campaign: "no_github_unlocked", enabled: true });
    expect((await run({ confirm: true })).outcomes).toEqual({ ...expected("sent"), user_lost: "failed:resend_unreachable", user_lostAgain: "failed:resend_unreachable" });
    expect(resendCalls.map((call) => call.to).sort()).toEqual([...reached].sort());
    const email = resendCalls.find((call) => call.to === "user_ok")!;
    expect(email.text.startsWith("Hi there,\n")).toBe(true);
    expect(email.text).toContain("Open DAEX: https://app.ade-app.dev/?utm_source=email&utm_medium=lifecycle&utm_campaign=no_github_unlocked\n");
    expect(email.headers["List-Unsubscribe"]).toContain("c=winback");

    // Run again: only the failed ones are tried, and nobody gets it twice.
    resendCalls = [];
    answerLost.delete("user_lost");
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await run({ confirm: true });
    expect(resendCalls.map((call) => call.to)).toEqual(["user_lost", "user_lostAgain"]);
    // A Worker that dies in the send three times over may have sent it each time.
    resendCalls = [];
    data.exec("update lifecycle_email_log set outcome = 'sending', attempts = 3 where user_id = 'user_lost'");
    // Another campaign's email holds the next try back, which says nothing about the lost one.
    data.exec("insert into lifecycle_email_log (user_id, campaign_id, occurrence, outcome, claimed_at, sent_at) values ('user_lostAgain', 'weekly_digest', '2026-W52', 'sent', ?, ?)", Date.now(), Date.now());
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await run({ confirm: true })).outcomes).toMatchObject({ user_lost: "skipped:already_gave_up", user_lostAgain: "skipped:frequency_cap" });
    expect(resendCalls).toEqual([]);
    // Days later Resend no longer drops a repeat, and the lost answer may have been an email that went.
    resendCalls = [];
    answerLost.clear();
    vi.setSystemTime(Date.now() + 4 * DAY);
    expect((await run({ confirm: true })).outcomes.user_lostAgain).toBe("skipped:already_gave_up");
    expect(resendCalls.map((call) => call.to)).toEqual(["user_capped"]);
  });

  it("weekly_digest cron paces sends under Resend's rate limit and recovers from a transient 429", async () => {
    const mondayCronMs = Date.UTC(2026, 11, 7, 15, 7, 0); // Monday 15:07 UTC
    vi.setSystemTime(mondayCronMs);
    const data = sqliteD1();
    const env = environment(data.DB);
    const [first, second] = await pickIds("wd", false, 2, "weekly_digest");
    await ownerCall(env, { action: "set", campaign: "weekly_digest", enabled: true });

    // Previous week: Nov 30 – Dec 6, 2026.
    data.exec(
      "insert into cloud_computer_days (instance_id, day, user_id, metered_ms, metered_milli, multiplier_milli, cost_micros) values (?, ?, ?, ?, ?, ?, ?)",
      "inst_1",
      "2026-12-03",
      first,
      7_200_000,
      2_000,
      1_000,
      0,
    );
    data.exec(
      "insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, project_key, lane_id, summary_sealed, r2_key, last_activity_at, last_seq, bytes, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      second,
      "mk_2",
      "chat_2",
      "inst_2",
      "proj_2",
      "lane_2",
      "{}",
      "r2_2",
      Date.UTC(2026, 12 - 1, 4, 12, 0, 0),
      4,
      128,
      Date.UTC(2026, 12 - 1, 4, 12, 0, 0),
    );

    const sendTimestamps: number[] = [];
    let rateLimitedOnce = false;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      if (String(url) === "https://api.resend.com/emails") {
        sendTimestamps.push(Date.now());
        if (!rateLimitedOnce) {
          rateLimitedOnce = true;
          return new Response(JSON.stringify({ name: "rate_limit_exceeded", message: "Too many requests" }), {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
      }
      return baseFetch(url, init);
    }));

    await untilDone(runLifecycleEmails(env, mondayCronMs), 500);

    expect(resendCalls.map((call) => call.to).sort()).toEqual([first, second].sort());
    expect(resendCalls.every((call) => call.subject === "Your week on DAEX Cloud")).toBe(true);
    // First attempt 429 -> 1000ms retry, then second recipient paced >= 550ms later.
    expect(sendTimestamps).toHaveLength(3);
    expect(sendTimestamps[1]! - sendTimestamps[0]!).toBeGreaterThanOrEqual(1_000);
    expect(sendTimestamps[2]! - sendTimestamps[1]!).toBeGreaterThanOrEqual(550);
    expect(
      data.rows("select user_id, outcome from lifecycle_email_log where campaign_id = 'weekly_digest' order by user_id"),
    ).toEqual([first, second].sort().map((id) => ({ user_id: id, outcome: "sent" })));
  });
});
