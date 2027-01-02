import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/cloudflare", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));
import { runBotComputerReleases } from "../src/cloud/botComputerRelease";
import { CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/contract";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { createCloudProvider } from "../src/cloud/provider";
import { handleCloudRequest } from "../src/cloud/routes";
import {
  buildCloudHarness,
  computer,
  DAY,
  HOUR,
  INSTANCE,
  MINUTE,
  NOW,
  OWNER,
  provide,
  providerCalls,
  seedAccount,
  seedComputer,
  type Harness,
  type Row,
} from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";

const LAUNCH = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
const OTHER_LAUNCH = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a";
const BOT = `bot_${"a".repeat(26)}`;
const OTHER_BOT = `bot_${"b".repeat(26)}`;
const MADE = "madenew12345";

let clock = NOW;
let tokens: Record<string, string> = {};
let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  clock = NOW;
  tokens = { [OWNER]: await mintToken({ sub: OWNER }) };
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: (caller) => tokens[caller], getClock: () => clock });
  harness.env.CLOUD_LAUNCH_JOIN_KEY = "join-key-test";
  seedAccount(harness, OWNER);
  harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

describe("DAEX Scouts: cloud launch and release lifecycle", () => {
  it("keeps a joined resting scout computer without a rest-save, and frees one that never joined once tombstoned", async () => {
    type Facts = { deleted: string[]; cloudHomes: Array<{ botId: string; instanceId: string | null; machineKey: string | null }> };
    let facts: Facts = { deleted: [BOT], cloudHomes: [] };
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "directory-secret",
      ACTIVITY_RELAY: {
        fetch: async () => new Response(JSON.stringify({ ok: true, accounts: [{ userId: OWNER, ...facts }] }), { status: 200 }),
      },
    });
    const release = () => runBotComputerReleases(harness.env as never, createCloudProvider("provider-key"), clock);
    const deletes = (id: string) => providerCalls(harness, new RegExp(`DELETE .*/instances/${id}$`));

    // A joined computer resting with no rest-save can hold unsaved work: always kept.
    seedComputer(harness, {
      status: "sleeping", awake_since: null, machine_key: "key-scout", bot_id: BOT,
      backup_rest_at: null, backup_report_id: null, backup_report_state: null, status_changed_at: NOW - 2 * MINUTE,
    });
    harness.exec("update cloud_bot_computers set launched = 1 where instance_id = ?", INSTANCE);
    provide(harness, INSTANCE, "sleeping");
    await release();
    expect(deletes(INSTANCE)).toHaveLength(0);
    clock = NOW + 10 * MINUTE;
    await release();
    expect([deletes(INSTANCE).length, computer(harness, INSTANCE).deleted_at]).toEqual([0, null]);

    // A computer that never joined (`machine_key is null`) stays while not tombstoned (e.g. only moved)
    // or while another delete claim holds it, then cancels its open launch and deletes once tombstoned.
    const AWAKE = "awakebot1234";
    seedComputer(harness, { instance_id: AWAKE, status: "running", awake_since: clock, machine_key: null, bot_id: OTHER_BOT });
    harness.exec("update cloud_bot_computers set launched = 1 where instance_id = ?", AWAKE);
    harness.insert("cloud_launches", { launch_id: LAUNCH, user_id: OWNER, state: "joining", kind: "bot", bot_id: OTHER_BOT, instance_id: AWAKE, request_json: JSON.stringify({ kind: "bot", botId: OTHER_BOT }), created_at: clock, updated_at: clock, expires_at: clock + DAY });
    provide(harness, AWAKE, "running");
    await release();
    expect(computer(harness, AWAKE).deleted_at).toBeNull();

    // Another active delete claim prevents cancelling the open launch or deleting.
    clock += 6 * MINUTE;
    facts = { deleted: [BOT, OTHER_BOT], cloudHomes: [] };
    harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", clock - MINUTE, AWAKE);
    await release();
    expect(computer(harness, AWAKE).deleted_at).toBeNull();
    expect(harness.row("select state from cloud_launches where launch_id = ?", LAUNCH).state).toBe("joining");

    // Once free of competing claims, the tombstoned never-joined computer cancels its launch and deletes.
    clock += 6 * MINUTE;
    harness.exec("update cloud_computers set idle_deleting_at = null where instance_id = ?", AWAKE);
    await release();
    expect(computer(harness, AWAKE).deleted_at).toBe(clock);
    expect(harness.row("select state from cloud_launches where launch_id = ?", LAUNCH).state).toBe("cancelled");

    // One whose launch is gone may hold work that DAEX can't see: it stays as the person's own, and they hear of it once.
    const LEFT = "leftbot12345";
    clock += 6 * MINUTE;
    seedComputer(harness, { instance_id: LEFT, status: "running", awake_since: clock, machine_key: null, bot_id: OTHER_BOT });
    harness.exec("update cloud_bot_computers set launched = 1 where instance_id = ?", LEFT);
    provide(harness, LEFT, "running");
    harness.net.hooks.brain = () => ({ exit_code: 127, stdout: "" });
    await release();
    const asks = () => harness.rows("select asked_at, body_json, next_at from cloud_delete_asks where instance_id = ?", LEFT);
    const told = [{ asked_at: clock, body_json: '{"tries":1}', next_at: clock }];
    expect([computer(harness, LEFT).deleted_at, computer(harness, LEFT).idle_deleting_at, asks()]).toEqual([null, null, told]);
    clock += 6 * MINUTE;
    await release();
    expect(asks()).toEqual(told);
  });

  it("a deleted scout's computer stays while another live scout is homed on it by its device only", async () => {
    let machineHomes = [{ botId: OTHER_BOT, deviceId: "dev-scout" }];
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "directory-secret",
      ACTIVITY_RELAY: { fetch: async () => Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [BOT], cloudHomes: [], machineHomes }] }) },
    });
    seedComputer(harness, {
      status: "sleeping", awake_since: null, machine_key: "key-scout", bot_id: BOT,
      backup_rest_at: NOW - HOUR, backup_report_id: "d".repeat(32), backup_report_state: "current",
    });
    harness.exec("update cloud_bot_computers set launched = 1 where instance_id = ?", INSTANCE);
    harness.insert("machines", { user_id: OWNER, machine_key: "key-scout", device_id: "dev-scout", last_seen_at: NOW });
    provide(harness, INSTANCE, "sleeping");
    const deletedAt = async () => {
      clock += 10 * MINUTE;
      await runBotComputerReleases(harness.env as never, createCloudProvider("provider-key"), clock);
      return computer(harness).deleted_at;
    };
    expect(await deletedAt()).toBeNull();

    machineHomes = [];
    expect(await deletedAt()).toBe(clock);
  });

  it("a deleted scout's old computer keeps the saved chats of the scouts that moved on with it, until the computer they moved to goes too", async () => {
    const MIDDLE = "middle123456";
    let cloudHomes = [{ botId: OTHER_BOT, instanceId: MADE, machineKey: "key-new" }];
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "directory-secret",
      ACTIVITY_RELAY: { fetch: async () => Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [BOT], cloudHomes }] }) },
    });
    // Two moves, from the scout's first computer over a second to the one that is there now.
    seedComputer(harness, { status: "deleted", awake_since: null, deleted_at: NOW - HOUR, machine_key: "key-scout", bot_id: BOT });
    seedComputer(harness, { instance_id: MIDDLE, status: "deleted", awake_since: null, deleted_at: NOW - MINUTE, machine_key: "key-middle" });
    seedComputer(harness, { instance_id: MADE, machine_key: "key-new" });
    // The first one stayed for a while after its move, as a computer without a scout.
    harness.exec("update cloud_bot_computers set launched = 1, unlinked_at = ?", NOW - DAY);
    harness.insert("cloud_lane_backups", { user_id: OWNER, machine_key: "key-scout", lane_id: "lane-1", updated_at: NOW - 2 * HOUR });
    for (const [from, to] of [[INSTANCE, MIDDLE], [MIDDLE, MADE]]) harness.insert("cloud_computer_moves", { source_instance_id: from, target_instance_id: to, user_id: OWNER, created_at: NOW });
    harness.insert("cloud_chat_messages", { user_id: OWNER, machine_key: "key-scout", chat_id: "guest-chat", message_id: "m-1", instance_id: MADE, via_launch: 0, seq: 1, body_sealed: "sealed", state: "queued", created_at: NOW, updated_at: NOW });
    const kept = async () => {
      clock += 10 * MINUTE;
      await runBotComputerReleases(harness.env as never, createCloudProvider("provider-key"), clock);
      return harness.rows("select chat_id from cloud_chat_messages").length;
    };
    expect(await kept()).toBe(1);

    cloudHomes = [];
    harness.exec("update cloud_computers set deleted_at = ? where instance_id = ?", clock, MADE);
    // A lane backed up there after the move, or a chat, is the person's own work: nothing of that computer goes with the scout.
    expect(await kept()).toBe(1);
    harness.exec("update cloud_lane_backups set updated_at = ?", NOW - 2 * DAY);
    const mine = { user_id: OWNER, machine_key: "key-scout", r2_key: "chats/own", updated_at: NOW };
    harness.insert("cloud_chat_copies", { ...mine, chat_id: "own-chat", last_activity_at: NOW - HOUR });
    expect(await kept()).toBe(1);
    harness.exec("delete from cloud_chat_copies");
    harness.insert("cloud_session_copies", { ...mine, session_id: "own-cli", kind: "cli", last_activity_at: NOW - HOUR });
    expect(await kept()).toBe(1);
    // Saved again since without any work: a chat from before the move.
    harness.exec("update cloud_session_copies set last_activity_at = ?", NOW - 2 * DAY);
    expect(await kept()).toBe(0);
  });

  // "Gone" makes the asker clear the scout's home and start a second computer, so it is only said when it is true.
  it.each([
    ["another scout's computer", { bot_id: BOT }],
    ["a lane's computer", { lane_id: "11111111-1111-4111-8111-111111111111" }],
  ])("an ask reaches a second scout that lives on %s while it rests, and says gone only when the account does", async (_where, row) => {
    let homes: Array<{ botId: string; instanceId: string | null; machineKey: string | null }> | null = [{ botId: OTHER_BOT, instanceId: INSTANCE, machineKey: "key-a" }];
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "directory-secret",
      ACTIVITY_RELAY: { fetch: async () => (homes ? Response.json({ ok: true, accounts: [{ userId: OWNER, deleted: [], cloudHomes: homes }] }) : Response.json({ ok: false }, { status: 503 })) },
      CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
      CLOUD_CHATS: memoryBucket(),
    });
    seedComputer(harness, { status: "sleeping", awake_since: null, machine_key: "key-a", ade_features: "chat_queue", ...row });
    provide(harness, INSTANCE, "sleeping");
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "key-a", chat_id: "chat-1", instance_id: INSTANCE, r2_key: "chats/chat-1", updated_at: NOW });
    const ask = async (messageId: string, botId: string) => {
      const response = await harness.send(OWNER, "POST", "/cloud/chats/key-a/chat-1/messages", {
        messageId, text: "What's the status?", origin: "bot",
        botAsk: { botId, requestId: messageId, hops: 1, from: { kind: "chat", sessionId: "s-1", machineKey: "key-b", botId: null }, replyTo: null },
      });
      return [response.status, ((await response.json()) as { error?: { code?: string } }).error?.code ?? null];
    };

    expect(await ask("unrelated", `bot_${"d".repeat(26)}`)).toEqual([409, "bot_computer_gone"]);
    const read = homes;
    homes = null;
    expect(await ask("unread", OTHER_BOT)).toEqual([503, "unavailable"]);
    // Its move has written the home for the new computer, and this one still holds the messages.
    homes = [{ botId: OTHER_BOT, instanceId: MADE, machineKey: "key-new" }];
    harness.insert("cloud_jobs", { job_id: LAUNCH, user_id: OWNER, kind: "move", state: "finishing", step: "scouts_handoff", source_instance_id: INSTANCE, target_instance_id: MADE, params_json: JSON.stringify({ to: "full" }), facts_json: "{}", next_at: NOW, created_at: NOW, updated_at: NOW, expires_at: NOW + DAY });
    expect(await ask("held", OTHER_BOT)).toEqual([503, "unavailable"]);
    harness.exec("delete from cloud_jobs");
    homes = read;
    expect(await ask("sent", OTHER_BOT)).toEqual([201, null]);
    expect(harness.rows("select message_id, instance_id from cloud_chat_messages")).toEqual([{ message_id: "sent", instance_id: INSTANCE }]);
  });

  it("supports Pricing v3 adProof, active discovery, cancel copy, and resting wake for bot launches", async () => {
    const turnOn = () => harness.insert("cloud_settings", { key: CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING, value: "1.2.140", updated_at: NOW });
    const launch = (launchId = LAUNCH, botId = BOT) => harness.send(OWNER, "POST", "/cloud/launches", { launchId, kind: "bot", bot: { botId, name: "Ops" } });
    turnOn();
    // Pricing v3 at 0 credits on Free: adProof lets a person's Small scout start, never a bot-created one.
    Object.assign(harness.env, { PRICING_V3: "all", GRAVITY_API_KEY: "test-key", GRAVITY_ADS: "all" });
    harness.insert("cloud_settings", { key: "pricing_v3", value: "all", updated_at: NOW });
    harness.insert("cloud_settings", { key: "gravity_ads", value: "all", updated_at: NOW });
    harness.exec("update cloud_accounts set included_milli = 0, used_milli = 0 where user_id = ?", OWNER);
    harness.insert("cloud_sponsored_consent", { user_id: OWNER, consent: "granted", decided_at: NOW });
    const sendUs = (body: Row) => {
      const req = new Request("https://directory.test/cloud/launches", {
        method: "POST",
        headers: { authorization: `Bearer ${tokens[OWNER]}`, "content-type": "application/json", "X-ADE-Pricing": "3" },
        body: JSON.stringify(body),
      });
      Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "TX" } });
      return handleCloudRequest(req, harness.env);
    };
    const botMade = await sendUs({
      launchId: LAUNCH, kind: "bot", bot: { botId: BOT, name: "Ops" },
      madeBy: { kind: "bot", botId: `bot_${"z".repeat(26)}` },
      adProof: { chatId: LAUNCH, messageId: "msg-bot-1" },
    });
    expect(botMade.status).toBe(402);
    const personMade = await sendUs({
      launchId: LAUNCH, kind: "bot", bot: { botId: BOT, name: "Ops" },
      adProof: { chatId: LAUNCH, messageId: "msg-person-1" },
    });
    expect(personMade.status).toBe(201);

    // Active discovery: `?active=1&botId=` returns this bot's live launch; without `botId` stays empty.
    const withoutBot = await (await harness.send(OWNER, "GET", "/cloud/launches?active=1")).json() as { launches: unknown[] };
    const withBot = await (await harness.send(OWNER, "GET", `/cloud/launches?active=1&botId=${BOT}`)).json() as { launches: Array<{ launchId: string; bot?: { botId: string } }> };
    expect(withoutBot.launches).toEqual([]);
    expect(withBot.launches).toEqual([expect.objectContaining({ launchId: LAUNCH, bot: { botId: BOT, projectOrigin: null } })]);

    // Cancelling an already-started bot launch uses scout copy, not lane copy.
    expect((await harness.send(OWNER, "PUT", `/cloud/launches/${LAUNCH}/stages`, { state: "done" })).status).toBe(200);
    const cancelledDone = await harness.send(OWNER, "DELETE", `/cloud/launches/${LAUNCH}`);
    expect(cancelledDone.status).toBe(409);
    expect(((await cancelledDone.json()) as { error?: { message?: string } }).error?.message?.toLowerCase()).not.toContain("lane");
    expect((await (await harness.send(OWNER, "GET", `/cloud/launches?active=1&botId=${BOT}`)).json() as { launches: unknown[] }).launches).toEqual([]);

    // Resting existing scout computer: once its ad-price window ends, `kind: "bot"` launch wakes it under normal limits (402 at 0 credits without proof, 200 with credits).
    clock = NOW + 2 * HOUR;
    harness.exec("update cloud_computers set status = 'sleeping', awake_since = null where instance_id = ?", MADE);
    harness.net.instances.get(MADE)!.status = "sleeping";
    const blockedWake = await launch(OTHER_LAUNCH);
    expect(blockedWake.status).toBe(402);
    harness.exec("update cloud_accounts set included_milli = 100000 where user_id = ?", OWNER);
    const woken = await launch(OTHER_LAUNCH);
    expect(woken.status).toBe(200);
    expect(providerCalls(harness, new RegExp(`POST .*/instances/${MADE}/start$`))).toHaveLength(1);
  });

  it("fails stuck making bot launches and deletes orphaned computers of cancelled bot launches", async () => {
    // Stuck `making` bot launch fails via `unmade` and shows in `?active=1&botId=` for 1h, not after.
    const STUCK = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
    harness.insert("cloud_launches", { launch_id: STUCK, user_id: OWNER, state: "making", kind: "bot", bot_id: OTHER_BOT, request_json: JSON.stringify({ kind: "bot", botId: OTHER_BOT }), created_at: clock, updated_at: clock, expires_at: clock + 7 * DAY });
    clock += 20 * MINUTE;
    await failUnjoinedLaunches(harness.env, { provider: createCloudProvider("provider-key"), now: clock });
    expect(harness.row("select state from cloud_launches where launch_id = ?", STUCK).state).toBe("failed");
    expect((await (await harness.send(OWNER, "GET", `/cloud/launches?active=1&botId=${OTHER_BOT}`)).json() as { launches: Array<{ launchId: string }> }).launches.map((entry) => entry.launchId)).toEqual([STUCK]);
    clock += 61 * MINUTE;
    expect((await (await harness.send(OWNER, "GET", `/cloud/launches?active=1&botId=${OTHER_BOT}`)).json() as { launches: unknown[] }).launches).toEqual([]);

    // Cancelled `making` bot launch whose computer is later adopted gets linked (`lostStartLinkStatement`) and deleted (`leftByCancel`).
    const BOT3 = `bot_${"c".repeat(26)}`;
    const CANCELLED = "6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c";
    const ORPHAN = "orphanbot123";
    harness.insert("cloud_launches", { launch_id: CANCELLED, user_id: OWNER, state: "cancelled", kind: "bot", bot_id: BOT3, request_json: JSON.stringify({ kind: "bot", botId: BOT3 }), created_at: clock, updated_at: clock, expires_at: clock + 7 * DAY });
    seedComputer(harness, { instance_id: `pending:${CANCELLED}`, request_id: CANCELLED, status: "provisioning", machine_key: null, bot_id: BOT3 });
    provide(harness, ORPHAN, "running", { ade_request_id: CANCELLED, ade_bot_id: BOT3 });
    // Listing triggers adoption (`adoptionStatements` -> `lostStartLinkStatement`), linking the cancelled bot launch.
    expect((await harness.send(OWNER, "GET", "/cloud/instances")).status).toBe(200);
    expect(harness.row("select instance_id from cloud_launches where launch_id = ?", CANCELLED).instance_id).toBe(ORPHAN);
    await failUnjoinedLaunches(harness.env, { provider: createCloudProvider("provider-key"), now: clock });
    expect(computer(harness, ORPHAN).deleted_at).toBe(clock);
  });

  it("validates and switches provider/model in place on a waiting_for_sign_in launch via POST /cloud/launches/:id/model", async () => {
    const SWITCH_LAUNCH = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
    const requestJson = JSON.stringify({
      kind: "chat",
      chat: { provider: "claude", modelId: "claude-sonnet-5-6", prompt: "Ship the fix" },
      projectOrigin: "github.com/acme/demo",
      sizeId: "small",
    });
    const signInJson = JSON.stringify({
      provider: "claude",
      jobId: "job-1",
      url: "https://claude.ai/login",
      needsPastedCode: true,
      expiresAt: clock + 30 * MINUTE,
    });
    harness.insert("cloud_launches", {
      launch_id: SWITCH_LAUNCH,
      user_id: OWNER,
      state: "waiting_for_sign_in",
      kind: "chat",
      instance_id: INSTANCE,
      request_json: requestJson,
      sign_in_json: signInJson,
      created_at: clock - MINUTE,
      updated_at: clock - MINUTE,
      expires_at: clock + DAY,
    });
    // Reject unknown providers, malformed model ids, and mismatched free-model providers.
    expect((await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, { provider: "bogus", modelId: "gpt-5.4" })).status).toBe(400);
    expect((await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, { provider: "codex", modelId: "bad model!" })).status).toBe(400);
    expect((await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, { provider: "codex", modelId: "opencode/opencode/big-pickle" })).status).toBe(400);
    for (const plan of ["opencode", "opencode-go"]) {
      const paid = { provider: "opencode", modelId: `opencode/${plan}/glm-5` };
      expect((await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, paid)).status).toBe(400);
    }

    // Valid switch updates request.chat in place and preserves original switchedFrom across subsequent switches.
    const switched = await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, {
      provider: "grok",
      modelId: "grok/grok-4.7",
    });
    expect(switched.status).toBe(200);
    const body = await switched.json() as { request: { chat: Row } };
    expect(body.request.chat).toMatchObject({
      provider: "grok",
      modelId: "grok/grok-4.7",
      prompt: "Ship the fix",
      switchedFrom: { provider: "claude", modelId: "claude-sonnet-5-6" },
    });
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0" });
    // Switching an SDK chat must not bypass the Claude CLI requirement.
    expect((await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, { provider: "claude", modelId: "claude-opus-5" })).status).toBe(400);
    const secondSwitch = await harness.send(OWNER, "POST", `/cloud/launches/${SWITCH_LAUNCH}/model`, {
      provider: "opencode",
      modelId: "opencode/opencode/big-pickle",
    });
    expect(secondSwitch.status).toBe(200);
    const secondBody = await secondSwitch.json() as { request: { chat: Row } };
    expect(secondBody.request.chat).toMatchObject({
      provider: "opencode",
      modelId: "opencode/opencode/big-pickle",
      switchedFrom: { provider: "claude", modelId: "claude-sonnet-5-6" },
    });
  });
});
