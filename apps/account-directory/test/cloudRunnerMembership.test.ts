import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_PRICING_HEADER, CLOUD_PRICING_VERSION } from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { borrowedComputerAdPlace } from "../src/cloud/runnerComputers";
import {
  RUNNER_MEMBERSHIP_TTL_MS,
  resolveVerifiedRunnerTarget,
  routeRunnerMembership,
  sidebarBorrowedRunnerAllowed,
  type CloudRunnerMembershipAnswer,
} from "../src/cloud/runnerMembership";
import { owedSidebarCard } from "../src/cloud/sponsoredCards";
import { loadAccount } from "../src/cloud/store";
import {
  buildCloudHarness,
  DAY,
  HOUR,
  NOW,
  OTHER,
  OWNER,
  seedAccount,
  seedComputer,
  type Harness,
  type Row,
} from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * Verified Pricing v3 membership for shared lane runners: only the authenticated
 * local brain registers a requester-to-lane membership; proof/start/card paths
 * resolve the requester from that account+expiry-scoped row, refuse Cloud chats
 * and old generations, and pick one current active runner per message.
 */

const MACHINE = "machine-local-1";
const LANE = "lane-shared-1";
const ACTOR = "actor-original-chat";
const MEMBER = "member-chat-1";
const MEMBER_CLI = "member-cli-1";
const RUNNER_A = "runnera12345";
const RUNNER_B = "runnerb12345";
const MAC_RUNNER = "runnermac123";
const CLOUD_HOST = "cloudhost1234";

