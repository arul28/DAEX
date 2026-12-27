import { createHmac } from "node:crypto";
import * as Sentry from "@sentry/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitEvent } from "../../worker-common/src/sentryScrub";
import { handleCloudBillingPublicRequest } from "../src/cloud/billing";
import { runJob } from "../src/cloud/jobs";
import { createCloudProvider } from "../src/cloud/provider";
import { REVYL_PHONE } from "../src/cloud/phoneRevyl";
import { routeRevylBuild } from "../src/cloud/phoneRevylBuild";
import { enqueueRepoSnapshotBuild } from "../src/cloud/repoSnapshots";
import { logCloud, sendCloudFailure } from "../src/cloud/store";
import { sentryOptions } from "../src/sentry";
import { buildCloudHarness, HOUR, INSTANCE, OWNER, provide, seedAccount, seedComputer, WEBHOOK_SECRET, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * The Worker's hourly Sentry budget, and what it does with Cloudflare's own
 * storage failures. The four Workers share the file, so this covers all of them.
 */
describe("admitEvent", () => {
  const exception = (value: string, type = "Error") => ({ exception: { values: [{ type, value }] } });
  // Each test runs in its own hour, so the module's window starts fresh.
  let hour = 0;
  const nextHour = () => (hour += 2) * 60 * 60 * 1000;

  it("groups Cloudflare storage failures into one issue per kind, whatever their reference", () => {
    const now = nextHour();
    const d1 = [
      exception("D1_ERROR: internal error; reference = 0f3a9c"),
      exception("D1_ERROR: internal error; reference = 77b21e"),
    ];
    const durable = exception("Internal error in Durable Object storage caused object to be reset.");
    expect(d1.map((event) => admitEvent(event, now))).toEqual([true, true]);
    expect(admitEvent(durable, now)).toBe(true);
    expect(d1.map((event) => (event as { fingerprint?: string[] }).fingerprint)).toEqual([
      ["cloudflare", "d1-internal-error"],
      ["cloudflare", "d1-internal-error"],
    ]);
    expect((durable as { fingerprint?: string[] }).fingerprint).toEqual(["cloudflare", "durable-object-storage"]);
    // Grouped, they share one budget: the sixth copy in an hour is dropped.
    const more = Array.from({ length: 4 }, (_, index) => admitEvent(exception(`D1_ERROR: internal error; reference = r${index}`), now));
    expect(more).toEqual([true, true, true, false]);
  });

  // Every kind seen in production (ADE-WORKERS-G, H, J, K, M, N, P, Q, R, T) is one issue, whatever its reference.
  it.each([
    ["D1_ERROR: Internal error in D1 DB storage caused object to be reset; reference = 1tmblod67", "d1-storage-reset"],
    // ADE-WORKERS-T, V, W, X, Y, Z: the same reset, worded with its timeout.
    ["D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.", "d1-storage-reset"],
    ["D1_ERROR: D1 DB is overloaded. Requests queued for too long.", "d1-overloaded"],
    ["D1_ERROR: Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.", "d1-connection-closed"],
    ["Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.", "durable-object-inactive"],
    ["Internal error while starting up Durable Object storage caused object to be reset; reference = k31gp", "durable-object-storage"],
    ["Durable Object storage is no longer accessible.", "durable-object-storage"],
    ["internal error; reference = bnpch2gr1hv7r31ifl4tvhvh", "cloudflare-internal-error"],
  ])("groups %s", (message, kind) => {
    const event = exception(message);
    admitEvent(event, nextHour());
    expect((event as { fingerprint?: string[] }).fingerprint).toEqual(["cloudflare", kind]);
  });

  it("drops a Durable Object reset caused by a deploy, and keeps other failures", () => {
    const now = nextHour();
    expect(admitEvent(exception("Durable Object reset because its code was updated."), now)).toBe(false);
    expect(admitEvent({ message: "Durable Object reset because its code was updated." }, now)).toBe(false);
    const other = exception("Cannot read properties of undefined (reading 'machineKey')", "TypeError");
    expect(admitEvent(other, now)).toBe(true);
    expect((other as { fingerprint?: string[] }).fingerprint).toBeUndefined();
  });

  it("keeps a fingerprint the Worker already set", () => {
    const event = { ...exception("D1_ERROR: internal error; reference = 1"), fingerprint: ["push", "send"] };
    expect(admitEvent(event, nextHour())).toBe(true);
    expect(event.fingerprint).toEqual(["push", "send"]);
  });
});

/**
 * What the Worker really sends Sentry, through the real SDK: only the network
 * is a fake. A log line carries no account, computer, repository or error text;
 * a failure is titled by its name; and Sentry saying "full" emails the owner.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Runs `work` as one request and returns the envelope items Sentry got and the emails sent. */
async function request(work: (harness: Harness) => void | Promise<void>, answer: () => Response, upstream?: (url: string) => Response) {
  const harness = buildCloudHarness({ getToken: () => undefined, getClock: () => Date.now() });
  const items: Array<{ type: string; body: any }> = [];
  const emails: Array<{ subject: string; text: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      emails.push(JSON.parse(String(init.body)));
      return Response.json({ id: "email" });
    }
    if (!String(url).includes("ingest.example")) return upstream?.(String(url)) ?? harness.net.fetchStub(url, init);
    const body = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array);
    const lines = body.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    for (let index = 1; index + 1 < lines.length; index += 2) items.push({ type: lines[index].type, body: lines[index + 1] });
    return answer();
  }));
  const env = {
    ...harness.env,
    SENTRY_DSN: "https://key@ingest.example/1",
    SENTRY_RELEASE: "test",
    SENTRY_ENVIRONMENT: "production",
    RESEND_API_KEY: "re_test",
    CLOUD_ALERT_EMAIL: "owner@person.test",
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException() {}, props: {} };
  // A client of its own: the SDK keeps one per isolate, with the first request's env and its rate limits.
  const worker = Sentry.withSentry(((from: any) => ({ ...sentryOptions(from), cacheClient: false })) as never, { fetch: async () => { await work(harness); return new Response("ok"); } } as never) as any;
  // The SDK sends once the answer has been read.
  const path = upstream ? "/cloud/instances/private-request" : "/cloud";
  await (await worker.fetch(new Request(`https://directory.test${path}`), env, ctx)).text();
  await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
  for (let index = 0; index < pending.length; index += 1) await pending[index];
  return { items, emails, harness };
}

