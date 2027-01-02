import { encodeConnectionRoute } from "../../desktop/src/shared/connectionRoute";
import { vi } from "vitest";
import { MOVE_RECEIVED_COMMAND, MOVE_SERVED_COMMAND, MOVE_STILL_HELD_COMMAND } from "../src/cloud/computerCommands";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { handleCloudRequest } from "../src/cloud/routes";
import { sealJson, userKeys } from "../src/cloud/seal";
import type { CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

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

export type FakeInstance = { id: string; status: string; type: string; metadata: Record<string, string>; resources?: Record<string, number> };
export type Call = { method: string; url: string; body: Record<string, unknown> | null; idempotencyKey: string | null };

/** The compute provider and Stripe at `fetch`. */
export function fakeNetwork() {
  const realFetch = globalThis.fetch;
  const instances = new Map<string, FakeInstance>();
  const subscriptions = new Map<string, Row>();
  /** Stripe's stored answers to idempotent POSTs: the key replays the first answer; 5xx are stored, 409 (in flight) is not. */
  const idempotent = new Map<string, { status: number; body: Row | null }>();
  /** Stripe Checkout sessions, newest last: built the way Stripe answers `POST /checkout/sessions`. */
  const checkoutSessions: Row[] = [];
  let checkoutSeq = 0;
  const calls: Call[] = [];
  /** The next matching call answers this instead, or throws it, once. */
  const once: Array<{ match: RegExp; reply: Response | Error }> = [];
  /** Runs once after the matching call has its answer, before the caller sees it. */
  const after: Array<{ match: RegExp; run: () => Promise<void> | void }> = [];
  /** A computer's shell, when a test gives it one: what each command prints (else exit 0, nothing). */
  // Both ends of a move count the same files, unless a test's shell says otherwise.
  const MOVE_COUNTS: Record<string, string> = { [MOVE_SERVED_COMMAND]: '{"entries":3,"code":0,"errors":[]}', [MOVE_STILL_HELD_COMMAND]: '{"entries":3,"code":0}', [MOVE_RECEIVED_COMMAND]: "3" };
  type Shell = (id: string, command: string) => { exit_code: number; stdout: string } | null;
  /** `brain`: what the DAEX on a computer does when a test's own shell doesn't say (`buildCloudHarness`). */
  const hooks: { exec: Shell | null; brain: Shell | null; restedAt: (id: string) => number | null } = { exec: null, brain: null, restedAt: () => null };

  const instanceJson = (instance: FakeInstance) => ({ ...instance, resources: instance.resources ?? { cpu: 2, memory: 4, disk: 4 } });
  const reply = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status });
  const missing = () => reply({ error: { code: "not_found" } }, 404);

  function answer(method: string, url: string, body: Row | null, idempotencyKey: string | null = null): Response {
    // Checkout sessions: list by customer (newest first), create with an
    // idempotency key that replays its answer, and expire open ones.
    if (method === "GET" && url.startsWith(`${STRIPE}/checkout/sessions?`)) {
      const params = new URL(url).searchParams;
      const customer = params.get("customer");
      const status = params.get("status");
      const limit = Number(params.get("limit") ?? "10");
      const rows = [...checkoutSessions].reverse()
        .filter((session) => (!customer || session.customer === customer) && (!status || session.status === status))
        .slice(0, limit)
        .map((session) => ({ ...session }));
      return reply({ data: rows });
    }
    if (method === "POST" && url === `${STRIPE}/checkout/sessions`) {
      // Stripe stores the answer under the idempotency key (a 5xx too; 409 is not stored).
      const created = {
        id: `cs_${String(checkoutSeq += 1)}`,
        object: "checkout.session",
        mode: body?.mode ?? "subscription",
        customer: body?.customer ?? null,
        client_reference_id: body?.client_reference_id ?? null,
        success_url: body?.success_url ?? null,
        cancel_url: body?.cancel_url ?? null,
        metadata: Object.fromEntries(Object.entries(body ?? {}).filter(([name]) => name.startsWith("metadata["))
          .map(([name, value]) => [name.slice("metadata[".length, -1), value])),
        line_items: {
          data: [{
            price: {
              id: body?.["line_items[0][price]"] ?? null,
            },
          }],
        },
        status: "open",
        url: `https://checkout.stripe.test/${checkoutSeq}`,
        expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
      };
      checkoutSessions.push(created);
      return reply(created);
    }
    if (method === "POST" && url.startsWith(`${STRIPE}/checkout/sessions/`) && url.endsWith("/expire")) {
      const id = decodeURIComponent(url.slice(`${STRIPE}/checkout/sessions/`.length, -"/expire".length));
      const session = checkoutSessions.find((entry) => entry.id === id);
      if (!session) return reply({ error: { message: "no such checkout session" } }, 404);
      session.status = "expired";
      session.url = null;
      return reply({ ...session });
    }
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
    const match = rest.match(/^\/instances\/([^/?]+)(?:\/([a-z-]+))?(?:\?|$)/);
    if (!match) return reply({ error: { code: "not_found" } }, 404);
    const [, id, action] = match as unknown as [string, string, string | undefined];
    const instance = instances.get(id);
    if (method === "POST" && action === "fork" && instance) {
      const made: FakeInstance = { id: "copied123456", status: "running", type: instance.type, metadata: (body?.metadata ?? {}) as Record<string, string>, resources: body?.resources as Record<string, number> };
      instances.set(made.id, made);
      return reply(instanceJson(made), 201);
    }
    if (method === "GET" && action === "events") return reply({ events: [{ type: "instance.slept", at: Math.ceil((hooks.restedAt(id) ?? Date.now()) / 60_000) * 60 }] });
    if (!instance) return missing();
    if (method === "GET" && !action) return reply(instanceJson(instance));
    if (method === "DELETE") {
      instances.delete(id);
      return reply(null, 204);
    }
    if (method === "POST" && action === "exec") return reply({ stderr: "", ...(hooks.exec?.(id, String(body?.command ?? "")) ?? hooks.brain?.(id, String(body?.command ?? "")) ?? { exit_code: 0, stdout: MOVE_COUNTS[String(body?.command)] ?? "" }) });
    if (method === "POST" && action === "signed-url") return reply({ url: `https://serve-${id}.test/?sig=secret-link`, expires_at: null });
    if (method === "POST" && action) {
      const next = ({ sleep: "sleeping", stop: "stopped", start: "running" } as Record<string, string>)[action] ?? instance.status;
      instance.status = next;
      return reply({ status: next });
    }
    return reply({});
  }

  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // A caller may hand in a `Request` whose headers the init does not repeat.
    const request = input instanceof Request ? input : null;
    const url = String(request ? request.url : input);
    if (![PROVIDER, SANDBOX, STRIPE, RESEND, CLERK].some((prefix) => url.startsWith(prefix))) return realFetch(input as RequestInfo, init);
    const method = init?.method ?? request?.method ?? "GET";
    // JSON to the provider, a form to Stripe.
    const body = typeof init?.body !== "string" ? null
      : init.body.startsWith("{") ? JSON.parse(init.body) as Row
      : Object.fromEntries(new URLSearchParams(init.body)) as Row;
    const idempotencyKey = new Headers(init?.headers ?? request?.headers).get("idempotency-key");
    calls.push({ method, url, body, idempotencyKey });
    const planned = once.findIndex((entry) => entry.match.test(`${method} ${url}`));
    // Stripe remembers the first answer for an idempotency key (errors too).
    const replayKey = method === "POST" && idempotencyKey ? idempotencyKey : null;
    if (replayKey && idempotent.has(replayKey)) {
      const stored = idempotent.get(replayKey)!;
      return new Response(stored.body === null ? null : JSON.stringify(stored.body), { status: stored.status });
    }
    let response: Response;
    if (planned !== -1) {
      const { reply: planReply } = once.splice(planned, 1)[0]!;
      if (planReply instanceof Error) throw planReply;
      response = planReply;
    } else {
      response = answer(method, url, body);
    }
    if (replayKey && (url.startsWith(STRIPE)) && response.status !== 409) {
      const storedBody = response.body === null ? null : await response.clone().json().catch(() => null) as Row | null;
      idempotent.set(replayKey, { status: response.status, body: storedBody });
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
  // Stable's live image knows the plans (`planSwitch.ts`), as after the release that brought them.
  data.insert("cloud_settings", { key: "provider_plans_ready_stable", value: "ade@1", updated_at: 0 });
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
  // The save before a delete, by a DAEX of today: everything on the computer is saved, and its report says so.
  net.hooks.brain = (id, command) => {
    if (command.includes("ade cloud prepare-stop") && command.includes("--for-delete")) return { exit_code: 0, stdout: JSON.stringify({ result: { stillRunning: 0, chatsNotUploaded: 0, timedOut: false, frozen: true } }) };
    if (!command.includes("ade cloud save-for-rest")) return null;
    const reportId = "5a".repeat(16);
    data.exec("update cloud_computers set backup_report_id = ?, backup_report_state = 'current', backup_rest_at = null where instance_id = ?", reportId, id);
    savedAll(data, id);
    return { exit_code: 0, stdout: JSON.stringify({ result: { ok: true, backups: { reportId, state: "current" } } }) };
  };
  // The provider's history shows the sleep that a computer rests from.
  net.hooks.restedAt = (id) => (data.rows("select backup_rest_at as at from cloud_computers where instance_id = ?", id)[0]?.at as number | null | undefined) ?? null;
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

/** Cross-computer cleanup needs a readable project on each copy. The seal is specific to its machine key. */
export async function seedWebLaneBackup(harness: Harness, clock: number, machineKey: string, laneId: string, branchRef: string) {
  const keys = (await userKeys(harness.env, OWNER, clock))!;
  const facts = await sealJson(keys, `ade.cloud.backup.facts.v1\0${OWNER}\0${machineKey}\0${laneId}`, {
    projectKey: "github.com/acme/web", branchRef, headSha: "1".repeat(40), baseSha: "3".repeat(40), commits: 1, files: 0,
  });
  harness.insert("cloud_lane_backups", {
    user_id: OWNER, machine_key: machineKey, lane_id: laneId, upload_id: "u", bundle_bytes: 1,
    fingerprint: "c".repeat(64), facts_sealed: facts, saved_at: clock, updated_at: clock,
  });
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
  if (overrides.backup_report_id && overrides.backup_report_state === "current") savedAll(data, String(overrides.instance_id ?? INSTANCE));
  if (botId) linkBot(data, String(overrides.instance_id ?? INSTANCE), String(botId), (botProjectOrigin as string | undefined) ?? null);
}

/** The computer's last report says that it holds everything, as a DAEX of today says it: what every delete counts on. */
export const savedAll = (data: Pick<Harness, "exec">, id = INSTANCE): void => {
  data.exec(`insert or replace into cloud_computer_saves (instance_id, user_id, report_id, all_saved, ignored_saved)
    select instance_id, user_id, backup_report_id, 1, 1 from cloud_computers where instance_id = ?`, id);
};

export function provide(data: Harness, id = INSTANCE, status = "running", metadata: Record<string, string> = {}): FakeInstance {
  const instance = { id, status, type: "default", metadata };
  data.net.instances.set(id, instance);
  return instance;
}

/** A computer's row with its bot link (`cloud_bot_computers`), as `withBotLinks` reads it: one query would pass D1's 100 columns. */
export const computer = (data: Harness, id = INSTANCE): Row => {
  const row = data.row("select * from cloud_computers where instance_id = ?", id);
  const link = data.rows("select bot_id, bot_project_origin from cloud_bot_computers where unlinked_at is null and instance_id = ?", id)[0];
  return row && { ...row, bot_id: link?.bot_id ?? null, bot_project_origin: link?.bot_project_origin ?? null };
};

export const providerCalls = (data: Harness, pattern: RegExp) => data.net.calls.filter((call) => pattern.test(`${call.method} ${call.url}`));

/** The race, written down: `run` (the other request) lands just before the first statement matching `match`. */
export function landBeforeIn(data: Harness, match: RegExp, run: () => Promise<unknown>): void {
  const db = data.env.DB;
  let armed = true;
  const hold = async () => {
    if (!armed) return;
    armed = false;
    await run();
  };
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const hit = () => (match.test(sql) ? hold() : Promise.resolve());
    return {
      ...statement,
      sql,
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      run: async () => { await hit(); return statement.run(); },
      first: async (...args: []) => { await hit(); return statement.first(...args); },
      all: async () => { await hit(); return statement.all(); },
    } as unknown as D1PreparedStatement;
  };
  data.env.DB = {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    batch: async (statements: Array<D1PreparedStatement & { sql?: string }>) => {
      if (statements.some((statement) => match.test(statement.sql ?? ""))) await hold();
      return db.batch(statements);
    },
  } as unknown as D1Database;
}

