import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION, type CloudAccountState } from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { sponsoredAbReport } from "../src/cloud/sponsoredReport";
import {
  buildCloudHarness, computer, DAY, HOUR, INSTANCE, NOW, OWNER, provide, providerCalls, SECOND, seedAccount, seedComputer,
  type Harness, type Row,
} from "./cloudAccountHarness";
import { memoryBucket } from "./memoryBucket";
import { mintToken } from "./jwks";

describe("Pricing v3 for tracked CLI copies", () => {
  const CHILD = "child12345";
  const messages = [{ role: "user", content: "set up a database" }];
  const device = { type: "desktop", os: "macos", osVersion: "15.1", ua: "ADE/1.2.133" };
  let clock = NOW;
  let harness: Harness;
  let token: string;
  let gravity: string[];
  const setting = (key: string, value: string) => harness.insert("cloud_settings", { key, value, updated_at: NOW - DAY });
  const request = (method: string, path: string, body?: Row, host?: string) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: { ...(host ? { "x-ade-machine-key": host, "x-ade-instance": String(body?.instanceId) } : {}), authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "TX", asn: host ? 12345 : 7922 } });
    return handleCloudRequest(req, harness.env);
  };
  const ask = async (body: Row) => (await request("POST", "/cloud/sponsored/ad", {
    instanceId: INSTANCE, chatId: "chat-1", turnId: "turn-1", device, messages, ...body,
  })).json() as Promise<{ ad: Row | null; reason?: string; key?: string }>;
  const sendAsk = (body: Row) => ask({ phase: "send", ...body });
  const timed = (body: Row) => ask({ phase: "timed", ...body });
  const routed = (body: Row = {}) => ask({ phase: "routed", instanceId: null, chatId: "chat-p", ...body });
  const sent = async (body: Row) => (await request("POST", "/cloud/sponsored/sent", { instanceId: INSTANCE, ...body })).json();
  const reportCli = (id: string, submitId?: string) => request("PUT", "/cloud/sessions/key-cli/" + id,
    { instanceId: INSTANCE, kind: "cli_activity", submitId }, "key-cli");
  const saveChat = (chatId: string) =>
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk", chat_id: chatId, instance_id: INSTANCE, r2_key: `chats/${chatId}`, updated_at: NOW });
  const saveTerminal = (sessionId: string, instanceId = INSTANCE, kind = "cli", parent: string | null = null) =>
    harness.insert("cloud_session_copies", { user_id: OWNER, machine_key: `mk-${instanceId}`, session_id: sessionId, instance_id: instanceId,
      kind, parent_chat_id: parent, r2_key: `sessions/${sessionId}`, updated_at: clock });

  beforeEach(async () => {
    clock = NOW;
    token = await mintToken({ sub: OWNER });
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    Object.assign(harness.env, { GRAVITY_API_KEY: "gravity-key", GRAVITY_ADS: "all", PRICING_V3: "all", GRAVITY_CARDS: "all" });
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
    harness.env.CLOUD_CHATS = memoryBucket();
    setting("gravity_ads", "all");
    setting("pricing_v3", "all");
    seedAccount(harness, OWNER);
    harness.insert("cloud_sponsored_consent", { user_id: OWNER, consent: "granted", email_hash: "e".repeat(64), decided_at: NOW - DAY, notice_seen_at: NOW - DAY });
    gravity = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!/trygravity\./.test(url)) return inner(input as RequestInfo, init);
      if (url.includes("/publisher-dashboard/placements")) return Response.json({ placements: [
        { placement_id: "ade-desktop-cli-top", impressions: 1 },
        { placement_id: "bottom_page", slug: "cli-top", impressions: 1 },
        { placement: "bottom_page", impressions: 50 },
      ] });
      gravity.push(String(init?.body));
      return Response.json([{ adText: "Serverless Postgres.", title: "Neon", brandName: "Neon", cta: "Try Neon", url: "https://neon.tech",
        clickUrl: "https://api.trygravity.ai/track/click?p=1", impUrl: "https://api.trygravity.ai/ack?p=1" }]);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("a saved CLI can wake Free Small at zero credits once per human message, never a shell or another computer's copy", async () => {
    seedComputer(harness, { status: "stopped", awake_since: null, multiplier_milli: 500 });
    provide(harness, INSTANCE, "stopped");
    saveTerminal("cli");
    saveTerminal("shell", INSTANCE, "shell");
    saveTerminal("elsewhere", SECOND);
    harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER);
    const wake = (chatId: string) => request("POST", `/cloud/instances/${INSTANCE}/start`, { adProof: { chatId, messageId: "cli-msg" } });
    expect((await wake("shell")).status).toBe(402);
    expect((await wake("elsewhere")).status).toBe(402);
    expect((await wake("cli")).status).toBe(200);
    expect(computer(harness, INSTANCE)).toMatchObject({ multiplier_milli: 0, ad_full_milli: 500 });
    expect(await sent({ chatId: "cli", messageId: "cli-msg" })).toEqual({ counted: false, reason: "repeat" });
    expect(harness.rows("select turn_id from cloud_ad_proofs")).toEqual([{ turn_id: "msg:cli-msg" }]);
  });

  it("a CLI first message prices a new Free Small before its first copy arrives", async () => {
    setting("template_version", "ade@3");
    harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER);
    const result = await request("POST", "/cloud/instances", {
      type: "default", resources: { cpu: 2, memory: 4 }, metadata: { ade_request_id: "create-cli" },
      adProof: { chatId: "cli-new", messageId: "cli-first" },
    });
    expect(result.status).toBe(201);
    expect(harness.rows("select multiplier_milli, ad_full_milli from cloud_computers")).toEqual([{ multiplier_milli: 0, ad_full_milli: 500 }]);
    expect(harness.rows("select chat_id, turn_id from cloud_ad_proofs")).toEqual([{ chat_id: "cli-new", turn_id: "msg:cli-first" }]);
  });

  it("a person starting a stopped computer with a CLI copy uses the same one-use Start proof", async () => {
    seedComputer(harness, { status: "stopped", awake_since: null, multiplier_milli: 500 });
    saveTerminal("cli");
    const start = async () => (await request("POST", "/cloud/sponsored/started", { instanceId: INSTANCE, startId: "press-1" })).json();
    expect(await start()).toEqual({ counted: true });
    expect(await start()).toEqual({ counted: false, reason: "repeat" });
  });

  it("an existing lane backs a new CLI send and timed card before upload, then the reply and later saved proofs", async () => {
    setting("gravity_timed_cards", "all");
    seedComputer(harness, { machine_key: "key-cli", multiplier_milli: 500, join_asn: 12345 });
    const cli = { chatId: "new-cli", messages: [], format: "cli_top" };
    expect((await sendAsk({ ...cli, instanceId: null })).reason).toBe("not_cloud");
    expect(await sent({ chatId: cli.chatId, messageId: "first", cli: true })).toMatchObject({ reason: "not_cloud" });
    expect((await sendAsk({ ...cli, displayNow: true, messages })).ad).toMatchObject({ brand: "Neon" });
    clock += 15 * 60_000;
    expect((await timed(cli)).key).toBe(`timed:${clock}`);
    expect((await ask({ ...cli, phase: "reply" })).reason).toBe("not_cloud");
    expect((await reportCli("new-cli")).status).toBe(200);
    expect((await ask({ ...cli, phase: "reply" })).ad).toMatchObject({ brand: "Neon" });
    clock += HOUR;
    expect(await sent({ chatId: cli.chatId, messageId: "second" })).toMatchObject({ reason: "not_cloud" });
    expect((await request("PUT", "/cloud/sessions/key-cli/new-cli", {
      kind: "cli_activity", instanceId: INSTANCE, submitId: "second",
    })).status).toBe(404);
    expect((await reportCli("new-cli", "second")).status).toBe(200);
    expect((await reportCli("new-cli")).status).toBe(200);
    expect(await sent({ chatId: cli.chatId, messageId: "second" })).toEqual({ counted: true });
    expect(harness.rows("select turn_id from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:second'", cli.chatId)).toHaveLength(1);
    for (const body of gravity) {
      expect(body).toContain("ade-desktop-cli-top");
      expect(body).not.toMatch(/private terminal output|set up a database/);
    }
  });

  const launchId = "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10";
  const launch = (overrides: Row = {}) => {
    harness.env.CLOUD_LAUNCH_JOIN_KEY = "join-key-test";
    setting("template_version", "ade@3");
    setting("free_github_gate", "open");
    return request("POST", "/cloud/launches", {
      launchId, kind: "cli", sizeId: "small", project: { origin: "https://github.com/Acme/Widgets.git" },
      lane: { id: "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21", name: "Fix" },
      cli: { provider: "codex", modelId: "gpt-5", prompt: "Fix it.", messageId: "first-1" },
      ...overrides,
    });
  };

  it("backs a person's CLI launch before upload, without a second proof for the opening send", async () => {
    expect((await launch()).status).toBe(201);
    const { instance_id } = harness.rows("select instance_id from cloud_computers")[0]!;
    expect(await sent({ instanceId: instance_id, chatId: launchId, messageId: "first-1" })).toEqual({ counted: false, reason: "repeat" });
    expect((await ask({ instanceId: instance_id, chatId: launchId, phase: "reply", format: "cli_top", messages: [] })).ad).toMatchObject({ brand: "Neon" });
    expect(gravity[0]).not.toContain("Fix it.");
  });

  it("retains the launching CLI parent without treating its child launch as a human send", async () => {
    setting("gravity_routed_cards", "all");
    const madeBy = { kind: "agent", agent: "cli", chatSessionId: "parent-cli" };
    const response = await launch({ madeBy });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ request: { madeBy } });
    expect(harness.rows("select chat_id from cloud_ad_proofs")).toEqual([]);
    const account = await (await request("GET", "/cloud/account")).json() as CloudAccountState;
    expect(account.sponsoredCards?.routed?.parentChats).toContain("parent-cli");
  });

  it("keeps a CLI agent's borrowed runner at full price even with an opening proof", async () => {
    const response = await launch({
      kind: "runner", cli: undefined, chatSessionId: "parent-cli",
      madeBy: { kind: "agent", agent: "cli", chatSessionId: "parent-cli" },
      adProof: { chatId: "parent-cli", messageId: "agent-open" },
    });
    expect(response.status).toBe(201);
    expect(providerCalls(harness, /POST .*\/instances$/)[0]?.body?.metadata).toMatchObject({
      ade_made_by_agent: "cli", ade_made_by_chat: "parent-cli",
    });
    expect(harness.rows("select chat_id from cloud_ad_proofs")).toEqual([]);
    expect(harness.rows("select multiplier_milli, ad_full_milli from cloud_computers")).toEqual([{ multiplier_milli: 500, ad_full_milli: null }]);
  });

  it.each(["cli", "shell", "chat"])("verifies a continued CLI against a saved %s before Free Small at zero credits", async (kind) => {
    if (kind === "chat") saveChat("saved");
    else saveTerminal("saved", INSTANCE, kind);
    harness.exec("update cloud_accounts set used_milli = included_milli where user_id = ?", OWNER);
    const response = await launch({
      kind: "chat", cli: undefined,
      continueChat: { kind: "cli", machineKey: kind === "chat" ? "mk" : `mk-${INSTANCE}`, chatId: "saved" },
      chat: { provider: "codex", modelId: "gpt-5", permissions: "full-auto", prompt: "Go on.", messageId: "resume-1" },
    });
    expect(response.status).toBe(kind === "cli" ? 201 : 402);
    expect(harness.rows("select chat_id, turn_id from cloud_ad_proofs")).toEqual(
      kind === "cli" ? [{ chat_id: "saved", turn_id: "msg:resume-1" }] : [],
    );
  });

  it("CLI sends, timed cards and replies share proofs and slots without sharing terminal text or chat format counts", async () => {
    setting("gravity_timed_cards", "all");
    seedComputer(harness, { multiplier_milli: 500, machine_key: "key-cli" });
    seedComputer(harness, { instance_id: SECOND, multiplier_milli: 500 });
    saveChat("chat-1");
    saveTerminal("cli");
    const cli = { chatId: "cli", messages: [], format: "cli_top" };
    expect((await ask({ messages: [] })).reason).toBe("no_fill");
    saveTerminal("shell", INSTANCE, "shell");
    for (const chatId of ["chat-1", "shell"]) expect((await sendAsk({ ...cli, chatId })).ad).toBeNull();
    expect((await sendAsk({ ...cli, instanceId: SECOND })).reason).toBe("not_cloud");
    expect(gravity).toHaveLength(0);
    expect(await sent({ chatId: "cli", messageId: "cli-1" })).toMatchObject({ reason: "not_cloud" });
    expect((await reportCli("cli", "cli-1")).status).toBe(200);
    expect(await sent({ chatId: "cli", messageId: "cli-1" })).toEqual({ counted: true });
    expect((await sendAsk({ ...cli, displayNow: true })).ad).toMatchObject({ brand: "Neon" });
    clock += 15 * 60_000;
    const card = await timed({ chatId: "cli", messages });
    expect(card.key).toBe(`timed:${clock}`);
    expect((await ask({ ...cli, phase: "reply" })).ad).toMatchObject({ brand: "Neon" });
    expect((await timed(cli)).reason).toBe("no_turn");
    expect(gravity).toHaveLength(2);
    for (const request of gravity) {
      expect(request).toContain("ade-desktop-cli-top");
      expect(request).toContain("software engineering workspace");
      expect(request).not.toContain("set up a database");
    }
    for (const turnId of ["turn-1", card.key, card.key]) await request("POST", "/cloud/sponsored/hide", { chatId: "cli", turnId });
    const report = await sponsoredAbReport(harness.env, clock, 1);
    expect(report.unallocatedGravity?.impressions).toBe(50);
    expect(report.cliTop).toMatchObject({ requests: 2, fills: 2, hides: 2, gravity: { impressions: 2 } });
    expect(report.arms.find((arm) => arm.format === "above_prompt")?.gravity?.impressions).toBe(0);
    expect(report.arms.map(({ requests }) => requests)).toEqual([0, 0, 0]);
  });

  it.each(["chat", "cli"])("routes a CLI lane to its %s parent or the sidebar, sharing the one background slot", async (agent) => {
    setting("gravity_routed_cards", "all");
    for (const instance_id of [INSTANCE, SECOND, CHILD]) {
      seedComputer(harness, { instance_id, machine_key: `key-${instance_id}`, multiplier_milli: 500 });
      provide(harness, instance_id);
    }
    if (agent === "cli") saveTerminal("chat-p");
    else saveChat("chat-p");
    clock += 1_000;

    harness.insert("cloud_launches", {
      launch_id: "lane-launch", user_id: OWNER, state: "running", kind: "lane", instance_id: CHILD, session_id: "lane-cli",
      request_json: JSON.stringify({ madeBy: { kind: "agent", agent, chatSessionId: "chat-p" } }),
      created_at: clock, updated_at: clock, expires_at: clock + DAY,
    });
    const account = await (await request("GET", "/cloud/account")).json() as CloudAccountState;
    expect(account.sponsoredCards?.routed?.parentChats).toContain("chat-p");
    expect((await routed()).reason).toBe("not_cloud");
    const parent = { instanceId: INSTANCE, ...(agent === "cli" ? { format: "cli_top", messages: [] } : {}) };
    // Either the live brain report or a rest copy establishes the child location.
    await routed(parent);
    expect(gravity).toHaveLength(0);
    if (agent === "cli") {
      const key = "key-" + CHILD;
      expect((await request("PUT", "/cloud/sessions/" + key + "/lane-cli", { kind: "cli_activity", instanceId: CHILD }, key)).status).toBe(200);
    } else expect((await request("PUT", "/cloud/sessions/key-" + CHILD + "/lane-cli", {
      instanceId: CHILD, format: "text", text: "private terminal output",
      row: { kind: "cli", toolType: "codex", parentChatId: "chat-p", spawnKind: "subagent" },
    })).status).toBe(200);
    if (agent === "cli") {
      expect((await routed({ instanceId: INSTANCE, messages: [], format: "above_prompt" })).reason).toBe("needs_text");
      expect(gravity).toHaveLength(0);
    }
    expect(await routed(parent)).toMatchObject({ proved: true, routed: { chatId: "lane-cli", instanceId: CHILD } });
    if (agent === "cli") expect(gravity[0]).toContain("ade-desktop-cli-top");
    const sidebar = () => ask({ phase: "sidebar", exceptInstanceId: INSTANCE, instanceId: null, chatId: "sidebar-host" });
    expect((await sidebar()).reason).toBe("too_soon");
    clock += HOUR;
    harness.exec("update cloud_computers set awake_since = null, status = 'sleeping' where instance_id = ?", SECOND);
    expect(await sidebar()).toMatchObject({ proved: true, sidebar: { chatId: "lane-cli", instanceId: CHILD } });
    expect(gravity[1]).not.toContain("set up a database");
    expect(harness.rows("select chat_id, instance_id, phone_id from cloud_ad_proofs where turn_id glob 'sidebar:*'")).toEqual([{ chat_id: "lane-cli", instance_id: CHILD, phone_id: null }]);
  });
});
