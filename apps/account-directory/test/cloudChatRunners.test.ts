import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/cloudflare", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

import type { CloudInstance } from "../src/cloud/contract";
import { createComputerProvider } from "../src/cloud/computerProvider";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { MOVE_STILL_HELD_COMMAND } from "../src/cloud/computerCommands";
import { runDeleteAsks } from "../src/cloud/deleteAsks";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { handleCloudRequest } from "../src/cloud/routes";
import { applyCloudPlanChange, type CloudEnv } from "../src/cloud/store";
import { hostedCloudProject } from "./hostedCloudFixture";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";
import { memoryBucket } from "./memoryBucket";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const OWNER = "user_runner_owner";
const CHAT = "local-chat-runner-1";
const ORIGIN = "github.com/acme/demo";
const LAUNCH = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const OTHER_LAUNCH = "6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c";
const REAL_FETCH = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setupRunnerHarness(options: { macEnabled?: boolean } = {}) {
  const db = sqliteD1();
  const token = await mintToken({ sub: OWNER });
  const creates: Array<Record<string, unknown>> = [];
  const deletes: string[] = [];
  /** The computers whose DAEX saved all it had, for a delete. */
  const saves: string[] = [];
  const stops: string[] = [];
  const nomacCalls: string[] = [];
  const instances = new Map<string, CloudInstance>();
  const macSessions = new Map<string, Record<string, unknown>>();
  const refuseDelete = new Set<string>();
  const macDriveSaving = new Set<string>();
  let nextId = 1;
  let nextMacSession = 1;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("http://127.0.0.1:")) return await REAL_FETCH(input, init);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith("https://nomac.app/api/v1/")) {
      const pathname = new URL(url).pathname.replace(/^\/api\/v1/, "");
      const search = new URL(url).search;
      nomacCalls.push(`${method} ${pathname}${search}`);
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (method === "POST" && pathname === "/mac/sessions") {
        const sessionId = `ses_mac_${nextMacSession++}`;
        const session = {
          id: sessionId,
          state: "ready",
          label: String(body.label ?? ""),
          ready_at: new Date(NOW).toISOString(),
          created_at: new Date(NOW).toISOString(),
          shutdown_at: null,
        };
        macSessions.set(sessionId, session);
        return jsonRes({ session }, 201);
      }
      const stopMatch = /^\/mac\/sessions\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && stopMatch) {
        const sessionId = decodeURIComponent(stopMatch[1]!);
        const session = macSessions.get(sessionId) ?? { id: sessionId };
        Object.assign(session, { state: "ended", shutdown_at: new Date(NOW).toISOString() });
        macSessions.set(sessionId, session);
        stops.push(sessionId);
        return jsonRes({ session });
      }
      if (method === "GET" && stopMatch) {
        const sessionId = decodeURIComponent(stopMatch[1]!);
        const session = macSessions.get(sessionId) ?? { id: sessionId, state: "ended", shutdown_at: new Date(NOW).toISOString() };
        return jsonRes({ session });
      }
      const labelMatch = /^\/labels\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && labelMatch) {
        const label = decodeURIComponent(labelMatch[1]!);
        if (macDriveSaving.has(label)) {
          return jsonRes({ error: { code: "drive_saving" } }, 409);
        }
        if (refuseDelete.has(label)) {
          return jsonRes({ error: { code: "internal_error" } }, 500);
        }
        deletes.push(label);
        return jsonRes({ ok: true });
      }
      return jsonRes({ ok: true });
    }
    if (!url.startsWith("https://api.agent37.com/v1/") && !url.startsWith("https://sandbox.agent37.app/v1/")) {
      return jsonRes({ ok: true });
    }
    const pathname = new URL(url).pathname.replace(/^\/v1/, "");
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (method === "POST" && pathname === "/instances") {
      creates.push(body);
      const id = `runner${String(nextId++).padStart(6, "0")}`;
      const inst = {
        id,
        name: String(body.name ?? id),
        status: "running",
        type: String(body.type ?? "default"),
        region: "us-west",
        resources: body.resources ?? { cpu: 4, memory: 8, disk: 4 },
        metadata: body.metadata ?? {},
        template: String(body.template ?? "ade@3"),
        created: Math.floor(NOW / 1000),
        createdAt: new Date(NOW).toISOString(),
      } as unknown as CloudInstance;
      instances.set(id, inst);
      return jsonRes(inst, 201);
    }
    if (method === "GET" && pathname === "/instances") {
      return jsonRes({ data: [...instances.values()] });
    }
    const stopMatch = /^\/instances\/([^/]+)\/stop$/.exec(pathname);
    if (method === "POST" && stopMatch) {
      const id = stopMatch[1]!;
      stops.push(id);
      const inst = instances.get(id);
      if (inst) (inst as unknown as { status: string }).status = "stopped";
      return jsonRes({ status: "stopped" });
    }
    const execMatch = /^\/instances\/([^/]+)\/exec$/.exec(pathname);
    if (method === "POST" && execMatch) {
      // The save before a delete, by a DAEX of today: everything is saved, and its report says so.
      const result = (value: unknown) => jsonRes({ exit_code: 0, stderr: "", stdout: JSON.stringify({ result: value }) });
      const command = String(body.command ?? "");
      if (command.includes("ade cloud prepare-stop")) return result({ stillRunning: 0, chatsNotUploaded: 0, timedOut: false, frozen: true });
      if (command === MOVE_STILL_HELD_COMMAND) return jsonRes({ exit_code: 0, stderr: "", stdout: '{"entries":3,"code":0}' });
      if (!command.includes("ade cloud save-for-rest")) return jsonRes({ exit_code: 0, stderr: "", stdout: "" });
      saves.push(execMatch[1]!);
      const reportId = "5a".repeat(16);
      await db.DB.prepare("update cloud_computers set backup_report_id = ?, backup_report_state = 'current', backup_rest_at = null where instance_id = ?").bind(reportId, execMatch[1]!).run();
      await db.DB.prepare("insert or replace into cloud_computer_saves (instance_id, user_id, report_id, all_saved, ignored_saved) values (?, ?, ?, 1, 1)").bind(execMatch[1]!, OWNER, reportId).run();
      return result({ ok: true, backups: { reportId, state: "current" } });
    }
    const delMatch = /^\/instances\/([^/]+)$/.exec(pathname);
    if (method === "GET" && delMatch) {
      const inst = instances.get(delMatch[1]!);
      return inst ? jsonRes(inst) : jsonRes({ error: { code: "not_found" } }, 404);
    }
    if (method === "DELETE" && delMatch) {
      const id = delMatch[1]!;
      if (refuseDelete.has(id)) {
        return jsonRes({ error: { code: "unavailable", message: "provider down" } }, 500);
      }
      instances.delete(id);
      deletes.push(id);
      return jsonRes({ deleted: true });
    }
    return jsonRes({ ok: true });
  });

  const env: CloudEnv = {
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    DB: db.DB,
    AGENT37_API_KEY: "provider-key",
    CLOUD_LAUNCH_JOIN_KEY: "join-key-test",
    ...(options.macEnabled ? { NOMAC_API_KEY: "nmk_test", MAC_COMPUTERS: "all" } : {}),
  };
  Object.assign(env, { GRAVITY_API_KEY: "gravity-key", GRAVITY_ADS: "all", PRICING_V3: "all", GRAVITY_CARDS: "all" });
  await applyCloudPlanChange(env, OWNER, {
    plan: "paid",
    paidPlan: "pro",
    periodStart: NOW,
    periodEnd: NOW + 30 * DAY,
  }, NOW);
  await env.DB.prepare("insert or replace into cloud_settings (key, value, updated_at) values ('template_version', 'ade@3', ?), ('gravity_ads', 'all', ?), ('pricing_v3', 'all', ?), ('mac_computers', 'all', ?), ('mac_template_drive', 'drv_template', ?)")
    .bind(NOW, NOW - DAY, NOW - DAY, NOW - DAY, NOW - DAY).run();

  const send = (
    method: string,
    path: string,
    body?: Record<string, unknown>,
    cf?: Record<string, unknown>,
    opts?: { token?: string; waitUntil?: (promise: Promise<unknown>) => void },
  ) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: { authorization: `Bearer ${opts?.token ?? token}`, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (cf) Object.defineProperty(req, "cf", { value: cf });
    return handleCloudRequest(req, env, opts?.waitUntil);
  };

  return { db, env, creates, deletes, saves, stops, nomacCalls, instances, refuseDelete, macDriveSaving, send };
}