it("sends a log line as its event name, counts and codes, and nothing that names a person or their work", async () => {
  const { items } = await request(() => {
    logCloud("cloud.launch_failed", {
      userId: "user_2abc", instanceId: "abc-instance", repo: "arul28/private-repo", email: "a@person.test", message: "secret sentence",
      machineKeyPrefix: "deadbeef", asn: 7922, issue: 42, name: "privatename", detail: { repo: "x" },
      reason: "timeout", plan: "a@person.test", attempts: 3, rollback: true,
    });
    console.warn("updates.feed_failed", JSON.stringify({ code: "TimeoutError", path: "/Users/person" }));
    logCloud("cloud.promo.paid", { userId: "user_2abc", code: "FREEBIE", milli: 500 });
    logCloud("cloud.owner_promo_changed", { code: "FREEBIE", enabled: true });
    console.log("free text about user_2abc");
    logCloud("request_completed", { status: 200 });
  }, () => new Response("{}"));
  const logs = items.filter((item) => item.type === "log").flatMap((item) => item.body.items);
  const fields = logs.map((log) => [log.level, log.body, Object.fromEntries(
    Object.entries(log.attributes as Record<string, { value: unknown }>).filter(([key]) => !key.startsWith("sentry.")).map(([key, item]) => [key, item.value]),
  )]);
  expect(fields).toEqual([
    ["warn", "cloud.launch_failed", { worker: "ade-account-directory", reason: "timeout", attempts: 3, rollback: true }],
    ["warn", "updates.feed_failed", { worker: "ade-account-directory", code: "TimeoutError" }],
    ["info", "cloud.promo.paid", { worker: "ade-account-directory", milli: 500 }],
    ["info", "cloud.owner_promo_changed", { worker: "ade-account-directory", enabled: true }],
  ]);
  expect(JSON.stringify(logs)).not.toMatch(/user_2abc|person|private|deadbeef|7922|secret/);
});

