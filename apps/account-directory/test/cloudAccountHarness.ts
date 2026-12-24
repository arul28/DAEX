import { vi } from "vitest";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { handleCloudRequest } from "../src/cloud/routes";
import type { CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, OAUTH_CLIENT_ID } from "./jwks";
import { openMigratedMemoryDb } from "./sqliteD1";

export const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const OWNER = "user_owner";
export const OTHER = "user_other";
export const NEWCOMER = "user_newcomer";
export const INSTANCE = "abcde12345";
export const SECOND = "fghij67890";
export const WEBHOOK_SECRET = "whsec_cloud_test";
export const PROVIDER = "https://api.agent37.com/v1";
export const SANDBOX = "https://sandbox.agent37.app/v1";
export const STRIPE = "https://api.stripe.com/v1";
export const RESEND = "https://api.resend.com";
export const CLERK = "https://api.clerk.com/v1";

export type Row = Record<string, unknown>;

/** D1 over node:sqlite with every migration applied; a batch is one transaction, as on D1. */
export function sqliteD1() {
  const db = openMigratedMemoryDb();
  let fault: ((sql: string, params: unknown[]) => boolean) | null = null;
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    run: async () => {
      if (fault?.(sql, params)) throw new Error("D1_ERROR: injected");
      return { success: true, meta: { changes: Number(db.prepare(sql).run(...params).changes) } };
    },
    first: async <T>() => {
      if (fault?.(sql, params)) throw new Error("D1_ERROR: injected");
      return (db.prepare(sql).get(...params) ?? null) as T | null;
    },
    all: async <T>() => {
      if (fault?.(sql, params)) throw new Error("D1_ERROR: injected");
      return { success: true, results: db.prepare(sql).all(...params) as T[] };
    },
    apply: () => {
      if (fault?.(sql, params)) throw new Error("D1_ERROR: injected");
      // As in D1, a read in a batch answers its rows.
      if (/^\s*select\b/i.test(sql)) return { success: true, results: db.prepare(sql).all(...params), meta: { changes: 0 } };
      // So does a write with `returning`, one row for each row it changed.
      if (/\breturning\b/i.test(sql)) {
        const results = db.prepare(sql).all(...params);
        return { success: true, results, meta: { changes: results.length } };
      }
      return { success: true, meta: { changes: Number(db.prepare(sql).run(...params).changes) } };
    },
  });
  const DB = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      db.exec("begin");
      try {
        const results = statements.map((entry) => entry.apply());
        db.exec("commit");
        return results;
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    },
  } as unknown as D1Database;
  return {
    DB,
    injectFault: (next: typeof fault) => { fault = next; },
    insert: (table: string, row: Row) => {
      const keys = Object.keys(row);
      db.prepare(`insert into ${table} (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`).run(...keys.map((key) => row[key]));
    },
    row: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as Row,
    rows: (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params),
    exec: (sql: string, ...params: unknown[]) => { db.prepare(sql).run(...params); },
  };
}

export type FakeInstance = { id: string; status: string; type: string; metadata: Record<string, string>; resources?: Record<string, number> };
export type Call = { method: string; url: string; body: Record<string, unknown> | null; idempotencyKey: string | null };

