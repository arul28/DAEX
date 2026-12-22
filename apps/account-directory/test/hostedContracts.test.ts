import { githubAppRuntime, saveGrant } from "../src/githubApp/grants";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectChanges } from "../src/accountProjects/changes";
import { handleAccountProjectRequest } from "../src/accountProjects/routes";
import { meter } from "../src/artifacts/usage";
import { gitProxy } from "../src/artifacts/gitProxy";
import { runHostedRepoCleanupCron } from "../src/artifacts/cleanup";
import type { HostedCreateResponse, GitTokenResponse } from "../src/artifacts/contract";
import { loadAccount, type CloudEnv } from "../src/cloud/store";
import { readCloudSettings, writeCloudSetting } from "../src/cloud/settings";
import { recordUnverifiedSpend, tightenedBar, unverifiedLimit, unverifiedSummary } from "../src/cloud/unverifiedBackstop";
import { handleSurveyRequest } from "../src/surveys/routes";
import type { SurveyOffer } from "../src/surveys/contract";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const user = "user_sync";
const site = "https://app.test";
const machineKey = "mac-key";
const day = 86_400_000;

async function setup() {
  const db = sqliteD1();
  const env = {
    DB: db.DB, CLERK_JWKS_URL: jwksEndpoint(), CLERK_ISSUER: ISSUER, CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLOUD_CHAT_MASTER_KEY: "test-key", ARTIFACTS_NAMESPACE: "test", ARTIFACTS_ACCOUNT_ID: "abc",
    WEB_CLIENT_ORIGIN: site, ARTIFACTS_GIT_HOST: "git-dev.ade-app.dev",
    ARTIFACTS: {
      create: async () => ({}), delete: async () => true,
      get: async () => ({ createToken: async () => ({ plaintext: "art_v2_test" }), info: async () => ({}),
        log: async () => [], listRefs: async () => ({ head: null, refs: [] }), readTree: async () => null, readFile: async () => null }),
    },
  } satisfies CloudEnv & { WEB_CLIENT_ORIGIN: string };
  const authorization = "Bearer " + await mintToken({ sub: user });
  const call = (path: string, body?: object, web = false) => {
    const request = new Request("https://directory.test/account/" + path, {
      method: body ? "POST" : "GET", headers: { authorization, ...(web ? { origin: site } : {}) }, body: JSON.stringify(body),
    });
    return path.startsWith("projects") ? handleAccountProjectRequest(request, env) : handleSurveyRequest(request, env);
  };
  return { ...db, env, call };
}

afterEach(() => { vi.restoreAllMocks(); });

