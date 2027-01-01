import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const sentry = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", async (o) => ({ ...(await o<typeof import("@sentry/cloudflare")>()), captureMessage: sentry }));
import { afterComputerDeleted } from "../src/cloud/computerDeleteAfter";
import { keepForgottenLaneStatements, removeCopiesOfMovedLane, routeLaneBackups } from "../src/cloud/laneBackups";
import { CLOUD_BACKUP_MAX_ACCOUNT_BYTES, CLOUD_DELETED_LANE_KEEP_MS, CLOUD_INSTANCE_HEADER } from "../src/cloud/contract";
import { pruneDeletedLanes, routeDeletedLanes } from "../src/cloud/deletedLanes";
import { safeWorkerLog } from "../../worker-common/src/sentryLogs";
import { runIdleCleanup, scrubIgnoredNames } from "../src/cloud/idleCleanup";
import { listLanesWithoutComputer, routeLanesWithoutComputer } from "../src/cloud/lanesWithoutComputer";
import { runProjectComputerDeletes } from "../src/cloud/projectComputers";
import { createCloudProvider } from "../src/cloud/provider";
import { sealJson, userKeys } from "../src/cloud/seal";
import type { CloudEnv } from "../src/cloud/store";
import { createCloudApiClient } from "../../desktop/src/shared/cloudApiClient";
import { stagedVersionId, unownedBranchId } from "../../desktop/src/main/services/git/unownedBranches";
import { ignoredCopyId, mainFolderIgnoredCopyId } from "../../ade-cli/src/services/cloudChats/cloudIgnoredCopy";
import { buildCloudHarness, INSTANCE, NOW as HARNESS_NOW, OWNER, provide, providerCalls, seedAccount, seedComputer, seedWebLaneBackup } from "./cloudAccountHarness";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { handleCloudRequest } from "../src/cloud/routes";
import { mintToken } from "./jwks";
import { memoryBucket } from "./memoryBucket";
import { sqliteD1 } from "./sqliteD1";

/**
 * A saved copy that stays could later bring back edits the person undid, so no
 * delete says "deleted" for one. An upload can overtake a delete between its
 * read and its write; the same delete again finishes it.
 */

const NOW = Date.UTC(2026, 11, 24);
const receipt = (machineKey: string) => ({ machineKey, fingerprint: "c".repeat(64) });
const COMPUTER = { user_id: "user-1", instance_id: "abcde12345", machine_key: "key-a", lane_id: "lane-1" };

let exec: ReturnType<typeof sqliteD1>["exec"];
let env: CloudEnv;
let uploading: boolean;

const left = async () => (await env.DB.prepare("select machine_key from cloud_lane_backups").all<{ machine_key: string }>()).results.map((row) => row.machine_key);
const ask = async (method: string, path: string) => {
  const url = new URL(`https://directory.test/cloud/backups/${path}`);
  const response = await routeLaneBackups(new Request(url, { method, body: JSON.stringify({ instanceId: COMPUTER.instance_id }) }), url, url.pathname, env, COMPUTER.user_id, NOW);
  return [response.status, ((await response.json()) as { error?: { code: string } }).error?.code ?? "done"];
};
const seedCopy = (machineKey: string, laneId: string) =>
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, saved_at, updated_at) values ('user-1', ?, ?, 'upload-0', ?, ?)", machineKey, laneId, NOW, NOW);
const lanes = async () => (await env.DB.prepare("select lane_id from cloud_lane_backups").all<{ lane_id: string }>()).results.map((row) => row.lane_id).sort();
const seedBackup = (machineKey: string, restoredBy: string | null) =>
  exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, restored_by_machine_key, saved_at, updated_at) values ('user-1', ?, 'lane-1', 'upload-0', ?, ?, ?)", machineKey, restoredBy, NOW, NOW);