/** The minute cron's part of what deleted chats borrowed: each is saved, then deleted. */
const saveReleased = async (env: CloudEnv) => {
  await env.DB.prepare("update cloud_delete_asks set next_at = 0").run();
  await runDeleteAsks(env, createComputerProvider(env)!, Date.now());
};

describe("borrowed DAEX Cloud runners (kind: runner)", () => {
  it("creates, projects on /cloud/instances, and reuses a per-chat runner", async () => {
    const { db, creates, send } = await setupRunnerHarness();
    // A lane of this repository needed 12 GB before: its runner starts there, not at 4 GB.
    await db.DB.prepare("insert into cloud_repo_disks (user_id, project_origin, setup_key, disk_gb, launch_id, recorded_at) values (?, ?, 'template-1', 12, 'earlier', ?)")
      .bind(OWNER, ORIGIN, Date.now()).run();
    const made = await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "medium",
      projectOrigin: ORIGIN,
      name: "DAEX Cloud",
    });
    expect(made.status).toBe(201);
    const madeJson = await made.json() as Record<string, unknown>;
    expect(madeJson).toEqual(expect.objectContaining({
      launchId: LAUNCH,
      kind: "runner",
      instanceId: "runner000001",
      runner: expect.objectContaining({ chatSessionId: CHAT, projectOrigin: ORIGIN, os: "linux", sizeId: "medium" }),
    }));
    expect(creates[0]).toEqual(expect.objectContaining({
      resources: expect.objectContaining({ cpu: 4, memory: 8, disk: 12 }),
      env: expect.objectContaining({ ADE_CLOUD_RUNNER_CHAT_ID: CHAT, ADE_LAUNCH_ID: LAUNCH }),
      metadata: expect.objectContaining({ ade_runner_chat_id: CHAT, ade_runner_project_origin: ORIGIN }),
    }));
    const listed = await (await send("GET", "/cloud/instances")).json() as { data: Array<Record<string, unknown>> };
    expect(listed.data.find((row) => row.id === "runner000001")).toEqual(expect.objectContaining({
      runnerChatId: CHAT,
      runnerProjectOrigin: ORIGIN,
    }));
    expect((await send("PUT", `/cloud/launches/${LAUNCH}/stages`, { state: "done" })).status).toBe(200);
    const reused = await send("POST", "/cloud/launches", {
      launchId: OTHER_LAUNCH,
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "medium",
    });
    expect(reused.status).toBe(200);
    expect(await reused.json()).toEqual(expect.objectContaining({ kind: "runner", instanceId: "runner000001", state: "done" }));
    expect(creates).toHaveLength(1);
  });

  it("strips client-forged runner metadata on POST /cloud/instances and cleans up runner rows on instance delete", async () => {
    const { db, send } = await setupRunnerHarness();
    const forged = await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_runner_chat_id: "forged-chat", ade_runner_project_origin: ORIGIN },
    });
    expect(forged.status).toBe(201);
    const forgedBody = await forged.json() as { id: string };
    expect((await db.DB.prepare("select 1 from cloud_chat_runners where instance_id = ?").bind(forgedBody.id).all()).results).toEqual([]);

    const made = await send("POST", "/cloud/launches", { launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, os: "linux", sizeId: "small", projectOrigin: ORIGIN });
    expect(made.status).toBe(201);
    const madeId = ((await made.json()) as { instanceId: string }).instanceId;
    expect((await db.DB.prepare("select chat_id, project_origin from cloud_chat_runners where instance_id = ?").bind(madeId).all()).results).toEqual([{ chat_id: CHAT, project_origin: ORIGIN }]);
    expect((await send("DELETE", `/cloud/instances/${madeId}`, { reason: "user" })).status).toBe(200);
    // Soft-delete scrubs project_origin and stops future launches from reusing the deleted runner.
    expect((await db.DB.prepare("select project_origin from cloud_chat_runners where instance_id = ?").bind(madeId).all()).results).toEqual([{ project_origin: null }]);
    const fresh = await send("POST", "/cloud/launches", { launchId: OTHER_LAUNCH, kind: "runner", chatSessionId: CHAT, os: "linux", sizeId: "small" });
    expect(fresh.status).toBe(201);
    expect(((await fresh.json()) as { instanceId: string }).instanceId).not.toBe(madeId);
  });

  it("counts Pricing v3 message ad proofs from the borrowing local chat against its runner", async () => {
    const { db, env, send } = await setupRunnerHarness();
    expect((await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "medium",
      name: "DAEX Cloud",
    })).status).toBe(201);
    await env.DB.prepare(
      "insert into cloud_sponsored_consent (user_id, consent, email_hash, decided_at, notice_seen_at) values (?, 'granted', ?, ?, ?)",
    ).bind(OWNER, "e".repeat(64), NOW - DAY, NOW - DAY).run();
    const sent = await send("POST", "/cloud/sponsored/sent", {
      chatId: CHAT,
      messageId: "m-runner-1",
      instanceId: "runner000001",
    }, { country: "US", regionCode: "TX", asn: 7922 });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual(expect.objectContaining({ counted: true }));
    expect((await db.DB.prepare("select chat_id, instance_id from cloud_ad_proofs where turn_id = 'msg:m-runner-1'").all()).results).toEqual([
      { chat_id: CHAT, instance_id: "runner000001" },
    ]);

    // Once the runner goes to sleep, local-chat messages MUST NOT count as ad proofs or share text with Gravity.
    await db.DB.prepare("update cloud_computers set status = 'sleeping' where instance_id = 'runner000001'").run();
    const asleepSent = await send("POST", "/cloud/sponsored/sent", {
      chatId: CHAT,
      messageId: "m-runner-asleep",
      instanceId: "runner000001",
    }, { country: "US", regionCode: "TX", asn: 7922 });
    expect(asleepSent.status).toBe(200);
    expect(await asleepSent.json()).toEqual(expect.objectContaining({ counted: false, reason: "not_cloud" }));

    // One ad, one computer: awake again, but its chat now runs on a cloud computer of its own. The borrowed
    // one is at full price, whichever computer the app names.
    await db.DB.prepare("update cloud_computers set status = 'running' where instance_id = 'runner000001'").run();
    const own = await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-own", ade_lane_id: "lane-own" },
    });
    const ownId = ((await own.json()) as { id: string }).id;
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-own', ?, ?, 'lane-own', 'chats/u/own', ?)
    `).bind(OWNER, CHAT, ownId, NOW).run();
    const sendFor = async (path: string, body: Record<string, unknown>) =>
      await (await send("POST", path, body, { country: "US", regionCode: "TX", asn: 7922 })).json();
    expect(await sendFor("/cloud/sponsored/sent", { chatId: CHAT, messageId: "m-cloud-chat", instanceId: "runner000001" }))
      .toEqual(expect.objectContaining({ counted: false, reason: "not_cloud" }));
    expect(await sendFor("/cloud/sponsored/sent", { chatId: CHAT, messageId: "m-cloud-chat", instanceId: ownId }))
      .toEqual(expect.objectContaining({ counted: true }));
  });

  it("serializes concurrent launches for one chat to a single computer, excludes failed runners, defaults to small, and refuses undersized upgrades", async () => {
    const { db, creates, send } = await setupRunnerHarness();
    // Concurrent launches for the same (chat, linux) must produce strictly one VM.
    const [first, second] = await Promise.all([
      send("POST", "/cloud/launches", { launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, os: "linux" }),
      send("POST", "/cloud/launches", { launchId: OTHER_LAUNCH, kind: "runner", chatSessionId: CHAT, os: "linux" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(creates).toHaveLength(1);
    // Omitted sizeId defaults to Small (2 CPU / 4 GB), never silently Medium.
    expect(creates[0]).toEqual(expect.objectContaining({
      resources: expect.objectContaining({ cpu: 2, memory: 4 }),
    }));
    const firstJson = await first.json() as { launchId: string; instanceId: string | null };
    const secondJson = await second.json() as { launchId: string; instanceId: string | null };
    expect(secondJson.launchId).toBe(firstJson.launchId);
    const settled = await (await send("GET", `/cloud/launches/${secondJson.launchId}`)).json() as { instanceId: string };
    // Either request may win; the other can answer before the computer has its id.
    expect(settled.instanceId).toBe(firstJson.instanceId ?? secondJson.instanceId);
    expect(settled.instanceId).toBeTruthy();

    // Active launches list must hide `kind: "runner"` so older clients never read it as a lane.
    const activeResp = await send("GET", "/cloud/launches?active=1");
    expect(activeResp.status).toBe(200);
    const active = await activeResp.json() as { launches: Array<Record<string, unknown>> };
    expect(active.launches).toEqual([]);

    // While a Small runner launch is still in flight (not yet 'done'), requesting a larger tier returns 409.
    const inFlightTooSmall = await send("POST", "/cloud/launches", {
      launchId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "large",
    });
    expect(inFlightTooSmall.status).toBe(409);
    expect(creates).toHaveLength(1);

    // Requesting a larger tier while a Small Linux runner exists returns 409 instead of creating a second VM.
    expect((await send("PUT", `/cloud/launches/${firstJson.launchId}/stages`, { state: "done" })).status).toBe(200);
    const tooSmall = await send("POST", "/cloud/launches", {
      launchId: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "large",
    });
    expect(tooSmall.status).toBe(409);
    expect(creates).toHaveLength(1);

    // A failed runner is excluded from reuse so the chat can boot a replacement.
    await db.DB.prepare("update cloud_computers set status = 'failed' where instance_id = ?").bind(settled.instanceId).run();
    const replaced = await send("POST", "/cloud/launches", {
      launchId: "8b9c0d1e-2f3a-4b4c-8d5e-6f7a8b9c0d1e",
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "medium",
    });
    expect(replaced.status).toBe(201);
    const replacement = ((await replaced.json()) as { instanceId: string }).instanceId;
    expect(replacement).not.toBe(settled.instanceId);
    expect(creates).toHaveLength(2);

    // So is one whose launch failed or was cancelled before it joined: it still runs, but the sweep deletes it.
    let left = replacement;
    for (const [state, launchId, made] of [["failed", "9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f", 3], ["cancelled", "0d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a", 4]] as const) {
      await db.DB.prepare("update cloud_launches set state = ? where instance_id = ?").bind(state, left).run();
      const again = await send("POST", "/cloud/launches", { launchId, kind: "runner", chatSessionId: CHAT, os: "linux", sizeId: "medium" });
      expect(again.status).toBe(201);
      expect(creates).toHaveLength(made);
      left = ((await again.json()) as { instanceId: string }).instanceId;
    }
  });

  it("deletes a cloud lane's chat's borrowed Mac (saved copy, unsaved launch session_id, and in-flight runner launch) without blocking the delete response", async () => {
    const { db, env, deletes, saves, send } = await setupRunnerHarness({ macEnabled: true });

    // Create a Linux cloud lane computer with a saved chat and an unsaved launch chat.
    const laneRes = await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-lane-1", ade_lane_id: "lane-1", ade_lane_name: "Feature" },
    });
    expect(laneRes.status).toBe(201);
    const laneId = ((await laneRes.json()) as { id: string }).id;

    // Saved chat on the lane computer.
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-lane-1', 'cloud-chat-saved', ?, 'lane-1', 'chats/u/1', ?)
    `).bind(OWNER, laneId, NOW).run();
    // Unsaved chat linked only by its lane launch's session_id.
    await db.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, instance_id, session_id, created_at, updated_at, expires_at)
      values ('11111111-1111-4111-8111-111111111111', ?, 'done', 'chat', ?, 'cloud-chat-unsaved', ?, ?, ?)
    `).bind(OWNER, laneId, NOW, NOW, NOW + DAY).run();
    // Another chat with an in-flight runner launch (still making, no computer yet).
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-lane-1', 'cloud-chat-inflight', ?, 'lane-1', 'chats/u/2', ?)
    `).bind(OWNER, laneId, NOW).run();
    await db.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, runner_chat_id, created_at, updated_at, expires_at)
      values ('22222222-2222-4222-8222-222222222222', ?, 'making', 'runner', 'cloud-chat-inflight', ?, ?, ?)
    `).bind(OWNER, NOW, NOW, NOW + DAY).run();

    // Start a real borrowed Mac for `cloud-chat-saved` and a borrowed Linux runner for `cloud-chat-unsaved`.
    const macLaunch = await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: "cloud-chat-saved",
      os: "mac",
      name: "DAEX Cloud Mac",
    });
    expect(macLaunch.status).toBe(201);
    const macId = ((await macLaunch.json()) as { instanceId: string }).instanceId;

    const unsavedRunnerLaunch = await send("POST", "/cloud/launches", {
      launchId: OTHER_LAUNCH,
      kind: "runner",
      chatSessionId: "cloud-chat-unsaved",
      os: "linux",
      sizeId: "small",
    });
    expect(unsavedRunnerLaunch.status).toBe(201);
    const unsavedRunnerId = ((await unsavedRunnerLaunch.json()) as { instanceId: string }).instanceId;

    await db.DB.prepare("update cloud_launches set state = 'done' where launch_id = ?").bind(OTHER_LAUNCH).run();

    // Delete the lane's Linux computer with a waitUntil hook: the delete responds immediately,
    // and what its chats borrowed waits for its own save.
    const background: Promise<unknown>[] = [];
    const deleted = await send("DELETE", `/cloud/instances/${laneId}`, { reason: "user", withoutCopy: true }, undefined, {
      waitUntil: (promise) => { background.push(promise); },
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect(background.length).toBeGreaterThan(0);

    // Before waitUntil settles, the in-flight runner launch is already cancelled.
    const inflightRow = await db.DB.prepare("select state from cloud_launches where launch_id = '22222222-2222-4222-8222-222222222222'")
      .first<{ state: string }>();
    expect(inflightRow?.state).toBe("cancelled");

    await Promise.all(background);
    // The minute cron does the rest: what is on one that worked is saved first. The other one never started.
    expect(deletes).toEqual([laneId]);
    await saveReleased(env);
    expect(saves).toEqual([unsavedRunnerId]);

    const macRow = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(macId).first<{ deleted_at: number | null }>();
    const unsavedRow = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(unsavedRunnerId).first<{ deleted_at: number | null }>();
    expect(macRow?.deleted_at).not.toBeNull();
    expect(unsavedRow?.deleted_at).not.toBeNull();
    expect(deletes).toContain(unsavedRunnerId);
    expect(deletes.some((entry) => entry.includes(macId))).toBe(true);
    // Its stop is written at the time it stopped: a computer that owes its delete holds its meter a year ahead. (A Mac is charged by the whole minute, so its last one can end after midnight.)
    expect(await db.DB.prepare(`
      select status_changed_at <= ?2 as changed, (select max(created_at) from cloud_power_log where instance_id = ?1) <= ?2 as logged,
        (select count(*) from cloud_computer_days where instance_id = ?1 and day > ?3) as later_days
      from cloud_computers where instance_id = ?1
    `).bind(macId, Date.now(), new Date(Date.now() + 60_000).toISOString().slice(0, 10)).first()).toEqual({ changed: 1, logged: 1, later_days: 0 });
  });

  it.each([false, true])("releases shared runners with a deleted lane even without a saved chat (kept first: %s)", async (keepFirst) => {
    const { db, env, send } = await setupRunnerHarness({ macEnabled: true });
    Object.assign(env, { CLOUD_CHATS: memoryBucket() });
    const laneId = "shared-owner";
    const parent = await send("POST", "/cloud/instances", {
      type: "default", resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-parent", ade_lane_id: laneId, ade_lane_name: "Shared" },
    });
    expect(parent.status).toBe(201);
    const parentId = (await parent.json() as { id: string }).id;
    const launched = await send("POST", "/cloud/launches", {
      launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, runnerLaneId: laneId, os: "mac",
    });
    expect(launched.status).toBe(201);
    const id = (await launched.json() as { instanceId: string }).instanceId;
    const pending = () => db.DB.prepare("select lane_id from cloud_delete_asks where instance_id = ?").bind(id).first();
    const choice = keepFirst ? { keepLane: { branchRef: "main" } } : { reason: "user", withoutCopy: true };
    const background: Promise<unknown>[] = [];
    expect((await send("DELETE", `/cloud/instances/${parentId}`, choice, undefined, {
      waitUntil: (task) => { background.push(task); },
    })).status).toBe(200);
    await Promise.all(background);
    if (keepFirst) {
      expect(await pending()).toBeNull();
      expect((await send("DELETE", `/cloud/lanes/without-computer/${laneId}`)).status).toBe(200);
    }
    expect(await pending()).toEqual({ lane_id: laneId });
    expect((await send("POST", "/cloud/runner-lane", { laneId, state: "restored" })).status).toBe(200);
    expect(await pending()).toBeNull();
  });

  it("keeps borrowed Macs untouched on keepLane, keepChats, and move deletes, until the kept chats are deleted for good", async () => {
    const { db, env, send } = await setupRunnerHarness({ macEnabled: true });

    const makeLaneWithMac = async (suffix: string, launchId: string) => {
      const laneRes = await send("POST", "/cloud/instances", {
        type: "default",
        resources: { cpu: 2, memory: 4 },
        metadata: { ade_machine_key: `mk-${suffix}`, ade_lane_id: `lane-${suffix}`, ade_lane_name: suffix },
      });
      expect(laneRes.status).toBe(201);
      const laneId = ((await laneRes.json()) as { id: string }).id;
      await db.DB.prepare(`
        insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `).bind(OWNER, `mk-${suffix}`, `chat-${suffix}`, laneId, `lane-${suffix}`, `chats/u/${suffix}`, NOW).run();
      const macRes = await send("POST", "/cloud/launches", {
        launchId,
        kind: "runner",
        chatSessionId: `chat-${suffix}`,
        os: "mac",
      });
      expect(macRes.status).toBe(201);
      const macId = ((await macRes.json()) as { instanceId: string }).instanceId;
      return { laneId, macId };
    };

    const a = await makeLaneWithMac("keep-lane", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    const b = await makeLaneWithMac("moved", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    const c = await makeLaneWithMac("keep-chats", "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    const restored = await makeLaneWithMac("restored", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
    const cli = await makeLaneWithMac("cli", "ffffffff-ffff-4fff-8fff-ffffffffffff");

    expect((await send("DELETE", `/cloud/instances/${a.laneId}`, { keepLane: { branchRef: "main" } })).status).toBe(200);
    for (const { laneId } of [c, restored, cli]) {
      expect((await send("DELETE", `/cloud/instances/${laneId}`, { reason: "user", withoutCopy: true, keepChats: true })).status).toBe(200);
    }
    // Past the limit on new computers in one hour.
    await db.DB.prepare("update cloud_computers set created_at = created_at - ?").bind(DAY).run();
    // A size change: the lane goes to a new computer, then the old one goes.
    const movedTo = await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 4, memory: 8 },
      moveFromInstanceId: b.laneId,
      metadata: { ade_machine_key: "mk-moved-to" },
    });
    expect(movedTo.status).toBe(201);
    const movedToId = ((await movedTo.json()) as { id: string }).id;
    // While it runs, the new computer has none of the chats: one deleted on the old computer gives back what it borrowed.
    await db.DB.prepare("insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, r2_key, updated_at) values (?, 'mk-moved', 'chat-at-rest', ?, 'chats/u/at-rest', ?)")
      .bind(OWNER, b.laneId, NOW).run();
    const atRest = await send("POST", "/cloud/launches", { launchId: OTHER_LAUNCH, kind: "runner", chatSessionId: "chat-at-rest", os: "mac" });
    const atRestMacId = ((await atRest.json()) as { instanceId: string }).instanceId;
    expect((await send("POST", "/cloud/chats/mk-moved/edits", { sessionIds: ["chat-at-rest"], edit: { deleted: true } })).status).toBe(200);
    expect((await send("DELETE", `/cloud/instances/${b.laneId}`, { reason: "moved" })).status).toBe(200);
    // The move is over (`moveEndedStatement`).
    await db.DB.prepare("update cloud_computers set moving_from = null where instance_id = ?").bind(movedToId).run();

    const isGone = async (macId: string) => {
      await saveReleased(env);
      const row = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(macId).first<{ deleted_at: number | null }>();
      return row!.deleted_at != null;
    };
    for (const { macId } of [a, b, c, restored, cli]) expect(await isGone(macId)).toBe(false);
    expect(await isGone(atRestMacId)).toBe(true);

    Object.assign(env, { CLOUD_CHATS: memoryBucket() });
    // The kept lane's chat went home to the person's own machine, another was restored under a later computer's key (gone too), one is a CLI.
    await db.DB.batch([
      db.DB.prepare("update cloud_chat_copies set machine_key = 'mk-own-laptop', instance_id = null, forked_from_machine_key = 'mk-keep-lane', forked_from_chat_id = chat_id where chat_id = 'chat-keep-lane'"),
      db.DB.prepare("update cloud_chat_copies set machine_key = 'mk-keep-chats', instance_id = ?, forked_from_machine_key = 'mk-restored', forked_from_chat_id = chat_id where chat_id = 'chat-restored'").bind(c.laneId),
      db.DB.prepare("delete from cloud_chat_copies where chat_id = 'chat-cli'"),
      db.DB.prepare(`
        insert into cloud_session_copies (user_id, machine_key, session_id, instance_id, lane_id, kind, r2_key, updated_at)
        values (?, 'mk-cli', 'chat-cli', ?, 'lane-cli', 'cli', 'sessions/u/cli', ?)
      `).bind(OWNER, cli.laneId, NOW),
    ]);
    // The first lane's row stands in for a lane's next computer.
    const nextComputer = (laneId: string, deletedAt: number | null) => db.DB.prepare("update cloud_computers set lane_id = ?, machine_key = ?, deleted_at = ? where instance_id = ?")
      .bind(laneId, `mk-next-${laneId}`, deletedAt, a.laneId).run();
    // The CLI's lane came back on a new computer, which has its chats only: the CLI ended with the old one.
    await nextComputer("lane-cli", null);
    for (const path of ["chats/mk-own-laptop/chat-keep-lane", "chats/mk-restored/chat-restored", "sessions/mk-cli/chat-cli"]) {
      expect((await send("DELETE", `/cloud/${path}?ended=1`)).status).toBe(200);
    }
    // The list says on which of the cloud computers each borrowing chat lives: the moved one on the new one, the one at home on none.
    const listed = ((await (await send("GET", "/cloud/instances")).json()) as { data: Array<{ id: string; runnerChatInstanceIds?: string[] }> }).data;
    expect([b, a].map(({ macId }) => listed.find((row) => row.id === macId)?.runnerChatInstanceIds)).toEqual([[movedToId], []]);
    // The chat at home still uses its Mac: only its saved copy went.
    expect(await isGone(a.macId)).toBe(false);
    expect(await isGone(restored.macId)).toBe(true);
    expect(await isGone(cli.macId)).toBe(true);
    // The size change's new computer has saved nothing yet: a chat or CLI whose old copy is deleted meanwhile still
    // runs there, in a lane or in none.
    const saveCli = (laneId: string | null) => db.DB.prepare(`
      insert into cloud_session_copies (user_id, machine_key, session_id, instance_id, lane_id, kind, r2_key, updated_at)
      values (?, 'mk-moved', 'chat-moved', ?, ?, 'cli', 'sessions/u/moved', ?)
    `).bind(OWNER, b.laneId, laneId, NOW).run();
    // A move clears the old computer's copies: its chats go on elsewhere. "Delete lane" on what is left ends them.
    expect((await send("DELETE", "/cloud/chats/mk-moved/chat-moved")).status).toBe(200);
    expect((await send("DELETE", "/cloud/chats/mk-keep-chats/lanes/lane-keep-chats?ended=1")).status).toBe(200);
    expect(await isGone(c.macId)).toBe(true);
    for (const laneId of ["lane-moved", null]) {
      await saveCli(laneId);
      expect((await send("DELETE", "/cloud/sessions/mk-moved/chat-moved?ended=1")).status).toBe(200);
      expect(await isGone(b.macId)).toBe(false);
    }
    // The new computer was freed and the lane came back on a third one, with its chats only: the CLI ended.
    await db.DB.prepare("update cloud_computers set deleted_at = ? where instance_id = ?").bind(NOW, movedToId).run();
    await nextComputer("lane-moved", null);
    await saveCli("lane-moved");
    expect((await send("DELETE", "/cloud/sessions/mk-moved/chat-moved?ended=1")).status).toBe(200);
    expect(await isGone(b.macId)).toBe(true);

    // The size change's new computer is deleted: a chat whose copy still names the old one ends with it.
    await db.DB.batch([
      db.DB.prepare("update cloud_computers set deleted_at = null where instance_id = ?").bind(movedToId),
      db.DB.prepare(`
        insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, r2_key, updated_at)
        values (?, 'mk-moved', 'chat-keep-lane', ?, 'chats/u/keep-lane', ?)
      `).bind(OWNER, b.laneId, NOW),
    ]);
    expect(await isGone(a.macId)).toBe(false);
    expect((await send("DELETE", `/cloud/instances/${movedToId}`, { reason: "user", withoutCopy: true })).status).toBe(200);
    expect(await isGone(a.macId)).toBe(true);
  });

  it("never touches another account's runner or a borrowed Mac whose chat lives on another live computer or on the person's own machine", async () => {
    const { db, env, send } = await setupRunnerHarness({ macEnabled: true });

    const otherUser = "user_other_account";
    await applyCloudPlanChange(env, otherUser, { plan: "paid", paidPlan: "pro", periodStart: NOW, periodEnd: NOW + 30 * DAY }, NOW);
    const otherToken = await mintToken({ sub: otherUser });

    // Create two live lane computers for OWNER.
    const lane1Id = ((await (await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-lane-a", ade_lane_id: "lane-a" },
    })).json()) as { id: string }).id;
    const lane2Id = ((await (await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-lane-b", ade_lane_id: "lane-b" },
    })).json()) as { id: string }).id;

    // 1) Chat living on BOTH lane1 and live lane2.
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-lane-a', 'shared-live-chat', ?, 'lane-a', 'chats/u/s1', ?),
             (?, 'mk-lane-b', 'shared-live-chat', ?, 'lane-b', 'chats/u/s2', ?)
    `).bind(OWNER, lane1Id, NOW, OWNER, lane2Id, NOW).run();
    const sharedMacId = ((await (await send("POST", "/cloud/launches", {
      launchId: "11111111-2222-4333-8444-555555555555",
      kind: "runner",
      chatSessionId: "shared-live-chat",
      os: "mac",
    })).json()) as { instanceId: string }).instanceId;

    // 2) Chat moved to the person's own machine (`instance_id = null` on a non-cloud machine_key), still referenced by lane1's launch.
    await db.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, instance_id, session_id, created_at, updated_at, expires_at)
      values ('22222222-3333-4444-8555-666666666666', ?, 'done', 'chat', ?, 'moved-local-chat', ?, ?, ?)
    `).bind(OWNER, lane1Id, NOW, NOW, NOW + DAY).run();
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-persons-laptop', 'moved-local-chat', null, 'lane-a', 'chats/u/ml', ?)
    `).bind(OWNER, NOW).run();
    const movedLocalMacId = ((await (await send("POST", "/cloud/launches", {
      launchId: "33333333-4444-4555-8666-777777777777",
      kind: "runner",
      chatSessionId: "moved-local-chat",
      os: "mac",
    })).json()) as { instanceId: string }).instanceId;

    // 3) Chat solely on lane1, while another account has a runner for the exact same chat_id.
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-lane-a', 'same-id-chat', ?, 'lane-a', 'chats/u/same', ?)
    `).bind(OWNER, lane1Id, NOW).run();
    const otherAccountMacId = ((await (await send("POST", "/cloud/launches", {
      launchId: "44444444-5555-4666-8777-888888888888",
      kind: "runner",
      chatSessionId: "same-id-chat",
      os: "mac",
    }, undefined, { token: otherToken })).json()) as { instanceId: string }).instanceId;

    expect((await send("DELETE", `/cloud/instances/${lane1Id}`, { reason: "user", withoutCopy: true })).status).toBe(200);

    for (const [id, user] of [[sharedMacId, OWNER], [movedLocalMacId, OWNER], [otherAccountMacId, otherUser]] as const) {
      const row = await db.DB.prepare("select deleted_at, mac_delete_after_save_at from cloud_computers where instance_id = ? and user_id = ?")
        .bind(id, user).first<{ deleted_at: number | null; mac_delete_after_save_at: number | null }>();
      expect(row).toEqual({ deleted_at: null, mac_delete_after_save_at: null });
    }
  });

  it("retries a refused borrowed runner delete via deleteOwedComputers and transitions a saving Mac through delete-after-save", async () => {
    const { db, env, refuseDelete, macDriveSaving, stops, send } = await setupRunnerHarness({ macEnabled: true });
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);

    const laneId = ((await (await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-retry-lane", ade_lane_id: "lane-retry" },
    })).json()) as { id: string }).id;
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-retry-lane', 'chat-retry', ?, 'lane-retry', 'chats/u/r', ?)
    `).bind(OWNER, laneId, NOW).run();

    // Borrow BOTH a Linux runner (will get 500 refusal) and a Mac runner (will get drive_saving).
    const linuxRunnerId = ((await (await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: "chat-retry",
      os: "linux",
      sizeId: "small",
    })).json()) as { instanceId: string }).instanceId;
    const macRunnerId = ((await (await send("POST", "/cloud/launches", {
      launchId: OTHER_LAUNCH,
      kind: "runner",
      chatSessionId: "chat-retry",
      os: "mac",
    })).json()) as { instanceId: string }).instanceId;

    const macLabel = (await db.DB.prepare("select mac_label from cloud_computers where instance_id = ?")
      .bind(macRunnerId).first<{ mac_label: string }>())!.mac_label;
    refuseDelete.add(linuxRunnerId);
    macDriveSaving.add(macLabel);

    // Deleting the lane MUST still succeed (200) even though both borrowed computers refused deletion.
    const delRes = await send("DELETE", `/cloud/instances/${laneId}`, { reason: "user", withoutCopy: true });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });
    await saveReleased(env);

    // The Linux runner waits for its delete, stopped so it stops billing.
    const linuxAfter = await db.DB.prepare("select deleted_at, mac_delete_after_save_at from cloud_computers where instance_id = ?")
      .bind(linuxRunnerId).first<{ deleted_at: number | null; mac_delete_after_save_at: number | null }>();
    expect(linuxAfter?.deleted_at).toBeNull();
    expect(linuxAfter?.mac_delete_after_save_at).not.toBeNull();
    expect(stops).toContain(linuxRunnerId);

    // The Mac runner waits for its drive to save.
    const macAfter = await db.DB.prepare("select deleted_at, mac_delete_after_save_at from cloud_computers where instance_id = ?")
      .bind(macRunnerId).first<{ deleted_at: number | null; mac_delete_after_save_at: number | null }>();
    expect(macAfter?.deleted_at).toBeNull();
    expect(macAfter?.mac_delete_after_save_at).not.toBeNull();

    // Both are already hidden from GET /cloud/instances.
    const listed = await (await send("GET", "/cloud/instances")).json() as { data: Array<{ id: string }> };
    expect(listed.data.map((row) => row.id)).toEqual([]);

    // Next cron tick retries both and finishes deleting them once the providers accept.
    refuseDelete.delete(linuxRunnerId);
    macDriveSaving.delete(macLabel);
    await failUnjoinedLaunches(env, { provider: createComputerProvider(env), now: NOW + 60_000 });

    const linuxFinal = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(linuxRunnerId).first<{ deleted_at: number | null }>();
    const macFinal = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(macRunnerId).first<{ deleted_at: number | null }>();
    expect(linuxFinal?.deleted_at).not.toBeNull();
    expect(macFinal?.deleted_at).not.toBeNull();

    // A local chat's borrowed computer, deleted by itself from the person's own machine, is as sure to go: the provider
    // refuses, yet it is gone for the person, charges nothing from there, and a later sweep deletes it and what it saved.
    const HOUR = 60 * 60_000;
    const localId = ((await (await send("POST", "/cloud/launches", {
      launchId: "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
      kind: "runner",
      chatSessionId: CHAT,
      os: "linux",
      sizeId: "medium",
    })).json()) as { instanceId: string }).instanceId;
    await db.DB.prepare("update cloud_computers set machine_key = 'mk-borrowed' where instance_id = ?").bind(localId).run();
    await db.DB.prepare("insert into cloud_mention_snapshots (user_id, machine_key, project_key, instance_id, sealed, saved_at, updated_at) values (?, 'mk-borrowed', 'p', ?, 'x', ?, ?)")
      .bind(OWNER, localId, NOW, NOW).run();
    refuseDelete.add(localId);
    const used = async () => (await db.DB.prepare("select used_milli from cloud_accounts where user_id = ?").bind(OWNER).first<{ used_milli: number }>())!.used_milli;
    const usedBefore = await used();
    clock.mockReturnValue(NOW + HOUR);
    const refused = await send("DELETE", `/cloud/instances/${localId}`, { who: "MacBook", reason: "user" });
    expect([refused.status, await refused.json()]).toEqual([200, { deleted: true }]);
    expect((await send("GET", `/cloud/instances/${localId}`)).status).toBe(404);
    const charged = await used();
    expect(charged).toBeGreaterThan(usedBefore);
    for (const hours of [2, 3]) {
      if (hours === 3) refuseDelete.delete(localId);
      clock.mockReturnValue(NOW + hours * HOUR);
      await failUnjoinedLaunches(env, { provider: createComputerProvider(env), now: NOW + hours * HOUR });
    }
    expect(await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(localId).first()).toEqual({ deleted_at: NOW + 3 * HOUR });
    expect(await used()).toBe(charged);
    expect((await db.DB.prepare("select who, reason from cloud_delete_log where instance_id = ?").bind(localId).all()).results).toEqual([{ who: "MacBook", reason: "user" }]);
    expect((await db.DB.prepare("select 1 from cloud_mention_snapshots where machine_key = 'mk-borrowed'").all()).results).toEqual([]);
  });

  it.each(["deleted by the person", "of a failed launch"])("a borrowed computer %s while it starts charges nothing, and goes once its provider lets it", async (how) => {
    const { db, env, instances, refuseDelete, stops, send } = await setupRunnerHarness();
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const id = ((await (await send("POST", "/cloud/launches", {
      launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, os: "linux", sizeId: "medium",
    })).json()) as { instanceId: string }).instanceId;
    await db.DB.prepare("update cloud_computers set status = 'starting', awake_since = null where instance_id = ?").bind(id).run();
    const inst = instances.get(id) as unknown as { status: string };
    refuseDelete.add(id);
    const tick = async (at: number) => {
      clock.mockReturnValue(at);
      await runCloudMinuteCron(env, { now: at, provider: createComputerProvider(env)! });
      await failUnjoinedLaunches(env, { provider: createComputerProvider(env), now: at });
    };
    const row = async () => await db.DB.prepare("select deleted_at, mac_delete_after_save_at as marked_at from cloud_computers where instance_id = ?")
      .bind(id).first<{ deleted_at: number | null; marked_at: number | null }>();

    if (how === "of a failed launch") {
      await db.DB.prepare("update cloud_launches set state = 'failed' where launch_id = ?").bind(LAUNCH).run();
      await failUnjoinedLaunches(env, { provider: createComputerProvider(env), now: NOW });
    } else {
      expect((await send("DELETE", `/cloud/instances/${id}`, { reason: "user" })).status).toBe(200);
    }
    expect((await row())?.marked_at).toBe(NOW);
    expect(stops).toContain(id);

    // It comes up all the same, and rests again before the sweep looks: the minute job closes that stretch.
    for (const [status, minutes] of [["running", 1], ["stopped", 30]] as const) {
      inst.status = status;
      clock.mockReturnValue(NOW + minutes * 60_000);
      await runCloudMinuteCron(env, { now: NOW + minutes * 60_000, provider: createComputerProvider(env)! });
    }
    // Then it runs for half an hour.
    for (const minutes of [31, 32, 60]) {
      inst.status = "running";
      await tick(NOW + minutes * 60_000);
      expect(await row()).toEqual({ deleted_at: null, marked_at: NOW });
    }
    refuseDelete.delete(id);
    await tick(NOW + 61 * 60_000);
    expect((await row())?.deleted_at).toBe(NOW + 61 * 60_000);
    expect(await db.DB.prepare("select used_milli from cloud_accounts where user_id = ?").bind(OWNER).first()).toEqual({ used_milli: 0 });
  });

  it.each(["of an earlier computer of a deleted scout", "deleted before its computer was freed"])("gives back what a chat %s borrowed before its saved copy goes", async (which) => {
    const { db, env, send } = await setupRunnerHarness();
    const make = async (key: string) => ((await (await send("POST", "/cloud/instances", {
      type: "default", resources: { cpu: 2, memory: 4 }, metadata: { ade_machine_key: key },
    })).json()) as { id: string }).id;
    const earlier = await make("mk-earlier");
    const borrowed = ((await (await send("POST", "/cloud/launches", {
      launchId: LAUNCH, kind: "runner", chatSessionId: "gone-chat", os: "linux", sizeId: "small",
    })).json()) as { instanceId: string }).instanceId;
    await db.DB.prepare("insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, r2_key, updated_at) values (?, 'mk-earlier', 'gone-chat', ?, 'chats/u/gone', ?)")
      .bind(OWNER, earlier, NOW).run();
    const at = Date.now();
    await db.DB.prepare("update cloud_computers set deleted_at = ?, status = 'deleted', awake_since = null where instance_id = ?").bind(at - 3 * DAY, earlier).run();

    Object.assign(env, { CLOUD_CHATS: memoryBucket() });
    if (which === "deleted before its computer was freed") {
      // While what it borrowed can't be read, a delete says so: an app reads "nothing deleted" as "already gone".
      const prepare = db.DB.prepare.bind(db.DB);
      // One chat of two is enough: the other one is deleted.
      await db.DB.prepare("insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, r2_key, updated_at) values (?, 'mk-earlier', 'other-chat', ?, 'chats/u/other', ?)")
        .bind(OWNER, earlier, NOW).run();
      let busy = true;
      const failing = vi.spyOn(db.DB, "prepare").mockImplementation((sql: string) => {
        if (busy && sql.includes("from cloud_chat_runners r")) {
          busy = false;
          throw new Error("database busy");
        }
        return prepare(sql);
      });
      expect((await send("POST", "/cloud/chats/mk-earlier/edits", { sessionIds: ["gone-chat", "other-chat"], edit: { deleted: true, permanent: true } })).status).toBe(503);
      failing.mockRestore();
      expect((await db.DB.prepare("select chat_id from cloud_chat_copies").all()).results).toEqual([{ chat_id: "gone-chat" }]);
      await db.DB.prepare("insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, updated_at) values (?, 'mk-earlier', 'gone-chat', ?, ?)")
        .bind(OWNER, at - 4 * DAY, at - 4 * DAY).run();
      await runCloudMinuteCron(env, { now: at, provider: createComputerProvider(env)! });
    } else {
      const now = await make("mk-now");
      for (const id of [earlier, now]) {
        await db.DB.prepare("insert or replace into cloud_bot_computers (instance_id, user_id, bot_id, launched, created_at) values (?, ?, 'bot-1', 1, ?)").bind(id, OWNER, at).run();
      }
      expect((await send("DELETE", `/cloud/instances/${now}`, { reason: "bot_deleted" })).status).toBe(200);
    }
    expect((await db.DB.prepare("select 1 from cloud_chat_copies where chat_id = 'gone-chat'").all()).results).toEqual([]);
    await saveReleased(env);
    expect(await db.DB.prepare("select coalesce(deleted_at, mac_delete_after_save_at) is not null as gone from cloud_computers where instance_id = ?").bind(borrowed).first()).toEqual({ gone: 1 });
  });

  it("deletes a sleeping cloud chat's borrowed Mac via session edits while protecting a local chat's runner", async () => {
    const { db, env, send } = await setupRunnerHarness({ macEnabled: true });

    const laneId = ((await (await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_machine_key: "mk-sleep", ade_lane_id: "lane-sleep" },
    })).json()) as { id: string }).id;
    await db.DB.prepare("update cloud_computers set status = 'sleeping', awake_since = null where instance_id = ?").bind(laneId).run();
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-sleep', 'sleep-chat', ?, 'lane-sleep', 'chats/u/sleep', ?)
    `).bind(OWNER, laneId, NOW).run();

    // Borrow a Mac for `sleep-chat` AND a Linux runner for a purely local chat not on any cloud computer.
    const sleepMacId = ((await (await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: "sleep-chat",
      os: "mac",
    })).json()) as { instanceId: string }).instanceId;
    const localRunnerId = ((await (await send("POST", "/cloud/launches", {
      launchId: OTHER_LAUNCH,
      kind: "runner",
      chatSessionId: "pure-local-chat",
      os: "linux",
      sizeId: "small",
    })).json()) as { instanceId: string }).instanceId;

    const deleteChats = () => send("POST", "/cloud/chats/mk-sleep/edits", { sessionIds: ["sleep-chat", "pure-local-chat"], edit: { deleted: true } });
    // Undone before the ask is written, or with an ask that is there all the same: the chat keeps what it borrowed.
    const DB = env.DB;
    env.DB = Object.assign(Object.create(DB) as D1Database, { prepare: (sql: string) => {
      if (sql.includes("insert into cloud_delete_asks")) db.exec("delete from cloud_session_edits");
      return DB.prepare(sql);
    } });
    expect((await deleteChats()).status).toBe(200);
    env.DB = DB;
    expect(await DB.prepare("select 1 from cloud_delete_asks").first()).toBeNull();
    db.exec("insert into cloud_delete_asks (instance_id, user_id, chat_id, next_at) values (?, ?, 'sleep-chat', 0)", sleepMacId, OWNER);
    await saveReleased(env);
    expect(await DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(sleepMacId).first()).toEqual({ deleted_at: null });

    // Deleting `sleep-chat` (and a bogus local chat id) while `mk-sleep` sleeps deletes `sleepMacId`
    // without touching `pure-local-chat`'s runner.
    expect((await deleteChats()).status).toBe(200);
    await saveReleased(env);

    const sleepMacRow = await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(sleepMacId).first<{ deleted_at: number | null }>();
    const localRunnerRow = await db.DB.prepare("select deleted_at, mac_delete_after_save_at from cloud_computers where instance_id = ?")
      .bind(localRunnerId).first<{ deleted_at: number | null; mac_delete_after_save_at: number | null }>();
    expect(sleepMacRow?.deleted_at).not.toBeNull();
    expect(localRunnerRow).toEqual({ deleted_at: null, mac_delete_after_save_at: null });
  });

  it("moves a borrowed computer with its chat to the new chat id, for its own account only", async () => {
    const { db, env, refuseDelete, send } = await setupRunnerHarness();
    const otherUser = "user_other_account";
    await applyCloudPlanChange(env, otherUser, { plan: "paid", paidPlan: "pro", periodStart: NOW, periodEnd: NOW + 30 * DAY }, NOW);
    const otherToken = await mintToken({ sub: otherUser });

    for (const chat of ["old-chat", "new-chat"]) {
      const laneId = ((await (await send("POST", "/cloud/instances", {
        type: "default",
        resources: { cpu: 2, memory: 4 },
        metadata: { ade_machine_key: `mk-${chat}`, ade_lane_id: `lane-${chat}` },
      })).json()) as { id: string }).id;
      await db.DB.prepare(`
        insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `).bind(OWNER, `mk-${chat}`, chat, laneId, `lane-${chat}`, `chats/u/${chat}`, NOW).run();
    }
    const borrowedId = ((await (await send("POST", "/cloud/launches", {
      launchId: LAUNCH,
      kind: "runner",
      chatSessionId: "old-chat",
      os: "linux",
      sizeId: "small",
    })).json()) as { instanceId: string }).instanceId;

    const move = async (token?: string) =>
      await (await send("POST", "/cloud/runner-chat", { fromChatId: "old-chat", toChatId: "new-chat" }, undefined, { token })).json();
    const deleteChat = async (chat: string) =>
      expect((await send("POST", `/cloud/chats/mk-${chat}/edits`, { sessionIds: [chat], edit: { deleted: true } })).status).toBe(200);
    const borrowed = async () => await db.DB.prepare("select deleted_at, mac_delete_after_save_at from cloud_computers where instance_id = ?")
      .bind(borrowedId).first<{ deleted_at: number | null; mac_delete_after_save_at: number | null }>();

    expect(await move(otherToken)).toEqual({ ok: true, moved: 0 });
    expect(await move()).toEqual({ ok: true, moved: 1 });
    expect(await move()).toEqual({ ok: true, moved: 0 });

    await deleteChat("old-chat");
    expect(await borrowed()).toEqual({ deleted_at: null, mac_delete_after_save_at: null });

    // Another chat takes it over before its save: it stays, and its launch goes on.
    const holder = async (chat: string) => await db.DB.prepare("update cloud_chat_runners set chat_id = ? where instance_id = ?").bind(chat, borrowedId).run();
    await deleteChat("new-chat");
    await holder("third-chat");
    await saveReleased(env);
    expect(await borrowed()).toEqual({ deleted_at: null, mac_delete_after_save_at: null });
    // Deleted itself, it goes whoever holds it now, also when the provider refuses the first try.
    refuseDelete.add(borrowedId);
    expect((await send("DELETE", `/cloud/instances/${borrowedId}`, { reason: "user" })).status).toBe(200);
    refuseDelete.delete(borrowedId);
    await failUnjoinedLaunches(env, { provider: createComputerProvider(env), now: Date.now() });
    expect((await borrowed())?.deleted_at).not.toBeNull();
  });

  it("owns a lane runner across its lane's chats, isolates it from chat moves, cleanup and legacy deletes, and fails closed on ads", async () => {
    const { db, env, creates, send } = await setupRunnerHarness();
    const LANE = "lane-shared";
    const OTHER_LANE = "lane-other";
    const CHAT_B = "local-chat-runner-2";
    const [first, second] = await Promise.all([
      send("POST", "/cloud/launches", { launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, runnerLaneId: LANE, os: "linux", sizeId: "medium", projectOrigin: ORIGIN, setupKey: "template-shared", name: "DAEX Cloud" }),
      send("POST", "/cloud/launches", { launchId: OTHER_LAUNCH, kind: "runner", chatSessionId: CHAT_B, runnerLaneId: LANE, os: "linux", sizeId: "medium", projectOrigin: ORIGIN, setupKey: "template-shared" }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(creates).toHaveLength(1);
    const firstJson = await first.json() as { launchId: string; instanceId: string | null };
    const secondJson = await second.json() as { launchId: string; instanceId: string | null };
    expect(secondJson.launchId).toBe(firstJson.launchId);
    const settled = await (await send("GET", `/cloud/launches/${secondJson.launchId}`)).json() as { launchId: string; instanceId: string; runner: Record<string, unknown> };
    const madeId = settled.instanceId;
    expect(madeId).toBeTruthy();
    expect(settled.runner).toEqual(expect.objectContaining({ runnerLaneId: LANE, setupKey: "template-shared" }));
    expect(creates[0]!.metadata).toEqual(expect.objectContaining({ ade_runner_project_origin: ORIGIN }));
    expect(creates[0]!.metadata).not.toHaveProperty("ade_runner_chat_id");

    const link = await db.DB.prepare("select chat_id, lane_id, generation, project_origin from cloud_chat_runners where instance_id = ?")
      .bind(madeId).first<{ chat_id: string; lane_id: string; generation: number; project_origin: string | null }>();
    expect([link?.chat_id === CHAT || link?.chat_id === CHAT_B, link?.lane_id, link?.generation, link?.project_origin])
      .toEqual([true, LANE, 1, ORIGIN]);
    expect(await db.DB.prepare("select runner_lane_id from cloud_launches where launch_id = ?").bind(settled.launchId).first())
      .toEqual({ runner_lane_id: LANE });

    // Another chat in the lane reuses the one runner; the response names the requesting chat, the link keeps its actor.
    const reused = await send("POST", "/cloud/launches", { launchId: "9d8c7b6a-5f4e-4d3c-9b2a-1c0d9e8f7a6b", kind: "runner", chatSessionId: CHAT_B, runnerLaneId: LANE, os: "linux", sizeId: "medium" });
    expect(reused.status).toBe(200);
    const reusedJson = await reused.json() as { instanceId: string; runner: Record<string, unknown> };
    expect(reusedJson.instanceId).toBe(madeId);
    expect(reusedJson.runner).toEqual(expect.objectContaining({ chatSessionId: CHAT_B, runnerLaneId: LANE, setupKey: "template-shared" }));
    expect(creates).toHaveLength(1);
    expect(await db.DB.prepare("select chat_id from cloud_chat_runners where instance_id = ?").bind(madeId).first())
      .toEqual({ chat_id: link!.chat_id });

    // Public projection never exposes the lane runner as a legacy chat's property.
    const listed = await (await send("GET", "/cloud/instances")).json() as { data: Array<Record<string, unknown>> };
    const row = listed.data.find((entry) => entry.id === madeId);
    expect(row).toEqual(expect.objectContaining({ runnerLaneId: LANE, runnerChatId: null, runnerGeneration: 1, runnerProjectOrigin: ORIGIN }));
    expect(row).not.toHaveProperty("runnerChatInstanceIds");

    // Replaying the launch id during a resize must not bypass the move fence.
    await db.DB.prepare("update cloud_computers set status = 'restarting' where instance_id = ?").bind(madeId).run();
    const replay = await send("POST", "/cloud/launches", { launchId: settled.launchId, kind: "runner", chatSessionId: CHAT, runnerLaneId: LANE, os: "linux" });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: "computer_busy" } });
    await db.DB.prepare("update cloud_computers set status = 'running' where instance_id = ?").bind(madeId).run();

    // A chat move leaves the lane row with its lane and actor; another lane and a legacy chat start separate runners.
    const actorChat = link!.chat_id;
    expect(await (await send("POST", "/cloud/runner-chat", { fromChatId: actorChat, toChatId: "actor-moved" })).json()).toEqual({ ok: true, moved: 0 });
    expect(await db.DB.prepare("select chat_id from cloud_chat_runners where instance_id = ?").bind(madeId).first()).toEqual({ chat_id: actorChat });
    expect((await send("POST", "/cloud/launches", { launchId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", kind: "runner", chatSessionId: actorChat, runnerLaneId: OTHER_LANE, os: "linux", sizeId: "medium" })).status).toBe(201);
    expect((await send("POST", "/cloud/launches", { launchId: "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e", kind: "runner", chatSessionId: "plain-chat-own", os: "linux", sizeId: "medium" })).status).toBe(201);
    expect(creates).toHaveLength(3);

    // Legacy automatic chat delete is refused; chat cleanup never asks for or cancels the shared runner.
    const legacy = await send("DELETE", `/cloud/instances/${madeId}`, { reason: "user", who: `chat ${actorChat}` });
    expect(legacy.status).toBe(409);
    expect((await legacy.json() as { error: { code: string } }).error.code).toBe("runner_shared_by_lane");
    Object.assign(env, { CLOUD_CHATS: memoryBucket() });
    await db.DB.prepare(`
      insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, lane_id, r2_key, updated_at)
      values (?, 'mk-lane-copy', ?, ?, ?, 'chats/u/lane', ?)
    `).bind(OWNER, actorChat, madeId, LANE, NOW).run();
    expect((await send("POST", "/cloud/chats/mk-lane-copy/edits", { sessionIds: [actorChat], edit: { deleted: true, permanent: true } })).status).toBe(200);
    expect((await db.DB.prepare("select instance_id from cloud_delete_asks").all()).results).toEqual([]);
    expect(await db.DB.prepare("select deleted_at from cloud_computers where instance_id = ?").bind(madeId).first()).toEqual({ deleted_at: null });
    expect((await db.DB.prepare("select state from cloud_launches where launch_id = ?").bind(settled.launchId).first<{ state: string }>())?.state).not.toBe("cancelled");

    // Ad attribution fails closed for a lane runner until membership is verified.
    await env.DB.prepare(
      "insert into cloud_sponsored_consent (user_id, consent, email_hash, decided_at, notice_seen_at) values (?, 'granted', ?, ?, ?)",
    ).bind(OWNER, "e".repeat(64), NOW - DAY, NOW - DAY).run();
    const sent = await send("POST", "/cloud/sponsored/sent", { chatId: actorChat, messageId: "m-lane-1", instanceId: madeId }, { country: "US", regionCode: "TX", asn: 7922 });
    expect(await sent.json()).toEqual(expect.objectContaining({ counted: false, reason: "not_cloud" }));
    expect((await db.DB.prepare("select 1 from cloud_ad_proofs").all()).results).toEqual([]);
  });

  it("selects a runner's warm snapshot by setupKey (default ''), never queues runner snapshots, and moves ownership to the next generation", async () => {
    const { db, env, creates, send } = await setupRunnerHarness();
    const project = await hostedCloudProject(env, OWNER, NOW);
    const insertSnapshot = (id: string, fingerprint: string, name: string) => db.DB.prepare(`
      insert into cloud_repo_snapshots (id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint, disk_gb, size_bytes, status, last_used_at, created_at, updated_at)
      values (?, ?, ?, ?, 'default', '', 'beta', ?, 1, 'ade@3', null, null, 4, null, 'ready', ?, ?, ?)
    `).bind(id, OWNER, project.origin, fingerprint, name, NOW, NOW, NOW).run();
    await insertSnapshot("snap0empty", "", "ade-rs-empty");
    await insertSnapshot("snap0olddef", "default", "ade-rs-olddefault");

    const LANE = "lane-move";
    const made = await send("POST", "/cloud/launches", { launchId: LAUNCH, kind: "runner", chatSessionId: CHAT, runnerLaneId: LANE, os: "linux", projectOrigin: project.origin });
    expect(made.status).toBe(201);
    const madeJson = await made.json() as { instanceId: string; runner: Record<string, unknown> };
    const madeId = madeJson.instanceId;
    expect(madeJson.runner).toEqual(expect.objectContaining({ runnerLaneId: LANE, setupKey: "" }));
    expect(creates[0]!.template).toBe("ade-rs-empty");
    const launchRow = await db.DB.prepare("select snapshot_info_json, request_json from cloud_launches where launch_id = ?")
      .bind(LAUNCH).first<{ snapshot_info_json: string | null; request_json: string }>();
    expect(launchRow?.snapshot_info_json).toBeNull();
    expect(JSON.parse(launchRow!.request_json)).toEqual(expect.objectContaining({ setupKey: "", runnerLaneId: LANE }));
    expect(await db.DB.prepare("select count(*) as n from cloud_repo_snapshots").first()).toEqual({ n: 2 });

    const moved = await send("POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 4, memory: 8 },
      moveFromInstanceId: madeId,
      metadata: { ade_machine_key: "mk-lane-runner-moved" },
    });
    expect(moved.status).toBe(201);
    const movedId = (await moved.json() as { id: string }).id;
    expect(movedId).not.toBe(madeId);
    expect((await db.DB.prepare("select instance_id, chat_id, lane_id, generation from cloud_chat_runners order by generation").all()).results).toEqual([
      { instance_id: madeId, chat_id: CHAT, lane_id: LANE, generation: 1 },
      { instance_id: movedId, chat_id: CHAT, lane_id: LANE, generation: 2 },
    ]);
    const listed = await (await send("GET", "/cloud/instances")).json() as { data: Array<Record<string, unknown>> };
    expect(listed.data.find((entry) => entry.id === movedId)).toEqual(expect.objectContaining({
      runnerLaneId: LANE,
      runnerChatId: null,
      runnerGeneration: 2,
      runnerProjectOrigin: project.origin,
    }));
  });
});