it("isolates project credentials, freezes writes and keeps the original project and address through publication", async () => {
  const { call, env, exec, rows } = await setup();
  exec("insert into machines(user_id,machine_key,name,created_at,last_seen_at) values(?,?,?,0,0)", user, machineKey, "Mac");
  expect((await call("projects/hosted", { name: "New" })).status).toBe(403);
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const input = { name: "New", requestId: crypto.randomUUID() };
  const attempts = await Promise.all([call("projects/hosted", input), call("projects/hosted", input)]);
  expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 201]);
  const { project, remoteUrl } = await attempts[0].json() as HostedCreateResponse;
  expect(await attempts[1].json()).toMatchObject({ project: { id: project.id }, remoteUrl });
  expect(await (await call("projects/hosted", input)).json()).toMatchObject({ project: { id: project.id }, remoteUrl });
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
  for (const url of ["data:image/svg+xml;base64," + btoa("<script/>"), iconDataUrl + "A".repeat(24 * 1024)]) {
    expect((await metadata({ ...detected, iconDataUrl: url })).status).toBe(400);
  }
  const channel = new ProjectChanges();
  let ready!: () => void;
  const listening = new Promise<void>((resolve) => { ready = resolve; });
  Object.assign(env, { PROJECT_CHANGES: {
    idFromName: (owner: string) => owner,
    get: (owner: string) => ({
      fetch(url: string, init?: RequestInit) {
        expect(owner).toBe(user);
        const answer = channel.fetch(new Request(url, init));
        if (!init) ready();
        return answer;
      },
    }),
  } });
  const before = await (await call("projects?hosted=1")).json() as { cursor: number };
  const wake = call("projects/changes?since=" + before.cursor);
  await listening;
  expect(await (await metadata(detected)).json()).toMatchObject({ project: detected });
  expect(await (await wake).json()).toEqual({ cursor: before.cursor + 1 });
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
  expect(rows("select size_bytes from daex_hosted_repos")).toEqual([{ size_bytes: 1000 }]);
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
  expect((await call(path + "publish/freeze", { moveId })).status).toBe(200);
  expect((await info()).status).toBe(401);
  expect((await call(path + "git-token", tokenBody)).status).toBe(403);
  const result = await call(path + "publish/switch", { moveId, targetRepoId: 77 });
  expect(await result.json()).toMatchObject({ project: { id: project.id, ...custom, ...label, stableId: "77", aliases: expect.arrayContaining([project.repoKey]) } });
  expect(await (await call("projects")).json()).toMatchObject({ projects: [{ id: project.id, ...custom, ...label }] });
  expect((await call(path + "publish/abort", { moveId })).status).toBe(409);
  const deadline = new Date(Date.now() + 31 * day);
  deadline.setUTCMinutes(19);
  await runHostedRepoCleanupCron(env, deadline.getTime());
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "deleted" }]);
  exec("insert into account_erasures(user_id,deleted_at) values(?,?)", user, Date.now());
  expect((await metadata({ iconSource: "none" })).ok).toBe(false);
  expect((await call("projects?hosted=1")).ok).toBe(false);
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
  await recordUnverifiedSpend(env, account.user_id, "compute", 24_000_000, now);
  await recordUnverifiedSpend(env, user, "free_models", 26_000_000, now + 120_000);
  expect((await readCloudSettings(env)).free_github_gate).toBe("on");
  expect(await tightenedBar(env, user, now + 120_000)).toBe(true);
  exec("insert into cloud_free_github_claims values (123,?,?)", user, now);
  await recordUnverifiedSpend(env, user, "artifacts", 500, now + 120_000);
  expect((await unverifiedSummary(env, now + 120_000)).totalMicros).toBe(50_000_000);
  expect(await tightenedBar(env, user, now + 120_000)).toBe(false);
});

it("serializes competing survey surfaces, redelivers one receipt and never stores the submitted text", async () => {
  const { env, call, exec, rows } = await setup();
  Object.assign(env, { POSTHOG_PROJECT_TOKEN: "test", POSTHOG_HOST: "https://analytics.test" });
  const offer = (web: boolean) => call("surveys/offer", { launchId: crypto.randomUUID(), consent: true }, web);
  expect(await (await offer(false)).json()).toBeNull();
  exec("update account_survey_history set first_seen_at = ?", Date.now() - 4 * day);
  const captures: string[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (!String(url).startsWith("https://analytics.test")) return real(url, init);
    if (String(url).includes("/flags/")) return Response.json({ flags: { "surveys-real-users": { enabled: true } } });
    if (String(url).includes("/api/surveys/")) return Response.json({ surveys: [{
      id: "s1", name: "[ade:early] Feedback", start_date: "2025-01-01", type: "api",
      questions: [{ id: "q", type: "rating", scale: 5, question: "How?" }, { id: "text", type: "open", question: "Why?" }],
    }] });
    captures.push(String(init?.body));
    return Response.json({ status: 1 });
  });
  const offers = await Promise.all([offer(true), offer(false)].map(async (op) => (await op).json() as Promise<SurveyOffer | null>));
  expect(offers.filter(Boolean)).toHaveLength(1);
  const web = !!offers[0];
  const input = { offerId: (offers[0] ?? offers[1])!.offerId, consent: true, surveyId: "s1" };
  const send = { ...input, kind: "sent", eventId: crypto.randomUUID(), answers: { q: "4", text: "Feedback from alice@example.com" } };
  expect((await call("surveys/event", send, web)).status).toBe(409);
  expect((await call("surveys/event", { ...input, kind: "shown", eventId: crypto.randomUUID() }, web)).status).toBe(200);
  const receipt = await (await call("surveys/event", send, web)).json();
  expect(receipt).toMatchObject({ accepted: true });
  expect(await (await call("surveys/event", send, web)).json()).toEqual(receipt);
  expect((await call("surveys/event", { ...send, answers: { q: "1" } }, web)).status).toBe(409);
  expect(await (await offer(!web)).json()).toBeNull();
  expect(captures).toHaveLength(2);
  expect(captures.join("")).not.toMatch(/Feedback|How\?|Why\?|alice@example.com/);
  expect(JSON.stringify(rows("select * from account_survey_events"))).not.toContain("Feedback");
});

