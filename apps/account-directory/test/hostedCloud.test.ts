import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { replaceMachineCopies } from "../src/accountProjects/store";
import { CLOUD_AUTOMATION_HOOK_HEADERS as headers, type CloudLaunchRecord } from "../src/cloud/contract";
import { cloneOriginOf } from "../src/cloud/repositoryAddresses";
import { handleCloudRequest } from "../src/cloud/routes";
import { applyCloudPlanChange, type CloudEnv } from "../src/cloud/store";
import { hostedCloudProject } from "./hostedCloudFixture";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { memoryBucket } from "./memoryBucket";
import { sqliteD1 } from "./sqliteD1";

const owner = "user_hosted";
const other = "user_other";
afterEach(() => { vi.unstubAllGlobals(); });

async function setup(mac = false) {
  const { DB, exec, rows } = sqliteD1();
  const now = Date.now();
  const token = await mintToken({ sub: owner });
  const env = {
    DB, CLERK_ISSUER: ISSUER, CLERK_JWKS_URL: jwksEndpoint(), CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"), CLOUD_CHATS: memoryBucket(),
    AGENT37_API_KEY: "test", NOMAC_API_KEY: "test", MAC_COMPUTERS: "all", CLOUD_LAUNCH_JOIN_KEY: "join-test",
    ARTIFACTS_GIT_HOST: mac ? "git-dev.ade-app.dev" : "git.ade-app.dev",
    PUSH_RELAY_URL: "https://relay.test", ACTIVITY_RELAY: { fetch: async () => Response.json({ item: null }) },
  } as unknown as CloudEnv;
  await applyCloudPlanChange(env, owner, { plan: "paid", paidPlan: "pro", periodStart: now, periodEnd: now + 86_400_000 }, now);
  for (const [key, value] of [["template_version", "ade@170"], ["mac_computers", "all"], ["mac_template_drive", "adem:template"]]) {
    exec("insert into cloud_settings (key, value, updated_at) values (?, ?, ?)", key, value, now);
  }
  const project = await hostedCloudProject(env, owner, now);
  const realFetch = globalThis.fetch;
  const starts: Record<string, unknown>[] = [];
  const githubReads: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return realFetch(input, init);
    if (url.hostname === "api.github.com") {
      githubReads.push(url.pathname);
      return Response.json({ private: false });
    }
    if (init?.method === "POST" && url.pathname.endsWith("/mac/sessions")) {
      const body = JSON.parse(String(init.body));
      starts.push(body);
      return Response.json({ session: { id: "ses_" + starts.length, label: body.label, state: "starting" } }, { status: 201 });
    }
    if (init?.method === "POST" && url.pathname === "/v1/instances") {
      const body = JSON.parse(String(init.body));
      starts.push(body);
      return Response.json({ ...body, id: "linux" + starts.length, status: "running" }, { status: 201 });
    }
    if (url.pathname === "/v1/instances") {
      return Response.json({ data: [{ ...starts[0], id: "linux1", status: "sleeping" }] });
    }
    if (url.pathname.endsWith("/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
    if (url.pathname.endsWith("/start")) {
      starts.push({ path: url.pathname });
      return Response.json({ status: "running" });
    }
    throw new Error("Unexpected provider request " + url.pathname);
  });
  const send = (method: string, path: string, body?: unknown, extra?: Record<string, string>) =>
    handleCloudRequest(new Request(new URL(path, "https://directory.test"), {
      method, headers: { "content-type": "application/json", ...(extra ?? { authorization: "Bearer " + token }) },
      body: JSON.stringify(body),
    }), env);
  const launch = (origin: string, checkoutMode = "new-lane") => send("POST", "/cloud/launches", {
    launchId: crypto.randomUUID(), kind: "lane", os: mac ? "mac" : "linux", checkoutMode, project: { origin }, lane: { name: "Work" },
  });
  return { DB, exec, rows, project, starts, githubReads, send, launch };
}

it("keeps an in-flight primary checkout exclusive across hosted publication and a subsequent GitHub rename", async () => {
  const { DB, project, launch, send, starts } = await setup();
  const first = await launch(project.remote, "primary");
  expect(first.status).toBe(201);
  const { launchId } = await first.json() as CloudLaunchRecord;
  await project.publish();
  expect(await (await launch(project.published, "primary")).json()).toMatchObject({ error: { code: "primary_busy" } });
  const renamed = "github.com/acme/renamed";
  await replaceMachineCopies(DB, owner, "key-new", [{
    host: "github.com", owner: "acme", name: "renamed", repoKey: "repo:" + renamed, canonicalRepoKey: "repo:" + renamed,
    repoId: 123, defaultBranch: null, checkoutId: "checkout", rootPath: "/work/renamed", isMain: true, add: "none",
  }], Date.now());
  expect(await (await send("GET", "/cloud/launches/" + launchId)).json())
    .toMatchObject({ projectOrigin: renamed, request: { project: { origin: renamed } } });
  expect(await (await launch(project.remote, "primary")).json()).toMatchObject({ error: { code: "primary_busy" } });
  expect(starts).toHaveLength(1);
});

