import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { eraseAccountData, recordAccountErasure, runAccountErasureRepeats } from "../src/accountErasure";
import { githubAppRuntime, saveGrant } from "../src/githubApp/grants";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { ProjectChanges } from "../src/accountProjects/changes";
import { handleAccountProjectRequest } from "../src/accountProjects/routes";
import { meter } from "../src/artifacts/usage";
import { gitProxy } from "../src/artifacts/gitProxy";
import { runHostedRepoCleanupCron } from "../src/artifacts/cleanup";
import { FIRST_COMMIT, GRACE_MS, type HostedCreateResponse, type GitTokenResponse } from "../src/artifacts/contract";
import { loadAccount, type CloudEnv } from "../src/cloud/store";
import { readCloudSettings, writeCloudSetting } from "../src/cloud/settings";
import { clientPrefixHash, evaluateUnverifiedSpendBackstop, freeAccountLimits, pruneUnverifiedSpend, spendStatements, tightUnverifiedCreates, unverifiedLimit, unverifiedSummary } from "../src/cloud/unverifiedBackstop";
import { noteFreeNetwork } from "../src/cloud/freeNetworks";
import type { GravityEnv } from "../src/cloud/gravity";
import { blockAccount, unblockAccount } from "../src/cloud/safety";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import { onFreeUnlockCompleted } from "../src/cloud/billing";
import { unlockFreePlanWithCard } from "../src/cloud/freePlanGithub";
import { settleHold, takeParkedHolds } from "../src/cloud/freeModelsBar";
import { recordRevylDayCosts } from "../src/cloud/phoneRevyl";
import { handleNomacWebhook } from "../src/cloud/phones";
import { computeCostMicrosFor } from "../src/cloud/plans";
import { handleCloudRequest } from "../src/cloud/routes";
import { handleSignupAnalyticsRequest } from "../src/signupAnalytics";
import { alertSignupBurst, recordSignupIp } from "../src/cloud/abuseSignals";
import { blockedUsersAmong, isCloudBlocked, newWorkRefusal, sendOwnerAlert } from "../src/cloud/blocks";
import { deletedAccountKey } from "../src/cloud/deletedAccount";
import { handleSurveyRequest } from "../src/surveys/routes";
import type { SurveyOffer } from "../src/surveys/contract";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { d1Over, migratedDb, migrationFiles } from "../../worker-common/test/sqliteD1";
import { sqliteD1 } from "./sqliteD1";

const user = "user_sync";
const site = "https://app.test";
const machineKey = "mac-key";
const day = 86_400_000;
const oid = "1".repeat(40), hidden = "2".repeat(40), main = "refs/heads/main";
const pkt = (s: string) => (new TextEncoder().encode(s).length + 4).toString(16).padStart(4, "0") + s;
const due = () => {
  const deadline = new Date(Date.now() + 31 * day);
  deadline.setUTCMinutes(19);
  return deadline.getTime();
};

async function setup() {
  const db = sqliteD1();
  const refs = [{ name: main, hash: oid }];
  const env = {
    DB: db.DB, CLERK_JWKS_URL: jwksEndpoint(), CLERK_ISSUER: ISSUER, CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLOUD_CHAT_MASTER_KEY: "test-key", ARTIFACTS_NAMESPACE: "test", ARTIFACTS_ACCOUNT_ID: "abc",
    WEB_CLIENT_ORIGIN: site, ARTIFACTS_GIT_HOST: "git-dev.ade-app.dev",
    ARTIFACTS: {
      create: async () => ({}), delete: async (): Promise<boolean> => true,
      get: async () => ({ createToken: async () => ({ plaintext: "art_v2_test" }), info: async () => ({}),
        log: async () => [], listRefs: async () => ({ head: null, refs }), readTree: async () => null, readFile: async () => null }),
    },
  } satisfies CloudEnv & { WEB_CLIENT_ORIGIN: string };
  const authorization = "Bearer " + await mintToken({ sub: user });
  const call = (path: string, body?: object, web = false) => {
    const key = (body as { machineKey?: string } | undefined)?.machineKey;
    const request = new Request("https://directory.test/account/" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      // As the app does, a call names its computer in the header too.
      headers: { authorization, ...(web ? { origin: site } : {}), ...(key ? { "x-ade-machine-key": key } : {}) },
    });
    return path.startsWith("projects") ? handleAccountProjectRequest(request, env) : handleSurveyRequest(request, env);
  };
  return { ...db, env, call, refs };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("isolates project credentials, freezes writes and keeps the original project and address through publication", async () => {
  const { call, env, exec, rows } = await setup();
  exec("insert into machines(user_id,machine_key,name,created_at,last_seen_at) values(?,?,?,0,0)", user, machineKey, "Mac");
  expect((await call("projects/hosted", { name: "New" })).status).toBe(403);
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const input = { name: "New", requestId: crypto.randomUUID() };
  const create = vi.spyOn(env.ARTIFACTS, "create");
  const attempts = await Promise.all([call("projects/hosted", input), call("projects/hosted", input)]);
  expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 201]);
  const { project, remoteUrl } = await attempts[0].json() as HostedCreateResponse;
  expect(await attempts[1].json()).toMatchObject({ project: { id: project.id }, remoteUrl });
  expect(await (await call("projects/hosted", input)).json()).toMatchObject({ project: { id: project.id }, remoteUrl });
  expect(create).toHaveBeenCalledTimes(1);
  expect(rows("select repos_created from daex_hosted_usage_days")).toEqual([{ repos_created: 1 }]);
  const identity = { name: project.name, host: "daex", repoKey: project.repoKey };
  expect(await (await call("projects", identity)).json()).toMatchObject({ created: false, project: { id: project.id } });
  expect((await call("projects", { ...identity, repoKey: "repo:git-dev.ade-app.dev/p/" + "z".repeat(24) })).status).toBe(400);
  expect(await (await call("projects")).json()).toMatchObject({ projects: [] });
  expect(await (await call("projects?hosted=1")).json()).toMatchObject({ projects: [{ id: project.id }] });
  const path = "projects/" + project.id + "/";
  const iconDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
  const metadata = (value: object) => call(path + "metadata", value, true);
  const detected = { iconSource: "detected", iconDataUrl };
  const localProject = await (await call("projects", { name: "Local", host: "local", machineKey,
    repoKey: "local:" + machineKey + ":checkout" })).json() as { project: { id: string } };
  const localIcon = (iconSource: string) => call("projects/" + localProject.project.id + "/metadata", { iconSource, iconDataUrl });
  expect((await localIcon("detected")).status).toBe(403);
  expect(rows("select icon_data_url from account_projects where storage_kind = 'local'")).toEqual([{ icon_data_url: null }]);
  expect((await localIcon("custom")).status).toBe(200);
  for (const url of ["data:image/svg+xml;base64," + btoa("<script/>"), iconDataUrl + "A".repeat(24 * 1024)]) {
    expect((await metadata({ ...detected, iconDataUrl: url })).status).toBe(400);
  }
  // The two runtime pieces that Node does not have: a socket pair, and an answer with status 101.
  const sockets = new Set<unknown>();
  let ready!: () => void;
  const listening = () => new Promise<void>((resolve) => { ready = resolve; });
  vi.stubGlobal("WebSocketPair", function () {
    const client = Object.assign(new EventTarget(), { accept: () => ready(), close: () => sockets.delete(server) });
    const server = { send: (data: string) => client.dispatchEvent(new MessageEvent("message", { data })) };
    return [client, server];
  });
  vi.stubGlobal("Response", class extends Response {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      super(body, init?.status === 101 ? {} : init);
      Object.assign(this, { webSocket: init?.webSocket });
    }
  });
  const channel = new ProjectChanges({
    acceptWebSocket: (socket: unknown) => sockets.add(socket), getWebSockets: () => [...sockets],
  } as unknown as DurableObjectState);
  Object.assign(env, { PROJECT_CHANGES: {
    idFromName: (owner: string) => owner,
    get: (owner: string) => ({
      fetch(url: string, init?: RequestInit) {
        expect(owner).toBe(user);
        return channel.fetch(new Request(url, init));
      },
    }),
  } });
  const before = await (await call("projects?hosted=1")).json() as { cursor: number };
  let open = listening();
  const wake = call("projects/changes?since=" + before.cursor);
  await open;
  expect(await (await metadata(detected)).json()).toMatchObject({ project: detected });
  expect(await (await wake).json()).toEqual({ cursor: before.cursor + 1 });
  expect(sockets.size).toBe(0);
  // A computer that leaves the account takes its folders along: the other clients hear of it at once.
  exec("insert into machines(user_id,machine_key,name,created_at,last_seen_at) values(?,'old-key','Old',0,0)", user);
  exec("insert into account_project_copies values(?,'old-key','checkout',?,'/old',1,0)", user, project.id);
  const authorization = "Bearer " + await mintToken({ sub: user });
  const web = (path: string, method = "GET") => worker.fetch(new Request("https://directory.test/account/" + path, {
    method, headers: { authorization, origin: site },
  }), env as unknown as Parameters<typeof worker.fetch>[1]);
  open = listening();
  const removal = web("projects/changes?since=" + (before.cursor + 1));
  await open;
  await web("machines/old-key", "DELETE");
  expect(await (await removal).json()).toEqual({ cursor: before.cursor + 2 });
  // A removal ends every sign-in from an earlier second: the one of `call` too, on a slow computer.
  exec("delete from revoked_machines");
  // Past the limit on open waits (Cloudflare's own is 32,768), the web app can read a 503: a 200 makes it ask again at once.
  for (let i = 0; i < 32_768; i++) sockets.add({});
  const refused = await web("projects/changes?since=" + (before.cursor + 2));
  expect([refused.status, refused.headers.get("access-control-allow-origin")]).toEqual([503, site]);
  sockets.clear();
  const cleared = await (await metadata({ iconSource: "none" })).json() as { cursor: number };
  expect(await (await metadata(detected)).json()).toMatchObject({
    cursor: cleared.cursor, project: { iconSource: "none", iconDataUrl: null },
  });
  const custom = { iconSource: "custom", iconDataUrl };
  await metadata(custom);
  expect(await (await metadata(detected)).json()).toMatchObject({ project: custom });
  const label = { displayName: "My project" };
  expect(await (await metadata(label)).json()).toMatchObject({ project: label });
  const row = { project_id: project.id, slug: project.stableId!, user_id: user };
  for (const received of [1000, 1000, 300]) await meter(env, row, Date.now(), true, received);
  expect(rows("select size_bytes from daex_hosted_repos")).toEqual([{ size_bytes: 2300 }]);
  expect(rows("select sum(push_bytes) as transferred from daex_hosted_usage_days")).toEqual([{ transferred: 2300 }]);
  const tokenBody = { machineKey, scope: "write" };
  expect((await call(path + "git-token", tokenBody, true)).status).toBe(403);
  const { token } = await (await call(path + "git-token", tokenBody)).json() as GitTokenResponse;
  expect(JSON.stringify(rows("select * from daex_git_tokens"))).not.toContain(token);
  const headers = { authorization: "Basic " + btoa("x:" + token) };
  const info = (url = remoteUrl) => gitProxy(new Request(url + "/info/refs?service=git-receive-pack", { headers }), env);
  expect((await info(remoteUrl.replace(project.stableId!, "a".repeat(24)))).status).toBe(403);
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
  const get = env.ARTIFACTS.get;
  const local = "http://127.0.0.1:9777/git/test/" + project.stableId + ".git";
  env.ARTIFACTS.get = async () => ({ ...await get(), info: async () => ({ remote: local }) });
  expect((await info()).status).toBe(200);
  expect(String(upstream.mock.calls.at(-1)?.[0])).toBe(local + "/info/refs?service=git-receive-pack");
  Object.assign(env, { CLOUD_ENVIRONMENT: "production" });
  expect((await info()).status).toBe(200);
  expect(String(upstream.mock.calls.at(-1)?.[0])).toBe(local.replace("http://127.0.0.1:9777", "https://abc.artifacts.cloudflare.net") + "/info/refs?service=git-receive-pack");
  upstream.mockRestore();
  Object.assign(env, { CLOUD_ENVIRONMENT: undefined });
  const deletion = "1".repeat(40) + " " + "0".repeat(40) + " refs/heads/main\0report-status\n";
  const body = (deletion.length + 4).toString(16).padStart(4, "0") + deletion + "0000";
  expect((await gitProxy(new Request(remoteUrl + "/git-receive-pack", { method: "POST", headers, body }), env)).status).toBe(403);
  expect((await call(path + "publish/start", { targetOwner: "Test", targetName: "Old" })).status).toBe(200);
  await runHostedRepoCleanupCron(env, Date.now() + 16 * 60_000);
  const { moveId } = await (await call(path + "publish/start", { targetOwner: "Test", targetName: "New" })).json() as { moveId: string };
  expect((await call(path + "publish/start", { targetOwner: "Test", targetName: "New" })).status).toBe(409);
  expect(await (await call(path + "publish/freeze", { moveId })).json()).toMatchObject({
    sourceManifest: { [main]: oid }, privateSaveRefs: [],
  });
  expect((await call(path + "remove", { confirmHostedDeletion: true })).status).toBe(409);
  expect(rows("select removed_at from account_projects where id = ?", project.id)).toEqual([{ removed_at: null }]);
  expect(rows("select state from daex_hosted_repos where project_id = ?", project.id)).toEqual([{ state: "frozen_for_publish" }]);
  expect((await info()).status).toBe(401);
  expect((await call(path + "git-token", tokenBody)).status).toBe(403);
  const finish = (verifiedRefs?: object, fastForwardedFrom?: object) =>
    call(path + "publish/switch", { moveId, targetRepoId: 77, verifiedRefs, fastForwardedFrom });
  for (const invalid of [undefined, {}, { [main]: hidden }]) expect((await finish(invalid)).status).toBe(409);
  const tags = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["refs/tags/release-" + i, oid]));
  const result = await finish({ [main]: hidden, ...tags }, { [main]: oid });
  expect(await result.json()).toMatchObject({ project: { id: project.id, ...custom, ...label, stableId: "77", aliases: expect.arrayContaining([project.repoKey]) } });
  expect(await (await call("projects")).json()).toMatchObject({ projects: [{ id: project.id, ...custom, ...label }] });
  expect((await call(path + "publish/abort", { moveId })).status).toBe(409);
  await writeCloudSetting(env, "free_github_gate", "on", null, Date.now());
  await runHostedRepoCleanupCron(env, due());
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "published_locked" }]);
  expect(rows("select github_verified_at from daex_hosted_publish_manifests")).toEqual([{ github_verified_at: null }]);
  expect((await call(path + "git-token", { machineKey, scope: "read" })).status).toBe(200);
  expect((await call(path + "git-token", tokenBody)).status).toBe(403);
  exec("insert into account_erasures(user_id,deleted_at) values(?,?)", user, Date.now());
  expect((await metadata({ iconSource: "none" })).ok).toBe(false);
  expect((await call("projects?hosted=1")).ok).toBe(false);
});

