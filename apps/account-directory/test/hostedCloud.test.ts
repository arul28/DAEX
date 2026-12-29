import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { replaceMachineCopies } from "../src/accountProjects/store";
import { CLOUD_AUTOMATION_HOOK_HEADERS as headers, type CloudLaunchRecord } from "../src/cloud/contract";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import { deletedAccountKey } from "../src/cloud/deletedAccount";
import { blockAccount, unblockAccount } from "../src/cloud/safety";
import worker from "../src/index";
import { blockEmailHash, identityBlocked } from "../src/cloud/blocks";
import { failUnjoinedLaunches, MACHINE_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/launches";
import { clientPrefixHash, spendStatements, unverifiedSummary } from "../src/cloud/unverifiedBackstop";
import { runJob } from "../src/cloud/jobs";
import type { CloudProvider } from "../src/cloud/provider";
import { enqueueRepoSnapshotBuild } from "../src/cloud/repoSnapshots";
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
  const provider = { busy: false, deletes: false };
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
      if (provider.busy) return Response.json({ error: { code: "rate_limited", message: "Too many requests." } }, { status: 429 });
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
    if (provider.deletes && init?.method === "DELETE") return Response.json({});
    if (provider.deletes && /^\/v1\/instances\/[^/]+$/.test(url.pathname)) return Response.json({ id: url.pathname.split("/").pop(), status: "running" });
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
  return { DB, env, exec, rows, project, starts, provider, githubReads, send, launch, token };
}

it.each(["cli", "lane"])("keeps a %s CLI's messages and session across a sign-in model switch", async (kind) => {
  const { send, project, starts } = await setup();
  const chat = { provider: "codex", modelId: "gpt-5", prompt: "Fix the login page." };
  const launchId = crypto.randomUUID();
  const base = { launchId, project: { origin: project.origin }, lane: { name: "Work" } };
  const path = `/cloud/launches/${launchId}`;
  const stages = (update: object) => send("PUT", path + "/stages", update);
  const signIn = { provider: "codex", label: "Codex", kind: "device", expiresAt: Date.now() + 30 * 60_000 };
  const start = (modelId?: string) => {
    const cli = { ...chat, modelId, messageId: "opening" };
    return send("POST", "/cloud/launches", {
      ...base, kind, ...(kind === "cli" ? { cli } : { launch: { kind: "cli", ...cli } }),
    });
  };
  const free = "opencode/ade-free/deepseek-v4.1-flash";
  for (const invalid of [undefined, "", " ", free]) {
    expect((await start(invalid)).status).toBe(400);
  }
  expect(starts).toHaveLength(0);
  expect((await start(chat.modelId)).status).toBe(201);
  expect((await stages({ state: "waiting_for_sign_in", signIn })).status).toBe(200);
  expect((await send("POST", path + "/messages", { messageId: "second", text: "Also test." })).status).toBe(201);
  const switchTo = (provider: string, modelId: string) => send("POST", path + "/model", { provider, modelId });
  expect((await switchTo("opencode", free)).status).toBe(400);
  expect(await (await switchTo("claude", "sonnet")).json()).toMatchObject({
    request: { cli: { provider: "claude", modelId: "sonnet", prompt: chat.prompt } },
  });
  expect((await stages({ state: "done", sessionId: "cli-1" })).status).toBe(200);
  expect(await (await send("GET", path + "/messages")).json()).toMatchObject({
    messages: [{ messageId: "opening", state: "delivered" }, { messageId: "second", state: "queued" }],
  });
});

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

function deliverHook(send: Awaited<ReturnType<typeof setup>>["send"], forward: { url: string; secret: string }, hookId: string) {
  const delivery = { eventId: crypto.randomUUID(), body: "Review" };
  const time = Date.now();
  return send("POST", forward.url, delivery, {
    [headers.hookId]: hookId, [headers.timestamp]: String(time),
    [headers.signature]: createHmac("sha256", Buffer.from(forward.secret, "hex")).update(time + "." + JSON.stringify(delivery)).digest("hex"),
  });
}

