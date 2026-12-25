import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { handleRequest, signGitHubWebhookBody, type RelayEnv } from "../src/relay";
import { sqliteD1 } from "./sqliteD1";

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();

type Data = ReturnType<typeof sqliteD1>;

function relayEnv(data: Data): RelayEnv {
  return {
    DB: data.DB,
    REPO_EVENTS: {
      idFromName: (name: string) => ({ name }),
      get: () => ({ fetch: async () => new Response(null, { status: 202 }) }),
    } as unknown as DurableObjectNamespace,
    GITHUB_WEBHOOK_SECRET: "github-secret",
    EVENT_RETENTION_DAYS: "2",
  };
}

const context = () => {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (task: Promise<unknown>) => { pending.push(task); }, passThroughOnException: () => {} } as unknown as ExecutionContext, pending };
};

/** One cron tick of the deployed Worker entry. */
async function runCron(env: RelayEnv): Promise<void> {
  const { ctx, pending } = context();
  await worker.scheduled!({ cron: "17,47 * * * *", scheduledTime: Date.now() } as unknown as ScheduledEvent, env as never, ctx);
  await Promise.all(pending);
}

function seedGitHub(data: Data, count: number, receivedAt: (index: number) => string, prefix = "old"): void {
  const insert = data.native.prepare("insert into github_events(project_id, event_id, github_event, summary, payload_json, received_at) values ('p', ?, 'check_run', 's', '{}', ?)");
  data.native.exec("begin");
  for (let index = 0; index < count; index += 1) insert.run(`${prefix}-${index}`, receivedAt(index));
  data.native.exec("commit");
}

const pullOpened = { action: "opened", repository: { full_name: "owner/repo" }, pull_request: { number: 7, title: "t" } };

async function signedDelivery(delivery: string, githubEvent: string, payload: Record<string, unknown>): Promise<Request> {
  const body = JSON.stringify(payload);
  return new Request("https://relay.test/github/webhook", {
    method: "POST",
    headers: {
      "x-github-event": githubEvent,
      "x-github-delivery": delivery,
      "x-hub-signature-256": await signGitHubWebhookBody("github-secret", body),
    },
    body,
  });
}

const deliver = async (env: RelayEnv, delivery: string, githubEvent = "pull_request", payload: Record<string, unknown> = pullOpened) =>
  handleRequest(await signedDelivery(delivery, githubEvent, payload), env);

const ids = (data: Data, table: string) => data.rows<{ event_id: string }>(`select event_id from ${table} order by rowid`).map((row) => row.event_id);

afterEach(() => vi.restoreAllMocks());

describe("event retention", () => {
  it("deletes expired events from the cron alone, in bounded batches, and never hands out a used rowid", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const data = sqliteD1();
    const env = relayEnv(data);
    seedGitHub(data, 2_500, () => hoursAgo(49));
    seedGitHub(data, 1, () => hoursAgo(47), "live");
    const linear = (id: string, hours: number) => data.insert("linear_events", { org_id: "org", event_id: id, event_type: "Issue", action: "create", received_at: hoursAgo(hours), body: "{}" });
    linear("expired", 8 * 24);
    // A computer that was off since Friday still finds the event on Monday.
    linear("weekend", 3 * 24);
    // The whole table is expired: the newest row stays, so the next one is numbered after it.
    for (const id of ["first", "newest"]) {
      data.insert("cursor_events", { event_id: id, event_type: "statusChange", status: "FINISHED", agent_id: "a", received_at: hoursAgo(8 * 24), body: "{}", secret_id: "s" });
    }
    const hook = (id: string, hours: number) => data.insert("custom_hook_events", { event_id: id, hook_id: "hook", account_id: "a", method: "POST", headers_json: "{}", body: "", received_at: hoursAgo(hours) });
    hook("held", 2 * 24);
    hook("expired", 4 * 24);

    await runCron(env);

    expect(ids(data, "github_events")).toEqual(["live-0"]);
    expect(ids(data, "linear_events")).toEqual(["weekend"]);
    expect(ids(data, "cursor_events")).toEqual(["newest"]);
    expect(ids(data, "custom_hook_events")).toEqual(["held"]);
    expect(data.writes.filter(({ sql }) => /delete from github_events/.test(sql)).map(({ changes }) => changes)).toEqual([1_000, 1_000, 500]);
  });

  it("makes room and stores the event when the database is full, and gives up after one retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const data = sqliteD1();
    const env = relayEnv(data);
    // Nothing has expired, so waiting for retention would leave ingest dead.
    seedGitHub(data, 600, (index) => new Date(Date.now() - HOUR_MS + index).toISOString(), "live");
    const isInsert = (sql: string) => /insert or ignore into github_events/.test(sql);
    let attempts = 0;
    const full = (roomAfterPrune: boolean) => (sql: string) => {
      if (!isInsert(sql)) return false;
      attempts += 1;
      const pruned = data.writes.some((write) => /delete from github_events/.test(write.sql) && write.changes > 0);
      if (roomAfterPrune && pruned) return false;
      throw new Error("D1_ERROR: Exceeded maximum DB size");
    };

    data.injectFault(full(true));
    expect((await deliver(env, "after-full")).status).toBe(202);
    expect(attempts).toBe(2);
    const kept = ids(data, "github_events");
    expect(kept).toHaveLength(101);
    expect([kept[0], kept.at(-1)]).toEqual(["live-500", "after-full"]);

    attempts = 0;
    data.injectFault(full(false));
    await expect(deliver(env, "still-full")).rejects.toThrow(/Exceeded maximum DB size/);
    expect(attempts).toBe(2);
  });
});