it("gives a new computer its first Git token when it asks just before its registration lands", async () => {
  const { call, env, exec } = await setup();
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const { project } = await (await call("projects/hosted", { name: "New" })).json() as HostedCreateResponse;
  const mint = () => call("projects/" + project.id + "/git-token", { machineKey, scope: "read" });
  let waits = 0;
  let waitedMs = 0;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
    waits += 1;
    waitedMs += ms;
    if (waits === 8) exec("insert into machines(user_id,machine_key,name,created_at,last_seen_at) values(?,?,?,0,0)", user, machineKey, "Cloud");
    queueMicrotask(run);
    return 0;
  }) as never);
  // Never registered: refused after a bounded wait.
  const refused = await mint();
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: "unknown_machine" } });
  expect(waits).toBe(5);
  // Released versions of the app stop listening after 20 s.
  expect(waitedMs).toBeLessThan(10_000);
  expect((await mint()).status).toBe(200);
});

it("retains failed and interrupted creation intents for physical cleanup without exposing a project", async () => {
  const { call, env, rows, exec } = await setup();
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const input = { name: "New", requestId: crypto.randomUUID() };
  let intent: unknown;
  vi.spyOn(env.ARTIFACTS, "create").mockImplementationOnce(async () => {
    intent = rows("select slug, state from daex_hosted_repos where create_request_id = ?", input.requestId);
    throw new Error("lost acknowledgement");
  });
  const remove = vi.spyOn(env.ARTIFACTS, "delete").mockRejectedValue(new Error("provider offline"));
  expect((await call("projects/hosted", input)).status).toBe(503);
  expect(intent).toEqual([{ slug: expect.any(String), state: "creating" }]);
  const [{ slug, state }] = rows("select slug,state from daex_hosted_repos");
  expect(state).toBe("pending_delete");
  vi.spyOn(env.ARTIFACTS, "get").mockRejectedValueOnce(new Error("cannot seed"));
  expect((await call("projects/hosted", { ...input, initialSeed: true })).status).toBe(503);
  const [{ slug: unseeded }] = rows("select slug from daex_hosted_repos where state = 'pending_delete' and slug <> ?", slug);
  expect(remove.mock.calls).toContainEqual([unseeded]);
  expect(rows("select * from account_projects")).toHaveLength(0);
  const tick = due();
  exec(`insert into daex_hosted_repos(project_id,user_id,slug,namespace,state,created_at,updated_at)
    values('interrupted',?,'old','test','creating',0,0),('recent',?,'new','test','creating',?,?)`, user, user, tick, tick);
  remove.mockClear().mockResolvedValue(true);
  await runHostedRepoCleanupCron(env, tick);
  expect(remove.mock.calls.flat().sort()).toEqual([slug, unseeded, "old"].sort());
  expect(rows("select slug from daex_hosted_repos where state <> 'deleted'")).toEqual([{ slug: "new" }]);
  expect((await call("projects/hosted", input)).status).toBe(201);
});

