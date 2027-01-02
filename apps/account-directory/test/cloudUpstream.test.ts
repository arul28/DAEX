/**
 * DAEX Upstream (`/cloud/upstream`) against the real schema, with GitHub's
 * public API faked. An issue's text goes to an agent with a person's own AI
 * plan, so what the server may name is the contract: nothing at all for an
 * account the switch does not reach, no issue a stranger wrote, and no
 * project the owner did not approve or that is not public. So is who holds an
 * issue, and that a merged pull request counts.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAccountState } from "../src/cloud/accountState";
import { cloudModelCatalog, resetCloudModelCatalogCache } from "../src/cloud/models";
import { lookForRules, handleOwnerUpstream, refuseUpstreamRetry, routeUpstream, upstreamLaneStatements, upstreamReposOfComputer } from "../src/cloud/upstream";
import { CLOUD_UPSTREAM_INCLUDED_MILLI, type AccountLaneIndexEntry, type CloudUpstreamHome } from "../src/cloud/contract";
import { handlePublicUpstream, tellOwnerAboutJoins } from "../src/cloud/upstreamPublic";
import { rulesRead } from "../src/cloud/upstreamGithub";
import { parseUpstreamRules } from "../src/cloud/upstreamRules";
import { loadAccount, ownedComputer, settleStatements, statusGuard, type CloudEnv } from "../src/cloud/store";
import { handleGithubAppRequest } from "../src/githubApp/routes";
import { buildCloudHarness, HOUR as HARNESS_HOUR, NOW as HARNESS_NOW, OWNER as HARNESS_OWNER, seedAccount, seedComputer } from "./cloudAccountHarness";
import { mintToken } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 22);
const HOUR = 3_600_000;
const repo = (name: string, extra: object = {}) => ({
  id: 7, full_name: name, name: name.split("/")[1], owner: { login: name.split("/")[0], avatar_url: "" }, html_url: `https://github.com/${name}`, private: false, has_issues: true, ...extra,
});
const issue = (number: number, association: string) => ({
  number, title: `Issue ${number}`, body: "Text", html_url: "", state: "open", user: { login: "someone", avatar_url: "" }, author_association: association, labels: [], assignees: [], comments: 0,
  created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
});

const pull = (number: number, extra: object = {}) => ({
  number, body: "", state: "open", html_url: "", head: { ref: `branch-${number}` }, created_at: new Date(NOW + HOUR).toISOString(), ...extra,
});

const PUBLIC_API = (): Record<string, unknown> => ({
  "/repos/kite-ui/kite": repo("kite-ui/kite"),
  "/repos/kite-ui/secret": repo("kite-ui/secret", { private: true }),
  "/repos/kite-ui/closed": repo("kite-ui/closed", { pull_request_creation_policy: "collaborators_only" }),
  "/repos/kite-ui/kite/issues": [issue(1, "CONTRIBUTOR"), issue(2, "NONE"), issue(3, "FIRST_TIME_CONTRIBUTOR"), issue(4, "OWNER")],
  "/repos/kite-ui/kite/issues/1": issue(1, "CONTRIBUTOR"),
  "/repos/kite-ui/kite/issues/2": issue(2, "NONE"),
  "/repos/kite-ui/kite/pulls": [pull(9, { body: "Fixes #4" })],
});

let sql: ReturnType<typeof sqliteD1>;
let env: CloudEnv;
let github: Record<string, unknown>;
const send = async (userId: string, path: string, at: number, init?: RequestInit) => {
  const url = new URL(`https://account.test${path}`);
  return (await routeUpstream(new Request(url, init), url, url.pathname, env, userId, at))!;
};
const get = (userId: string, path: string) => send(userId, path, NOW);
const home = async (userId: string, at = NOW) => await (await send(userId, "/cloud/upstream", at)).json() as CloudUpstreamHome;
const LAUNCH = "00000000-0000-4000-8000-00000000000";
const take = (userId: string, launch: number, number = 1, at = NOW) =>
  send(userId, "/cloud/upstream/tasks", at, { method: "POST", body: JSON.stringify({ repo: "kite-ui/kite", number, launchId: `${LAUNCH}${launch}` }) });
const launched = (userId: string, launch: number, state: string) => sql.exec(`
  insert or replace into cloud_launches (launch_id, user_id, state, created_at, updated_at, expires_at) values ('${LAUNCH}${launch}', '${userId}', '${state}', ${NOW}, ${NOW}, ${NOW + 7 * 24 * HOUR})`);
/** The lane's computer publishes it, as `PUT /account/lanes` does. */
const published = async (userId: string, launch: number, lane: Partial<AccountLaneIndexEntry>) => {
  const statements = await upstreamLaneStatements(env, userId, [{ laneId: `${LAUNCH}${launch}`, projectId: null, projectKey: "github.com/kite-ui/kite", name: "lane", branch: null, prNumber: null, isPrimary: false, ...lane }]);
  if (statements.length) await env.DB.batch(statements);
};
const owner = (body: Record<string, unknown>) => handleOwnerUpstream(env, body, NOW);
const open = (mode: string) => sql.exec(`insert or replace into cloud_settings (key, value, updated_at) values ('upstream', '${mode}', 0)`);