it("runs signed hosted webhooks without GitHub credentials and filters rules across publication", async () => {
  const { project, send, rows, githubReads } = await setup();
  const register = (id: string, origin: string, hookId: string) => send("PUT", "/cloud/automations/" + id, {
    ruleVersion: new Date().toISOString(), enabled: true,
    spec: { name: id, project: { origin }, triggers: [{ kind: "webhook", hookId }], sizeId: "small",
      chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Review changes." } },
  });
  expect((await register("unrelated", "github.com/acme/elsewhere", "another-hook")).status).toBe(200);
  const hookId = "hosted-hook";
  const registered = await register("hosted", project.remote, hookId);
  expect(registered.status).toBe(200);
  const { forward } = await registered.json() as { forward: { url: string; secret: string } };
  const list = async (origin: string) => (await send("GET", "/cloud/automations?origin=" + encodeURIComponent(origin))).json();
  expect(await list(project.remote)).toMatchObject({ automations: [{ ruleId: "hosted" }] });
  const sent = await deliverHook(send, forward, hookId);
  expect(await sent.json()).toMatchObject({ state: "running" });
  expect(rows("select project_origin from cloud_launches")).toEqual([{ project_origin: project.origin }]);
  expect(githubReads).toEqual(["/repos/acme/elsewhere"]);
  await project.publish();
  expect(await list(project.published)).toMatchObject({ automations: [{ ruleId: "hosted" }] });
});

it.each(["wait_fork", "scrub", "snapshot"])("removes temporary resources when deletion wins at %s", async (step) => {
  const { DB, exec, rows } = sqliteD1();
  const env = { DB } as CloudEnv;
  const now = Date.now();
  exec("insert into cloud_settings values ('template_version_stable', 'ade@170', ?)", now);
  const { jobId } = await enqueueRepoSnapshotBuild(env, {
    userId: "owner", sourceInstanceId: "source", repoOrigin: "github.com/acme/app",
    instanceType: "default", channel: "stable", baseTemplateVersion: "ade@170", diskGb: 8, now,
  });
  expect(jobId).toBeTruthy();
  const [{ snapshot_name }] = rows("select snapshot_name from cloud_repo_snapshots");
  exec("update cloud_jobs set step = ?, facts_json = ?", step, JSON.stringify({ forkId: "temporary" }));
  exec("update cloud_repo_snapshots set fork_instance_id = 'temporary'");
  if (step === "snapshot") {
    // A delete lands after the last read, at the exact write that would publish the revision.
    exec(`create trigger deleting before update of revision on cloud_repo_snapshots begin
      update cloud_repo_snapshots set status = 'deleting';
      select raise(ignore);
    end`);
  } else {
    exec("update cloud_repo_snapshots set status = 'deleting'");
  }
  const provider = {
    getInstance: vi.fn(), exec: vi.fn(), getTemplate: async () => null,
    snapshotInstance: vi.fn(async () => ({ status: "ready", revision: 1, snapshotId: "published", sizeBytes: 100 })),
    deleteTemplate: vi.fn(async () => {}), deleteInstance: vi.fn(async () => {}),
  };
  await runJob(env, jobId!, { provider: provider as unknown as CloudProvider, clock: () => now, createComputer: vi.fn() });
  expect(provider.getInstance).not.toHaveBeenCalled();
  expect(provider.exec).not.toHaveBeenCalled();
  expect(provider.snapshotInstance).toHaveBeenCalledTimes(step === "snapshot" ? 1 : 0);
  expect(provider.deleteTemplate.mock.calls).toEqual(step === "snapshot" ? [[snapshot_name]] : []);
  expect(provider.deleteInstance).toHaveBeenCalledWith("temporary");
  expect(rows("select state from cloud_jobs")).toEqual([{ state: "done" }]);
  expect(rows("select status, revision, fork_instance_id from cloud_repo_snapshots"))
    .toEqual([{ status: "deleting", revision: 0, fork_instance_id: null }]);
});

async function unverifiedProject() {
  const fixture = await setup();
  const now = Date.now();
  fixture.exec(`update cloud_accounts set plan = 'free', stripe_status = null, stripe_subscription_id = null,
    free_github_exempt = 0, unverified_admitted_at = ? where user_id = ?`, now, owner);
  fixture.exec("insert into cloud_settings values ('free_github_gate', 'open', ?)", now);
  return fixture;
}

it.each(["on", "open"])("checks moves and resize against the %s gate and recent spending", async (gate) => {
  const { exec, send, starts } = await unverifiedProject();
  const now = Date.now();
  exec("insert into cloud_settings values (?, '1.2.131', ?)", MACHINE_LAUNCH_MIN_VERSION_SETTING, now);
  exec("update cloud_settings set value = ? where key = 'free_github_gate'", gate);
  if (gate === "open") exec("insert into cloud_settings values ('unverified_backstop_tripped_at', '1', ?)", now);
  exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb,
    multiplier_milli, status, status_changed_at, created_at) values ('source123456', ?, 'default', 2, 4, 4, 0, 'running', ?, ?)`, owner, now, now);
  const resources = { cpu: 4, memory: 8 };
  for (const response of [
    await send("POST", "/cloud/instances/source123456/move", { moveId: crypto.randomUUID(), to: "full" }),
    await send("POST", "/cloud/instances", { type: "default", resources, moveFromInstanceId: "source123456" }),
    await send("POST", "/cloud/instances/source123456/resize", resources),
  ]) {
    expect(await response.json()).toMatchObject({ error: { code: gate === "on" ? "github_required" : "unverified_ip_rate_limited" } });
  }
  expect(starts).toHaveLength(0);
});

it("after the computer stopped the launch, Retry makes a new one, and Cancel keeps only a computer somebody used, however often it is sent", async () => {
  const { DB, exec, rows, project, provider, launch, send } = await setup();
  provider.deletes = true;
  const stopped = async () => {
    const { launchId, instanceId } = await (await launch(project.origin)).json() as CloudLaunchRecord;
    // An app asks the computer first: its report that the launch stopped is here before the app's own cancel.
    const report = { state: "failed", error: "The launch was stopped on the computer.", stages: [{ id: "lane", status: "done" }, { id: "agent", status: "skipped" }] };
    expect((await send("PUT", `/cloud/launches/${launchId}/stages`, report)).status).toBe(200);
    return { launchId, instanceId };
  };
  const cancel = async (launchId: string, yes = "") => await (await send("DELETE", `/cloud/launches/${launchId}${yes}`)).json();
  const deletedAt = (instanceId: string | null) => rows("select deleted_at from cloud_computers where instance_id = ?", instanceId)[0]!.deleted_at;

  const unused = await stopped();
  expect(await cancel(unused.launchId)).toMatchObject({ state: "cancelled", keptComputerId: null });
  expect(deletedAt(unused.instanceId)).not.toBeNull();

  const again = await stopped();
  const retry = async () => await (await send("POST", "/cloud/launches", {
    launchId: again.launchId, kind: "lane", os: "linux", checkoutMode: "new-lane", project: { origin: project.origin }, lane: { name: "Work" }, retry: true,
  })).json() as CloudLaunchRecord;
  // Somebody starts to use the computer between the Retry's check and its claim: nothing is deleted.
  const prepare = DB.prepare.bind(DB);
  const race = vi.spyOn(DB, "prepare").mockImplementation((sql) => {
    if (sql.includes("set state = 'retrying'")) exec("update cloud_launches set computer_used_at = 1 where launch_id = ?", again.launchId);
    return prepare(sql);
  });
  expect(await retry()).toMatchObject({ state: "failed", instanceId: again.instanceId });
  race.mockRestore();
  expect(deletedAt(again.instanceId)).toBeNull();
  exec("update cloud_launches set computer_used_at = null where launch_id = ?", again.launchId);
  const retried = await retry();
  expect(retried.instanceId).toEqual(expect.any(String));
  expect(retried.instanceId).not.toBe(again.instanceId);
  expect(deletedAt(again.instanceId)).not.toBeNull();

  const used = await stopped();
  expect((await send("POST", `/cloud/instances/${used.instanceId}/use`, {})).status).toBe(200);
  // A second window's Cancel, between the first one's two writes.
  exec("update cloud_launches set state = 'cancelled', error = null where launch_id = ?", used.launchId);
  // Then a yes to delete the work of the computer that a Retry replaced by this one.
  for (const yes of ["", "?deleteComputer=1&computer=earlier"]) expect(await cancel(used.launchId, yes)).toMatchObject({ state: "cancelled", keptComputerId: used.instanceId });
  expect(deletedAt(used.instanceId)).toBeNull();
});

it("a Mac that signed in outlives a chat that never started, and only a person's use ends its free wait", async () => {
  const { env, exec, rows, project, launch, send } = await setup(true);
  const { launchId, instanceId } = await (await launch(project.origin)).json() as CloudLaunchRecord;
  const now = Date.now();
  expect((await send("PUT", `/cloud/launches/${launchId}/stages`, { state: "joined" })).status).toBe(200);

  exec("update cloud_launches set state = 'waiting_for_sign_in', sign_in_free_at = ? where launch_id = ?", now - 60_000, launchId);
  exec("update cloud_computers set free_wake_started_at = ?, awake_since = ? where instance_id = ?", now - 60_000, now + 600_000, instanceId);
  const freeWaitEnded = async (report: object) => {
    expect((await send("POST", `/cloud/instances/${instanceId}/use`, report)).status).toBe(200);
    return rows("select sign_in_used_at from cloud_launches")[0]!.sign_in_used_at != null;
  };
  expect(await freeWaitEnded({ busy: true })).toBe(false);
  exec("update cloud_launches set updated_at = 0");
  // Its last reports never came. A provider with no methods: a delete would throw.
  expect(await failUnjoinedLaunches(env, { provider: {} as CloudProvider })).toBe(1);
  await failUnjoinedLaunches(env, { provider: {} as CloudProvider });
  expect(await (await send("GET", "/cloud/launches/" + launchId)).json()).toMatchObject({ state: "failed", computerInUse: true });
  expect(rows("select deleted_at, mac_delete_after_save_at from cloud_computers")).toEqual([{ deleted_at: null, mac_delete_after_save_at: null }]);

  // An older DAEX on the Mac, or a person's work: as before.
  expect(await freeWaitEnded({})).toBe(true);
});

it("counts registration and manual runs once and rechecks soft limits on the unattended launch", async () => {
  const { exec, rows, send, starts, project } = await unverifiedProject();
  const hookId = "nightly-hook";
  const rule = {
    ruleVersion: new Date().toISOString(), enabled: true,
    spec: { name: "nightly", project: { origin: project.remote }, triggers: [{ kind: "manual" }, { kind: "webhook", hookId }], sizeId: "medium",
      chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Review changes." } },
  };
  const registered = await send("PUT", "/cloud/automations/nightly", rule);
  expect(registered.status).toBe(200);
  const { forward } = await registered.json() as { forward: { url: string; secret: string } };
  exec("insert into cloud_settings values ('unverified_backstop_tripped_at', '1', ?)", Date.now());
  const run = () => send("POST", "/cloud/automations/nightly/run");
  expect(await (await run()).json()).toMatchObject({ state: "failed", laneId: expect.any(String), instanceId: null });
  expect(await (await deliverHook(send, forward, hookId)).json()).toMatchObject({ state: "failed" });
  expect(rows("select count from cloud_unverified_ip_windows where kind = 'cloud_create'")).toEqual([{ count: 2 }]);
  exec("update cloud_settings set value = 'on' where key = 'free_github_gate'");
  expect((await run()).status).toBe(403);
  exec("delete from cloud_settings where key = 'unverified_backstop_tripped_at'");
  expect(await (await deliverHook(send, forward, hookId)).json()).toMatchObject({ state: "failed" });
  exec("update cloud_unverified_ip_windows set count = 10");
  expect((await send("PUT", "/cloud/automations/second", rule)).status).toBe(429);
  expect((await send("POST", "/cloud/automations", rule)).status).toBe(429);
  expect((await run()).status).toBe(429);
  expect(starts).toHaveLength(0);
});

it.each([
  { why: "out_of_hours", was: "failed", refuse: "update cloud_accounts set used_milli = included_milli" },
  { why: "not_found", was: "failed", refuse: "update daex_hosted_repos set state = 'pending_delete'" },
  { why: "not_found", was: "making", refuse: "update daex_hosted_repos set state = 'pending_delete'" },
  { why: "rate_limited", was: "failed", refuse: null },
  { why: "rate_limited", was: "draft", refuse: null },
])("a refused Retry leaves a failed launch and the messages that wait in it ($was, $why)", async ({ why, was, refuse }) => {
  const { exec, rows, project, provider, starts, launch, send } = await setup();
  const { launchId } = await (await launch(project.origin)).json() as CloudLaunchRecord;
  // It failed, or its start died half way, and there is no computer. The person wrote on meanwhile.
  exec("update cloud_launches set state = ?, instance_id = null where launch_id = ?", was, launchId);
  exec("delete from cloud_computers where request_id = ?", launchId);
  exec(`insert into cloud_launch_messages (launch_id, message_id, user_id, seq, text, state, created_at, updated_at)
    values (?, 'm2', ?, 2, 'And this', 'queued', 1, 1)`, launchId, owner);
  if (refuse) exec(refuse);
  // No row to change: the computers' provider says no.
  else provider.busy = true;
  const refused = await send("POST", "/cloud/launches", {
    launchId, kind: "lane", sizeId: "medium", checkoutMode: "new-lane", project: { origin: project.origin }, lane: { name: "Work" }, retry: true,
  });
  const { error } = await refused.json() as { error: { code: string; message: string } };
  expect(error.code).toBe(why);
  expect(rows("select l.state, l.error, m.text, m.state as message from cloud_launches l join cloud_launch_messages m using (launch_id) where l.launch_id = ?", launchId))
    .toEqual([{ state: "failed", error: error.message, text: "And this", message: "queued" }]);
  expect(starts).toHaveLength(1);
});

it("a Retry of a main-folder launch says that the folder is busy when another launch has it now", async () => {
  const { exec, rows, project, launch, send } = await setup();
  const { launchId } = await (await launch(project.origin, "primary")).json() as CloudLaunchRecord;
  exec("update cloud_launches set state = 'failed', error = 'It failed.' where launch_id = ?", launchId);
  expect((await launch(project.origin, "primary")).status).toBe(201);
  const retried = await send("POST", "/cloud/launches", {
    launchId, kind: "lane", os: "linux", checkoutMode: "primary", project: { origin: project.origin }, lane: { name: "Work" }, retry: true,
  });
  expect(await retried.json()).toMatchObject({ error: { code: "primary_busy" } });
  expect(rows("select state, error from cloud_launches where launch_id = ?", launchId)).toEqual([{ state: "failed", error: "It failed." }]);
});

it.each(["failed", "retrying"])("makes no computer for a launch that another Retry left %s a moment before", async (state) => {
  const { exec, rows, project, starts, launch } = await setup();
  // The other Retry lands between this start's claim and its reservation: refused, or taking the launch for its own start.
  exec(`create trigger other_retry after insert on cloud_launches begin
    update cloud_launches set state = '${state}', error = 'Refused.' where launch_id = new.launch_id; end`);
  const answer = await launch(project.origin);
  expect(await answer.json()).toMatchObject({ error: { code: "launch_closed", message: "Refused." } });
  expect(starts).toHaveLength(0);
  expect(rows("select instance_id from cloud_computers")).toEqual([]);
  expect(rows("select state, error from cloud_launches")).toEqual([{ state, error: "Refused." }]);
});

it("makes no computer for a launch whose account is deleted while it starts", async () => {
  const { env, exec, rows, project, starts, launch } = await setup();
  // The deletion lands after every check let the launch in, as its computer is reserved. The next launch is refused at once.
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    if (sql.includes("insert into cloud_computers")) exec("insert into account_erasures (user_id, deleted_at) values (?, 1)", owner);
    return prepare(sql);
  };
  for (const answer of [await launch(project.origin), await launch(project.origin)]) {
    expect([answer.status, await answer.json()]).toMatchObject([404, { error: { code: "not_found" } }]);
  }
  expect(rows("select * from account_erasures")).toHaveLength(1);
  expect(starts).toHaveLength(0);
  expect(rows("select instance_id from cloud_computers")).toEqual([]);
  expect(rows("select * from cloud_launches where state <> 'failed'")).toEqual([]);
});

it("refuses a new iPhone after ten creates from the same IPv6 /64", async () => {
  const { env, exec, send, token } = await unverifiedProject();
  env.CLOUD_PHONE_ACCESS = "all";
  const hash = await clientPrefixHash(env, new Request("https://directory.test", { headers: { "cf-connecting-ip": "2001:db8:1:2::a" } }));
  exec("insert into cloud_unverified_ip_windows values (?, ?, 'cloud_create', 10)", hash, Math.floor(Date.now() / 3_600_000));
  const result = await send("POST", "/cloud/phone", { providers: ["nomac"] }, {
    authorization: "Bearer " + token, "cf-connecting-ip": "2001:db8:1:2::b",
  });
  expect(result.status).toBe(429);
  expect(await result.json()).toMatchObject({ error: { code: "unverified_ip_rate_limited" } });
});

it("ignores invalid micros without writing a spend bucket", async () => {
  const { env, rows } = await unverifiedProject();
  const now = Date.now();
  for (const amount of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(spendStatements(env, owner, "artifacts", amount, now)).toEqual([]);
  }
  expect(rows("select * from cloud_unverified_spend_buckets")).toEqual([]);
  expect((await unverifiedSummary(env, now)).totalMicros).toBe(0);
});

it("retries Clerk failures and caches only the email hash while checking current blocks", async () => {
  const { env, exec, token } = await setup();
  env.CLERK_SECRET_KEY = "test";
  exec("insert into cloud_blocks (user_id, reason, email_hash, created_at) values (?, 'test', 'other', ?)", other, Date.now());
  const network = globalThis.fetch;
  let lookups = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/users/" + owner)) return network(input, init);
    lookups++;
    if (lookups === 1) throw new Error("network offline");
    if (lookups === 2) return new Response(null, { status: 429 });
    return Response.json({ email_addresses: [{ email_address: "owner@example.test" }] });
  });
  const access = () => worker.fetch(new Request("https://directory.test/cloud/access", {
    headers: { authorization: "Bearer " + token },
  }), env as Parameters<typeof worker.fetch>[1]);
  for (let i = 0; i < 2; i++) {
    const retry = await access();
    expect(retry.status).toBe(503);
    expect(retry.headers.get("retry-after")).toBeTruthy();
  }
  expect(await (await access()).json()).toMatchObject({ enabled: true });
  exec("update cloud_blocks set email_hash = ?", await blockEmailHash(env, owner));
  expect(await (await access()).json()).toMatchObject({ enabled: false });
  expect(lookups).toBe(3);
});

it("deleting a blocked account lifts neither its email ban nor its network's, which ends a week after the block", async () => {
  const { DB, exec, rows } = sqliteD1();
  const env = { DB } as CloudEnv;
  const request = new Request("https://directory.test", { headers: { "cf-connecting-ip": "192.0.2.1" } });
  const network = await clientPrefixHash(env, request);
  exec("insert into cloud_blocks (user_id, reason, email_hash, ip_prefix_hash, created_at) values (?, 'test', 'ban', ?, ?)", owner, network, Date.now());
  expect(await identityBlocked(env, other, request)).toBe(true);
  for (let run = 0; run < 2; run += 1) {
    await deleteCloudAccount({
      DB, DIRECTORY_AUTH_SECRET: "test", PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async () => new Response(null, { status: 204 }) },
    }, owner);
  }
  expect(rows("select user_id, email_hash, ip_prefix_hash from cloud_blocks")).toEqual([{ user_id: await deletedAccountKey(owner), email_hash: "ban", ip_prefix_hash: network }]);
  expect(await identityBlocked(env, other, request)).toBe(true);
  exec("update cloud_blocks set created_at = ?", Date.now() - 7 * 86_400_000);
  expect(await identityBlocked(env, other, request)).toBe(false);
  // The owner's unblock and block still take the account's own ID, and a block finds the network of an account that was
  // deleted before it. It is listed under the hash, while the deletion still repeats too.
  exec("insert into cloud_accounts (user_id, plan, included_milli, period_start, period_end, created_at, updated_at, deleted_at) values (?, 'free', 0, 0, 0, 1, 1, 1)", owner);
  exec("insert into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at, counts) values (?, ?, ?, 1)", network, await deletedAccountKey(owner), Date.now());
  exec("insert into account_erasures (user_id, deleted_at, runs, next_run_at) values (?, 1, 0, 1)", owner);
  for (let run = 0; run < 2; run += 1) {
    await unblockAccount(env, null, owner, Date.now());
    expect(rows("select * from cloud_blocks")).toEqual([]);
    await blockAccount(env, null, owner, "test", Date.now(), undefined, { blockIp: true });
    expect(rows("select user_id, ip_prefix_hash from cloud_blocks")).toEqual([{ user_id: await deletedAccountKey(owner), ip_prefix_hash: network }]);
    exec("delete from account_erasures");
  }
});