/** Saved chat revision and, for restore tests, a relay that initially serves a replacement key. */
export function savedChatConnection(kind: string, relay?: Harness) {
  const id = "50cc47e6-7c15-45e1-aac9-27c28692c32a";
  const generic = kind.startsWith("opencode-");
  const model = generic ? `opencode/daex-${id}/vendor%2Fmodel` : kind === "direct" ? "vendor/model" : "opencode/opencode-go/model-one";
  const provider = kind === "direct" ? "claude" : "opencode";
  const presetId = encodeConnectionRoute({ harness: "claude", id, revision: "r1", model });
  const consoleRoute = { openCodeSelection: { id: "api:" + id, source: "opencode-go", keyVersion: "r1" }, connectionKeyVersion: "r1" };
  const settings = generic ? { modelId: model, connectionKeyVersion: "r1" } : kind === "direct" ? { presetId } : consoleRoute;
  const row = {
    id, revision: "r2", harnesses: [provider], keyTail: "1234", headerNames: [], models: [generic ? "vendor/model" : model],
    where: { mode: "everywhere", machines: [] },
    ...(kind !== "console" ? { format: generic ? "chat" : "anthropic", baseUrl: "https://api.example.test" }
      : { openCodeConsole: true, format: "chat", baseUrl: "https://opencode.ai/inference/openai/v1" }),
  };
  if (relay) Object.assign(relay.env, {
    PUSH_RELAY_URL: "https://relay.test",
    ACTIVITY_RELAY: { fetch: async (input: RequestInfo | URL) => Response.json(
      new URL(String(input)).pathname.endsWith("/api-connections") ? { connections: [row] } : {},
    ) },
  });
  return { generic, model, provider, presetId, consoleRoute, settings, row };
}
