import { afterEach, describe, expect, it, vi } from "vitest";
import type { RelayEnv } from "../src/cloud/accountVault";
import { CLOUD_EVENT_WAKE_FILTER_CHECKS_PER_ACCOUNT_DAY, CLOUD_EVENT_WAKE_HEADER } from "../src/cloud/contract";
import { normalizeRoutineEventFilters, ROUTINE_EVENT_FILTERS_PER_TOPIC } from "../../desktop/src/shared/routineEventFilter";
import { handleInternalEventWake, routeEventWakeSubscription, type EventWakeEnv, type EventWakeOutcome } from "../src/cloud/eventWakes";
import type { GithubAppEnv } from "../src/githubApp/grants";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OWNER = "user_owner";
const INSTANCE = "abcde12345";
const SECRET = "test-event-wake-secret";

afterEach(() => { vi.useRealTimers(); });

function setupGithubRepoWake(filters: unknown, waits?: unknown) {
  // The shared filter matcher uses the wall clock. Keep it on the same
  // timeline as the directory's injected clock and the subscription lifetime.
  if (!vi.isFakeTimers()) vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const db = sqliteD1();
  db.exec(`
    insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
    values (?, ?, 'default', 2, 4, 4, 1000, 'sleeping', ?, ?)
  `, INSTANCE, OWNER, NOW, NOW);
  db.exec(`
    insert into cloud_github_repo_checks (user_id, repo, reachable, checked_at)
    values (?, 'acme/widgets', 1, ?)
  `, OWNER, NOW - 60_000);
  const env = { DB: db.DB, CLOUD_EVENT_WAKE_SECRET: SECRET } as EventWakeEnv & RelayEnv & GithubAppEnv;
  const topic = "github-repo:acme/widgets";
  const put = () => routeEventWakeSubscription(new Request(`https://directory.test/cloud/instances/${INSTANCE}/event-wakes`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      topics: filters === undefined ? [] : [topic],
      ...(filters === undefined ? {} : { filters: { [topic]: filters } }),
      ...(waits === undefined ? {} : { waitFilters: { [topic]: waits } }),
    }),
  }), env, OWNER, INSTANCE, NOW);
  /** Every try, and what the next ones answer: `woken` once this runs out. */
  const wokenIds: string[] = [];
  const outcomes: EventWakeOutcome[] = [];
  const held: Promise<unknown>[] = [];
  const deliver = async (facts: unknown, now = NOW) => {
    const response = await handleInternalEventWake(new Request("https://directory.test/cloud/internal/event-wake", {
      method: "POST",
      headers: { "content-type": "application/json", [CLOUD_EVENT_WAKE_HEADER]: SECRET },
      body: JSON.stringify({ topic, facts }),
    }), env, async (computer) => {
      wokenIds.push(computer.instance_id);
      return outcomes.shift() ?? "woken";
    }, now, (promise) => { held.push(promise); });
    return await response.json();
  };
  return { db, put, deliver, wokenIds, outcomes, held };
}

describe("a wake that fails", () => {
  const WAIT = [{ type: "github.pr_merged", numbers: [42], waitUntil: new Date(NOW + 86_400_000).toISOString() }];
  const MERGED = { type: "github.pr_merged", number: 42, targetBranch: "main" };

  it("is tried again for a chat's wait, one start at a time and a fixed number of times", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { put, deliver, wokenIds, outcomes, held } = setupGithubRepoWake(undefined, WAIT);
    await put();
    outcomes.push("failed", "failed", "failed");
    expect(await deliver(MERGED)).toEqual({ subscribed: true, woken: 0 });
    // The same event again while a retry is due starts nothing beside it.
    await deliver(MERGED, NOW + 1_000);
    expect(wokenIds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(held);
    expect(wokenIds).toHaveLength(3);
    // Given up: the next matching event doesn't wait out the cooldown, and a success ends it.
    outcomes.push("failed");
    await deliver(MERGED, NOW + 10_000);
    expect(wokenIds).toHaveLength(3);
    await deliver(MERGED, NOW + 60_000);
    expect(wokenIds).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(held);
    expect(wokenIds).toHaveLength(5);
    await deliver(MERGED, NOW + 90_000);
    expect(wokenIds).toHaveLength(5);
  });

  it.each<[string, string, number]>([
    ["came up", "update cloud_computers set status = 'running'", 2],
    ["came up and slept again", `update cloud_computers set status_changed_at = ${NOW + 1_000}`, 2],
    ["no longer waits for it", "delete from cloud_event_wakes", 1],
  ])("is not tried again for a computer that %s, and only a waited event wakes its next sleep", async (_label, change, triesInAll) => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { db, put, deliver, wokenIds, outcomes, held } = setupGithubRepoWake(undefined, WAIT);
    await put();
    outcomes.push("failed");
    await deliver(MERGED);
    db.exec(change);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(held);
    expect(wokenIds).toHaveLength(1);
    db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = ?", NOW + 60_000, INSTANCE);
    await deliver(MERGED, NOW + 61_000);
    expect(wokenIds).toHaveLength(triesInAll);
  });

  it("keeps a saved rule's five minute cooldown and is never tried again for one, even one that names a wait's expiry", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { put, deliver, wokenIds, outcomes, held } = setupGithubRepoWake([{ type: "github.pr_merged", targetBranch: "main", waitUntil: new Date(NOW + 86_400_000).toISOString() }]);
    await put();
    outcomes.push("failed");
    await deliver(MERGED);
    expect(held).toEqual([]);
    await deliver(MERGED, NOW + 4 * 60_000);
    expect(wokenIds).toHaveLength(1);
    await deliver(MERGED, NOW + 5 * 60_000);
    expect(wokenIds).toHaveLength(2);
  });
});