beforeEach(() => {
  sql = sqliteD1();
  env = { DB: sql.DB } as unknown as CloudEnv;
  github = PUBLIC_API();
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const body = github[new URL(input).pathname];
    return body ? Response.json(body) : new Response("{}", { status: 404 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("is not there for an account the switch does not reach, testers included while it is off", async () => {
  sql.exec("insert into cloud_upstream_testers (user_id, email, added_at) values ('user_a', null, 0)");
  expect((await get("user_a", "/cloud/upstream")).status).toBe(404);
  open("testers");
  expect((await get("user_a", "/cloud/upstream")).status).toBe(200);
  expect((await get("user_b", "/cloud/upstream")).status).toBe(404);
  open("all");
  expect((await get("user_b", "/cloud/upstream")).status).toBe(200);
});

it("offers only issues by people who already work on the project, and says which have a pull request", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  expect((await home("user_a")).issues.map(({ number, taken }) => [number, taken?.by ?? null])).toEqual([[1, null], [4, "pull"]]);
  // A stranger's issue is not there by its address either, and nobody can start it.
  expect((await get("user_a", "/cloud/upstream/issue?repo=kite-ui/kite&number=2")).status).toBe(404);
  expect((await take("user_a", 1, 2)).status).toBe(404);
  // GitHub refuses from here on: the list brought each issue's text along.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 403 })));
  const kept = await send("user_a", "/cloud/upstream/issue?repo=kite-ui/kite&number=1", NOW + HOUR);
  expect(await kept.json()).toMatchObject({ issue: { number: 1 }, body: "Text" });
});

it("shows only projects the owner approved, and refuses one that is private or takes no pull requests from strangers", async () => {
  open("all");
  expect((await owner({ repo: "kite-ui/secret" })).status).toBe(409);
  expect((await owner({ repo: "kite-ui/closed" })).status).toBe(409);
  expect((await home("user_a")).projects).toEqual([]);
  expect((await get("user_a", "/cloud/upstream/issue?repo=kite-ui/kite&number=1")).status).toBe(404);
});

it("follows an approved project to its new name, and not another repository that has its name", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  github["/repos/kite-ui/kite"] = repo("kite-ui/kestrel");
  expect((await home("user_a")).projects.map((project) => project.repo)).toEqual(["kite-ui/kite"]);
  // The kept answer is old: this visit renews it, and the next one shows the new name.
  await home("user_a", NOW + 7 * HOUR);
  expect((await home("user_a", NOW + 7 * HOUR)).projects.map((project) => project.repo)).toEqual(["kite-ui/kestrel"]);
  expect((await send("user_a", "/cloud/upstream/issue?repo=kite-ui/kite&number=1", NOW + 7 * HOUR)).status).toBe(404);

  await owner({ repo: "kite-ui/kestrel", enabled: false });
  github["/repos/kite-ui/kite"] = repo("kite-ui/kite");
  await owner({ repo: "kite-ui/kite" });
  sql.exec("delete from cloud_upstream_github");
  github["/repos/kite-ui/kite"] = repo("kite-ui/kite", { id: 8 });
  expect((await home("user_a")).projects).toEqual([]);
  expect((await take("user_a", 1)).status).toBe(404);
});

it("gives an issue to one person at a time, and back when that person's launch comes to nothing", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  await get("user_a", "/cloud/upstream/issue?repo=kite-ui/kite&number=1");
  const both = await Promise.all([take("user_a", 1), take("user_b", 2)]);
  expect(both.map((answer) => answer.status).sort()).toEqual([200, 409]);
  const [first, second] = both[0]!.status === 200 ? ["user_a", "user_b"] : ["user_b", "user_a"];
  const launch = first === "user_a" ? 1 : 2;
  const takenAt = async (at: number) => (await home(second!, at)).issues.find((issue) => issue.number === 1)?.taken?.by ?? null;

  launched(first!, launch, "running");
  expect((await home(first!)).tasks).toHaveLength(1);
  expect(await takenAt(NOW + 45 * 60_000)).toBe("upstream");
  // Its person cannot start it a second time, not even at the same moment, before the launch is known.
  expect((await take(first!, 3)).status).toBe(409);
  sql.exec("delete from cloud_launches");
  expect((await take(first!, 3)).status).toBe(409);

  launched(first!, launch, "failed");
  // Its person can try it again, and it holds the issue for nobody.
  expect((await home(first!)).tasks.map((task) => task.launch)).toEqual(["failed"]);
  expect(await takenAt(NOW + 45 * 60_000)).toBeNull();
  expect((await take(second!, 4, 1, NOW + 45 * 60_000)).status).toBe(200);
  // Then a Retry of the failed launch does not work on it beside that person.
  expect((await refuseUpstreamRetry(env, first!, `${LAUNCH}${launch}`, NOW + 46 * 60_000))?.status).toBe(409);
  expect(await refuseUpstreamRetry(env, second!, `${LAUNCH}4`, NOW + 46 * 60_000)).toBeNull();
});

it("frees an issue whose pull request ended without anybody looking", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  await take("user_a", 1);
  await published("user_a", 1, { branch: "branch-20", prNumber: 20 });
  // No list of the project names it, so GitHub is asked about it by itself.
  const alone = async (extra: object) => {
    github["/repos/kite-ui/kite/pulls/20"] = pull(20, extra);
    sql.exec("delete from cloud_upstream_github");
    return (await home("user_b", NOW + 48 * HOUR)).issues.find((issue) => issue.number === 1)?.taken?.by ?? null;
  };
  expect(await alone({})).toBe("upstream");
  expect((await take("user_b", 2, 1, NOW + 48 * HOUR)).status).toBe(409);
  expect(await alone({ state: "closed", closed_at: new Date(NOW + 40 * HOUR).toISOString() })).toBeNull();
  // What the page offers can be started.
  expect((await take("user_b", 2, 1, NOW + 48 * HOUR)).status).toBe(200);
  // Five more that stay open are asked about before it, and it still gets its turn.
  for (const number of [11, 12, 13, 14, 15, 16]) {
    sql.exec(`insert into cloud_upstream_tasks (user_id, launch_id, repo, issue_number, issue_title, created_at, pr_number, pr_state) values ('user_c', 'launch-${number}', 'kite-ui/kite', ${number}, '', ${NOW}, ${number}, 'open')`);
    github[`/repos/kite-ui/kite/pulls/${number}`] = pull(number, number === 16 ? { state: "closed", closed_at: new Date(NOW + 40 * HOUR).toISOString() } : {});
  }
  github["/repos/kite-ui/kite/issues"] = [issue(16, "OWNER")];
  sql.exec("delete from cloud_upstream_github");
  const turns = [await home("user_b", NOW + 48 * HOUR), await home("user_b", NOW + 48 * HOUR)];
  expect(turns.map((turn) => turn.issues[0]?.taken?.by ?? null)).toEqual(["upstream", null]);
});

