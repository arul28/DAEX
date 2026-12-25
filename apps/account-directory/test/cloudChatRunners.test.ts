import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/cloudflare", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

import type { CloudInstance } from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { isChatRunnerComputer } from "../src/cloud/runnerComputers";
import { applyCloudPlanChange, type CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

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

async function setupRunnerHarness() {
  const db = sqliteD1();
  const token = await mintToken({ sub: OWNER });
  const creates: Array<Record<string, unknown>> = [];
  const instances = new Map<string, CloudInstance>();
  let nextId = 1;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("http://127.0.0.1:")) return await REAL_FETCH(input, init);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (!url.startsWith("https://api.agent37.com/v1/") && !url.startsWith("https://sandbox.agent37.app/v1/")) {
      return jsonRes({ ok: true });
    }
    const method = (init?.method ?? "GET").toUpperCase();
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
    const delMatch = /^\/instances\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && delMatch) {
      instances.delete(delMatch[1]!);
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
  };
  Object.assign(env, { GRAVITY_API_KEY: "gravity-key", GRAVITY_ADS: "all", PRICING_V3: "all", GRAVITY_CARDS: "all" });
  await applyCloudPlanChange(env, OWNER, {
    plan: "paid",
    paidPlan: "pro",
    periodStart: NOW,
    periodEnd: NOW + 30 * DAY,
  }, NOW);
  await env.DB.prepare("insert or replace into cloud_settings (key, value, updated_at) values ('template_version', 'ade@3', ?), ('gravity_ads', 'all', ?), ('pricing_v3', 'all', ?)").bind(NOW, NOW - DAY, NOW - DAY).run();

  const send = (method: string, path: string, body?: Record<string, unknown>, cf?: Record<string, unknown>) => {
    const req = new Request(`https://directory.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (cf) Object.defineProperty(req, "cf", { value: cf });
    return handleCloudRequest(req, env);
  };

  return { db, env, creates, send };
}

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
    expect(await isChatRunnerComputer(db as never, OWNER, "runner000001", CHAT)).toBe(true);
    await db.DB.prepare("update cloud_computers set status = 'sleeping' where instance_id = 'runner000001'").run();
    expect(await isChatRunnerComputer(db as never, OWNER, "runner000001", CHAT)).toBe(false);
    const asleepSent = await send("POST", "/cloud/sponsored/sent", {
      chatId: CHAT,
      messageId: "m-runner-asleep",
      instanceId: "runner000001",
    }, { country: "US", regionCode: "TX", asn: 7922 });
    expect(asleepSent.status).toBe(200);
    expect(await asleepSent.json()).toEqual(expect.objectContaining({ counted: false, reason: "not_cloud" }));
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
    expect(((await replaced.json()) as { instanceId: string }).instanceId).not.toBe(settled.instanceId);
    expect(creates).toHaveLength(2);
  });
});