/** The compute provider and Stripe at `fetch`. */
export function fakeNetwork() {
  const realFetch = globalThis.fetch;
  const instances = new Map<string, FakeInstance>();
  const subscriptions = new Map<string, Row>();
  const calls: Call[] = [];
  /** The next matching call answers this instead, or throws it, once. */
  const once: Array<{ match: RegExp; reply: Response | Error }> = [];
  /** Runs once after the matching call has its answer, before the caller sees it. */
  const after: Array<{ match: RegExp; run: () => Promise<void> | void }> = [];
  /** A computer's shell, when a test gives it one: what each command prints (else exit 0, nothing). */
  const hooks: { exec: ((id: string, command: string) => { exit_code: number; stdout: string } | null) | null } = { exec: null };

  const instanceJson = (instance: FakeInstance) => ({ ...instance, resources: instance.resources ?? { cpu: 2, memory: 4, disk: 4 } });
  const reply = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
  const missing = () => reply({ error: { code: "not_found" } }, 404);

  function answer(method: string, url: string, body: Row | null): Response {
    // A customer's subscriptions, newest first (the fake keeps them in the order set: last set is newest).
    if (method === "GET" && url.startsWith(`${STRIPE}/subscriptions?`)) {
      const customer = new URL(url).searchParams.get("customer");
      return reply({ data: [...subscriptions].reverse().filter(([, row]) => row.customer === customer).map(([id, row]) => ({ id, ...row })) });
    }
    if (url.startsWith(`${STRIPE}/subscriptions/`)) {
      const id = decodeURIComponent(url.slice(`${STRIPE}/subscriptions/`.length).split("?")[0]!);
      const subscription = subscriptions.get(id);
      // A cancel ends it, as Stripe does.
      if (subscription && method === "DELETE") subscriptions.set(id, { ...subscription, status: "canceled" });
      return subscription ? reply({ id, ...subscription }) : reply({ error: { message: "no such subscription" } }, 404);
    }
    // A plan switch moves the item's price, as Stripe does, and answers with the item.
    const item = method === "POST" ? url.match(/\/subscription_items\/([^/?]+)$/) : null;
    if (item) {
      const id = decodeURIComponent(item[1]!);
      for (const subscription of subscriptions.values()) {
        const found = ((subscription.items as { data?: Row[] } | undefined)?.data ?? []).find((entry) => entry.id === id);
        if (found) {
          found.price = { id: body?.price };
          return reply({ id, price: { id: body?.price } });
        }
      }
      return reply({ error: { message: "no such item" } }, 404);
    }
    // A new item joins its subscription, as Stripe does.
    if (method === "POST" && url === `${STRIPE}/subscription_items`) {
      const subscription = subscriptions.get(String(body?.subscription));
      if (!subscription) return reply({ error: { message: "no such subscription" } }, 404);
      const items = ((subscription.items ??= { data: [] }) as { data: Row[] }).data;
      const added = { id: `si_new${items.length}`, price: { id: body?.price } };
      items.push(added);
      return reply(added);
    }
    if (url.startsWith(STRIPE)) return reply({});
    if (url.startsWith(RESEND)) return reply({ id: "email_1" });
    // The one-time sign-in ticket the device approval mints for a user.
    if (url.startsWith(`${CLERK}/sign_in_tokens`)) return reply({ url: `https://clerk.test/v1/tickets/accept?ticket=t_${String(body?.user_id)}` });
    const rest = url.replace(PROVIDER, "").replace(SANDBOX, "");
    if (method === "GET" && rest === "/instances") return reply({ data: [...instances.values()].map(instanceJson) });
    if (method === "GET" && rest.startsWith("/usage")) return reply({ instances: [] });
    if (method === "GET" && rest === "/billing") return reply({ balance_usd: 100, instance_limit: 100, auto_top_up: { enabled: true } });
    if (method === "POST" && rest === "/instances") {
      // A second computer made while the first is still there (a Retry that kept its used computer) gets its own id.
      const made: FakeInstance = { id: instances.has("madenew12345") ? "madenew67890" : "madenew12345", status: "running", type: "default", metadata: (body?.metadata ?? {}) as Record<string, string>, resources: body?.resources as Record<string, number> };
      instances.set(made.id, made);
      return reply(instanceJson(made), 201);
    }
    const match = rest.match(/^\/instances\/([^/]+)(?:\/([a-z-]+))?$/);
    if (!match) return reply({ error: { code: "not_found" } }, 404);
    const [, id, action] = match as unknown as [string, string, string | undefined];
    const instance = instances.get(id);
    if (method === "POST" && action === "fork" && instance) {
      const made: FakeInstance = { id: "copied123456", status: "running", type: instance.type, metadata: (body?.metadata ?? {}) as Record<string, string>, resources: body?.resources as Record<string, number> };
      instances.set(made.id, made);
      return reply(instanceJson(made), 201);
    }
    if (method === "GET" && action === "events") return reply({ events: [] });
    if (!instance) return missing();
    if (method === "GET" && !action) return reply(instanceJson(instance));
    if (method === "DELETE") {
      instances.delete(id);
      return reply(null, 204);
    }
    if (method === "POST" && action === "exec") return reply({ stderr: "", ...(hooks.exec?.(id, String(body?.command ?? "")) ?? { exit_code: 0, stdout: "" }) });
    if (method === "POST" && action === "signed-url") return reply({ url: `https://serve-${id}.test/?sig=secret-link`, expires_at: null });
    if (method === "POST" && action) {
      const next = ({ sleep: "sleeping", stop: "stopped", start: "running" } as Record<string, string>)[action] ?? instance.status;
      instance.status = next;
      return reply({ status: next });
    }
    return reply({});
  }

  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (![PROVIDER, SANDBOX, STRIPE, RESEND, CLERK].some((prefix) => url.startsWith(prefix))) return realFetch(input as RequestInfo, init);
    const method = init?.method ?? "GET";
    // JSON to the provider, a form to Stripe.
    const body = typeof init?.body !== "string" ? null
      : init.body.startsWith("{") ? JSON.parse(init.body) as Row
      : Object.fromEntries(new URLSearchParams(init.body)) as Row;
    calls.push({ method, url, body, idempotencyKey: new Headers(init?.headers).get("idempotency-key") });
    const planned = once.findIndex((entry) => entry.match.test(`${method} ${url}`));
    let response: Response;
    if (planned !== -1) {
      const { reply: planReply } = once.splice(planned, 1)[0]!;
      if (planReply instanceof Error) throw planReply;
      response = planReply;
    } else {
      response = answer(method, url, body);
    }
    const hook = after.findIndex((entry) => entry.match.test(`${method} ${url}`));
    if (hook !== -1) await after.splice(hook, 1)[0]!.run();
    return response;
  };
  return { instances, subscriptions, calls, once, after, hooks, fetchStub, reply };
}

