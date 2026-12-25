import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION, type CloudAccountState } from "../src/cloud/contract";
import { runIdleCleanup } from "../src/cloud/idleCleanup";
import { createCloudProvider } from "../src/cloud/provider";
import { buildCloudHarness, computer, DAY, HOUR, INSTANCE, NOW, OWNER, provide, providerCalls, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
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
    expect(catalog.sizes.filter((size) => !size.tier && size.offered)).toEqual([]);
  });

  it.each<[string, Shape, number, "resize" | "fork", Row, number]>([
    ["100 GB X-Large to 8 CPU, 32 GB (cap 80) keeps its disk", XLARGE, 100, "resize", { shapeId: "vm-8x32" }, 200],
    ["a copy of a 100 GB X-Large", XLARGE, 100, "fork", {}, 201],
    ["100 GB X-Large down to Large", XLARGE, 100, "resize", { cpu: 4, memory: 8 }, 403],
    ["100 GB X-Large grows its disk", XLARGE, 100, "resize", { cpu: 4, memory: 16, disk: 104 }, 403],
    ["100 GB X-Large to 8 CPU, 32 GB with more disk", XLARGE, 100, "resize", { cpu: 8, memory: 32, disk: 104 }, 403],
    ["a legacy 2 CPU, 4 GB full computer grows its disk", LEGACY_2_4, 40, "resize", { cpu: 2, memory: 4, disk: 44 }, 200],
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

  it("a lane freed on a size with no tier comes back at that very size, never as Small", async () => {
    const LANE = "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21";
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
    expect((await harness.send(OWNER, "POST", "/cloud/chats/key-gone/c1/messages", { messageId: "m1", text: "Go on." }, v3)).status).toBe(201);
    expect(harness.row("select size_id from cloud_launches where continue_chat_id = 'c1'").size_id).toBe("c-4x16");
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
    ["free, 24 GB (never more than Free's 3 days)", {}, 24, DAY, 3],
  ])("9 days asleep when its rule got shorter, warned with the full lead before the delete: %s", async (_label, plan, diskGb, leadMs, days) => {
    seedAccount(harness, OWNER, plan);
    // The account's address, for every email the run sends.
    for (let index = 0; index < 3; index += 1) {
      harness.net.once.push({ match: /GET https:\/\/api\.clerk\.com\/v1\/users\//, reply: harness.net.reply({ primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "person@example.test" }] }) });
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

  it.each<[string, number, Row, number | null]>([
    ["a 20 GB disk keeps the paid 10 days", 20, {}, null],
    ["a big disk already announced for later keeps that time", 100, { idle_warned_at: NOW - HOUR, idle_deletes_at: NOW + 3 * DAY, idle_emailed_at: NOW - HOUR }, NOW + 3 * DAY],
  ])("not hurried by the shorter rule, 6 days asleep on a paid plan: %s", async (_label, diskGb, row, deletesAt) => {
    seedAccount(harness, OWNER, PRO);
    seedIdle(6 * DAY, { disk_gb: diskGb, ...row });
    await run();
    expect([deletes(), emails(), computer(harness).idle_deletes_at]).toEqual([0, 0, deletesAt]);
  });

  it("an account whose big disk slept all day has its day in analytics, with its cost split by what it paid for", async () => {
    const day = new Date(NOW).toISOString().slice(0, 10);
    Object.assign(harness.env, { POSTHOG_PROJECT_TOKEN: "phc_test" });
    seedAccount(harness, OWNER, PRO);
    seedStopped(XLARGE, 100);
    // Gone before the run that reports the day.
    harness.exec("update cloud_computers set deleted_at = ?, status = 'deleted' where instance_id = ?", NOW + HOUR, INSTANCE);
    harness.insert("cloud_disk_days", { user_id: OWNER, day, peak_gb: 100, plan_gb: 0, billable: 100, free: 0 });
    for (const [id, bytes] of [["sized", 10 * 1024 ** 3], ["unsized", null]] as const) {
      harness.insert("cloud_repo_snapshots", {
        id, user_id: OWNER, repo_key: id, instance_type: "vm", snapshot_name: id, base_template_version: "ade@3", disk_gb: 28, size_bytes: bytes,
        status: "ready", last_used_at: NOW, created_at: NOW - DAY, updated_at: NOW,
      });
    }
    harness.insert("cloud_settings", { key: "last_daily_day", value: day, updated_at: NOW });
    const events: Array<{ event: string; properties: Row }> = [];
    const network = harness.net.fetchStub;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).includes("/i/v0/e/")) return network(input, init);
      events.push(JSON.parse(String(init?.body)) as { event: string; properties: Row });
      return new Response("{}");
    });

    clock = NOW + DAY;
    await harness.tick();

    expect(harness.row(`select cost_micros, compute_cost_micros, disk_cost_micros, snapshot_cost_micros, snapshot_unknown_count, container_count, vm_count
      from cloud_account_days where user_id = ? and day = ?`, OWNER, day)).toEqual({
      cost_micros: 293_370, compute_cost_micros: 0, disk_cost_micros: 266_700, snapshot_cost_micros: 26_670, snapshot_unknown_count: 1, container_count: 0, vm_count: 1,
    });
    await vi.waitFor(() => expect(events.filter((entry) => entry.event === "ade_cloud_day")).toHaveLength(1));
    expect(events.find((entry) => entry.event === "ade_cloud_day")!.properties).toMatchObject({
      wakes: 0, full_computers: 1, largest_disk: "44+", compute_cost: "0", disk_cost: "0.10-1", snapshot_cost: "0.01-0.10", unsized_snapshots: 1, cost_driver: "disk",
    });
  });
});