it("keeps free failures in one hourly warning with a closed reason and no job details", async () => {
  const { items } = await request(async (harness) => {
    seedComputer(harness);
    const provider = createCloudProvider("test", harness.net.fetchStub);
    const start = Date.now() - 3 * HOUR;
    const time = vi.spyOn(Date, "now");
    const check = async (hour: number, status: string, attempts = 0) => {
      const now = start + hour * HOUR;
      time.mockReturnValue(now);
      provide(harness, INSTANCE, status);
      const jobId = "private-job-" + crypto.randomUUID();
      harness.insert("cloud_jobs", {
        job_id: jobId, kind: "free", user_id: OWNER, source_instance_id: INSTANCE, state: "checking", step: "check", attempts,
        facts_json: JSON.stringify({ wakeAskedAt: now - HOUR, freshWaitFrom: now - HOUR }),
        next_at: now, created_at: now, updated_at: now, expires_at: now + 24 * HOUR,
      });
      await runJob(harness.env, jobId, { provider, createComputer: vi.fn() });
      expect(harness.row("select state from cloud_jobs where job_id = ?", jobId).state).toBe("failed");
    };
    try {
      harness.net.hooks.exec = () => ({ exit_code: 0, stdout: JSON.stringify({ busy: true, reasons: ["chat"] }) });
      await check(0, "running"); // A refusal leaves the warning available.
      await check(0, "failed");
      await check(0, "sleeping"); // A new reason shares the same throttle.
      await check(1, "sleeping");
      harness.net.hooks.exec = null;
      await check(2, "running");
      vi.spyOn(provider, "getInstance").mockRejectedValueOnce(new Error("private provider details"));
      await check(3, "running", 4); // The fifth throw exhausts the step retries.
    } finally {
      time.mockRestore();
    }
  }, () => Response.json({}));
  const events = items.filter((item) => item.type === "event").map((item) => item.body);
  expect(events.map((event) => event.tags.failure_code).sort()).toEqual(["step_exception", "wake_failed", "wake_timeout", "work_state_unknown"]);
  for (const event of events) {
    expect(event).toMatchObject({
      level: "warning", fingerprint: ["cloud.job_failed"],
      tags: { area: "cloud", failure_kind: "free", failure_step: "check" },
    });
  }
  expect(JSON.stringify(events)).not.toMatch(/private-job-|private provider details|user_owner|abcde12345/);
});