describe("verified shared runner membership (Pricing v3)", () => {
  let clock = NOW;
  let token = "";
  let harness: Harness;
  const gravity: string[] = [];

  const setting = (key: string, value: string) => harness.insert("cloud_settings", { key, value, updated_at: NOW - DAY });

  const request = (method: string, path: string, body?: Row, headers: Record<string, string> = {}) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.7",
        [CLOUD_PRICING_HEADER]: CLOUD_PRICING_VERSION,
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    Object.defineProperty(req, "cf", { value: { country: "US", regionCode: "TX", asn: 7922 } });
    return handleCloudRequest(req, harness.env);
  };

  const register = (body: Row, options: {
    machineKey?: string | null;
    now?: number;
    user?: string;
  } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.machineKey !== null) headers["x-ade-machine-key"] = options.machineKey ?? MACHINE;
    return routeRunnerMembership(
      new Request("https://directory.test/cloud/runner-membership", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
      harness.env,
      options.user ?? OWNER,
      options.now ?? clock,
    );
  };

  const addMachineLane = (machineKey = MACHINE, laneId = LANE, userId = OWNER) => {
    harness.exec(
      "insert or ignore into machines (user_id, machine_key, last_seen_at, created_at, platform) values (?, ?, ?, ?, ?)",
      userId, machineKey, clock, clock, "linux",
    );
    harness.exec(
      "insert or replace into account_lane_index (user_id, machine_key, lane_id, name, is_primary, updated_at) values (?, ?, ?, ?, 0, ?)",
      userId, machineKey, laneId, "Shared lane", clock,
    );
  };

  const addRunner = (instanceId = RUNNER_A, options: {
    laneId?: string;
    generation?: number;
    status?: string;
    type?: string;
    actor?: string;
    user?: string;
    machineKey?: string;
  } = {}) => {
    const laneId = options.laneId ?? LANE;
    const status = options.status ?? "running";
    const type = options.type ?? "default";
    seedComputer(harness, {
      instance_id: instanceId,
      user_id: options.user ?? OWNER,
      type,
      cpu: type === "mac" ? 6 : 2,
      memory_gb: type === "mac" ? 8 : 4,
      disk_gb: type === "mac" ? 20 : 4,
      status,
      status_changed_at: clock,
      awake_since: status === "running" ? clock : null,
      multiplier_milli: 500,
      machine_key: options.machineKey ?? `mk-${instanceId}`,
      created_at: clock - DAY,
    });
    harness.insert("cloud_chat_runners", {
      instance_id: instanceId,
      user_id: options.user ?? OWNER,
      chat_id: options.actor ?? ACTOR,
      lane_id: laneId,
      generation: options.generation ?? 1,
      project_origin: null,
      created_at: clock - DAY,
    });
  };

  const setupLane = () => {
    addMachineLane();
    addRunner();
  };

  const sent = async (body: Row) => await (await request("POST", "/cloud/sponsored/sent", {
    instanceId: RUNNER_A,
    ...body,
  })).json() as { counted: boolean; reason?: string };

  const started = async (body: Row) => await (await request("POST", "/cloud/sponsored/started", body)).json() as { counted: boolean; reason?: string };

  beforeEach(async () => {
    clock = NOW;
    gravity.length = 0;
    token = await mintToken({ sub: OWNER });
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    Object.assign(harness.env, {
      GRAVITY_API_KEY: "gravity-key",
      GRAVITY_ADS: "all",
      PRICING_V3: "all",
      GRAVITY_CARDS: "all",
      CLOUD_LAUNCH_JOIN_KEY: "join-key-test",
    });
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 9).toString("base64");
    setting("gravity_ads", "all");
    setting("pricing_v3", "all");
    setting("template_version", "ade@3");
    seedAccount(harness, OWNER);
    seedAccount(harness, OTHER);
    harness.insert("cloud_sponsored_consent", {
      user_id: OWNER,
      consent: "granted",
      email_hash: "e".repeat(64),
      decided_at: NOW - DAY,
      notice_seen_at: NOW - DAY,
    });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!/trygravity\./.test(url)) return inner(input as RequestInfo, init);
      gravity.push(String(init?.body));
      return Response.json([]);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("registers only from an authenticated local brain owning the lane, with account scoping and expiry", async () => {
    setupLane();

    expect(await register({ chatId: MEMBER, laneId: LANE }, { machineKey: null }).then((r) => r.status)).toBe(403);
    expect(await register({ chatId: MEMBER, laneId: LANE }, { machineKey: "unknown-machine" }).then((r) => r.status)).toBe(403);

    // A Cloud computer's machine key is not a local brain.
    harness.insert("machines", { user_id: OWNER, machine_key: "cloud-key", last_seen_at: clock, created_at: clock });
    seedComputer(harness, {
      instance_id: CLOUD_HOST,
      user_id: OWNER,
      status: "running",
      status_changed_at: clock,
      awake_since: clock,
      multiplier_milli: 500,
      machine_key: "cloud-key",
      created_at: clock - DAY,
    });
    expect(await register({ chatId: MEMBER, laneId: LANE }, { machineKey: "cloud-key" }).then((r) => r.status)).toBe(403);

    // The lane must be in the authenticated machine's account lane index.
    expect(await register({ chatId: MEMBER, laneId: "lane-not-mine" }).then((r) => r.status)).toBe(403);

    // Account scoping: another account cannot use this machine/lane.
    expect((await register({ chatId: MEMBER, laneId: LANE }, { user: OTHER }).then((r) => r.status))).toBe(403);

    // Own saved/unsaved Cloud chats never register a borrowed runner membership.
    harness.insert("cloud_chat_copies", {
      user_id: OWNER,
      machine_key: "mk-cloud-host",
      chat_id: "cloud-saved-chat",
      instance_id: CLOUD_HOST,
      r2_key: "chats/cloud",
      updated_at: clock,
    });
    expect(await register({ chatId: "cloud-saved-chat", laneId: LANE }).then((r) => r.status)).toBe(409);
    harness.insert("cloud_launches", {
      launch_id: "cloud-making-chat",
      user_id: OWNER,
      state: "making",
      kind: "chat",
      session_id: null,
      created_at: clock,
      updated_at: clock,
      expires_at: clock + DAY,
    });
    expect(await register({ chatId: "cloud-making-chat", laneId: LANE }).then((r) => r.status)).toBe(409);
    expect(harness.rows("select chat_id from cloud_runner_memberships")).toEqual([]);

    // A valid tracked CLI membership is stored with expiry and updated in place on a new lane.
    const first = await register({ chatId: MEMBER_CLI, laneId: LANE, kind: "cli" });
    expect(first.status).toBe(200);
    const answer = await first.json() as CloudRunnerMembershipAnswer;
    expect(answer).toEqual({
      ok: true,
      chatId: MEMBER_CLI,
      laneId: LANE,
      kind: "cli",
      expiresAt: NOW + RUNNER_MEMBERSHIP_TTL_MS,
    });
    expect(harness.row("select user_id, chat_id, lane_id, machine_key, kind, expires_at from cloud_runner_memberships where chat_id = ?", MEMBER_CLI)).toEqual({
      user_id: OWNER,
      chat_id: MEMBER_CLI,
      lane_id: LANE,
      machine_key: MACHINE,
      kind: "cli",
      expires_at: NOW + RUNNER_MEMBERSHIP_TTL_MS,
    });
    // Account-scoped: the same chat id never resolves for another account.
    expect(await resolveVerifiedRunnerTarget(harness.env, OTHER, MEMBER_CLI, clock)).toBeNull();
    addMachineLane(MACHINE, "lane-second");
    clock += HOUR;
    expect((await register({ chatId: MEMBER_CLI, laneId: "lane-second", kind: "chat" })).status).toBe(200);
    const updated = harness.row("select chat_id, lane_id, kind, expires_at from cloud_runner_memberships where chat_id = ?", MEMBER_CLI) as { expires_at: number };
    expect(updated).toEqual({ chat_id: MEMBER_CLI, lane_id: "lane-second", kind: "chat", expires_at: clock + RUNNER_MEMBERSHIP_TTL_MS });
    expect(answer.expiresAt).toBe(NOW + RUNNER_MEMBERSHIP_TTL_MS);

    // Registration expires; old rows never resolve or authorize after TTL.
    clock = updated.expires_at + 1;
    expect(await resolveVerifiedRunnerTarget(harness.env, OWNER, MEMBER_CLI, clock)).toBeNull();
  });

  it("counts message proofs only for verified members, one per message, and fails closed on Cloud parents and stale generations", async () => {
    setupLane();
    addRunner(MAC_RUNNER, { type: "mac", status: "running" });
    expect((await register({ chatId: MEMBER, laneId: LANE })).status).toBe(200);
    expect((await register({ chatId: MEMBER_CLI, laneId: LANE, kind: "cli" })).status).toBe(200);

    // Unregistered personal/lane-lookalike chats fail closed.
    expect(await sent({ chatId: "personal-chat", messageId: "msg-personal" })).toEqual({ counted: false, reason: "not_cloud" });

    // A verified member counts once; a repeat/same message on another runner counts no second proof.
    expect(await sent({ chatId: MEMBER, messageId: "msg-1", instanceId: RUNNER_A })).toEqual({ counted: true });
    expect(await sent({ chatId: MEMBER, messageId: "msg-1", instanceId: RUNNER_A })).toEqual({ counted: false, reason: "repeat" });
    expect(harness.rows("select chat_id, instance_id, turn_id from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:msg-1'", MEMBER)).toEqual([
      { chat_id: MEMBER, instance_id: RUNNER_A, turn_id: "msg:msg-1" },
    ]);

    // A tracked CLI member counts without a Cloud CLI activity row, but only with the CLI flag; a chat membership cannot spoof it.
    expect(await sent({ chatId: MEMBER_CLI, messageId: "msg-cli-1", cli: true })).toEqual({ counted: true });
    expect(await sent({ chatId: MEMBER, messageId: "msg-spoof-cli", cli: true })).toEqual({ counted: false, reason: "not_cloud" });

    // A Cloud chat covers its own computer: the verified lane member's runner fails closed, while its own Cloud computer counts.
    seedComputer(harness, {
      instance_id: CLOUD_HOST,
      user_id: OWNER,
      status: "running",
      status_changed_at: clock,
      awake_since: clock,
      multiplier_milli: 500,
      machine_key: "mk-cloud-host",
      created_at: clock - DAY,
    });
    harness.insert("cloud_chat_copies", {
      user_id: OWNER,
      machine_key: "mk-cloud-host",
      chat_id: MEMBER,
      instance_id: CLOUD_HOST,
      r2_key: "chats/cloud-member",
      updated_at: clock,
    });
    expect(await sent({ chatId: MEMBER, messageId: "msg-cloud-parent", instanceId: RUNNER_A })).toEqual({ counted: false, reason: "not_cloud" });
    expect(await sent({ chatId: MEMBER, messageId: "msg-cloud-own", instanceId: CLOUD_HOST })).toEqual({ counted: true });
    expect(harness.rows("select instance_id from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:msg-cloud-own'", MEMBER)).toEqual([
      { instance_id: CLOUD_HOST },
    ]);
    harness.exec("delete from cloud_chat_copies where chat_id = ?", MEMBER);

    // Replacement: generation 2 supersedes generation 1 for the same lane+OS. An old generation is never targeted.
    addRunner(RUNNER_B, { generation: 2, status: "running" });
    expect(await resolveVerifiedRunnerTarget(harness.env, OWNER, MEMBER, clock, {
      requestedInstanceId: RUNNER_A,
      purpose: "message",
    })).toMatchObject({ instanceId: RUNNER_B, generation: 2 });
    expect(await sent({ chatId: MEMBER, messageId: "msg-after-replacement", instanceId: RUNNER_A })).toEqual({ counted: true });
    expect(harness.rows("select instance_id from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:msg-after-replacement'", MEMBER)).toEqual([
      { instance_id: RUNNER_B },
    ]);
    // Retrying that same message on the replacement is a repeat, never a duplicate proof.
    expect(await sent({ chatId: MEMBER, messageId: "msg-after-replacement", instanceId: RUNNER_B })).toEqual({ counted: false, reason: "repeat" });
    expect(harness.rows("select count(*) as n from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:msg-after-replacement'", MEMBER)).toEqual([{ n: 1 }]);

    // Card path uses the exact requested current runner; stale/old/unregistered requests fail closed.
    expect(await borrowedComputerAdPlace(harness.env, OWNER, RUNNER_A, MEMBER)).toBe("elsewhere");
    expect(await borrowedComputerAdPlace(harness.env, OWNER, RUNNER_B, MEMBER)).toBe("here");
    expect(await borrowedComputerAdPlace(harness.env, OWNER, RUNNER_B, "personal-chat")).toBe("elsewhere");
  });

  it("picks one current active runner per message, preferring the runner most recently used by that session with a stable tie-break", async () => {
    addMachineLane();
    // Same generation, different OS: both are current for the lane.
    addRunner(RUNNER_A, { status: "running" });
    addRunner(MAC_RUNNER, { type: "mac", status: "running" });
    expect((await register({ chatId: MEMBER, laneId: LANE })).status).toBe(200);
    expect((await register({ chatId: "member-chat-2", laneId: LANE })).status).toBe(200);

    // No history: stable instance-id tie-break picks RUNNER_A ("runnera…" < "runnermac…").
    expect(await resolveVerifiedRunnerTarget(harness.env, OWNER, MEMBER, clock)).toMatchObject({ instanceId: RUNNER_A });
    expect(await sent({ chatId: MEMBER, messageId: "msg-tie-1", instanceId: null })).toEqual({ counted: true });
    expect(harness.rows("select instance_id from cloud_ad_proofs where chat_id = ? and turn_id = 'msg:msg-tie-1'", MEMBER)).toEqual([
      { instance_id: RUNNER_A },
    ]);

    // Explicit eligible Mac use becomes the session's most recent runner; a later message with no instance picks it.
    clock += 1_000;
    expect(await sent({ chatId: MEMBER, messageId: "msg-mac-1", instanceId: MAC_RUNNER })).toEqual({ counted: true });
    clock += 1_000;
    expect(await resolveVerifiedRunnerTarget(harness.env, OWNER, MEMBER, clock)).toMatchObject({ instanceId: MAC_RUNNER });
    expect(await sent({ chatId: MEMBER, messageId: "msg-mac-2", instanceId: null })).toEqual({ counted: true });
    // Covered by the just-counted proof on the same runner, but still one proof row for this message on MAC_RUNNER.
    expect(harness.rows("select turn_id, instance_id from cloud_ad_proofs where chat_id = ? and turn_id in ('msg:msg-mac-2', 'new:msg-mac-2', 'cov:msg-mac-2')", MEMBER)).toEqual([
      { turn_id: "cov:msg-mac-2", instance_id: MAC_RUNNER },
    ]);

    // Another requester has its own history/tie-break, not the first chat's preference.
    expect(await resolveVerifiedRunnerTarget(harness.env, OWNER, "member-chat-2", clock)).toMatchObject({ instanceId: RUNNER_A });
  });

  it("requires verified membership for Start proofs on shared runners, allows resting runners, and never duplicates a proof on replacement", async () => {
    addMachineLane();
    addRunner(RUNNER_A, { status: "sleeping" });
    expect((await register({ chatId: MEMBER, laneId: LANE })).status).toBe(200);

    // Shared lane runner: the actual sending session is required; no chat id fails closed.
    expect(await started({ instanceId: RUNNER_A, startId: "press-1" })).toEqual({ counted: false, reason: "not_cloud" });
    expect(await started({ instanceId: RUNNER_A, startId: "press-1", chatId: "unregistered-chat" })).toEqual({ counted: false, reason: "not_cloud" });
    expect(await started({ instanceId: RUNNER_A, startId: "press-1", chatId: MEMBER })).toEqual({ counted: true });
    expect(harness.rows("select chat_id, instance_id, turn_id from cloud_ad_proofs where user_id = ? and turn_id = 'msg:start.press-1'", OWNER)).toEqual([
      { chat_id: `start:${RUNNER_A}`, instance_id: RUNNER_A, turn_id: "msg:start.press-1" },
    ]);
    expect(await started({ instanceId: RUNNER_A, startId: "press-1", chatId: MEMBER })).toEqual({ counted: false, reason: "repeat" });

    // Generation 2 replaces generation 1. The old instance cannot receive a new Start; the same Start id is a repeat.
    addRunner(RUNNER_B, { generation: 2, status: "sleeping" });
    expect(await started({ instanceId: RUNNER_A, startId: "press-2", chatId: MEMBER })).toEqual({ counted: false, reason: "not_cloud" });
    expect(await started({ instanceId: RUNNER_B, startId: "press-1", chatId: MEMBER })).toEqual({ counted: false, reason: "repeat" });
    expect(await started({ instanceId: RUNNER_B, startId: "press-2", chatId: MEMBER })).toEqual({ counted: true });
    expect(harness.rows("select count(*) as n from cloud_ad_proofs where user_id = ? and turn_id in ('msg:start.press-1', 'msg:start.press-2')", OWNER)).toEqual([{ n: 2 }]);
  });

  it("keeps sidebar cards for shared runners verified, current-generation, and free of the original actor chat id", async () => {
    setupLane();
    expect((await register({ chatId: MEMBER, laneId: LANE })).status).toBe(200);
    const account = await loadAccount(harness.env, OWNER, clock);

    expect(await sidebarBorrowedRunnerAllowed(harness.env, OWNER, {
      instance_id: RUNNER_A,
      type: "default",
      status: "running",
      runner_chat_id: ACTOR,
      runner_lane_id: LANE,
      runner_generation: 1,
    }, clock)).toBe(true);
    const owed = await owedSidebarCard(harness.env, account, { instanceId: null, phoneId: null }, 120_000, clock);
    expect(owed).toMatchObject({
      owed: {
        kind: "computer",
        instanceId: RUNNER_A,
        chatId: `sidebar:${RUNNER_A}`,
        count: 1,
      },
    });
    if (!("owed" in owed)) throw new Error("expected an owed sidebar card");
    expect(owed.owed).not.toHaveProperty("runnerChatId");

    // A replacement generation supersedes the old sidebar target.
    addRunner(RUNNER_B, { generation: 2, status: "running" });
    expect(await sidebarBorrowedRunnerAllowed(harness.env, OWNER, {
      instance_id: RUNNER_A,
      type: "default",
      status: "running",
      runner_chat_id: ACTOR,
      runner_lane_id: LANE,
      runner_generation: 1,
    }, clock)).toBe(false);
    const replaced = await owedSidebarCard(harness.env, account, { instanceId: null, phoneId: null }, 120_000, clock);
    expect(replaced).toMatchObject({ owed: { kind: "computer", instanceId: RUNNER_B, chatId: `sidebar:${RUNNER_B}` } });

    // Expiry removes the verified membership and the shared runner is no longer an eligible background target.
    harness.exec("update cloud_runner_memberships set expires_at = ? where user_id = ?", clock - 1, OWNER);
    expect(await sidebarBorrowedRunnerAllowed(harness.env, OWNER, {
      instance_id: RUNNER_B,
      type: "default",
      status: "running",
      runner_chat_id: ACTOR,
      runner_lane_id: LANE,
      runner_generation: 2,
    }, clock)).toBe(false);
    const expired = await owedSidebarCard(harness.env, account, { instanceId: null, phoneId: null }, 120_000, clock);
    expect(expired).not.toHaveProperty("owed");
  });

  it("accepts a shared runner launch proof only from the actual requesting session with verified membership", async () => {
    harness.exec("update cloud_accounts set plan = 'paid', paid_plan = 'pro', included_milli = 3000000 where user_id = ?", OWNER);
    addMachineLane(MACHINE, "lane-launch");
    addMachineLane(MACHINE, "lane-launch-other");
    addMachineLane(MACHINE, "lane-launch-wrong");
    expect((await register({ chatId: MEMBER, laneId: "lane-launch" })).status).toBe(200);
    const launch = (laneId: string, body: Row) => request("POST", "/cloud/launches", {
      launchId: crypto.randomUUID(),
      kind: "runner",
      os: "linux",
      sizeId: "small",
      runnerLaneId: laneId,
      ...body,
    });

    const clearLaunch = () => {
      harness.net.instances.clear();
      harness.exec("delete from cloud_launches");
      harness.exec("delete from cloud_chat_runners");
      harness.exec("delete from cloud_computers");
    };
    const refused = await launch("lane-launch-other", {
      chatSessionId: "not-a-member",
      adProof: { chatId: "not-a-member", messageId: "launch-no-member" },
    });
    expect(refused.status).toBe(201);
    expect(harness.rows("select 1 from cloud_ad_proofs where turn_id = 'msg:launch-no-member'")).toEqual([]);
    clearLaunch();

    const wrongSession = await launch("lane-launch-wrong", {
      chatSessionId: "another-requester",
      adProof: { chatId: MEMBER, messageId: "launch-wrong-session" },
    });
    expect(wrongSession.status).toBe(201);
    expect(harness.rows("select 1 from cloud_ad_proofs where turn_id = 'msg:launch-wrong-session'")).toEqual([]);
    clearLaunch();

    const accepted = await launch("lane-launch", {
      chatSessionId: MEMBER,
      adProof: { chatId: MEMBER, messageId: "launch-member" },
    });
    expect(accepted.status).toBe(201);
    expect(harness.rows("select chat_id, turn_id from cloud_ad_proofs where turn_id = 'msg:launch-member'")).toEqual([
      { chat_id: MEMBER, turn_id: "msg:launch-member" },
    ]);
  });
});