it("gives a new project the one first commit that every computer makes, and Git takes it", async () => {
  const { call, env } = await setup();
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const repo = mkdtempSync(join(tmpdir(), "daex-first-commit-"));
  try {
    const git = (args: string[], input?: Uint8Array) => execFileSync("git", args, { cwd: repo, input });
    git(["init", "-q", "--bare"]);
    const storage = "http://127.0.0.1:9/git/test/";
    const listRefs = async () => ({ head: null, refs: git(["for-each-ref", "--format=%(refname) %(objectname)"]).toString().trim().split("\n").filter(Boolean)
      .map((line) => ({ name: line.split(" ")[0]!, hash: line.split(" ")[1]! })) });
    env.ARTIFACTS.get = (async (slug: string) => ({ remote: storage + slug + ".git", listRefs, createToken: async () => ({ plaintext: "storage" }) })) as unknown as typeof env.ARTIFACTS.get;
    const network = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).startsWith(storage)) return network(input, init);
      return new Response(new Uint8Array(git(["receive-pack", "--stateless-rpc", "."], new Uint8Array(await (init!.body as Blob).arrayBuffer()))));
    });
    expect((await call("projects/hosted", { name: "New", initialSeed: true })).status).toBe(201);
    expect((await listRefs()).refs).toEqual([{ name: main, hash: FIRST_COMMIT.oid }]);
    expect(git(["cat-file", "commit", "main"]).toString()).toBe(FIRST_COMMIT.text);
    git(["fsck", "--strict"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("closes the gate across midnight, meters only unverified spend and groups an IPv6 /64", async () => {
  const { env, exec } = await setup();
  const now = Date.UTC(2026, 11, 8, 23, 59);
  const account = await loadAccount(env, user, now);
  await writeCloudSetting(env, "free_github_gate", "open", null, now);
  for (let i = 1; i <= 4; i++) {
    const request = new Request(site, { headers: { "cf-connecting-ip": "2001:db8::" + i, "x-forwarded-for": "10.0.0." + i } });
    const result = await unverifiedLimit(env, request, await loadAccount(env, "user_" + i, now), "cloud_create", now);
    expect(result.soft).toBe(i === 4);
  }
  for (let i = 1; i <= 11; i++) {
    const result = await unverifiedLimit(env, new Request(site), account, "cloud_create", now);
    expect(result.refusal?.status).toBe(i > 10 ? 429 : undefined);
  }
  await env.DB.batch([
    ...spendStatements(env, account.user_id, "compute", 24_000_000, now),
    ...spendStatements(env, user, "free_models", 26_000_000, now + 120_000),
  ]);
  await evaluateUnverifiedSpendBackstop(env, now + 120_000);
  expect((await readCloudSettings(env)).free_github_gate).toBe("on");
  expect(await tightUnverifiedCreates(env, user, now + 120_000)).toBe(true);
  exec("insert into cloud_free_github_claims values (123,?,?)", user, now);
  await env.DB.batch(spendStatements(env, user, "artifacts", 500, now + 120_000));
  expect((await unverifiedSummary(env, now + 120_000)).totalMicros).toBe(50_000_000);
  expect(await tightUnverifiedCreates(env, user, now + 120_000)).toBe(false);
});

it("more than three Free accounts on one network in a week share the small bar, with GitHub too, and an owner's block covers that network; a paid or exempt account is never counted or held", async () => {
  const { env, exec, rows } = await setup();
  const now = Date.now();
  const from = (ip: string) => new Request(site, { headers: { "cf-connecting-ip": ip } });
  const seen = async (id: string, ip = "203.0.113.50", at = now) => {
    const account = await loadAccount(env, id, now);
    await noteFreeNetwork(env as GravityEnv, from(ip), account, at);
  };
  const tight = async (id: string) => (await freeAccountLimits(env, id, now)).tight;
  await loadAccount(env, "paid_1", now);
  exec("update cloud_accounts set plan = 'paid', paid_plan = 'plus' where user_id = 'paid_1'");
  await seen("paid_1");
  for (let index = 1; index <= 3; index += 1) {
    await seen(`free_${index}`);
    exec("insert into cloud_free_github_claims values (?, ?, ?)", 900 + index, `free_${index}`, now);
  }
  expect([await tight("free_1"), await tight("paid_1")]).toEqual([false, false]);
  await seen("free_4");
  await seen("elsewhere", "198.51.100.77");
  exec("update cloud_accounts set free_github_exempt = 1 where user_id = 'free_4'");
  expect(await Promise.all(["free_1", "free_3", "free_4", "elsewhere", "paid_1"].map(tight))).toEqual([true, true, false, false, false]);
  // New computers keep their usual rules for an account with GitHub.
  expect(await tightUnverifiedCreates(env, "free_1", now)).toBe(false);
  // Away for ten minutes and back: the block is for the network it is on, not the one it left.
  await seen("free_1", "192.0.2.10", now + 600_000);
  await seen("free_1", "203.0.113.50", now + 1_200_000);
  await blockAccount(env, null, "free_1", "test", now + 1_200_000, undefined, { blockIp: true });
  expect(rows("select ip_prefix_hash from cloud_blocks where ip_prefix_hash is not null")).toEqual([{ ip_prefix_hash: await clientPrefixHash(env, from("203.0.113.50")) }]);

  // Anyone can report a computer on this network, so a stranger's report changes nothing. One that joined from it does:
  // its accounts still crowd each other, and no block covers an address that may be DAEX Cloud's own.
  const online = (id: string, ip: string, asn: number) => loadAccount(env, id, now).then((account) =>
    noteFreeNetwork(env as GravityEnv, Object.defineProperty(from(ip), "cf", { value: { asn } }), account, now));
  const computer = (id: string, column: "net_asn" | "join_asn", asn: number) => exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli,
    status, status_changed_at, created_at, ${column}) values (?, ?, 'default', 1, 2, 8, 1000, 'running', ?, ?, ?)`, `i_${id}`, id, now, now, asn);
  computer("stranger", "net_asn", 7922);
  computer("neighbour", "join_asn", 24940);
  const blockedNetwork = async (id: string) => {
    await blockAccount(env, null, id, "test", now, undefined, { blockIp: true });
    return rows("select ip_prefix_hash from cloud_blocks where user_id = ?", id)[0]!.ip_prefix_hash != null;
  };
  for (const [name, ip, asn, covered] of [["home", "203.0.113.60", 7922, true], ["vpn", "203.0.113.61", 24940, false]] as const) {
    for (let index = 1; index <= 4; index += 1) await online(`${name}_${index}`, ip, asn);
    expect([name, await tight(`${name}_1`), await blockedNetwork(`${name}_2`)]).toEqual([name, true, covered]);
  }

  // An account last seen before the upgrade keeps its network, unless it had a cloud computer by then: that address may be DAEX Cloud's own.
  const files = migrationFiles(join(__dirname, "../migrations"));
  const older = d1Over(migratedDb(files.filter((file) => basename(file) < "0156"))());
  for (const [id, at] of [["home", now], ["cloud", now - 60_000]] as const) {
    older.exec("insert into cloud_unverified_ip_accounts values (?, ?, ?)", `net_${id}`, id, now);
    older.insert("cloud_computers", { instance_id: `i_${id}`, user_id: id, type: "default", cpu: 1, memory_gb: 2, disk_gb: 8, multiplier_milli: 1000, status: "sleeping", status_changed_at: at, created_at: at });
  }
  const shared = ["old_1", "old_2", "old_3", "old_4"];
  for (const id of shared) older.exec("insert into cloud_unverified_ip_accounts values (?, ?, ?)", (await clientPrefixHash(env, from("203.0.113.50")))!, id, now);
  for (const file of files.filter((name) => basename(name) >= "0156")) older.native.exec(readFileSync(file, "utf8"));
  const upgraded = { ...env, DB: older.DB };
  for (const id of ["home", "cloud"]) await blockAccount(upgraded, null, id, "test", now, undefined, { blockIp: true });
  // Those rows may be of requests that named no address, all under one hash: they crowd nobody until a device is seen there.
  const held = async () => {
    const limits = [];
    for (const [index, id] of shared.entries()) {
      const account = await loadAccount(upgraded, id, now);
      older.exec("insert or ignore into cloud_free_github_claims values (?, ?, ?)", 950 + index, id, now);
      limits.push((await freeAccountLimits(upgraded, id, now)).tight);
      await noteFreeNetwork(upgraded as GravityEnv, from("203.0.113.50"), account, now);
    }
    return limits;
  };
  expect([await held(), await held()]).toEqual([[false, false, false, false], [true, true, true, true]]);
  expect(older.rows("select user_id, ip_prefix_hash from cloud_blocks order by user_id")).toEqual([{ user_id: "cloud", ip_prefix_hash: null }, { user_id: "home", ip_prefix_hash: "net_home" }]);
});

it("deleting an account and making a new one never empties its network's week or a sign-up burst; what stays names no account and goes when its week ends", async () => {
  const { env, exec, rows } = await setup();
  Object.assign(env, {
    PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "test",
    ACTIVITY_RELAY: { fetch: async () => new Response(null, { status: 204 }) },
  });
  const now = Date.now();
  const request = new Request(site, { headers: { "cf-connecting-ip": "203.0.113.50" } });
  const use = async (id: string, at = now) => {
    const account = await loadAccount(env, id, now);
    await noteFreeNetwork(env as GravityEnv, request, account, at);
    return unverifiedLimit(env, request, account, "free_model_turn", at);
  };
  const ids = Array.from({ length: 19 }, (_, index) => `user_made_${index}`);
  const first = ids[0]!;
  const alert = () => sendOwnerAlert(env, { key: `card_reused:${first}:c`, kind: "card_reused", userId: first, subject: "s", reason: "r" }, now);
  await alert();
  for (const id of ids) {
    await recordSignupIp(env, id, "203.0.113.50", now);
    expect((await use(id)).refusal).toBeNull();
    expect(await eraseAccountData(env, id)).toBeNull();
  }
  // Once deleted, the account's own requests and a webhook sent again add no second row for it. A request already under
  // way at the deletion can: the next run moves it to the same rows, at the later time.
  const late = now + 2 * 3_600_000;
  const deleted = await loadAccount(env, first, now);
  const signupHash = (await recordSignupIp(env, first, "203.0.113.50", now))!;
  await noteFreeNetwork(env as GravityEnv, request, deleted, late);
  for (const table of ["cloud_free_ip_accounts", "cloud_signup_ips"]) expect(rows(`select * from ${table} where user_id not like 'deleted:%'`)).toEqual([]);
  for (const at of [late, now]) {
    await noteFreeNetwork(env as GravityEnv, request, { ...deleted, deleted_at: null }, at);
    exec("insert into cloud_unverified_ip_accounts select ip_prefix_hash, ?, ? from cloud_unverified_ip_accounts limit 1", first, at);
    // Its token can claim a second computer too: the first claim is the one that stays.
    exec("insert into cloud_free_plan_claims (computer_hash, user_id, claimed_at) values (?, ?, ?)", `computer_${at}`, first, at);
    expect(await eraseAccountData(env, first)).toBeNull();
  }
  expect(rows("select computer_hash, user_id from cloud_free_plan_claims")).toEqual([{ computer_hash: `computer_${late}`, user_id: await deletedAccountKey(first) }]);
  // An event the owner was told of before the deletion isn't told again.
  await alert();
  expect(rows("select user_id from cloud_owner_alerts")).toEqual([{ user_id: await deletedAccountKey(first) }]);
  const kept = (await Promise.all(ids.map(async (id) => ({ user_id: await deletedAccountKey(id), at: id === first ? late : now })))).sort((a, b) => a.user_id.localeCompare(b.user_id));
  const network = (table: string, at: string) => rows(`select user_id, ${at} as at from ${table} order by user_id`);
  expect(network("cloud_free_ip_accounts", "seen_at")).toEqual(kept);
  expect(network("cloud_unverified_ip_accounts", "created_at")).toEqual(kept);
  expect(network("cloud_signup_ips", "signed_up_at")).toEqual(kept.map((row) => ({ ...row, at: now })));

  // The twentieth account on that network in a day meets the limit, and the small bar of a crowded one.
  expect((await use("user_again")).refusal?.status).toBe(429);
  exec("update cloud_unverified_ip_accounts set ip_prefix_hash = user_id");
  expect((await freeAccountLimits(env, "user_again", now)).tight).toBe(true);
  // The owner still hears of the burst, and the address in that alert's key goes with the sign-ups.
  await alertSignupBurst(env, "user_again", signupHash, now);
  expect(rows("select * from cloud_owner_alerts where instr(alert_key, ?)", signupHash)).toHaveLength(1);

  await use("user_again", now + day);
  await pruneUnverifiedSpend(env, now + 7 * day + 1);
  expect(rows("select * from cloud_owner_alerts where instr(alert_key, ?)", signupHash)).toEqual([]);
  expect(network("cloud_free_ip_accounts", "seen_at")).toEqual([{ user_id: await deletedAccountKey(first), at: late }, { user_id: "user_again", at: now + day }]);
  expect(rows("select * from cloud_signup_ips")).toEqual([]);
  await pruneUnverifiedSpend(env, now + 9 * day);
  expect([...rows("select * from cloud_free_ip_accounts"), ...rows("select * from cloud_unverified_ip_accounts")]).toEqual([]);
});

/** What the deletion needs besides the database: the push relay it purges last. */
const relay = {
  PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "test",
  ACTIVITY_RELAY: { fetch: async () => new Response(null, { status: 204 }) },
};

it("a deleted account's sign-in that still works never writes its ID by a network, counts there once, and meets the same limits", async () => {
  const { env, exec, rows } = await setup();
  Object.assign(env, relay);
  const now = Date.now();
  const request = new Request(site, { headers: { "cf-connecting-ip": "203.0.113.70" } });
  const use = async (id: string, kind: "cloud_create" | "hosted_create" | "free_model_turn" = "cloud_create") =>
    unverifiedLimit(env, request, await loadAccount(env, id, now), kind, now);
  // One the network counted before its deletion, one that had GitHub (its claim is under its hash by then), and one with no row until after it.
  const ids = ["user_plain", "user_github", "user_new_after"];
  exec("insert into cloud_free_github_claims values (77, 'user_github', ?)", now);
  for (const id of ids.slice(0, 2)) await use(id);
  for (const id of ids) {
    await recordAccountErasure(env.DB, id, now);
    // The app's own delete waits up to a minute for the tick that runs it: the row under its ID doesn't count beside the hash's.
    expect([id, await use(id), rows("select * from cloud_unverified_ip_accounts where user_id = ?", id)]).toEqual([id, { refusal: null, soft: false }, []]);
    expect(await eraseAccountData(env, id)).toBeNull();
    for (const kind of ["cloud_create", "hosted_create", "free_model_turn"] as const) expect(await use(id, kind)).toEqual({ refusal: null, soft: false });
  }
  expect(rows("select user_id from cloud_unverified_ip_accounts order by user_id"))
    .toEqual((await Promise.all(ids.map(deletedAccountKey))).sort().map((user_id) => ({ user_id })));
  expect(rows("select user_id from cloud_free_ip_accounts where user_id not like 'deleted:%'")).toEqual([]);
  // Deleting the account is no way around the tripped spending cap, a crowded network, then a full one.
  exec("insert into cloud_settings (key, value, updated_at) values ('unverified_backstop_tripped_at', '1', ?)", now);
  for (const id of ids) expect(await use(id)).toEqual({ refusal: null, soft: true });
  exec("delete from cloud_settings");
  const crowd = (count: number) => {
    for (let index = 0; index < count; index += 1) exec("insert or ignore into cloud_unverified_ip_accounts select ip_prefix_hash, ?, ? from cloud_unverified_ip_accounts limit 1", `user_crowd_${index}`, now);
  };
  crowd(1);
  expect(await use("user_plain")).toEqual({ refusal: null, soft: true });
  // Its day on DAEX Free Models is held by that network too.
  expect(await freeAccountLimits(env, "user_plain", now)).toEqual({ paid: false, unverified: true, tight: true });
  crowd(17);
  expect((await use("user_plain")).refusal?.status).toBe(429);
  // The deletion removed the launches the hourly limit counts, so it starts nothing at all: from the moment it is recorded, and after the list forgets it.
  await loadAccount(env, "user_going", now);
  await recordAccountErasure(env.DB, "user_going", now);
  exec("delete from account_erasures where user_id = 'user_plain'");
  for (const id of ["user_going", "user_plain"]) {
    for (const what of ["create", "move", "copy", "launch"] as const) expect([id, what, (await newWorkRefusal(env, id, what, now))?.status]).toEqual([id, what, 404]);
  }
});

it("a deleted account's sign-in opens no card page, and a card it has on file unlocks nothing", async () => {
  const { env, exec, rows } = await setup();
  Object.assign(env, relay);
  const now = Date.now();
  const account = "user_card_on_file";
  const authorization = "Bearer " + await mintToken({ sub: account });
  const savedCard = () => Response.json({ id: "x", url: "https://checkout.stripe.test/x", data: [{ id: "pm", card: { fingerprint: "fp_saved" } }] });
  const stripe = vi.fn(async () => savedCard());
  const network = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes("stripe") ? stripe() : network(input, init));
  const ask = async (path: string) => {
    const answer = await handleCloudRequest(new Request("https://directory.test/cloud/billing/" + path, {
      method: "POST", headers: { authorization, "content-type": "application/json" }, body: "{}",
    }), env);
    return [answer.status, ((await answer.json()) as { error?: { code: string } }).error?.code];
  };
  await loadAccount(env, account, now);
  exec("update cloud_accounts set stripe_customer_id = 'cus', free_github_hold = 'no_github', included_milli = 0");
  const before = await loadAccount(env, account, now);
  Object.assign(env, { STRIPE_SECRET_KEY: "sk_test", STRIPE_PLAN_PRICE_ID: "price_plus", STRIPE_EXTRA_HOURS_PRICE_ID: "price_extra" });
  // Deleted while Stripe is asked for its card.
  stripe.mockImplementationOnce(async () => {
    await recordAccountErasure(env.DB, account, now);
    return savedCard();
  });
  expect(await ask("free-unlock")).toEqual([404, "not_found"]);
  stripe.mockClear();
  // Recorded and not run yet, then run and forgotten by the list.
  for (const run of [false, true]) {
    if (run) {
      await deleteCloudAccount(env, account);
      exec("delete from account_erasures");
    }
    for (const path of ["free-unlock", "checkout", "portal"]) expect([run, path, await ask(path)]).toEqual([run, path, [404, "not_found"]]);
    // A request that read the account before its deletion gets no further.
    expect(await unlockFreePlanWithCard(env, { ...before }, "card_on_file", { now, waitUntil: () => undefined })).toBe(false);
  }
  expect(stripe).not.toHaveBeenCalled();
  expect(rows("select free_card_unlocked_at, free_github_hold, included_milli from cloud_accounts")).toEqual([{ free_card_unlocked_at: null, free_github_hold: "no_github", included_milli: 0 }]);
  expect(rows("select user_id from cloud_free_card_claims")).toEqual([{ user_id: await deletedAccountKey(account) }]);
});

/** Accounts with a computer awake for two hours and an iPhone, their deletion, and what the spending backstop counts of them. `broken`: the provider calls that fail. */
async function deletionCosts() {
  const { env, exec, rows } = await setup();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  Object.assign(env, relay, { AGENT37_API_KEY: "test", NOMAC_API_KEY: "test", NOMAC_WEBHOOK_SECRET: "whsec_test", REVYL_PARTNER_API_KEY: "test", STRIPE_SECRET_KEY: "test" });
  const providers: { broken: RegExp | null; buildSeconds: number } = { broken: null, buildSeconds: 100 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (providers.broken?.test(`${init?.method} ${url}`)) return Response.json({}, { status: 500 });
    const instance = init?.method === "DELETE" ? null : /agent37.*\/instances\/([^/?]+)$/.exec(url);
    if (instance) return Response.json({ id: instance[1], status: "running" });
    // Seconds of iPhone builds a day, at $0.001.
    return Response.json({ meters: [{ meter: "ios_build_seconds", unit_price_usd: 0.001 }], usage: [{ feature: "ios_build_seconds", seconds: providers.buildSeconds }] });
  });
  const start = now - 2 * 3_600_000;
  const add = async (id: string, change = "plan = 'free'") => {
    await loadAccount(env, id, now);
    exec(`update cloud_accounts set ${change} where user_id = ?`, id);
    exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, awake_since)
      values (?, ?, 'default', 2, 4, 4, 1000, 'running', ?, ?, ?)`, `inst_${id}`, id, start, start, start);
    exec("insert into cloud_phones (phone_id, user_id, state, created_at, free, updated_at) values (?, ?, 'live', ?, 1, ?)", `ph_${id}`, id, start, start);
  };
  const erase = async (id: string) => {
    await recordAccountErasure(env.DB, id, now);
    return eraseAccountData(env, id);
  };
  /** NoMac's bill for the account's iPhone. */
  const bill = async (id: string, micros: number) => {
    const at = new Date(start).toISOString();
    const raw = JSON.stringify({ id: `evt_${id}_${micros}`, type: "phone.ended", data: { session: {
      id: `ph_${id}`, state: "ended", label: `ade:${id}`, device: "iphone", created_at: at, ready_at: at, cost: { billed_seconds: 60, accrued_microunits: String(micros) },
    } } });
    const t = Math.floor(now / 1000);
    const signature = createHmac("sha256", "whsec_test").update(`${t}.${raw}`).digest("hex");
    expect((await handleNomacWebhook(new Request("https://directory.test/cloud/nomac/webhook", { method: "POST", headers: { "nomac-signature": `t=${t},v1=${signature}` }, body: raw }), env, now)).status).toBe(200);
  };
  const counted = async () => (await unverifiedSummary(env, now)).breakdown;
  return { env, exec, rows, now, start, providers, add, erase, bill, counted, compute: computeCostMicrosFor(now - start, { type: "default", cpu: 2, memoryGb: 4 }) };
}