beforeEach(() => {
  const d1 = sqliteD1();
  exec = d1.exec;
  uploading = true;
  let uploads = 0;
  // Every delete is one batch, so an upload that starts here is after the delete's read.
  const DB = Object.assign(Object.create(d1.DB) as D1Database, {
    batch: async (statements: D1PreparedStatement[]) => {
      if (uploading) exec("update cloud_lane_backups set pending_upload_id = ?", `upload-${uploads += 1}`);
      return await d1.DB.batch(statements);
    },
  });
  env = { DB } as unknown as CloudEnv;
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values (?, ?, ?, ?, 'Box', 'container', 2, 4, 20, 1000, 'running', ?, ?)`,
    COMPUTER.instance_id, COMPUTER.user_id, COMPUTER.machine_key, COMPUTER.lane_id, NOW, NOW,
  );
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("alerts once after five blocked frees in ten minutes and never removes the computer", async () => {
  const token = await mintToken({ sub: OWNER });
  const harness = buildCloudHarness({ getToken: () => token, getClock: () => HARNESS_NOW });
  seedAccount(harness, OWNER);
  const instancePath = "/cloud/instances/" + INSTANCE;
  seedComputer(harness, { status: "sleeping", awake_since: null, machine_key: "key-a", lane_id: "lane_pricing", backup_report_id: null });
  provide(harness, INSTANCE, "sleeping");
  const alerts = () => sentry.mock.calls.filter(([name]) => name === "cloud.backup_refusals_spike");
  for (let i = 0; i < 6; i++) {
    const response = await harness.send(OWNER, "DELETE", instancePath, { reason: "freed", keepLane: { branchRef: "ade/pricing", onlyIfSaved: true } });
    expect(response.status).toBe(409);
    if (i < 4) expect(alerts()).toHaveLength(0);
  }
  await vi.waitFor(() => expect(alerts()).toHaveLength(1));
  expect(alerts()[0]?.[1]).toMatchObject({
    fingerprint: ["cloud.backup_refusals_spike"],
    tags: { component: "linux", failure_code: "backup_never_saved", failure_step: "free" },
    extra: { failures: 5, windowMinutes: 10 },
  });
  expect(providerCalls(harness, /DELETE .*\/instances\//)).toHaveLength(0);
});

it.each<[string, Record<string, unknown>, string?]>([
  ["report_failed", { backup_report_state: "failed", backup_rest_at: null }],
  ["rest_unconfirmed", { backup_rest_at: null }],
  ["unknown", { backup_report_state: "unrecognized" }],
  ["no_active_report", { backup_report_id: null, backup_report_state: null, backup_rest_at: null }],
  ["no_report", { backup_report_id: null, backup_report_state: null, backup_rest_at: null, backup_report_at: null }],
  ["proof_missing", {}, "update cloud_computer_saves set report_id = 'prior'"],
  ["ignored_unconfirmed", {}, "update cloud_computer_saves set ignored_saved = 0"],
  ["chats_unconfirmed", {}, "update cloud_computer_saves set all_saved = 0"],
])("idle hold evidence distinguishes %s without waking, deleting or alerting on retries", async (stage, overrides, change) => {
  const day = 86_400_000;
  let now = HARNESS_NOW;
  const h = buildCloudHarness({ getToken: () => undefined, getClock: () => now });
  seedAccount(h, OWNER, { plan: "paid", paid_plan: "plus" });
  seedComputer(h, {
    status: "sleeping", awake_since: null, last_awake_at: now - 11 * day, status_changed_at: now - 11 * day,
    machine_key: "key-a", lane_id: "lane_pricing", lane_name: "pricing-page", lane_project_origin: "github.com/acme/web", lane_branch: "ade/pricing-page",
    backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: now - 11 * day, backup_report_at: now - 4 * day,
    idle_warned_at: now - 3 * day, idle_deletes_at: now, idle_emailed_at: now - day, ...overrides,
  });
  if (change) h.exec(change);
  provide(h, INSTANCE, "sleeping");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const provider = createCloudProvider("provider-key");
  sentry.mockClear();
  for (const elapsed of [0, day - 1, day]) {
    now = HARNESS_NOW + elapsed;
    await runIdleCleanup(h.env, provider, now);
  }
  const holds = log.mock.calls.map(([message]) => safeWorkerLog({ message, level: "info" }, "ade-account-directory"))
    .filter(line => line?.message === "cloud.idle_cleanup_held");
  const signal = stage.startsWith("no_") ? "report_age_unknown" : "report_under_week";
  expect(holds).toMatchObject([
    { attributes: { platform: "linux", stage, signal, phase: "initial", count: 1 } },
    { attributes: { platform: "linux", stage, signal, phase: "retry", count: 2 } },
  ]);
  expect(JSON.stringify(holds)).not.toContain(INSTANCE);
  expect(providerCalls(h, /(?:DELETE|POST) .*\/instances\//)).toHaveLength(0);
  expect(sentry).not.toHaveBeenCalled();
});

it("backup report evidence distinguishes missing, negative and confirmed ignored-file proof without changing acceptance", async () => {
  const url = new URL("https://directory.test/cloud/backups/report");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  sentry.mockClear();
  for (const ignoredSaved of [undefined, false, true]) {
    const body = JSON.stringify({ instanceId: COMPUTER.instance_id, reportId: "a".repeat(32), complete: true, lanes: [], ignoredSaved });
    const response = await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, env, COMPUTER.user_id, NOW);
    expect(await response.json()).toEqual({ state: "current" });
    expect(await env.DB.prepare("select ignored_saved, all_saved from cloud_computer_saves").first())
      .toEqual({ ignored_saved: ignoredSaved ? 1 : 0, all_saved: 0 });
  }
  const reports = log.mock.calls.map(([message]) => safeWorkerLog({ message, level: "info" }, "ade-account-directory"))
    .filter(line => line?.message === "cloud.backup_report");
  expect(reports).toMatchObject([
    { attributes: { platform: "linux", stage: "ignored_unspecified", outcome: "partial", reason: "older_version" } },
    { attributes: { stage: "ignored_unconfirmed", outcome: "partial", reason: "ignored_not_saved" } },
    { attributes: { stage: "ignored_confirmed", outcome: "current" } },
  ]);
  expect(JSON.stringify(reports)).not.toContain(COMPUTER.user_id);
  expect(sentry).not.toHaveBeenCalled();
});

it("deleting a lane during a pending free preserves undo and counts each completion once", async () => {
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockReturnValue(HARNESS_NOW);
  const harness = buildCloudHarness({ getToken: () => token, getClock: () => HARNESS_NOW });
  const instancePath = "/cloud/instances/" + INSTANCE;
  seedAccount(harness, OWNER);
  Object.assign(harness.env, { CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") });
  await seedWebLaneBackup(harness, HARNESS_NOW, "key-a", "lane_pricing", "ade/pricing");
  seedComputer(harness, { status: "sleeping", awake_since: null, lane_id: "lane_pricing", lane_name: "pricing", backup_rest_at: HARNESS_NOW - 3_600_000, machine_key: "key-a", lane_project_origin: "github.com/acme/web", backup_report_id: "d".repeat(32), backup_report_state: "current" });
  provide(harness, INSTANCE, "sleeping");
  const events: unknown[] = [];
  const inner = globalThis.fetch;
  Object.assign(harness.env, { POSTHOG_PROJECT_TOKEN: "phc_test_token" });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input instanceof Request ? input.url : input).includes("/i/v0/e/")) return inner(input, init);
    const body = JSON.parse(String(init?.body));
    if (body.event === "ade_cloud_work" && body.properties.outcome === "completed") events.push(body.properties);
    return new Response("{}");
  });
  harness.injectFault((sql) => /insert into cloud_delete_log/.test(sql));
  const freed = await harness.send(OWNER, "DELETE", instancePath, { reason: "moved", keepLane: { branchRef: "ade/pricing", onlyIfSaved: true } });
  harness.injectFault(null);
  expect(freed.status).toBe(200);
  const forget = () => harness.send(OWNER, "DELETE", "/cloud/lanes/without-computer/lane_pricing");
  expect(await (await forget()).json()).toEqual({ forgotten: true });
  expect(await (await forget()).json()).toEqual({ forgotten: false });
  await failUnjoinedLaunches(harness.env, { provider: createCloudProvider("provider-key"), now: HARNESS_NOW });
  expect(harness.rows("select lane_id from cloud_lanes_without_computer")).toEqual([]);
  expect(harness.rows("select lane_id from cloud_deleted_lanes")).toEqual([{ lane_id: "lane_pricing" }]);
  await vi.waitFor(() => expect(events).toHaveLength(2));
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ platform: "linux", action: "delete", reason: "without_computer" }),
    expect.objectContaining({ platform: "linux", action: "free", reason: "after_retry" }),
  ]));
});

it("keeps a failed save unsafe and records the original mixed report even if Sentry throws", async () => {
  const events: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    events.push(String(init.body));
    return Response.json({});
  });
  const url = new URL("https://directory.test/cloud/backups/report");
  const body = JSON.stringify({
    instanceId: COMPUTER.instance_id, reportId: "a".repeat(32), complete: true, allSaved: true, ignoredSaved: true,
    lanes: [{ laneId: "lane-cap", state: "too_large" }, { laneId: "lane-1", state: "failed", failurePhase: "upload" }],
  });
  sentry.mockImplementationOnce(() => { throw new Error("transport unavailable"); });
  const result = await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname,
    { ...env, POSTHOG_PROJECT_TOKEN: "test" }, COMPUTER.user_id, NOW);
  expect(await result.json()).toEqual({ state: "failed" });
  expect(await env.DB.prepare("select all_saved from cloud_computer_saves").first()).toEqual({ all_saved: 0 });
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(JSON.parse(events[0]!)).toMatchObject({ event: "ade_cloud_work", properties: { action: "save", outcome: "failed", reason: "too_large" } });
  expect(sentry).toHaveBeenCalledWith(expect.stringContaining("cloud.backup_save_failed"), expect.objectContaining({ tags: expect.objectContaining({ failure_step: "upload" }) }));
});

it("reports partial restores without exposing paths, letting another account report, or marking the copy safe to remove", async () => {
  seedBackup("key-old", null);
  const events: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    events.push(String(init.body));
    return new Response(null, { status: 204 });
  });
  const url = new URL("https://directory.test/cloud/backups/restore-result");
  const report = async (result: string, user = COMPUTER.user_id) => {
    const body = JSON.stringify({ result, instanceId: COMPUTER.instance_id, path: "private.env" });
    return routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname,
      { ...env, POSTHOG_PROJECT_TOKEN: "test" }, user, NOW);
  };
  expect((await report("private.env")).status).toBe(400);
  expect((await report("files_left", "other-user")).status).toBe(404);
  expect((await report("tree_mismatch")).status).toBe(200);
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(JSON.parse(events[0]!)).toMatchObject({
    event: "ade_cloud_work", properties: { platform: "linux", action: "restore_files", outcome: "partial", reason: "tree_mismatch" },
  });
  expect(sentry).toHaveBeenCalledWith("cloud.restore_incomplete", expect.objectContaining({ tags: expect.objectContaining({ failure_code: "tree_mismatch" }) }));
  expect(JSON.stringify([events, sentry.mock.calls])).not.toMatch(/private\.env|abcde12345|key-old|user-1/);
  expect(await env.DB.prepare("select restored_at from cloud_lane_backups").first()).toMatchObject({ restored_at: null });
});

describe("a backup delete that an upload overtakes", () => {
  it("fails for the computer's own backup, then finishes", async () => {
    seedBackup("key-a", null);
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[503, "backup_changed"], ["key-a"]]);
    uploading = false;
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[200, "done"], []]);
  });

  it("fails for a backup the computer restored, and leaves one it did not restore", async () => {
    seedBackup("key-b", "key-a");
    seedBackup("key-c", null);
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[503, "backup_changed"], ["key-b", "key-c"]]);
    uploading = false;
    expect([await ask("DELETE", "key-a/lane-1"), await left()]).toEqual([[200, "done"], ["key-c"]]);
  });

  it("fails for the person's own delete, then finishes without taking unrelated or uncertain ignored copies", async () => {
    seedBackup("key-b", null);
    expect([await ask("POST", "key-b/lane-1/forget"), await left()]).toEqual([[503, "backup_changed"], ["key-b"]]);
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const seal = async (laneId: string, facts: Record<string, unknown>) => {
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, ...facts });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where machine_key = 'key-b' and lane_id = ?", "c".repeat(64), sealed, laneId);
    };
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const docsMain = mainFolderIgnoredCopyId("github.com/acme/docs", "/w/docs");
    const ownIgnored = ignoredCopyId("lane-1");
    const otherLaneIgnored = ignoredCopyId("lane-2");
    await seal("lane-1", { projectKey: "github.com/acme/web", commits: 1, files: 1 });
    for (const laneId of [ownIgnored, webMain, otherLaneIgnored, docsMain, "ignored:uncertain"]) seedCopy("key-b", laneId);
    await seal(ownIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Web 1", branchRef: "web-1" } });
    await seal(webMain, { projectKey: "github.com/acme/web" });
    await seal(otherLaneIgnored, { projectKey: "github.com/acme/docs", ignoredOf: { laneId: "lane-2", laneName: "Docs 1", branchRef: "docs-1" } });
    await seal(docsMain, { projectKey: "github.com/acme/docs" });
    // Uncertain unsealed `ignored:uncertain` stays (and blocks taking shared main-folder copies when unproved);
    // once removed, only lane-1's own ignored copy and its exclusive project main-folder copy go.
    expect([await ask("POST", "key-b/lane-1/forget"), await lanes()]).toEqual([[200, "done"], [docsMain, otherLaneIgnored, "ignored:uncertain", webMain].sort()]);
    exec("delete from cloud_lane_backups where lane_id = 'ignored:uncertain'");
    seedCopy("key-b", "lane-1");
    seedCopy("key-b", ownIgnored);
    await seal("lane-1", { projectKey: "github.com/acme/web", commits: 1, files: 1 });
    await seal(ownIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Web 1", branchRef: "web-1" } });
    expect([await ask("POST", "key-b/lane-1/forget"), await lanes()]).toEqual([[200, "done"], [docsMain, otherLaneIgnored].sort()]);
  });

  it("leaves the delete of a computer unfinished, so the sweep tries again", async () => {
    seedBackup("key-a", null);
    seedBackup("key-b", null);
    // The computer that took its place has its files.
    exec("insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('fghij67890', 'user-1', 'key-n', 'Box', 'default', 2, 4, 20, 1000, 'running', 1, 1)");
    exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('abcde12345', 'fghij67890', 'user-1', 1)");
    const moved = () => afterComputerDeleted(env, COMPUTER, false, { replaced: true });
    expect([await moved(), await left()]).toEqual([false, ["key-a", "key-b"]]);
    uploading = false;
    expect([await moved(), await left()]).toEqual([true, ["key-b"]]);
  });

  it("keeps what a computer without a lane saved for 30 days, each lane of it by its own name", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const seed = async (laneId: string, facts: Record<string, unknown>) => {
      seedCopy("key-a", laneId);
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-a\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, ...facts });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where lane_id = ?", "c".repeat(64), sealed, laneId);
    };
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    await seed("lane-1", { laneName: "Fix login", branchRef: "fix-login", projectKey: "github.com/acme/web" });
    await seed("lane-2", { laneName: "Docs", branchRef: "docs", projectKey: "github.com/acme/docs" });
    await seed(ignoredCopyId("lane-1"), { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Fix login", branchRef: "fix-login" } });
    await seed(ignoredCopyId("lane-2"), { projectKey: "github.com/acme/docs", ignoredOf: { laneId: "lane-2", laneName: "Docs", branchRef: "docs" } });
    await seed(webMain, { projectKey: "github.com/acme/web" });
    const lone = { ...COMPUTER, lane_id: null, deleted_at: NOW };
    // The after-steps can run again: the undo stays as it is.
    for (let run = 0; run < 2; run += 1) expect(await afterComputerDeleted(env, lone, false)).toBe(true);
    const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;
    expect(await rows("select lane_id, lane_name, project_origin, branch_ref, deleted_at from cloud_deleted_lanes order by lane_id")).toEqual([
      { lane_id: "lane-1", lane_name: "Fix login", project_origin: "github.com/acme/web", branch_ref: "fix-login", deleted_at: NOW },
      { lane_id: "lane-2", lane_name: "Docs", project_origin: "github.com/acme/docs", branch_ref: "docs", deleted_at: NOW },
    ]);
    expect(await rows("select deleted_lane_id as lane, count(*) as copies from cloud_lane_backups group by 1 order by 1")).toHaveLength(2);
    expect(await rows("select 1 from cloud_lane_backups where deleted_lane_id is null")).toEqual([]);
    // Only files git ignores (lane-less computer): one entry, under the computer.
    exec("delete from cloud_deleted_lanes");
    exec("delete from cloud_lane_backups");
    seedCopy("key-a", "ignored:main");
    await afterComputerDeleted(env, lone, false);
    expect(await rows("select lane_id from cloud_deleted_lanes")).toEqual([{ lane_id: COMPUTER.instance_id }]);
  });

  it("ordinary cleanup skips a LANE_IS_BACK sibling without stealing its ignored-only files, shared main, or unrelated branch", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const igB = ignoredCopyId("lane-b");
    const docsBranch = unownedBranchId("/w/docs", "docs-only");
    const seal = async (laneId: string, facts: Record<string, unknown>) => {
      seedCopy("key-a", laneId);
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-a\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, ...facts });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where machine_key = 'key-a' and lane_id = ?", "c".repeat(64), sealed, laneId);
    };
    await seal("lane-a", { laneName: "A", branchRef: "a", projectKey: "github.com/acme/web" });
    await seal(igB, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-b", laneName: "B", branchRef: "b" } });
    await seal(webMain, { projectKey: "github.com/acme/web" });
    await seal(docsBranch, { projectKey: "github.com/acme/docs", branchRef: "docs-only" });
    // lane-b is already back on another machine key, so LANE_IS_BACK skips lane-b while lane-a is retired.
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-b', 'B', 'github.com/acme/web', 'b', 'freed', 'default', 2, 4, 'other', 'key-other', 1)");
    exec("update cloud_computers set deleted_at = ?, lane_id = null where instance_id = ?", NOW, COMPUTER.instance_id);
    for (let run = 0; run < 2; run += 1) expect(await afterComputerDeleted(env, { ...COMPUTER, lane_id: null, deleted_at: NOW }, false)).toBe(true);
    expect((await env.DB.prepare("select lane_id from cloud_deleted_lanes order by lane_id").all()).results).toEqual([{ lane_id: "lane-a" }]);
    expect((await env.DB.prepare("select lane_id, deleted_lane_id from cloud_lane_backups where machine_key = 'key-a' order by lane_id").all()).results).toEqual([
      { lane_id: docsBranch, deleted_lane_id: null },
      { lane_id: igB, deleted_lane_id: null },
      { lane_id: webMain, deleted_lane_id: null },
      { lane_id: "lane-a", deleted_lane_id: "lane-a" },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
  });

  it("brings a lane back whose only saved work is a file git ignores, by its own name, branch and project", async () => {
    uploading = false;
    // The computer's own code, by a path that this package's typecheck doesn't follow: it needs the CLI's types.
    const computerCode = (file: string) => import(/* @vite-ignore */ path.join(__dirname, "../../ade-cli/src/services/cloudChats", file));
    const [{ runLaneBackups }, { restoreKeptLaneBranch }] = await Promise.all([computerCode("cloudLaneBackup.ts"), computerCode("keptLaneRestore.ts")]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-ignored-lane-"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b.test", "-c", "user.name=A", ...args], { cwd, encoding: "utf8" }).trim();
      const [origin, box, mac] = ["origin.git", "box", "mac"].map((name) => path.join(root, name)) as [string, string, string];
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      git(root, "clone", "-q", origin, box);
      fs.writeFileSync(path.join(box, ".gitignore"), ".env\n");
      git(box, "add", "-A");
      git(box, "commit", "-q", "-m", "base");
      git(box, "push", "-q", "origin", "HEAD:main");
      git(root, "clone", "-q", origin, mac);
      git(box, "checkout", "-q", "-b", "fix-login");
      fs.writeFileSync(path.join(box, ".env"), "TOKEN=mine\n");

      env = { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
      const api = createCloudApiClient({ baseUrl: "https://directory.test", accessToken: async () => "token", fetch: async (input, init) => {
        const request = new Request(input as string, init as RequestInit);
        const url = new URL(request.url);
        if (url.pathname.startsWith("/cloud/backups")) return await routeLaneBackups(request, url, url.pathname, env, "user-1", NOW);
        if (url.pathname.startsWith("/cloud/lanes/deleted")) return await routeDeletedLanes(request, url.pathname, env, "user-1", NOW);
        if (url.pathname === "/cloud/lanes/without-computer") return await routeLanesWithoutComputer(request, url.pathname, env, "user-1");
        return Response.json({ data: [], chats: [], sessions: [] });
      } });
      const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
      // Seed a shared main-folder ignored copy and a same-project kept sibling on `key-a` to verify real-client restore -> /moved.
      const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
      const mainBackup = await runLaneBackups({
        api, instanceId: COMPUTER.instance_id, machineKey: "key-a", logger, mayGoOn: () => true, retryPauseMs: 0,
        lanes: async () => ({ complete: true, lanes: [
          { laneId: "lane-9", laneName: "Fix login", worktreePath: box, branch: "fix-login", projectKey: "github.com/acme/web" },
          { laneId: "primary", laneName: "Primary", worktreePath: box, branch: "fix-login", projectKey: "github.com/acme/web", isProjectFolder: true },
        ] }),
      });
      // Match the normalized origin metadata locally after all transfers against the local bare repo finish (no network).
      git(box, "remote", "set-url", "origin", "https://github.com/acme/web.git");
      expect([mainBackup.state, await lanes()]).toEqual(["current", [ignoredCopyId("lane-9"), webMain].sort()]);

      // The computer names no lane, so only the copy itself can say whose it is.
      exec("update cloud_computers set deleted_at = ?, lane_id = null", NOW);
      expect(await afterComputerDeleted(env, { ...COMPUTER, lane_id: null, deleted_at: NOW }, false)).toBe(true);
      const restored = await routeDeletedLanes(new Request("https://directory.test/cloud/lanes/deleted/lane-9/restore", { method: "POST" }), "/cloud/lanes/deleted/lane-9/restore", env, "user-1", NOW);
      expect(restored.status).toBe(200);
      // Add a kept sibling on the same project & retired key before completing a real-client restore -> /moved.
      exec(
        "insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-sibling', 'Sibling', 'github.com/acme/web', 'sibling', 'freed', 'default', 2, 4, 'gone', 'key-a', 1)",
      );
      const kept = (await api.lanesWithoutComputer()).find((lane) => lane.laneId === "lane-9")!;
      expect(kept).toMatchObject({ laneName: "Fix login", branchRef: "fix-login", projectOrigin: "github.com/acme/web" });

      const worktreePath = path.join(root, "lane");
      const back = await restoreKeptLaneBranch({
        api, machineKey: "key-mac", kept, branchRef: kept.branchRef!, projectRoot: mac, logger,
        lanes: { list: async () => [], importBranch: async ({ branchRef }: { branchRef: string }, { laneId }: { laneId?: string }) => {
          git(mac, "worktree", "add", "-q", worktreePath, branchRef);
          git(mac, "remote", "set-url", "origin", "https://github.com/acme/web.git");
          return { id: laneId!, worktreePath };
        } },
      });
      expect([back.localLaneId, back.notBack, git(worktreePath, "branch", "--show-current"), fs.readFileSync(path.join(worktreePath, ".env"), "utf8")]).toEqual(["lane-9", null, "fix-login", "TOKEN=mine\n"]);

      // Complete /moved through the real client API: lane-9 leaves without-computer while sibling and shared webMain stay live.
      const moveApi = createCloudApiClient({ baseUrl: "https://directory.test", accessToken: async () => "token", fetch: async (input, init) => {
        const request = new Request(input as string, init as RequestInit);
        const url = new URL(request.url);
        return await routeLanesWithoutComputer(request, url.pathname, env, "user-1", (id, keep) => keep?.keepBackups ? Promise.resolve([]) : removeCopiesOfMovedLane(env, "user-1", id, NOW, keep?.verifiedGit));
      } });
      expect(await moveApi.forgetMovedLaneWithoutComputer("lane-9", { toMachineKey: "key-mac", keepBackups: back.keepBackups, verifiedGit: back.verifiedGit })).toEqual({ forgotten: true });
      const liveMain = await env.DB.prepare("select lane_id, deleted_lane_id from cloud_lane_backups where user_id = 'user-1' and machine_key = 'key-a' and lane_id = ?").bind(webMain).first<{ lane_id: string; deleted_lane_id: string | null }>();
      expect(liveMain).toEqual({ lane_id: webMain, deleted_lane_id: null });
      expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => lane.laneId)).toEqual(["lane-sibling"]);

      // Offline Cloud restore + live-again prune integration check using the real CloudApiClient and synthetic /cloud/instances metadata.
      const { restoreLaneBackupIfNeeded, restoreUnownedBranches } = await computerCode("cloudLaneBackup.ts");
      exec("delete from cloud_deleted_lanes");
      exec("delete from cloud_lanes_without_computer");
      exec("delete from cloud_lane_backups");
      exec("update cloud_computers set deleted_at = null, lane_id = 'lane-9' where instance_id = ?", COMPUTER.instance_id);
      git(box, "remote", "set-url", "origin", origin);
      fs.writeFileSync(path.join(box, "work.txt"), "cloud-commit\n");
      git(box, "add", "work.txt");
      git(box, "commit", "-q", "-m", "cloud work");
      const savedCloud = await runLaneBackups({
        api, instanceId: COMPUTER.instance_id, machineKey: "key-a", logger, mayGoOn: () => true, retryPauseMs: 0,
        lanes: async () => ({ complete: true, lanes: [
          { laneId: "lane-9", laneName: "Fix login", worktreePath: box, branch: "fix-login", projectKey: "github.com/acme/web" },
          { laneId: "primary", laneName: "Primary", worktreePath: box, branch: "fix-login", projectKey: "github.com/acme/web", isProjectFolder: true },
        ] }),
      });
      expect(savedCloud.state).toBe("current");
      // Retire key-a and bring up destination Cloud computer dest12345 on key-dest with synthetic /cloud/instances metadata.
      exec("update cloud_computers set deleted_at = ? where instance_id = ?", NOW, COMPUTER.instance_id);
      exec("insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('dest12345', 'user-1', 'key-dest', 'lane-9', 'Dest', 'container', 2, 4, 20, 1000, 'running', ?, ?)", NOW, NOW);
      let sourceLiveAgain = false;
      const destApi = createCloudApiClient({ baseUrl: "https://directory.test", accessToken: async () => "token", fetch: async (input, init) => {
        const request = new Request(input as string, init as RequestInit);
        const url = new URL(request.url);
        if (url.pathname.startsWith("/cloud/backups")) return await routeLaneBackups(request, url, url.pathname, env, "user-1", NOW);
        if (url.pathname === "/cloud/instances") {
          const instances = [
            {
              id: "dest12345", name: "Dest", status: "running",
              metadata: {
                ade_machine_key: "key-dest",
                ade_lane_id: "lane-9",
                ade_kept_lane_machine_key: "key-a",
                ade_project_origin: "github.com/acme/web",
                ade_lane_branch: "fix-login",
              },
            },
            ...(sourceLiveAgain ? [{ id: COMPUTER.instance_id, name: "Source", status: "running", metadata: { ade_machine_key: "key-a", ade_lane_id: "lane-9" } }] : []),
          ];
          return Response.json({ data: instances });
        }
        return Response.json({ data: [], chats: [], sessions: [] });
      } });
      const destBox = path.join(root, "dest");
      git(root, "clone", "-q", origin, destBox);
      git(destBox, "checkout", "-q", "-b", "fix-login");
      git(destBox, "remote", "set-url", "origin", "https://github.com/acme/web.git");
      expect(await restoreLaneBackupIfNeeded({ api: destApi, instanceId: "dest12345", machineKey: "key-dest", laneId: "lane-9", worktreePath: destBox, projectRoot: destBox, logger })).toBe("applied");
      expect((await restoreUnownedBranches({ api: destApi, instanceId: "dest12345", machineKey: "key-dest", laneId: "lane-9", worktreePath: destBox, projectRoot: destBox, logger })).failed).toBe(false);
      expect([fs.readFileSync(path.join(destBox, "work.txt"), "utf8"), fs.readFileSync(path.join(destBox, ".env"), "utf8")]).toEqual(["cloud-commit\n", "TOKEN=mine\n"]);
      expect((await env.DB.prepare("select lane_id, restored_by_machine_key from cloud_lane_backups where machine_key = 'key-a' order by lane_id").all()).results).toEqual([
        { lane_id: ignoredCopyId("lane-9"), restored_by_machine_key: "key-dest" },
        { lane_id: webMain, restored_by_machine_key: "key-dest" },
        { lane_id: "lane-9", restored_by_machine_key: "key-dest" },
        { lane_id: "primary", restored_by_machine_key: null },
      ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));

      // Source key-a becomes live again (live fork): destination pruning its restored copies clears the stale marks without deleting key-a's backups.
      sourceLiveAgain = true;
      exec("update cloud_computers set deleted_at = null where instance_id = ?", COMPUTER.instance_id);
      for (const id of ["lane-9", ignoredCopyId("lane-9"), webMain]) {
        await destApi.deleteLaneBackup("key-dest", id, "dest12345");
      }
      expect((await env.DB.prepare("select lane_id, restored_by_machine_key, restored_at, deleted_lane_id from cloud_lane_backups where machine_key = 'key-a' order by lane_id").all()).results).toEqual([
        { lane_id: ignoredCopyId("lane-9"), restored_by_machine_key: null, restored_at: null, deleted_lane_id: null },
        { lane_id: webMain, restored_by_machine_key: null, restored_at: null, deleted_lane_id: null },
        { lane_id: "lane-9", restored_by_machine_key: null, restored_at: null, deleted_lane_id: null },
        { lane_id: "primary", restored_by_machine_key: null, restored_at: null, deleted_lane_id: null },
      ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    // Loading that code takes seconds of it.
  }, 60_000);

  it("lets older apps finish moves but only forgets the exact Git version verified here", async () => {
    const token = await mintToken({ sub: OWNER });
    const h = buildCloudHarness({ getToken: () => token, getClock: () => HARNESS_NOW });
    seedAccount(h, OWNER);
    const worker = { ...h.env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"), CLOUD_CHATS: memoryBucket() };
    const api = createCloudApiClient({
      baseUrl: "https://directory.test", accessToken: async () => token,
      fetch: async (input, init) => handleCloudRequest(new Request(input as string, init as RequestInit), worker),
    });
    const keys = (await userKeys(worker, OWNER, NOW))!;
    const web = "github.com/acme/web", docs = "github.com/acme/docs", lane = "lane-1";
    const seed = async (machineKey: string, laneId: string, projectKey: string | null, branchRef = "fix") => {
      const facts = await sealJson(keys, `ade.cloud.backup.facts.v1\0${OWNER}\0${machineKey}\0${laneId}`, {
        headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, projectKey, branchRef,
        ...(laneId === ignoredCopyId(lane) && { ignoredOf: { laneId: lane, laneName: "Fix", branchRef } }),
      });
      h.insert("cloud_lane_backups", { user_id: OWNER, machine_key: machineKey, lane_id: laneId, upload_id: "old",
        fingerprint: receipt(machineKey).fingerprint, facts_sealed: facts, saved_at: NOW, updated_at: NOW });
    };
    const reset = (project: string | null = web, branch: string | null = "refs/heads/fix") => {
      h.injectFault(null);
      for (const table of ["cloud_lane_backups", "cloud_lanes_without_computer", "cloud_deleted_lanes"]) h.exec("delete from " + table);
      h.insert("cloud_lanes_without_computer", { user_id: OWNER, lane_id: lane, lane_name: "Fix", project_origin: project,
        branch_ref: branch, reason: "freed", type: "default", cpu: 2, memory_gb: 4, former_instance_id: "gone", former_machine_key: "web", created_at: NOW });
    };
    const move = (verifiedGit?: ReturnType<typeof receipt>, keepBackups = false) =>
      api.forgetMovedLaneWithoutComputer(lane, { toMachineKey: "local", keepBackups, verifiedGit });
    const remaining = () => h.rows("select machine_key from cloud_lane_backups where deleted_lane_id is null order by machine_key").map((r) => r.machine_key);
    for (const which of ["legacy", "unknown", "wrong project", "wrong version", "keep", "pending", "changed", "verified"]) {
      reset();
      await seed("web", lane, web);
      await seed("earlier", lane, web);
      await seed("docs", lane, docs);
      await seed("web", stagedVersionId(lane), web);
      if (which === "pending") h.exec("update cloud_lane_backups set pending_upload_id = 'next' where lane_id = ?", lane);
      let raced = false;
      if (which === "changed") h.injectFault((sql) => {
        if (!raced && sql.includes("insert into cloud_storage_sweeps")) {
          raced = true;
          h.exec("update cloud_lane_backups set upload_id = 'new', fingerprint = ? where lane_id = ?", "d".repeat(64), lane);
        }
        return false;
      });
      const proof = which === "legacy" ? undefined : which === "wrong version" ? { machineKey: "web", fingerprint: "d".repeat(64) }
        : receipt(which === "unknown" ? "missing" : which === "wrong project" ? "docs" : "web");
      expect(await move(proof, which === "keep")).toEqual({ forgotten: true });
      expect(raced).toBe(which === "changed");
      expect(await move(receipt("web"))).toEqual({ forgotten: false });
      expect(remaining(), which).toEqual(which === "verified" ? ["docs", "earlier", "web"] : ["docs", "earlier", "web", "web"]);
      expect(h.rows("select lane_id from cloud_lane_backups where machine_key = 'web' and lane_id = ?", stagedVersionId(lane))).toHaveLength(1);
    }

    // A single other key cannot supply a missing target project or branch, even for its project extras.
    for (const action of ["move", "delete"]) {
      reset(action === "move" ? docs : null, null);
      await seed("docs", lane, docs, "other");
      await seed("docs", ignoredCopyId(lane), docs, "other");
      await seed("docs", mainFolderIgnoredCopyId(docs, "/docs"), docs);
      await seed("docs", unownedBranchId("/docs", "extra"), docs);
      if (action === "move") expect(await move(receipt("docs"))).toEqual({ forgotten: true });
      else expect(await api.forgetLaneWithoutComputer(lane)).toEqual({ forgotten: true });
      expect(remaining()).toEqual(["docs", "docs", "docs", "docs"]);
    }

    // The slash is part of this local branch name, including in ignoredOf.
    reset(web, "refs/heads/origin/fix");
    await seed("web", lane, web, "origin/fix");
    await seed("web", ignoredCopyId(lane), web, "origin/fix");
    expect(await move(receipt("web"))).toEqual({ forgotten: true });
    expect(h.rows("select lane_id, deleted_lane_id from cloud_lane_backups")).toEqual([{ lane_id: ignoredCopyId(lane), deleted_lane_id: lane }]);

    const ignored = ignoredCopyId(lane);
    for (const which of ["other", "unreadable", "replaced", "projectless", "matching"]) {
      reset();
      await seed("web", lane, null);
      await seed("web", ignored, which === "other" ? docs : which === "projectless" ? null : web);
      await seed("web", mainFolderIgnoredCopyId(docs, "/docs"), docs);
      await seed("web", mainFolderIgnoredCopyId(web, "/web"), web);
      if (which === "unreadable") h.exec("update cloud_lane_backups set facts_sealed = 'bad' where lane_id = ?", ignored);
      let sweeps = 0;
      if (which === "replaced") h.injectFault((sql) => {
        if (sql.includes("insert into cloud_storage_sweeps") && ++sweeps === 2) h.exec("update cloud_lane_backups set upload_id = 'new' where lane_id = ?", ignored);
        return false;
      });
      await api.forgetLaneBackup("web", lane);
      const left = [mainFolderIgnoredCopyId(docs, "/docs")];
      if (which !== "matching" && which !== "projectless") left.push(ignored);
      if (which === "unreadable" || which === "replaced") left.push(mainFolderIgnoredCopyId(web, "/web"));
      expect(h.rows("select lane_id from cloud_lane_backups order by lane_id").map((r) => r.lane_id), which).toEqual(left.sort());
    }
  });

  it("keeps the files git ignored until no sibling needs them, and an older app's move leaves them to the 30-day undo", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const seal = async (laneId: string, facts: Record<string, unknown>) => {
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, ...facts });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where machine_key = 'key-b' and lane_id = ?", "c".repeat(64), sealed, laneId);
    };
    const ignored = ignoredCopyId("lane-1");
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    for (const laneId of ["lane-1", ignored, webMain, unownedBranchId("/w/web", "old")]) seedCopy("key-b", laneId);
    await seal("lane-1", { projectKey: "github.com/acme/web", branchRef: "fix-login", commits: 1, files: 1 });
    await seal(ignored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Fix login", branchRef: "fix-login" } });
    await seal(webMain, { projectKey: "github.com/acme/web" });
    // The branch is back on the person's machine: nothing else is said.
    expect(await ask("POST", `key-b/${unownedBranchId("/w/web", "old")}/forget`)).toEqual([200, "done"]);
    expect(await lanes()).toEqual([ignored, webMain, "lane-1"].sort());
    // Direct forget on a shared main-folder copy while lane-1 is still live on key-b refuses to drop it (deleted: 0).
    const directRes = await routeLaneBackups(new Request(`https://directory.test/cloud/backups/key-b/${webMain}/forget`, { method: "POST" }), new URL(`https://directory.test/cloud/backups/key-b/${webMain}/forget`), `/cloud/backups/key-b/${webMain}/forget`, env, "user-1", NOW);
    expect([directRes.status, await directRes.json(), await lanes()]).toEqual([200, { deleted: 0 }, [ignored, webMain, "lane-1"].sort()]);
    // An older app has no Git receipt. The Git copy stays and the ignored files go to undo.
    exec("delete from cloud_computers");
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-1', 'Fix login', 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-b', 1)");
    const forget = async (at: number) => {
      const path = "/cloud/lanes/without-computer/lane-1";
      const request = new Request(`https://directory.test${path}/moved`, { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false }) });
      return await (await routeLanesWithoutComputer(request, `${path}/moved`, env, "user-1", (laneId) => removeCopiesOfMovedLane(env, "user-1", laneId, at))).json();
    };
    expect(await forget(NOW)).toEqual({ forgotten: true });
    // The answer got lost, and the app asks again: there is no such lane any more, and its undo stays as it was.
    expect(await forget(NOW + 5)).toEqual({ forgotten: false });
    expect(await lanes()).toEqual([ignored, webMain, "lane-1"].sort());
    expect((await env.DB.prepare("select lane_id from cloud_lane_backups where deleted_lane_id is null").all()).results).toEqual([{ lane_id: "lane-1" }]);
    expect((await env.DB.prepare("select lane_id, lane_name, deleted_at from cloud_deleted_lanes").all()).results).toEqual([{ lane_id: "lane-1", lane_name: "Fix login", deleted_at: NOW }]);
  });

  it("hides ignored copies from legacy lists and unscoped opt-ins, and pages opted-in scoped lists cleanly", async () => {
    uploading = false;
    const sealing = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(sealing, "user-1", NOW))!;
    const seedSealed = async (userId: string, machineKey: string, laneId: string, savedAt: number, restoredBy: string | null = null) => {
      const userKey = (await userKeys(sealing, userId, NOW))!;
      const facts = await sealJson(userKey, `ade.cloud.backup.facts.v1\0${userId}\0${machineKey}\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, projectKey: "github.com/acme/web" });
      exec(
        "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, restored_by_machine_key, saved_at, updated_at) values (?, ?, ?, 'upload-0', ?, ?, ?, ?, ?)",
        userId, machineKey, laneId, "c".repeat(64), facts, restoredBy, savedAt, savedAt,
      );
    };
    const ignoredA = ignoredCopyId("lane-1");
    const ignoredRestored = ignoredCopyId("lane-restored");
    await seedSealed("user-1", "key-b", "lane-1", NOW + 300);
    await seedSealed("user-1", "key-b", ignoredA, NOW + 301);
    await seedSealed("user-1", "key-old", ignoredRestored, NOW + 302, "key-b");
    await seedSealed("user-2", "key-b", ignoredA, NOW + 303);
    const listIds = async (query: string, userId = "user-1") => {
      const url = new URL(`https://directory.test/cloud/backups${query}`);
      const res = await routeLaneBackups(new Request(url), url, url.pathname, sealing, userId, NOW);
      return (await res.json()) as { backups: Array<{ machineKey: string; laneId: string }>; next?: number };
    };
    const idsOf = (page: { backups: Array<{ laneId: string }> }) => page.backups.map((b) => b.laneId).sort();

    // Unscoped, unscoped with includeIgnored=1, legacy machineKey, and legacy laneId all hide ignored: rows.
    expect(idsOf(await listIds(""))).toEqual(["lane-1"]);
    expect(idsOf(await listIds("?includeIgnored=1"))).toEqual(["lane-1"]);
    expect(idsOf(await listIds("?machineKey=key-b"))).toEqual(["lane-1"]);
    expect(idsOf(await listIds(`?laneId=${encodeURIComponent(ignoredA)}`))).toEqual([]);

    // Opted-in scoped queries return ignored: rows (including restored_by_machine_key) and remain account-scoped.
    expect(idsOf(await listIds("?machineKey=key-b&includeIgnored=1"))).toEqual([ignoredA, ignoredRestored, "lane-1"].sort());
    expect(idsOf(await listIds(`?laneId=${encodeURIComponent(ignoredA)}&includeIgnored=1`))).toEqual([ignoredA]);
    expect((await listIds("?machineKey=key-b&includeIgnored=1", "user-2")).backups.map((b) => `${b.machineKey}/${b.laneId}`)).toEqual([`key-b/${ignoredA}`]);

    // Paging preserves `next` across >200 rows both with and without includeIgnored=1.
    for (let i = 0; i < 205; i += 1) {
      const laneId = i % 2 === 0 ? `branch:${i}` : `ignored:${String(i).padStart(32, "0")}`;
      const facts = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-page\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0 });
      exec(
        "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', 'key-page', ?, 'upload-0', ?, ?, ?, ?)",
        laneId, "c".repeat(64), facts, NOW + i, NOW,
      );
    }
    const legacyPage = await listIds("?machineKey=key-page");
    expect(legacyPage.backups.length).toBe(103);
    expect(legacyPage.next).toBeUndefined();
    expect(legacyPage.backups.every((b) => !b.laneId.startsWith("ignored:"))).toBe(true);

    const optIn1 = await listIds("?machineKey=key-page&includeIgnored=1");
    expect(optIn1.backups.length).toBe(200);
    expect(optIn1.next).toBeDefined();
    const optIn2 = await listIds(`?machineKey=key-page&includeIgnored=1&before=${optIn1.next}`);
    const seen = new Set([...optIn1.backups, ...optIn2.backups].map((b) => b.laneId));
    expect(seen.size).toBe(205);
  });

  it("keeps sibling lanes and other projects intact across ignored-only move, undo, forget and permanent removal", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const otherUserKeys = (await userKeys(env, "user-2", NOW))!;
    const sealRow = async (userId: string, userKey: NonNullable<typeof keys>, machineKey: string, laneId: string, facts: Record<string, unknown>) => {
      const sealed = await sealJson(userKey, `ade.cloud.backup.facts.v1\0${userId}\0${machineKey}\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, ...facts });
      exec(
        "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values (?, ?, ?, 'upload-0', ?, ?, ?, ?)",
        userId, machineKey, laneId, "c".repeat(64), sealed, NOW, NOW,
      );
    };
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const docsMain = mainFolderIgnoredCopyId("github.com/acme/docs", "/w/docs");
    const ig1 = ignoredCopyId("lane-1");
    const ig2 = ignoredCopyId("lane-2");
    const ig3 = ignoredCopyId("lane-3");

    exec("delete from cloud_computers");
    for (const [laneId, name, project] of [
      ["lane-1", "Web 1", "github.com/acme/web"],
      ["lane-2", "Web 2", "github.com/acme/web"],
      ["lane-3", "Docs 1", "github.com/acme/docs"],
    ] as const) {
      exec(
        "insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', ?, ?, ?, 'freed', 'default', 2, 4, 'gone', 'key-b', 1)",
        laneId, name, project,
      );
    }
    // lane-1 and lane-2 are ignored-only siblings on `web` sharing `webMain`; lane-3 is a sibling on `docs` with `docsMain`.
    await sealRow("user-1", keys, "key-b", ig1, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Web 1", branchRef: "web-1" } });
    await sealRow("user-1", keys, "key-b", ig2, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-2", laneName: "Web 2", branchRef: "web-2" } });
    await sealRow("user-1", keys, "key-b", webMain, { projectKey: "github.com/acme/web" });
    await sealRow("user-1", keys, "key-b", "lane-3", { projectKey: "github.com/acme/docs", laneName: "Docs 1", branchRef: "docs-1", commits: 1, files: 1 });
    await sealRow("user-1", keys, "key-b", ig3, { projectKey: "github.com/acme/docs", ignoredOf: { laneId: "lane-3", laneName: "Docs 1", branchRef: "docs-1" } });
    await sealRow("user-1", keys, "key-b", docsMain, { projectKey: "github.com/acme/docs" });
    // Another account with the same machineKey and laneId must never be touched.
    await sealRow("user-2", otherUserKeys, "key-b", ig1, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-1", laneName: "Other", branchRef: "web-1" } });

    const liveRowsOf = async (userId = "user-1") =>
      (await env.DB.prepare("select lane_id, deleted_lane_id from cloud_lane_backups where user_id = ? order by lane_id").bind(userId).all<{ lane_id: string; deleted_lane_id: string | null }>()).results;

    // 1. Ignored-only move of lane-1 keeps ig1 in 30-day undo and leaves lane-2, shared webMain, and docs copies live.
    const movedReq = new Request("https://directory.test/cloud/lanes/without-computer/lane-1/moved", { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false }) });
    const movedRes = await routeLanesWithoutComputer(movedReq, "/cloud/lanes/without-computer/lane-1/moved", env, "user-1", (id) => removeCopiesOfMovedLane(env, "user-1", id, NOW));
    expect(await movedRes.json()).toEqual({ forgotten: true });
    expect(await liveRowsOf()).toEqual([
      { lane_id: docsMain, deleted_lane_id: null },
      { lane_id: ig1, deleted_lane_id: "lane-1" },
      { lane_id: ig2, deleted_lane_id: null },
      { lane_id: ig3, deleted_lane_id: null },
      { lane_id: webMain, deleted_lane_id: null },
      { lane_id: "lane-3", deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));

    // 2. Undo restore brings lane-1 and ig1 back live, then permanently removing lane-1 deletes only ig1.
    const restoreRes = await routeDeletedLanes(new Request("https://directory.test/cloud/lanes/deleted/lane-1/restore", { method: "POST" }), "/cloud/lanes/deleted/lane-1/restore", env, "user-1", NOW);
    expect(restoreRes.status).toBe(200);
    expect((await liveRowsOf()).find((r) => r.lane_id === ig1)?.deleted_lane_id).toBeNull();
    const forget1 = await routeLanesWithoutComputer(new Request("https://directory.test/cloud/lanes/without-computer/lane-1", { method: "DELETE" }), "/cloud/lanes/without-computer/lane-1", env, "user-1", (id) => keepForgottenLaneStatements(env, "user-1", id, NOW + 1));
    expect(await forget1.json()).toEqual({ forgotten: true });
    expect((await routeDeletedLanes(new Request("https://directory.test/cloud/lanes/deleted/lane-1", { method: "DELETE" }), "/cloud/lanes/deleted/lane-1", env, "user-1", NOW + 1)).status).toBe(200);
    expect((await liveRowsOf()).map((r) => r.lane_id)).toEqual([docsMain, ig2, ig3, "lane-3", webMain].sort());

    // 3. Now lane-2 is the last `web` lane on key-b: forgetting & permanently removing it takes ig2 AND webMain,
    // while leaving lane-3, ig3, docsMain (different project) and user-2's copy completely untouched.
    const forget2 = await routeLanesWithoutComputer(new Request("https://directory.test/cloud/lanes/without-computer/lane-2", { method: "DELETE" }), "/cloud/lanes/without-computer/lane-2", env, "user-1", (id) => keepForgottenLaneStatements(env, "user-1", id, NOW + 2));
    expect(await forget2.json()).toEqual({ forgotten: true });
    expect(await liveRowsOf()).toEqual([
      { lane_id: docsMain, deleted_lane_id: null },
      { lane_id: ig2, deleted_lane_id: "lane-2" },
      { lane_id: ig3, deleted_lane_id: null },
      { lane_id: webMain, deleted_lane_id: "lane-2" },
      { lane_id: "lane-3", deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
    expect((await routeDeletedLanes(new Request("https://directory.test/cloud/lanes/deleted/lane-2", { method: "DELETE" }), "/cloud/lanes/deleted/lane-2", env, "user-1", NOW + 2)).status).toBe(200);
    expect(await liveRowsOf()).toEqual([
      { lane_id: docsMain, deleted_lane_id: null },
      { lane_id: ig3, deleted_lane_id: null },
      { lane_id: "lane-3", deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
    expect(await liveRowsOf("user-2")).toEqual([{ lane_id: ig1, deleted_lane_id: null }]);
  });

  it("retains shared main-folder copies through successive deletes, undo, expiry and reverse order, then deletes with the last sibling", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const igA = ignoredCopyId("lane-a");
    const igB = ignoredCopyId("lane-b");
    const seedAll = async () => {
      exec("delete from cloud_computers");
      exec("delete from cloud_lanes_without_computer");
      exec("delete from cloud_deleted_lanes");
      exec("delete from cloud_lane_backups");
      for (const [id, name] of [["lane-a", "A"], ["lane-b", "B"]] as const) {
        exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', ?, ?, 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-b', 1)", id, name);
      }
      const seal = async (laneId: string, facts: Record<string, unknown>) => {
        const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, projectKey: "github.com/acme/web", ...facts });
        exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', 'key-b', ?, 'upload-0', ?, ?, ?, ?)", laneId, "c".repeat(64), sealed, NOW, NOW);
      };
      await seal(igA, { ignoredOf: { laneId: "lane-a", laneName: "A", branchRef: "a" } });
      await seal(igB, { ignoredOf: { laneId: "lane-b", laneName: "B", branchRef: "b" } });
      await seal(webMain, {});
    };
    const delKept = async (id: string, at: number) =>
      await routeLanesWithoutComputer(new Request(`https://directory.test/cloud/lanes/without-computer/${id}`, { method: "DELETE" }), `/cloud/lanes/without-computer/${id}`, env, "user-1", (lane) => keepForgottenLaneStatements(env, "user-1", lane, at));
    const undo = async (id: string, at: number) =>
      await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${id}/restore`, { method: "POST" }), `/cloud/lanes/deleted/${id}/restore`, env, "user-1", at);
    const purge = async (id: string, at: number) =>
      await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${id}`, { method: "DELETE" }), `/cloud/lanes/deleted/${id}`, env, "user-1", at);
    const state = async () =>
      (await env.DB.prepare("select lane_id, deleted_lane_id from cloud_lane_backups where user_id = 'user-1' order by lane_id").all<{ lane_id: string; deleted_lane_id: string | null }>()).results;

    // Order 1: Delete A -> Delete B -> Undo A -> Permanently delete B => webMain stays live for A; then delete & purge A => webMain gone.
    await seedAll();
    expect((await delKept("lane-a", NOW)).status).toBe(200);
    expect((await delKept("lane-b", NOW + 1)).status).toBe(200);
    expect((await state()).find((r) => r.lane_id === webMain)?.deleted_lane_id).toBe("lane-b");
    expect((await undo("lane-a", NOW + 2)).status).toBe(200);
    expect((await state()).find((r) => r.lane_id === webMain)?.deleted_lane_id).toBeNull();
    expect((await purge("lane-b", NOW + 3)).status).toBe(200);
    expect(await state()).toEqual([
      { lane_id: igA, deleted_lane_id: null },
      { lane_id: webMain, deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
    expect((await delKept("lane-a", NOW + 4)).status).toBe(200);
    expect((await purge("lane-a", NOW + 5)).status).toBe(200);
    expect(await state()).toEqual([]);

    // Order 2: Delete A -> Delete B -> Purge B BEFORE Undo A => webMain transfers to lane-a, then Undo A brings webMain back live.
    await seedAll();
    expect((await delKept("lane-a", NOW)).status).toBe(200);
    expect((await delKept("lane-b", NOW + 1)).status).toBe(200);
    expect((await purge("lane-b", NOW + 2)).status).toBe(200);
    expect(await state()).toEqual([
      { lane_id: igA, deleted_lane_id: "lane-a" },
      { lane_id: webMain, deleted_lane_id: "lane-a" },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));
    expect((await undo("lane-a", NOW + 3)).status).toBe(200);
    expect(await state()).toEqual([
      { lane_id: igA, deleted_lane_id: null },
      { lane_id: webMain, deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));

    // Reverse order with expiry: Delete B -> Delete A -> Purge A -> Undo B -> Delete B -> Expire B => webMain gone with no leak.
    await seedAll();
    expect((await delKept("lane-b", NOW)).status).toBe(200);
    expect((await delKept("lane-a", NOW + 1)).status).toBe(200);
    expect((await purge("lane-a", NOW + 2)).status).toBe(200);
    expect((await state()).find((r) => r.lane_id === webMain)?.deleted_lane_id).toBe("lane-b");
    expect((await undo("lane-b", NOW + 3)).status).toBe(200);
    expect((await state()).find((r) => r.lane_id === webMain)?.deleted_lane_id).toBeNull();
    expect((await delKept("lane-b", NOW + 4)).status).toBe(200);
    await pruneDeletedLanes(env, NOW + 4 + CLOUD_DELETED_LANE_KEEP_MS);
    expect(await state()).toEqual([]);
  });

  it("blocks direct main-folder forget and Cloud restored_by_machine_key replacement/prune while a sibling needs the shared copy", async () => {
    uploading = false;
    const sealing = { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(sealing, "user-1", NOW))!;
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const sealMain = async (machineKey: string, restoredBy: string | null) => {
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0${machineKey}\0${webMain}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 0, files: 0, projectKey: "github.com/acme/web" });
      exec(
        "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, restored_by_machine_key, saved_at, updated_at) values ('user-1', ?, ?, 'upload-0', ?, ?, ?, ?, ?)",
        machineKey, webMain, "c".repeat(64), sealed, restoredBy, NOW, NOW,
      );
    };
    // Retired key-b has kept sibling lane-b on `web`; live key-a (lane-a's new computer) restored key-b's webMain.
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-b', 'B', 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-b', 1)");
    await sealMain("key-b", "key-a");

    // 1. key-a committing a new webMain must NOT delete key-b's webMain; it only clears restored_by_machine_key.
    const send = (method: string, subPath: string, body?: BodyInit) => {
      const url = new URL(`https://directory.test/cloud/backups/${subPath}`);
      return routeLaneBackups(new Request(url, { method, body, headers: { [CLOUD_INSTANCE_HEADER]: COMPUTER.instance_id } }), url, url.pathname, sealing, "user-1", NOW);
    };
    const facts = { branchRef: null, laneName: null, projectKey: "github.com/acme/web", headSha: "a".repeat(40), snapshotSha: null, baseSha: "a".repeat(40), commits: 0, files: 0 };
    const { uploadId } = await (await send("POST", `key-a/${webMain}/uploads`, JSON.stringify({ instanceId: COMPUTER.instance_id, fingerprint: "d".repeat(64), bundleBytes: 32, patchBytes: 0, facts }))).json() as { uploadId: string };
    expect((await send("PUT", `key-a/${webMain}/uploads/${uploadId}/bundle/1`, new Uint8Array(32))).status).toBe(200);
    expect((await send("POST", `key-a/${webMain}/uploads/${uploadId}/commit`, JSON.stringify({ instanceId: COMPUTER.instance_id, bundleParts: 1, patchParts: 0 }))).status).toBe(200);
    expect(await sealing.DB.prepare("select machine_key, restored_by_machine_key, deleted_lane_id from cloud_lane_backups where lane_id = ? order by machine_key").bind(webMain).all()).toMatchObject({
      results: [
        { machine_key: "key-a", restored_by_machine_key: null, deleted_lane_id: null },
        { machine_key: "key-b", restored_by_machine_key: null, deleted_lane_id: null },
      ],
    });

    // 2. key-a pruning webMain (DELETE) while key-b's copy is marked restored_by_machine_key = 'key-a' keeps key-b's copy live and succeeds.
    exec("update cloud_lane_backups set restored_by_machine_key = 'key-a' where machine_key = 'key-b' and lane_id = ?", webMain);
    expect((await send("DELETE", `key-a/${webMain}`, JSON.stringify({ instanceId: COMPUTER.instance_id }))).status).toBe(200);
    expect((await sealing.DB.prepare("select machine_key, restored_by_machine_key, deleted_lane_id from cloud_lane_backups where lane_id = ?").bind(webMain).all()).results).toEqual([
      { machine_key: "key-b", restored_by_machine_key: null, deleted_lane_id: null },
    ]);

    // 3. Direct POST /forget on webMain while lane-b is kept does not delete it; once lane-b is only in cloud_deleted_lanes it transfers; once no sibling remains it deletes.
    expect(await (await send("POST", `key-b/${webMain}/forget`)).json()).toEqual({ deleted: 0 });
    exec("delete from cloud_lanes_without_computer where lane_id = 'lane-b'");
    exec("insert into cloud_deleted_lanes (user_id, lane_id, lane_name, project_origin, type, cpu, memory_gb, former_instance_id, former_machine_key, deleted_at) values ('user-1', 'lane-b', 'B', 'github.com/acme/web', 'default', 2, 4, 'gone', 'key-b', ?)", NOW);
    expect(await (await send("POST", `key-b/${webMain}/forget`)).json()).toEqual({ deleted: 0 });
    expect((await sealing.DB.prepare("select deleted_lane_id from cloud_lane_backups where machine_key = 'key-b' and lane_id = ?").bind(webMain).first<{ deleted_lane_id: string | null }>())?.deleted_lane_id).toBe("lane-b");
    exec("update cloud_lane_backups set deleted_lane_id = null where machine_key = 'key-b' and lane_id = ?", webMain);
    exec("delete from cloud_deleted_lanes");
    expect(await (await send("POST", `key-b/${webMain}/forget`)).json()).toEqual({ deleted: 1 });
    expect((await sealing.DB.prepare("select 1 from cloud_lane_backups where machine_key = 'key-b' and lane_id = ?").bind(webMain).all()).results).toEqual([]);
    // 4. Live source fork guard in releaseOrDeleteRestored across Git, staged, branch, and lane-ignored backups:
    // destination commit/prune clears stale restored_by_machine_key without deleting any backup on live source key-src.
    exec("delete from cloud_lane_backups");
    exec("delete from cloud_lanes_without_computer");
    exec("delete from cloud_deleted_lanes");
    exec("insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('srcfork12', 'user-1', 'key-src', 'lane-1', 'Src', 'container', 2, 4, 20, 1000, 'running', ?, ?)", NOW, NOW);
    const liveIds = ["lane-1", stagedVersionId("lane-1"), unownedBranchId("/w/web", "feat"), ignoredCopyId("lane-1")];
    for (const id of liveIds) {
      exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, restored_at, restored_by_machine_key, saved_at, updated_at) values ('user-1', 'key-src', ?, 'upload-src', ?, ?, 'key-a', ?, ?)", id, "c".repeat(64), NOW, NOW, NOW);
      expect((await send("DELETE", `key-a/${id}`, JSON.stringify({ instanceId: COMPUTER.instance_id }))).status).toBe(200);
    }
    expect((await sealing.DB.prepare("select lane_id, restored_by_machine_key, restored_at from cloud_lane_backups where machine_key = 'key-src' order by lane_id").all()).results).toEqual(
      liveIds.map((lane_id) => ({ lane_id, restored_by_machine_key: null, restored_at: null })).sort((a, b) => a.lane_id.localeCompare(b.lane_id)),
    );
  });

  it("requires positive project ownership for branches, protects live forks on /moved, never broadens via live fork metadata, and fails closed on concurrent sibling arrivals", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const seal = async (machineKey: string, laneId: string, facts: Record<string, unknown> | null) => {
      const sealed = facts ? await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0${machineKey}\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, ...facts }) : null;
      exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', ?, ?, 'upload-0', ?, ?, ?, ?)", machineKey, laneId, "c".repeat(64), sealed, NOW, NOW);
    };
    const webBranch = unownedBranchId("/w/web", "web-only");
    const docsBranch = unownedBranchId("/w/docs", "docs-only");
    const unknownBranch = unownedBranchId("/w/other", "unknown-project");
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");

    // 1. Positive branch ownership: deleting web lane claims webBranch only, leaving docsBranch and unknownBranch untouched.
    exec("delete from cloud_computers");
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-web', 'Web', 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-b', 1)");
    await seal("key-b", "lane-web", { projectKey: "github.com/acme/web" });
    await seal("key-b", webBranch, { projectKey: "github.com/acme/web", branchRef: "web-only" });
    await seal("key-b", docsBranch, { projectKey: "github.com/acme/docs", branchRef: "docs-only" });
    await seal("key-b", unknownBranch, null);
    await routeLanesWithoutComputer(new Request("https://directory.test/cloud/lanes/without-computer/lane-web", { method: "DELETE" }), "/cloud/lanes/without-computer/lane-web", env, "user-1", (id) => keepForgottenLaneStatements(env, "user-1", id, NOW));
    expect((await env.DB.prepare("select lane_id, deleted_lane_id from cloud_lane_backups where machine_key = 'key-b' order by lane_id").all()).results).toEqual([
      { lane_id: docsBranch, deleted_lane_id: null },
      { lane_id: "lane-web", deleted_lane_id: "lane-web" },
      { lane_id: unknownBranch, deleted_lane_id: null },
      { lane_id: webBranch, deleted_lane_id: "lane-web" },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id)));

    // 2. Live fork protection in removeCopiesOfMovedLane: secondary lane-1 backup on a live fork stays while retired key-r's copy is removed.
    exec("delete from cloud_lane_backups");
    exec("delete from cloud_lanes_without_computer");
    exec("delete from cloud_deleted_lanes");
    exec("insert into cloud_computers (instance_id, user_id, machine_key, lane_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('livefork12', 'user-1', 'key-live', 'lane-primary', 'Fork', 'container', 2, 4, 20, 1000, 'running', ?, ?)", NOW, NOW);
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-1', 'L1', 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-r', 1)");
    await seal("key-live", "lane-1", { projectKey: "github.com/acme/web", branchRef: "fix" });
    await seal("key-r", "lane-1", { projectKey: "github.com/acme/web", branchRef: "fix" });
    await seal("key-r", webMain, { projectKey: "github.com/acme/web" });
    // Pre-verified unrelated docs sibling stays allowed, while a concurrent URL/case-variant web sibling arriving right before the batch blocks claiming webMain.
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-docs', 'Docs', 'github.com/acme/docs', 'freed', 'default', 2, 4, 'gone', 'key-r', 1)");
    const statements = await removeCopiesOfMovedLane(env, "user-1", "lane-1", NOW, receipt("key-r"));
    // Simulate a concurrent same-project sibling arriving with mixed-case HTTPS origin before the write executes.
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-race', 'Race', 'https://GitHub.com/Acme/Web.git', 'freed', 'default', 2, 4, 'gone', 'key-r', 2)");
    await env.DB.batch(statements);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toEqual([
      { machine_key: "key-live", lane_id: "lane-1", deleted_lane_id: null },
      { machine_key: "key-r", lane_id: webMain, deleted_lane_id: null },
    ]);

    // 3. Conflicting live-fork metadata never broadens a retired Web key's project set to claim an unrelated Docs branch.
    exec("delete from cloud_lane_backups");
    exec("delete from cloud_lanes_without_computer");
    exec("delete from cloud_deleted_lanes");
    exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', 'lane-1', 'L1', 'github.com/acme/web', 'freed', 'default', 2, 4, 'gone', 'key-r', 1)");
    await seal("key-r", "lane-1", { projectKey: "github.com/acme/web" });
    await seal("key-r", docsBranch, { projectKey: "github.com/acme/docs", branchRef: "docs-only" });
    await seal("key-live", "lane-1", { projectKey: "github.com/acme/docs" });
    await routeLanesWithoutComputer(new Request("https://directory.test/cloud/lanes/without-computer/lane-1", { method: "DELETE" }), "/cloud/lanes/without-computer/lane-1", env, "user-1", (id) => keepForgottenLaneStatements(env, "user-1", id, NOW));
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toEqual([
      { machine_key: "key-live", lane_id: "lane-1", deleted_lane_id: null },
      { machine_key: "key-r", lane_id: docsBranch, deleted_lane_id: null },
      { machine_key: "key-r", lane_id: "lane-1", deleted_lane_id: "lane-1" },
    ].sort((a, b) => a.machine_key.localeCompare(b.machine_key) || a.lane_id.localeCompare(b.lane_id)));

    // 4. Two retired keys reusing the same secondary lane ID across different verified projects (Web vs Docs, coinciding Git bases):
    // Web /moved (keepBackups: false), Web DELETE + purge, and direct Web /forget must keep Docs Git/staged/lane-ignored intact
    // while still honoring true rename aliases of Web (`github.com/acme/web-old`).
    const sharedLane = "lane-shared";
    const sharedStaged = stagedVersionId(sharedLane);
    const sharedIgnored = ignoredCopyId(sharedLane);
    exec("insert into account_projects (id, user_id, host, repo_id, repo_key, owner, name, added_at, change_seq, updated_at) values ('proj-web', 'user-1', 'github.com', 42, 'repo:github.com/acme/web', 'acme', 'web', ?, 1, ?)", NOW, NOW);
    exec("insert into account_project_aliases (user_id, repo_key, project_id, created_at) values ('user-1', 'repo:github.com/acme/web', 'proj-web', ?), ('user-1', 'repo:github.com/acme/web-old', 'proj-web', ?)", NOW, NOW);
    const seedCrossKey = async () => {
      exec("delete from cloud_computers");
      exec("delete from cloud_lane_backups");
      exec("delete from cloud_lanes_without_computer");
      exec("delete from cloud_deleted_lanes");
      exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', ?, 'Web Shared', 'github.com/acme/web', 'shared', 'freed', 'default', 2, 4, 'gone-web', 'key-web', 1)", sharedLane);
      // Coinciding headSha/baseSha across Web, Web rename alias, and Docs.
      await seal("key-web", sharedLane, { projectKey: "github.com/acme/web", branchRef: "shared" });
      await seal("key-web", sharedStaged, { projectKey: "github.com/acme/web", branchRef: "shared" });
      await seal("key-web", sharedIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: sharedLane, laneName: "Web Shared", branchRef: "shared" } });
      await seal("key-web-old", sharedLane, { projectKey: "github.com/acme/web-old", branchRef: "shared" });
      await seal("key-web-old", sharedIgnored, { projectKey: "github.com/acme/web-old", ignoredOf: { laneId: sharedLane, laneName: "Web Shared", branchRef: "shared" } });
      await seal("key-docs", sharedLane, { projectKey: "github.com/acme/docs" });
      // Even a staged copy on key-docs lacking its own projectKey stays protected via key-docs's conflicting project.
      await seal("key-docs", sharedStaged, { projectKey: null, branchRef: "shared" });
      await seal("key-docs", sharedIgnored, { projectKey: "github.com/acme/docs", ignoredOf: { laneId: sharedLane, laneName: "Docs Shared", branchRef: "shared" } });
    };
    const docsIntact = [
      { machine_key: "key-docs", lane_id: sharedIgnored, deleted_lane_id: null },
      { machine_key: "key-docs", lane_id: sharedLane, deleted_lane_id: null },
      { machine_key: "key-docs", lane_id: sharedStaged, deleted_lane_id: null },
    ].sort((a, b) => a.lane_id.localeCompare(b.lane_id));

    // 4a. Web local move with keepBackups: false -> purge: only verified Web Git and both Web ignored copies go. Docs stays.
    await seedCrossKey();
    const moveRes = await routeLanesWithoutComputer(
      new Request(`https://directory.test/cloud/lanes/without-computer/${sharedLane}/moved`, { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false, verifiedGit: receipt("key-web") }) }),
      `/cloud/lanes/without-computer/${sharedLane}/moved`, env, "user-1",
      (id, keep) => removeCopiesOfMovedLane(env, "user-1", id, NOW, keep?.verifiedGit),
    );
    expect([moveRes.status, await moveRes.json()]).toEqual([200, { forgotten: true }]);
    expect((await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${sharedLane}`, { method: "DELETE" }), `/cloud/lanes/deleted/${sharedLane}`, env, "user-1", NOW)).status).toBe(200);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toEqual([
      ...docsIntact,
      { machine_key: "key-web", lane_id: sharedStaged, deleted_lane_id: null },
      { machine_key: "key-web-old", lane_id: sharedLane, deleted_lane_id: null },
    ].sort((a, b) => a.machine_key.localeCompare(b.machine_key) || a.lane_id.localeCompare(b.lane_id)));

    // 4b. Web DELETE /without-computer -> purge: Web + rename-alias Git, staged, and lane-ignored are purged; Docs is untouched.
    await seedCrossKey();
    const delRes = await routeLanesWithoutComputer(
      new Request(`https://directory.test/cloud/lanes/without-computer/${sharedLane}`, { method: "DELETE" }),
      `/cloud/lanes/without-computer/${sharedLane}`, env, "user-1",
      (id) => keepForgottenLaneStatements(env, "user-1", id, NOW),
    );
    expect([delRes.status, await delRes.json()]).toEqual([200, { forgotten: true }]);
    expect((await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${sharedLane}`, { method: "DELETE" }), `/cloud/lanes/deleted/${sharedLane}`, env, "user-1", NOW)).status).toBe(200);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toEqual(docsIntact);

    // 4c. Direct POST /forget on key-web removes key-web's copies only and never touches key-docs (or a wrong-project ignored copy).
    await seedCrossKey();
    const forgetRes = await routeLaneBackups(
      new Request(`https://directory.test/cloud/backups/key-web/${sharedLane}/forget`, { method: "POST" }),
      new URL(`https://directory.test/cloud/backups/key-web/${sharedLane}/forget`),
      `/cloud/backups/key-web/${sharedLane}/forget`, env, "user-1", NOW,
    );
    expect([forgetRes.status, await forgetRes.json()]).toEqual([200, { deleted: 1 }]);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups where machine_key = 'key-docs' order by lane_id").all()).results).toEqual(docsIntact);
    expect((await env.DB.prepare("select lane_id from cloud_lane_backups where machine_key = 'key-web' order by lane_id").all()).results).toEqual([{ lane_id: sharedStaged }]);

    // 5. Moves require the exact local branch. Intentional deletion includes every branch of this lane.
    const seedBranches = async (keptBranch: string | null) => {
      exec("delete from cloud_computers");
      exec("delete from cloud_lane_backups");
      exec("delete from cloud_lanes_without_computer");
      exec("delete from cloud_deleted_lanes");
      exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', ?, 'Fix', 'github.com/acme/web', ?, 'freed', 'default', 2, 4, 'gone-fix', 'key-fix', 1)", sharedLane, keptBranch);
      await seal("key-fix", sharedLane, { projectKey: "github.com/acme/web", branchRef: keptBranch === null ? null : "fix" });
      await seal("key-fix", sharedIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: sharedLane, laneName: "Fix", branchRef: keptBranch === null ? null : "fix" } });
      await seal("key-fix-old", sharedLane, { projectKey: "github.com/acme/web", branchRef: "refs/remotes/origin/fix" });
      await seal("key-fix-old", sharedIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: sharedLane, laneName: "Fix", branchRef: "origin/fix" } });
      await seal("key-other", sharedLane, { projectKey: "github.com/acme/web", branchRef: "other" });
      await seal("key-other", sharedIgnored, { projectKey: "github.com/acme/web", ignoredOf: { laneId: sharedLane, laneName: "Other", branchRef: "other" } });
    };

    // 5a. Only the kept ref is normalized. Literal backup branches origin/fix and refs/remotes/origin/fix survive.
    await seedBranches("refs/heads/fix");
    const moveBranchRes = await routeLanesWithoutComputer(
      new Request(`https://directory.test/cloud/lanes/without-computer/${sharedLane}/moved`, { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false, verifiedGit: receipt("key-fix") }) }),
      `/cloud/lanes/without-computer/${sharedLane}/moved`, env, "user-1",
      (id, keep) => removeCopiesOfMovedLane(env, "user-1", id, NOW, keep?.verifiedGit),
    );
    expect([moveBranchRes.status, await moveBranchRes.json()]).toEqual([200, { forgotten: true }]);
    expect((await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${sharedLane}`, { method: "DELETE" }), `/cloud/lanes/deleted/${sharedLane}`, env, "user-1", NOW)).status).toBe(200);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toEqual([
      { machine_key: "key-fix-old", lane_id: sharedIgnored, deleted_lane_id: null },
      { machine_key: "key-fix-old", lane_id: sharedLane, deleted_lane_id: null },
      { machine_key: "key-other", lane_id: sharedIgnored, deleted_lane_id: null },
      { machine_key: "key-other", lane_id: sharedLane, deleted_lane_id: null },
    ].sort((a, b) => a.machine_key.localeCompare(b.machine_key) || a.lane_id.localeCompare(b.lane_id)));

    // 5b. Without a kept branch or a branch on the former key, other computers cannot supply the missing branch.
    await seedBranches(null);
    const ambigRes = await routeLanesWithoutComputer(
      new Request(`https://directory.test/cloud/lanes/without-computer/${sharedLane}/moved`, { method: "POST", body: JSON.stringify({ toMachineKey: "key-own", keepBackups: false, verifiedGit: receipt("key-other") }) }),
      `/cloud/lanes/without-computer/${sharedLane}/moved`, env, "user-1",
      (id, keep) => removeCopiesOfMovedLane(env, "user-1", id, NOW, keep?.verifiedGit),
    );
    expect([ambigRes.status, await ambigRes.json()]).toEqual([200, { forgotten: true }]);
    expect((await env.DB.prepare("select machine_key, lane_id, deleted_lane_id from cloud_lane_backups order by machine_key, lane_id").all()).results).toHaveLength(6);
    expect((await env.DB.prepare("select count(*) as n from cloud_lane_backups where deleted_lane_id is not null").first<{ n: number }>())?.n).toBe(0);

    // 5c. Stale /moved after the kept row disappears preserves all sealed backups.
    await seedBranches("fix");
    exec("delete from cloud_lanes_without_computer where lane_id = ?", sharedLane);
    expect(await removeCopiesOfMovedLane(env, "user-1", sharedLane, NOW, receipt("key-fix"))).toEqual([]);
    expect((await env.DB.prepare("select count(*) as n from cloud_lane_backups where deleted_lane_id is null").first<{ n: number }>())?.n).toBe(6);

    // 5d. Intentional user DELETE semantics remain unchanged (same-project copies across branches move to undo together).
    await seedBranches("refs/heads/fix");
    const delBranchRes = await routeLanesWithoutComputer(
      new Request(`https://directory.test/cloud/lanes/without-computer/${sharedLane}`, { method: "DELETE" }),
      `/cloud/lanes/without-computer/${sharedLane}`, env, "user-1",
      (id) => keepForgottenLaneStatements(env, "user-1", id, NOW),
    );
    expect([delBranchRes.status, await delBranchRes.json()]).toEqual([200, { forgotten: true }]);
    expect((await env.DB.prepare("select count(*) as n from cloud_lane_backups where deleted_lane_id = ?").bind(sharedLane).first<{ n: number }>())?.n).toBe(6);
  });

  it("decides the last kept sibling atomically under forced concurrent delete interleaving with no live orphan quota", async () => {
    uploading = false;
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
    const keys = (await userKeys(env, "user-1", NOW))!;
    const webMain = mainFolderIgnoredCopyId("github.com/acme/web", "/w/web");
    const igA = ignoredCopyId("lane-a");
    const igB = ignoredCopyId("lane-b");
    const seal = async (laneId: string, facts: Record<string, unknown>) => {
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, ...facts });
      exec("insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', 'key-b', ?, 'upload-0', ?, ?, ?, ?)", laneId, "c".repeat(64), sealed, NOW, NOW);
    };
    const seedPair = async () => {
      exec("delete from cloud_computers");
      exec("delete from cloud_lanes_without_computer");
      exec("delete from cloud_deleted_lanes");
      exec("delete from cloud_lane_backups");
      for (const [id, name] of [["lane-a", "A"], ["lane-b", "B"]] as const) {
        exec("insert into cloud_lanes_without_computer (user_id, lane_id, lane_name, project_origin, branch_ref, reason, type, cpu, memory_gb, former_instance_id, former_machine_key, created_at) values ('user-1', ?, ?, 'github.com/acme/web', ?, 'freed', 'default', 2, 4, 'gone', 'key-b', 1)", id, name, id);
      }
      await seal("lane-a", { projectKey: "github.com/acme/web", branchRef: "lane-a" });
      await seal("lane-b", { projectKey: "github.com/acme/web", branchRef: "lane-b" });
      await seal(igA, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-a", laneName: "A", branchRef: "lane-a" } });
      await seal(igB, { projectKey: "github.com/acme/web", ignoredOf: { laneId: "lane-b", laneName: "B", branchRef: "lane-b" } });
      await seal(webMain, { projectKey: "github.com/acme/web" });
    };
    const commitForgetBatch = (laneId: string, kept: D1PreparedStatement[]) => env.DB.batch([
      ...kept,
      env.DB.prepare("update cloud_computers set lane_keep_reason = null where user_id = 'user-1' and lane_id = ? and deleted_at is null and mac_delete_after_save_at is not null").bind(laneId),
      env.DB.prepare("delete from cloud_lanes_without_computer where user_id = 'user-1' and lane_id = ?").bind(laneId),
    ]);
    const mainOwner = async () => (await env.DB.prepare("select deleted_lane_id from cloud_lane_backups where machine_key = 'key-b' and lane_id = ?").bind(webMain).first<{ deleted_lane_id: string | null }>())?.deleted_lane_id ?? null;
    const purge = (laneId: string) => routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted/${laneId}`, { method: "DELETE" }), `/cloud/lanes/deleted/${laneId}`, env, "user-1", NOW + 10);

    // 1. Forced interleaving on DELETE /without-computer: both read while each other is still kept, before either commits.
    await seedPair();
    const [stmtsA, stmtsB] = await Promise.all([
      keepForgottenLaneStatements(env, "user-1", "lane-a", NOW),
      keepForgottenLaneStatements(env, "user-1", "lane-b", NOW + 1),
    ]);
    await commitForgetBatch("lane-a", stmtsA);
    // No premature claim while lane-b is still kept.
    expect(await mainOwner()).toBeNull();
    await commitForgetBatch("lane-b", stmtsB);
    // Second batch atomically decides lane-b is the last kept sibling and claims webMain.
    expect(await mainOwner()).toBe("lane-b");
    // Purging lane-b first hands webMain to lane-a; purging lane-a removes webMain with zero orphan rows left.
    expect((await purge("lane-b")).status).toBe(200);
    expect(await mainOwner()).toBe("lane-a");
    expect((await purge("lane-a")).status).toBe(200);
    expect((await env.DB.prepare("select lane_id from cloud_lane_backups where machine_key = 'key-b'").all()).results).toEqual([]);

    // 2. Forced interleaving on POST /without-computer/:id/moved: both remove Git copies and prepare batches before either commits.
    await seedPair();
    const [movedA, movedB] = await Promise.all([
      removeCopiesOfMovedLane(env, "user-1", "lane-a", NOW, receipt("key-b")),
      removeCopiesOfMovedLane(env, "user-1", "lane-b", NOW + 1, receipt("key-b")),
    ]);
    await commitForgetBatch("lane-a", movedA);
    expect(await mainOwner()).toBeNull();
    await commitForgetBatch("lane-b", movedB);
    expect(await mainOwner()).toBe("lane-b");
    expect((await purge("lane-a")).status).toBe(200);
    expect(await mainOwner()).toBe("lane-b");
    expect((await purge("lane-b")).status).toBe(200);
    expect((await env.DB.prepare("select lane_id from cloud_lane_backups where machine_key = 'key-b'").all()).results).toEqual([]);
  });

  it("no name of a file git ignores stays on the server", async () => {
    const stored = async (json: string) => {
      exec("update cloud_computers set ignored_files_json = ?", json);
      const sql = fs.readFileSync(path.join(__dirname, "../migrations/0163_deleted_and_archived_cloud_lanes.sql"), "utf8");
      exec(sql.slice(sql.indexOf("update cloud_computers set ignored_files_json = json_remove("), sql.indexOf("update cloud_computers set ignored_files_json = null")));
      exec(sql.slice(sql.indexOf("update cloud_computers set ignored_files_json = null")));
      return (await env.DB.prepare("select ignored_files_json as json from cloud_computers").first<{ json: string | null }>())!.json;
    };
    expect(JSON.parse((await stored(JSON.stringify({ checkedAt: 5, paths: [".env", "a/.env"], more: 1, rebuildable: 2, copied: true })))!)).toEqual({ checkedAt: 5, paths: [], more: 3, rebuildable: 2 });
    expect(await stored("{.env")).toBeNull();
    // What the Worker before the migration still wrote after it goes once, when that Worker is gone.
    exec("update cloud_computers set ignored_files_json = ?", JSON.stringify({ checkedAt: 5, paths: [".env"] }));
    const scrubbed = [];
    for (const minutes of [0, 10, 31, 32]) scrubbed.push(await scrubIgnoredNames(env, NOW + minutes * 60_000));
    expect(scrubbed).toEqual([0, 0, 1, 0]);
    expect((await env.DB.prepare("select ignored_files_json as json from cloud_computers").first<{ json: string }>())!.json).toBe('{"checkedAt":5,"paths":[],"more":1}');
  });
});

describe("a deleted lane's 30-day undo", () => {
  const deletedLanes = async (method: string, path = "") => {
    const response = await routeDeletedLanes(new Request(`https://directory.test/cloud/lanes/deleted${path}`, { method }), `/cloud/lanes/deleted${path}`, env, "user-1", NOW);
    return [response.status, ((await response.json()) as { lanes?: { laneId: string }[] }).lanes?.map((lane) => lane.laneId) ?? "done"];
  };
  const deleteLane = async (at = NOW) => {
    exec("update cloud_computers set deleted_at = ? where instance_id = ?", at, COMPUTER.instance_id);
    return await afterComputerDeleted(env, { ...COMPUTER, deleted_at: at, lane_name: "Fix login", lane_project_origin: "github.com/acme/web", lane_branch: "fix-login" }, true);
  };
  const readable = async () => {
    const url = new URL("https://directory.test/cloud/backups/key-b/lane-1");
    return (await routeLaneBackups(new Request(url), url, url.pathname, env, "user-1", NOW)).status !== 404;
  };

  it("keeps the lane's work out of every read, the files git ignores too, and brings all of it back", async () => {
    uploading = false;
    const ignored = ignoredCopyId("lane-1");
    for (const [key, laneId] of [["key-a", "lane-1"], ["key-b", "lane-1"], ["key-a", unownedBranchId("/w/web", "old")], ["key-a", ignored], ["key-b", ignored], ["key-b", "lane-2"]]) seedCopy(key!, laneId!);
    // A second retired computer needs its own positive project evidence.
    env = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") };
    const keys = (await userKeys(env, "user-1", NOW))!;
    for (const id of ["lane-1", ignored]) {
      const sealed = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${id}`, {
        headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1, projectKey: "github.com/acme/web",
        ...(id === ignored && { ignoredOf: { laneId: "lane-1", laneName: "Fix login", branchRef: "fix-login" } }),
      });
      exec("update cloud_lane_backups set fingerprint = ?, facts_sealed = ? where machine_key = 'key-b' and lane_id = ?", "c".repeat(64), sealed, id);
    }
    expect(await deleteLane()).toBe(true);
    const all = ["lane-1", "lane-1", "lane-2", ignored, ignored, unownedBranchId("/w/web", "old")].sort();
    expect(await lanes()).toEqual(all);
    expect(await readable()).toBe(false);
    expect(await deletedLanes("GET")).toEqual([200, ["lane-1"]]);
    // The after-steps run again when one of them failed: the undo is as it was.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toEqual(all);

    expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
    // The answer got lost and the client asks again.
    expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
    expect((await env.DB.prepare("select count(*) as n from cloud_lane_backups where deleted_lane_id is not null").first<{ n: number }>())?.n).toBe(0);
    expect(await deletedLanes("GET")).toEqual([200, []]);
    expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => [lane.laneId, lane.branchRef, lane.formerMachineKey])).toEqual([["lane-1", "fix-login", "key-a"]]);
    // A late try of the delete finds the lane restored, and leaves its work.
    expect(await deleteLane()).toBe(true);
    expect(await lanes()).toEqual(all);
    expect(await deletedLanes("GET")).toEqual([200, []]);
  });

  it("a restore right after the delete was written, and a late try of an older delete, take nothing of the lane", async () => {
    uploading = false;
    const all = ["lane-1", ignoredCopyId("lane-1"), unownedBranchId("/w/web", "old")].sort();
    for (const laneId of all) seedCopy("key-a", laneId);
    const DB = env.DB;
    let restored = false;
    env.DB = Object.assign(Object.create(DB) as D1Database, { batch: async (statements: D1PreparedStatement[]) => {
      const results = await DB.batch(statements);
      if (!restored) {
        restored = true;
        expect(await deletedLanes("POST", "/lane-1/restore")).toEqual([200, "done"]);
      }
      return results;
    } });
    expect([await deleteLane(), restored]).toEqual([true, true]);
    env.DB = DB;
    expect(await lanes()).toEqual(all);
    expect((await listLanesWithoutComputer(env, "user-1")).map((lane) => lane.laneId)).toEqual(["lane-1"]);

    // Deleted again since, and its removal began: the older delete neither stops that nor moves its time.
    exec("delete from cloud_lanes_without_computer");
    exec("insert into cloud_deleted_lanes (user_id, lane_id, lane_name, type, cpu, memory_gb, former_instance_id, deleted_at, removing_at) values ('user-1', 'lane-1', 'x', 'default', 2, 4, 'gone', ?, 1)", NOW + 1);
    await deleteLane();
    expect((await env.DB.prepare("select deleted_at, removing_at from cloud_deleted_lanes").all()).results).toEqual([{ deleted_at: NOW + 1, removing_at: 1 }]);
  });

  it("a lane whose only work is files git ignores has an undo too", async () => {
    uploading = false;
    seedCopy("key-a", ignoredCopyId("lane-1"));
    await deleteLane();
    expect(await deletedLanes("GET")).toEqual([200, ["lane-1"]]);
  });

  // The cleanup reads which lanes to remove, and a restore, a new delete or a crash comes before its writes.
  it("a cleanup never takes a copy of a lane that came back, and finishes a removal that stopped", async () => {
    uploading = false;
    seedCopy("key-a", "lane-1");
    await deleteLane();
    exec("update cloud_deleted_lanes set deleted_at = ?", NOW - CLOUD_DELETED_LANE_KEEP_MS + 1);
    const DB = env.DB;
    const between = (sql: RegExp, act: () => Promise<unknown>) => {
      let done = false;
      return { ...env, DB: Object.assign(Object.create(DB) as D1Database, {
        prepare: (text: string) => {
          const statement = DB.prepare(text);
          if (done || !sql.test(text)) return statement;
          const bind = statement.bind.bind(statement);
          return Object.assign(statement, { bind: (...values: unknown[]) => {
            const bound = bind(...values);
            const run = bound.run.bind(bound);
            return Object.assign(bound, { run: async () => {
              done = true;
              await act();
              return await run();
            } });
          } });
        },
      }) } as CloudEnv;
    };
    const past = NOW + 1;
    await pruneDeletedLanes(between(/set removing_at/, () => deletedLanes("POST", "/lane-1/restore")), past);
    expect([await lanes(), await deletedLanes("GET")]).toEqual([["lane-1"], [200, []]]);

    exec("delete from cloud_lanes_without_computer");
    await deleteLane();
    // Claimed, then nothing more: no restore brings half of a lane back, and the next tick ends it.
    exec("update cloud_deleted_lanes set removing_at = 1");
    expect([await deletedLanes("POST", "/lane-1/restore"), await deletedLanes("GET")]).toEqual([[404, "done"], [200, []]]);
    await pruneDeletedLanes(env, NOW);
    expect(await lanes()).toEqual([]);
  });

  it("goes after 30 days, or at once when the person asks, and never with another lane's work", async () => {
    uploading = false;
    seedCopy("key-a", "lane-1");
    seedCopy("key-b", "lane-2");
    await deleteLane();
    const deletedAt = (await env.DB.prepare("select deleted_at from cloud_deleted_lanes").first<{ deleted_at: number }>())!.deleted_at;
    await pruneDeletedLanes(env, deletedAt + CLOUD_DELETED_LANE_KEEP_MS - 1);
    expect(await lanes()).toEqual(["lane-1", "lane-2"]);
    exec("update cloud_deleted_lanes set deleted_at = ?", NOW - CLOUD_DELETED_LANE_KEEP_MS);
    expect(await deletedLanes("POST", "/lane-1/restore"), "past its time, with the cleanup still to come").toEqual([404, "done"]);
    exec("update cloud_deleted_lanes set deleted_at = ?", deletedAt);
    await pruneDeletedLanes(env, deletedAt + CLOUD_DELETED_LANE_KEEP_MS);
    expect(await lanes()).toEqual(["lane-2"]);
    seedCopy("key-a", "lane-1");
    await deleteLane();
    expect(await deletedLanes("DELETE", "/lane-1")).toEqual([200, "done"]);
    expect(await lanes()).toEqual(["lane-2"]);
  });

  it("makes room for a lane that is still there, the lane deleted first before the others", async () => {
    uploading = false;
    const third = CLOUD_BACKUP_MAX_ACCOUNT_BYTES / 3;
    for (const [laneId, deletedAt] of [["old", 1], ["older", 0], ["live", null]] as const) {
      seedCopy("key-b", laneId);
      exec("update cloud_lane_backups set bundle_bytes = ?, deleted_lane_id = ? where lane_id = ?", third, deletedAt == null ? null : laneId, laneId);
      if (deletedAt != null) exec("insert into cloud_deleted_lanes (user_id, lane_id, lane_name, type, cpu, memory_gb, former_instance_id, deleted_at) values ('user-1', ?, ?, 'default', 2, 4, 'gone', ?)", laneId, laneId, deletedAt);
    }
    const sealing = { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as unknown as CloudEnv;
    const send = async (method: string, path: string, body: BodyInit) => {
      const url = new URL(`https://directory.test/cloud/backups/key-a/lane-1/uploads${path}`);
      return await routeLaneBackups(new Request(url, { method, body, headers: { [CLOUD_INSTANCE_HEADER]: COMPUTER.instance_id } }), url, url.pathname, sealing, "user-1", NOW);
    };
    const facts = { branchRef: "fix", headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 0 };
    const start = () => send("POST", "", JSON.stringify({ instanceId: COMPUTER.instance_id, fingerprint: "c".repeat(64), bundleBytes: 1024, patchBytes: 0, facts }));
    const { uploadId } = await (await start()).json() as { uploadId: string };
    // An upload that is not whole yet, or never gets whole, takes no undo.
    expect(await lanes()).toEqual(["lane-1", "live", "old", "older"]);
    expect((await send("PUT", `/${uploadId}/bundle/1`, new Uint8Array(1024))).status).toBe(200);
    expect(await lanes()).toContain("older");
    expect((await send("POST", `/${uploadId}/commit`, JSON.stringify({ instanceId: COMPUTER.instance_id, bundleParts: 1, patchParts: 0 }))).status).toBe(200);
    expect(await lanes()).toEqual(["lane-1", "live", "old"]);
    // No room even without the deleted ones: refused, and a lane that is still there never makes room.
    exec("update cloud_lane_backups set bundle_bytes = ? where lane_id = 'live'", CLOUD_BACKUP_MAX_ACCOUNT_BYTES);
    expect((await start()).status).toBe(413);
    expect(await lanes()).toContain("old");
    expect(await lanes()).toContain("live");
  });
});

