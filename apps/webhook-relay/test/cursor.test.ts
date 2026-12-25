import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest, signCursorWebhookBody, type RelayEnv } from "../src/relay";
import { sqliteD1 } from "./sqliteD1";

type StoredCursorSecret = {
  id: string;
  webhook_secret: string;
  account_id: string | null;
  registered_at: string;
  updated_at: string;
  unlinked_account_id: string | null;
  last_polled_at?: string | null;
};

type StoredCursorEvent = {
  event_id: string;
  event_type: string;
  status: string;
  agent_id: string;
  received_at: string;
  body: string;
  account_id: string | null;
  secret_id: string | null;
};

/** The relay's D1 on the real schema, with the stored rows the assertions read as properties. */
class CursorD1 {
  private readonly data = sqliteD1();

  readonly prepare = this.data.DB.prepare;
  readonly batch = this.data.DB.batch;
  readonly insert = this.data.insert;

  get secrets() {
    return this.data.stored<StoredCursorSecret>("cursor_webhook_secrets");
  }

  get events() {
    return this.data.stored<StoredCursorEvent>("cursor_events");
  }

  /** `relay_daily_counts`: each scope's count per day. */
  get dailyCounts(): ReadonlyMap<string, ReadonlyMap<string, number>> {
    const counts = new Map<string, Map<string, number>>();
    for (const { scope, day, count } of this.data.stored<{ scope: string; day: string; count: number }>("relay_daily_counts")) {
      counts.set(scope, (counts.get(scope) ?? new Map<string, number>()).set(day, count));
    }
    return counts;
  }
}

function makeEnv(): RelayEnv & { DB: CursorD1 } {
  return {
    DB: new CursorD1(),
    GITHUB_WEBHOOK_SECRET: "github-secret",
  } as unknown as RelayEnv & { DB: CursorD1 };
}

const WEBHOOK_SECRET = "cursor-cloud-webhook-secret-32chars";

function cursorPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: "statusChange",
    timestamp: new Date().toISOString(),
    id: "bc-agent-1",
    status: "FINISHED",
    target: {
      url: "https://github.com/ade/ade",
      branchName: "cursor/cloud-branch",
      prUrl: "https://github.com/ade/ade/pull/1",
    },
    summary: "Cloud agent finished",
    ...overrides,
  };
}

async function registerSecret(env: RelayEnv, secret = WEBHOOK_SECRET): Promise<Response> {
  return handleRequest(new Request("https://relay.test/cursor/register", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ secret }),
  }), env);
}

// What a real client does: register, then poll. The poll marks the secret in
// use, which is what lets it authenticate signed webhooks.
async function connectClient(env: RelayEnv, secret = WEBHOOK_SECRET): Promise<void> {
  expect((await registerSecret(env, secret)).status, "register").toBe(200);
  const poll = await handleRequest(new Request("https://relay.test/cursor/events", {
    headers: { authorization: `Bearer ${secret}` },
  }), env);
  expect(poll.status, "first poll").toBe(200);
}

