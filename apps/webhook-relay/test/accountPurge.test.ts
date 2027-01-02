import * as Sentry from "@sentry/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { wakeCloudComputersForTopics } from "../src/cloudEventWakes";
import { sentryOptions } from "../src/sentry";
import type * as WorkerSentry from "../src/sentry";
import { postLinearAgentAcknowledgement } from "../src/linearAgentCore";
import { handleRequest } from "../src/relay";
import { purgeDeletedAccounts } from "../src/accountPurge";
import type { RelayEnv } from "../src/shared";
import { sqliteD1 } from "./sqliteD1";

vi.mock("@sentry/cloudflare", async load => {
  const real = await load<typeof Sentry>();
  return { ...real, captureMessage: vi.fn(real.captureMessage) };
});
vi.mock("../src/sentry", async load => {
  const real = await load<typeof WorkerSentry>();
  return { sentryOptions: (env: Parameters<typeof real.sentryOptions>[0]) => ({ ...real.sentryOptions(env), cacheClient: false }) };
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/*
 * A deleted account leaves this relay (`src/accountPurge.ts`): the cross-Worker
 * contract with the account directory's list, and the rows the purge must
 * delete or clear on the real schema. Privacy: a row it misses keeps the
 * account's ID and data for good.
 */

const GONE = "user_gone";
const KEPT = "user_kept";
const AT = "2026-11-25T00:00:00.000Z";
const NOW = Date.parse(AT);
const MINUTE = 60_000;

function seed(data: ReturnType<typeof sqliteD1>, account: string): void {
  const run = data.exec;
  run("insert into custom_hooks (hook_id, account_id, token_hash, created_at, updated_at, forward_url) values (?, ?, ?, ?, ?, 'https://forward.test')", `hook-${account}`, account, `hash-${account}`, AT, AT);
  run("insert into custom_hook_events (event_id, hook_id, account_id, method, headers_json, body, received_at) values (?, ?, ?, 'POST', '{}', 'body', ?)", `hev-${account}`, `hook-${account}`, account, AT);
  run("insert into github_events (project_id, event_id, github_event, summary, payload_json, received_at, account_id) values ('p', ?, 'push', 's', '{}', ?, ?)", `gh-${account}`, AT, account);
  run("insert into github_app_repositories (repository_key, repository_full_name, owner, name, last_seen_at, source_event, account_id) values (?, ?, 'o', 'n', ?, 'installation', ?)", `repo-${account}`, `o/${account}`, AT, account);
  run("insert into github_app_repositories (repository_key, repository_full_name, owner, name, last_seen_at, source_event, unlinked_account_id) values (?, ?, 'o', 'n', ?, 'installation', ?)", `old-repo-${account}`, `o/old-${account}`, AT, account);
  run("insert into linear_events (org_id, event_id, event_type, action, received_at, body, routed_account_id) values ('org', ?, 'Issue', 'create', ?, 'body', ?)", `lin-${account}`, AT, account);
  run("insert into linear_organizations (org_id, webhook_secret, registered_at, updated_at, account_id) values (?, 's', ?, ?, ?)", `org-${account}`, AT, AT, account);
  run("insert into linear_agent_members (org_id, linear_user_id, account_id, display_name, registered_at, last_seen_at) values ('org', ?, ?, 'Name', ?, ?)", `lu-${account}`, account, AT, AT);
  run("insert into linear_agent_sessions (session_id, org_id, routed_account_id, created_at, updated_at) values (?, 'org', ?, ?, ?)", `ses-${account}`, account, AT, AT);
  run("insert into linear_agent_installs (org_id, app_user_id, installed_by_account_id, fallback_mode, runner_account_id, installed_at, updated_at) values (?, 'app', ?, 'runner', ?, ?, ?)", `inst-${account}`, account, account, AT, AT);
  run("insert into cursor_events (event_id, event_type, status, agent_id, received_at, body, account_id) values (?, 'statusChange', 'done', 'a', ?, 'body', ?)", `cur-${account}`, AT, account);
  run("insert into cursor_webhook_secrets (id, webhook_secret, account_id, registered_at, updated_at) values (?, 's', ?, ?, ?)", `sec-${account}`, account, AT, AT);
}

/** Every row anywhere that still names `account`, as `table.column`. */
function mentions(data: ReturnType<typeof sqliteD1>, account: string): string[] {
  const tables = data.rows("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'") as Array<{ name: string }>;
  return tables.flatMap(({ name }) => data.rows(`select * from "${name}"`).flatMap((row) => Object.entries(row).filter(([, value]) => value === account).map(([column]) => `${name}.${column}`)));
}

function directory(answer: () => Response, seen: Array<string | null>) {
  return {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://account-directory.internal/cloud/internal/deleted-accounts");
      seen.push(new Headers(init?.headers).get("x-ade-event-wake-secret"));
      return answer();
    }) as typeof fetch,
  };
}