it("counts a merged pull request after its lane is gone, one from a fork, and a second one after a closed one", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  const at = NOW + 2 * HOUR;
  const pullOf = async () => {
    sql.exec("delete from cloud_upstream_github");
    return (await home("user_a", at)).tasks.map((task) => task.pull && [task.pull.number, task.pull.state]);
  };
  await take("user_a", 1);
  // From a fork: the computer names the branch only, and its lane is deleted before the person looks.
  await published("user_a", 1, { branch: "branch-20" });
  github["/repos/kite-ui/kite/pulls"] = [pull(20, { state: "closed" })];
  expect(await pullOf()).toEqual([[20, "closed"]]);
  await published("user_a", 1, { branch: "branch-20", prNumber: 21 });
  github["/repos/kite-ui/kite/pulls"] = [pull(21, { state: "closed", merged_at: new Date(at).toISOString() })];
  expect(await pullOf()).toEqual([[21, "merged"]]);
  github["/repos/kite-ui/kite/pulls"] = [];
  expect(await pullOf()).toEqual([[21, "merged"]]);
  // Its chat went with the lane, and the page says so. While the launch or the lane exists, it does not.
  expect((await home("user_a", at)).tasks[0]?.gone).toBe(true);
  launched("user_a", 1, "making");
  expect((await home("user_a", at)).tasks[0]?.gone).toBe(false);
  // The issue is still open: nobody else pays for it a second time this week.
  expect((await take("user_b", 2, 1, at)).status).toBe(409);
});

it("shows a merge while the project's lists still have the pull request open, and those lists do not open it again", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  const stateAt = async (minutes: number) => (await home("user_a", NOW + 2 * HOUR + minutes * 60_000)).tasks[0]?.pull?.state;
  const at = (minutes: number) => new Date(NOW + 2 * HOUR + minutes * 60_000).toISOString();
  await take("user_a", 1);
  await published("user_a", 1, { branch: "branch-20", prNumber: 20 });
  github["/repos/kite-ui/kite/pulls"] = [pull(20, { updated_at: at(-5) })];
  github["/repos/kite-ui/kite/pulls/20"] = pull(20, { updated_at: at(-5) });
  expect(await stateAt(0)).toBe("open");
  // Closed on GitHub a minute later. The lists are kept for five minutes and still say open.
  github["/repos/kite-ui/kite/pulls/20"] = pull(20, { state: "closed", closed_at: at(1), updated_at: at(1) });
  expect(await stateAt(2)).toBe("closed");
  expect(await stateAt(3)).toBe("closed");
});

it("keeps a task's repository off the person's projects on the task's own computer only", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  await take("user_a", 1);
  sql.exec(`insert into cloud_computers (instance_id, user_id, machine_key, request_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
    values ('i-1', 'user_a', 'CLOUD-KEY', '${LAUNCH}1', 'work', 2, 4, 20, 1000, 'running', 0, 0), ('i-2', 'user_a', 'other-cloud', 'x', 'work', 2, 4, 20, 1000, 'running', 0, 0)`);
  expect([...await upstreamReposOfComputer(env, "user_a", "cloud-key")]).toEqual(["kite-ui/kite"]);
  expect([...await upstreamReposOfComputer(env, "user_a", "other-cloud")]).toEqual([]);
  expect([...await upstreamReposOfComputer(env, "user_b", "cloud-key")]).toEqual([]);
});

