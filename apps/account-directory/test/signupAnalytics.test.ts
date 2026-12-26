import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureCloudAction, captureCloudSafety } from "../src/cloud/analytics";
import type { CloudEnv } from "../src/cloud/store";
import { handleSignupAnalyticsRequest, type SignupAnalyticsEnv } from "../src/signupAnalytics";
import { sqliteD1 } from "./sqliteD1";

const SECRET_BYTES = Buffer.from("test-signing-secret-bytes-0123456789");
const ENV: SignupAnalyticsEnv = {
  CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${SECRET_BYTES.toString("base64")}`,
  POSTHOG_PROJECT_TOKEN: "phc_public_project_token",
};
const NOW_SECONDS = 1_790_000_000;

function delivery(body: unknown, options: { id?: string; timestamp?: number; tamper?: boolean } = {}): Request {
  const text = JSON.stringify(body);
  const id = options.id ?? "msg_1";
  const timestamp = String(options.timestamp ?? NOW_SECONDS);
  const signature = createHmac("sha256", SECRET_BYTES).update(`${id}.${timestamp}.${text}`).digest("base64");
  return new Request("https://directory.test/webhooks/clerk", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
    body: options.tamper ? text.replace("user_", "user_x") : text,
  });
}

const userCreated = {
  type: "user.created",
  data: {
    id: "user_2abc",
    created_at: 1_789_999_990_000,
    email_addresses: [{ email_address: "person@example.com" }],
    external_accounts: [{ provider: "oauth_github" }],
  },
};

describe("Clerk sign-up webhook", () => {
  let captures: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SECONDS * 1000);
    captures = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      if (init.body) captures.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("saves the promo code an ad's link carried, once however often Clerk delivers the sign-up, and never text that isn't a code", async () => {
    const data = sqliteD1();
    const background: Promise<unknown>[] = [];
    const signUp = (id: string, code: unknown, createdAt = userCreated.data.created_at) => handleSignupAnalyticsRequest(
      delivery({ ...userCreated, data: { ...userCreated.data, id, created_at: createdAt, unsafe_metadata: { daex_signup_code: code } } }),
      { ...ENV, CLERK_SECRET_KEY: "sk_test_clerk", DB: data.DB } as SignupAnalyticsEnv,
      (work) => background.push(work),
    );

    for (const code of ["SHIPIOS", "SHIPIOS"]) expect((await signUp("user_ad", code)).status).toBe(200);
    expect((await signUp("user_odd", "person@example.com")).status).toBe(200);
    // Delivered again long after, while Clerk can't give the date: the signed event's own date refuses it.
    expect((await signUp("user_late", "SHIPIOS", NOW_SECONDS * 1000 - 40 * 24 * 60 * 60_000)).status).toBe(200);
    await Promise.all(background);

    expect(data.rows("select user_id, code, state from cloud_promo_redemptions")).toEqual([{ user_id: "user_ad", code: "SHIPIOS", state: "pending" }]);
    expect(JSON.stringify(captures)).not.toContain("person@example.com");
  });

  it("writes nothing under the ID of an account that is deleted, also for a delivery that comes after the list of deletions forgot it", async () => {
    const data = sqliteD1();
    const background: Promise<unknown>[] = [];
    const now = NOW_SECONDS * 1000;
    let clerk = 404;
    let key: string | undefined = "sk_test_clerk";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url).includes("api.clerk.com")) return Response.json({}, { status: clerk });
      captures.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({});
    });
    const send = async (type: "user.created" | "user.updated", id: string, at: number) => (await handleSignupAnalyticsRequest(delivery({
      type, timestamp: at, event_attributes: { http_request: { client_ip: "203.0.113.90" } },
      data: { ...userCreated.data, id, created_at: id === "user_undated" ? undefined : at, first_name: "Ada", unsafe_metadata: { daex_signup_code: "SHIPIOS", daex_signup_campaign: "launch" } },
    }), { ...ENV, CLERK_SECRET_KEY: key, CLOUD_CHAT_MASTER_KEY: "key", DB: data.DB } as SignupAnalyticsEnv, (work) => background.push(work))).status;
    const tables = data.rows("select name from sqlite_master where type = 'table'").map((row) => String(row.name));
    const naming = (id: string) => tables.filter((table) => JSON.stringify(data.rows(`select * from "${table}"`)).includes(id));
    const late = now - 25 * 3_600_000;

    // Deleted a moment ago; deleted days ago, so that only Clerk still knows; and one Clerk can't answer for, which is delivered again.
    data.exec("insert into account_erasures (user_id, deleted_at) values ('user_just_gone', ?)", now);
    for (const type of ["user.created", "user.updated"] as const) {
      expect([await send(type, "user_just_gone", now), await send(type, "user_long_gone", late)]).toEqual([200, 200]);
    }
    expect([naming("user_just_gone"), naming("user_long_gone")]).toEqual([["account_erasures"], []]);
    expect([await send("user.created", "user_undated", late), naming("user_undated")]).toEqual([200, []]);
    // Each still counts as a sign-up, on the id its deletion counts under.
    expect(captures).toHaveLength(3);
    expect(JSON.stringify(captures)).not.toMatch(/user_(just_gone|long_gone|undated)/);
    for (const unanswered of [() => { clerk = 503; }, () => { key = undefined; }]) {
      unanswered();
      for (const type of ["user.created", "user.updated"] as const) expect(await send(type, "user_unsure", late)).toBe(502);
    }
    expect(naming("user_unsure")).toEqual([]);

    // As late, but the account is there: written as ever.
    [clerk, key] = [200, "sk_test_clerk"];
    expect(await send("user.created", "user_here", late)).toBe(200);
    // The live account's promo capture must finish before the next test replaces fetch.
    await Promise.all(background);
    expect(naming("user_here")).toEqual(expect.arrayContaining(["lane_share_clerk_cache", "welcome_emails", "cloud_promo_redemptions"]));
  });

  it("records one ade_signed_up per account, on the id ADE clients identify with, without the email", async () => {
    expect((await handleSignupAnalyticsRequest(delivery(userCreated), ENV)).status).toBe(200);
    // Svix retries a delivery under the same id: same uuid, so PostHog keeps one.
    expect((await handleSignupAnalyticsRequest(delivery(userCreated), ENV)).status).toBe(200);

    expect(captures).toHaveLength(2);
    expect(captures[0]?.uuid).toBe(captures[1]?.uuid);
    expect(captures[0]).toMatchObject({
      event: "ade_signed_up",
      // The desktop and iOS identify hash, so sign-up lands on the person they build.
      distinct_id: `ade_user_${createHash("sha256").update("ade-product-analytics-account-v1:user_2abc").digest("hex").slice(0, 32)}`,
      properties: { signup_method: "github", $set_once: { clerk_user_id: "user_2abc" } },
    });
    expect(JSON.stringify(captures[0])).not.toContain("person@example.com");
  });

  it("reads 1-step GitHub signup_method from server-set private_metadata when external_accounts is empty, and ignores unsafe_metadata", async () => {
    const oneStepGithub = {
      type: "user.created",
      data: {
        id: "user_1step_gh",
        created_at: 1_789_999_990_000,
        email_addresses: [{ email_address: "person@example.com" }],
        external_accounts: [],
        private_metadata: { daex_signup_method: "github" },
      },
    };
    expect((await handleSignupAnalyticsRequest(delivery(oneStepGithub), ENV)).status).toBe(200);
    expect(captures[0]).toMatchObject({ event: "ade_signed_up", properties: { signup_method: "github" } });

    captures.length = 0;
    const spoofed = {
      type: "user.created",
      data: {
        id: "user_spoof",
        created_at: 1_789_999_990_000,
        email_addresses: [{ email_address: "person@example.com" }],
        external_accounts: [],
        unsafe_metadata: { daex_signup_method: "github" },
      },
    };
    expect((await handleSignupAnalyticsRequest(delivery(spoofed), ENV)).status).toBe(200);
    expect(captures[0]).toMatchObject({ event: "ade_signed_up", properties: { signup_method: "email" } });
  });

  // The client writes unsafe_metadata, so only closed-list values pass.
  it.each([
    ["no metadata", undefined, "unknown", "unknown", "unknown"],
    ["known values", { daex_signup_surface: "web_client", daex_signup_source: "producthunt", daex_signup_entry: "site_cloud_cta" }, "web_client", "producthunt", "site_cloud_cta"],
    ["free text", { daex_signup_surface: "person@example.com", daex_signup_source: "https://example.com/?q=me", daex_signup_entry: "example.com" }, "unknown", "unknown", "unknown"],
    ["a non-string", { daex_signup_surface: ["ios"], daex_signup_source: 7, daex_signup_entry: true }, "unknown", "unknown", "unknown"],
  ])("records the sign-up's surface, source and entry from %s", async (_label, metadata, surface, source, entry) => {
    const body = { ...userCreated, data: { ...userCreated.data, unsafe_metadata: metadata } };
    expect((await handleSignupAnalyticsRequest(delivery(body), ENV)).status).toBe(200);
    expect(captures[0]).toMatchObject({
      properties: {
        signup_surface: surface,
        signup_source: source,
        signup_entry: entry,
        $set_once: { signup_surface: surface, signup_source: source, signup_entry: entry },
      },
    });
    expect(JSON.stringify(captures[0])).not.toContain("example.com");
  });

  // An ad campaign's slug and the first touch's utm values: slugs pass, anything else is left out.
  it("records the sign-up's campaign and first utm values only as slugs", async () => {
    const metadata = {
      daex_signup_campaign: "Free-Machines-Ad",
      daex_signup_utm_source: "x",
      daex_signup_utm_medium: "person@example.com",
      daex_signup_utm_campaign: "a".repeat(65),
    };
    const body = { ...userCreated, data: { ...userCreated.data, unsafe_metadata: metadata } };
    expect((await handleSignupAnalyticsRequest(delivery(body), ENV)).status).toBe(200);
    const properties = captures[0]?.properties as Record<string, unknown>;
    expect(properties).toMatchObject({
      signup_campaign: "free-machines-ad",
      first_utm_source: "x",
      $set_once: { signup_campaign: "free-machines-ad", first_utm_source: "x" },
    });
    expect(properties).not.toHaveProperty("first_utm_medium");
    expect(properties).not.toHaveProperty("first_utm_campaign");
    expect(JSON.stringify(captures[0])).not.toContain("example.com");
  });

  it("stitches a valid daex_signup_anon_id via $identify and ignores invalid or account ids", async () => {
    const valid = { ...userCreated, data: { ...userCreated.data, unsafe_metadata: { daex_signup_anon_id: "mkt_anon_1234567890abcdef" } } };
    expect((await handleSignupAnalyticsRequest(delivery(valid), ENV)).status).toBe(200);
    expect(captures).toHaveLength(2);
    expect(captures[1]).toMatchObject({
      event: "$identify",
      distinct_id: captures[0]?.distinct_id,
      properties: { $anon_distinct_id: "mkt_anon_1234567890abcdef", $geoip_disable: true },
    });

    captures.length = 0;
    const rejected = { ...userCreated, data: { ...userCreated.data, unsafe_metadata: { daex_signup_anon_id: "ade_user_0123456789abcdef0123456789abcdef" } } };
    expect((await handleSignupAnalyticsRequest(delivery(rejected), ENV)).status).toBe(200);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.event).toBe("ade_signed_up");
  });

  it.each([
    ["a tampered body", delivery(userCreated, { tamper: true }), 401],
    ["a stale delivery", delivery(userCreated, { timestamp: NOW_SECONDS - 3_600 }), 401],
    ["another event type", delivery({ type: "user.updated", data: { id: "user_2abc" } }), 200],
  ])("records nothing for %s", async (_label, request, status) => {
    expect((await handleSignupAnalyticsRequest(request, ENV)).status).toBe(status);
    expect(captures).toHaveLength(0);
  });

  it("refuses until both secrets are set", async () => {
    const response = await handleSignupAnalyticsRequest(delivery(userCreated), { ...ENV, POSTHOG_PROJECT_TOKEN: "" });
    expect(response.status).toBe(503);
    expect(captures).toHaveLength(0);
  });
});

describe("DAEX's own accounts on the server's cloud events", () => {
  const env = { POSTHOG_PROJECT_TOKEN: "phc_public_project_token", CLERK_SECRET_KEY: "sk_test_clerk" } as CloudEnv;
  let events: Array<{ distinct_id: string; properties: Record<string, unknown> }>;
  let reads: string[];
  /** Clerk's answer for an account; `null` is a refusal. */
  let clerk: (userId: string) => Promise<Record<string, unknown> | null>;

  beforeEach(() => {
    events = [];
    reads = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.startsWith("https://api.clerk.com/v1/users/")) {
        events.push(JSON.parse(String(init.body)) as typeof events[number]);
        return new Response("{}");
      }
      const id = url.split("/").pop()!;
      reads.push(id);
      const metadata = await clerk(id);
      return metadata ? Response.json({ id, email_addresses: [{ email_address: "person@example.com" }], ...metadata }) : new Response("busy", { status: 429 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** What one capture sent, once the work it left for after the answer is done. */
  const sent = async (capture: (waitUntil: (work: Promise<unknown>) => void) => void) => {
    const work: Promise<unknown>[] = [];
    capture((promise) => work.push(promise));
    await Promise.all(work);
    return events.at(-1)!.properties;
  };
  const create = (userId: string) => sent((waitUntil) =>
    captureCloudAction(env, waitUntil, userId, { action: "create", plan: "free", origin: "person" }, "computer-1", NOW_SECONDS * 1000));

  it("marks them is_internal by the sign-up's rule, and never loses an event or marks a person when Clerk can't say", async () => {
    // `unsafe_metadata` is the person's own to write, so it marks nobody.
    const accounts: Record<string, Record<string, unknown> | null> = {
      user_team: { private_metadata: { ade_internal: true } },
      user_reviewer: { public_metadata: { ade_internal: true } },
      user_person: { private_metadata: {}, unsafe_metadata: { ade_internal: true } },
      user_unread: null,
    };
    clerk = async (id) => accounts[id]!;

    expect(await create("user_team")).toMatchObject({ action: "create", is_internal: true });
    expect(await create("user_reviewer")).toMatchObject({ action: "create", is_internal: true });
    expect(await create("user_person")).toMatchObject({ action: "create", is_internal: false });
    expect(await create("user_unread")).not.toHaveProperty("is_internal");
    // An event about the server itself has no account to ask for.
    expect(await sent((waitUntil) => captureCloudSafety(env, waitUntil, null, "free_cap_50", "cap", NOW_SECONDS * 1000))).not.toHaveProperty("is_internal");
    // A client that retries in a loop costs Clerk one read, answered or not.
    for (const id of Object.keys(accounts)) await create(id);
    expect(reads).toEqual(Object.keys(accounts));

    expect(events).toHaveLength(9);
    expect(events.map((event) => event.distinct_id).slice(0, 5)).toEqual([...Array(4).fill(expect.stringMatching(/^ade_user_[0-9a-f]{32}$/)), "ade-cloud-server"]);
    for (const secret of ["person@example.com", "user_team", "ade_internal"]) expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("keeps the answer when an overlapping read gets none", async () => {
    let overlap = () => {};
    const overlapping = new Promise<void>((resolve) => { overlap = resolve; });
    let refuse = () => {};
    const refused = new Promise<null>((resolve) => { refuse = () => resolve(null); });
    clerk = async () => {
      if (reads.length > 1) {
        overlap();
        return refused;
      }
      // Clerk answers the first read once the second one is under way.
      await overlapping;
      return { private_metadata: { ade_internal: true } };
    };

    const both = [create("user_overlap"), create("user_overlap")];
    expect(await Promise.race(both)).toMatchObject({ is_internal: true });
    refuse();
    await Promise.all(both);
    await create("user_overlap");
    expect(events.map((event) => event.properties.is_internal)).toEqual([true, true, true]);
    expect(reads).toHaveLength(2);
  });
});