describe("stored check events", () => {
  // Shaped and sized like GitHub's own deliveries: a repository carries about
  // 45 API links and an account about 14, and a workflow run holds three
  // repositories and two accounts.
  const links = (base: string, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`link_${index}_url`, `${base}/resource-${index}{/sha}`]));
  const account = (login: string) => ({
    login, id: 583231, node_id: "MDQ6VXNlcjU4MzIzMQ==", type: "User", site_admin: false, ...links(`https://api.github.com/users/${login}`, 14),
  });
  const repository = (fullName: string) => {
    const [owner, name] = fullName.split("/") as [string, string];
    return {
      id: 1296269, node_id: "MDEwOlJlcG9zaXRvcnkxMjk2MjY5", name, full_name: fullName, private: true, default_branch: "main",
      description: "A repository", topics: ["one", "two"], license: { key: "mit", url: "https://api.github.com/licenses/mit" },
      permissions: { admin: false, push: false, pull: false }, owner: account(owner), ...links(`https://api.github.com/repos/${fullName}`, 45),
    };
  };
  const sha = "a5a15d088ced2c4685d8d98cc1ea0b9dd04097f7";
  const branch = (ref: string) => ({ ref, sha, repo: { id: 1296269, name: "repo", url: "https://api.github.com/repos/owner/repo" } });
  const pullRequests = [{ id: 6050176245, number: 42, url: "https://api.github.com/repos/owner/repo/pulls/42", head: branch("feature"), base: branch("main") }];
  const keptBranch = (ref: string) => ({ ref, sha, repo: { id: 1296269, name: "repo" } });
  const keptPullRequests = [{ number: 42, head: keptBranch("feature"), base: keptBranch("main") }];
  const keptRepository = { id: 1296269, name: "repo", full_name: "owner/repo", default_branch: "main", private: true, owner: { login: "owner" } };
  const app = { id: 15368, slug: "github-actions", name: "GitHub Actions", node_id: "MDM6QXBwMTUzNjg=", owner: account("github"), permissions: { checks: "write" }, events: ["check_run"] };
  const keptApp = { id: 15368, slug: "github-actions", name: "GitHub Actions" };
  const checkSuite = {
    id: 140066402069, head_branch: "feature", head_sha: sha, status: "completed", conclusion: "success",
    pull_requests: pullRequests, app, head_commit: { message: "m".repeat(400) }, ...links("https://api.github.com/repos/owner/repo/check-suites/1", 2),
  };
  const keptCheckSuite = { id: 140066402069, head_branch: "feature", head_sha: sha, status: "completed", conclusion: "success", pull_requests: keptPullRequests };
  // What the workflow-run wait (`workflowRunWaitFact`) and its fork check read.
  const run = {
    id: 51822176873, run_attempt: 2, name: "CI", path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion: "success",
    head_branch: "main", head_sha: sha, html_url: "https://github.com/owner/repo/actions/runs/51822176873",
    created_at: "2026-12-25T17:30:17Z", updated_at: "2026-12-25T17:31:18Z",
  };
  const checkRun = { id: 160211469807, name: "build", head_sha: sha, status: "completed", conclusion: null, details_url: "https://ci.example/160211469807" };
  const commitStatus = { id: 9, sha, name: "owner/repo", context: "ci/build", state: "success", description: "Passed", target_url: "https://ci.example/9" };

  it.each([
    {
      githubEvent: "workflow_run",
      delivery: {
        workflow_run: {
          ...run, pull_requests: pullRequests, actor: account("octocat"), triggering_actor: account("hubot"),
          repository: repository("owner/repo"), head_repository: repository("fork/repo"),
          head_commit: { message: "m".repeat(400) }, referenced_workflows: [{ path: "p".repeat(200) }], ...links("https://api.github.com/repos/owner/repo/actions/runs/1", 9),
        },
      },
      stored: {
        workflow_run: {
          ...run, pull_requests: keptPullRequests, actor: { login: "octocat" }, triggering_actor: { login: "hubot" }, head_repository: { full_name: "fork/repo" },
        },
      },
      timesSmaller: 10,
    },
    {
      githubEvent: "check_run",
      delivery: { check_run: { ...checkRun, app, check_suite: checkSuite, pull_requests: pullRequests, external_id: "x".repeat(300), output: { title: "Build", text: "log".repeat(5_000) } } },
      stored: { check_run: { ...checkRun, app: keptApp, check_suite: keptCheckSuite, pull_requests: keptPullRequests } },
      timesSmaller: 5,
    },
    {
      githubEvent: "check_suite",
      delivery: { check_suite: checkSuite },
      stored: { check_suite: { ...keptCheckSuite, app: keptApp } },
      timesSmaller: 5,
    },
    {
      githubEvent: "status",
      delivery: { ...commitStatus, commit: { sha, author: account("octocat"), committer: account("octocat") }, branches: [{ name: "main", commit: { sha }, protected: true }] },
      stored: { ...commitStatus, branches: [{ name: "main" }] },
      timesSmaller: 5,
    },
  ])("stores a $githubEvent delivery without its bulk, and with every field ADE reads", async ({ githubEvent, delivery, stored, timesSmaller }) => {
    const data = sqliteD1();
    const shared = { action: "completed", repository: repository("owner/repo"), installation: { id: 123 } };
    const body = { ...shared, ...delivery, sender: account("octocat"), organization: account("owner"), enterprise: { slug: "acme" } };

    expect((await deliver(relayEnv(data), "d-1", githubEvent, body)).status).toBe(202);

    const { payload_json: payloadJson } = data.row("select payload_json from github_events") as { payload_json: string };
    // Exact, so a field that starts to grow the stored event fails here too.
    expect(JSON.parse(payloadJson)).toEqual({ ...shared, repository: keptRepository, ...stored });
    // Before December 2026 only these top-level copies and `check_run.output` were dropped.
    const { sender: _s, organization: _o, enterprise: _e, ...before } = body as Record<string, unknown>;
    if (githubEvent === "check_run") before.check_run = { ...(before.check_run as object), output: undefined };
    expect(JSON.stringify(before).length / payloadJson.length).toBeGreaterThan(timesSmaller);
  });
});

describe("a D1 reset by Cloudflare's own code update", () => {
  it("answers 503 with Retry-After, not a 500", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const data = sqliteD1();
    data.injectFault((sql) => {
      if (/github_events/.test(sql)) throw new Error("D1_ERROR: D1 DB reset because its code was updated.");
      return false;
    });
    const { ctx, pending } = context();
    const response = await worker.fetch!(await signedDelivery("d-1", "pull_request", pullOpened) as never, relayEnv(data) as never, ctx);
    await Promise.all(pending);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  });
});