const rulesFile = (text: string) => { github["/repos/kite-ui/kite/contents/.github/upstream.yml"] = { type: "file", encoding: "base64", content: btoa(text) }; };

it("keeps to the project's own rules: its labels, how many may work at once, and out when its file goes", async () => {
  open("all");
  github["/repos/kite-ui/kite/issues"] = [1, 5, 6].map((number) => ({ ...issue(number, "OWNER"), labels: number === 6 ? [] : [{ name: "Help Wanted" }] }));
  for (const number of [1, 5, 6]) github[`/repos/kite-ui/kite/issues/${number}`] = (github["/repos/kite-ui/kite/issues"] as unknown[])[[1, 5, 6].indexOf(number)];
  rulesFile("labels: # ours\n  - 'help wanted'\nopen-pull-requests: 1\n");
  await owner({ repo: "kite-ui/kite" });
  const seen = async (at: number) => (await home("user_b", at)).issues.map(({ number, taken }) => [number, taken?.by ?? null]);
  expect(await seen(NOW)).toEqual([[1, null], [5, null]]);
  expect((await take("user_b", 1, 6)).status).toBe(404);
  // Two people at once: the second one is over the limit, on another issue too.
  const both = await Promise.all([take("user_a", 2, 1), take("user_b", 3, 5)]);
  expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
  expect((await seen(NOW)).map(([, by]) => by)).toContain("limit");

  // Their own work fills the project: they hear that it is theirs.
  const [first, second] = both[0]!.status === 200 ? [["user_a", 2, 1], ["user_b", 3, 5]] as const : [["user_b", 3, 5], ["user_a", 2, 1]] as const;
  launched(first[0], first[1], "running");
  expect(await (await take(first[0], 7, first[2])).json()).toMatchObject({ error: { code: "already_started" } });
  // Their launch fails and another person takes the one place: a Retry waits until that place is free.
  launched(first[0], first[1], "failed");
  expect((await take(second[0], 8, second[2], NOW + 35 * 60_000)).status).toBe(200);
  const retry = async (at: number) => (await refuseUpstreamRetry(env, first[0], `${LAUNCH}${first[1]}`, at))?.status ?? null;
  expect(await retry(NOW + 36 * 60_000)).toBe(409);
  launched(second[0], 8, "failed");
  expect(await retry(NOW + 70 * 60_000)).toBeNull();
  // The same person in a second tab, before that launch is on its way: the one place is taken. A second Retry does not count itself.
  expect((await take(first[0], 9, second[2], NOW + 70 * 60_000 + 1_000)).status).toBe(409);
  expect(await retry(NOW + 70 * 60_000 + 1_000)).toBeNull();

  delete github["/repos/kite-ui/kite/contents/.github/upstream.yml"];
  await home("user_b", NOW + 2 * HOUR); // This visit renews the kept file.
  expect(await home("user_b", NOW + 2 * HOUR + 1)).toMatchObject({ projects: [], issues: [] });
  expect((await take("user_b", 4, 5, NOW + 2 * HOUR + 1)).status).toBe(404);
});

it("shows everyone the open tasks without a word about who works, and takes a project only with its maintainers' file", async () => {
  open("all");
  const call = (path: string, body?: object) => handlePublicUpstream(new Request(`https://account.test/public/upstream${path}`, body && { method: "POST", body: JSON.stringify(body) }), env);
  expect(await (await call("/projects", { repo: "https://github.com/kite-ui/kite/issues" })).json()).toEqual({ state: "no_rules", repo: "kite-ui/kite", branch: "main" });
  expect((await call("/projects", { repo: "kite-ui/closed" })).status).toBe(409);
  // Labels that DAEX can't read never mean "every issue".
  for (const unreadable of ["labels:\n  bug\n", "- labels: [bug]\n", "labels: [bug,\n"]) expect(parseUpstreamRules(unreadable)).toHaveProperty("problem");
  expect(parseUpstreamRules(`labels: ["area]bug", 'a, b', don't] # ours\nother:\n- kept\n`)).toEqual({ rules: { labels: ["area]bug", "a, b", "don't"], openPulls: null } });
  // A directory, symlink, submodule, >1 MB file (`encoding: "none"`), or invalid UTF-8 never fails open as "every issue".
  for (const invalidBody of [
    [{ name: "nested.yml", type: "file" }],
    { type: "symlink", target: "other.yml" },
    { type: "submodule", submodule_git_url: "https://github.com/kite-ui/sub.git" },
    { type: "file", encoding: "none", content: "" },
    { type: "file", encoding: "base64", content: btoa("\xff\xfe") },
  ]) {
    expect(rulesRead("kite-ui/kite").compact(invalidBody)).toHaveProperty("problem");
  }
  github["/repos/kite-ui/kite/contents/.github/upstream.yml"] = { type: "file", encoding: "none", content: "" };
  expect((await call("/projects", { repo: "kite-ui/kite" })).status).toBe(409);
  rulesFile("labels:\n  bug\n");
  // The page was closed before the file was there: DAEX finds the file by itself, and only then hears its owner of the project.
  await lookForRules(env, Date.now() + HOUR);
  expect(await (await owner({})).json()).toMatchObject({ asking: [{ repo: "kite-ui/kite", found_at: null }] });
  rulesFile("labels: [bug]");
  await lookForRules(env, Date.now() + 2 * HOUR);
  expect(await (await owner({})).json()).toMatchObject({ asking: [{ repo: "kite-ui/kite", found_at: expect.any(Number) }] });
  expect(await (await call("/projects", { repo: "kite-ui/kite" })).json()).toEqual({ state: "sent", repo: "kite-ui/kite" });
  // Asked, not joined: nothing shows before the owner says yes.
  expect((await home("user_a")).projects).toEqual([]);
  expect(await (await owner({})).json()).toMatchObject({ asking: [{ repo: "kite-ui/kite" }] });
  await tellOwnerAboutJoins(env, NOW);

  rulesFile("");
  await owner({ repo: "kite-ui/kite" });
  expect(await (await owner({})).json()).toMatchObject({ asking: [] });
  // This route has its own clock.
  await take("user_a", 1, 1, Date.now());
  const list = await (await call("")).text();
  expect(JSON.parse(list)).toMatchObject({ projects: [{ repo: "kite-ui/kite" }], tasks: [{ number: 1, taken: true }, { number: 4, taken: true }], waiting: false });
  expect(list).not.toMatch(/user_a|assignees|"by"|launch/);
});

