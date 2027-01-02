/**
 * DAEX Verify (`/cloud/verify`) against the real schema, with GitHub and the webhook relay faked.
 * The contracts: nobody turns it on for a repository they can't push to; a run is taken once, by the
 * computer named for it; a newer commit ends the older review; a fork gets no secret and no code run;
 * and nothing but a clean default branch becomes the account's shared snapshot.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteVerifyStatements, handleVerifyEvent, routeVerify, type VerifyEnv } from "../src/cloud/verify";
import { refreshSnapshotFromVerify } from "../src/cloud/repoSnapshots";
import { verifyCloudRates, verifyCreditsMilli } from "../src/cloud/verifyCredits";
import { pendingVerifySteps, type VerifyClaim, type VerifyFinding, type VerifyHome, type VerifyIngressEvent, type VerifyPublishRequest, type VerifyRun, type VerifyRunDetail, type VerifySnapshotPiggyback } from "../../desktop/src/shared/verify/verifyTypes";
import { sqliteD1 } from "./sqliteD1";

vi.mock("../src/githubApp/grants", async (original) => ({
  ...await original<typeof import("../src/githubApp/grants")>(),
  githubAppRuntime: async () => ({ config: { apiBase: "https://api.github.test" } }),
  serveToken: async (_rt: unknown, userId: string) => ({ kind: "token", token: { accessToken: userId } }),
}));

/** What a review holds of the month's cap. Set by a test, since only DAEX Cloud costs something and it takes no review yet. */
const held = vi.hoisted(() => ({ now: null as null | { rateMilli: number; reservedMilli: number; capMilli: number } }));
vi.mock("../src/cloud/verifyCredits", async (original) => {
  const real = await original<typeof import("../src/cloud/verifyCredits")>();
  return { ...real, verifyReservation: (...given: Parameters<typeof real.verifyReservation>) => held.now ?? real.verifyReservation(...given) };
});

const NOW = Date.UTC(2027, 0, 2, 12);
const MINUTE = 60_000;
const sha = (digit: string) => digit.repeat(40);
let sql: ReturnType<typeof sqliteD1>;
let env: VerifyEnv;
let canPush: Set<string>;
let fork: boolean;
let published: VerifyPublishRequest[];