it("a computer with more copies than one list holds reads them all, each with its branch's exact name", async () => {
  const sealing = { ...env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as CloudEnv;
  const keys = (await userKeys(sealing, "user-1", NOW))!;
  for (let index = 0; index < 201; index += 1) {
    const laneId = `branch:${index}`;
    const facts = await sealJson(keys, `ade.cloud.backup.facts.v1\0user-1\0key-b\0${laneId}`, { branchRef: `fix-${index}\u00a0`, headSha: "a".repeat(40), baseSha: "b".repeat(40), commits: 1, files: 1 });
    exec(
      "insert into cloud_lane_backups (user_id, machine_key, lane_id, upload_id, fingerprint, facts_sealed, saved_at, updated_at) values ('user-1', 'key-b', ?, 'upload-0', ?, ?, ?, ?)",
      laneId, "c".repeat(64), facts, NOW + index, NOW,
    );
  }
  const api = createCloudApiClient({
    baseUrl: "https://directory.test",
    accessToken: async () => "token",
    fetch: async (input) => {
      const url = new URL(String(input));
      return await routeLaneBackups(new Request(url), url, url.pathname, sealing, "user-1", NOW);
    },
  });
  expect(new Set((await api.laneBackups(null, "key-b")).map((backup) => backup.branchRef)).size).toBe(201);
  expect((await api.laneBackups("branch:0"))[0]!.branchRef).toBe("fix-0\u00a0");
});

it("a project's delete waits for another delete of the same computer, and never reports it as kept", async () => {
  vi.spyOn(Date, "now").mockReturnValue(HARNESS_NOW);
  const harness = buildCloudHarness({ getToken: () => undefined, getClock: () => HARNESS_NOW });
  seedAccount(harness, OWNER);
  seedComputer(harness, {
    status: "sleeping", awake_since: null, lane_id: "lane-1", lane_name: "Widgets", lane_project_origin: "github.com/acme/widgets",
    backup_report_id: "b".repeat(32), backup_report_state: "current", backup_rest_at: HARNESS_NOW, idle_claimed_at: HARNESS_NOW, idle_deleting_at: HARNESS_NOW,
  });
  provide(harness, INSTANCE, "sleeping");
  harness.insert("cloud_project_deletes", { job_id: "job-1", instance_id: INSTANCE, user_id: OWNER, project_origin: "github.com/acme/widgets", name: "Widgets", state: "pending", created_at: HARNESS_NOW, updated_at: HARNESS_NOW });
  const run = async () => {
    await runProjectComputerDeletes(harness.env, createCloudProvider("provider-key"), HARNESS_NOW);
    return [harness.rows("select state from cloud_project_deletes")[0]!.state, providerCalls(harness, /DELETE .*\/instances\//).length];
  };

  expect(await run()).toEqual(["pending", 0]);

  harness.exec("update cloud_computers set idle_deleting_at = null");
  expect(await run()).toEqual(["deleted", 1]);
});

it("keeps the committed backup and original 503 even if reporting its missing part throws", async () => {
  seedBackup("key-a", null);
  exec("update cloud_lane_backups set r2_prefix = 'prefix/', bundle_parts = 1");
  const url = new URL("https://directory.test/cloud/backups/key-a/lane-1/bundle/1");
  sentry.mockImplementationOnce(() => { throw new Error("SDK unavailable"); });
  const result = await routeLaneBackups(new Request(url), url, url.pathname,
    { ...env, CLOUD_CHATS: memoryBucket(), CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") }, COMPUTER.user_id, NOW);
  expect(result.status).toBe(503);
  expect(await left()).toEqual(["key-a"]);
  expect(sentry).toHaveBeenCalledWith(expect.stringContaining("cloud.storage_access_failed"), "warning");
});