it("gives a computer the person's own GitHub sign-in only for a project they have a task in, and a browser never", async () => {
  Object.assign(env, {
    UPSTREAM_GITHUB_CLIENT_ID: "Ov23test", UPSTREAM_GITHUB_CLIENT_SECRET: "secret", GITHUB_APP_TOKEN_KEY: Buffer.alloc(32, 7).toString("base64"),
    GITHUB_WEB_BASE_URL: "https://github.test", GITHUB_API_BASE_URL: "https://api.github.test", UPSTREAM_GITHUB_CALLBACK_ORIGIN: "https://account.test",
  });
  open("all");
  await owner({ repo: "kite-ui/kite" });
  github["/login/oauth/access_token"] = { access_token: "gho_person", expires_in: 28_800, refresh_token: "ghr_person", refresh_token_expires_in: 15_552_000 };
  github["/user"] = { id: 42, login: "octo", created_at: "2020-01-01T00:00:00Z" };
  const now = Date.now();
  const callback = (init?: RequestInit, query = "") => handleGithubAppRequest(new Request(`https://account.test/github/upstream/callback${query}`, init), env as never);
  const token = (userId: string, name: string, headers: Record<string, string> = {}) =>
    send(userId, "/cloud/upstream/github/token", now, { method: "POST", headers, body: JSON.stringify({ repo: name, reason: "expired" }) });

  const { signInId, authorizeUrl } = await (await send("user_a", "/cloud/upstream/github", now, { method: "POST", body: JSON.stringify({ client: "desktop" }) })).json() as { signInId: string; authorizeUrl: string };
  const asked = new URL(authorizeUrl).searchParams;
  expect([asked.get("scope"), asked.get("redirect_uri")]).toEqual(["public_repo", "https://account.test/github/upstream/callback"]);
  const page = await (await callback(undefined, `?code=one-time-code&state=${encodeURIComponent(asked.get("state")!)}`)).text();
  const confirm = page.match(/name="confirm" value="([^"]*)"/)![1]!;
  await callback({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "null" }, body: new URLSearchParams({ signIn: signInId, confirm, choice: "connect" }).toString() });

  // Connected, with nothing started: no computer gets it.
  expect((await token("user_a", "kite-ui/kite")).status).toBe(404);
  expect((await take("user_a", 1, 1, now)).status).toBe(200);
  expect(await (await token("user_a", "kite-ui/kite")).json()).toMatchObject({ accessToken: "gho_person", githubLogin: "octo" });
  expect((await token("user_a", "kite-ui/other")).status).toBe(404);
  expect((await token("user_b", "kite-ui/kite")).status).toBe(404);
  expect((await token("user_a", "kite-ui/kite", { origin: "https://app.ade-app.dev" })).status).toBe(403);

  // Disconnected: gone from the computers too, and a GitHub page still open does not bring it back.
  const open2 = await (await send("user_a", "/cloud/upstream/github", now, { method: "POST", body: JSON.stringify({ client: "desktop" }) })).json() as { signInId: string };
  expect((await send("user_a", "/cloud/upstream/github", now, { method: "DELETE" })).status).toBe(200);
  expect((await token("user_a", "kite-ui/kite")).status).toBe(404);
  expect(await (await send("user_a", `/cloud/upstream/github/sign-in?id=${open2.signInId}`, now)).json()).toMatchObject({ status: "expired" });
});

