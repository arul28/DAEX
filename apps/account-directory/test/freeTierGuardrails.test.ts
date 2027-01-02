import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_FREE_MODELS_TERMS_VERSION, CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION } from "../src/cloud/contract";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import { repeatOfCountedMessage } from "../src/cloud/adPrice";
import { refreshCostEstimate, runDailyCostReport } from "../src/cloud/costReport";
import { settleStoppedCalls } from "../src/cloud/freeModelsFallback";
import { isUnverifiedFreeAccount } from "../src/cloud/freePlanGithub";
import { runIdleCleanup } from "../src/cloud/idleCleanup";
import { createCloudProvider } from "../src/cloud/provider";
import { handleCloudRequest, linuxTimedWakeCheck } from "../src/cloud/routes";
import { loadAccount, RESIZE_UNANSWERED_ACTION, statusChangeStatements, type ComputerRow } from "../src/cloud/store";
import { runCloudWakes } from "../src/cloudWake";
import { handleSignupAnalyticsRequest } from "../src/signupAnalytics";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, landBeforeIn, MINUTE, NOW, OTHER, OWNER, provide, providerCalls, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * What keeps the free tier from costing DAEX without end, through the real
 * routes and migrations: the caps on DAEX's own model key, the no-ads pause,
 * the network rules, the disk its computers hold together, and the idle clock a
 * schedule can't move. Only the network is faked.
 */

let clock = NOW;
let token = "";
let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  clock = NOW;
  // Minted against the real clock: the token check reads it, not the mocked one below.
  token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