it("events of a type no filter names leave the account's daily checks to the one a chat waits for", async () => {
  const { db, put, deliver } = setupGithubRepoWake(undefined, [{ type: "github.pr_merged", numbers: [42], waitUntil: new Date(NOW + 86_400_000).toISOString() }]);
  await put();
  db.exec("insert into cloud_request_windows (user_id, bucket, window_start, count) values (?, 'event_filter_checks', ?, ?)",
    OWNER, Math.floor(NOW / 86_400_000) * 86_400_000, CLOUD_EVENT_WAKE_FILTER_CHECKS_PER_ACCOUNT_DAY - 1);
  await deliver({ type: "github-webhook", eventName: "check_run" });
  await deliver([{ type: "github-webhook", eventName: "issues" }, { type: "github.issue_opened", number: 42 }]);
  expect(await deliver({ type: "github.pr_merged", number: 42 })).toEqual({ subscribed: true, woken: 1 });
});

describe("account-directory event wakes number/targetBranch filtering", () => {
  it("refuses a wait subscription beyond the maximum chat wait", async () => {
    const { put } = setupGithubRepoWake(undefined, [
      { type: "github.pr_merged", numbers: [42], waitUntil: new Date(NOW + 8 * 86_400_000).toISOString() },
    ]);
    expect((await put()).status).toBe(400);
  });

  it.each(["sleeping", "stopped"])("respects cooldown within one rest, then wakes for a second PR after a new one (%s)", async (status) => {
    const { db, put, deliver, wokenIds } = setupGithubRepoWake(undefined, [
      { type: "github.pr_merged", numbers: [42, 43], waitUntil: new Date(NOW + 86_400_000).toISOString() },
    ]);
    expect(await (await put()).json()).toEqual({ topics: ["github-repo:acme/widgets"], waitFilterVersion: 1 });
    // A rolled-back directory rejects this row instead of stripping wait conditions.
    const row = db.rows("select filter_json from cloud_event_wakes where instance_id = ?", INSTANCE)[0] as { filter_json: string };
    expect(normalizeRoutineEventFilters(JSON.parse(row.filter_json))).toBeNull();
    const event = { type: "github.pr_merged", number: 42 };
    // This request started before the listener entered its current sleep.
    await deliver([event], NOW - 1000);
    await deliver([event], NOW + 1000);
    expect(wokenIds).toEqual([INSTANCE]);
    db.exec("update cloud_computers set status = ?, status_changed_at = ? where instance_id = ?", status, NOW + 5000, INSTANCE);
    await deliver([{ ...event, number: 43 }], NOW + 7000);
    expect(wokenIds).toEqual([INSTANCE, INSTANCE]);
  });

  it("keeps every saved rule at the cap alongside a wait and preserves only rules on rollback", async () => {
    const rules = Array.from({ length: ROUTINE_EVENT_FILTERS_PER_TOPIC }, (_, i) => ({
      type: "github.pr_merged", targetBranch: `release-${i}`,
    }));
    const { db, put, deliver } = setupGithubRepoWake(rules, [
      { type: "github.pr_merged", numbers: [42], targetBranch: "main", waitUntil: new Date(NOW + 86_400_000).toISOString() },
      { type: "github.pr_merged", numbers: [41], waitUntil: "2000-01-01T00:00:00Z" },
    ]);
    expect((await put()).status).toBe(200);
    const row = db.rows("select filter_json from cloud_event_wakes where instance_id = ?", INSTANCE)[0] as { filter_json: string };
    expect(normalizeRoutineEventFilters(JSON.parse(row.filter_json))).toEqual(rules);
    const event = { type: "github.pr_merged", targetBranch: "main" };
    expect(await deliver(event)).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...event, number: 42, targetBranch: "Main" })).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...event, number: 41 })).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...event, number: 42 })).toEqual({ subscribed: true, woken: 1 });
    expect(await deliver({ ...event, targetBranch: "release-19", number: 43 }, NOW + 600_000)).toEqual({ subscribed: true, woken: 1 });
  });

  it("keeps resting computers asleep for unrelated PR numbers/branches and wakes on matching facts", async () => {
    const { put, deliver, wokenIds } = setupGithubRepoWake([
      { type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [43, 42] },
    ]);
    expect((await put()).status).toBe(200);

    expect(await deliver([
      { type: "github-webhook", eventName: "pull_request", repo: "Acme/Widgets", number: 99 },
      { type: "github.pr_merged", repo: "Acme/Widgets", targetBranch: "main", number: 99 },
    ])).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver([
      { type: "github-webhook", eventName: "pull_request", repo: "Acme/Widgets", number: 42 },
      { type: "github.pr_merged", repo: "Acme/Widgets", targetBranch: "develop", number: 42 },
    ])).toEqual({ subscribed: true, woken: 0 });
    expect(wokenIds).toEqual([]);

    expect(await deliver([
      { type: "github-webhook", eventName: "pull_request", repo: "Acme/Widgets", number: 42 },
      { type: "github.pr_merged", repo: "Acme/Widgets", targetBranch: "main", number: 42 },
    ])).toEqual({ subscribed: true, woken: 1 });
    expect(wokenIds).toEqual([INSTANCE]);
  });

  it("treats explicit null number facts as non-matching for numbered waits", async () => {
    const { put, deliver, wokenIds } = setupGithubRepoWake([
      { type: "github-webhook", repo: "acme/widgets", numbers: [42] },
    ]);
    expect((await put()).status).toBe(200);

    expect(await deliver({ type: "github-webhook", eventName: "push", repo: "Acme/Widgets", number: null }))
      .toEqual({ subscribed: true, woken: 0 });
    expect(wokenIds).toEqual([]);
  });

  it("stores sorted unique numbers in filter_json on subscription", async () => {
    const { db, put } = setupGithubRepoWake([
      { type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [9, 2, 9] },
    ]);
    expect((await put()).status).toBe(200);
    const row = db.rows("select filter_json from cloud_event_wakes where instance_id = ?", INSTANCE)[0] as { filter_json: string };
    expect(JSON.parse(row.filter_json)).toEqual([
      { type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [2, 9] },
    ]);
  });

  it("registers github.workflow_run_completed waits with workflowRunWaits, preserves facts, and protects daily check budget", async () => {
    const fullSha = "0123456789abcdef0123456789abcdef01234567";
    const waitUntil = new Date(NOW + 86_400_000).toISOString();
    // Selector-less workflow_run_completed wait is rejected with 400.
    const bad = setupGithubRepoWake(undefined, [{ type: "github.workflow_run_completed", waitUntil }]);
    expect((await bad.put()).status).toBe(400);

    const { db, put, deliver, wokenIds } = setupGithubRepoWake(undefined, [{
      type: "github.workflow_run_completed",
      repo: "acme/widgets",
      workflow: "ci.yml",
      branch: "main",
      sha: fullSha,
      waitUntil,
    }]);
    const res = await put();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      topics: ["github-repo:acme/widgets"],
      waitFilterVersion: 1,
      workflowRunWaits: true,
    });
    // Leave only 1 daily event_filter_checks slot remaining; unrelated/skipped/fork runs must not consume it.
    db.exec("insert into cloud_request_windows (user_id, bucket, window_start, count) values (?, 'event_filter_checks', ?, ?)",
      OWNER, Math.floor(NOW / 86_400_000) * 86_400_000, CLOUD_EVENT_WAKE_FILTER_CHECKS_PER_ACCOUNT_DAY - 1);

    const baseFact = {
      type: "github.workflow_run_completed",
      repo: "Acme/Widgets",
      headRepo: "Acme/Widgets",
      runId: "51820141613",
      runAttempt: 1,
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      branch: "main",
      sha: fullSha,
      conclusion: "success",
    };
    expect(await deliver({ ...baseFact, workflowName: "Lint", workflowPath: ".github/workflows/lint.yml" })).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...baseFact, conclusion: "skipped" })).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...baseFact, headRepo: "fork/Widgets" })).toEqual({ subscribed: true, woken: 0 });
    expect(await deliver({ ...baseFact, branch: "Main" })).toEqual({ subscribed: true, woken: 0 });
    // A fork's branch of the same name: GitHub reports such a run on the base repository.
    expect(await deliver({ ...baseFact, workflowEvent: "pull_request_target" })).toEqual({ subscribed: true, woken: 0 });
    expect(wokenIds).toEqual([]);

    expect(await deliver(baseFact)).toEqual({ subscribed: true, woken: 1 });
    expect(wokenIds).toEqual([INSTANCE]);
  });
});