it("reports unreadable successes once at the route or snapshot job, without changing retries", async () => {
  const { items } = await request(async (h) => {
    seedAccount(h, OWNER);
    seedComputer(h);
    const authorization = `Bearer ${await mintToken({ sub: OWNER })}`;
    for (const status of [400, 200, 200]) {
      h.net.once.push({ match: /GET .*\/instances\//, reply: Response.json({ error: { code: "bad_response" } }, { status }) });
      const response = await h.send(OWNER, "GET", `/cloud/instances/${INSTANCE}`, undefined, { authorization });
      expect(response.status).toBe(status === 400 ? 400 : 502);
      expect(await response.json()).toMatchObject({ error: { code: "bad_response" } });
    }
    const now = Date.now();
    h.exec("insert into cloud_settings values ('template_version_stable', 'ade@170', ?)", now);
    const { jobId } = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER, sourceInstanceId: INSTANCE, repoOrigin: "github.com/private-fixture/app",
      instanceType: "default", channel: "stable", baseTemplateVersion: "ade@170", diskGb: 8, now,
    });
    h.exec("update cloud_jobs set step = 'snapshot', facts_json = ?", JSON.stringify({ forkId: "temporary" }));
    h.exec("update cloud_repo_snapshots set fork_instance_id = 'temporary'");
    const provider = createCloudProvider("fixture", h.net.fetchStub);
    vi.spyOn(provider, "getTemplate").mockResolvedValue(null);
    h.net.once.push({ match: /POST .*\/snapshot$/, reply: Response.json(null, { status: 201 }) });
    await runJob(h.env, jobId!, { provider, clock: () => now, createComputer: vi.fn() });
    expect(h.row("select state from cloud_jobs where job_id = ?", jobId).state).toBe("failed");
    expect(h.net.calls.filter(({ url }) => url.endsWith("/snapshot"))).toHaveLength(1);
  }, () => Response.json({}));
  const events = items.filter((item) => item.type === "event").map((item) => item.body);
  expect(events.map((event) => event.fingerprint)).toEqual([["cloud.provider_bad_response"], ["cloud.repo_snapshot_create_failed"]]);
  expect(events.map((event) => event.tags.failure_code)).toEqual(["bad_response", "bad_response"]);
  expect(events[0]).toMatchObject({ tags: { provider: "agent37", failure_step: "get_instance" }, extra: { status: 200, retryable: false } });
  expect(JSON.stringify(events)).not.toMatch(/private-fixture|user_owner|abcde12345/);
});