describe("free computers", () => {
  it("a Free computer only its own schedule wakes is warned and deleted by the clock from before those wakes; a person's use restarts it", async () => {
    Object.assign(harness.env, { RESEND_API_KEY: "resend-key", CLERK_SECRET_KEY: "sk_test" });
    seedAccount(harness, OWNER);
    // The account's address, for every email the run sends.
    for (let index = 0; index < 8; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: harness.net.reply({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "person@example.test" }] }) });
    }
    const run = () => runIdleCleanup(harness.env, createCloudProvider("provider-key"), clock);
    const emails = () => providerCalls(harness, /POST https:\/\/api\.resend\.com/).map((call) => ({ subject: String(call.body?.subject), text: String(call.body?.text) }));
    const wokenByTimer = async (whileAwake?: () => Promise<void>, seenAfter = 0) => {
      harness.exec("insert or replace into cloud_wakes (user_id, instance_id, wake_url, wake_at, updated_at) values (?, ?, 'https://box.agent37.app', ?, ?)", OWNER, INSTANCE, clock, clock);
      await runCloudWakes(harness.env as never, { now: clock, checkLinuxWake: linuxTimedWakeCheck(harness.env), fetchImpl: async () => new Response("ok") });
      clock += seenAfter;
      // The tick sees it running, and asleep again ten minutes later.
      for (const status of ["running", "sleeping"]) {
        const [row] = harness.rows("select * from cloud_computers where instance_id = ?", INSTANCE) as unknown as ComputerRow[];
        await harness.DB.batch(statusChangeStatements(harness.env, row!, status, clock, "seen_by_tick"));
        clock += 10 * MINUTE;
        if (status === "running") await whileAwake?.();
      }
      harness.exec("update cloud_computers set backup_rest_at = ?, backup_report_state = 'current', backup_report_id = ? where instance_id = ?", clock, "b".repeat(32), INSTANCE);
      provide(harness, INSTANCE, "sleeping");
    };
    seedComputer(harness, {
      status: "sleeping", awake_since: null, last_awake_at: clock - HOUR, status_changed_at: clock - HOUR, lane_id: "lane_pricing", lane_name: "pricing-page",
      lane_project_origin: "github.com/acme/web", lane_branch: "ade/pricing-page", backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: clock - HOUR, ade_features: "chat_queue",
    });
    provide(harness, INSTANCE, "sleeping");
    // Its DAEX is too old to say when a person works on it: its timers go on counting as use, or it would go under them.
    await wokenByTimer();
    expect(harness.rows("select * from cloud_timer_idle")).toEqual([]);
    harness.exec("update cloud_computers set ade_features = 'chat_queue,person_use' where instance_id = ?", INSTANCE);
    const start = clock;
    // Every six hours for two days: each wake moves when it was last awake, and none moves its idle clock.
    for (let hour = 0; hour <= 48; hour += 6) {
      clock = start + hour * HOUR;
      await wokenByTimer();
      await run();
    }
    expect(computer(harness).last_awake_at).toBeGreaterThan(start + 48 * HOUR);
    expect(emails().map((email) => email.subject)).toEqual(["The computer for pricing-page will be deleted in 1 day"]);
    expect(emails()[0]!.text).toContain("messages and automations that run on a schedule don't count as using it");
    // Back on a DAEX that can't say a person works on it: the kept clock isn't read, or it would go under them.
    const warned = async () => ((await (await harness.send(OWNER, "GET", "/cloud/account")).json()) as { dueForDeletion: unknown[] }).dueForDeletion.length;
    expect(await warned()).toBe(1);
    harness.exec("update cloud_computers set ade_features = 'chat_queue' where instance_id = ?", INSTANCE);
    expect(await warned()).toBe(0);
    harness.exec("update cloud_computers set ade_features = 'chat_queue,person_use' where instance_id = ?", INSTANCE);
    // A Mac may wait an hour for its turn before it boots, and the row can still say awake when the timer finds the
    // computer asleep and boots it out of a failed update: both wakes are the timer's own.
    const kept = () => harness.rows("select idle_since from cloud_timer_idle").map((row) => row.idle_since);
    const [idleSince] = kept();
    await wokenByTimer(undefined, 70 * MINUTE);
    expect(kept()).toEqual([idleSince]);
    harness.exec("delete from cloud_timer_idle");
    harness.exec("update cloud_computers set status = 'running', awake_since = ?, update_state = 'failed' where instance_id = ?", clock, INSTANCE);
    await wokenByTimer();
    expect(kept()).toHaveLength(1);
    harness.exec("update cloud_computers set update_state = null where instance_id = ?", INSTANCE);
    // Its own disk grow leaves the clock, at rest (it wakes for it) or awake by a timer; a person's resize starts it over.
    const resize = async (origin: string, disk: number) => {
      expect((await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { disk, computerIdle: true, origin })).status).toBe(200);
      return harness.rows("select * from cloud_timer_idle").length;
    };
    expect([computer(harness).status, await resize("auto", 8)]).toEqual(["sleeping", 1]);
    harness.exec("update cloud_computers set status = 'sleeping', awake_since = null where instance_id = ?", INSTANCE);
    await wokenByTimer(async () => {
      provide(harness, INSTANCE, "running");
      expect([await resize("auto", 12), await resize("person", 12)]).toEqual([1, 0]);
    });
    // A message that counted while its request was cut before the clock: the app's retry starts it over, but never a later stretch.
    harness.insert("cloud_ad_proofs", { user_id: OWNER, chat_id: "chat-1", turn_id: "msg:m-1", kind: "sent", instance_id: INSTANCE, at: clock });
    for (const [idleSince, kept] of [[clock - 1, 0], [clock + 1, 1]] as const) {
      harness.exec("insert or replace into cloud_timer_idle (instance_id, user_id, idle_since) values (?, ?, ?)", INSTANCE, OWNER, idleSince);
      expect(await repeatOfCountedMessage(harness.env, await loadAccount(harness.env, OWNER, clock), "m-1", clock)).toBe(true);
      expect(harness.rows("select * from cloud_timer_idle")).toHaveLength(kept);
    }
    // The person works on it, as its own DAEX says: the warning goes, and its clock starts there. A report the server
    // couldn't record is refused, so the computer sends it again.
    await wokenByTimer(async () => {
      const use = async () => (await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/use`, {})).status;
      harness.exec("create trigger broken before delete on cloud_timer_idle begin select raise(abort, 'unavailable'); end");
      expect([await use(), harness.rows("select * from cloud_timer_idle").length]).toEqual([503, 1]);
      harness.exec("drop trigger broken");
      expect([await use(), harness.rows("select * from cloud_timer_idle").length]).toEqual([200, 0]);
    });
    const usedAt = clock;
    await run();
    expect(computer(harness).idle_warned_at).toBeNull();
    // Nobody comes back: only the schedule runs, and it is deleted three days after that use.
    for (let hour = 1; hour <= 80 && !computer(harness).deleted_at; hour += 1) {
      clock = usedAt + hour * HOUR;
      if (hour % 6 === 0) await wokenByTimer();
      await run();
    }
    expect(Number(computer(harness).deleted_at) - usedAt).toBeGreaterThan(3 * DAY - HOUR);
    expect(Number(computer(harness).deleted_at) - usedAt).toBeLessThan(3 * DAY + 2 * HOUR);
    expect(harness.rows("select * from cloud_timer_idle")).toEqual([]);
  });

  it("the sign-up webhook stores no address for an account the one-step GitHub sign-in made: Clerk saw this Worker's", async () => {
    const secret = Buffer.from("clerk-webhook-secret-for-this-test");
    for (const account of [{ id: "user_made_here", private_metadata: { daex_signup_method: "github" } }, { id: "user_by_email" }]) {
      const body = JSON.stringify({ type: "user.created", data: { ...account, created_at: NOW }, event_attributes: { http_request: { client_ip: "203.0.113.9", user_agent: "x" } } });
      const timestamp = String(Math.floor(NOW / 1000));
      const signature = createHmac("sha256", secret).update(`msg_${account.id}.${timestamp}.${body}`).digest("base64");
      await handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
        method: "POST", headers: { "svix-id": `msg_${account.id}`, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` }, body,
      }), { DB: harness.DB, CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${secret.toString("base64")}`, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as never);
    }
    expect(harness.rows("select user_id from cloud_signup_ips")).toEqual([{ user_id: "user_by_email" }]);
  });
});

describe("the Free plan's 60 GB of disk", () => {
  const PLUS: Row = { plan: "paid", paid_plan: "plus", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", stripe_status: "active" };
  const XLARGE = { cpu: 4, memory: 16 };
  const held = () => harness.rows("select instance_id, disk_gb from cloud_computers where user_id = ? and deleted_at is null order by instance_id", OWNER);

  /** The account, past the GitHub rule, with one asleep X-Large per disk; the first is `INSTANCE`. */
  function seedDisks(plan: Row, disks: number[]): void {
    Object.assign(harness.env, { CLOUD_LAUNCH_JOIN_KEY: "join-key-test", WEB_CLIENT_ORIGIN: "https://app.ade.test" });
    harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
    harness.insert("cloud_free_github_claims", { github_user_id: 77, user_id: OWNER, claimed_at: NOW - DAY });
    seedAccount(harness, OWNER, plan);
    disks.forEach((disk, index) => {
      const id = index ? `other${index}` : INSTANCE;
      seedComputer(harness, { instance_id: id, type: "vm", cpu: 4, memory_gb: 16, disk_gb: disk, status: "stopped", awake_since: null });
      Object.assign(provide(harness, id, "stopped"), { type: "vm", resources: { ...XLARGE, disk } });
    });
  }

  const post = (url: string, body: Row) => harness.send(OWNER, "POST", url, body);
  const resize = (body: Row) => post(`/cloud/instances/${INSTANCE}/resize`, { ...XLARGE, ...body });
  /** `INSTANCE`'s grow from `was` is on the row, and its answer was lost: the provider still has the smaller disk. */
  function growUnanswered(was: number): void {
    harness.exec("update cloud_computers set disk_reserved_at = ?, disk_confirmed_gb = ? where instance_id = ?", NOW - MINUTE, was, INSTANCE);
    harness.insert("cloud_power_log", { instance_id: INSTANCE, user_id: OWNER, action: RESIZE_UNANSWERED_ACTION, reason: "resize", created_at: NOW - MINUTE });
    harness.net.instances.get(INSTANCE)!.resources = { ...XLARGE, disk: was };
  }
  /** A Small starts at 4 GB; a grow asks for one step, 4 GB more. */
  const asks = {
    create: () => post("/cloud/instances", { type: "default", resources: { cpu: 2, memory: 4 } }),
    launch: () => post("/cloud/launches", {
      launchId: "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a11", kind: "chat", sizeId: "small", project: { origin: "https://github.com/acme/widgets" },
      lane: { id: "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21", name: "Fix the login page" }, chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Go on." },
    }),
    copy: () => post(`/cloud/instances/${INSTANCE}/fork`, {}),
    grow: () => resize({ disk: Number(computer(harness).disk_gb) + 4 }),
    "grow again": () => {
      const disk = Number(computer(harness).disk_gb);
      growUnanswered(disk - 4);
      return resize({ disk });
    },
    "size change": () => resize({ cpu: 4, memory: 8 }),
    move: () => post("/cloud/instances", { type: "vm", resources: XLARGE, moveFromInstanceId: INSTANCE }),
    // A Mac's drive isn't the plan's disk, so this one adds some.
    "move off a Mac": () => {
      harness.exec("update cloud_computers set type = 'mac' where instance_id = ?", INSTANCE);
      return asks.move();
    },
  };

  it.each<[string, Row, number[], keyof typeof asks, number, number?]>([
    ["a new computer that just fits", {}, [56], "create", 201],
    ["a new computer past it", {}, [60], "create", 403, 64],
    ["a new lane past it", {}, [60], "launch", 403, 64],
    ["a copy past it", {}, [32], "copy", 403, 64],
    ["a disk grow that just fits", {}, [40, 16], "grow", 200],
    ["a disk grow past it", {}, [44, 16], "grow", 403, 64],
    ["a move off a Mac past it", {}, [20, 44], "move off a Mac", 403, 64],
    // What an account from before the limit has goes on working.
    ["a size change of an account already over it", {}, [48, 16], "size change", 200],
    ["a move by an account already over it", {}, [48, 16], "move", 201],
    ["a retried grow by an account already over it", {}, [48, 16], "grow again", 200],
    ["a new computer on Plus", PLUS, [60], "create", 201],
    ["a new lane on Plus", PLUS, [60], "launch", 201],
    ["a disk grow on Plus", PLUS, [44, 16], "grow", 200],
    ["a disk grow on Plus with a failed payment", { ...PLUS, stripe_status: "past_due" }, [44, 16], "grow", 200],
    ["a disk grow on a gifted plan", { comp_plan: "pro" }, [44, 16], "grow", 200],
  ])("%s", async (_label, plan, disks, ask, status, wouldBe) => {
    seedDisks(plan, disks);
    const before = held();

    const response = await asks[ask]();

    expect(response.status).toBe(status);
    const changes = providerCalls(harness, /POST .*\/(instances|fork|resize)$/);
    expect(changes).toHaveLength(status === 403 ? 0 : 1);
    if (status !== 403) return;
    const { error } = (await response.json()) as { error: Row };
    expect(error).toMatchObject({ code: "disk_limit", reason: "plan_disk" });
    // The iPhone drops whole sentences that name a paid plan (`cloudPhoneWords`): what to do stays in its own.
    expect(error.message).toMatch(new RegExp(`\\b60 GB\\b.*\\b${wouldBe} GB\\. Free up [^.]*\\. Paid plans`));
    expect([held(), harness.rows("select launch_id from cloud_launches")]).toEqual([before, []]);
  });

  // The second request lands whole after the first passed every check and before its write.
  it.each<[string, keyof typeof asks, RegExp, keyof typeof asks]>([
    ["a new computer finds the last of it taken by a grow", "create", /insert into cloud_computers/, "grow"],
    ["a grow finds the last of it taken by a new computer", "grow", /update cloud_computers set disk_gb = \?, disk_reserved_at = \?/, "create"],
  ])("asked for at once: %s", async (_label, first, write, second) => {
    seedDisks({}, [56]);
    let other: Response | undefined;
    landBeforeIn(harness, write, async () => { other = await asks[second](); });

    const refused = await asks[first]();

    expect(other?.ok).toBe(true);
    expect([refused.status, ((await refused.json()) as { error: Row }).error.reason]).toEqual([403, "plan_disk"]);
    expect(held().reduce((sum, row) => sum + Number(row.disk_gb), 0)).toBe(60);
  });

  it.each([["", 8], [", none when a grow takes some of it at once", 4]] as const)("a launch's head start takes only the room that is left%s", async (atOnce, startsAt) => {
    seedDisks({}, [52]);
    if (atOnce) landBeforeIn(harness, /insert into cloud_computers/, async () => { expect((await asks.grow()).status).toBe(200); });
    harness.insert("cloud_repo_disks", { user_id: OWNER, project_origin: "github.com/acme/widgets", setup_key: "", disk_gb: 12, launch_id: "earlier", recorded_at: NOW - DAY });

    expect((await asks.launch()).status).toBe(201);

    expect(providerCalls(harness, /POST .*\/instances$/)[0]?.body?.resources).toMatchObject({ disk: startsAt });
  });

  it("a smaller grow over a bigger one with no answer keeps that one's room while it runs: refused, it gives the bigger one back", async () => {
    seedDisks({}, [56, 4]);
    growUnanswered(4);
    // Past the limit it hears so, not to wait for the one with no answer.
    expect(((await (await resize({ disk: 60 })).json()) as { error: Row }).error.reason).toBe("plan_disk");
    let other: Response | undefined;
    harness.net.after.push({ match: /POST .*\/resize$/, run: async () => { other = await post("/cloud/instances/other1/resize", { ...XLARGE, disk: 48 }); } });

    expect((await resize({ disk: 8 })).status).toBe(200);

    expect(other?.status).toBe(403);
    expect(held().find((row) => row.instance_id === "other1")?.disk_gb).toBe(4);
  });

  it("a move onto a smaller disk counts at the old one until it ends: a cancel gives the old computer back", async () => {
    seedDisks({}, [4, 56]);
    seedComputer(harness, { instance_id: "smaller", moving_from: "other1", disk_gb: 20 });

    expect((await resize({ disk: 8 })).status).toBe(403);

    harness.exec("update cloud_computers set deleted_at = ? where instance_id = 'other1'", NOW);
    expect((await resize({ disk: 40 })).status).toBe(200);
  });

  it("the owner's daily report lists a Free account over it, not one at it nor a paid one, a failed payment included", async () => {
    Object.assign(harness.env, { RESEND_API_KEY: "resend-key", CLOUD_ALERT_EMAIL: "owner@example.test" });
    seedDisks({}, [44, 16]);
    for (const [userId, plan] of [[OTHER, {}], ["user_plus", PLUS], ["user_past_due", { ...PLUS, stripe_status: "past_due" }]] as const) {
      seedAccount(harness, userId, plan);
      for (const disk of [48, 16]) seedComputer(harness, { user_id: userId, instance_id: `${userId}-${disk}`, disk_gb: disk, status: "stopped", awake_since: null });
    }

    await runDailyCostReport(harness.env, new Date(NOW - DAY).toISOString().slice(0, 10));

    const report = String(providerCalls(harness, /POST https:\/\/api\.resend\.com\/emails$/).at(-1)?.body?.text ?? "");
    expect(report.match(/Free account \S+ holds \d+ GB of disk/g)).toEqual([`Free account ${OTHER} holds 64 GB of disk`]);
  });
});

describe("DAEX Free Models on DAEX's own key", () => {
  const PERSON_IP = "203.0.113.7";
  const DEVICE = { type: "desktop", os: "macos", osVersion: "15.1", ua: "ADE/1.2.133" };
  const SOL = { model: "ade-free/gpt-6.2-sol" };
  const MINIMAX = { model: "ade-free/minimax-m3.1-flash" };
  const day = new Date(NOW).toISOString().slice(0, 10);
  /** An answer's stream; `cost` is OpenRouter's own figure for it. */
  const answer = (cost?: number) => () => new Response([
    `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"Hi"}}]}`,
    `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[],"usage":{"prompt_tokens":1500,"completion_tokens":40${cost == null ? "" : `,"cost":${cost}`}}}`,
    "data: [DONE]",
    "",
  ].join("\n\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
  /** Gravity's ads API: an ad, none to serve (a VPN, a datacenter address), or an error. */
  let ads: "fill" | "none" | "down" | (() => Promise<Response>);
  /** The calls DAEX's own key paid for, and OpenRouter's answer. */
  let ownKeyCalls: number;
  let ownKeyBody: Row;
  let ownKeyAnswer: (url: string) => Response | Promise<Response>;
  const setting = (key: string, value: string) => harness.exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, NOW);
  const spent = (micros: number) => harness.exec("insert or replace into cloud_free_model_spend (day, user_id, micros, calls, gravity_micros) values (?, ?, ?, 1, 0)", day, OWNER, micros);
  const code = async (response: Response) => ((await response.json()) as { error: Row }).error.code;
  const chat = (body: Row = {}) => harness.send(OWNER, "POST", "/cloud/free-models/v1/chat/completions", {
    model: "ade-free/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true, ...body,
  }, { "x-ade-chat-id": "chat-1", "cf-connecting-ip": "198.51.100.9" });
  /** A request from the person's own device, at home in the US unless `cf` says otherwise. */
  const fromPerson = (method: string, path: string, body: Row, cf: Row = { country: "US", regionCode: "TX" }, headers: Record<string, string> = {}) => {
    const request = new Request(`https://directory.test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": PERSON_IP, ...headers }, body: JSON.stringify(body),
    });
    Object.defineProperty(request, "cf", { value: cf });
    return handleCloudRequest(request, harness.env);
  };

  beforeEach(() => {
    ads = "fill";
    ownKeyCalls = 0;
    ownKeyAnswer = answer(0.000123);
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://inference.trygravity.ai/")) return answer()();
      if (url.startsWith("https://openrouter.ai/")) {
        ownKeyCalls += 1;
        if (init?.body) ownKeyBody = JSON.parse(String(init.body)) as Row;
        return ownKeyAnswer(url);
      }
      if (/trygravity\./.test(url)) {
        if (typeof ads === "function") return ads();
        if (ads === "down") return new Response("{}", { status: 503 });
        if (ads === "none") return new Response(null, { status: 204 });
        return Response.json([{ adText: "Serverless Postgres.", title: "Neon", brandName: "Neon", clickUrl: "https://api.trygravity.ai/track/click?p=1" }]);
      }
      return inner(input as RequestInfo, init);
    });
    Object.assign(harness.env, {
      GRAVITY_API_KEY: "gravity-key", GRAVITY_INFERENCE_KEY: "gr_inf_secret_key_1", GRAVITY_INFERENCE: "all", GRAVITY_LIVE: "1",
      OPENROUTER_FREE_MODELS_KEY: "sk-or-v1-test", FREE_MODELS_FALLBACK: "on",
    });
    for (const [key, value] of [["gravity_inference", "all"], ["gravity_live", "on"], ["free_models_fallback", "on"], ["free_models_own_key", "all"]]) setting(key!, value!);
    seedAccount(harness, OWNER, { plan: "paid", paid_plan: "pro" });
    harness.insert("cloud_free_model_consent", { user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: NOW, country: "US", terms_version: CLOUD_FREE_MODELS_TERMS_VERSION });
    harness.insert("cloud_free_model_viewers", { user_id: OWNER, chat_id: "chat-1", ip: PERSON_IP, ua: "ADE/1", device_type: "desktop", os: "macos", country: "US", seen_at: NOW });
  });

  it("a DAEX Cloud computer can't stand in for a person in the US: from its own network a yes and an open chat are not taken, and from a person's they are", async () => {
    const CLOUD_NET = 24940;
    seedComputer(harness, { net_asn: CLOUD_NET });
    harness.exec("delete from cloud_free_model_consent");
    harness.exec("delete from cloud_free_model_viewers");
    const yes = (asn: number) => fromPerson("PUT", "/cloud/free-models/consent", { consent: "granted" }, { country: "US", regionCode: "TX", asn });
    const seen = async (asn: number) => (await fromPerson("POST", "/cloud/free-models/seen", { chatId: "chat-1", device: DEVICE }, { country: "US", regionCode: "TX", asn })).json();
    const refused = await yes(CLOUD_NET);
    expect([refused.status, ((await refused.json()) as { error: Row }).error.code, harness.rows("select * from cloud_free_model_consent")]).toEqual([403, "free_models_consent", []]);
    expect((await yes(7922)).status).toBe(200);
    expect([await seen(CLOUD_NET), harness.rows("select * from cloud_free_model_viewers")]).toEqual([{ ok: false }, []]);
    expect([await seen(7922), harness.rows("select country from cloud_free_model_viewers")]).toEqual([{ ok: true }, [{ country: "US" }]]);
    // Turning them off is taken from anywhere, a browser's Global Privacy Control too.
    expect(await (await fromPerson("POST", "/cloud/free-models/seen", { chatId: "chat-1", device: DEVICE }, { country: "US", regionCode: "TX", asn: CLOUD_NET }, { "sec-gpc": "1" })).json()).toEqual({ ok: false });
    expect([harness.row("select consent, email_hash from cloud_free_model_consent"), harness.rows("select * from cloud_free_model_viewers")]).toEqual([{ consent: "declined", email_hash: null }, []]);
    expect((await fromPerson("PUT", "/cloud/free-models/consent", { consent: "declined" }, { country: "US", regionCode: "TX", asn: CLOUD_NET })).status).toBe(200);
  });

  it("every account together never passes the hard daily cap, calls at once included; then only DAEX's own key stops, with a plain sentence and one email to the owner", async () => {
    Object.assign(harness.env, { RESEND_API_KEY: "re_test", CLOUD_ALERT_EMAIL: "owner@example.test" });
    setting("free_models_fallback_hard_daily_usd", "20");
    // Keep the account covered while testing the fleet cap with a single answer over the no-card pause.
    await fromPerson("POST", "/cloud/sponsored/ad", { instanceId: null, chatId: "chat-1", turnId: "msg-1", phase: "send", device: DEVICE, messages: [{ role: "user", content: "hi" }] });
    // 50 cents left: room for the longest Sol answer (32 cents) of one call, whoever asks, and not for two of them.
    harness.insert("cloud_free_model_spend", { day, user_id: "*", micros: 19_500_000, calls: 9 });
    // Another account's long answer, just stopped before its cost came: it still counts at the most it can cost, not at
    // the guess, but as held, not spent. The cost comes in minutes, so nobody is told to come back at midnight.
    // Written by the Worker from before this limit, which names no most: the row's own is the longest Sol answer.
    harness.insert("cloud_free_model_holds", { id: "stopped", day, user_id: "other", micros: 2_000, created_at: NOW - 16 * 60_000, stopped_at: NOW });
    expect([(await chat(SOL)).status, ownKeyCalls]).toEqual([429, 0]);
    harness.exec("delete from cloud_free_model_holds");
    // Text of rare characters can take three times the tokens of English: its call is counted at that, never at the guess.
    expect([(await chat({ ...SOL, messages: [{ role: "user", content: "~".repeat(120_000) }] })).status, ownKeyCalls]).toEqual([403, 0]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ownKeyAnswer = async () => { await held; return answer(0.25)(); };
    // OpenRouter would run its own tools (a search, a stronger model) at DAEX's cost, past any count: only the client's go.
    const own = { type: "function", function: { name: "read", parameters: {} } };
    const asked = { ...SOL, tools: [own, { type: "openrouter:web_search" }, { type: "openrouter:fusion" }] };
    const calls = [chat(asked), chat(asked), chat(asked)];
    const loser = await Promise.race(calls);
    // The rest is held, not spent: worth another try in a minute.
    expect([loser.status, await code(loser)]).toEqual([429, "free_models_limit"]);
    release();
    const answers = await Promise.all(calls);
    await Promise.all(answers.filter((response) => response.ok).map((response) => response.text()));
    expect([answers.map((response) => response.status).sort(), ownKeyCalls]).toEqual([[200, 429, 429], 1]);
    expect(ownKeyBody.tools).toEqual([own]);
    expect(harness.row("select micros from cloud_free_model_spend where user_id = '*'").micros).toBe(19_750_000);
    for (const _ of [1, 2]) {
      const stopped = await chat(SOL);
      expect(await stopped.json()).toEqual({ error: { type: "invalid_request_error", code: "free_models_limit", message: expect.stringContaining("It comes back at midnight UTC") } });
      expect(stopped.status).toBe(403);
    }
    await vi.waitFor(() => expect(harness.rows("select kind from cloud_owner_alerts where kind = 'free_models_fallback_hard_cap' and sent_at is not null")).toHaveLength(1));
    // Gravity's models cost DAEX nothing: they go on.
    expect([(await chat()).status, ownKeyCalls]).toEqual([200, 1]);

    // Room for one call again: the person stops it, and OpenRouter can't say what it cost. Its whole room stays taken
    // until the day is over, and only then does it count at the guess.
    harness.exec("update cloud_free_model_spend set micros = 19500000 where user_id = '*'");
    ownKeyAnswer = () => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('data: {"id":"gen-1","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n')) }), {
      headers: { "content-type": "text/event-stream", "x-generation-id": "gen-1" },
    });
    const reader = (await chat(SOL)).body!.getReader();
    await reader.read();
    await reader.cancel();
    ownKeyAnswer = () => new Response("{}", { status: 503 });
    clock = NOW + 16 * 60_000;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    await settleStoppedCalls(harness.env, clock, undefined);
    expect((await chat(SOL)).status).toBe(403);
    expect(harness.row("select micros from cloud_free_model_spend where user_id = '*'").micros).toBe(19_500_000);
    // Fifty more nobody can answer for, stopped earlier, never keep a later one's cost from being read.
    for (let index = 0; index < 50; index += 1) harness.insert("cloud_free_model_holds", { id: `lost-${index}`, day, user_id: "other", micros: 100, created_at: NOW, stopped_at: NOW, alias: "gpt-6.2-sol" });
    harness.insert("cloud_free_model_holds", { id: "known", day, user_id: "third", micros: 100, created_at: NOW, stopped_at: NOW + MINUTE, alias: "gpt-6.2-sol", generation_id: "gen-2" });
    ownKeyAnswer = (url) => url.endsWith("id=gen-2") ? Response.json({ data: { total_cost: 0.002 } }) : new Response("{}", { status: 503 });
    for (const minute of [1, 2]) await settleStoppedCalls(harness.env, clock + minute * MINUTE, undefined);
    expect(harness.rows("select micros from cloud_free_model_spend where user_id = 'third'")).toEqual([{ micros: 2_000 }]);
    // The day's report runs before the rest come in; one days later puts them in that day, for an account with no row yet too.
    const modelDays = () => harness.rows("select user_id, cost_micros, model_cost_micros from cloud_account_days where day = ? and model_cost_micros > 0", day);
    await runDailyCostReport(harness.env, day);
    const reported = modelDays();
    for (const minute of [1, 2]) await settleStoppedCalls(harness.env, clock + DAY + minute * MINUTE, undefined);
    expect(harness.rows("select * from cloud_free_model_holds")).toEqual([]);
    expect(harness.row("select micros from cloud_free_model_spend where user_id = '*'").micros).toBeGreaterThan(19_500_000);
    await runDailyCostReport(harness.env, new Date(NOW + 6 * DAY).toISOString().slice(0, 10));
    const settled = harness.rows("select user_id, micros from cloud_free_model_spend where day = ? and user_id not in ('*', 'third') order by user_id", day);
    expect(settled.map((row) => row.user_id)).toEqual(["other", OWNER].sort());
    expect(modelDays().filter((row) => settled.some((entry) => entry.user_id === row.user_id)).map((row) => ({ user_id: row.user_id, micros: row.model_cost_micros })).sort((a, b) => String(a.user_id).localeCompare(String(b.user_id)))).toEqual(settled);
    expect([reported.length, modelDays().every((row) => Number(row.cost_micros) >= Number(row.model_cost_micros))]).toEqual([2, true]);
  });

  it("DAEX's own money spent with no card asked for slows the account at 50 cents and pauses it at a dollar, long before the calls would; a card request covers 45 minutes after it", async () => {
    setting("free_models_paid_account_daily_usd", "10");
    // Two calls at once, and the first to start is the last to answer: both are this stretch's money.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ownKeyAnswer = async () => { await held; return answer(0.2)(); };
    const slow = chat(SOL);
    await vi.waitFor(() => expect(ownKeyCalls).toBe(1));
    clock += 1_000;
    ownKeyAnswer = answer(0.1);
    await (await chat(SOL)).text();
    release();
    await (await slow).text();
    await vi.waitFor(() => expect(harness.rows("select * from cloud_free_model_holds")).toEqual([]));
    expect(harness.row("select own_key_micros from cloud_free_model_meters where user_id = ?", OWNER).own_key_micros).toBe(300_000);
    // Without any card, even a single 20-cent charge pauses the account. Ten cents slows it.
    expect(await code(await chat(SOL))).toBe("free_models_no_cards");
    harness.exec("update cloud_free_model_meters set own_key_micros = 100000");
    expect(await (await harness.send(OWNER, "GET", "/cloud/account")).json()).toMatchObject({
      freeModels: { throttle: "slowed", throttleReason: "no_cards" },
    });
    harness.exec("update cloud_free_model_meters set card_at = ?, calls = 0, own_key_micros = 0", clock - HOUR);
    ownKeyAnswer = answer(0.3);
    const statuses: Array<[number, string | null]> = [];
    for (let call = 0; call < 6; call += 1) {
      const response = await chat(SOL);
      statuses.push([response.status, response.ok ? (await response.text(), null) : String(await code(response))]);
    }
    // 30 and 60 cents go; slowed, two more in the minute take it past the dollar.
    expect(statuses).toEqual([[200, null], [200, null], [200, null], [200, null], [403, "free_models_no_cards"], [403, "free_models_no_cards"]]);
    harness.exec("update cloud_free_model_meters set own_key_micros = 500000 where user_id = ?", OWNER);
    expect(await code(await chat(SOL))).toBe("free_models_no_cards");
    expect(harness.row("select calls from cloud_free_model_meters where user_id = ?", OWNER).calls).toBeLessThan(10);
    // The next message asks for its ad: one long reply may cost more than a dollar.
    await fromPerson("POST", "/cloud/sponsored/ad", { instanceId: null, chatId: "chat-1", turnId: "msg-1", phase: "send", device: DEVICE, messages: [{ role: "user", content: "hi" }] });
    const reply = async (calls: number) => {
      const codes: unknown[] = [];
      for (let call = 0; call < calls; call += 1) {
        const response = await chat(SOL);
        codes.push(response.ok ? (await response.text(), null) : await code(response));
      }
      return codes;
    };
    expect(await reply(5)).toEqual([null, null, null, null, null]);
    // One more of that reply, stopped; its cost comes when coverage is over, and is still that ad's.
    harness.insert("cloud_free_model_holds", { id: "late", day, user_id: OWNER, micros: 100, created_at: clock, stopped_at: clock, alias: "gpt-6.2-sol", generation_id: "gen-1" });
    clock += 45 * MINUTE;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    expect(await reply(1)).toEqual([null]);
    expect(harness.row("select own_key_micros from cloud_free_model_meters where user_id = ?", OWNER).own_key_micros).toBe(0);
    clock += MINUTE;
    ownKeyAnswer = () => Response.json({ data: { total_cost: 0.9 } });
    await settleStoppedCalls(harness.env, clock, undefined);
    ownKeyAnswer = answer(0.3);
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    expect(await reply(5)).toEqual([null, null, null, null, "free_models_no_cards"]);
    // A quiet day starts the meter over: what a call from before it cost, known only now, is not the new stretch's.
    harness.insert("cloud_free_model_holds", { id: "before", day, user_id: OWNER, micros: 100, created_at: clock, stopped_at: clock, alias: "gpt-6.2-sol", generation_id: "gen-1" });
    clock += 25 * HOUR;
    harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
    expect(await reply(1)).toEqual([null]);
    ownKeyAnswer = () => Response.json({ data: { total_cost: 0.9 } });
    await settleStoppedCalls(harness.env, clock, undefined);
    expect([harness.rows("select * from cloud_free_model_holds"), harness.row("select own_key_micros from cloud_free_model_meters where user_id = ?", OWNER).own_key_micros]).toEqual([[], 300_000]);
  });

  it("ten turns in a row with no ad to serve stop only the models DAEX pays for, until a real ad; one ad in between starts the count over", async () => {
    let turn = 0;
    const askAd = (turnId: string, phase: Row = { phase: "send" }) => fromPerson("POST", "/cloud/sponsored/ad", { instanceId: null, chatId: "chat-1", turnId, ...phase, device: DEVICE, messages: [{ role: "user", content: "hi" }] }, undefined, { [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION });
    const sendTurn = async () => {
      turn += 1;
      clock += 60_000;
      harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
      const ad = await askAd(`msg-${turn}`);
      const reply = await chat(SOL);
      return [((await ad.json()) as { ad: Row | null }).ad != null, reply.ok ? (await reply.text(), null) : await code(reply)];
    };
    const streak = () => harness.row("select no_fill_streak from cloud_free_model_meters where user_id = ?", OWNER).no_fill_streak;
    await (await chat(SOL)).text();
    ads = "none";
    for (let count = 0; count < 9; count += 1) expect(await sendTurn()).toEqual([false, null]);
    // A home connection gets an ad now and then: never held.
    ads = "fill";
    expect([await sendTurn(), streak()]).toEqual([[true, null], 0]);
    ads = "none";
    for (let count = 0; count < 9; count += 1) expect(await sendTurn()).toEqual([false, null]);
    // Gravity failing to answer is nobody's streak.
    ads = "down";
    expect([(await sendTurn())[1], streak()]).toEqual([null, 9]);
    ads = "none";
    expect(await sendTurn()).toEqual([false, "free_models_no_ads"]);
    const refused = await chat(SOL);
    expect([refused.status, await code(refused)]).toEqual([403, "free_models_no_ads"]);
    expect((await chat()).status).toBe(200);
    ads = "fill";
    expect(await sendTurn()).toEqual([true, null]);
    // Gravity's no ad comes so late that the reply's end asked in its place: one turn, counted once.
    let answerLate!: () => void;
    const asked = new Promise<void>((reached) => {
      ads = () => {
        ads = "none";
        reached();
        return new Promise((resolve) => { answerLate = () => resolve(new Response(null, { status: 204 })); });
      };
    });
    const first = askAd("msg-late");
    await asked;
    clock += 20_000;
    await askAd("msg-late", {});
    expect(streak()).toBe(1);
    answerLate();
    await first;
    expect(streak()).toBe(1);
    // An agent that works on for hours asks between, with a timed card: each with no ad is one more in a row.
    Object.assign(harness.env, { PRICING_V3: "all", GRAVITY_CARDS: "all" });
    for (const key of ["pricing_v3", "gravity_timed_cards"]) setting(key, "all");
    const timedAd = async () => {
      clock += 20 * MINUTE;
      harness.exec("update cloud_free_model_viewers set seen_at = ?", clock);
      return (await (await askAd("msg-long", { phase: "timed", format: "above_prompt" })).json()) as { ad: Row | null; reason?: string };
    };
    await askAd("msg-long");
    expect([(await timedAd()).reason, (await timedAd()).reason, streak()]).toEqual(["no_fill", "no_fill", 4]);
    ads = "fill";
    expect([(await timedAd()).ad != null, streak()]).toEqual([true, 0]);
  });

  it("a saved card raises the daily model limit on admitted Free with no hold", async () => {
    setting("free_github_gate", "open");
    harness.exec("update cloud_accounts set plan = 'free', stripe_customer_id = 'cus_1', unverified_admitted_at = ? where user_id = ?", NOW, OWNER);
    spent(500_000);
    expect(await code(await chat(MINIMAX))).toBe("free_models_connect_github");
    const state = await (await harness.send(OWNER, "GET", "/cloud/account")).json();
    expect(state).toMatchObject({ freePlan: { github: { state: "ok", canUnlockWithCard: true } } });
    harness.net.once.push({ match: /GET .*\/customers\/cus_1\/payment_methods/, reply: harness.net.reply({ data: [{ id: "pm_1", card: { fingerprint: "fp_1" } }] }) });
    expect(await (await harness.send(OWNER, "POST", "/cloud/billing/free-unlock", {})).json()).toEqual({ url: null, unlocked: true });
    expect(await isUnverifiedFreeAccount(harness.env, await loadAccount(harness.env, OWNER, clock))).toBe(false);
    expect([(await chat(MINIMAX)).status, ownKeyCalls]).toEqual([200, 1]);
  });

  it("an account with neither GitHub nor a card stops at 50 cents a day on DAEX's own key; DeepSeek and GLM go on, and GitHub opens the whole day", async () => {
    setting("free_github_gate", "open");
    harness.exec("update cloud_accounts set plan = 'free', unverified_admitted_at = ? where user_id = ?", NOW, OWNER);
    // 2.3 cents left: a call beside a running one holds the most it can cost (2.08 cents), so it waits for that one.
    spent(477_000);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ownKeyAnswer = async () => { await held; return answer(0.004)(); };
    const calls = [chat(MINIMAX), chat(MINIMAX)];
    expect((await Promise.race(calls)).status).toBe(429);
    release();
    const both = await Promise.all(calls);
    await Promise.all(both.filter((response) => response.ok).map((response) => response.text()));
    expect([both.map((response) => response.status).sort(), ownKeyCalls]).toEqual([[200, 429], 1]);
    ownKeyCalls = 0;
    // A usual MiniMax answer (0.52 cents) no longer fits.
    spent(495_000);
    const refused = await chat(MINIMAX);
    expect([refused.status, ((await refused.json()) as { error: Row }).error]).toEqual([403, {
      type: "invalid_request_error", code: "free_models_connect_github",
      message: expect.any(String),
    }]);
    expect([(await chat()).status, (await chat({ model: "ade-free/glm-5.3-flash" })).status]).toEqual([200, 200]);
    // Too many unverified accounts on one network in a day: all Free Models require GitHub or a card, whatever the account spent itself.
    spent(0);
    for (let other = 0; other < 20; other += 1) harness.exec("insert into cloud_unverified_ip_accounts select ip_prefix_hash, ?, created_at from cloud_unverified_ip_accounts where user_id = ?", `other-${other}`, OWNER);
    expect([await code(await chat(MINIMAX)), await code(await chat()), ownKeyCalls]).toEqual(["free_models_connect_github", "free_models_connect_github", 0]);
    harness.insert("cloud_free_github_claims", { github_user_id: 501, user_id: OWNER, claimed_at: NOW });
    expect([(await chat(MINIMAX)).status, (await chat()).status, ownKeyCalls]).toEqual([200, 200, 1]);
  });

  it("the month's cost, and the free part the owner's cap reads, count what DAEX's own key spent, a deleted account's too", async () => {
    const month = async () => {
      await refreshCostEstimate(harness.env, [], NOW);
      return harness.rows("select key, value from cloud_settings where key in ('cost_mtd_micros', 'free_cost_mtd_micros') order by key").map((row) => Number(row.value));
    };
    const before = await month();
    spent(4_000_000);
    harness.insert("cloud_free_model_spend", { day, user_id: "*", micros: 9_000_000, calls: 3 });
    const after = await month();
    // $4 of the $9 is a paid account's; the other $5 has no account left.
    expect(after.map((micros, index) => micros - before[index]!)).toEqual([9_000_000, 5_000_000]);

    // Deleted while a call runs: the call keeps its whole room in everyone's day, and its real cost lands under the hash, nothing under the account.
    harness.exec("delete from cloud_free_model_spend");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ownKeyAnswer = async () => { await held; return answer(0.25)(); };
    const running = chat(SOL);
    await vi.waitFor(() => expect(ownKeyCalls).toBe(1));
    const [hold] = harness.rows("select most_micros from cloud_free_model_holds");
    expect(hold!.most_micros).toBeGreaterThan(320_000);
    await deleteCloudAccount({ ...harness.env, PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "directory-secret", ACTIVITY_RELAY: { fetch: async () => Response.json({ ok: true }) } } as never, OWNER);
    const gone = expect.stringMatching(/^deleted:/);
    expect(harness.rows("select user_id, most_micros from cloud_free_model_holds")).toEqual([{ user_id: gone, ...hold }]);
    release();
    await (await running).text();
    await vi.waitFor(() => expect(harness.rows("select * from cloud_free_model_holds")).toEqual([]));
    expect(harness.rows("select user_id, micros from cloud_free_model_spend order by user_id")).toEqual([{ user_id: "*", micros: 250_000 }, { user_id: gone, micros: 250_000 }]);
    // Deleting the account doesn't hide that money from the spending backstop, which keeps the total and no account.
    expect(harness.rows("select kind, micros from cloud_unverified_spend_buckets")).toEqual([{ kind: "free_models", micros: 250_000 }]);
    expect(harness.rows("select * from cloud_unverified_account_spend")).toEqual([]);
  });
});