it("deleting an account doesn't hide what it cost from the spending backstop, which counts it once and names nobody", async () => {
  const { env, exec, rows, now, start, providers, add, erase, bill, counted, compute } = await deletionCosts();
  // Deleted before any tick counted it: the whole stretch, and the phone's bill, which comes later.
  await add("user_unticked");
  expect(await erase("user_unticked")).toBeNull();
  await bill("user_unticked", 70_000);
  expect(await counted()).toMatchObject({ compute, nomac: 70_000 });
  // Counted in part before: the rest of it. A bill is only what the last one left out.
  await add("user_ticked");
  await env.DB.batch(spendStatements(env, "user_ticked", "compute", compute - 1_000, now, `inst_user_ticked:${start}`));
  await bill("user_ticked", 40_000);
  expect(await erase("user_ticked")).toBeNull();
  for (const micros of [70_000, 70_001]) await bill("user_ticked", micros);
  expect(await counted()).toMatchObject({ compute: 2 * compute, nomac: 140_001 });

  // Its iPhone builds are read once more before its workspace goes, again on each try while Revyl refuses. The daily job had read the days before.
  await add("user_builder");
  exec("insert into cloud_phone_revyl (user_id, external_id, created_at, updated_at) values ('user_builder', 'ade-user_builder', ?, ?)", now, now);
  await recordRevylDayCosts(env, [3, 2].map((back) => new Date(now - back * day).toISOString().slice(0, 10)), now);
  // A call on DAEX Free Models that stopped without its cost: the cron asks for that later.
  exec("insert into cloud_free_model_holds (id, day, user_id, micros, created_at, alias, stopped_at) values ('hold', '2026-12-25', 'user_builder', 1, ?, 'model', ?)", now, now);
  providers.broken = /DELETE .*revyl/;
  for (const seconds of [100, 120]) {
    providers.buildSeconds = seconds;
    expect(await erase("user_builder")).toMatchObject({ error: "cloud_delete_failed" });
  }
  providers.broken = null;
  expect(await erase("user_builder")).toBeNull();
  await bill("user_builder", 9);
  const [hold] = await takeParkedHolds(env as GravityEnv, now, 1);
  await settleHold(env as GravityEnv, hold!, "model", 250_000, await readCloudSettings(env), now, () => undefined);
  expect(await counted()).toMatchObject({ compute: 3 * compute, nomac: 140_010, revyl: 480_000, free_models: 250_000 });

  // The deletion lands while a bill is being written.
  await add("user_crossing");
  const [prepare, batch] = [env.DB.prepare.bind(env.DB), env.DB.batch.bind(env.DB)];
  let writing = false;
  env.DB.prepare = (sql) => {
    writing ||= sql.includes("insert into cloud_phones ");
    return prepare(sql);
  };
  env.DB.batch = async (statements) => {
    if (writing) {
      Object.assign(env.DB, { prepare, batch });
      expect(await erase("user_crossing")).toBeNull();
    }
    return batch(statements);
  };
  await bill("user_crossing", 5);
  expect(await counted()).toMatchObject({ compute: 4 * compute, nomac: 140_015 });
  expect(rows("select * from cloud_unverified_account_spend")).toEqual([]);
  expect(rows("select * from cloud_unverified_meters where user_id not like 'deleted:%'")).toEqual([]);
});

it.each([
  ["a paid plan", "plan = 'paid', stripe_status = 'active', stripe_subscription_id = 'sub'"],
  ["a gifted plan", "comp_plan = 'pro'"],
  ["GitHub", undefined],
])("deleting an account with %s adds nothing to the spending backstop, also when its steps fail and run again", async (_name, change) => {
  const { exec, providers, now, start, add, erase, bill, counted } = await deletionCosts();
  const id = "user_not_counted";
  await add(id, change);
  if (!change) exec("insert into cloud_free_github_claims values (78, ?, ?)", id, now);
  // What was counted while it had none of these.
  exec("insert into cloud_unverified_meters values (?1, 'nomac', 'ph_' || ?1, 1, ?3), (?1, 'compute', 'inst_' || ?1 || ':' || ?2, 1, ?3)", id, start, now);
  // What says that it isn't counted goes while its computer, then its phone, is still under its ID.
  for (const [index, broken] of [/agent37/, /nomac/, null].entries()) {
    providers.broken = broken;
    expect(await erase(id)).toEqual(broken ? expect.objectContaining({ error: "cloud_delete_failed" }) : null);
    await bill(id, 40_000 + index);
  }
  expect(Object.values(await counted()).filter(Boolean)).toEqual([]);
});

it("a blocked account that deletes itself stays blocked for the sign-in that still works, through the deletion's repeats and until the owner unblocks it", async () => {
  const { env, exec, rows } = await setup();
  Object.assign(env, relay);
  const blocked = "user_blocked_then_gone";
  const authorization = "Bearer " + await mintToken({ sub: blocked });
  const launch = async () => {
    const answer = await handleCloudRequest(new Request("https://directory.test/cloud/launches", {
      method: "POST", headers: { authorization, "content-type": "application/json" }, body: "{}",
    }), env);
    return ((await answer.json()) as { error: { code: string } }).error.code;
  };
  await loadAccount(env, blocked, Date.now());
  await blockAccount(env, null, blocked, "spam", Date.now());
  expect(await launch()).toBe("account_blocked");
  await recordAccountErasure(env.DB, blocked, Date.now());
  expect(await eraseAccountData(env, blocked)).toBeNull();
  expect(await launch()).toBe("account_blocked");
  exec("update account_erasures set next_run_at = 1");
  await runAccountErasureRepeats(env, Date.now());
  expect([await launch(), rows("select user_id from cloud_blocks")]).toEqual(["account_blocked", [{ user_id: await deletedAccountKey(blocked) }]]);
  // The minute tick finds it too, for a computer whose stop or delete failed.
  expect(await blockedUsersAmong(env, [blocked, "user_other"])).toEqual(new Set([blocked]));
  await unblockAccount(env, null, blocked, Date.now());
  expect(await launch()).not.toBe("account_blocked");
});