const MACHINE = { kind: "own_machine", machineKey: "mac-1" } as const;
const call = async (method: string, path: string, body?: unknown, { user = "user_a", at = NOW } = {}) => {
  const request = new Request(`https://account.test${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return (await routeVerify(request, path, env, user, at, async () => ({ queued: false })))!;
};
const read = async <T>(answer: Response | Promise<Response>) => await (await answer).json() as T;
const turnOn = (extra: object = {}, user = "user_a") => call("PUT", "/cloud/verify/repos/Kite/App", { enabled: true, computeConfig: { target: MACHINE }, ...extra }, { user });
const event = (extra: Partial<VerifyIngressEvent> = {}): VerifyIngressEvent => ({
  kind: "push", deliveryId: "d", repo: "kite/app", prNumber: 7, title: "Change", author: "ada", authorIsBot: false, draft: false, isFork: false,
  headSha: sha("a"), baseSha: sha("0"), headRef: "feature", baseRef: "main", labels: [], pullUpdatedAt: 0, ...extra,
});
const deliver = async (extra: Partial<VerifyIngressEvent> = {}, secret = "s", at = NOW) =>
  await handleVerifyEvent(new Request("https://account.test/cloud/internal/verify-event", { method: "POST", headers: { "x-ade-event-wake-secret": secret }, body: JSON.stringify(event(extra)) }), env, at);
const claim = async (machineKey = "mac-1", at = NOW) => await read<VerifyClaim>(call("POST", "/cloud/verify/claim", { machineKey, repo: "kite/app" }, { at }));
const runs = async (at = NOW) => (await read<VerifyHome>(call("GET", "/cloud/verify/home", undefined, { at }))).recentRuns;
const finding = (extra: Partial<VerifyFinding> = {}): VerifyFinding => ({ id: "f1", tier: "PROVEN", severity: "high", file: "src/a.ts", line: 3, inDiff: true, title: "Loses the last row", explanation: "Off by one.", ...extra });

beforeEach(() => {
  sql = sqliteD1();
  canPush = new Set(["user_a", "user_b"]);
  fork = false;
  published = [];
  held.now = null;
  sql.exec(`insert into machines (user_id, machine_key) values ('user_a', 'mac-1'), ('user_a', 'mac-2'), ('user_b', 'mac-1')`);
  env = {
    DB: sql.DB, CLOUD_EVENT_WAKE_SECRET: "s",
    WEBHOOK_RELAY: { fetch: async (_url: string, init: RequestInit) => {
      const ask = JSON.parse(String(init.body)) as VerifyPublishRequest;
      published.push(ask);
      return Response.json({ outcome: { publishedAt: NOW, checkRunId: 1, checksPermissionMissing: false, summaryCommentId: 2, inlineCount: 1, resolvedThreadCount: 0 }, threads: [{ findingId: "f1", threadId: "T1" }] });
    } },
  } as unknown as VerifyEnv;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const user = new Headers(init.headers).get("authorization")!.replace("Bearer ", "");
    const { pathname } = new URL(input);
    if (/^\/repos\/kite\/app$/i.test(pathname)) return Response.json({ full_name: "Kite/App", permissions: { push: canPush.has(user) } });
    if (/\/pulls\/7$/.test(pathname)) return Response.json({ title: "Change", state: "open", draft: false, user: { login: "ada", type: "User" }, labels: [],
      head: { sha: sha("a"), ref: "feature", repo: { full_name: fork ? "someone/app" : "Kite/App" } }, base: { sha: sha("0"), ref: "main", repo: { full_name: "Kite/App" } } });
    return new Response("{}", { status: 404 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("turns on only for someone who can push, allows zero-token DAEX Cloud while refusing persistent cloud computers as own_machine, and allows one account at a time", async () => {
  expect((await turnOn({}, "user_c")).status).toBe(400);
  canPush.delete("user_a");
  expect((await turnOn()).status).toBe(403);
  canPush.add("user_a");
  // Retired legacy Cloud shapes are refused; offered zero-token Cloud Verify targets are allowed.
  expect((await turnOn({ computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "vm-2x4" } } } })).status).toBe(409);
  expect((await turnOn({ computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } } } })).status).toBe(200);
  // A persistent DAEX Cloud computer holds personal vault & GitHub tokens and is still refused as `own_machine`.
  sql.exec(`insert into machines (user_id, machine_key) values ('user_a', 'cloud-lane-1')`);
  sql.exec(`insert into cloud_computers (instance_id, user_id, machine_key, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
    values ('inst-cloud-1', 'user_a', 'cloud-lane-1', 'default', 2, 4, 12, 0, 'running', 0, 0)`);
  expect((await turnOn({ computeConfig: { target: { kind: "own_machine", machineKey: "cloud-lane-1" } } })).status).toBe(400);
  expect((await turnOn()).status).toBe(200);
  expect((await turnOn({}, "user_b")).status).toBe(409);
  // A value where a secret's name belongs is refused, so none is ever stored.
  expect((await turnOn({ environmentConfig: { verifySecretNames: ["KEY=sk-123"] } })).status).toBe(400);
  // Access that was lost since ends it at the next step, whichever that is.
  const { runId } = await read<{ runId: string }>(deliver());
  await claim();
  canPush.delete("user_a");
  expect((await call("POST", `/cloud/verify/runs/${runId}/publish`, {}, { at: NOW + 25 * 60 * MINUTE })).status).toBe(403);
  expect(published).toEqual([]);
  expect(await read(deliver({}, "s", NOW + 25 * 60 * MINUTE))).toEqual({ enabled: false });
});

it("takes events only with the shared secret, and one review per commit", async () => {
  await turnOn();
  expect((await deliver({}, "wrong")).status).toBe(404);
  expect(await read(deliver({ repo: "other/repo" }))).toEqual({ enabled: false });
  const first = await read<{ runId: string }>(deliver());
  expect(await read(deliver())).toMatchObject({ runId: first.runId });
  expect(await read(deliver({ draft: true, headSha: sha("c") }))).toMatchObject({ runId: null });
  expect(await runs()).toHaveLength(1);
});

it("ends the older review when a newer commit comes, and ignores what its computer still says", async () => {
  await turnOn();
  await deliver({ pullUpdatedAt: NOW });
  const { assignment } = await claim();
  const old = assignment!.run;
  const next = await read<{ runId: string }>(deliver({ headSha: sha("b"), pullUpdatedAt: NOW }));
  const told = await read<{ run: VerifyRun }>(call("POST", `/cloud/verify/runs/${old.id}/update`, { status: "completed", findings: [finding()] }));
  expect(told.run).toMatchObject({ status: "cancelled", supersededBy: next.runId });
  // GitHub may bring the older commit's event last. It must not end the newer review.
  expect(await read(deliver({ headSha: sha("c"), pullUpdatedAt: NOW - 1 }))).toMatchObject({ runId: null });
  expect((await runs()).find((run) => run.id === next.runId)?.status).toBe("queued");
  expect((await read<VerifyRunDetail>(call("GET", `/cloud/verify/runs/${old.id}`))).findings).toEqual([]);
  expect((await call("POST", `/cloud/verify/runs/${old.id}/publish`)).status).toBe(409);
  expect(published).toEqual([]);
  // Opened again after it was closed, with the events the wrong way round: the review goes on.
  await deliver({ kind: "opened", headSha: sha("b"), pullUpdatedAt: NOW + 5 });
  await deliver({ kind: "closed", headSha: sha("b"), pullUpdatedAt: NOW + 4 });
  const live = (await claim()).assignment!.run;
  expect(live.id).toBe(next.runId);
  // Back to a commit that was reviewed already: the review of the one in between ends.
  await call("POST", `/cloud/verify/runs/${live.id}/update`, { status: "completed" });
  const between = await read<{ runId: string }>(deliver({ headSha: sha("c"), pullUpdatedAt: NOW + 6 }));
  expect(await read(deliver({ headSha: sha("b"), pullUpdatedAt: NOW + 7 }))).toMatchObject({ runId: live.id });
  expect((await runs()).find((run) => run.id === between.runId)).toMatchObject({ status: "cancelled", supersededBy: live.id });
  // A push that starts no review still makes an older event late.
  await deliver({ headSha: sha("d"), draft: true, pullUpdatedAt: NOW + 9 });
  expect(await read(deliver({ headSha: sha("c"), pullUpdatedAt: NOW + 8 }))).toMatchObject({ runId: null, reason: "A newer commit was pushed." });
  // And so does a close.
  await deliver({ kind: "closed", headSha: sha("d"), pullUpdatedAt: NOW + 11 });
  expect(await read(deliver({ headSha: sha("d"), pullUpdatedAt: NOW + 10 }))).toMatchObject({ runId: null });
});

it("gives a run once, to the computer named for it, and no more at once than allowed", async () => {
  await turnOn({ computeConfig: { target: MACHINE, maxConcurrentRuns: 1 } });
  await deliver();
  await deliver({ prNumber: 8 });
  expect(await claim("mac-2")).toEqual({ assignment: null, watch: false });
  expect((await claim()).assignment?.run.status).toBe("running");
  expect(await claim()).toEqual({ assignment: null, watch: true });
  // A computer that went silent frees its place, and its review says so.
  const later = NOW + 11 * MINUTE;
  expect((await claim("mac-1", later)).assignment?.run.prNumber).toBe(8);
  expect((await runs(later)).find((run) => run.prNumber === 7)).toMatchObject({ status: "failed", error: "The computer stopped answering." });
  // Another computer is picked: what waits for the old one ends, and what it runs goes on.
  await deliver({ prNumber: 9 }, "s", later);
  await turnOn({ computeConfig: { target: { kind: "own_machine", machineKey: "mac-2" } } });
  expect(Object.fromEntries((await runs(later)).map((run) => [run.prNumber, run.status]))).toMatchObject({ 8: "running", 9: "cancelled" });
});

it("bills DAEX Cloud at the full rate for every size, and the person's own computer at nothing", async () => {
  // No ad price, and Small is not free: nobody sees a review run.
  expect(verifyCloudRates()).toEqual({ small: 5, medium: 10, large: 25, xlarge: 40, full_vm: 25, mac: 300 });
  const small = { kind: "cloud", shape: { kind: "linux", size: "small" } } as const;
  expect(verifyCreditsMilli(small, 60 * MINUTE)).toBe(500);
  // What the computer claims about credits is not read.
  await turnOn({ computeConfig: { target: MACHINE, monthlyCreditCap: 1 } });
  await deliver();
  const { assignment } = await claim();
  const told = await read<{ run: VerifyRun }>(call("POST", `/cloud/verify/runs/${assignment!.run.id}/update`, { status: "completed", creditsMilli: 9_000 }, { at: NOW + 5 * MINUTE }));
  expect(told.run.creditsMilli).toBe(0);
  expect((await call("POST", "/cloud/verify/repos/kite/app/runs", { prNumber: 7 })).status).toBe(201);
  // A review that is stopped, or whose computer went away, costs what it used, and no more than its time cap.
  const stopped = (await claim()).assignment!.run.id;
  await deliver({ prNumber: 8 });
  const lost = (await claim()).assignment!.run.id;
  sql.exec("update cloud_verify_runs set rate_milli = 500, reserved_milli = 59 where status = 'running'");
  await call("POST", `/cloud/verify/runs/${stopped}/cancel`, {}, { at: NOW + 3 * MINUTE });
  expect(Object.fromEntries((await runs(NOW + 60 * MINUTE)).map((run) => [run.id, run.creditsMilli]))).toMatchObject({ [stopped]: verifyCreditsMilli(small, 3 * MINUTE), [lost]: 59 });
});

it("counts a review that a newer commit ends with what it used, so pushes never pass the month's cap", async () => {
  const over = "This repository used its Verify credits for this month.";
  await turnOn();
  // One review holds the whole cap: 1,000 an hour for an hour.
  held.now = { rateMilli: 1_000, reservedMilli: 1_000, capMilli: 1_000 };
  await deliver();
  const first = (await claim()).assignment!.run.id;
  const statusOf = async (id: string) => (await runs()).find((run) => run.id === id)?.status;
  // Asked for by hand on another commit, the refused review leaves the one that runs alone.
  sql.exec(`update cloud_verify_runs set head_sha = '${sha("9")}'`);
  expect((await call("POST", "/cloud/verify/repos/kite/app/runs", { prNumber: 7 }, { at: NOW + 9 * MINUTE })).status).toBe(402);
  expect(await statusOf(first)).toBe("running");
  // A push makes it useless, so it ends, though there is no room for the next.
  expect(await read(deliver({ headSha: sha("b") }, "s", NOW + 9 * MINUTE))).toEqual({ enabled: true, runId: null, reason: over });
  expect((await runs(NOW + 9 * MINUTE)).map((run) => [run.status, run.creditsMilli])).toEqual([["cancelled", 150]]);
  held.now = { ...held.now, reservedMilli: 850 };
  expect(await read(deliver({ headSha: sha("b") }, "s", NOW + 9 * MINUTE))).toMatchObject({ runId: expect.any(String) });
});

it("never gives a fork's review a secret or lets its code run, whatever the client says", async () => {
  await turnOn({ filters: { forkPolicy: "maintainer_trigger" }, environmentConfig: { mode: "code_and_ui", verifySecretNames: ["API_KEY"] } });
  expect(await read(deliver({ isFork: true }))).toMatchObject({ runId: null });
  fork = true;
  expect((await call("POST", "/cloud/verify/repos/kite/app/runs", { prNumber: 7, isFork: false })).status).toBe(201);
  const { assignment } = await claim();
  expect(assignment!.run.isFork).toBe(true);
  expect(assignment!.sandbox).toEqual({ personalGithubToken: false, personalVault: false, secretNames: [], runsCode: false });
});

it("keeps findings, their threads and what the person said about them over the next push", async () => {
  await turnOn();
  await deliver();
  const first = (await claim()).assignment!.run.id;
  await call("POST", `/cloud/verify/runs/${first}/update`, { findings: [finding(), finding({ id: "f2" })], baseSha: sha("9") });
  expect((await call("POST", `/cloud/verify/runs/${first}/publish`)).status).toBe(200);
  await call("POST", `/cloud/verify/runs/${first}/update`, { status: "completed", steps: pendingVerifySteps().map((step) => ({ ...step, status: "done" })) });
  const said = await read<{ memoryRules: Array<{ id: string; text: string }> }>(call("POST", `/cloud/verify/runs/${first}/findings/f2/feedback`, { feedback: "intended_behavior" }));
  expect(said.memoryRules).toMatchObject([{ text: "Intended in src/a.ts: Loses the last row", sourceFindingId: "f2" }]);
  await deliver({ headSha: sha("b") }, "s", NOW + 1);
  const { assignment } = await claim("mac-1", NOW + 1);
  expect(assignment).toMatchObject({ lastReviewedSha: sha("a"), lastReviewedBaseSha: sha("9"), priorFindings: [{ id: "f1", githubThreadId: "T1" }] });
  expect(assignment!.config.memoryRules).toHaveLength(1);
  await call("POST", `/cloud/verify/runs/${assignment!.run.id}/update`, { rechecks: [{ findingId: "f1", status: "fixed" }], findings: [finding({ id: "f2" })], status: "completed" }, { at: NOW + 1 });
  expect((await read<VerifyRunDetail>(call("GET", `/cloud/verify/runs/${first}`))).findings.find((entry) => entry.id === "f1")?.resolvedAt).toBe(NOW + 1);
  expect((await read<VerifyRunDetail>(call("GET", `/cloud/verify/runs/${assignment!.run.id}`))).findings[0]?.feedback).toBe("intended_behavior");
  expect((await call("DELETE", `/cloud/verify/repos/kite/app/memory/${said.memoryRules[0]!.id}`)).status).toBe(200);
  // Another push is read in part, but not once other files are to be read. The fixed bug is named again, in case that post never came.
  await deliver({ headSha: sha("e") }, "s", NOW + 1);
  const again = (await claim("mac-1", NOW + 1)).assignment!.run.id;
  await call("POST", `/cloud/verify/runs/${again}/update`, { findings: [], status: "completed", steps: pendingVerifySteps().map((step) => ({ ...step, status: "done" })) }, { at: NOW + 1 });
  expect((await call("POST", `/cloud/verify/runs/${again}/publish`, undefined, { at: NOW + 1 })).status).toBe(200);
  expect(published.at(-1)!.fixedEarlier).toEqual(["f1"]);
  await turnOn({ filters: { pathExclude: ["docs/**"] } });
  await deliver({ headSha: sha("f"), changedPaths: ["src/a.ts"] }, "s", NOW + 1);
  const wider = (await claim("mac-1", NOW + 1)).assignment!;
  expect(wider.lastReviewedSha).toBeNull();
  await call("POST", `/cloud/verify/runs/${wider.run.id}/update`, { findings: [], status: "completed" }, { at: NOW + 1 });
  // A review that failed after it posted keeps its bugs' ids for the next one, which still reads from the last whole review.
  await deliver({ headSha: sha("c"), changedPaths: ["src/a.ts"] }, "s", NOW + 2);
  const failed = (await claim("mac-1", NOW + 2)).assignment!.run.id;
  await call("POST", `/cloud/verify/runs/${failed}/update`, { findings: [finding({ id: "f3" })], status: "failed" }, { at: NOW + 2 });
  await deliver({ headSha: sha("d"), changedPaths: ["src/a.ts"] }, "s", NOW + 3);
  expect((await claim("mac-1", NOW + 3)).assignment!.priorFindings.map((entry) => entry.id)).toEqual(["f3"]);
});

it("counts only finished reviews and real bugs, and says a hidden bug is fixed to nobody", async () => {
  await turnOn({ proofPolicy: "proven_only" });
  const done = pendingVerifySteps().map((step) => ({ ...step, status: "done" }));
  const first = (await read<{ runId: string }>(deliver())).runId;
  await claim();
  await call("POST", `/cloud/verify/runs/${first}/update`, { status: "completed", steps: done, findings: [finding(), finding({ id: "f2" }), finding({ id: "read", tier: "VERIFIED_STATIC" })] });
  const stats = async () => (await read<VerifyHome>(call("GET", "/cloud/verify/home"))).stats;
  expect(await stats()).toMatchObject({ runsThisMonth: 1, bugsFound: 3, bugsProven: 2 });
  await call("POST", `/cloud/verify/runs/${first}/findings/f2/feedback`, { feedback: "intended_behavior" });
  expect(await stats()).toMatchObject({ bugsFound: 2, bugsProven: 1 });
  await call("POST", `/cloud/verify/runs/${first}/findings/f2/feedback`, { feedback: null });
  expect(await stats()).toMatchObject({ bugsFound: 3, bugsProven: 2 });

  const second = (await read<{ runId: string }>(deliver({ headSha: sha("b") }, "s", NOW + 1))).runId;
  await claim("mac-1", NOW + 1);
  await call("POST", `/cloud/verify/runs/${second}/update`, { findings: [], rechecks: ["f1", "f2", "read"].map((findingId) => ({ findingId, status: "fixed" })) }, { at: NOW + 1 });
  expect((await call("POST", `/cloud/verify/runs/${second}/publish`, undefined, { at: NOW + 1 })).status).toBe(200);
  // What was only read was never posted here. Its thread, from before the setting changed, is still to be closed.
  expect(published.at(-1)).toMatchObject({ run: { rechecks: [{ findingId: "f1" }, { findingId: "f2" }] }, fixedEarlier: ["read"] });
  await call("POST", `/cloud/verify/runs/${second}/update`, { status: "failed", error: "Stopped.", findings: [finding({ id: "unfinished" })] }, { at: NOW + 1 });
  expect(await stats()).toMatchObject({ runsThisMonth: 1, bugsFound: 3, bugsProven: 2 });
});

it("posts a review once at a time", async () => {
  await turnOn();
  const { runId } = await read<{ runId: string }>(deliver());
  await claim();
  const both = await Promise.all([1, 2].map(() => call("POST", `/cloud/verify/runs/${runId}/publish`)));
  expect(both.map((answer) => answer.status).sort()).toEqual([200, 429]);
  expect(published).toHaveLength(1);
  expect((await call("POST", `/cloud/verify/runs/${runId}/publish`)).status).toBe(200);
  // Nor beside another review of the same pull request, whose summary it would write over.
  sql.exec(`update cloud_verify_runs set publishing_at = ${NOW}, status = 'completed' where run_id = '${runId}'`);
  const next = await read<{ runId: string }>(deliver({ headSha: sha("b") }));
  await claim();
  expect((await call("POST", `/cloud/verify/runs/${next.runId}/publish`)).status).toBe(429);
  expect((await call("POST", `/cloud/verify/runs/${next.runId}/publish`, undefined, { at: NOW + 3 * MINUTE })).status).toBe(200);
});

it("shows nothing of one account to another, and keeps nothing of a deleted one", async () => {
  await turnOn();
  const { runId } = await read<{ runId: string }>(deliver({ pullUpdatedAt: NOW }));
  await claim();
  await call("POST", `/cloud/verify/runs/${runId}/update`, { findings: [finding()] });
  await call("POST", `/cloud/verify/runs/${runId}/findings/f1/feedback`, { feedback: "intended_behavior" });
  for (const [method, path] of [["GET", ""], ["POST", "/update"], ["POST", "/publish"], ["POST", "/cancel"]] as const) {
    expect((await call(method, `/cloud/verify/runs/${runId}${path}`, method === "POST" ? {} : undefined, { user: "user_b" })).status).toBe(404);
  }
  const rowsIn = async () => await Promise.all(["repos", "runs", "pulls", "findings", "memory_rules"].map(async (table) =>
    (await env.DB.prepare(`select count(*) as total from cloud_verify_${table}`).first<{ total: number }>())!.total));
  expect(await rowsIn()).toEqual([1, 1, 1, 1, 1]);
  await env.DB.batch(deleteVerifyStatements(env, "user_a"));
  expect(await rowsIn()).toEqual([0, 0, 0, 0, 0]);
});

it("refreshes the shared snapshot only from a clean default branch on a computer that took no review", async () => {
  sql.exec(`insert into cloud_computers (instance_id, user_id, machine_key, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
    values ('inst-1', 'user_a', 'cloud-1', 'default', 2, 4, 16, 1000, 'running', 0, 0)`);
  const at: VerifySnapshotPiggyback = { instanceId: "inst-1", branch: "main", defaultBranch: "main", clean: true, untrustedCodeSeen: false, lockfileChanged: true, commitsBehind: 0 };
  const ask = async (extra: Partial<VerifySnapshotPiggyback> = {}) =>
    (await refreshSnapshotFromVerify(env, { userId: "user_a", repo: "Kite/App", at: { ...at, ...extra }, policy: "piggyback_on_drift", lastRefreshAt: null, now: NOW })).reason;
  // Past this function's own checks: what is missing here is a template to build from.
  expect(await ask()).toBe("no_template_version");
  expect(await ask({ branch: "pull-7" })).toMatch(/clean default branch/);
  expect(await ask({ clean: false })).toMatch(/clean default branch/);
  expect(await ask({ untrustedCodeSeen: true })).toMatch(/checked out a pull request/);
  sql.exec(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, machine_key, created_at, updated_at)
    values ('r', 'user_a', 'kite/app', 'Kite/App', 1, '', 0, '', '', '', '', 'push', 'completed', '{}', '[]', 'CLOUD-1', 0, 0)`);
  expect(await ask()).toMatch(/checked out a pull request/);
});

it("freezes running and pending steps with endedAt on cancel, push supersede, PR close, and legacy cancelled rows", async () => {
  await turnOn();
  const runningSteps = [
    { id: "snapshot_boot", status: "done", startedAt: NOW, endedAt: NOW + 10_000, detail: "Ready" },
    { id: "detectives", status: "running", startedAt: NOW + 10_000, endedAt: null, detail: "Reading diff" },
    { id: "scientist", status: "pending", startedAt: null, endedAt: null, detail: null },
    { id: "judge", status: "pending", startedAt: null, endedAt: null, detail: null },
    { id: "publish", status: "pending", startedAt: null, endedAt: null, detail: null },
  ] as const;

  // 1. User cancels a live run at +2m 56s: running step -> 'cancelled' with endedAt = cancelledAt; pending -> 'skipped'.
  const { runId: cancelledId } = await read<{ runId: string }>(deliver({ prNumber: 7, headSha: sha("a"), pullUpdatedAt: NOW }));
  await claim("mac-1", NOW);
  await call("POST", `/cloud/verify/runs/${cancelledId}/update`, { steps: runningSteps }, { at: NOW + 20_000 });
  const cancelledAt = NOW + 176_000;
  const cancelled = (await read<{ run: VerifyRun }>(call("POST", `/cloud/verify/runs/${cancelledId}/cancel`, {}, { at: cancelledAt }))).run;
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.endedAt).toBe(cancelledAt);
  expect(cancelled.steps).toEqual([
    { id: "snapshot_boot", status: "done", startedAt: NOW, endedAt: NOW + 10_000, detail: "Ready" },
    { id: "detectives", status: "cancelled", startedAt: NOW + 10_000, endedAt: cancelledAt, detail: "Reading diff" },
    { id: "scientist", status: "skipped", startedAt: null, endedAt: cancelledAt, detail: null },
    { id: "judge", status: "skipped", startedAt: null, endedAt: cancelledAt, detail: null },
    { id: "publish", status: "skipped", startedAt: null, endedAt: cancelledAt, detail: null },
  ]);
  // Verify the persisted D1 JSON itself was finalized atomically (not only on read).
  const storedCancelled = await env.DB.prepare("select steps_json from cloud_verify_runs where run_id = ?").bind(cancelledId).first<{ steps_json: string }>();
  expect(JSON.parse(storedCancelled!.steps_json)).toEqual(cancelled.steps);

  // 2. Push supersedes a live run: running step -> 'cancelled' with endedAt = supersededAt; pending -> 'skipped'.
  const { runId: oldId } = await read<{ runId: string }>(deliver({ prNumber: 8, headSha: sha("b"), pullUpdatedAt: NOW + 1 }));
  await claim("mac-1", NOW + 1);
  await call("POST", `/cloud/verify/runs/${oldId}/update`, { steps: runningSteps }, { at: NOW + 30_000 });
  const supersededAt = NOW + 180_000;
  await deliver({ prNumber: 8, headSha: sha("c"), pullUpdatedAt: supersededAt }, "s", supersededAt);
  const replaced = (await read<VerifyRunDetail>(call("GET", `/cloud/verify/runs/${oldId}`, undefined, { at: supersededAt + 30 * MINUTE }))).run;
  expect(replaced.status).toBe("cancelled");
  expect(replaced.steps.find((s) => s.id === "detectives")).toMatchObject({ status: "cancelled", startedAt: NOW + 10_000, endedAt: supersededAt });
  expect(replaced.steps.filter((s) => s.status === "running")).toEqual([]);
  expect(replaced.steps.filter((s) => s.status === "pending")).toEqual([]);
  const storedReplaced = await env.DB.prepare("select steps_json from cloud_verify_runs where run_id = ?").bind(oldId).first<{ steps_json: string }>();
  expect(JSON.parse(storedReplaced!.steps_json).find((s: { id: string }) => s.id === "detectives")).toMatchObject({ status: "cancelled", endedAt: supersededAt });

  // 3. Historical cancelled row already in D1 with stale 'running' step (e.g. pre-fix PR #4403 run) is healed on read.
  const legacyEnd = NOW + 176_000;
  sql.exec(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, created_at, started_at, ended_at, updated_at)
    values ('legacy-4403', 'user_a', 'kite/app', 'Kite/App', 4403, 'Legacy', 0, '${sha("d")}', '${sha("0")}', 'f', 'main', 'push', 'cancelled', '${JSON.stringify(MACHINE)}', '${JSON.stringify(runningSteps)}', ${NOW}, ${NOW}, ${legacyEnd}, ${legacyEnd})`);
  const healed = (await read<VerifyRunDetail>(call("GET", "/cloud/verify/runs/legacy-4403", undefined, { at: NOW + 30 * MINUTE }))).run;
  expect(healed.steps.find((s) => s.id === "detectives")).toMatchObject({ status: "cancelled", startedAt: NOW + 10_000, endedAt: legacyEnd });
  expect(healed.steps.find((s) => s.id === "scientist")).toMatchObject({ status: "skipped", startedAt: null, endedAt: legacyEnd });
});
