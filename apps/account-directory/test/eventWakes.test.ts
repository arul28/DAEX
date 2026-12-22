import { describe, expect, it } from "vitest";
import type { RelayEnv } from "../src/cloud/accountVault";
import { CLOUD_EVENT_WAKE_HEADER } from "../src/cloud/contract";
import { handleInternalEventWake, routeEventWakeSubscription, type EventWakeEnv } from "../src/cloud/eventWakes";
import type { GithubAppEnv } from "../src/githubApp/grants";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OWNER = "user_owner";
const INSTANCE = "abcde12345";
const SECRET = "test-event-wake-secret";

function setupGithubRepoWake(filters: unknown) {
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
    body: JSON.stringify({ topics: [topic], ...(filters === undefined ? {} : { filters: { [topic]: filters } }) }),
  }), env, OWNER, INSTANCE, NOW);
  const wokenIds: string[] = [];
  const deliver = async (facts: unknown, now = NOW) => {
    const response = await handleInternalEventWake(new Request("https://directory.test/cloud/internal/event-wake", {
      method: "POST",
      headers: { "content-type": "application/json", [CLOUD_EVENT_WAKE_HEADER]: SECRET },
      body: JSON.stringify({ topic, facts }),
    }), env, async (computer) => {
      wokenIds.push(computer.instance_id);
      return "woken";
    }, now);
    return await response.json();
  };
  return { db, put, deliver, wokenIds };
}

describe("account-directory event wakes number/targetBranch filtering", () => {
  it("respects cooldown within one sleep, then wakes for a second PR after a new sleep", async () => {
    const { db, put, deliver, wokenIds } = setupGithubRepoWake([
      { type: "github.pr_merged", numbers: [42, 43], waitUntil: "2099-01-01T00:00:00Z" },
    ]);
    await put();
    const event = { type: "github.pr_merged", number: 42 };
    await deliver([event]);
    await deliver([event], NOW + 1000);
    expect(wokenIds).toEqual([INSTANCE]);
    db.exec("update cloud_computers set status_changed_at = ? where instance_id = ?", NOW + 5000, INSTANCE);
    await deliver([{ ...event, number: 43 }], NOW + 7000);
    expect(wokenIds).toEqual([INSTANCE, INSTANCE]);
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
});
