import { createHmac } from "node:crypto";
import * as Sentry from "@sentry/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitEvent } from "../../worker-common/src/sentryScrub";
import directory from "../src/index";
import { handleCloudBillingPublicRequest } from "../src/cloud/billing";
import { routeSavedChats } from "../src/cloud/chats";
import { sendCloudEmail, sendLaneShareInviteEmail } from "../src/cloud/email";
import { routeForkCapsules } from "../src/cloud/forkCapsules";
import { routeSessionCopies } from "../src/cloud/sessionCopies";
import { deleteThroughGate, passOwedDelete } from "../src/cloud/deleteGate";
import { CloudProviderError, createCloudProvider } from "../src/cloud/provider";
import type { CloudEnv, ComputerRow } from "../src/cloud/store";
import { memoryBucket } from "./memoryBucket";
import { runJob } from "../src/cloud/jobs";
import { routeLaneBackups } from "../src/cloud/laneBackups";
import { REVYL_PHONE } from "../src/cloud/phoneRevyl";
import { reportRevylFailure, routeRevylBuild } from "../src/cloud/phoneRevylBuild";
import { enqueueRepoSnapshotBuild } from "../src/cloud/repoSnapshots";
import { logCloud, sendCloudFailure } from "../src/cloud/store";
import { reportOperationalFailure } from "../src/operationalFailures";
import { sentryOptions } from "../src/sentry";
import type * as WorkerSentry from "../src/sentry";
import { mintToken } from "./jwks";
import { buildCloudHarness, HOUR, INSTANCE, OWNER, provide, seedAccount, seedComputer, WEBHOOK_SECRET, type Harness } from "./cloudAccountHarness";

// Other suites may already have run the cron with Sentry disabled on this Vitest thread.
vi.mock("../src/sentry", async importOriginal => {
  const { sentryOptions } = await importOriginal<typeof WorkerSentry>();
  return { sentryOptions: (env: Parameters<typeof sentryOptions>[0]) => ({ ...sentryOptions(env), cacheClient: false }) };
});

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
async function request(
  work: (harness: Harness) => void | Promise<void>,
  answer: () => Response,
  options: { development?: boolean; resend?: () => Response; path?: string; ticks?: number; token?: string; upstream?: (url: string) => Response } = {},
) {
  const harness = buildCloudHarness({ getToken: () => options.token, getClock: () => Date.now() });
  const items: Array<{ type: string; body: any }> = [];
  const emails: Array<{ subject: string; text: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      emails.push(JSON.parse(String(init.body)));
      return options.resend?.() ?? Response.json({ id: "email" });
    }
    if (options.resend && String(url).startsWith("https://api.clerk.com/")) return new Response(null, { status: 503 });
    if (!String(url).includes("ingest.example")) return options.upstream?.(String(url)) ?? harness.net.fetchStub(url, init);
    const body = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array);
    const lines = body.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    for (let index = 1; index + 1 < lines.length; index += 2) items.push({ type: lines[index].type, body: lines[index + 1] });
    return answer();
  }));
  const env = {
    ...harness.env,
    SENTRY_DSN: "https://key@ingest.example/1",
    SENTRY_RELEASE: "test",
    SENTRY_ENVIRONMENT: options.development ? "development" : "production",
    RESEND_API_KEY: "re_test",
    CLOUD_ALERT_EMAIL: "owner@person.test",
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => void pending.push(promise), passThroughOnException() {}, props: {} };
  // A client of its own: the SDK keeps one per isolate, with the first request's env and its rate limits.
  const worker = Sentry.withSentry(sentryOptions as never, { fetch: async () => { await work(harness); return new Response("ok"); } } as never) as any;
  // The SDK sends once the answer has been read.
  if (options.ticks) {
    await work(harness);
    for (let minute = 0; minute < options.ticks; minute++) {
      await directory.scheduled(
        { scheduledTime: Date.UTC(2026, 11, 27, 12, minute), cron: "* * * * *" } as ScheduledEvent,
        { ...env, AGENT37_API_KEY: undefined, MODEL_REGISTRY_REFRESH: "0" } as never, ctx as ExecutionContext,
      );
    }
  } else {
    await (await worker.fetch(new Request("https://directory.test" + (options.path ?? "/cloud")), env, ctx)).text();
  }
  if (!options.development) await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
  for (let index = 0; index < pending.length; index += 1) await pending[index];
  return { items, emails, harness };
}