it("gives each account 100 monthly free Upstream credits separate from regular credits, overflows cleanly, and resets on a new period", async () => {
  open("all");
  await owner({ repo: "kite-ui/kite" });
  const account = await loadAccount(env, "user_a", NOW);
  expect((await take("user_a", 1, 1, NOW)).status).toBe(200);

  // Fresh account sees the full 100 monthly Upstream credits (10,000 milli under Pricing v3).
  const before = await buildAccountState(env, "user_a", NOW);
  expect(before.upstream?.credits).toEqual({
    includedMilli: CLOUD_UPSTREAM_INCLUDED_MILLI,
    usedMilli: 0,
    leftMilli: CLOUD_UPSTREAM_INCLUDED_MILLI,
    resetsAt: account.period_end,
  });
  expect(before.hours.usedMilli).toBe(0);

  // An awake Upstream Large computer (2,500 milli/hr) running for 2 hours uses 5,000 milli from Upstream credits and 0 from regular credits.
  sql.exec(`
    insert into cloud_computers (instance_id, user_id, request_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, awake_since, created_at, lane_id)
    values ('inst-up-1', 'user_a', '${LAUNCH}1', 'vm', 4, 8, 4, 2500, 'running', ${NOW}, ${NOW}, ${NOW}, '${LAUNCH}1')
  `);
  const mid = await buildAccountState(env, "user_a", NOW + 2 * HOUR);
  expect(mid.upstream?.credits).toMatchObject({ includedMilli: 10_000, usedMilli: 5_000, leftMilli: 5_000 });
  expect(mid.hours.usedMilli).toBe(0);

  // Settling those 2 hours using a RAW unhydrated `cloud_computers` row (no `.upstream` flag)
  // still keeps cloud_accounts.used_milli at 0 and records 5,000 in cloud_upstream_credits via SQL.
  const rawComputer1 = (await env.DB.prepare("select * from cloud_computers where instance_id = ?").bind("inst-up-1").first<NonNullable<Awaited<ReturnType<typeof ownedComputer>>>>())!;
  expect(rawComputer1.upstream).toBeUndefined();
  await env.DB.batch([
    ...settleStatements(env, rawComputer1, NOW + 2 * HOUR, statusGuard(rawComputer1)),
    env.DB.prepare("update cloud_computers set awake_since = ? where instance_id = ?").bind(NOW + 2 * HOUR, "inst-up-1"),
  ]);
  const loadedAfterFirst = await loadAccount(env, "user_a", NOW + 2 * HOUR);
  expect(loadedAfterFirst.upstream_used_milli).toBe(5_000);
  const afterFirst = await buildAccountState(env, "user_a", NOW + 2 * HOUR);
  expect(afterFirst.upstream?.credits).toMatchObject({ usedMilli: 5_000, leftMilli: 5_000 });
  expect(afterFirst.hours.usedMilli).toBe(0);

  // Settling 3 more hours (7,500 milli) exhausts the remaining 5,000 Upstream credits and spills only 2,500 into regular used_milli.
  const computer2 = (await ownedComputer(env, "user_a", "inst-up-1"))!;
  expect(computer2.upstream).toBe(true);
  await env.DB.batch([
    ...settleStatements(env, computer2, NOW + 5 * HOUR, statusGuard(computer2)),
    env.DB.prepare("update cloud_computers set status = 'sleeping', awake_since = null where instance_id = ?").bind("inst-up-1"),
  ]);
  const afterOverflow = await buildAccountState(env, "user_a", NOW + 5 * HOUR);
  expect(afterOverflow.upstream?.credits).toMatchObject({ usedMilli: 10_000, leftMilli: 0 });
  expect(afterOverflow.hours.usedMilli).toBe(2_500);
  const trackedOverflow = await env.DB.prepare("select overflow_milli from cloud_upstream_credits where user_id = ?").bind("user_a").first<{ overflow_milli: number }>();
  expect(trackedOverflow?.overflow_milli).toBe(2_500);

  // Rolling into the next monthly period resets Upstream credits back to the full 100.
  const nextMonth = account.period_end + 1_000;
  const afterRoll = await buildAccountState(env, "user_a", nextMonth);
  expect(afterRoll.upstream?.credits).toMatchObject({ includedMilli: 10_000, usedMilli: 0, leftMilli: 10_000 });
  expect(afterRoll.hours.usedMilli).toBe(0);

  // An account with no free plan (refused free plan) receives 0 free Upstream credits.
  sql.exec(`update cloud_accounts set free_refused_at = ${nextMonth} where user_id = 'user_a'`);
  const refused = await buildAccountState(env, "user_a", nextMonth);
  expect(refused.upstream?.credits).toMatchObject({ includedMilli: 0, usedMilli: 0, leftMilli: 0 });
});

