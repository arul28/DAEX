import { afterEach, expect, it, vi } from "vitest";
import { handleAccountProjectRequest } from "../src/accountProjects/routes";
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
  const tokenBody = { machineKey, scope: "write" };
  expect((await call(path + "git-token", tokenBody, true)).status).toBe(403);
  const { token } = await (await call(path + "git-token", tokenBody)).json() as GitTokenResponse;
  expect(JSON.stringify(rows("select * from daex_git_tokens"))).not.toContain(token);
  const headers = { authorization: "Basic " + btoa("x:" + token) };
  const info = (url = remoteUrl) => gitProxy(new Request(url + "/info/refs?service=git-receive-pack", { headers }), env);
  expect((await info(remoteUrl.replace(project.stableId!, "a".repeat(24)))).status).toBe(403);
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
  expect(await result.json()).toMatchObject({ project: { id: project.id, stableId: "77", aliases: expect.arrayContaining([project.repoKey]) } });
  expect((await call(path + "publish/abort", { moveId })).status).toBe(409);
  const deadline = new Date(Date.now() + 31 * day);
  deadline.setUTCMinutes(19);
  await runHostedRepoCleanupCron(env, deadline.getTime());
  expect(rows("select state from daex_hosted_repos")).toEqual([{ state: "deleted" }]);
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