describe("deleted account purge", () => {
  it("deletes or clears every row of each listed account, keeps shared rows and other accounts, and skips the dev directory that refuses", async () => {
    const data = sqliteD1();
    seed(data, KEPT);
    seed(data, GONE);
    const secrets: Array<string | null> = [];
    const env = {
      DB: data.DB,
      CLOUD_EVENT_WAKE_SECRET: "wake-secret",
      ACCOUNT_DIRECTORY_PRODUCTION: directory(() => Response.json({ accounts: [{ userId: GONE, deletedAt: NOW }] }), secrets),
      ACCOUNT_DIRECTORY: directory(() => new Response("{}", { status: 503 }), secrets),
    } as unknown as RelayEnv;
    const keptBefore = mentions(data, KEPT);

    expect(await purgeDeletedAccounts(env, NOW + MINUTE)).toBe(1);
    // Safe to repeat: the run after the directory's next repeat purges again and finds nothing more.
    expect(await purgeDeletedAccounts(env, NOW + 20 * MINUTE)).toBe(1);

    expect(secrets).toEqual(["wake-secret", "wake-secret", "wake-secret", "wake-secret"]);
    // Only the purge record names the account, until it goes 25 hours after the last purge.
    expect(mentions(data, GONE)).toEqual(["deleted_account_purges.account_id"]);
    expect(mentions(data, KEPT)).toEqual(keptBefore);
    // Clients page by row number: the next event must not get the number of a purged one.
    for (const table of ["github_events", "linear_events", "cursor_events"]) {
      expect(data.rows(`select rowid as seq, event_id from ${table} order by rowid`), table)
        .toEqual([{ seq: 1, event_id: expect.stringContaining(KEPT) }, { seq: 3, event_id: "purged:2" }]);
    }
    // Shared rows stay without the account: another account can link the repository or workspace again.
    expect(data.rows(`select repository_key from github_app_repositories where repository_key like '%${GONE}' order by repository_key`))
      .toEqual([{ repository_key: `old-repo-${GONE}` }, { repository_key: `repo-${GONE}` }]);
    expect(data.rows(`select org_id from linear_organizations where org_id = 'org-${GONE}'`)).toEqual([{ org_id: `org-${GONE}` }]);
    expect(data.rows(`select session_id from linear_agent_sessions where session_id = 'ses-${GONE}'`)).toEqual([{ session_id: `ses-${GONE}` }]);
    expect(data.rows(`select org_id from linear_agent_installs where org_id = 'inst-${GONE}'`)).toEqual([{ org_id: `inst-${GONE}` }]);
  });

  it("asks no directory without the shared secret, purges only near the directory's repeats, and throws when the production directory refuses", async () => {
    const data = sqliteD1();
    seed(data, GONE);
    let answer = () => Response.json({ accounts: [{ userId: GONE, deletedAt: NOW }] }) as Response;
    const secrets: Array<string | null> = [];
    const env = {
      DB: data.DB,
      ACCOUNT_DIRECTORY_PRODUCTION: directory(() => answer(), secrets),
    } as unknown as RelayEnv;
    const before = mentions(data, GONE);

    // No shared secret: no directory is asked, and nothing is purged.
    expect(await purgeDeletedAccounts(env, NOW + MINUTE)).toBe(0);
    expect(secrets).toEqual([]);
    expect(mentions(data, GONE)).toEqual(before);
    (env as RelayEnv & { CLOUD_EVENT_WAKE_SECRET?: string }).CLOUD_EVENT_WAKE_SECRET = "wake-secret";

    expect(await purgeDeletedAccounts(env, NOW + MINUTE)).toBe(1);
    expect(mentions(data, GONE)).toEqual(["deleted_account_purges.account_id"]);
    // Purged since the last repeat: not due again until the next one.
    expect(await purgeDeletedAccounts(env, NOW + 10 * MINUTE)).toBe(0);
    expect(await purgeDeletedAccounts(env, NOW + 20 * MINUTE)).toBe(1);
    expect(await purgeDeletedAccounts(env, NOW + 55 * MINUTE)).toBe(0);
    // An outage missed the repeat at 75 minutes: the next run after it still purges.
    expect(await purgeDeletedAccounts(env, NOW + 4 * 60 * MINUTE)).toBe(1);

    // More due accounts than one run takes: the ones skipped go first on the next run.
    const many = Array.from({ length: 41 }, (_, n) => ({ userId: `user_many_${n}`, deletedAt: NOW }));
    answer = () => Response.json({ accounts: many });
    expect(await purgeDeletedAccounts(env, NOW + 2 * MINUTE)).toBe(40);
    expect(await purgeDeletedAccounts(env, NOW + 3 * MINUTE)).toBe(1);
    expect(await purgeDeletedAccounts(env, NOW + 4 * MINUTE)).toBe(0);

    // The account has left the list: its purge record goes 25 hours after its last purge.
    answer = () => Response.json({ accounts: [] });
    expect(await purgeDeletedAccounts(env, NOW + 30 * 60 * MINUTE)).toBe(0);
    expect(mentions(data, GONE)).toEqual([]);

    answer = () => new Response("{}", { status: 503 });
    await expect(purgeDeletedAccounts(env, NOW + 80 * MINUTE)).rejects.toThrow("deleted_accounts_list_failed");
  });
});