async function cursorWebhookRequest(
  payload: Record<string, unknown>,
  args: { delivery?: string; secret?: string; signature?: string; contentLength?: string } = {},
): Promise<Request> {
  const body = JSON.stringify(payload);
  const signature = args.signature
    ?? await signCursorWebhookBody(args.secret ?? WEBHOOK_SECRET, body);
  return new Request("https://relay.test/cursor/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Cursor-Agent-Webhook/1.0",
      "x-webhook-event": "statusChange",
      "x-webhook-id": args.delivery ?? "delivery-1",
      "x-webhook-signature": signature,
      ...(args.contentLength ? { "content-length": args.contentLength } : {}),
    },
    body,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Cursor Cloud webhook relay", () => {
  it("registers a webhook secret that proves possession via Bearer", async () => {
    const env = makeEnv();
    const response = await registerSecret(env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({ ok: true }));
    expect(env.DB.secrets).toEqual([expect.objectContaining({
      webhook_secret: WEBHOOK_SECRET,
    })]);
  });

  it("rejects missing, short, and overlong webhook secrets", async () => {
    const env = makeEnv();
    const request = (secret: string) => handleRequest(new Request("https://relay.test/cursor/register", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret || "placeholder-secret-value-32chars!!"}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ secret }),
    }), env);

    expect((await request("")).status).toBe(400);
    expect((await request("short")).status).toBe(400);
    expect((await request("s".repeat(513))).status).toBe(400);
    expect(env.DB.secrets).toHaveLength(0);
  });

  it("rejects registration without proving the secret", async () => {
    const env = makeEnv();
    const response = await handleRequest(new Request("https://relay.test/cursor/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: WEBHOOK_SECRET }),
    }), env);
    expect(response.status).toBe(401);
    expect(env.DB.secrets).toHaveLength(0);
  });

  it("stores one valid delivery and deduplicates a redelivery", async () => {
    const env = makeEnv();
    await registerSecret(env);
    const payload = cursorPayload();

    // A registration no client has polled with cannot authenticate webhooks.
    const beforePoll = await handleRequest(await cursorWebhookRequest(payload), env);
    expect(beforePoll.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
    await connectClient(env);

    const first = await handleRequest(await cursorWebhookRequest(payload), env);
    const duplicate = await handleRequest(await cursorWebhookRequest(payload), env);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, duplicate: false, eventId: "delivery-1" });
    expect(await duplicate.json()).toEqual({ ok: true, duplicate: true, eventId: "delivery-1" });
    expect(env.DB.events).toHaveLength(1);
    expect(env.DB.events[0]).toEqual(expect.objectContaining({
      event_id: "delivery-1",
      event_type: "statusChange",
      status: "FINISHED",
      agent_id: "bc-agent-1",
      body: JSON.stringify(payload),
    }));
  });

  it("rejects a bad HMAC signature with 401", async () => {
    const env = makeEnv();
    await registerSecret(env);

    const response = await handleRequest(
      await cursorWebhookRequest(cursorPayload(), { signature: "sha256=" + "0".repeat(64) }),
      env,
    );

    expect(response.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
  });

  it("rejects a missing signature with 401", async () => {
    const env = makeEnv();
    await registerSecret(env);
    const response = await handleRequest(new Request("https://relay.test/cursor/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-id": "delivery-1" },
      body: JSON.stringify(cursorPayload()),
    }), env);
    expect(response.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
  });

  it("rejects a stale webhook timestamp", async () => {
    const env = makeEnv();
    await registerSecret(env);
    const response = await handleRequest(
      await cursorWebhookRequest(cursorPayload({
        timestamp: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
      })),
      env,
    );
    expect(response.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
  });

  it("rejects an oversized payload before storing it", async () => {
    const env = makeEnv();
    const response = await handleRequest(
      await cursorWebhookRequest(cursorPayload(), { contentLength: String(64 * 1024 + 1) }),
      env,
    );
    expect(response.status).toBe(413);
    expect(env.DB.events).toHaveLength(0);
  });

  it("caps anonymous registrations per address without spending the shared allowance", async () => {
    const env = makeEnv();
    const ip = "203.0.113.7";
    const registerFrom = (secret: string) => handleRequest(new Request("https://relay.test/cursor/register", {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      body: JSON.stringify({ secret }),
    }), env);
    for (let index = 0; index < 20; index += 1) {
      const secret = `cursor-cloud-webhook-secret-${index}-padding-32chars`;
      expect((await registerFrom(secret)).status, `registration ${index}`).toBe(200);
    }
    expect((await registerFrom("cursor-cloud-webhook-secret-over-limit-32chars")).status).toBe(429);
    // The rejected address spent no shared slot.
    const global = env.DB.dailyCounts.get("cursor-register");
    expect([...(global?.values() ?? [])]).toEqual([20]);
  });

  it("keeps the newest 500 events for one secret", async () => {
    const env = makeEnv();
    await connectClient(env);
    for (let index = 0; index < 501; index += 1) {
      const response = await handleRequest(
        await cursorWebhookRequest(cursorPayload(), { delivery: `delivery-${index}` }),
        env,
      );
      expect(response.status, `event ${index}`).toBe(200);
    }
    expect(env.DB.events).toHaveLength(500);
    expect(env.DB.events.some((event) => event.event_id === "delivery-0")).toBe(false);
    expect(env.DB.events.some((event) => event.event_id === "delivery-500")).toBe(true);
  });

  it("accepts env-configured secrets without prior registration", async () => {
    const env = makeEnv();
    (env as { CURSOR_WEBHOOK_SECRET?: string }).CURSOR_WEBHOOK_SECRET = "env-cursor-secret-value-32chars!!";
    const response = await handleRequest(
      await cursorWebhookRequest(cursorPayload(), {
        delivery: "env-delivery-1",
        secret: "env-cursor-secret-value-32chars!!",
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, duplicate: false, eventId: "env-delivery-1" });
    expect(env.DB.events).toHaveLength(1);
  });

  it("enforces read auth and pages by sequence oldest-first", async () => {
    const env = makeEnv();
    await connectClient(env);
    for (let index = 1; index <= 3; index += 1) {
      await handleRequest(
        await cursorWebhookRequest(cursorPayload({ id: `bc-agent-${index}` }), { delivery: `delivery-${index}` }),
        env,
      );
    }

    const missingAuth = await handleRequest(new Request("https://relay.test/cursor/events"), env);
    const page = await handleRequest(
      new Request("https://relay.test/cursor/events?after=seq:1&limit=2", {
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      }),
      env,
    );
    const expired = await handleRequest(
      new Request("https://relay.test/cursor/events?after=delivery-pruned&limit=1", {
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      }),
      env,
    );

    expect(missingAuth.status).toBe(401);
    expect(page.status).toBe(200);
    const body = await page.json() as {
      events: Array<{ eventId: string; cursor: string; body: string }>;
      nextCursor: string;
      cursorExpired: boolean;
    };
    expect(body.events.map((event) => event.eventId)).toEqual(["delivery-2", "delivery-3"]);
    expect(body.nextCursor).toBe("seq:3");
    expect(body.cursorExpired).toBe(false);
    expect(await expired.json()).toEqual(expect.objectContaining({
      cursorExpired: true,
      nextCursor: "seq:3",
    }));
  });

  it("gives a client whose cursor is past the newest row a new one, before the numbers pass the old one", async () => {
    const env = makeEnv();
    await connectClient(env);
    // The table was emptied and its numbers started at 1 again.
    const seed = (seq: number, eventId: string, secretId: string) => env.DB.insert("cursor_events", {
      rowid: seq, event_id: eventId, event_type: "statusChange", status: "FINISHED", agent_id: "bc", received_at: new Date().toISOString(), body: "{}", secret_id: secretId,
    });
    const read = async (after: string) => {
      const response = await handleRequest(new Request(`https://relay.test/cursor/events?after=${after}`, { headers: { authorization: `Bearer ${WEBHOOK_SECRET}` } }), env);
      const page = await response.json() as { events: Array<{ eventId: string }>; nextCursor: string };
      return { events: page.events.map((event) => event.eventId), nextCursor: page.nextCursor };
    };
    const own = env.DB.secrets[0]!.id;
    seed(50, "other-client", "other");

    const healed = await read("seq:900");
    expect(healed.events).toEqual([]);
    seed(51, "missed", own);
    expect(await read("seq:900")).toEqual({ events: ["missed"], nextCursor: "seq:51" });
    seed(901, "other-client-later", "other");
    expect(await read(healed.nextCursor)).toEqual({ events: ["missed"], nextCursor: "seq:51" });
    // A cursor in the current numbers stays as it is.
    expect(await read("seq:51")).toEqual({ events: [], nextCursor: "seq:51" });
  });

  it("drains a backlog larger than one page without skipping events", async () => {
    const env = makeEnv();
    await connectClient(env);
    for (let index = 1; index <= 3; index += 1) {
      await handleRequest(
        await cursorWebhookRequest(cursorPayload({ id: `bc-agent-${index}` }), { delivery: `delivery-${index}` }),
        env,
      );
    }

    const seen: string[] = [];
    let cursor = "seq:0";
    for (let page = 0; page < 5 && cursor; page += 1) {
      const response = await handleRequest(
        new Request(`https://relay.test/cursor/events?after=${cursor}&limit=1`, {
          headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        }),
        env,
      );
      const body = await response.json() as { events: Array<{ eventId: string }>; nextCursor: string | null };
      if (!body.events.length) break;
      seen.push(...body.events.map((event) => event.eventId));
      cursor = body.nextCursor ?? "";
    }

    expect(seen).toEqual(["delivery-1", "delivery-2", "delivery-3"]);
  });

  it("prunes Cursor events older than seven days after a write", async () => {
    const env = makeEnv();
    await connectClient(env);
    env.DB.insert("cursor_events", {
      event_id: "delivery-old",
      event_type: "statusChange",
      status: "FINISHED",
      agent_id: "bc-old",
      received_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      body: JSON.stringify(cursorPayload()),
      account_id: null,
      secret_id: env.DB.secrets[0]?.id ?? null,
    });

    await handleRequest(
      await cursorWebhookRequest(cursorPayload(), { delivery: "delivery-current" }),
      env,
    );

    expect(env.DB.events.map((event) => event.event_id)).toEqual(["delivery-current"]);
  });
});