it("Clerk's sign-up webhook sent again after the account's deletion raises the burst alarm under its hash: no alert, event or email has its ID", async () => {
  const { env, exec, rows } = await setup();
  const signingKey = Buffer.from("clerk-webhook-secret-for-this-test");
  Object.assign(env, relay, { CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${signingKey.toString("base64")}`, RESEND_API_KEY: "resend", CLOUD_ALERT_EMAIL: "owner@example.test" });
  const emails: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    emails.push(String(init?.body));
    return Response.json({ id: "email" });
  });
  const now = Date.now();
  const signUp = async (id: string, createdAt = now) => {
    const body = JSON.stringify({ type: "user.created", data: { id, created_at: createdAt }, event_attributes: { http_request: { client_ip: "203.0.113.71" } } });
    const at = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", signingKey).update(`msg_${id}.${at}.${body}`).digest("base64");
    await handleSignupAnalyticsRequest(new Request("https://directory.test/webhooks/clerk", {
      method: "POST", headers: { "svix-id": `msg_${id}`, "svix-timestamp": at, "svix-signature": `v1,${signature}` }, body,
    }), env as never);
  };
  const gone = "user_deleted_before_retry";
  for (let index = 0; index < 4; index += 1) await signUp(`user_burst_${index}`);
  await loadAccount(env, gone, now);
  // Past the day the deletion repeats: nothing cleans what is written from here on.
  expect(await eraseAccountData(env, gone)).toBeNull();
  expect(rows("select * from account_erasures")).toEqual([]);
  await signUp(gone);
  const key = await deletedAccountKey(gone);
  expect(rows("select user_id from cloud_owner_alerts where kind = 'signup_burst'")).toEqual([{ user_id: key }]);
  expect(rows("select user_id from cloud_abuse_events")).toEqual([{ user_id: key }]);
  expect(emails).toHaveLength(1);
  expect(emails[0]).toContain(key);
  expect(JSON.stringify([emails, rows("select * from cloud_owner_alerts"), rows("select * from cloud_abuse_events")])).not.toContain(gone);

  // The command in that email blocks the account it names, under the same key, though it never had a DAEX Cloud row.
  exec("delete from cloud_accounts where user_id = ?", gone);
  for (const named of [gone, key]) await blockAccount(env, null, named, "signup_burst", now);
  expect(rows("select user_id from cloud_blocks")).toEqual([{ user_id: key }]);
  // A row made for it now is a deleted account's from the start, by the sign-up kept under its hash.
  expect((await loadAccount(env, gone, now)).deleted_at).toBe(now);

  // More than a day late, nothing may know any more that the account is deleted: the address isn't stored.
  await signUp("user_day_late", now - day - 60_000);
  expect(rows("select * from cloud_signup_ips where user_id = 'user_day_late'")).toEqual([]);
});

it("an alert the account's deletion overlaps goes out once and is kept once, under the hash", async () => {
  const { env, rows } = await setup();
  Object.assign(env, relay, { RESEND_API_KEY: "resend", CLOUD_ALERT_EMAIL: "owner@example.test" });
  const now = Date.now();
  const emails: string[] = [];
  let answer = async () => Response.json({ id: "email" });
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    emails.push(String(init?.body));
    return answer();
  });
  const alert = (id: string, at = now) => sendOwnerAlert(env, {
    key: `card_reused:${id}:c`, kind: "card_reused", userId: id, subject: "s", reason: `Tried again for account ${id}.`, counts: { Holder: id }, abuse: true,
  }, at);
  const keptOnce = async (id: string) => {
    const key = await deletedAccountKey(id);
    expect(rows("select alert_key, user_id, sent_at is not null as sent from cloud_owner_alerts where user_id in (?, ?)", id, key)).toEqual([{ alert_key: `card_reused:${key}:c`, user_id: key, sent: 1 }]);
    expect(rows("select user_id from cloud_abuse_events where user_id in (?, ?)", id, key)).toEqual([{ user_id: key }]);
    expect(JSON.stringify(rows("select * from cloud_abuse_events"))).not.toContain(id);
  };

  // Sent, and seen again once the deletion is recorded but hasn't run.
  await alert("user_sent");
  await recordAccountErasure(env.DB, "user_sent", now);
  await alert("user_sent");
  expect(emails).toHaveLength(1);
  expect(await eraseAccountData(env, "user_sent")).toBeNull();
  await keptOnce("user_sent");

  // Its email fails, before the deletion and while it waits to run; the try after it is the one that lands, and it names no ID.
  answer = async () => new Response("{}", { status: 500 });
  await alert("user_failed");
  await recordAccountErasure(env.DB, "user_failed", now);
  await alert("user_failed");
  answer = async () => Response.json({ id: "email" });
  expect(await eraseAccountData(env, "user_failed")).toBeNull();
  emails.length = 0;
  await alert("user_failed");
  expect(emails).toHaveLength(1);
  expect(emails[0]).not.toContain("user_failed");
  await keptOnce("user_failed");

  // The deletion runs while the email is on its way. One that landed: a later look, past the time an unsent try is given
  // up, sends no second. One that failed: the next look sends it at once.
  for (const [id, status, sends] of [["user_during", 200, 1], ["user_during_failed", 500, 2]] as const) {
    answer = async () => {
      answer = async () => Response.json({ id: "email" });
      await recordAccountErasure(env.DB, id, now);
      expect(await eraseAccountData(env, id)).toBeNull();
      return Response.json({ id: "email" }, { status });
    };
    emails.length = 0;
    await alert(id);
    await alert(id, status === 200 ? now + 3_600_000 : now);
    expect(emails).toHaveLength(sends);
    await keptOnce(id);
  }
});

it("a card page Stripe reports after the account's deletion claims no card and alarms nobody, its own earlier claim included", async () => {
  const { env, exec, rows } = await setup();
  const stripe = vi.fn(async () => Response.json({ id: "seti", status: "succeeded", payment_method: { id: "pm", card: { fingerprint: "fp_new" } } }));
  vi.stubGlobal("fetch", stripe);
  Object.assign(env, { STRIPE_SECRET_KEY: "sk_test" });
  const now = Date.now();
  const finish = (id: string) => onFreeUnlockCompleted(env, {
    id: `cs_${id}`, status: "complete", setup_intent: "seti", client_reference_id: id, metadata: { ade_user_id: id, ade_purpose: "free_unlock" },
  }, now, undefined);
  const written = () => [rows("select card_fingerprint, user_id from cloud_free_card_claims"), rows("select * from cloud_owner_alerts"), rows("select * from cloud_abuse_events")];
  // Deleted for good, deleted a moment ago (its row not marked yet), and one with no row left.
  for (const id of ["user_long_gone", "user_just_gone"]) await loadAccount(env, id, now);
  exec("update cloud_accounts set deleted_at = 1 where user_id = 'user_long_gone'");
  exec("insert into account_erasures (user_id, deleted_at) values ('user_just_gone', ?)", now);
  for (const id of ["user_long_gone", "user_just_gone", "user_no_row"]) expect([id, await finish(id), written()]).toEqual([id, false, [[], [], []]]);
  const own = { card_fingerprint: "fp_new", user_id: await deletedAccountKey("user_long_gone") };
  exec("insert into cloud_free_card_claims (card_fingerprint, user_id, claimed_at) values (?, ?, 1)", own.card_fingerprint, own.user_id);
  expect([await finish("user_long_gone"), written()]).toEqual([false, [[own], [], []]]);
  expect(stripe).not.toHaveBeenCalled();
  expect(rows("select user_id from cloud_accounts order by user_id")).toEqual([{ user_id: "user_just_gone" }, { user_id: "user_long_gone" }]);
});

it("an owner's block of a deleted account finds the block it has, adds the network to it, and never leaves the ID", async () => {
  const { env, exec, rows } = await setup();
  Object.assign(env, relay);
  const now = Date.now();
  const id = "user_blocked_twice";
  const key = await deletedAccountKey(id);
  const request = new Request(site, { headers: { "cf-connecting-ip": "203.0.113.72" } });
  const block = (userId = id) => blockAccount(env, null, userId, "spam", now, undefined, { blockIp: true });
  const listed = () => rows("select user_id, ip_prefix_hash is not null as network from cloud_blocks");
  const events = () => rows("select user_id from cloud_abuse_events where kind = 'account_blocked'");
  await blockAccount(env, null, id, "spam", now);
  await noteFreeNetwork(env as GravityEnv, request, await loadAccount(env, id, now), now);
  await recordAccountErasure(env.DB, id, now);
  expect(await eraseAccountData(env, id)).toBeNull();
  // The deletion still repeats: the same block, now with its network, and no second event.
  expect(await block()).toMatchObject({ alreadyBlocked: true, networkBlocked: true });
  expect([listed(), events()]).toEqual([[{ user_id: key, network: 1 }], [{ user_id: key }]]);
  // First blocked while it repeats: under the hash at once. A row an earlier version left under the ID moves there.
  exec("delete from cloud_blocks");
  expect(await block()).toMatchObject({ alreadyBlocked: false });
  expect(listed()).toEqual([{ user_id: key, network: 1 }]);
  exec("update cloud_blocks set user_id = ?", id);
  expect(await block()).toMatchObject({ alreadyBlocked: true });
  expect(listed()).toEqual([{ user_id: key, network: 1 }]);

  // Clerk no longer has it and DAEX Cloud never had a row for it: under the hash. One with a row is read by its ID until its deletion comes.
  exec("delete from cloud_blocks");
  exec("delete from cloud_abuse_events");
  Object.assign(env, { CLERK_SECRET_KEY: "sk_test_clerk" });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  await loadAccount(env, "user_has_row", now);
  for (const missing of ["user_never_had_row", "user_has_row"]) await blockAccount(env, null, missing, "spam", now);
  // Clerk can't say: one with no row is listed as if it were gone, and is refused all the same.
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
  await blockAccount(env, null, "user_clerk_down", "spam", now);
  expect(await isCloudBlocked(env, "user_clerk_down")).toBe(true);
  // Alive after all: its late sign-up and its row are its own, and with a row a block goes by its ID again, whatever is still kept under its hash.
  await recordSignupIp(env, "user_clerk_down", "203.0.113.73", now);
  expect((await loadAccount(env, "user_clerk_down", now)).deleted_at).toBeNull();
  await blockAccount(env, null, "user_clerk_down", "spam", now);
  const expected = [{ user_id: await deletedAccountKey("user_never_had_row") }, { user_id: "user_has_row" }];
  expect(rows("select user_id from cloud_blocks order by id")).toEqual([...expected, { user_id: "user_clerk_down" }]);
  expect(events()).toEqual([...expected, { user_id: await deletedAccountKey("user_clerk_down") }]);
});

it("migration 0160 takes the ID of an account deleted before it out of what its deletion kept", async () => {
  const files = migrationFiles(join(__dirname, "../migrations"));
  const older = d1Over(migratedDb(files.filter((file) => basename(file) < "0160"))());
  const [first, second, live] = ["user_first", "user_second", "user_live"];
  const [firstGone, secondGone] = [await deletedAccountKey(first), await deletedAccountKey(second)];
  for (const id of [first, second, live]) {
    await loadAccount({ DB: older.DB } as CloudEnv, id, 1);
    if (id !== live) older.exec("update cloud_accounts set deleted_at = 1 where user_id = ?", id);
  }
  const alert = (key: string, user: string | null) => older.insert("cloud_owner_alerts", { alert_key: key, kind: "card_reused", user_id: user, created_at: 1 });
  const event = (user: string, holder: string, name: string) => older.insert("cloud_abuse_events", { user_id: user, kind: "card_reused", created_at: 1,
    detail_json: JSON.stringify({ reason: `held by ${holder}, tried by ${name}`, "Account that holds the card": holder }) });
  alert(`card_reused:${first}:c`, firstGone);
  alert(`card_reused:${live}:c`, live);
  alert("free_cap:2026-12:5:50", null);
  event(secondGone, first, second);
  event(live, first, live);
  event(firstGone, live, first);
  event(live, live, live);
  for (const [id, listed] of [[first, firstGone], [second, second], [live, live]] as const) {
    older.exec("insert into cloud_mac_testers values (?, 'person@example.com', 1)", id);
    older.exec("insert into cloud_mac_sessions (session_id, instance_id, user_id, created_at, cost_micros) values (?, ?, ?, 1, 7)", `s_${id}`, `i_${id}`, id);
    older.insert("cloud_computers", { instance_id: `i_${id}`, user_id: listed, type: "default", cpu: 1, memory_gb: 2, disk_gb: 8, multiplier_milli: 1000, status: "stopped", status_changed_at: 1, created_at: 1 });
  }
  for (let run = 0; run < 2; run += 1) older.native.exec(readFileSync(files.find((file) => basename(file).startsWith("0160"))!, "utf8"));
  expect(older.rows("select alert_key as key from cloud_owner_alerts order by key")).toEqual(
    [`card_reused:${firstGone}:c`, `card_reused:${live}:c`, "free_cap:2026-12:5:50"].map((key) => ({ key })));
  expect(older.rows("select json_extract(detail_json, '$.reason') as reason from cloud_abuse_events order by id")).toEqual(
    [["(deleted)", secondGone], ["(deleted)", live], [live, firstGone], [live, live]].map(([holder, name]) => ({ reason: `held by ${holder}, tried by ${name}` })));
  // A Mac whose computer still has the account's ID is left to the deletion that is still running.
  expect(older.rows("select user_id, cost_micros from cloud_mac_sessions order by session_id")).toEqual([firstGone, live, second].map((user_id) => ({ user_id, cost_micros: 7 })));
  expect(older.rows("select user_id from cloud_mac_testers")).toEqual([{ user_id: live }]);
});

it("serializes competing survey surfaces, redelivers one receipt and never stores the submitted text", async () => {
  const { env, call, exec, rows } = await setup();
  Object.assign(env, { POSTHOG_PROJECT_TOKEN: "test", POSTHOG_HOST: "https://analytics.test" });
  const offer = (web: boolean) => call("surveys/offer", { launchId: crypto.randomUUID(), consent: true }, web);
  expect(await (await offer(false)).json()).toBeNull();
  exec("update account_survey_history set first_seen_at = ?", Date.now() - 4 * day);
  const captures: string[] = [];
  let failShown = true;
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (!String(url).startsWith("https://analytics.test")) return real(url, init);
    if (String(url).includes("/flags/")) return Response.json({ flags: { "surveys-real-users": { enabled: true } } });
    if (String(url).includes("/api/surveys/")) return Response.json({ surveys: [{
      id: "invalid", name: "[ade:early] Duplicate IDs", start_date: "2025-02-01", type: "api",
      questions: [{ id: "q", type: "rating", scale: 5, question: "How?" }, { id: "q", type: "open", question: "Why?" }],
    }, {
      id: "s1", name: "[ade:early] Feedback", start_date: "2025-01-01", type: "api",
      questions: [{ id: "q", type: "rating", scale: 5, question: "How?" }, { id: "text", type: "open", question: "Why?" }],
    }] });
    if (failShown) {
      failShown = false;
      return new Response(null, { status: 503 });
    }
    if (captures.length === 1 && String(init?.body).includes('"$survey_response_q":"1"')) return new Response("down", { status: 503 });
    captures.push(String(init?.body));
    return Response.json({ status: 1 });
  });
  const offers = await Promise.all([offer(true), offer(false)].map(async (op) => (await op).json() as Promise<SurveyOffer | null>));
  expect(offers.filter(Boolean)).toHaveLength(1);
  expect((offers[0] ?? offers[1])?.survey.id).toBe("s1");
  const web = !!offers[0];
  const input = { offerId: (offers[0] ?? offers[1])!.offerId, consent: true, surveyId: "s1" };
  const send = { ...input, kind: "sent", eventId: crypto.randomUUID(), answers: { q: "4", text: "Feedback from alice@example.com with ghp_abcdefghijklmnopqrstuvwxyz0123456789" } };
  expect((await call("surveys/event", send, web)).status).toBe(409);
  const shown = { ...input, kind: "shown", eventId: crypto.randomUUID() };
  expect((await call("surveys/event", shown, web)).status).toBe(503);
  expect(rows("select state from account_survey_offers")).toEqual([{ state: "reserved" }]);
  expect(rows("select * from account_survey_seen")).toHaveLength(0);
  expect(rows("select last_shown_at from account_survey_history")).toEqual([{ last_shown_at: 0 }]);
  expect(await (await offer(!web)).json()).toBeNull();
  expect((await call("surveys/event", shown, web)).status).toBe(200);
  expect(rows("select survey_id from account_survey_seen")).toEqual([{ survey_id: "s1" }]);
  expect((await call("surveys/event", { ...send, answers: { q: "4", text: "x".repeat(2001) } }, web)).status).toBe(400);
  expect((await call("surveys/event", { ...send, answers: { ...send.answers, q: "1" } }, web)).status).toBe(503);
  const receipt = await (await call("surveys/event", send, web)).json();
  expect(receipt).toMatchObject({ accepted: true });
  expect(await (await call("surveys/event", send, web)).json()).toEqual(receipt);
  expect((await call("surveys/event", { ...send, answers: { q: "1" } }, web)).status).toBe(409);
  expect(await (await offer(!web)).json()).toBeNull();
  expect(captures).toHaveLength(2);
  const sentPayload = JSON.parse(captures[1]) as { properties: Record<string, unknown> };
  expect(sentPayload.properties).toMatchObject({
    $survey_name: "[ade:early] Feedback",
    $survey_response: "4",
    $survey_response_q: "4",
  });
  expect(String(sentPayload.properties.$survey_response_text)).toContain("Feedback from [email]");
  expect(captures.join("")).not.toMatch(/alice@example\.com|ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
  expect(JSON.stringify(rows("select * from account_survey_events"))).not.toContain("Feedback");
});

async function hosted() {
  const db = await setup();
  await writeCloudSetting(db.env, "free_github_gate", "open", null, Date.now());
  db.exec("insert into machines(user_id,machine_key,name,created_at,last_seen_at) values(?,?,?,0,0)", user, machineKey, "Mac");
  const { project, remoteUrl } = await (await db.call("projects/hosted", { name: "Local label" })).json() as HostedCreateResponse;
  const path = "projects/" + project.id + "/";
  const token = async (scope: "read" | "write") => {
    const res = await db.call(path + "git-token", { machineKey, scope });
    expect(res.status).toBe(200);
    return { authorization: "Bearer " + (await res.json() as GitTokenResponse).token };
  };
  return { ...db, project, remoteUrl, path, token };
}

it("removing a hosted project stops writes, preserves the cleanup deadline on retry and allows recovery until purge", async () => {
  const { env, path, project, call, exec, rows, token } = await hosted();
  const readd = () => call("projects", { name: project.name, host: "daex", repoKey: project.repoKey });
  await token("write");
  await token("read");
  expect((await call(path + "publish/start", { targetOwner: "owner", targetName: "target" })).ok).toBe(true);
  exec("insert into daex_hosted_cleanup(project_id, failures) values (?, 1)", project.id);
  // A legacy client only warned about list removal.
  for (const body of [{}, { confirmHostedDeletion: "true" }]) {
    const legacy = await call(path + "remove", body, true);
    expect(legacy.status).toBe(409);
    expect(await legacy.json()).toMatchObject({ error: { code: "hosted_confirmation_required" } });
  }
  expect(rows("select state, delete_after_at from daex_hosted_repos")).toEqual([{ state: "active", delete_after_at: null }]);
  expect(rows("select removed_at from account_projects where id = ?", project.id)).toEqual([{ removed_at: null }]);
  const remove = () => call(path + "remove", { confirmHostedDeletion: true }, true);
  const removed = await remove();
  expect(removed.status).toBe(200);
  const { project: { removedAt } } = await removed.json() as { project: { removedAt: number } };
  expect(rows("select state, delete_after_at from daex_hosted_repos")).toEqual([{ state: "pending_delete", delete_after_at: removedAt + GRACE_MS }]);
  expect(rows("select project_id from daex_hosted_cleanup")).toEqual([]);
  expect(rows("select scope from daex_git_tokens where revoked_at is null")).toEqual([{ scope: "read" }]);
  expect(rows("select state from daex_hosted_repo_publish_moves")).toEqual([{ state: "aborted" }]);
  exec("update daex_hosted_repos set delete_after_at = 1");
  expect((await remove()).ok).toBe(true);
  expect(rows("select delete_after_at from daex_hosted_repos")).toEqual([{ delete_after_at: 1 }]);
  await token("read");
  expect(await (await readd()).json()).toMatchObject({ revived: true, project: { id: project.id, removedAt: null } });
  expect(rows("select state, delete_after_at from daex_hosted_repos")).toEqual([{ state: "active", delete_after_at: null }]);
  await runHostedRepoCleanupCron(env, due());
  await token("write");
  expect((await remove()).ok).toBe(true);
  vi.spyOn(env.ARTIFACTS, "delete").mockResolvedValueOnce(false);
  await runHostedRepoCleanupCron(env, due());
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "pending_delete" }]);
  await token("read");
  expect((await call(path + "restore-hosted", {})).ok).toBe(true);
  expect((await call(path + "delete-hosted", {})).ok).toBe(true);
  await runHostedRepoCleanupCron(env, due());
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "deleted" }]);
  expect((await readd()).ok).toBe(false);
  expect(rows("select removed_at from account_projects")[0].removed_at).not.toBeNull();
});

it("pins an unrelated default tip before receive-pack and refuses oversized or client-written recovery refs", async () => {
  const { env, remoteUrl, token, refs } = await hosted();
  const headers = await token("write");
  const update = (ref: string) => gitProxy(new Request(remoteUrl + "/git-receive-pack", {
    method: "POST", headers, body: pkt(oid + " " + hidden + " " + ref + "\0report-status\n") + "0000",
  }), env);
  const sent: string[] = [];
  const prefix = "refs/daex/recovery/main/";
  for (let i = 0; i < 10; i++) refs.push({ name: prefix + "100000000000" + i, hash: oid });
  let reject = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const command = (await new Response(init?.body).text()).slice(4).split("\0")[0];
    sent.push(command);
    const [old, next, ref] = command.split(" ");
    if (ref === main && reject) return new Response(pkt("unpack ok\n") + pkt("ng " + ref + " denied\n") + "0000");
    if (ref === main) refs[0].hash = hidden;
    else if (old === "0".repeat(40)) refs.push({ name: ref, hash: next });
    else if (next === "0".repeat(40)) {
      const index = refs.findIndex((entry) => entry.name === ref && entry.hash === old);
      if (index >= 0) refs.splice(index, 1);
    }
    return new Response(pkt("unpack ok\n") + pkt("ok " + ref + "\n") + "0000");
  });
  expect((await update("refs/heads/" + "\u00e9".repeat(121))).status).toBe(400);
  expect((await update("refs/daex/recovery/main/overwrite")).status).toBe(403);
  for (const ref of ["refs/daex/recovery", "refs/notes/comments", "refs/daex/other"]) expect((await update(ref)).status).toBe(403);
  const original = refs.slice();
  expect(await (await update(main)).text()).toContain("ng " + main);
  expect(refs).toEqual(original);
  reject = false;
  sent.length = 0;
  const result = await update(main);
  expect(result.status).toBe(200);
  await result.text();
  expect(sent).toEqual([expect.stringContaining("0".repeat(40) + " " + oid + " " + prefix), oid + " " + hidden + " " + main,
    oid + " " + "0".repeat(40) + " " + prefix + "1000000000000"]);
  expect(refs.filter(({ name }) => name.startsWith(prefix))).toHaveLength(10);
});

async function github() {
  const db = await hosted();
  const { env, call, path } = db;
  const runtime = await githubAppRuntime(Object.assign(env, {
    GITHUB_APP_CLIENT_ID: "test", GITHUB_APP_CLIENT_SECRET: "test", GITHUB_APP_TOKEN_KEY: btoa("x".repeat(32)),
  }));
  await saveGrant(runtime!, user, { login: "owner", id: 1 }, {
    accessToken: "test", accessExpiresAt: Date.now() + 90 * day, refreshToken: null, refreshExpiresAt: null,
  }, "web_flow", Date.now());
  const source = { [main]: oid, "refs/heads/topic": oid, "refs/tags/release": oid } as Record<string, string>;
  const remote: Record<string, string> = {};
  const repo = { id: 33, name: "target", owner: { login: "owner" }, private: true };
  const fault = { beforePack: async () => {}, nameTaken: false, changed: false, omitTag: false, lostResponse: false, oversized: false, deleted: false, compare: "ahead", creates: 0 };
  const transfers: string[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1") return original(input, init);
    if (url.pathname === "/user/installations") return Response.json({ installations: [
      { account: { login: "owner" }, permissions: { repository_creation: "write" } },
    ] });
    if (url.pathname === "/user/repos") {
      fault.creates++;
      return Response.json(repo, { status: fault.nameTaken ? 422 : 201 });
    }
    if (url.pathname === "/repos/owner/target") {
      if (fault.changed) delete remote[main];
      return Response.json(repo, { status: fault.deleted ? 404 : 200 });
    }
    if (url.pathname === "/repos/owner/target/compare/" + oid + "..." + hidden) return Response.json({ status: fault.compare });
    if (url.pathname.endsWith("/info/refs")) {
      const service = url.searchParams.get("service");
      const refs = url.hostname.endsWith(".artifacts.cloudflare.net") ? source : remote;
      const ad = Object.entries(refs).map(([ref, hash], i) =>
        pkt(hash + " " + ref + (i ? "" : "\0report-status") + "\n")).join("");
      return new Response(pkt("# service=" + service + "\n") + "0000"
        + (ad || pkt("0".repeat(40) + " capabilities^{}\0report-status atomic\n")) + "0000");
    }
    if (url.pathname.endsWith("/git-upload-pack")) {
      await fault.beforePack();
      transfers.push(await new Response(init?.body).text());
      return new Response("0008NAK\nPACK" + "x".repeat(32), fault.oversized ? { headers: { "content-length": "50000000" } } : {});
    }
    if (!url.pathname.endsWith("/git-receive-pack")) throw new Error("Unexpected Git request");
    const push = await new Response(init?.body).text();
    transfers.push(push);
    const sent = [...push.matchAll(/0{40} ([0-9a-f]{40}) (refs\/[^\0\n]+)/g)];
    for (const [, hash, ref] of sent) remote[ref] = hash;
    if (fault.lostResponse) throw new Error("connection dropped after receive");
    return new Response(pkt("unpack ok\n") + sent.map(([, , ref]) => ref).filter((ref) => !fault.omitTag || !ref.startsWith("refs/tags/")).map((ref) => pkt("ok " + ref + "\n")).join("") + "0000");
  });
  const publish = (options = {}) => call(path + "publish-direct", { name: "target", isPrivate: true, ...options }, true);
  return { ...db, fault, repo, source, remote, transfers, publish, remove: vi.spyOn(env.ARTIFACTS, "delete") };
}

it("retains unique private saves through a lost push acknowledgement, retry and cleanup until owner acknowledgement", async () => {
  const { env, project, path, remoteUrl, call, rows, source, remote, fault, transfers, token, publish, remove } = await github();
  const recovery = "refs/daex/recovery/main/123";
  source[recovery] = hidden;
  const save = "refs/daex/save/lane/mac";
  source[save] = hidden;
  fault.lostResponse = true;
  expect((await publish()).status).toBe(502);
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "active" }]);
  const [move] = rows("select move_id, target_github_repo_id, transfer_phase from daex_hosted_repo_publish_moves join daex_hosted_publish_manifests using(move_id)");
  expect(move).toMatchObject({ target_github_repo_id: 33, transfer_phase: "pushing" });
  expect(remote[save]).toBeUndefined();
  expect(transfers.join("")).not.toMatch(/refs\/daex|2{40}/);
  expect(transfers[1]).toContain("report-status atomic");
  expect(transfers[0].match(/want /g)).toHaveLength(1);
  fault.oversized = true; // A completed push must not require another source pack.
  const result = await (await publish({ resumeMoveId: move.move_id })).json() as { moveId: string };
  expect(result).toMatchObject({ state: "pushed", retainedPrivateSaves: [recovery, save], project: { id: project.id, name: "target" } });
  expect(fault.creates).toBe(1);
  expect(transfers.filter((body) => body.includes("PACK"))).toHaveLength(1);
  expect(rows("select delete_after_at - published_at as grace from daex_hosted_repos")).toEqual([{ grace: 30 * day }]);
  const now = due();
  await runHostedRepoCleanupCron(env, now);
  expect(remove).not.toHaveBeenCalled();
  const read = await gitProxy(new Request(remoteUrl + "/info/refs?service=git-upload-pack", { headers: await token("read") }), env);
  expect(await read.text()).toContain(hidden + " " + save);
  expect((await call(path + "publish/acknowledge-private-saves", { moveId: result.moveId, acknowledge: true })).ok).toBe(true);
  source["refs/heads/late"] = hidden;
  await runHostedRepoCleanupCron(env, now + day);
  delete source["refs/heads/late"];
  source[recovery] = "3".repeat(40);
  await runHostedRepoCleanupCron(env, now + 2 * day);
  source[recovery] = hidden;
  fault.changed = true;
  await runHostedRepoCleanupCron(env, now + 3 * day);
  expect(remove).not.toHaveBeenCalled();
  fault.changed = false;
  remote[main] = oid;
  await runHostedRepoCleanupCron(env, now + 4 * day);
  expect(remove).toHaveBeenCalledOnce();
});

it("defers cleanup on branch loss, name reuse, GitHub deletion or disconnect and keeps read access after gate closure", async () => {
  const { env, publish, remote, repo, fault, exec, token, remove, rows } = await github();
  expect((await publish({ existingEmptyRepo: true })).status).toBe(200);
  expect(fault.creates).toBe(0);
  const now = due();
  delete remote["refs/heads/topic"];
  await runHostedRepoCleanupCron(env, now);
  expect(rows("select next_cleanup_attempt_at from daex_hosted_cleanup")).toEqual([{ next_cleanup_attempt_at: now + 3_600_000 }]);
  remote["refs/heads/topic"] = oid;
  repo.id++;
  await runHostedRepoCleanupCron(env, now + day);
  repo.id--;
  fault.deleted = true;
  await runHostedRepoCleanupCron(env, now + 2 * day);
  fault.deleted = false;
  exec("delete from github_app_grants");
  await writeCloudSetting(env, "free_github_gate", "on", null, Date.now());
  await runHostedRepoCleanupCron(env, now + 3 * day);
  expect(remove).not.toHaveBeenCalled();
  expect(rows("select failures from daex_hosted_cleanup")).toEqual([{ failures: 4 }]);
  await token("read");
});

it("requires GitHub ancestry for a changed branch even with machine attestation", async () => {
  const { path, call, remote, fault } = await github();
  const { moveId } = await (await call(path + "publish/start", { targetOwner: "owner", targetName: "target" })).json() as { moveId: string };
  expect((await call(path + "publish/freeze", { moveId })).ok).toBe(true);
  remote[main] = hidden;
  const finish = () => call(path + "publish/switch", { moveId, targetRepoId: 33, verifiedRefs: remote, fastForwardedFrom: { [main]: oid } });
  fault.compare = "diverged";
  expect((await finish()).status).toBe(409);
  fault.compare = "ahead";
  expect((await finish()).status).toBe(200);
});

it("rejects incomplete acknowledgements and refuses to adopt foreign refs or a replaced retry target", async () => {
  const { fault, remote, publish, repo, token } = await github();
  fault.omitTag = true;
  expect((await publish()).status).toBe(409);
  await token("write");
  remote["refs/heads/foreign"] = hidden;
  expect((await publish()).status).toBe(409);
  delete remote["refs/heads/foreign"];
  repo.id++;
  expect((await publish()).status).toBe(409);
  repo.id--;
  expect((await publish()).status).toBe(200);
  expect(fault.creates).toBe(1);
});

it("rejects an oversized pack before creating a GitHub repository and thaws writes", async () => {
  const { publish, fault, token } = await github();
  fault.oversized = true;
  const res = await publish();
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ error: { code: "publish_too_large", fallback: "desktop_machine" } });
  expect(fault.creates).toBe(0);
  await token("write");
});

it("rejects public direct publication, name collisions and nonempty manual targets before any push", async () => {
  const { publish, fault, rows, remote, transfers } = await github();
  const refused = async (options: object, status: number, code: string) => {
    const res = await publish(options);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error: { code } });
  };
  await refused({ isPrivate: false }, 422, "public_publish_requires_desktop");
  expect(rows("select * from daex_hosted_repo_publish_moves")).toHaveLength(0);
  fault.nameTaken = true;
  await refused({}, 409, "repo_name_taken");
  remote[main] = oid;
  await refused({ existingEmptyRepo: true }, 409, "destination_not_empty");
  expect(fault.creates).toBe(1);
  expect(transfers.some((body) => body.includes("PACK"))).toBe(false);
});

it("resumes only the missing refs of a non-atomic push against the same frozen manifest", async () => {
  const { publish, fault, rows, remote, source, transfers } = await github();
  fault.lostResponse = true;
  expect((await publish()).status).toBe(502);
  const [{ move_id: resumeMoveId }] = rows("select move_id from daex_hosted_repo_publish_moves");
  const tag = "refs/tags/release";
  delete remote[tag];
  fault.lostResponse = false;
  source[tag] = hidden;
  expect((await publish({ resumeMoveId })).status).toBe(409);
  source[tag] = oid;
  expect((await publish({ resumeMoveId })).status).toBe(200);
  expect(transfers.at(-1)).toContain("0".repeat(40) + " " + oid + " " + tag + "\0report-status\n");
  expect(transfers.at(-1)).not.toContain("refs/heads/");
  expect(remote).toEqual(source);
  expect(fault.creates).toBe(1);
});

it("holds the lease through EOF and meters partial writes and ambiguous receive-pack outcomes", async () => {
  const { env, remoteUrl, token, rows, path, call } = await hosted();
  const headers = await token("write");
  const ref = "refs/heads/topic";
  const body = pkt(oid + " " + hidden + " " + ref + "\0report-status\n")
    + pkt(oid + " " + hidden + " refs/tags/test\n") + "0000";
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const push = () => gitProxy(new Request(remoteUrl + "/git-receive-pack", { method: "POST", headers, body }), env);
  const leases = () => rows("select lease_id from daex_hosted_pushes").length;
  const { moveId } = await (await call(path + "publish/start", { targetOwner: "owner", targetName: "target" })).json() as { moveId: string };
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (!String(url).includes("artifacts.cloudflare.net")) return real(url, init);
    await new Response(init?.body).text();
    return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
  });
  const activeLeases = () => rows("select lease_id from daex_hosted_pushes where expires_at > ?", Date.now()).length;
  const reservedSum = () => Number(rows("select coalesce(sum(reserved_bytes),0) as b from daex_hosted_pushes")[0]?.b ?? 0);
  let charged = 0;
  for (const end of ["cancel", "error", "ng", "partial", "ok"]) {
    const res = await push();
    expect(res.status).toBe(200);
    expect(activeLeases()).toBe(1);
    if (end === "cancel") await res.body!.cancel();
    else if (end === "error") {
      stream.error(new Error("dropped"));
      await expect(res.text()).rejects.toThrow("dropped");
    } else {
      expect((await call(path + "publish/freeze", { moveId })).status).toBe(409);
      const report = pkt("unpack ok\n") + pkt(end === "ng" ? "ng " + ref + " denied\n" : "ok " + ref + "\n")
        + pkt(end === "ok" ? "ok refs/tags/test\n" : "ng refs/tags/test denied\n") + "0000";
      const status = pkt("\x02progress\n") + pkt("\x01" + report.slice(0, 2)) + pkt("\x01" + report.slice(2)) + "0000";
      stream.enqueue(new TextEncoder().encode(status.slice(0, 9)));
      stream.enqueue(new TextEncoder().encode(status.slice(9)));
      stream.close();
      expect(await res.text()).toBe(status);
    }
    expect(reservedSum()).toBe(0);
    if (end === "cancel" || end === "error") {
      // Uncertain outcomes keep a short settle window that blocks publish/freeze without double-charging quota.
      expect(activeLeases()).toBe(1);
      expect((await call(path + "publish/freeze", { moveId })).status).toBe(409);
      env.DB.prepare("delete from daex_hosted_pushes").run();
    } else {
      expect(leases()).toBe(0);
    }
    if (end !== "ng") charged += body.length;
    expect(rows("select size_bytes from daex_hosted_repos")).toEqual([{ size_bytes: charged }]);
    expect(rows("select sum(push_bytes) as bytes from daex_hosted_usage_days")).toEqual([{ bytes: charged }]);
  }
  vi.mocked(globalThis.fetch).mockImplementationOnce(async (_, init) => {
    await new Response(init?.body).text();
    throw new Error("lost after dispatch");
  });
  expect((await push()).status).toBe(502);
  expect(rows("select size_bytes from daex_hosted_repos")).toEqual([{ size_bytes: charged + body.length }]);
  expect(reservedSum()).toBe(0);
  expect((await call(path + "publish/freeze", { moveId })).status).toBe(409);
  env.DB.prepare("update daex_hosted_pushes set expires_at = 0").run();
  expect((await call(path + "publish/freeze", { moveId })).status).toBe(200);
});

it("enforces repository and account quotas before forwarding and hard locks even existing recovery tokens", async () => {
  const { env, remoteUrl, token, exec, path, call, rows } = await hosted();
  const headers = await token("write");
  const recovery = await token("read");
  const read = () => gitProxy(new Request(remoteUrl + "/info/refs?service=git-upload-pack", { headers: recovery }), env);
  const body = pkt(oid + " " + hidden + " refs/heads/topic\0report-status\n") + "0000";
  const push = () => gitProxy(new Request(remoteUrl + "/git-receive-pack", { method: "POST", headers, body }), env);
  const real = globalThis.fetch;
  const forwarded = vi.fn(() => new Response("refs"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) =>
    String(url).includes("artifacts.cloudflare.net") ? forwarded() : real(url, init));
  exec("update daex_hosted_repos set size_bytes = 999999999");
  expect((await push()).status).toBe(413);
  exec("update daex_hosted_repos set size_bytes = 1");
  exec("insert into daex_hosted_repos(project_id,user_id,slug,namespace,size_bytes,created_at,updated_at) values('second',?,'other','test',999999999,0,0)", user);
  expect((await push()).status).toBe(413);
  expect(forwarded).not.toHaveBeenCalled();
  expect(rows("select * from daex_hosted_pushes")).toHaveLength(0);
  exec("update daex_hosted_repos set size_bytes = ? where project_id = 'second'", 999999999 - body.length);
  const sized = () => gitProxy(new Request(remoteUrl + "/git-receive-pack", {
    method: "POST", headers: { ...headers, "content-length": String(body.length) }, body,
  }), env);
  exec(`insert into daex_hosted_pushes(lease_id,project_id,user_id,expires_at,reserved_bytes)
    values('other-push','second',?,?,1)`, user, Date.now() + 60_000);
  expect((await sized()).status).toBe(413);
  exec("update daex_hosted_pushes set expires_at = 0");
  await runHostedRepoCleanupCron(env, Date.now());
  const simultaneous = await Promise.all([sized(), sized()]);
  expect(simultaneous.map((response) => response.status).sort()).toEqual([200, 413]);
  expect(await simultaneous.find((response) => response.status === 413)!.text()).toContain("storage_quota_exceeded");
  expect(forwarded).toHaveBeenCalledTimes(1);
  expect(rows("select reserved_bytes from daex_hosted_pushes")).toEqual([{ reserved_bytes: body.length }]);
  exec("update daex_hosted_pushes set expires_at = 0");
  const retry = await sized();
  expect(retry.status).toBe(200);
  await retry.body!.cancel();
  await simultaneous.find((response) => response.ok)!.body!.cancel();
  expect(await (await read()).text()).toBe("refs");
  exec("update daex_hosted_repos set hard_locked_at = 1");
  const mint = () => call(path + "git-token", { machineKey, scope: "read" });
  expect((await mint()).status).toBe(403);
  expect((await read()).status).toBe(403);
  exec("update daex_hosted_repos set hard_locked_at = null");
  exec("insert into cloud_blocks(user_id,reason,created_at) values(?, 'test', ?)", user, Date.now());
  expect((await mint()).status).toBe(200);
  exec("update cloud_blocks set created_at = ?", Date.now() - 31 * day);
  expect((await mint()).status).toBe(403);
  expect((await read()).status).toBe(403);
});

it("purges independent account data and retries only failed Artifacts deletions", async () => {
  const { env, exec, rows, token, call, path } = await hosted();
  await token("read");
  const move = await (await call(path + "publish/start", { targetOwner: "owner", targetName: "target" })).json() as { moveId: string };
  expect((await call(path + "publish/freeze", { moveId: move.moveId })).ok).toBe(true);
  exec("insert into daex_hosted_repos(project_id,user_id,slug,namespace,created_at,updated_at) values('second',?,'other','test',0,0)", user);
  exec("insert into daex_hosted_cleanup(project_id) values('second')");
  exec(`insert into daex_hosted_repos(project_id,user_id,slug,namespace,state,created_at,updated_at)
    values('unfinished',?,'creating','test','creating',?,0), ('failed',?,'failed','test','pending_delete',0,0)`, user, Date.now(), user);
  exec("insert into account_survey_days values(?,1)", user);
  Object.assign(env, {
    PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "test",
    ACTIVITY_RELAY: { fetch: async () => new Response(null, { status: 204 }) },
  });
  await recordAccountErasure(env.DB, user, Date.now() - 8 * day);
  const remove = vi.spyOn(env.ARTIFACTS, "delete").mockImplementation(async (...args: unknown[]) => args[0] !== "other");
  await runAccountErasureRepeats(env, Date.now());
  expect(rows("select failures from account_erasures")).toEqual([{ failures: 1 }]);
  expect(rows("select slug from daex_hosted_repos order by slug")).toEqual([{ slug: "creating" }, { slug: "other" }]);
  expect(remove.mock.calls).not.toContainEqual(["creating"]);
  exec("update daex_hosted_repos set created_at = 0 where state = 'creating'");
  for (const table of ["daex_git_tokens", "daex_hosted_usage_days", "daex_hosted_repo_publish_moves", "daex_hosted_publish_manifests", "daex_hosted_cleanup", "account_survey_days", "account_projects"]) {
    expect(rows("select * from " + table)).toHaveLength(0);
  }
  remove.mockClear().mockResolvedValue(true);
  expect(await eraseAccountData(env, user)).toBeNull();
  expect(remove.mock.calls.flat().sort()).toEqual(["creating", "other"]);
  expect(rows("select * from daex_hosted_repos")).toHaveLength(0);
});

it("refuses a second buffered publish while the isolate holds a pack", async () => {
  const { fault, publish } = await github();
  let ready!: () => void, release!: () => void;
  const pending = new Promise<void>((resolve) => { ready = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fault.beforePack = () => { ready(); return gate; };
  const first = publish();
  await pending;
  try {
    const busy = await publish();
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");
    expect(await busy.json()).toMatchObject({ error: { code: "publish_busy" } });
  } finally { release(); }
  expect((await first).status).toBe(200);
});

it("keeps an accepted REST deletion locked until storage confirms absence", async () => {
  const { env, path, call, rows } = await hosted();
  expect((await call(path + "delete-hosted", {})).ok).toBe(true);
  const rest = { ...env, ARTIFACTS: undefined, CLOUDFLARE_ARTIFACTS_TOKEN: "test" };
  const requests: string[] = [];
  let present = true;
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).startsWith("https://api.cloudflare.com/")) return real(input, init);
    requests.push(init!.method!);
    if (init?.method === "DELETE") return new Response("deleting", { status: 202 });
    return present ? Response.json({ success: true, result: {} }) : new Response(null, { status: 404 });
  });
  const now = due();
  await runHostedRepoCleanupCron(rest, now);
  expect(requests).toEqual(["DELETE", "GET"]);
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "pending_delete" }]);
  expect((await call(path + "remove", {})).ok).toBe(true);
  expect((await call(path + "restore-hosted", {})).status).toBe(409);
  present = false;
  await runHostedRepoCleanupCron(rest, now + day);
  expect(requests).toEqual(["DELETE", "GET", "GET"]);
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "deleted" }]);
});