it("keeps private saves out of a direct publish and thaws on missing GitHub acknowledgements or divergent refs", async () => {
  const { env, call, rows } = await setup();
  await writeCloudSetting(env, "free_github_gate", "open", null, Date.now());
  const { project } = await (await call("projects/hosted", { name: "Local label" })).json() as HostedCreateResponse;
  const runtime = await githubAppRuntime(Object.assign(env, {
    GITHUB_APP_CLIENT_ID: "test", GITHUB_APP_CLIENT_SECRET: "test", GITHUB_APP_TOKEN_KEY: btoa("x".repeat(32)),
  }));
  await saveGrant(runtime!, user, { login: "owner", id: 1 }, {
    accessToken: "test", accessExpiresAt: Date.now() + day, refreshToken: null, refreshExpiresAt: null,
  }, "web_flow", Date.now());
  const oid = "1".repeat(40), hidden = "2".repeat(40);
  const pkt = (s: string) => (s.length + 4).toString(16).padStart(4, "0") + s;
  const ad = pkt("# service=git-upload-pack\n") + "0000" + pkt(oid + " refs/heads/main\n");
  const path = "projects/" + project.id + "/publish-direct";
  let acknowledgeTag = false, verifyTag = false;
  const transfers: string[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1") return original(input, init);
    if (url.pathname === "/user/installations") return Response.json({ installations: [
      { account: { login: "owner" }, permissions: { repository_creation: "write" } },
    ] });
    if (url.pathname === "/user/repos") return Response.json({
      id: 33, name: "target", owner: { login: "owner" }, private: true,
    }, { status: 201 });
    if (url.pathname.endsWith("/info/refs")) {
      const source = url.hostname.endsWith(".artifacts.cloudflare.net");
      return new Response(ad + pkt((source || verifyTag ? oid : "3".repeat(40)) + " refs/tags/release\n")
        + (source ? pkt(hidden + " refs/daex/autosave/lane1\n") : "") + "0000");
    }
    transfers.push(await new Response(init?.body).text());
    if (url.pathname.endsWith("/git-upload-pack")) return new Response("0008NAK\nPACK" + "x".repeat(32));
    return new Response(pkt("unpack ok\n") + pkt("ok refs/heads/main\n")
      + (acknowledgeTag ? pkt("ok refs/tags/release\n") : "") + "0000");
  });
  const publish = () => call(path, { name: "target", isPrivate: true }, true);
  for (const status of [409, 502]) {
    expect((await publish()).status).toBe(status);
    expect(rows("select state,frozen_at from daex_hosted_repos")).toEqual([{ state: "active", frozen_at: null }]);
    expect(rows("select storage_kind from account_projects")).toEqual([{ storage_kind: "daex" }]);
    acknowledgeTag = true;
  }
  verifyTag = true;
  expect(await (await publish()).json()).toMatchObject({ state: "pushed", project: { id: project.id, name: "target" } });
  expect(transfers.join("")).not.toMatch(/refs\/daex|2{40}/);
  expect(transfers[0].match(/want /g)).toHaveLength(1);
  expect(rows("select delete_after_at - published_at as grace from daex_hosted_repos")).toEqual([{ grace: 7 * day }]);
});