export type Harness = ReturnType<typeof sqliteD1> & {
  env: CloudEnv;
  net: ReturnType<typeof fakeNetwork>;
  /** What reached the push relay over the `ACTIVITY_RELAY` binding. */
  relayCalls: Array<{ method: string; url: string; directoryAuth: string | null }>;
  send: (caller: string, method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
  tick: () => Promise<void>;
};

export function buildCloudHarness(options: {
  getToken: (caller: string) => string | undefined;
  getClock: () => number;
}): Harness {
  const data = sqliteD1();
  const net = fakeNetwork();
  vi.stubGlobal("fetch", net.fetchStub);
  const env = {
    DB: data.DB,
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_ISSUER: ISSUER,
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    AGENT37_API_KEY: "provider-key",
    STRIPE_SECRET_KEY: "stripe-key",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PLAN_PRICE_ID: "price_plan",
    STRIPE_EXTRA_PRICE_ID: "price_extra",
  } as CloudEnv;
  return {
    ...data,
    env,
    net,
    relayCalls: [],
    send: (caller, method, url, body, headers = {}) => handleCloudRequest(new Request(`https://directory.test${url}`, {
      method,
      headers: { authorization: `Bearer ${options.getToken(caller)}`, "content-type": "application/json", ...headers },
      ...(method === "GET" || method === "HEAD" ? {} : { body: JSON.stringify(body ?? {}) }),
    }), env),
    tick: () => runCloudMinuteCron(env, { now: options.getClock() }),
  };
}

export function seedAccount(data: Harness, userId: string, overrides: Row = {}): void {
  data.insert("cloud_accounts", {
    user_id: userId,
    plan: "free",
    included_milli: 100_000,
    period_start: NOW - 8 * DAY,
    period_end: NOW + 22 * DAY,
    created_at: NOW - 60 * DAY,
    updated_at: NOW - 60 * DAY,
    ...overrides,
  });
}

/** A computer's bot link (`cloud_bot_computers`), as a bot launch's reservation or a backfill writes it. */
export function linkBot(data: Harness, instanceId: string, botId: string, projectOrigin: string | null = null): void {
  data.exec(`
    insert into cloud_bot_computers (instance_id, user_id, bot_id, bot_project_origin, created_at)
    select instance_id, user_id, ?, ?, ? from cloud_computers where instance_id = ?
    on conflict (instance_id) do update set bot_id = excluded.bot_id
  `, botId, projectOrigin, NOW, instanceId);
}

export function seedComputer(data: Harness, { bot_id: botId, bot_project_origin: botProjectOrigin, ...overrides }: Row = {}): void {
  data.insert("cloud_computers", {
    instance_id: INSTANCE,
    user_id: OWNER,
    type: "default",
    cpu: 2,
    memory_gb: 4,
    disk_gb: 4,
    multiplier_milli: 1000,
    status: "running",
    status_changed_at: NOW,
    awake_since: NOW,
    last_awake_at: NOW,
    created_at: NOW - 40 * DAY,
    ...overrides,
  });
  if (botId) linkBot(data, String(overrides.instance_id ?? INSTANCE), String(botId), (botProjectOrigin as string | undefined) ?? null);
}

export function provide(data: Harness, id = INSTANCE, status = "running", metadata: Record<string, string> = {}): FakeInstance {
  const instance = { id, status, type: "default", metadata };
  data.net.instances.set(id, instance);
  return instance;
}

/** A computer's row with its bot link (`cloud_bot_computers`), as `withBotLinks` reads it: one query would pass D1's 100 columns. */
export const computer = (data: Harness, id = INSTANCE): Row => {
  const row = data.row("select * from cloud_computers where instance_id = ?", id);
  const link = data.rows("select bot_id, bot_project_origin from cloud_bot_computers where instance_id = ?", id)[0];
  return row && { ...row, bot_id: link?.bot_id ?? null, bot_project_origin: link?.bot_project_origin ?? null };
};

export const providerCalls = (data: Harness, pattern: RegExp) => data.net.calls.filter((call) => pattern.test(`${call.method} ${call.url}`));
