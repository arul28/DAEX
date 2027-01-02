import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest, signLinearWebhookBody, type RelayEnv } from "../src/relay";
import { sqliteD1 } from "./sqliteD1";

type StoredLinearOrganization = {
  org_id: string;
  webhook_secret: string;
  registered_at: string;
  updated_at: string;
};

type StoredLinearEvent = {
  org_id: string;
  event_id: string;
  event_type: string;
  action: string;
  received_at: string;
  body: string;
};

/** The relay's D1 on the real schema, with the stored rows the assertions read as properties. */
class LinearD1 {
  private readonly data = sqliteD1();

  readonly prepare = this.data.DB.prepare;
  readonly batch = this.data.DB.batch;
  readonly insert = this.data.insert;

  get organizations() {
    return this.data.stored<StoredLinearOrganization>("linear_organizations");
  }

  get events() {
    return this.data.stored<StoredLinearEvent>("linear_events");
  }
}

function makeEnv(): RelayEnv & { DB: LinearD1 } {
  return {
    DB: new LinearD1(),
    GITHUB_WEBHOOK_SECRET: "github-secret",
    LINEAR_API_BASE_URL: "https://linear.test/graphql",
  } as unknown as RelayEnv & { DB: LinearD1 };
}

function stubLinearViewer(tokens: Record<string, string>, options: { webhookAuthority?: boolean } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://linear.test/graphql");
    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization") ?? "";
    const organizationId = tokens[authorization];
    if (!organizationId) {
      return new Response(JSON.stringify({ errors: [{ message: "Authentication required" }] }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    const query = String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
    if (query.includes("webhooks(")) {
      if (options.webhookAuthority === false) {
        return new Response(JSON.stringify({ errors: [{ message: "admin scope required" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { webhooks: { nodes: [] } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: { viewer: { organization: { id: organizationId } } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function registerOrganization(
  env: RelayEnv,
  args: { token?: string; secret?: string } = {},
): Promise<Response> {
  return handleRequest(new Request("https://relay.test/linear/orgs/register", {
    method: "POST",
    headers: {
      authorization: args.token ?? "lin_api_register",
      "content-type": "application/json",
    },
    body: JSON.stringify({ secret: args.secret ?? "linear-webhook-secret" }),
  }), env);
}

function linearPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "update",
    type: "Issue",
    organizationId: "org-1",
    webhookTimestamp: Date.now(),
    webhookId: "webhook-1",
    data: { id: "issue-1", identifier: "ADE-1", title: "Linear relay" },
    updatedFrom: { title: "Old title" },
    ...overrides,
  };
}

async function linearWebhookRequest(
  payload: Record<string, unknown>,
  args: { delivery?: string; secret?: string; signature?: string; contentLength?: string } = {},
): Promise<Request> {
  const body = JSON.stringify(payload);
  return new Request("https://relay.test/linear/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-delivery": args.delivery ?? "delivery-1",
      "linear-event": String(payload.type ?? "Issue"),
      "linear-signature": args.signature ?? await signLinearWebhookBody(args.secret ?? "linear-webhook-secret", body),
      ...(args.contentLength ? { "content-length": args.contentLength } : {}),
    },
    body,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Linear webhook relay", () => {
  it("registers the viewer organization and forwards API-key authorization unchanged", async () => {
    const env = makeEnv();
    const fetchMock = stubLinearViewer({ lin_api_register_ok: "org-1" });

    const response = await registerOrganization(env, { token: "lin_api_register_ok" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ organizationId: "org-1" });
    expect(env.DB.organizations).toEqual([expect.objectContaining({
      org_id: "org-1",
      webhook_secret: "linear-webhook-secret",
    })]);
    // Registration performs two probes: viewer org + webhook authority.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects an events read from a member token without webhook authority", async () => {
    const env = makeEnv();
    stubLinearViewer({ "Bearer lin_oauth_member": "org-1" }, { webhookAuthority: false });
    const response = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events", {
        headers: { authorization: "Bearer lin_oauth_member" },
      }),
      env,
    );
    expect(response.status).toBe(403);
  });

  it("rejects registration from a token without webhook authority", async () => {
    const env = makeEnv();
    stubLinearViewer({ "lin_api_member": "org-1" }, { webhookAuthority: false });
    const response = await registerOrganization(env, { token: "lin_api_member" });
    expect(response.status).toBe(403);
    expect(env.DB.organizations).toHaveLength(0);
  });

  it("rejects a bad Linear token during registration", async () => {
    const env = makeEnv();
    stubLinearViewer({});

    const response = await registerOrganization(env, { token: "lin_api_bad_register" });

    expect(response.status).toBe(401);
    expect(env.DB.organizations).toHaveLength(0);
  });

  it("rejects missing and overlong webhook secrets", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_register_secret_validation: "org-1" });
    const request = (secret: string) => handleRequest(new Request("https://relay.test/linear/orgs/register", {
      method: "POST",
      headers: {
        authorization: "lin_api_register_secret_validation",
        "content-type": "application/json",
      },
      body: JSON.stringify({ secret }),
    }), env);

    const missing = await request("");
    const overlong = await request("s".repeat(513));

    expect(missing.status).toBe(400);
    expect(overlong.status).toBe(400);
    expect(env.DB.organizations).toHaveLength(0);
  });

  it("stores one valid delivery and deduplicates a redelivery", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_ingest_dedup: "org-1" });
    await registerOrganization(env, { token: "lin_api_ingest_dedup" });
    const payload = linearPayload();

    const first = await handleRequest(await linearWebhookRequest(payload), env);
    const duplicate = await handleRequest(await linearWebhookRequest(payload), env);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, duplicate: false, eventId: "delivery-1" });
    expect(await duplicate.json()).toEqual({ ok: true, duplicate: true, eventId: "delivery-1" });
    expect(env.DB.events).toHaveLength(1);
    expect(env.DB.events[0]).toEqual(expect.objectContaining({
      org_id: "org-1",
      event_id: "delivery-1",
      event_type: "Issue",
      action: "update",
      body: JSON.stringify(payload),
    }));
  });

  it("rejects a bad signature", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_ingest_bad_sig: "org-1" });
    await registerOrganization(env, { token: "lin_api_ingest_bad_sig" });

    const response = await handleRequest(
      await linearWebhookRequest(linearPayload(), { signature: "0".repeat(64) }),
      env,
    );

    expect(response.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
  });

  it("rejects a stale webhook timestamp", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_ingest_stale: "org-1" });
    await registerOrganization(env, { token: "lin_api_ingest_stale" });

    const response = await handleRequest(
      await linearWebhookRequest(linearPayload({ webhookTimestamp: Date.now() - 60_001 })),
      env,
    );

    expect(response.status).toBe(401);
    expect(env.DB.events).toHaveLength(0);
  });

  it("answers an unregistered organization as it answers a bad signature, and stores nothing", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_probe: "org-1" });
    await registerOrganization(env, { token: "lin_api_probe" });

    const unregistered = await handleRequest(
      await linearWebhookRequest(linearPayload({ organizationId: "org-unregistered" })),
      env,
    );
    const badSignature = await handleRequest(
      await linearWebhookRequest(linearPayload(), { secret: "wrong-secret" }),
      env,
    );

    // The same answer either way, so a caller cannot probe which
    // organizations are registered.
    expect(unregistered.status).toBe(401);
    expect(badSignature.status).toBe(unregistered.status);
    expect(await badSignature.json()).toEqual(await unregistered.json());
    expect(env.DB.events).toHaveLength(0);
  });

  it("rejects an oversized payload before storing it", async () => {
    const env = makeEnv();

    const response = await handleRequest(
      await linearWebhookRequest(linearPayload(), { contentLength: String(1024 * 1024 + 1) }),
      env,
    );

    expect(response.status).toBe(413);
    expect(env.DB.events).toHaveLength(0);
  });

  it("enforces read auth, rejects a token from another organization, and pages by sequence", async () => {
    const env = makeEnv();
    const fetchMock = stubLinearViewer({
      "Bearer lin_oauth_read_org_1": "org-1",
      "Bearer lin_oauth_read_org_2": "org-2",
    });
    await registerOrganization(env, { token: "Bearer lin_oauth_read_org_1" });
    for (let index = 1; index <= 3; index += 1) {
      await handleRequest(
        await linearWebhookRequest(linearPayload({ data: { id: `issue-${index}` } }), { delivery: `delivery-${index}` }),
        env,
      );
    }

    const missingAuth = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events"),
      env,
    );
    const wrongOrg = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events", {
        headers: { authorization: "Bearer lin_oauth_read_org_2" },
      }),
      env,
    );
    const page = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events?after=seq:1&limit=2", {
        headers: { authorization: "Bearer lin_oauth_read_org_1" },
      }),
      env,
    );
    const expired = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events?after=delivery-pruned&limit=1", {
        headers: { authorization: "Bearer lin_oauth_read_org_1" },
      }),
      env,
    );

    expect(missingAuth.status).toBe(401);
    expect(wrongOrg.status).toBe(403);
    expect(page.status).toBe(200);
    const body = await page.json() as {
      events: Array<{ eventId: string; cursor: string; body: string }>;
      nextCursor: string;
      cursorExpired: boolean;
    };
    // Cursored reads page oldest-first so a backlog larger than one page
    // cannot be skipped by a max-seq cursor.
    expect(body.events.map((event) => event.eventId)).toEqual(["delivery-2", "delivery-3"]);
    expect(body.events[0]?.body).toContain("issue-2");
    expect(body.nextCursor).toBe("seq:3");
    expect(body.cursorExpired).toBe(false);
    expect(await expired.json()).toEqual(expect.objectContaining({
      cursorExpired: true,
      nextCursor: "seq:3",
    }));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Past the newest row: from before the table's numbers started again, so read from the start.
    const pastNewest = await handleRequest(
      new Request("https://relay.test/linear/orgs/org-1/events?after=seq:900", {
        headers: { authorization: "Bearer lin_oauth_read_org_1" },
      }),
      env,
    );
    expect(await pastNewest.json()).toMatchObject({
      events: [{ eventId: "delivery-1" }, { eventId: "delivery-2" }, { eventId: "delivery-3" }],
      nextCursor: "seq:3",
    });
  });

  it("accepts OAuth-app-signed deliveries without per-org registration", async () => {
    const env = makeEnv();
    (env as { LINEAR_APP_WEBHOOK_SECRET?: string }).LINEAR_APP_WEBHOOK_SECRET = "app-signing-secret";

    // Unregistered organization, signed with the app secret: stored.
    const appSigned = await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "app-delivery-1", secret: "app-signing-secret" }),
      env,
    );
    expect(appSigned.status).toBe(200);
    expect(await appSigned.json()).toEqual({ ok: true, duplicate: false, eventId: "app-delivery-1" });
    expect(env.DB.events).toHaveLength(1);

    // Unregistered organization, bad signature: refused, not stored.
    const badSignature = await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "app-delivery-2", secret: "wrong-secret" }),
      env,
    );
    expect(badSignature.status).toBe(401);
    expect(env.DB.events).toHaveLength(1);

    // Registered organization keeps working with its own secret AND accepts
    // app-signed deliveries (a workspace can have both webhook kinds).
    stubLinearViewer({ "Bearer lin_oauth_app_mode": "org-1" });
    await registerOrganization(env, { token: "Bearer lin_oauth_app_mode", secret: "org-secret" });
    const orgSigned = await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "org-delivery-1", secret: "org-secret" }),
      env,
    );
    const appSignedRegistered = await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "app-delivery-3", secret: "app-signing-secret" }),
      env,
    );
    const rejected = await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "app-delivery-4", secret: "wrong-secret" }),
      env,
    );
    expect(orgSigned.status).toBe(200);
    expect(appSignedRegistered.status).toBe(200);
    expect(rejected.status).toBe(401);
    expect(env.DB.events).toHaveLength(3);
  });

  it("drains a backlog larger than one page without skipping events", async () => {
    const env = makeEnv();
    stubLinearViewer({ "Bearer lin_oauth_drain": "org-1" });
    await registerOrganization(env, { token: "Bearer lin_oauth_drain" });
    for (let index = 1; index <= 3; index += 1) {
      await handleRequest(
        await linearWebhookRequest(linearPayload({ data: { id: `issue-${index}` } }), { delivery: `delivery-${index}` }),
        env,
      );
    }

    const seen: string[] = [];
    let cursor = "seq:0";
    for (let page = 0; page < 5 && cursor; page += 1) {
      const response = await handleRequest(
        new Request(`https://relay.test/linear/orgs/org-1/events?after=${cursor}&limit=1`, {
          headers: { authorization: "Bearer lin_oauth_drain" },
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

  it("prunes Linear events older than seven days after a write", async () => {
    const env = makeEnv();
    stubLinearViewer({ lin_api_retention: "org-1" });
    await registerOrganization(env, { token: "lin_api_retention" });
    env.DB.insert("linear_events", {
      org_id: "org-1",
      event_id: "delivery-old",
      event_type: "Issue",
      action: "update",
      received_at: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      body: JSON.stringify(linearPayload()),
    });

    await handleRequest(
      await linearWebhookRequest(linearPayload(), { delivery: "delivery-current" }),
      env,
    );

    expect(env.DB.events.map((event) => event.event_id)).toEqual(["delivery-current"]);
  });

  it("dedupes replayed unregistered app-signed bodies and scopes signature-failure throttles per org", async () => {
    const { resetWebhookIpRateLimitsForTests } = await import("../src/relay");
    resetWebhookIpRateLimitsForTests();
    const env = makeEnv();
    (env as { LINEAR_APP_WEBHOOK_SECRET?: string }).LINEAR_APP_WEBHOOK_SECRET = "app-signing-secret";

    const payload = linearPayload({ organizationId: "org-unreg-replay" });
    const first = await handleRequest(
      await linearWebhookRequest(payload, { delivery: "app-replay-1", secret: "app-signing-secret" }),
      env,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, duplicate: false, eventId: "app-replay-1" });

    // Replaying the identical signed body with a forged linear-delivery header dedupes cleanly.
    const replayed = await handleRequest(
      await linearWebhookRequest(payload, { delivery: "app-replay-mutated", secret: "app-signing-secret" }),
      env,
    );
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toEqual({ ok: true, duplicate: true, eventId: "app-replay-mutated" });
    expect(env.DB.events).toHaveLength(1);

    // 30 signature failures for org-bad on a shared provider IP throttle org-bad without blocking org-good.
    const sharedIp = "2001:db8:abcd:1234::1";
    for (let i = 0; i < 30; i += 1) {
      const req = await linearWebhookRequest(linearPayload({ organizationId: "org-bad" }), {
        delivery: `bad-${i}`,
        secret: "wrong-secret",
      });
      const headers = new Headers(req.headers);
      headers.set("cf-connecting-ip", `2001:db8:abcd:1234::${i + 2}`);
      const res = await handleRequest(new Request(req, { headers }), env);
      expect(res.status).toBe(401);
    }
    const throttledBadReq = await linearWebhookRequest(linearPayload({ organizationId: "org-bad" }), {
      delivery: "bad-31",
      secret: "wrong-secret",
    });
    const throttledHeaders = new Headers(throttledBadReq.headers);
    throttledHeaders.set("cf-connecting-ip", sharedIp);
    const throttledBad = await handleRequest(new Request(throttledBadReq, { headers: throttledHeaders }), env);
    expect(throttledBad.status).toBe(429);

    const validOtherOrgReq = await linearWebhookRequest(linearPayload({ organizationId: "org-good" }), {
      delivery: "good-1",
      secret: "app-signing-secret",
    });
    const validHeaders = new Headers(validOtherOrgReq.headers);
    validHeaders.set("cf-connecting-ip", sharedIp);
    const validOtherOrg = await handleRequest(new Request(validOtherOrgReq, { headers: validHeaders }), env);
    expect(validOtherOrg.status).toBe(200);
    resetWebhookIpRateLimitsForTests();
  });
});