it("lists Cloud starting models separately from provider account choices", async () => {
  const snapshot = {
    schemaVersion: 1,
    generatedAt: "2026-12-22T00:00:00Z",
    sources: { artificialAnalysis: { fetchedAt: "2026-12-22T00:00:00Z", ok: true }, modelsDev: { fetchedAt: "2026-12-22T00:00:00Z", ok: true } },
    models: [],
    agents: [],
    prices: {
      "opencode-go": { "glm-5.3": { input: 1, output: 3 }, "deepseek-v4.1-flash": { input: 0.3, output: 1 } },
      opencode: { "claude-sonnet-5": { input: 3, output: 15 }, "deepseek-v4.1-flash-free": { input: 0, output: 0 } },
    },
  };
  const body = JSON.stringify(snapshot);
  sql.exec(`insert into model_registry_snapshots (id, generated_at, bytes, etag, body) values (1, ${NOW}, ${body.length}, 'abc', ?)`, body);
  resetCloudModelCatalogCache();
  try {
    const catalog = await cloudModelCatalog(env, "none", NOW);
    const grok = catalog.providers.find((provider) => provider.provider === "grok");
    expect(grok?.models.map((model) => model.id)).toContain("xai/grok-4.7");
    expect(grok?.models.filter((model) => model.id === "xai/grok-5-beta")).toHaveLength(1);
    expect(grok?.defaultModelId).toBe("xai/grok-4-6");
    expect(grok?.models.every((model) => !model.reasoningTiers.length && !model.defaultReasoningEffort)).toBe(true);
    const opencode = catalog.providers.find((provider) => provider.provider === "opencode");
    const ids = opencode?.models.map((model) => model.id) ?? [];
    expect(ids.filter(id => id.startsWith("opencode/opencode-go/") || id.startsWith("opencode/opencode/"))).toEqual([]);

    // A snapshot that lists what OpenCode and GitHub Copilot offer now: a model with only a price is gone, and the rows have their own names and efforts.
    const listings = {
      "opencode-go": {
        "glm-5.3": { name: "GLM-5.3", efforts: ["low", "high", "max"] },
        "glm-5.3-fast": { name: "GLM-5.3 Fast" }, "subq-savant-1.5": { name: "SubQ Savant 1.5", beta: true },
        "beam-free": { name: "Beam Free" },
      },
      opencode: { "claude-sonnet-5": { name: "Claude Sonnet 5" }, "iceman-free": { name: "Iceman Free" } },
      "github-copilot": {
        auto: { name: "Duplicate Auto" },
        "bad slug": { name: "Invalid identifier" },
        ["x".repeat(300)]: { name: "Overlong identifier" },
        "claude-opus-5.6": { name: "Claude Opus 5.6", efforts: ["low", "medium", "high"] },
        "gpt-6.3-astra": { name: "GPT-6.3 Astra" },
      },
    };
    sql.exec("update model_registry_snapshots set body = ?", JSON.stringify({ ...snapshot, listings }));
    resetCloudModelCatalogCache();
    const withListings = await cloudModelCatalog(env, "zen", NOW);
    const rows = withListings.providers.find((provider) => provider.provider === "opencode")!;
    expect(rows.models.map((model) => [model.id, model.displayName, model.reasoningTiers])).toEqual([
      ["opencode/opencode-go/glm-5.3", "GLM-5.3", ["low", "high", "max"]],
      ["opencode/opencode-go/glm-5.3-fast", "GLM-5.3 Fast", []],
      ["opencode/opencode-go/subq-savant-1.5", "SubQ Savant 1.5", []],
      ["opencode/opencode-go/beam-free", "Beam Free", []],
      ["opencode/opencode/claude-sonnet-5", "Claude Sonnet 5", []],
      ["opencode/opencode/iceman-free", "Iceman Free", []],
    ]);
    expect(rows.defaultModelId).toBe("opencode/opencode/iceman-free");
    expect(rows.models.find(model => model.id === "opencode/opencode-go/beam-free")).not.toHaveProperty("free");

    const copilot = withListings.providers.find((provider) => provider.provider === "copilot")!;
    expect(copilot.defaultModelId).toBe("github-copilot/auto");
    expect(copilot.models.map((model) => [model.id, model.displayName, model.reasoningTiers])).toEqual([
      ["github-copilot/auto", "Auto (GitHub Copilot)", []],
      ["github-copilot/claude-opus-5.6", "Claude Opus 5.6", []],
      ["github-copilot/gpt-6.3-astra", "GPT-6.3 Astra", []],
    ]);

    const qwen = withListings.providers.find((provider) => provider.provider === "qwen")!;
    expect(qwen.defaultModelId).toBe("qwen/qwen3-coder-plus");
    expect(qwen.models.map((model) => model.id)).toContain("qwen/qwen4-max");
    expect(qwen.models.map((model) => model.id)).toContain("qwen/qwen4-35b-a3b");

    sql.exec("update model_registry_snapshots set body = ?", JSON.stringify({ ...snapshot, listings: { opencode: listings.opencode } }));
    resetCloudModelCatalogCache();
    const zenOnly = (await cloudModelCatalog(env, "none", NOW)).providers.find(provider => provider.provider === "opencode");
    expect(zenOnly?.models.map(model => model.id)).toEqual(["opencode/opencode/claude-sonnet-5"]);
  } finally {
    resetCloudModelCatalogCache();
  }
});