it("keeps invalid webhooks quiet, resets after a verified delivery and reports sustained mismatches and missing configuration", async () => {
  const { items } = await request(async ({ env }) => {
    const body = JSON.stringify({ id: "evt_private_fixture", object: "event", type: "fixture", data: { object: {} } });
    const now = Math.floor(Date.now() / 1000);
    const send = async (t: number, digest: string) => (await handleCloudBillingPublicRequest(new Request("https://directory.test/webhooks/stripe", {
      method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${digest}` },
    }), env)).status;
    const mismatch = "a".repeat(64);
    for (let i = 1; i <= 6; i++) {
      expect(await send(now - i, "abcd")).toBe(400);
      expect(await send(now - 600 - i, mismatch)).toBe(400);
      expect(await send(now, mismatch)).toBe(400);
    }
    expect(await send(now, createHmac("sha256", WEBHOOK_SECRET).update(`${now}.${body}`).digest("hex"))).toBe(200);
    const capture = vi.spyOn(Sentry.getClient()!, "captureMessage");
    for (let i = 1; i <= 10; i++) {
      expect(await send(now - i, mismatch)).toBe(400);
      expect(capture).toHaveBeenCalledTimes(i < 5 ? 0 : 1);
    }
    env.STRIPE_WEBHOOK_SECRET = "";
    expect(await send(now, mismatch)).toBe(503);
    expect(await send(now, mismatch)).toBe(503);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
    try {
      capture.mockImplementationOnce(() => { throw new Error("SDK unavailable"); });
      expect(await send(now, mismatch)).toBe(503);
      expect(capture).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      capture.mockRestore();
    }
  }, () => Response.json({}));
  const events = items.filter((item) => item.type === "event").map((item) => item.body);
  expect(events.map((event) => event.fingerprint)).toEqual([["cloud.stripe_webhook_verification_failed"], ["cloud.stripe_webhook_not_configured"]]);
  expect(events.map((event) => event.tags.failure_step)).toEqual(["verify_signature", "configuration"]);
  expect(JSON.stringify(events)).not.toMatch(/evt_private_fixture|whsec_|a{64}/);
});

it("keeps Revyl fallbacks and refusals quiet, reports broken installs and repeated proxy or upload failures without upstream data", async () => {
  const app = crypto.randomUUID();
  const version = crypto.randomUUID();
  let fallback = true;
  let status = 429;
  const { items } = await request(async (h) => {
    h.env.REVYL_PARTNER_API_KEY = "private-fixture";
    Sentry.addBreadcrumb({ category: "fetch", data: { url: "https://revyl.test/private-device" } });
    h.insert("cloud_phone_revyl", { user_id: OWNER, external_id: "private-workspace", app_id: app, created_at: 0, updated_at: 0 });
    const call = (action: string) => REVYL_PHONE.call!(h.env, OWNER, { id: "private-phone", ref: "private-device" },
      { action, body: { version_id: version, async: true } }, Date.now());
    const upload = () => routeRevylBuild(h.env, OWNER, { action: "build.upload_url", body: { file_size: 100 } }, Date.now(),
      { phoneId: null, mayBuild: async () => null, mayUploadDeviceBuild: async () => null, onEnded: async () => {} });
    const capture = vi.spyOn(Sentry.getClient()!, "captureMessage");
    expect((await call("build.install")).status).toBe(200);
    for (let i = 0; i < 10; i++) {
      if (i === 5) status = 500;
      const result = await call("proxy.install_status/private-install");
      expect(result.status).toBe(status === 500 ? 504 : 429);
      expect(await result.json()).toEqual({ detail: "private-response" });
      expect((await upload()).status).toBe(status === 500 ? 504 : 429);
      if (i < 9) expect(capture).not.toHaveBeenCalled();
    }
    fallback = false;
    expect((await call("build.install")).status).toBe(502);
    capture.mockRestore();
  }, () => Response.json({}), (url) => {
    if (url.endsWith("/session-credentials")) return Response.json({ credential: { secret: "private-key" } }, { status: 201 });
    if (url.includes(version)) return Response.json({ app_id: app, download_url: "https://private-download.test/app" });
    if (url.endsWith("/install_async")) return Response.json({}, { status: fallback ? 501 : 202 });
    if (url.endsWith("/install")) return Response.json({ success: true });
    return Response.json({ detail: "private-response" }, { status, headers: { "X-Revyl-Gateway-Status": "504" } });
  });
  const events = items.filter((item) => item.type === "event").map((item) => item.body);
  expect(events.map((event) => event.tags.failure_step)).toEqual(["install_status", "source_upload", "install_async"]);
  expect(events.map((event) => [event.exception.values[0].type, event.tags.failure_code])).toEqual([
    ["cloud.phone_revyl_proxy_failed", "upstream_5xx"], ["cloud.phone_revyl_upload_failed", "upstream_5xx"],
    ["cloud.phone_revyl_install_failed", "invalid_response"],
  ]);
  expect(JSON.stringify(events)).not.toMatch(new RegExp(`private-|user_owner|${app}|${version}`));
});

it("titles a failure by its name, and emails the owner once when Sentry is full", async () => {
  const fail = () => {
    sendCloudFailure("cloud.phone_release_failed.signing", { reason: "signing" });
    sendCloudFailure("cloud.phone_release_failed.upload", { reason: "upload" });
  };
  // A burst limit is not a full plan.
  const burst = await request(fail, () => new Response("{}", { status: 429, headers: { "x-sentry-rate-limits": "60:error:key:key_quota" } }));
  expect(burst.emails).toEqual([]);
  const { items, emails, harness } = await request(fail, () => new Response("{}", {
    status: 429, headers: { "x-sentry-rate-limits": "60:error;default;security:organization:error_usage_exceeded" },
  }));
  const event = items.find((item) => item.type === "event")!.body;
  expect(event.exception.values[0]).toMatchObject({ type: "cloud.phone_release_failed.signing", mechanism: { synthetic: false } });
  expect(event.fingerprint).toEqual(["cloud.phone_release_failed.signing"]);
  await vi.waitFor(() => expect(harness.rows("select kind from cloud_owner_alerts where sent_at is not null")).toEqual([{ kind: "sentry_full" }]));
  expect(emails.map((email) => email.subject)).toEqual(["Sentry is full: DAEX crash reports have stopped"]);
});
