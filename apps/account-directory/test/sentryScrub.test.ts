import * as Sentry from "@sentry/cloudflare";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitEvent } from "../../worker-common/src/sentryScrub";
import { runJob } from "../src/cloud/jobs";
import { routeLaneBackups } from "../src/cloud/laneBackups";
import { createCloudProvider } from "../src/cloud/provider";
import { logCloud, sendCloudFailure } from "../src/cloud/store";
import { sentryOptions } from "../src/sentry";
import { buildCloudHarness, HOUR, INSTANCE, OWNER, provide, seedComputer, type Harness } from "./cloudAccountHarness";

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
async function request(work: (harness: Harness) => void | Promise<void>, answer: () => Response) {
  const harness = buildCloudHarness({ getToken: () => undefined, getClock: () => Date.now() });
  const items: Array<{ type: string; body: any }> = [];
  const emails: Array<{ subject: string; text: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      emails.push(JSON.parse(String(init.body)));
      return Response.json({ id: "email" });
    }
    if (!String(url).includes("ingest.example")) return Response.json({});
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
  await (await worker.fetch(new Request("https://directory.test/cloud"), env, ctx)).text();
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
    ["lane_failed", "branch_diverged"], ["lane_failed", "unknown"],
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
      tags: { area: "cloud", failure_kind: "free", failure_step: "check" },
    });
  }
  expect(JSON.stringify(events)).not.toMatch(/private-job-|private provider details|user_owner|abcde12345/);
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