it("sends a log line as its event name, counts and codes, and nothing that names a person or their work", async () => {
  // A short ASN can occur by chance in the SDK's fractional timestamp or trace ID.
  const asn = 4_200_007_922;
  const { items } = await request(() => {
    logCloud("cloud.launch_failed", {
      userId: "user_2abc", instanceId: "abc-instance", repo: "arul28/private-repo", email: "a@person.test", message: "secret sentence",
      machineKeyPrefix: "deadbeef", asn, issue: 42, name: "privatename", detail: { repo: "x" },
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
  const serialized = JSON.stringify(logs);
  expect(serialized).not.toMatch(/user_2abc|person|private|deadbeef|secret/);
  expect(serialized).not.toContain(String(asn));
});

it("reports failed saves behind a cap once per phase, without sending any lane or account details", async () => {
  const { items } = await request(async (harness) => {
    const machineKey = "private-machine";
    seedComputer(harness, { machine_key: machineKey });
    const now = Date.now();
    harness.insert("cloud_lane_backups", {
      user_id: OWNER, machine_key: machineKey, lane_id: "private-lane", upload_id: "private-upload",
      saved_at: now, updated_at: now, fingerprint: "c".repeat(64),
    });
    const url = new URL("https://directory.test/cloud/backups/report");
    const report = async (lanes: unknown[], at = now) => {
      const body = JSON.stringify({ instanceId: INSTANCE, reportId: "b".repeat(32), complete: true, lanes });
      const response = await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, harness.env, OWNER, at);
      return response.json();
    };
    const cap = { laneId: "private-cap", state: "too_large", failurePhase: "upload" };
    const failed = { laneId: "private-branch", laneName: "private-name", state: "failed", reason: "private-message" };
    const diverged = { ...failed, failurePhase: "branch_diverged" };
    const copy = { laneId: "private-lane", state: "unchanged", fingerprint: "c".repeat(64) };
    expect(await report([copy])).toEqual({ state: "current" }); // Older client.
    expect(await report([cap])).toEqual({ state: "failed" });
    expect(await report([cap, diverged])).toEqual({ state: "failed" });
    expect(await report([diverged], now + 1)).toEqual({ state: "failed" });
    expect(await report([{ ...failed, failurePhase: "private_phase" }, { ...copy, fingerprint: "d".repeat(64) }])).toEqual({ state: "failed" });
    expect(await report([failed])).toEqual({ state: "failed" });
    expect(await report([{ ...copy, laneId: "private-missing" }, { laneId: "private-invalid", state: "saved" }])).toEqual({ state: "failed" });
  }, () => Response.json({}));
  const events = items.filter(item => item.type === "event").map(item => item.body);
  expect(events.map(event => [event.tags.failure_code, event.tags.failure_step]).sort()).toEqual([
    ["backup_missing", "verify"], ["fingerprint_mismatch", "verify"], ["fingerprint_missing", "verify"],
    ["lane_failed", "unknown"],
  ]);
  for (const event of events) {
    expect(event).toMatchObject({ level: "warning", fingerprint: ["cloud.backup_save_failed"], tags: { area: "cloud", component: "linux" } });
  }
  expect(JSON.stringify(events)).not.toMatch(/private[-_]|user_owner|abcde12345|b{32}|c{64}|d{64}/);
});

it("distinguishes incomplete reports from stops and admits recurring save failures across platforms and hours", async () => {
  const { items } = await request(async (harness) => {
    seedComputer(harness, { machine_key: "private-machine" });
    const url = new URL("https://directory.test/cloud/backups/report");
    const scope = Sentry.getCurrentScope();
    scope.setUser({ id: "ambient-user" });
    scope.setTag("origin", "ambient-tag");
    scope.setExtra("detail", "ambient-extra");
    scope.addBreadcrumb({ message: "ambient-data" });
    scope.addAttachment({ filename: "ambient-file", data: '"ambient-bytes"' });
    const start = Date.now() + 2 * HOUR;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const report = async (lanes: unknown[], interrupted?: boolean) => {
      const body = JSON.stringify({ instanceId: INSTANCE, reportId: "e".repeat(32), complete: false, lanes, interrupted, allSaved: true });
      const response = await routeLaneBackups(new Request(url, { method: "POST", body }), url, url.pathname, harness.env, OWNER, Date.now());
      expect(await response.json()).toEqual({ state: "failed" });
      expect(harness.row("select all_saved from cloud_computer_saves").all_saved).toBe(0);
    };
    try {
      const stop = { laneId: "lane-stop", state: "failed", failurePhase: "interrupted" };
      await report([stop], true);
      await report([]); // Older client, no known cause.
      await report([stop, { laneId: "lane-missing", state: "saved", fingerprint: "d".repeat(64) }], true);
      for (const [type, hour] of [["default", 0], ["mac", 0], ["mac", 0], ["mac", 1], ["mac", 2]] as const) {
        clock.mockReturnValue(start + hour * HOUR);
        harness.exec("update cloud_computers set type = ?", type);
        await report([stop, { laneId: "lane-failed", state: "failed", failurePhase: "read" }], true);
      }
      Sentry.captureMessage("fixture.control");
    } finally {
      clock.mockRestore();
    }
  }, () => Response.json({}));
  const sent = items.filter(item => item.type === "event").map(item => item.body);
  expect(sent.find(e => e.message === "fixture.control")?.tags.origin).toBe("ambient-tag");
  expect(items.filter(item => item.type === "attachment").map(item => item.body)).toEqual(["ambient-bytes"]);
  const events = sent.filter(e => e.message !== "fixture.control");
  expect(JSON.stringify(events)).not.toContain("ambient-");
  for (const e of events) expect(e).toMatchObject({ message: "cloud.backup_save_failed", fingerprint: ["cloud.backup_save_failed"] });
  expect(events.map(({ tags }) => [tags.component, tags.failure_code, tags.failure_step]).sort()).toEqual([
    ["linux", "backup_missing", "verify"], ["linux", "lane_failed", "read"], ["linux", "report_incomplete", "report"],
    ["mac", "lane_failed", "read"], ["mac", "lane_failed", "read"], ["mac", "lane_failed", "read"],
  ]);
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
      tags: { area: "cloud", failure_kind: "free", failure_step: "check", failure_reason: event.tags.failure_code === "step_exception" ? "retries_exhausted" : "step_failed" },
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
  expect(events[0]).toMatchObject({ tags: { provider: "agent37", failure_step: "get_instance", surface: "provider_call" }, extra: { status: 200, retryable: false, outcome: "returned_502" } });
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
  expect(events.map(event => event.extra)).toEqual([{ status: 400, distinctSeconds: 5, windowSeconds: 300 }, { status: 503 }]);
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
      { phoneId: null, slot: "default", mayBuild: async () => ({ refusal: null, maxSeconds: 1800, rateMilli: 500, allowanceGen: 0, free: false }), mayUploadDeviceBuild: async () => null, onEnded: async () => {} });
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
  }, () => Response.json({}), {
    path: "/cloud/instances/private-request",
    upstream: (url) => {
      if (url.endsWith("/session-credentials")) return Response.json({ credential: { secret: "private-key" } }, { status: 201 });
      if (url.includes(version)) return Response.json({ app_id: app, download_url: "https://private-download.test/app" });
      if (url.endsWith("/install_async")) return Response.json({}, { status: fallback ? 501 : 202 });
      if (url.endsWith("/install")) return Response.json({ success: true });
      return Response.json({ detail: "private-response" }, { status, headers: { "X-Revyl-Gateway-Status": "504" } });
    },
  });
  const events = items.filter((item) => item.type === "event").map((item) => item.body);
  expect(events.map((event) => event.tags.failure_step)).toEqual(["install_status", "source_upload", "install_async"]);
  expect(events.map((event) => [event.exception.values[0].type, event.tags.failure_code])).toEqual([
    ["cloud.phone_revyl_proxy_failed", "upstream_5xx"], ["cloud.phone_revyl_upload_failed", "upstream_5xx"],
    ["cloud.phone_revyl_install_failed", "invalid_response"],
  ]);
  expect(events.map(event => event.extra)).toEqual([
    { status: 504, failures: 5, windowMinutes: 10 }, { status: 504, failures: 5, windowMinutes: 10 }, { outcome: "terminal" },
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

it("reports only committed storage failures, without request paths, content or identifiers", async () => {
  const path = "/cloud/chats/private-machine/private-chat";
  const { items } = await request(async h => {
    const now = Date.now();
    const bucket = memoryBucket();
    const env: CloudEnv = { ...h.env, CLOUD_CHATS: bucket, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") };
    const row = { user_id: OWNER, machine_key: "private-machine", updated_at: now };
    h.insert("cloud_lane_backups", { ...row, lane_id: "private-lane", upload_id: "private-upload", r2_prefix: "private-prefix/", bundle_parts: 1, saved_at: now });
    h.insert("cloud_chat_copies", { ...row, chat_id: "private-chat", r2_key: "private-chat/", last_seq: 1 });
    h.insert("cloud_session_copies", { ...row, session_id: "private-session", kind: "cli", r2_key: "private-session" });
    h.insert("cloud_fork_capsules", { ...row, chat_id: "private-chat", r2_key: "private-capsule/", created_at: now, committed_at: now, parts: 1 });
    await bucket.put("private-session", "private-data");
    const get = async (path: string) => {
      const url = new URL(path, "https://directory.test");
      const req = new Request(url);
      if (path.startsWith("/cloud/capsules")) return routeForkCapsules(req, path, env, OWNER, now);
      const route = path.startsWith("/cloud/backups") ? routeLaneBackups : path.startsWith("/cloud/chats") ? routeSavedChats : routeSessionCopies;
      return route(req, url, path, env, OWNER, now);
    };
    const backup = "/cloud/backups/private-machine/private-lane/bundle/";
    expect((await get(backup + "2")).status).toBe(404);
    const original = bucket.get;
    bucket.get = async () => {
      h.exec("update cloud_lane_backups set upload_id = 'new', r2_prefix = 'new/'");
      return null;
    };
    expect((await get(backup + "1")).status).toBe(503);
    bucket.get = original;
    for (const target of [path, path, "/cloud/sessions/private-machine/private-session", "/cloud/capsules/private-machine/private-chat/parts/1"]) {
      expect((await get(target)).status).toBe(503);
    }
    env.CLOUD_CHATS = undefined;
    expect((await get(backup + "1")).status).toBe(503);
  }, () => Response.json({}), { path });
  const events = items.filter(item => item.type === "event").map(item => item.body);
  expect(events.map(e => [e.message, e.fingerprint, e.tags.component, e.tags.failure_code])).toEqual(
    [["chat", "missing"], ["session", "unreadable"], ["capsule", "missing"], ["backup", "unavailable"]]
      .map(([component, code]) => ["cloud.storage_access_failed", ["cloud.storage_access_failed"], component, code]),
  );
  expect(JSON.stringify(events)).not.toMatch(/private-|user_owner|directory.test/);
});

it("reports scheduled rejections separately from the monitor and counts D1 bursts once per tick", async () => {
  const run = (ticks: number) => request(h => {
    h.injectFault(sql => {
      if (/diagnostics_upload_days/.test(sql)) throw new Error("private-failure");
      if (/usage_research|device_authorizations/.test(sql)) throw new Error("D1_ERROR: internal error; reference = private-ref");
      return false;
    });
  }, () => Response.json({}), { ticks });
  const { items } = await run(2);
  const failures = (sent: typeof items) => sent.filter(item => item.type === "event").map(item => item.body);
  expect(failures(items)).toMatchObject([{ message: "scheduled_task_failed", tags: { component: "diagnostics_upload_days", failure_code: "unexpected", stage: "scheduled", outcome: "rejected" } }]);
  expect(items.filter(item => item.type === "check_in").map(item => item.body.status)).toEqual(["ok", "ok"]);
  const again = await run(4);
  expect(failures(again.items)).toMatchObject([{ message: "scheduled_transient", tags: { failure_code: "d1-internal-error" } }]);
  expect(JSON.stringify([...failures(items), ...failures(again.items)])).not.toContain("private-");
});

it("isolates terminal transactional send failures from validation, retries, and the existing quota report", async () => {
  let status = 503;
  const { items, emails } = await request(async h => {
    const env = { ...h.env, RESEND_API_KEY: "private-key", CLOUD_ALERT_EMAIL: "private-owner@person.test", CLERK_SECRET_KEY: "private-clerk" };
    const notice = { subject: "private-subject", text: "private-content", kind: "private-kind" };
    const invite = { to: "private-person@person.test", giverLabel: "private-name", link: "https://private-link.test" };
    expect(await sendCloudEmail(env, { ...notice, owner: true, retryOnFailure: true })).toBe("failed");
    expect(await sendCloudEmail(env, { ...notice, userId: OWNER })).toBe("failed");
    expect(await sendCloudEmail(env, { ...notice, owner: true, failure: { event: "cloud.owner_alert_not_sent" } })).toBe("failed");
    status = 409;
    expect(await sendCloudEmail(env, { ...notice, owner: true, idempotencyKey: "private-key" })).toBe("sent");
    status = 403;
    expect(await sendCloudEmail(env, { ...notice, owner: true })).toBe("failed");
    for (status of [422, 429, 503, 503]) expect(await sendLaneShareInviteEmail(env, invite)).toBe("failed");
  }, () => Response.json({}), { resend: () => Response.json(status === 429 ? { name: "daily_quota_exceeded" } : { message: "private-refusal" }, { status }) });
  expect(emails).toHaveLength(8);
  const events = items.filter(item => item.type === "event").map(item => item.body);
  expect(events).toMatchObject([
    { message: "cloud.email_delivery_failed", tags: { component: "account", failure_code: "address_unavailable" } },
    { message: "cloud.owner_alert_not_sent", tags: { failure_code: "provider", failure_reason: "resend_send" } },
    { message: "cloud.email_delivery_failed", tags: { component: "owner", failure_code: "auth_refused", stage: "resend_send", retry: "no_automatic_retry" } },
    { message: "cloud.email_quota_spent" },
    { message: "cloud.email_delivery_failed", tags: { component: "invite", failure_code: "provider" } },
  ]);
  expect(JSON.stringify(events)).not.toMatch(/private-|user_owner/);
});

it("keeps messages queued when a running computer refuses the drain and reports the stage once", async () => {
  const token = await mintToken({ sub: OWNER });
  const { items } = await request(async h => {
    h.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
    h.env.CLOUD_CHATS = memoryBucket();
    seedAccount(h, OWNER);
    seedComputer(h, { machine_key: "private-machine" });
    provide(h);
    const path = "/cloud/chats/private-machine/private-chat";
    expect((await h.send(OWNER, "PUT", path + "/parts/1", {
      instanceId: INSTANCE, text: "{}\n", row: { lastSeq: 1, projectKey: "github.com/private-org/private-repo", provider: "claude" },
    })).status).toBe(200);
    for (const messageId of ["private-one", "private-two"]) {
      h.net.once.push({ match: /\/exec$/, reply: Response.json({ error: { code: "private-code" } }, { status: 500 }) });
      const response = await h.send(OWNER, "POST", path + "/messages", { messageId, text: "private-content" });
      expect(response.status).toBe(201);
    }
    expect(h.rows("select state from cloud_chat_messages")).toEqual([{ state: "queued" }, { state: "queued" }]);
  }, () => Response.json({}), { token });
  const events = items.filter(x => x.type === "event").map(x => x.body);
  expect(events).toMatchObject([{
    message: "cloud.chat_message_wake_failed", fingerprint: ["cloud.chat_message_wake_failed"],
    tags: { operation: "message", platform: "linux", stage: "drain", failure_code: "provider_5xx", outcome: "queued" },
  }]);
  expect(JSON.stringify(events)).not.toMatch(/private-|user_owner|abcde12345/);
});

it("keeps attachments off recurring delivery alerts without clearing the caller's scope", async () => {
  const { items } = await request(async h => {
    const start = Date.now() + 12 * HOUR;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const scope = Sentry.getCurrentScope();
      scope.setUser({ id: "ambient-user" });
      scope.setTag("origin", "ambient-tag");
      scope.addAttachment({ filename: "ambient-file", data: '"ambient-bytes"' });
      const invite = { to: "private-person@person.test", giverLabel: "private-name", link: "https://private-link.test" };
      for (const hour of [0, 0, 1, 2]) {
        clock.mockReturnValue(start + hour * HOUR);
        expect(await sendLaneShareInviteEmail({ ...h.env, RESEND_API_KEY: "test" }, invite)).toBe("failed");
      }
      expect(scope.getScopeData().attachments).toHaveLength(1);
    } finally { clock.mockRestore(); }
  }, () => Response.json({}), { path: "/cloud/ambient-path", resend: () => new Response(null, { status: 401 }) });
  const events = items.filter(x => x.type === "event").map(x => x.body);
  expect(events.map(event => event.message)).toEqual(Array(3).fill("cloud.email_delivery_failed"));
  expect(items.filter(x => x.type === "attachment")).toHaveLength(0);
  expect(JSON.stringify(events)).not.toContain("ambient-");
});

it("isolates operational and provider warnings across hourly repeats without mutating ordinary captures", async () => {
  const account = () => reportOperationalFailure("device.ticket_failed");
  const provider = () => reportRevylFailure("install", "install_poll", "poll_exhausted");
  const off = await request(() => { account(); provider(); }, () => Response.json({}), { development: true });
  expect(off.items).toEqual([]);

  const { items } = await request(() => {
    const scope = Sentry.getCurrentScope();
    scope.setUser({ id: "ambient-user" });
    scope.setContext("fixture", { source: "ambient-context" });
    scope.setTag("origin", "ambient-tag");
    scope.setExtra("outcome", "ambient-extra");
    scope.addBreadcrumb({ message: "ambient-breadcrumb" });
    scope.addAttachment({ filename: "ambient-file", data: '"ambient-bytes"' });
    const start = Date.now() + 20 * HOUR;
    const clock = vi.spyOn(Date, "now");
    try {
      for (const [i, warn] of [account, provider].entries()) {
        for (const hour of [0, 0, 1, 2]) {
          clock.mockReturnValue(start + (i * 3 + hour) * HOUR);
          warn();
        }
      }
      Sentry.captureMessage("fixture.ordinary");
    } finally { clock.mockRestore(); }
  }, () => Response.json({}), { path: "/cloud/ambient-path" });
  const events = items.filter(item => item.type === "event").map(item => item.body);
  const warnings = events.filter(event => event.message !== "fixture.ordinary");
  expect(warnings.map(event => event.message)).toEqual([
    ...Array(3).fill("device.ticket_failed"), ...Array(3).fill("cloud.phone_revyl_install_failed"),
  ]);
  for (const event of warnings) {
    expect(event).toMatchObject({
      level: "warning", platform: "javascript", environment: "production", release: "test",
      dist: "worker-ade-account-directory", fingerprint: [event.message], tags: { worker: "ade-account-directory" },
    });
    if (event.message === "device.ticket_failed") {
      expect(event.tags.area).toBe("account-directory");
    } else {
      expect(event.tags).toMatchObject({ area: "cloud-phone", provider: "revyl", failure_step: "install_poll", failure_code: "poll_exhausted" });
      expect(event.extra).toEqual({ outcome: "terminal" });
      expect(event.exception.values[0].type).toBe(event.message);
    }
  }
  expect(JSON.stringify(warnings)).not.toMatch(/ambient-|:repeat/);
  expect(items.filter(item => item.type === "attachment").map(item => item.body)).toEqual(["ambient-bytes"]);
  expect(events.find(event => event.message === "fixture.ordinary")).toMatchObject({
    tags: { origin: "ambient-tag" }, extra: { outcome: "ambient-extra" },
  });
});

it("reports only the blocked wake class and shares the hourly limit across classes", async () => {
  const token = await mintToken({ sub: OWNER });
  // Stay ahead of the previous test's +25h clock so each case opens a fresh admitEvent hour window.
  const start = Date.now() + 30 * HOUR;
  const cases: [Record<string, string>, string][] = [
    [{ cause: "machine_call", wakeReason: "user_message" }, "machine_call"],
    [{}, "unattributed_start"],
    [{ origin: "mcp" }, "agent_work"],
    [{ wakeReason: "agent_work!" }, "other"],
    [{ wakeReason: " agent_work " }, "agent_work"],
    [{ wakeReason: "user_command" }, "user_command"],
  ];
  // A fresh SDK client per hour keeps message deduplication from hiding a broken throttle.
  for (const [hour, [body, wakeRequestClass]] of cases.entries()) {
    const { items } = await request(async h => {
      seedAccount(h, OWNER);
      seedComputer(h, { status: "sleeping", awake_since: null });
      provide(h, INSTANCE, "sleeping");
      const now = start + hour * HOUR;
      h.insert("cloud_wake_guards", {
        instance_id: INSTANCE, zero_work_wake_streak: 3, wake_guard_until: now + 60_000, updated_at: now,
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const capture = vi.spyOn(Sentry.getClient()!, "captureMessage");
      try {
        for (const attempt of [body, { wakeReason: "private-reason" }]) {
          const response = await h.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/start`, {
            clientSurface: "private-surface", wakeAction: "private-action", ...attempt,
          });
          expect(response.status).toBe(429);
          expect(await response.json()).toMatchObject({ error: { code: "cloud_wake_thrash_guard" } });
          expect(capture).toHaveBeenCalledTimes(1);
        }
      } finally {
        capture.mockRestore();
        clock.mockRestore();
      }
    }, () => Response.json({}), { token });
    const events = items.filter(item => item.type === "event").map(item => item.body);
    expect(events).toMatchObject([{
      level: "warning", fingerprint: ["cloud.wake_blocked_thrash"], tags: { area: "cloud" },
    }]);
    expect(events[0].extra).toEqual({ wakeRequestClass });
    expect(JSON.stringify(events)).not.toMatch(/private-|user_owner|abcde12345|agent_work!/);
  }
});

it("suppresses 404 event-read warnings only on owed deletes while preserving live-instance and 5xx alerts", async () => {
  const start = Date.now() + 40 * HOUR;
  const markAt = start - 60_000;
  const loadRow = async (h: Harness) =>
    (await h.env.DB.prepare("select * from cloud_computers where instance_id = ?").bind(INSTANCE).first<ComputerRow>())!;

  // 1. Owed delete whose instance is already gone at the provider (404): pass succeeds with null events, no Sentry warning.
  const goneOwed = await request(async h => {
    seedAccount(h, OWNER);
    seedComputer(h, { status: "sleeping", mac_delete_after_save_at: markAt });
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const pass = await passOwedDelete(h.env, {
        instanceEvents: async () => { throw new CloudProviderError("missing", "not_found", 404); },
      }, await loadRow(h));
      expect(pass?.proof).toBe("owed");
      expect(pass?.events).toBeNull();
    } finally { clock.mockRestore(); }
  }, () => Response.json({}));
  expect(goneOwed.items.filter(item => item.type === "event")).toEqual([]);

  // 2. Owed delete hitting a non-404 provider failure (500): still reports cloud.delete_events_read_failed.
  const errOwed = await request(async h => {
    seedAccount(h, OWNER);
    seedComputer(h, { status: "sleeping", mac_delete_after_save_at: markAt });
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + HOUR);
    try {
      const pass = await passOwedDelete(h.env, {
        instanceEvents: async () => { throw new CloudProviderError("boom", "provider_error", 500); },
      }, await loadRow(h));
      expect(pass?.proof).toBe("owed");
      expect(pass?.events).toBeNull();
    } finally { clock.mockRestore(); }
  }, () => Response.json({}));
  const errEvents = errOwed.items.filter(item => item.type === "event").map(item => item.body);
  expect(errEvents).toMatchObject([{
    level: "warning", fingerprint: ["cloud.delete_events_read_failed"],
    tags: { area: "cloud", failure_code: "provider_error" },
  }]);

  // 3. Normal gate delete where getInstance confirmed the instance exists, then /events returned 404: still reports.
  const live404 = await request(async h => {
    seedAccount(h, OWNER);
    seedComputer(h, { status: "sleeping" });
    provide(h, INSTANCE, "sleeping");
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 2 * HOUR);
    try {
      const provider = createCloudProvider("test", h.net.fetchStub);
      h.net.once.push({
        match: /GET .*\/events/,
        reply: Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 }),
      });
      const result = await deleteThroughGate(
        h.env, provider, await loadRow(h),
        { who: "system", reason: "idle" },
        { ask: { at: start + 2 * HOUR, save: "none" } },
      );
      expect(result.ok).toBe(false);
    } finally { clock.mockRestore(); }
  }, () => Response.json({}));
  const liveEvents = live404.items.filter(item => item.type === "event").map(item => item.body);
  expect(liveEvents).toMatchObject([{
    level: "warning", fingerprint: ["cloud.delete_events_read_failed"],
    tags: { area: "cloud", failure_code: "not_found" },
  }]);
});
