import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudLaunchRecord } from "../src/cloud/contract";
import { buildCloudHarness, computer, HOUR, NOW, OWNER, providerCalls, seedAccount, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * The second step a default-size launch's setup takes on its own: Medium to a
 * standard computer with 16 GB, and never one more. The first step, and what
 * the two share (another launch's computer, a refused resize), are in
 * `cloudAccount.test.ts`.
 */

const LAUNCH = "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10";
const NEXT = "7a2e4c6b-1d3f-4a5b-8c9d-0e1f2a3b4c5d";
const MADE = "madenew12345";
const MEDIUM = { cpu: 4, memory: 8 };
const SIXTEEN = { cpu: 4, memory: 16 };
const PRO: Row = { plan: "paid", paid_plan: "pro", included_milli: 600_000, stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", stripe_status: "active" };

let clock = NOW;
let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  clock = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
  Object.assign(harness.env, { CLERK_SECRET_KEY: "sk_test", CLOUD_LAUNCH_JOIN_KEY: "join-key-test", STRIPE_PRO_PRICE_ID: "price_pro" });
  harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
  seedAccount(harness, OWNER, PRO);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

const start = async (choice: Record<string, unknown>, launchId = LAUNCH): Promise<CloudLaunchRecord> => {
  const response = await harness.send(OWNER, "POST", "/cloud/launches", {
    launchId,
    kind: "chat",
    sizeChoice: "default",
    project: { origin: "https://github.com/Acme/Widgets.git" },
    lane: { id: launchId.replace(/^./, "5"), name: "Fix the login page" },
    chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Fix the login page." },
    ...choice,
  });
  expect(response.status).toBe(201);
  return await response.json() as CloudLaunchRecord;
};
/** What the computer's own brain asks when setup runs out of memory on it. */
const moveUp = async (size: { cpu: number; memory: number }) => {
  const response = await harness.send(OWNER, "POST", `/cloud/instances/${MADE}/resize`, { ...size, computerIdle: true, origin: "auto", launchId: LAUNCH });
  const body = await response.json() as { error?: { code: string; reason?: string } };
  return response.ok ? { ok: true } : { refused: body.error!.reason ?? body.error!.code };
};
const record = async () => await (await harness.send(OWNER, "GET", `/cloud/launches/${LAUNCH}`)).json() as CloudLaunchRecord;
const size = () => { const { cpu, memory_gb: memory, type } = computer(harness, MADE); return { type, cpu, memory }; };
const remembered = () => harness.rows("select size_id from cloud_repo_sizes where user_id = ?", OWNER).map((row) => (row as { size_id: string }).size_id);
const resizes = () => providerCalls(harness, /POST .*\/resize$/).length;

describe("a default-size launch whose setup runs out of memory at 8 GB", () => {
  it("goes Small, Medium, 16 GB, one step an ask, and never further", async () => {
    await start({ sizeId: "small" });

    // Not two steps at once: a Small's next size is Medium.
    expect(await moveUp(SIXTEEN)).toEqual({ refused: "moved" });
    expect(await moveUp(MEDIUM)).toEqual({ ok: true });
    expect(await moveUp(SIXTEEN)).toEqual({ ok: true });
    expect(size()).toEqual({ type: "default", ...SIXTEEN });
    expect(computer(harness, MADE).multiplier_milli).toBe(1650);
    expect(remembered()).toEqual(["c-4x16"]);

    // The last step: not again, not to 32 GB, and not back.
    for (const next of [SIXTEEN, { cpu: 4, memory: 32 }, MEDIUM]) expect(await moveUp(next)).toEqual({ refused: "moved" });
    expect(resizes()).toBe(2);
  });

  it("says the 16 GB size in fields of its own, beside its nearest tier: an app that knows only tiers shows a size that uses credits, and no wrong reason", async () => {
    await start({ sizeId: "medium" });
    expect(await moveUp(SIXTEEN)).toEqual({ ok: true });

    expect(await record()).toMatchObject({
      sizeId: "medium",
      shapeId: "c-4x16",
      autoSize: null,
      autoSizeShape: { shapeId: "c-4x16", sizeId: "medium", why: "setup_memory", note: "Setup needed more than 8 GB, so DAEX moved this computer to 16 GB, which uses more credits." },
    });
  });

  // The repository's next default launch starts where its setup last ended, unless the account has no hours for it.
  it.each<[string, string, Record<string, unknown>, boolean, { cpu: number; memory: number }, string | null]>([
    ["a default Small", "c-4x16", { sizeId: "small" }, false, SIXTEEN, "16 GB: this repo's setup needed more than 8 GB before."],
    ["a saved Medium", "c-4x16", { sizeId: "medium" }, false, SIXTEEN, "16 GB: this repo's setup needed more than 8 GB before."],
    ["a saved Medium (nothing bigger)", "medium", { sizeId: "medium" }, false, MEDIUM, null],
    ["a picked Small", "c-4x16", { sizeId: "small", sizeChoice: "picked" }, false, { cpu: 2, memory: 4 }, null],
    ["a default Small with no hours left", "c-4x16", { sizeId: "small" }, true, { cpu: 2, memory: 4 }, null],
  ])("%s of a repository remembered at %s", async (_label, needed, choice, outOfHours, expected, note) => {
    harness.insert("cloud_repo_sizes", { user_id: OWNER, project_origin: "github.com/acme/widgets", setup_key: "", size_id: needed, launch_id: NEXT, recorded_at: clock - HOUR });
    if (outOfHours) harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER);

    const { autoSize, autoSizeShape } = await start(choice);

    expect(size()).toEqual({ type: "default", ...expected });
    expect([autoSize, autoSizeShape?.note ?? null]).toEqual([null, note]);
  });

  it("starts at the size asked for when the provider has no room for the one its repository needed", async () => {
    harness.insert("cloud_repo_sizes", { user_id: OWNER, project_origin: "github.com/acme/widgets", setup_key: "", size_id: "c-4x16", launch_id: NEXT, recorded_at: clock - HOUR });
    harness.net.once.push({ match: /POST .*\/instances$/, reply: harness.net.reply({ error: { code: "no_capacity" } }, 503) });

    const { sizeId, shapeId, autoSize, autoSizeShape } = await start({ sizeId: "small" });

    expect([sizeId, shapeId, autoSize, autoSizeShape]).toEqual(["small", undefined, null, undefined]);
    expect(size()).toEqual({ type: "default", cpu: 2, memory: 4 });
    expect(harness.rows("select instance_id from cloud_computers")).toEqual([{ instance_id: MADE }]);
    // Its setup still moves it up when it needs to, and only partway leaves what the repository needed.
    expect(await moveUp(MEDIUM)).toEqual({ ok: true });
    expect(remembered()).toEqual(["c-4x16"]);
  });

  // The app's Retry repeats the size its card shows: the one setup moved up to, which nobody asked for.
  it.each<[string, Record<string, unknown>, boolean, { cpu: number; memory: number }]>([
    ["starts at Small again with no hours left", { sizeId: "medium" }, true, { cpu: 2, memory: 4 }],
    ["starts where its setup last ended", { sizeId: "medium" }, false, MEDIUM],
    ["takes the Medium the person picks", { sizeId: "medium", sizeChoice: "picked" }, false, MEDIUM],
  ])("a Retry of a default Small that setup moved to Medium %s", async (_label, choice, outOfHours, expected) => {
    await start({ sizeId: "small" });
    expect(await moveUp(MEDIUM)).toEqual({ ok: true });
    harness.exec("update cloud_launches set state = 'failed', error = 'The clone failed.' where launch_id = ?", LAUNCH);
    if (outOfHours) harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER);

    await start({ ...choice, retry: true });

    const made = harness.row("select cpu, memory_gb as memory from cloud_computers where deleted_at is null");
    expect(made).toEqual(expected);
    expect(JSON.parse(String(harness.row("select request_json from cloud_launches where launch_id = ?", LAUNCH).request_json)).sizeId).toBe(choice.sizeChoice === "picked" ? "medium" : "small");
  });

  it.each<[string, Record<string, unknown>, () => void, string]>([
    ["a Medium the person picked", { sizeId: "medium", sizeChoice: "picked" }, () => {}, "picked"],
    ["a full computer with 8 GB", { sizeId: "large" }, () => {}, "moved"],
    ["a launch whose agent already started", { sizeId: "medium" }, () => harness.exec("update cloud_launches set stages_json = ? where launch_id = ?", JSON.stringify([{ id: "environment", status: "running" }, { id: "agent", status: "running" }]), LAUNCH), "started"],
    ["a launch that is done", { sizeId: "medium" }, () => harness.exec("update cloud_launches set state = 'done' where launch_id = ?", LAUNCH), "started"],
    ["an account with no hours left", { sizeId: "medium" }, () => harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER), "out_of_hours"],
  ])("%s stays at its size, and nothing is remembered", async (_label, choice, meanwhile, refused) => {
    await start(choice);
    meanwhile();
    const before = size();

    expect(await moveUp(SIXTEEN)).toEqual({ refused });

    expect(size()).toEqual(before);
    expect(remembered()).toEqual([]);
    expect(resizes()).toBe(0);
  });
});