it("isolates production purge and wake failures from dev, recovered waits, and already reported drops", async () => {
  let attachments = 0;
  const events: Array<{ message: string; tags: Record<string, string>; fingerprint: string[] }> = [];
  vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
    const raw = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array);
    const parts = raw.trim().split("\n");
    for (let i = 1; i < parts.length; i += 2) {
      const { type } = JSON.parse(parts[i]!);
      if (type === "attachment") attachments++;
      if (type === "event") events.push(JSON.parse(parts[i + 1]!));
    }
    return Response.json({});
  });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), props: {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const data = sqliteD1();
  const env = {
    DB: data.DB, SENTRY_ENVIRONMENT: "production", SENTRY_RELEASE: "test", SENTRY_DSN: "https://key@ingest.example/1",
    CLOUD_EVENT_WAKE_SECRET: "private-secret",
    ACCOUNT_DIRECTORY: { fetch: async () => new Response(null, { status: 503 }) },
    ACCOUNT_DIRECTORY_PRODUCTION: { fetch: async () => new Response(null, { status: 404 }) },
  };
  const now = new Date().toISOString();
  data.exec("insert into custom_hooks (hook_id,account_id,token_hash,created_at,updated_at,forward_url,forward_secret) values (?,?,?,?,?,?,?)",
    "private-hook", "private-user", "hash", now, now, "https://ade-account-directory-production.arulsharma1028.workers.dev/cloud/automations/r/deliveries/private-user", "private-key");
  data.exec("insert into custom_hook_events (event_id,hook_id,account_id,method,headers_json,body,received_at) values (?,?,?,'POST','{}','private-content',?)",
    "private-event", "private-hook", "private-user", now);
  const cron = async () => worker.scheduled!({ scheduledTime: Date.now(), cron: "17,47 * * * *" } as ScheduledEvent, env as never, ctx);
  await cron();
  env.ACCOUNT_DIRECTORY_PRODUCTION.fetch = async () => new Response(null, { status: 413 });
  await cron();
  expect(data.rows("select event_id from custom_hook_events")).toEqual([]);
  env.ACCOUNT_DIRECTORY_PRODUCTION.fetch = async () => Response.json({ accounts: [{ userId: "private-user", deletedAt: Date.now() - MINUTE }] });
  data.injectFault(sql => sql.includes("insert into deleted_account_purges"));
  await cron();
  expect(data.rows("select account_id from deleted_account_purges")).toEqual([]);
  data.injectFault(null);
  await cron();
  expect(data.rows("select account_id from deleted_account_purges")).toHaveLength(1);
  const wrapped = Sentry.withSentry(sentryOptions, {
    async fetch(_request: Request, _env: typeof env, _ctx: ExecutionContext) {
      const scope = Sentry.getCurrentScope();
      scope.setUser({ id: "ambient-user" });
      scope.addAttachment({ filename: "ambient-file", data: "ambient-content" });
      const relay = env as unknown as RelayEnv;
      env.ACCOUNT_DIRECTORY_PRODUCTION.fetch = async () => new Response(null, { status: 404 });
      for (const suffix of ["one", "two"]) await wakeCloudComputersForTopics(relay, ["github-repo:private-" + suffix]);
      const github = new Request("https://relay.test/projects/private-repo/github/webhook", { method: "POST" });
      expect((await handleRequest(github, relay)).status).toBe(503);
      const ack = { sessionId: "private-session", content: { body: "private-content" } };
      await postLinearAgentAcknowledgement(relay, "no-install", ack);
      await postLinearAgentAcknowledgement({ ...relay, LINEAR_AGENT_TOKEN_KEY: "invalid" }, "private-install", ack);
      vi.useFakeTimers();
      try {
        for (const recover of [true, false]) {
          let calls = 0;
          env.ACCOUNT_DIRECTORY_PRODUCTION.fetch = async () => {
            calls++;
            if (recover && calls === 2) return Response.json({ subscribed: true, woken: 1 });
            return new Response(null, { status: 503, headers: { "retry-after": "5" } });
          };
          const task = wakeCloudComputersForTopics(relay, [{ topic: "github-repo:private-" + recover, facts: { type: "github.pr_merged", number: 1 } }]);
          await vi.advanceTimersByTimeAsync(30_000);
          await task;
          expect(calls).toBe(recover ? 2 : 3);
        }
      } finally { vi.useRealTimers(); }
      return new Response("ok");
    },
  });
  await (await wrapped.fetch!(new Request("https://relay.test/private-repo"), env, ctx)).text();
  for (const p of pending) await p;
  expect(attachments).toBe(0);
  expect(JSON.stringify(events)).not.toContain("ambient-");
  expect(events.filter(e => e.message === "hook_forward_dropped")).toHaveLength(1);
  const added = events.filter(e => e.message.startsWith("webhook_relay."));
  expect(added.map(e => [e.tags.operation, e.tags.stage, e.tags.reason, e.tags.retry]).sort()).toEqual([
    ["account_purge", "cleanup", "database", "next_tick"],
    ["account_purge", "list", "access_refused", "next_tick"],
    ["cloud_event_wake", "deliver", "access_refused", "none"],
    ["cloud_event_wake", "deliver", "unavailable", "exhausted"],
    ["github", "configure", "unconfigured", "none"],
    ["linear_agent", "configure", "invalid_config", "none"],
  ]);
  for (const e of added) expect(e.fingerprint).toEqual([e.message]);
  expect(JSON.stringify(added)).not.toContain("private-");

  vi.mocked(Sentry.captureMessage).mockImplementationOnce(() => { throw new Error("SDK offline"); });
  env.ACCOUNT_DIRECTORY_PRODUCTION.fetch = async () => new Response(null, { status: 503 });
  await expect(purgeDeletedAccounts(env as unknown as RelayEnv)).rejects.toThrow("deleted_accounts_list_failed");
  await cron();
  expect(Sentry.captureMessage).toHaveBeenCalledWith("account_purge:list:unconfigured:next_tick", "warning");
});
