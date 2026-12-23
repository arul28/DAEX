/**
 * DAEX Upstream (`/cloud/upstream`) against the real schema, with GitHub's
 * public API faked. An issue's text goes to an agent with a person's own AI
 * plan, so what the server may name is the contract: nothing at all for an
 * account the switch does not reach, no issue a stranger wrote, and no
 * project the owner did not approve or that is not public. So is who holds an
 * issue, and that a merged pull request counts.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleOwnerUpstream, refuseUpstreamRetry, routeUpstream, upstreamLaneStatements, upstreamReposOfComputer } from "../src/cloud/upstream";
import type { AccountLaneIndexEntry, CloudUpstreamHome } from "../src/cloud/contract";
import type { CloudEnv } from "../src/cloud/store";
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