const wakeCases = [["linux", false], ["mac", false], ["linux", true], ["mac", true]] as const;
it.each(wakeCases)("wakes a hosted %s lane and restores the saved chat (published: %s)", async (os, publish) => {
  const mac = os === "mac";
  const { DB, project, launch, send, exec, rows, starts, githubReads } = await setup(mac);
  const first = await launch(project.remote);
  expect(first.status).toBe(201);
  const { instanceId, laneId } = await first.json() as CloudLaunchRecord;
  exec("update cloud_launches set state = 'done'");
  exec(`update cloud_computers set machine_key = 'held', lane_project_origin = ?, ade_features = 'chat_queue',
    status = ?, awake_since = null, mac_state = ?, mac_session_id = null`, project.remote, mac ? "stopped" : "sleeping", mac ? "stopped" : null);
  exec(`insert into cloud_computers (instance_id, user_id, lane_project_origin, type, cpu, memory_gb, disk_gb,
    multiplier_milli, status, status_changed_at, created_at) values ('other1', ?, ?, 'default', 2, 4, 4, 1000, 'running', 1, 1)`, other, project.origin);
  expect((await send("PUT", "/cloud/chats/held/c1/parts/1", {
    instanceId, text: "{}\n", row: { lastSeq: 1, laneId, projectKey: project.origin, provider: "claude", model: "claude-sonnet" },
  })).status).toBe(200);
  const message = (messageId: string) => send("POST", "/cloud/chats/held/c1/messages", { messageId, text: "Continue" });
  const preview = async (origin: string) => (await send("POST", "/cloud/projects/computers/delete", { origin, dryRun: true })).json();
  expect(await preview(project.remote)).toMatchObject({ computers: [{ instanceId }] });
  expect(await (await send("GET", "/cloud/projects/overview?origin=" + encodeURIComponent(project.remote))).json())
    .toMatchObject({ lanes: [{ laneId }], chats: [{ chatId: "c1" }] });
  expect((await message("wake")).status).toBe(201);
  expect(rows("select instance_id from cloud_chat_messages")).toEqual([{ instance_id: instanceId }]);
  expect(starts[1]).toMatchObject(mac ? { label: starts[0]!.label, reuse: true, require_drive: true } : { path: "/v1/instances/" + instanceId + "/start" });

  expect(githubReads).toEqual([]);
  const origin = publish ? project.published : project.origin;
  if (publish) {
    // Publish while the same drive rests. Its next message must reuse that drive.
    exec(`update cloud_computers set status = ?, awake_since = null, mac_state = ?, mac_session_id = null
      where instance_id = ?`, mac ? "stopped" : "sleeping", mac ? "stopped" : null, instanceId);
    await project.publish();
    expect(await preview(origin)).toMatchObject({ computers: [{ instanceId }] });
    expect(await cloneOriginOf(DB, other, project.origin)).toBe(project.origin);
    expect((await message("wake-again")).status).toBe(201);
    expect(starts[2]).toMatchObject(mac ? { label: starts[0]!.label, reuse: true } : { path: "/v1/instances/" + instanceId + "/start" });
    expect(rows("select distinct instance_id from cloud_chat_messages")).toEqual([{ instance_id: instanceId }]);
  }

  // A deleted computer needs a new launch, with the original lane, OS and current clone address.
  exec("update cloud_computers set deleted_at = ?, status = 'deleted' where instance_id = ?", Date.now(), instanceId);
  // The old lane record can be incomplete. Its chat still carries the saved project key.
  if (!publish) exec("update cloud_computers set lane_project_origin = null where instance_id = ?", instanceId);
  const sent = await message("restore");
  expect([sent.status, sent.ok ? null : await sent.text()]).toEqual([201, null]);
  const { wake } = await sent.json() as { wake: { launchId: string } };
  const [row] = rows("select project_origin, request_json from cloud_launches where launch_id = ?", wake.launchId);
  const request = JSON.parse(String(row!.request_json));
  expect([row!.project_origin, request.project.origin, request.os ?? "linux", request.lane.id, request.continueChat.chatId])
    .toEqual([origin, origin, os, laneId, "c1"]);
  expect(githubReads).toEqual(publish ? ["/repos/acme/published"] : []);
});

it("runs signed hosted webhooks without GitHub credentials and filters rules across publication", async () => {
  const { project, send, rows, githubReads } = await setup();
  const register = (id: string, origin: string, hookId: string) => send("PUT", "/cloud/automations/" + id, {
    ruleVersion: new Date().toISOString(), enabled: true,
    spec: { name: id, project: { origin }, triggers: [{ kind: "webhook", hookId }], sizeId: "small",
      chat: { provider: "codex", modelId: "gpt-5", permissions: "full-auto", prompt: "Review changes." } },
  });
  expect((await register("unrelated", "github.com/acme/elsewhere", "another-hook")).status).toBe(200);
  const hookId = "hosted-hook";
  const registered = await register("hosted", project.remote, hookId);
  expect(registered.status).toBe(200);
  const { forward } = await registered.json() as { forward: { url: string; secret: string } };
  const list = async (origin: string) => (await send("GET", "/cloud/automations?origin=" + encodeURIComponent(origin))).json();
  expect(await list(project.remote)).toMatchObject({ automations: [{ ruleId: "hosted" }] });
  const delivery = { eventId: crypto.randomUUID(), body: "Review" };
  const time = Date.now();
  const sent = await send("POST", forward.url, delivery, {
    [headers.hookId]: hookId, [headers.timestamp]: String(time),
    [headers.signature]: createHmac("sha256", Buffer.from(forward.secret, "hex")).update(time + "." + JSON.stringify(delivery)).digest("hex"),
  });
  expect(await sent.json()).toMatchObject({ state: "running" });
  expect(rows("select project_origin from cloud_launches")).toEqual([{ project_origin: project.origin }]);
  expect(githubReads).toEqual(["/repos/acme/elsewhere"]);
  await project.publish();
  expect(await list(project.published)).toMatchObject({ automations: [{ ruleId: "hosted" }] });
});
