import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION, type CloudAccountState } from "../src/cloud/contract";
import { runIdleCleanup } from "../src/cloud/idleCleanup";
import { createCloudProvider } from "../src/cloud/provider";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, landBeforeIn, NOW, OTHER, OWNER, provide, providerCalls, savedAll, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";

/**
 * A size's disk cap came down, two shapes left the list and big disks are
 * deleted sooner, all while computers from before are running: what must not
 * break for them, and what their disks cost, through the real routes and cron.
 */

let clock = NOW;
let harness: Harness;
const originalFetch = globalThis.fetch;
const PRO: Row = { plan: "paid", paid_plan: "pro", included_milli: 1_600_000, stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", stripe_status: "active" };
type Shape = { type: string; cpu: number; memory: number };
const XLARGE: Shape = { type: "vm", cpu: 4, memory: 16 };
const LEGACY_2_4: Shape = { type: "vm", cpu: 2, memory: 4 };
const LEGACY_4_32: Shape = { type: "vm", cpu: 4, memory: 32 };
const LANE = "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21";
const CLERK_USERS = "https://api.clerk.com/v1/users/";
const RESEND = "https://api.resend.com";
const address = () => new Response(JSON.stringify({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "person@example.test" }] }));

beforeEach(async () => {
  clock = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
  Object.assign(harness.env, { STRIPE_PRO_PRICE_ID: "price_pro", CLERK_SECRET_KEY: "sk_test", RESEND_API_KEY: "resend-key" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

/** A stopped computer of this shape and disk, the same at the provider. */
function seedStopped(size: Shape, diskGb: number): void {
  seedComputer(harness, { type: size.type, cpu: size.cpu, memory_gb: size.memory, disk_gb: diskGb, status: "stopped", awake_since: null, last_awake_at: NOW - HOUR });
  const instance = provide(harness, INSTANCE, "stopped");
  instance.type = size.type;
  instance.resources = { cpu: size.cpu, memory: size.memory, disk: diskGb };
}

describe("DAEX Cloud sizes", () => {
  it("the catalog keeps the four rows shipped apps read by tier, and every row whole numbers (a phone drops the whole catalog over one bad row)", async () => {
    seedAccount(harness, OWNER, PRO);
    const { catalog } = (await (await harness.send(OWNER, "GET", "/cloud/account")).json()) as CloudAccountState;
    expect(catalog.sizes.filter((size) => size.tier).map((size) => [size.tier, size.label, size.type, size.cpu, size.memoryGb, size.multiplierMilli, size.offered])).toEqual([
      ["small", "Small", "default", 2, 4, 0, true],
      ["medium", "Medium", "default", 4, 8, 1000, true],
      ["large", "Large", "vm", 4, 8, 2500, true],
      ["xlarge", "X-Large", "vm", 4, 16, 4000, true],
    ]);
    expect(catalog.sizes.filter((size) => ![size.cpu, size.memoryGb, size.multiplierMilli, size.diskMaxGb].every(Number.isInteger))).toEqual([]);
    expect(catalog.sizes.filter((size) => !size.tier && size.offered).map((size) => size.id)).toEqual([
      "c-4x16",
      "c-4x32",
      "vm-2x8",
      "vm-8x32",
    ]);
    expect(catalog.sizes.filter((size) => !size.offered).map((size) => size.id)).toEqual([
      "vm-2x4",
      "vm-4x32",
    ]);
  });

  it.each<[string, Shape, number, "resize" | "fork", Row, number]>([
    ["100 GB X-Large to 8 CPU, 32 GB (cap 80) keeps its disk", XLARGE, 100, "resize", { shapeId: "vm-8x32" }, 200],
    ["a copy of a 100 GB X-Large", XLARGE, 100, "fork", {}, 201],
    ["100 GB X-Large down to Large", XLARGE, 100, "resize", { cpu: 4, memory: 8 }, 403],
    ["100 GB X-Large grows its disk", XLARGE, 100, "resize", { cpu: 4, memory: 16, disk: 104 }, 403],
    ["100 GB X-Large to 8 CPU, 32 GB with more disk", XLARGE, 100, "resize", { cpu: 8, memory: 32, disk: 104 }, 403],
    ["a legacy 2 CPU, 4 GB full computer grows its disk", LEGACY_2_4, 40, "resize", { cpu: 2, memory: 4, disk: 44 }, 200],
    ["a legacy 2 CPU, 4 GB full computer grows past Large's disk", LEGACY_2_4, 48, "resize", { cpu: 2, memory: 4, disk: 52 }, 403],
    ["a legacy 4 CPU, 32 GB computer with 100 GB leaves for X-Large", LEGACY_4_32, 100, "resize", { cpu: 4, memory: 16 }, 200],
    ["a legacy 4 CPU, 32 GB computer with 100 GB to Large", LEGACY_4_32, 100, "resize", { cpu: 4, memory: 8 }, 403],
    ["a legacy full computer leaves for Large", LEGACY_2_4, 40, "resize", { cpu: 4, memory: 8 }, 200],
    ["X-Large to the legacy 4 CPU, 32 GB", XLARGE, 28, "resize", { cpu: 4, memory: 32 }, 400],
    ["X-Large to a standard size", XLARGE, 28, "resize", { shapeId: "c-4x32" }, 400],
  ])("%s", async (_label, from, diskGb, action, body, status) => {
    seedAccount(harness, OWNER, PRO);
    seedStopped(from, diskGb);

    const response = await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/${action}`, body);

    expect(response.status).toBe(status);
    expect(providerCalls(harness, /POST .*\/(resize|fork)$/)).toHaveLength(status < 300 ? 1 : 0);
    expect(computer(harness).disk_gb).toBe(status === 200 ? body.disk ?? diskGb : diskGb);
  });

  /** The one offered size whose Pricing v3 rate (1600) isn't its own (1650). */
  const SIXTEEN: Shape = { type: "default", cpu: 4, memory: 16 };
  const seedV3Tester = () => {
    Object.assign(harness.env, { PRICING_V3: "all" });
    harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
    harness.insert("cloud_settings", { key: "pricing_v3", value: "testers", updated_at: NOW });
    harness.insert("cloud_sponsored_testers", { user_id: OWNER, added_at: NOW });
    seedAccount(harness, OWNER, PRO);
  };
  const billed = () => harness.rows("select coalesce(sum(metered_milli), 0) as milli from cloud_computer_days")[0]!.milli;

  it.each<[string, () => Promise<Response>]>([
    ["made", () => harness.send(OWNER, "POST", "/cloud/instances", { type: "default", resources: { cpu: 4, memory: 16 }, metadata: { ade_request_id: "req-16" } })],
    ["copied", () => { seedStopped(SIXTEEN, 20); return harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/fork`, {}); }],
  ])("under Pricing v3 a 16 GB computer costs the catalog's rate from the second it is %s", async (_label, make) => {
    seedV3Tester();

    const response = await make();

    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(computer(harness, id)).toMatchObject({ multiplier_milli: 1600, ad_full_milli: null, awake_since: NOW });
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the next tick", () => harness.tick()],
    ["a wake before it", () => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {})],
    ["a wake once Pricing v3 is off", () => {
      harness.exec("update cloud_settings set value = 'off' where key = 'pricing_v3'");
      return harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {});
    }],
  ])("a sleeping 16 GB computer goes back to its own rate when its account leaves Pricing v3: %s", async (_label, next) => {
    seedV3Tester();
    seedStopped(SIXTEEN, 20);
    harness.exec("update cloud_computers set multiplier_milli = 1600");
    harness.exec("delete from cloud_sponsored_testers");

    await next();

    expect(computer(harness).multiplier_milli).toBe(1650);
    expect(billed()).toBe(0);
  });

  it("a create at a legacy size is refused, but one that worked while the size was offered still answers its computer", async () => {
    seedAccount(harness, OWNER, PRO);
    seedComputer(harness, { type: "vm", cpu: 2, memory_gb: 4, request_id: "req-before" });
    provide(harness, INSTANCE, "running", { ade_request_id: "req-before" });
    const create = (requestId: string) => harness.send(OWNER, "POST", "/cloud/instances", { type: "vm", resources: { cpu: 2, memory: 4 }, metadata: { ade_request_id: requestId } });
    const again = await create("req-before");
    expect([again.status, ((await again.json()) as { id?: string }).id]).toEqual([200, INSTANCE]);
    expect((await create("req-new")).status).toBe(400);
    expect(providerCalls(harness, /POST .*\/instances$/)).toEqual([]);
  });

  // Apps in use show such a lane as Small and send no size: anything bigger would charge what they never said.
  it.each<[string, Row, string]>([
    ["the app names no size", {}, "small"],
    ["the app names its size", { shapeId: "c-4x16" }, "c-4x16"],
  ])("a lane freed on a size with no tier comes back at the size the person was shown: %s", async (_label, size, restored) => {
    const shape = { type: "default", cpu: 4, memory_gb: 16 };
    Object.assign(harness.env, { CLOUD_LAUNCH_JOIN_KEY: "join-key-test", CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"), CLOUD_CHATS: memoryBucket() });
    harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
    seedAccount(harness, OWNER);
    const lane = { lane_id: LANE, lane_name: "Fix the login page" };
    seedComputer(harness, { machine_key: "key-gone", ...lane, lane_project_origin: "https://github.com/acme/widgets", lane_branch: "ade/fix-login", ...shape });
    const row = { lastSeq: 1, laneId: LANE, projectKey: "github.com/acme/widgets", provider: "claude", model: "claude-sonnet" };
    expect((await harness.send(OWNER, "PUT", "/cloud/chats/key-gone/c1/parts/1", { instanceId: INSTANCE, text: "{}\n", row })).status).toBe(200);
    harness.exec("update cloud_computers set deleted_at = ?, status = 'deleted' where instance_id = ?", NOW, INSTANCE);
    harness.insert("cloud_lanes_without_computer", {
      user_id: OWNER, ...lane, project_origin: "https://github.com/acme/widgets", branch_ref: "ade/fix-login", reason: "idle_cleanup", ...shape,
      former_instance_id: INSTANCE, former_machine_key: "key-gone", created_at: NOW,
    });
    const v3 = { [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION };

    const { lanes } = (await (await harness.send(OWNER, "GET", "/cloud/lanes/without-computer", undefined, v3)).json()) as { lanes: Row[] };
    expect(lanes[0]).toMatchObject({ type: "default", cpu: 4, memoryGb: 16, shapeId: "c-4x16", sizeId: null });
    expect((await harness.send(OWNER, "POST", "/cloud/chats/key-gone/c1/messages", { messageId: "m1", text: "Go on.", ...size }, v3)).status).toBe(201);
    expect(harness.row("select size_id from cloud_launches where continue_chat_id = 'c1'").size_id).toBe(restored);
  });

  it("a launch may name a legacy size only for the lane that ran at it", async () => {
    Object.assign(harness.env, { CLOUD_LAUNCH_JOIN_KEY: "join-key-test", WEB_CLIENT_ORIGIN: "https://app.ade.test" });
    harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
    seedAccount(harness, OWNER, PRO);
    harness.insert("cloud_lanes_without_computer", {
      user_id: OWNER, lane_id: LANE, lane_name: "Fix the login page", project_origin: "https://github.com/acme/widgets", branch_ref: "ade/fix-login",
      reason: "freed", type: "vm", cpu: 4, memory_gb: 32, former_instance_id: "gone", former_machine_key: "key-gone", created_at: NOW,
    });
    const launch = async (launchId: string, laneId: string, shapeId: string) => (await harness.send(OWNER, "POST", "/cloud/launches", {
      launchId, kind: "chat", shapeId, project: { origin: "https://github.com/acme/widgets" }, lane: { id: laneId, name: "Fix the login page" },
      chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Go on." },
    })).status;
    expect(await launch("0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a11", "7d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c22", "vm-4x32")).toBe(400);
    expect(await launch("0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a12", LANE, "vm-2x4")).toBe(400);
    expect(await launch("0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a13", LANE, "vm-4x32")).toBe(201);
  });
});

describe("DAEX Cloud big disks, asleep", () => {
  const run = () => runIdleCleanup(harness.env, createCloudProvider("provider-key"), clock);
  const deletes = () => providerCalls(harness, new RegExp(`DELETE .*/instances/${INSTANCE}$`)).length;
  const emails = () => providerCalls(harness, /POST https:\/\/api\.resend\.com/).length;
  /** A computer last used `idleMs` ago, asleep with its lane saved. */
  function seedIdle(idleMs: number, overrides: Row): void {
    const at = clock - idleMs;
    seedComputer(harness, {
      status: "sleeping", awake_since: null, last_awake_at: at, status_changed_at: at, created_at: clock - 30 * DAY, machine_key: "key-a",
      lane_id: "lane_pricing", lane_name: "pricing-page", lane_project_origin: "github.com/acme/web", lane_branch: "ade/pricing-page",
      backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: at, ...overrides,
    });
    provide(harness, INSTANCE, "sleeping");
  }

  // The shorter rules meet computers already asleep for longer: each is warned first and keeps the full lead.
  it.each<[string, Row, number, number, number]>([
    ["paid, 44 GB", PRO, 44, DAY, 2],
    ["paid, 24 GB", PRO, 24, 2 * DAY, 4],
    ["paid, 40 GB", PRO, 40, 2 * DAY, 4],
    ["free, 24 GB (never more than Free's 3 days)", {}, 24, DAY, 3],
    ["free, 44 GB", {}, 44, DAY, 2],
  ])("9 days asleep when its rule got shorter, warned with the full lead before the delete: %s", async (_label, plan, diskGb, leadMs, days) => {
    seedAccount(harness, OWNER, plan);
    // The account's address, for every email the run sends.
    for (let index = 0; index < 3; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    seedIdle(9 * DAY, { disk_gb: diskGb });
    for (; clock < NOW + leadMs; clock += HOUR) {
      await run();
      expect([deletes(), computer(harness).idle_deletes_at]).toEqual([0, NOW + leadMs]);
    }
    // The warning, then the last email.
    expect(emails()).toBe(2);
    await run();
    expect(deletes()).toBe(1);
    expect(harness.rows("select reason from cloud_power_log where instance_id = ?", INSTANCE)).toEqual([{ reason: `idle_cleanup_day_${days}` }]);
  });

  // A delete never follows a warning that didn't arrive, however long the outage.
  it.each<[string, string, number, number, number, string?]>([
    ["Resend refuses the first warning for 30 hours", RESEND, 429, 0, 30],
    ["Clerk can't say the address for 30 hours", CLERK_USERS, 503, 0, 30],
    ["Resend refuses the last warning until past the announced time", RESEND, 500, 12, 40],
    ["the first warning is still pending", RESEND, 409, 0, 30, "concurrent_idempotent_requests"],
    ["the follow-up conflicts after its date changes", RESEND, 409, 12, 40, "invalid_idempotent_request"],
  ])("a delete waits until its warnings went out: %s", async (_label, broken, status, fromHour, toHour, name) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(9 * DAY, { disk_gb: 48 });
    const network = harness.net.fetchStub;
    const isDown = () => clock >= NOW + fromHour * HOUR && clock < NOW + toHour * HOUR;
    const warnings: Array<{ at: number; key: string | null; arrived: boolean }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const refused = isDown() && url.startsWith(broken);
      if (url.startsWith(RESEND) && String(init?.body).includes("will be deleted")) warnings.push({ at: clock, key: new Headers(init?.headers).get("idempotency-key"), arrived: !refused });
      if (refused) return Response.json({ name }, { status });
      return url.startsWith(CLERK_USERS) ? address() : network(input, init);
    });

    for (; deletes() === 0 && clock < NOW + 10 * DAY; clock += HOUR) {
      await run();
      if (isDown()) expect([deletes(), computer(harness).idle_emailed_at]).toEqual([0, fromHour === 0 ? null : NOW]);
    }

    const deletedAt = Number(computer(harness).deleted_at);
    const arrived = warnings.filter((entry) => entry.arrived);
    // Both went out, the first a full day before the delete and the last hours before it.
    expect(arrived).toHaveLength(2);
    expect(deletedAt - arrived[0]!.at).toBeGreaterThanOrEqual(DAY);
    expect(deletedAt - arrived[1]!.at).toBeGreaterThanOrEqual(5 * HOUR);
    expect(deletedAt).toBeLessThan(NOW + toHour * HOUR + 2 * DAY);
    // Every try of one email carries one key, so a send whose answer was lost arrives once.
    expect(new Set(warnings.map((entry) => entry.key)).size).toBe(2);
  });

  it("a held computer whose warning email was reset (0155) re-warns with the full lead before its retry can delete it", async () => {
    seedAccount(harness, OWNER);
    for (let index = 0; index < 4; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    // Held after a transient provider error, then 0155 cleared idle_emailed_at; retryAt is already due.
    seedIdle(4 * DAY, {
      idle_warned_at: NOW - 2 * DAY,
      idle_deletes_at: NOW - DAY,
      idle_emailed_at: null,
      idle_held_at: NOW - DAY,
      idle_held_reason: "DAEX couldn't reach this computer.",
      idle_held_count: 1,
    });

    await run();
    expect([deletes(), emails(), computer(harness).idle_deletes_at]).toEqual([0, 1, NOW + DAY]);

    // Still held off until the follow-up and full lead pass.
    clock = NOW + DAY - 6 * HOUR;
    await run();
    expect([deletes(), emails()]).toEqual([0, 2]);

    clock = NOW + DAY - 60_000;
    await run();
    expect(deletes()).toBe(0);

    clock = NOW + DAY;
    await run();
    expect(deletes()).toBe(1);
    expect(emails()).toBe(3); // warning, 6 h follow-up, deleted
  });

  it("a held computer with a later retry waits until its lead window to re-warn after 0155", async () => {
    seedAccount(harness, OWNER, PRO);
    for (let index = 0; index < 6; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    // Held on Paid with count=3 (4-day retry backoff -> NOW + 4d) after 0155 cleared idle_emailed_at.
    seedIdle(10 * DAY, {
      idle_warned_at: NOW - 3 * DAY,
      idle_deletes_at: NOW,
      idle_emailed_at: null,
      idle_held_at: NOW,
      idle_held_reason: "DAEX couldn't reach this computer.",
      idle_held_count: 3,
    });

    // 3 days + 1 hour before retryAt: still outside Paid's 3-day lead window, so no premature email.
    clock = NOW + DAY - HOUR;
    await run();
    expect([deletes(), emails()]).toEqual([0, 0]);

    // Inside Paid's 3-day lead window: warns at +1d, +2d, +3d, then deletes at retryAt (+4d).
    for (let day = 1; day <= 3; day += 1) {
      clock = NOW + day * DAY;
      await run();
      expect([deletes(), emails()]).toEqual([0, day]);
    }
    clock = NOW + 4 * DAY;
    await run();
    expect(deletes()).toBe(1);
  });

  it("a Free held computer upgraded to Paid re-warns on Paid's schedule before deleting at day 10", async () => {
    seedAccount(harness, OWNER, PRO);
    for (let index = 0; index < 6; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    // Warned and held at day 3 on Free (retryAt = day 4), then upgraded to Paid at day 4.
    seedIdle(4 * DAY, {
      idle_warned_at: NOW - 2 * DAY,
      idle_deletes_at: NOW - DAY,
      idle_emailed_at: NOW - DAY - 6 * HOUR,
      idle_held_at: NOW - DAY,
      idle_held_reason: "DAEX couldn't reach this computer.",
      idle_held_count: 1,
    });

    // Day 4..6: before Paid's 3-day lead (day 7) — neither deleted nor warned yet.
    for (const day of [4, 6]) {
      clock = NOW + (day - 4) * DAY;
      await run();
      expect([deletes(), emails()]).toEqual([0, 0]);
    }

    // Day 7: Paid warning fires and clears the stale Free hold; follow-ups on days 8 and 9; deleted day 10.
    clock = NOW + 3 * DAY;
    await run();
    expect([deletes(), emails(), computer(harness).idle_held_at, computer(harness).idle_deletes_at]).toEqual([0, 1, null, NOW + 6 * DAY]);

    clock = NOW + 4 * DAY;
    await run();
    clock = NOW + 5 * DAY;
    await run();
    expect([deletes(), emails()]).toEqual([0, 3]);

    clock = NOW + 6 * DAY;
    await run();
    expect(deletes()).toBe(1);
  });

  it("an unsaved held computer sends no false delete warnings across 0155 or upgrade, blocks a mid-run backup, and warns with full lead once saved", async () => {
    seedAccount(harness, OWNER);
    for (let index = 0; index < 4; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    // Held with no saved backup, then 0155 cleared idle_emailed_at; retryAt is due now.
    seedIdle(4 * DAY, {
      backup_rest_at: null,
      backup_report_id: null,
      backup_report_state: null,
      idle_warned_at: NOW - 2 * DAY,
      idle_deletes_at: NOW - DAY,
      idle_emailed_at: null,
      idle_held_at: NOW - DAY,
      idle_held_reason: "DAEX hasn't saved this lane's work yet.",
      idle_held_count: 1,
    });

    // Retry while unsaved: still held with increased backoff, zero emails.
    await run();
    expect([deletes(), emails(), computer(harness).idle_held_count]).toEqual([0, 0, 2]);

    // Next retry (2 days later): even if a backup lands mid-run, claimDelete refuses the unwarned delete.
    clock = NOW + 2 * DAY;
    landBeforeIn(harness, /s\.all_saved, s\.ignored_saved/, async () => {
      harness.exec("update cloud_computers set backup_rest_at = ?, backup_report_id = 'saved', backup_report_state = 'current' where instance_id = ?", clock, INSTANCE);
      savedAll(harness);
    });
    await run();
    expect([deletes(), emails()]).toEqual([0, 0]);

    // Now saved: next tick warns with the full Free lead, follows up 6 h before, then deletes.
    clock += 60_000;
    await run();
    expect([deletes(), emails(), computer(harness).idle_deletes_at]).toEqual([0, 1, clock + DAY]);

    clock += DAY - 6 * HOUR;
    await run();
    expect([deletes(), emails()]).toEqual([0, 2]);

    clock += 6 * HOUR;
    await run();
    expect(deletes()).toBe(1);
  });

  it.each<[string, () => void]>([
    ["an older DAEX saved it, which says nothing of the files git ignores", () => harness.exec("update cloud_computer_saves set ignored_saved = 0")],
    ["a chat didn't reach the account", () => harness.exec("update cloud_computer_saves set all_saved = 0")],
    // Another device wakes it and it rests again, after the save was read.
    ["it was used between the check and the delete's claim", () => landBeforeIn(harness, /set idle_deleting_at = \?/, async () => harness.exec("update cloud_computers set backup_report_id = 'later'"))],
  ])("never deletes a big disk's computer whose time is up when %s", async (_label, arrange) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(6 * DAY, { disk_gb: 100, idle_warned_at: NOW - DAY, idle_deletes_at: NOW, idle_emailed_at: NOW - 6 * HOUR });
    arrange();
    await run();
    expect([deletes(), computer(harness).idle_deleting_at]).toEqual([0, null]);
  });

  it("claimDelete refuses a delete when idle_emailed_at is cleared before its claim", async () => {
    seedAccount(harness, OWNER);
    for (let index = 0; index < 4; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: address() });
    }
    seedIdle(4 * DAY, { idle_warned_at: NOW - DAY, idle_deletes_at: NOW, idle_emailed_at: NOW - 6 * HOUR });
    landBeforeIn(harness, /set idle_deleting_at = \?/, async () => harness.exec("update cloud_computers set idle_emailed_at = null where instance_id = ?", INSTANCE));

    await run();
    expect([deletes(), emails()]).toEqual([0, 0]);

    // Next tick re-warns with the full lead instead of deleting unwarned.
    clock += 60_000;
    await run();
    expect([deletes(), emails(), computer(harness).idle_deletes_at]).toEqual([0, 1, clock + DAY]);
  });

  it.each<[string, Row, number]>([["goes through and counts as use", {}, 200], ["is refused while the cleanup deletes it", { idle_claimed_at: NOW, idle_deleting_at: NOW }, 409]])("a disk grow on a resting computer %s", async (_label, row, status) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(6 * DAY, { type: "vm", cpu: 4, memory_gb: 16, disk_gb: 20, status: "stopped", ...row });
    const instance = provide(harness, INSTANCE, "stopped");
    Object.assign(instance, { type: "vm", resources: { cpu: 4, memory: 16, disk: 20 } });
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/resize`, { cpu: 4, memory: 16, disk: 44 })).status).toBe(status);
    expect(computer(harness).disk_gb).toBe(status === 200 ? 44 : 20);
    if (status !== 200) return;
    // At 44 GB, 6 days unused would be 4 days too many.
    await run();
    expect([deletes(), computer(harness).idle_warned_at]).toEqual([0, null]);
  });

  it.each<[string, number, Row, number | null, Row?]>([
    ["a 20 GB disk keeps the paid 10 days", 20, {}, null],
    ["a big disk an automation's event can wake keeps the paid 10 days", 100, {}, null, { topic: "linear-org:acme", updated_at: NOW - 9 * DAY, filter_json: null }],
    ["a big disk already announced for later keeps that time", 100, { idle_warned_at: NOW - HOUR, idle_deletes_at: NOW + 3 * DAY, idle_emailed_at: NOW - HOUR }, NOW + 3 * DAY],
  ])("not hurried by the shorter rule, 6 days asleep on a paid plan: %s", async (_label, diskGb, row, deletesAt, listener) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(6 * DAY, { disk_gb: diskGb, ...row });
    if (listener) harness.insert("cloud_event_wakes", { instance_id: INSTANCE, user_id: OWNER, ...listener });
    await run();
    expect([deletes(), emails(), computer(harness).idle_deletes_at]).toEqual([0, 0, deletesAt]);
  });

  // Its delete would end the automation, however late the computer names it; a wait that ended wakes nothing.
  it.each<[string, Row, number]>([
    ["an automation saved just before the delete's claim keeps it", { filter_json: null }, 0],
    ["a chat's wait that already ended doesn't", { filter_json: JSON.stringify({ waits: [{ type: "github.pr_merged", waitUntil: new Date(NOW - HOUR).toISOString() }] }) }, 1],
  ])("a big disk's shorter time is up, and %s", async (_label, listener, deleted) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(6 * DAY, { disk_gb: 100, idle_warned_at: NOW - DAY, idle_deletes_at: NOW, idle_emailed_at: NOW - 6 * HOUR });
    const listen = () => harness.insert("cloud_event_wakes", { instance_id: INSTANCE, user_id: OWNER, topic: "linear-org:acme", updated_at: NOW, ...listener });
    if (deleted) listen();
    const prepare = harness.env.DB.prepare.bind(harness.env.DB);
    let claims = 0;
    vi.spyOn(harness.env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("set idle_deleting_at = ?") && (claims += 1) === 1 && !deleted) listen();
      return prepare(sql);
    });
    await run();
    expect([claims, deletes()]).toEqual([1, deleted]);
  });

  it("an account whose big disk slept all day has its day in analytics, with its cost split as the provider billed it", async () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    Object.assign(harness.env, { POSTHOG_PROJECT_TOKEN: "phc_test" });
    seedAccount(harness, OWNER, PRO);
    seedStopped(XLARGE, 100);
    // Gone before the run that reports the day.
    harness.exec("update cloud_computers set deleted_at = ?, status = 'deleted' where instance_id = ?", NOW + HOUR, INSTANCE);
    // Asleep too, and missing from the provider's bill below: its disk is estimated, never dropped. It had 20 GB that day and grew after it.
    seedComputer(harness, { instance_id: "unbilled1234", disk_gb: 60, status: "stopped", awake_since: null, last_awake_at: NOW - HOUR });
    provide(harness, "unbilled1234", "stopped").resources = { cpu: 2, memory: 4, disk: 60 };
    harness.insert("cloud_disk_days", { user_id: OWNER, day, peak_gb: 120, plan_gb: 0, billable: 120, free: 0 });
    seedAccount(harness, OTHER);
    // Every revision bills until its template is gone, a failed refresh's too; a first build that never stored one bills nothing.
    const gb = (size: number | null, revision: number) => ({ revision, snapshot_id: `snap_${revision}`, size_bytes: size == null ? null : size * 1024 ** 3 });
    const templates: Record<string, { user: string; status: string; revisions: ReturnType<typeof gb>[] | null }> = {
      refreshed: { user: OWNER, status: "ready", revisions: [gb(5, 2), gb(10, 1)] },
      failed: { user: OWNER, status: "failed", revisions: [gb(3, 1)] },
      unsized: { user: OWNER, status: "saving", revisions: [gb(null, 1)] },
      never: { user: OWNER, status: "deleting", revisions: null },
      only: { user: OTHER, status: "ready", revisions: [gb(4, 1)] },
      gone: { user: "user_gone", status: "deleting", revisions: [gb(2, 1)] },
    };
    for (const [id, { user, status }] of Object.entries(templates)) {
      harness.insert("cloud_repo_snapshots", {
        id, user_id: user, repo_key: id, instance_type: "vm", snapshot_name: id, base_template_version: "ade@3", disk_gb: 28, size_bytes: null,
        status, last_used_at: NOW, created_at: NOW - DAY, updated_at: NOW,
      });
    }
    harness.insert("cloud_settings", { key: "last_daily_day", value: day, updated_at: NOW });
    const events: Array<{ event: string; properties: Row }> = [];
    const network = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const template = /\/v1\/templates\/([a-z]+)$/.exec(url)?.[1];
      const found = template ? templates[template] : null;
      if (found?.revisions && (init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ name: template, status: found.status === "deleting" ? "ready" : found.status, revisions: found.revisions }));
      if (url.includes("/v1/usage?")) return new Response(JSON.stringify({ instances: [{ id: INSTANCE, awake_minutes: 0, total_micros: 250_000, cpu_micros: 0, memory_micros: 0, disk_micros: 250_000 }] }));
      if (!url.includes("/i/v0/e/")) return network(input, init);
      events.push(JSON.parse(String(init?.body)) as { event: string; properties: Row });
      return new Response("{}");
    });

    clock = NOW + DAY;
    await harness.tick();

    expect(harness.row(`select cost_micros, compute_cost_micros, disk_cost_micros, snapshot_cost_micros, snapshot_unknown_count, container_count, vm_count
      from cloud_account_days where user_id = ? and day = ?`, OWNER, day)).toEqual({
      cost_micros: 362_940, compute_cost_micros: 0, disk_cost_micros: 315_600, snapshot_cost_micros: 47_340, snapshot_unknown_count: 1, container_count: 1, vm_count: 1,
    });
    // A deleted account's snapshot still counts, under its hash: its ID is never written again.
    expect(harness.rows("select snapshot_cost_micros, user_id like 'deleted:%' as hashed from cloud_account_days where day = ? and user_id not in (?, ?)", day, OWNER, OTHER)).toEqual([{ snapshot_cost_micros: 5_260, hashed: 1 }]);
    const days = () => events.filter((entry) => entry.event === "ade_cloud_day").map((entry) => entry.properties);
    await vi.waitFor(() => expect(days()).toHaveLength(2));
    expect(days().find((entry) => entry.plan === "pro")).toMatchObject({
      wakes: 0, full_computers: 1, largest_disk: "44+", compute_cost: "0", disk_cost: "0.10-1", snapshot_cost: "0.01-0.10", unsized_snapshots: 1, cost_driver: "disk",
    });
    expect(days().find((entry) => entry.plan === "free")).toMatchObject({ wakes: 0, largest_disk: "none", cost_driver: "snapshots" });
  });
});