// A sleeping computer is never woken to ask, so this answer is all a client has. The title is the person's: sealed only.
it("gives each lane its pull requests from its Git summary, then its Upstream task, then the lane index, and a summary of an older computer still reads", async () => {
  vi.unstubAllGlobals();
  const ownerToken = await mintToken({ sub: HARNESS_OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => HARNESS_NOW);
  const harness = buildCloudHarness({ getToken: () => ownerToken, getClock: () => HARNESS_NOW });
  harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
  seedAccount(harness, HARNESS_OWNER);
  const ORIGIN = "https://github.com/acme/widgets";
  const lanes = {
    saved: "9e7d6c5b-4a3f-4321-8765-4321fedcba98",
    fork: "8d7c6b5a-3e2f-4321-8765-4321fedcba97",
    older: "7b6a5c4d-3e2f-4321-8765-4321fedcba96",
    none: "6c5b4a3d-2e1f-4321-8765-4321fedcba95",
  };
  const project = { projectKey: "github.com/acme/widgets" };
  const pr = (number: number, extra: object = {}) => ({
    number, title: `Private title ${number}`, state: "open", repoOwner: "acme", repoName: "widgets", headBranch: "ade/fix", baseBranch: "main",
    headRepoFullName: "acme/widgets", updatedAt: HARNESS_NOW - HARNESS_HOUR, ...extra,
  });
  const save = async (name: keyof typeof lanes, prs?: unknown) => {
    expect((await harness.send(HARNESS_OWNER, "PUT", `/cloud/git/mk-${name}/${lanes[name]}`, {
      instanceId: `box${name}`, ...project, summary: { branch: "ade/fix", dirty: false, ahead: 0, behind: 0, changed: [], checkedAt: HARNESS_NOW, ...(prs ? { prs } : {}) },
    })).status).toBe(200);
  };
  for (const [name, laneId] of Object.entries(lanes)) {
    seedComputer(harness, {
      instance_id: `box${name}`, machine_key: `mk-${name}`, lane_id: laneId, lane_name: name, lane_project_origin: ORIGIN, status: "sleeping",
      lane_work_json: JSON.stringify({ checkedAt: HARNESS_NOW, unpushed: false, prState: "draft" }),
    });
  }
  const index = (name: keyof typeof lanes, prNumber: number, projectKey = project.projectKey) =>
    harness.insert("account_lane_index", { user_id: HARNESS_OWNER, machine_key: `mk-${name}`, lane_id: lanes[name], name, project_key: projectKey, pr_number: prNumber, updated_at: HARNESS_NOW });
  const task = (name: keyof typeof lanes, prNumber: number, state: string | null) =>
    harness.insert("cloud_upstream_tasks", { user_id: HARNESS_OWNER, launch_id: lanes[name], repo: "acme/widgets", issue_number: 1, issue_title: "", created_at: HARNESS_NOW, branch: "fix-1", pr_number: prNumber, pr_state: state });

  // More than the cap, with one entry nobody can read among them.
  const links = { chatSessionIds: ["chat-1", "chat-2"], crossLaneChatSessionIds: ["chat-2"], dismissedChatSessionIds: ["chat-3"] };
  await save("saved", [pr(30, links), { number: 0 }, ...Array.from({ length: 11 }, (_, at) => pr(29 - at))]);
  task("saved", 30, "merged");
  index("saved", 99);
  // Its computer names no pull request; the server found the one from the fork.
  await save("fork", []);
  task("fork", 7, null);
  index("fork", 98);
  // Asleep since before computers saved pull requests.
  await save("older");
  index("older", 41);
  await save("none");
  index("none", 97, "github.com/acme/other");

  const read = async () => {
    const overview = (await (await harness.send(HARNESS_OWNER, "GET", `/cloud/projects/overview?origin=${encodeURIComponent(ORIGIN)}`)).json()) as { lanes: Array<{ laneId: string; prs: Array<{ number: number }> }> };
    return new Map(overview.lanes.map((lane) => [lane.laneId, lane.prs]));
  };
  const prs = await read();
  // The computer's own words and links, with the merge the server heard of later. The index adds nothing to them.
  expect(prs.get(lanes.saved)).toHaveLength(10);
  expect(prs.get(lanes.saved)![0]).toEqual(pr(30, { ...links, state: "merged" }));
  expect(prs.get(lanes.saved)!.map((row) => row.number)).toEqual([30, 29, 28, 27, 26, 25, 24, 23, 22, 21]);
  const bare = { title: null, repoOwner: "acme", repoName: "widgets", headBranch: null, baseBranch: null, headRepoFullName: null, updatedAt: null };
  expect(prs.get(lanes.fork)).toEqual([{ ...bare, number: 7, state: "open", headBranch: "fix-1" }]);
  expect(prs.get(lanes.older)).toEqual([{ ...bare, number: 41, state: "draft" }]);
  expect(prs.get(lanes.none)).toEqual([]);

  // A full saved list never costs the lane its Upstream task's own, and a save that names no list (a failed read) keeps the last one.
  await save("fork", Array.from({ length: 10 }, (_, at) => pr(60 - at, { state: "merged" })));
  await save("saved");
  const later = await read();
  expect(later.get(lanes.fork)!.map((row) => row.number)).toEqual([7, 60, 59, 58, 57, 56, 55, 54, 53, 52]);
  expect(later.get(lanes.saved)).toEqual(prs.get(lanes.saved));

  // Nothing the account keeps in plain text names the pull request.
  for (const table of ["cloud_git_summaries", "cloud_computers", "account_lane_index"]) {
    expect(JSON.stringify(harness.rows(`select * from ${table}`))).not.toContain("Private title");
  }
});
