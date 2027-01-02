import { readFullPriceWork } from "./adPrice";
import {
  CLOUD_INSTANCE_ID,
  CLOUD_PATHS,
  type CloudComputerActivityReport,
  type CloudComputerCpuStatus,
  type CloudComputerMemoryStatus,
  type CloudComputerResourcesReport,
  type CloudComputerRunCost,
  type CloudComputerStatus,
  type CloudComputerVerdicts,
  type CloudMacDriveReport,
  type CloudResourcePressure,
} from "./contract";
import { isMacRow, macLiveDrive, recordMacLiveDrive } from "./macProvider";
import { fail, json } from "./http";
import { hoursMilliFor, utcDay } from "./plans";
import type { CloudProvider, CloudInstanceHealth, CloudInstanceMetrics } from "./provider";
import { PAID_RULES_SQL, cloudEnvironmentOf, liveMilli, logCloud, reportCloudFailure, type CloudEnv, type ComputerRow } from "./store";
import type { CloudWaitUntil } from "./analytics";
import { readBoundedBody } from "../sinkUtils";
import { verifyWebhookSignature, type WebhookSignatureCheck } from "../webhookSignature";

/**
 * A lane computer's live status, for the status menu on a cloud lane's chat
 * header (README, "ADE Cloud account"):
 *
 * - The provider's signed status webhook (`POST /cloud/agent37/webhook`)
 *   records every status change of the account's computers
 *   (`cloud_instance_events`), the sleeps, wakes and restarts the provider
 *   did on its own between two minute ticks included. On a change to running
 *   it also keeps the provider's restart count, so a later read can tell the
 *   restarts since then (that count also counts wakes).
 * - The computer's brain says when its work starts or stops
 *   (`POST /cloud/instances/:id/activity`, `cloud_computer_activity`).
 * - `GET /cloud/instances/:id/status` puts those together with the provider's
 *   health readout and its newest disk measure, read when someone opens the
 *   menu and kept `STATUS_CACHE_TTL_S` seconds. Nothing polls, and no read
 *   wakes the computer: the provider's logs and metrics answer in any state.
 */

/** A delivery is a few hundred bytes; anything far bigger is not one. */
const WEBHOOK_MAX_BYTES = 64_000;
/** Status changes kept per computer: enough to read the current stretch awake. */
export const INSTANCE_EVENT_KEEP_MS = 14 * 24 * 60 * 60_000;
/** How long one status read is kept on the server: menus opened by several windows share it. */
const STATUS_CACHE_TTL_S = 15;
/** The longest run of agents a report may claim; anything past it is not a real count. */
const MAX_RUNNING_AGENTS = 500;
/** A NoMac session id as a report names it. */
const MAC_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The largest drive a report may name (1 PB); anything past it is not a real drive. */
const MAX_DRIVE_BYTES = 2 ** 50;
/** A report's clock may run this far ahead of the server's. */
const REPORT_CLOCK_SKEW_MS = 2 * 60_000;
/** How long after a change the minute tick may record it: an event this much older than the row's change is still that change. */
const TICK_LAG_MS = 3 * 60_000;

const CACHE_NAME = "ade-cloud-computer-status";
/** Per server (development, production) and computer: one subdomain's Workers may share a colo's cache. */
const cacheUrl = (env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">, instanceId: string) =>
  `https://ade-cloud-cache.invalid/computer-status/${encodeURIComponent(cloudEnvironmentOf(env))}/${encodeURIComponent(instanceId)}`;

/* ---- The provider's webhook ---- */

export const isAgent37WebhookRequest = (path: string, method: string): boolean => path === CLOUD_PATHS.agent37Webhook && method === "POST";

/**
 * The provider signs with Standard Webhooks (`verifyWebhookSignature`); its
 * timestamp is whole seconds, so anything else is refused before the HMAC.
 */
async function agent37SignatureCheck(
  secret: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  raw: string,
  now: number,
): Promise<WebhookSignatureCheck> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return "invalid";
  return await verifyWebhookSignature({ secret, id, timestamp, body: raw, signatureHeader: signature, nowSeconds: now / 1000 });
}

type StatusEvent = { id: string; status: string; previousStatus: string | null; at: number; reason: string | null };

function statusEventOf(value: unknown, fallbackAt: number): StatusEvent | null {
  if (!value || typeof value !== "object") return null;
  const event = value as { type?: unknown; timestamp?: unknown; data?: Record<string, unknown> | null };
  if (event.type !== "instance.status.updated" || !event.data || typeof event.data !== "object") return null;
  const id = typeof event.data.id === "string" ? event.data.id : "";
  const status = typeof event.data.status === "string" ? event.data.status.trim().slice(0, 40) : "";
  if (!CLOUD_INSTANCE_ID.test(id) || !status) return null;
  const parsed = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : Number.NaN;
  const previous = typeof event.data.previous_status === "string" ? event.data.previous_status.trim().slice(0, 40) || null : null;
  const reasonRecord = event.data.status_reason && typeof event.data.status_reason === "object" ? event.data.status_reason as Record<string, unknown> : null;
  const reason = typeof reasonRecord?.code === "string" ? reasonRecord.code.slice(0, 80) : null;
  return { id, status, previousStatus: previous, at: Number.isFinite(parsed) ? parsed : fallbackAt, reason };
}

/**
 * `POST /cloud/agent37/webhook`: the provider's signed status changes. Each
 * one is kept for a computer of the account's only, once per `webhook-id`
 * (the same on every try). A failed save answers 503 so the provider tries
 * again; anything else answers 2xx at once, as it asks within 5 seconds.
 */
export async function handleAgent37Webhook(
  request: Request,
  env: CloudEnv,
  now: number,
  deps: { provider: Pick<CloudProvider, "instanceHealth"> | null; waitUntil?: CloudWaitUntil },
): Promise<Response> {
  const secret = env.AGENT37_WEBHOOK_SECRET?.trim();
  if (!secret) return fail("unavailable", "The provider webhook isn't set up.", 503);
  // Read with a cap, never whole: an unsigned sender could otherwise make the Worker buffer any size.
  const read = await readBoundedBody(request, WEBHOOK_MAX_BYTES);
  if (!read.ok) {
    logCloud("cloud.agent37_webhook_refused", { reason: "too_large" });
    return fail("bad_request", "That delivery is too large.", 413);
  }
  const deliveryId = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const check = await agent37SignatureCheck(secret, { id: deliveryId, timestamp, signature: request.headers.get("webhook-signature") }, read.text, now);
  if (check !== "valid" || !deliveryId) {
    // `secret_unreadable`: AGENT37_WEBHOOK_SECRET itself is malformed, so every delivery fails until it is fixed.
    if (check === "secret_unreadable") reportCloudFailure("cloud.agent37_webhook_refused", { reason: "secret_unreadable" });
    else logCloud("cloud.agent37_webhook_refused", { reason: "signature" });
    return fail("unauthorized", "That signature isn't valid.", 401);
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return fail("bad_request", "That delivery could not be read.", 400);
  }
  // Another event type (added later) or an instance ADE can't read: taken, nothing to keep.
  const event = statusEventOf(parsed, Number(timestamp) * 1000);
  if (!event) return json({ ok: true, ignored: true });
  try {
    const [inserted] = await env.DB.batch([
      env.DB.prepare(`
        insert or ignore into cloud_instance_events (delivery_id, instance_id, status, previous_status, at, reason, received_at)
        select ?, ?, ?, ?, ?, ?, ? where exists (select 1 from cloud_computers where instance_id = ? and deleted_at is null)
      `).bind(deliveryId.slice(0, 120), event.id, event.status, event.previousStatus, event.at, event.reason, now, event.id),
      env.DB.prepare("delete from cloud_instance_events where instance_id = ? and at < ?").bind(event.id, now - INSTANCE_EVENT_KEEP_MS),
    ]);
    const kept = (inserted?.meta?.changes ?? 0) === 1;
    if (kept) {
      logCloud("cloud.instance_status_event", { instanceId: event.id, status: event.status, previous: event.previousStatus });
      forgetStatus(env, event.id, deps.waitUntil);
      // The count right after the change to running: restarts since then are what it grows by.
      if (event.status === "running" && deps.provider) {
        const provider = deps.provider;
        const save = provider.instanceHealth(event.id).then(async (health) => {
          if (health?.restartCount == null) return;
          await env.DB.prepare("update cloud_instance_events set restart_count = ? where delivery_id = ?").bind(health.restartCount, deliveryId.slice(0, 120)).run();
        }).catch((error: unknown) => {
          logCloud("cloud.instance_restart_base_failed", { instanceId: event.id, message: error instanceof Error ? error.message : "unknown" });
        });
        if (deps.waitUntil) deps.waitUntil(save);
        else await save;
      }
    }
    // `kept: false`: a repeat of a delivery already kept, or an instance that isn't one of the account's computers.
    return json({ ok: true, kept });
  } catch (error) {
    reportCloudFailure("cloud.agent37_webhook_failed", { message: error instanceof Error ? error.message : "unknown" });
    return fail("unavailable", "That delivery could not be saved. Send it again.", 503);
  }
}

/* ---- The computer's own activity report ---- */

function timeOrNull(value: unknown, now: number): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value > now + REPORT_CLOCK_SKEW_MS || value < now - 30 * 24 * 60 * 60_000) return undefined;
  return Math.round(value);
}

/** The body the computer sends, checked; null when it can't be read. `sleepsAt` may lie ahead. */
export function parseActivityReport(body: Record<string, unknown> | null, now: number): CloudComputerActivityReport | null {
  if (!body || typeof body.busy !== "boolean") return null;
  const runningAgents = body.runningAgents;
  if (typeof runningAgents !== "number" || !Number.isInteger(runningAgents) || runningAgents < 0 || runningAgents > MAX_RUNNING_AGENTS) return null;
  const idleSince = timeOrNull(body.idleSince ?? null, now);
  const reportedAt = timeOrNull(body.reportedAt, now);
  const sleepsAt = body.sleepsAt == null ? null
    : typeof body.sleepsAt === "number" && Number.isFinite(body.sleepsAt) && Math.abs(body.sleepsAt - now) < 24 * 60 * 60_000 ? Math.round(body.sleepsAt) : undefined;
  if (idleSince === undefined || reportedAt == null || sleepsAt === undefined) return null;
  // Pricing v3: the full-price work running now; an older brain sends none (left out, not empty).
  const work = Array.isArray(body.fullPriceWork) ? { fullPriceWork: readFullPriceWork(body.fullPriceWork) } : {};
  // The terminals open now (a launch's free sign-in wait ends at the first); an older brain sends none.
  const terminals = typeof body.openTerminals === "number" && Number.isInteger(body.openTerminals) && body.openTerminals >= 0 && body.openTerminals <= 10_000
    ? {
      openTerminals: body.openTerminals,
      ...(typeof body.authOnlyTerminals === "number" && Number.isInteger(body.authOnlyTerminals)
        && body.authOnlyTerminals > 0 && body.authOnlyTerminals <= body.openTerminals
        ? { authOnlyTerminals: body.authOnlyTerminals } : {}),
    }
    : {};
  // A Mac's drive now; a Linux computer and an older brain send none. One that can't be read is left out, never the report.
  const drive = driveReportOf(body.drive);
  // Lightweight CPU/RAM snapshot reported by the brain; invalid values are dropped cleanly without rejecting the report.
  const resources = parseResourcesSnapshot(body.resources, now);
  const activeWork = typeof body.activeWork === "boolean" ? { activeWork: body.activeWork } : {};
  const extra = { ...work, ...terminals, ...activeWork, ...(drive ? { drive } : {}), ...(resources ? { resources } : {}) };
  // Busy has no idle stretch; an idle one has no sleep while busy.
  return body.busy
    ? { busy: true, idleSince: null, sleepsAt: null, runningAgents, reportedAt, ...extra }
    : { busy: false, idleSince, sleepsAt, runningAgents, reportedAt, ...extra };
}

const isSafeBytes = (bytes: unknown): bytes is number =>
  typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0;

/** A drive with no session it came from is left out: the server can't tell it from a past run's. */
function driveReportOf(value: unknown): (CloudMacDriveReport & { session: string }) | null {
  if (!value || typeof value !== "object") return null;
  const { usedBytes, totalBytes, session } = value as Record<string, unknown>;
  if (!isSafeBytes(usedBytes) || !isSafeBytes(totalBytes) || totalBytes === 0 || totalBytes > MAX_DRIVE_BYTES || usedBytes > totalBytes) return null;
  if (typeof session !== "string" || !MAC_SESSION_ID.test(session)) return null;
  return { usedBytes, totalBytes, session };
}

/** Validate a brain-reported or stored CPU/RAM snapshot; returns null if malformed or out of bounds. */
function parseResourcesSnapshot(value: unknown, now: number | null): CloudComputerResourcesReport | null {
  if (!value || typeof value !== "object") return null;
  const { cpuPercent, memoryUsedBytes, memoryTotalBytes, at } = value as Record<string, unknown>;
  if (typeof cpuPercent !== "number" || !Number.isFinite(cpuPercent) || cpuPercent < 0 || cpuPercent > 100) return null;
  if (!isSafeBytes(memoryUsedBytes) || !isSafeBytes(memoryTotalBytes) || memoryTotalBytes === 0 || memoryTotalBytes > MAX_DRIVE_BYTES || memoryUsedBytes > memoryTotalBytes) return null;
  const checkedAt = now != null
    ? timeOrNull(at, now)
    : typeof at === "number" && Number.isFinite(at) ? Math.round(at) : null;
  if (checkedAt == null) return null;
  return {
    cpuPercent: Math.round(cpuPercent * 10) / 10,
    memoryUsedBytes,
    memoryTotalBytes,
    at: checkedAt,
  };
}

/** Parse a stored `resources_json` column safely, logging once if corrupt. */
function storedResourcesOf(raw: string | null | undefined, instanceId: string): CloudComputerResourcesReport | null {
  if (!raw) return null;
  try {
    return parseResourcesSnapshot(JSON.parse(raw), null);
  } catch (error) {
    logCloud("cloud.computer_resources_unreadable", { instanceId, message: errorMessage(error) });
    return null;
  }
}

/**
 * Keeps the report; an older one (sent late) never replaces a newer one. True
 * when this one was kept. A kept report's Mac drive is kept for the run it
 * came from (`recordMacLiveDrive`).
 */
export async function recordActivity(
  env: Pick<CloudEnv, "DB" | "CLOUD_ENVIRONMENT">,
  computer: Pick<ComputerRow, "instance_id" | "provider">,
  report: CloudComputerActivityReport,
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<boolean> {
  const instanceId = computer.instance_id;
  const openTerminals = report.openTerminals ?? null;
  const resourcesJson = report.resources ? JSON.stringify(report.resources) : null;
  const hasActiveWork = report.runningAgents > 0 || report.activeWork === true;
  const saved = await env.DB.prepare(`
    insert into cloud_computer_activity (instance_id, busy, idle_since, sleeps_at, running_agents, reported_at, open_terminals, resources_json, agents_quiet_since)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(instance_id) do update set
      busy = excluded.busy,
      idle_since = excluded.idle_since,
      sleeps_at = excluded.sleeps_at,
      running_agents = excluded.running_agents,
      reported_at = excluded.reported_at,
      open_terminals = excluded.open_terminals,
      resources_json = excluded.resources_json,
      agents_quiet_since = case when excluded.agents_quiet_since is null then null
        else coalesce(cloud_computer_activity.agents_quiet_since, excluded.agents_quiet_since) end
    where excluded.reported_at >= cloud_computer_activity.reported_at
  `).bind(instanceId, report.busy ? 1 : 0, report.idleSince, report.sleepsAt, report.runningAgents, report.reportedAt, openTerminals, resourcesJson,
    hasActiveWork ? null : report.reportedAt).run();
  const kept = (saved.meta?.changes ?? 0) > 0;
  if (kept && (report.runningAgents > 0 || report.activeWork === true)) {
    // Active agents or genuine non-agent work (e.g. a running shell build) always refresh `active_work_at`
    // so uncapped shell builds stay protected in `extendMac` / `handleComputerUse` / `sleepHungComputers`.
    // However, on an unattended timer-driven Free computer (no human `last_active_at` within 90m
    // AND currently timer-driven via `cloud_timer_idle` or an active `timed_wake_streak > 0`),
    // automated cron heartbeats must NOT advance `guard_active_at` or reset `timed_wake_streak` / wake guards
    // (capped Free cron loops still sleep once `timed_wake_streak >= TIMED_WAKE_CAP_FREE`).
    // A merely scheduled future cron in `cloud_wakes` does not mark an interactive session as timer-driven.
    const UNATTENDED_FREE_TIMER_STALE_MS = 90 * 60_000;
    const allowGuardResetSql = `(
      exists (select 1 from cloud_accounts a where a.user_id = c.user_id and (${PAID_RULES_SQL}))
      or (c.last_active_at is not null and ? - c.last_active_at < ${UNATTENDED_FREE_TIMER_STALE_MS})
      or (
        not exists (select 1 from cloud_timer_idle ti where ti.instance_id = c.instance_id)
        and coalesce(g.timed_wake_streak, 0) = 0
      )
    )`;
    await env.DB.prepare(`
      insert into cloud_wake_guards (instance_id, guard_active_at, active_work_at, zero_work_wake_streak, wake_guard_until, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start, updated_at)
      select c.instance_id, case when ${allowGuardResetSql} then ? else null end, ?, 0, null, 0, null, null, ?
      from cloud_computers c
      left join cloud_wake_guards g on g.instance_id = c.instance_id
      where c.instance_id = ? and c.deleted_at is null
      on conflict (instance_id) do update set
        guard_active_at = case
          when excluded.guard_active_at is not null then max(coalesce(cloud_wake_guards.guard_active_at, 0), excluded.guard_active_at)
          else cloud_wake_guards.guard_active_at end,
        active_work_at = max(coalesce(cloud_wake_guards.active_work_at, 0), excluded.active_work_at),
        zero_work_wake_streak = case when excluded.guard_active_at is not null then 0 else cloud_wake_guards.zero_work_wake_streak end,
        wake_guard_until = case when excluded.guard_active_at is not null then null else cloud_wake_guards.wake_guard_until end,
        timed_wake_streak = case when excluded.guard_active_at is not null then 0 else cloud_wake_guards.timed_wake_streak end,
        timed_wake_streak_active_at = case when excluded.guard_active_at is not null then null else cloud_wake_guards.timed_wake_streak_active_at end,
        timed_wake_window_start = case when excluded.guard_active_at is not null then null else cloud_wake_guards.timed_wake_window_start end,
        updated_at = excluded.updated_at
    `).bind(now, now, report.reportedAt, now, instanceId).run().catch((error: unknown) => {
      reportCloudFailure("cloud.activity_wake_guard_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" });
    });
  } else if (kept && report.runningAgents === 0 && report.activeWork === false) {
    // Explicitly clear `active_work_at` once a new brain reports no active work so a stuck brain ages out promptly.
    await env.DB.prepare(`
      update cloud_wake_guards set active_work_at = null, updated_at = ?
      where instance_id = ? and active_work_at is not null
    `).bind(now, instanceId).run().catch((error: unknown) => {
      reportCloudFailure("cloud.activity_wake_guard_clear_failed", { instanceId, message: error instanceof Error ? error.message : "unknown" });
    });
  }
  if (kept && report.drive && isMacRow(computer)) await recordMacLiveDrive(env, instanceId, report.drive, now);
  forgetStatus(env, instanceId, waitUntil);
  return kept;
}

/* ---- The status read ---- */

type EventRow = { delivery_id: string; status: string; at: number; restart_count: number | null };
type ActivityRow = {
  busy: number;
  idle_since: number | null;
  sleeps_at: number | null;
  running_agents: number;
  reported_at: number;
  open_terminals: number | null;
  resources_json: string | null;
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : "unknown";

/** Null when the cache can't open: every read then asks the provider. */
async function openCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  return await caches.open(CACHE_NAME).catch((error: unknown) => {
    logCloud("cloud.computer_status_cache_failed", { step: "open", message: errorMessage(error) });
    return null;
  });
}

/** Drops this colo's kept read, so the next menu reads the change. Never throws. */
function forgetStatus(env: Pick<CloudEnv, "CLOUD_ENVIRONMENT">, instanceId: string, waitUntil?: CloudWaitUntil): void {
  const drop = openCache().then((cache) => cache?.delete(cacheUrl(env, instanceId))).catch((error: unknown) => {
    // The kept read then ages out on its own (`STATUS_CACHE_TTL_S`).
    logCloud("cloud.computer_status_cache_failed", { step: "forget", instanceId, message: errorMessage(error) });
  });
  waitUntil?.(drop);
}

const clampPercent = (value: number): number => Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
const clampBytes = (value: number): number => Math.max(0, Math.round(value));
const positiveOrNull = (value: number | null | undefined): number | null =>
  value != null && Number.isFinite(value) && value > 0 ? value : null;

function verdictsOf(health: CloudInstanceHealth | null): CloudComputerVerdicts | null {
  if (!health) return null;
  if (health.cpu == null && health.memory == null && health.disk == null && health.overall == null) return null;
  return { cpu: health.cpu, memory: health.memory, disk: health.disk, overall: health.overall };
}

function cpuStatusOf(
  metrics: CloudInstanceMetrics | null,
  brainResources: CloudComputerResourcesReport | null,
  computer: Pick<ComputerRow, "cpu">,
): CloudComputerCpuStatus | null {
  const cores = positiveOrNull(metrics?.limits.cpuCores) ?? positiveOrNull(computer.cpu);
  if (metrics?.cpuPercent) {
    return {
      percent: clampPercent(metrics.cpuPercent.value),
      cores,
      at: metrics.cpuPercent.at,
      ...(metrics.cpuHistory.length > 0
        ? { history: metrics.cpuHistory.map((p) => ({ at: p.at, value: clampPercent(p.value) })) }
        : {}),
    };
  }
  if (brainResources) {
    return { percent: brainResources.cpuPercent, cores, at: brainResources.at };
  }
  return null;
}

function memoryStatusOf(
  metrics: CloudInstanceMetrics | null,
  brainResources: CloudComputerResourcesReport | null,
  computer: Pick<ComputerRow, "memory_gb">,
): CloudComputerMemoryStatus | null {
  const fallbackLimit = computer.memory_gb > 0 ? Math.round(computer.memory_gb * 1024 ** 3) : null;
  if (metrics?.memoryBytes) {
    return {
      usedBytes: clampBytes(metrics.memoryBytes.value),
      limitBytes: positiveOrNull(metrics.limits.memoryBytes) ?? fallbackLimit,
      at: metrics.memoryBytes.at,
      ...(metrics.memoryHistory.length > 0
        ? { history: metrics.memoryHistory.map((p) => ({ at: p.at, value: clampBytes(p.value) })) }
        : {}),
    };
  }
  if (brainResources) {
    return {
      usedBytes: brainResources.memoryUsedBytes,
      limitBytes: brainResources.memoryTotalBytes,
      at: brainResources.at,
    };
  }
  return null;
}

/**
 * Server-computed accrued cost for the current awake run so far (milli-credits).
 * Exact (`estimated: false`) when the stretch has not restarted mid-run; accounts
 * for active/past free-wake windows (including delete-owed windows opened after
 * paid time, and charged sign-in waits) and flags `estimated: true` when an
 * earlier billed slice was settled before `computer.awake_since`.
 * `recordedFreeMs`: this run's free time already on its day rows (a move's new
 * computer once the old one went, a window's part of an earlier day).
 */
export function computeRunCost(
  computer: Pick<ComputerRow, "status" | "status_changed_at" | "awake_since" | "multiplier_milli" | "provider" | "free_wake_started_at" | "free_wake_until">,
  running: boolean,
  awakeSince: number | null,
  now: number,
  recordedFreeMs = 0,
): CloudComputerRunCost | null {
  if (!running) return null;
  const runStart = awakeSince ?? computer.awake_since;
  if (runStart == null) return null;
  const fullRate = Math.max(0, computer.multiplier_milli);
  const baseline = computer.status === "running" ? computer.status_changed_at : runStart;
  const hasFreeWindow = computer.free_wake_started_at != null
    && computer.free_wake_until != null
    && computer.free_wake_until > computer.free_wake_started_at;
  const freeStart = hasFreeWindow ? Math.max(runStart, computer.free_wake_started_at!) : 0;
  const freeEnd = hasFreeWindow ? Math.min(now, computer.free_wake_until!) : 0;

  // An active free-wake window bills 0 right now, while preserving any paid slice before it opened (e.g., delete-owed).
  if (computer.free_wake_until != null && computer.free_wake_until > now) {
    const beforeFree = hasFreeWindow && computer.free_wake_started_at! > baseline ? Math.max(0, freeStart - runStart) : 0;
    const paidBeforeFree = Math.max(0, beforeFree - recordedFreeMs);
    return {
      accruedMilli: paidBeforeFree > 0 ? hoursMilliFor(paidBeforeFree, fullRate) : 0,
      rateMilliPerHour: 0,
      computedAt: now,
      estimated: beforeFree > 0,
    };
  }

  if (computer.awake_since == null) return null;
  const openMilli = computer.awake_since <= now ? liveMilli(computer, now) : 0;
  if (computer.awake_since <= baseline) {
    return { accruedMilli: openMilli, rateMilliPerHour: fullRate, computedAt: now, estimated: false };
  }

  // `awake_since` advanced past `status_changed_at` (rate flip, resize, daily settle, or charged sign-in wait).
  // Clamp to `now` so a future `awake_since` never adds unelapsed time, and subtract any unbilled free interval.
  const openAt = Math.min(now, computer.awake_since);
  const priorMs = freeEnd > freeStart
    ? Math.max(0, Math.min(openAt, freeStart) - runStart) + Math.max(0, openAt - Math.max(runStart, freeEnd))
    : Math.max(0, openAt - runStart);
  const priorPaidMs = Math.max(0, priorMs - recordedFreeMs);
  const priorMilli = priorPaidMs > 0 ? hoursMilliFor(priorPaidMs, fullRate) : 0;
  return {
    accruedMilli: openMilli + priorMilli,
    rateMilliPerHour: fullRate,
    computedAt: now,
    // Also when all of it reads free: a day's free time can be an earlier run's (`recordedFreeMsOf`).
    estimated: priorMs > 0,
  };
}

/**
 * The free time written to this run's days; only read when its stretch began
 * anew since it woke, as nothing earlier is counted otherwise. A day holds all
 * its runs together, so an earlier run's free time that day counts too: the
 * figure is an estimate then, and errs to the low side.
 */
async function recordedFreeMsOf(env: Pick<CloudEnv, "DB">, computer: ComputerRow, runStart: number | null): Promise<number> {
  if (runStart == null || computer.awake_since == null || computer.awake_since <= runStart) return 0;
  const row = await env.DB.prepare("select coalesce(sum(free_ms), 0) as ms from cloud_computer_days where instance_id = ? and day >= ?")
    .bind(computer.instance_id, utcDay(runStart)).first<{ ms: number }>();
  return row?.ms ?? 0;
}

/**
 * The status as the provider's events, the tick and the brain left it, with
 * the provider's health and metrics read now (`readComputerStatus` keeps it).
 * A read of a resting computer asks the provider only for its disk.
 */
async function buildComputerStatus(env: Pick<CloudEnv, "DB">, provider: Pick<CloudProvider, "instanceHealth" | "instanceMetrics">, computer: ComputerRow, now: number): Promise<CloudComputerStatus> {
  const id = computer.instance_id;
  const [latest, activity] = await Promise.all([
    env.DB.prepare("select delivery_id, status, at, restart_count from cloud_instance_events where instance_id = ? order by at desc limit 1")
      .bind(id).first<EventRow>(),
    env.DB.prepare("select busy, idle_since, sleeps_at, running_agents, reported_at, open_terminals, resources_json from cloud_computer_activity where instance_id = ?")
      .bind(id).first<ActivityRow>(),
  ]);
  // The webhook's change wins when it is newer than the tick's, and is the
  // tick's own when they agree (with the exact time; the tick sees it up to a
  // minute late). An agreeing event from before the row's change is an older
  // stretch (a delivery in between was missed): the row's own time then
  // stands, and restarts are unknown. Out of order deliveries are ordered by `at`.
  const fromEvent = latest != null && (latest.at > computer.status_changed_at
    || (latest.status === computer.status && latest.at >= computer.status_changed_at - TICK_LAG_MS));
  const status = fromEvent ? latest.status : computer.status;
  const running = status === "running";
  const awakeSince = running ? (fromEvent ? latest.at : computer.status_changed_at) : null;
  const [recordedFreeMs, health, metrics] = await Promise.all([
    running ? recordedFreeMsOf(env, computer, awakeSince) : Promise.resolve(0),
    running ? provider.instanceHealth(id).catch((error: unknown): CloudInstanceHealth | null => {
      logCloud("cloud.computer_health_read_failed", { instanceId: id, message: error instanceof Error ? error.message : "unknown" });
      return null;
    }) : Promise.resolve(null),
    provider.instanceMetrics(id).catch((error: unknown): CloudInstanceMetrics | null => {
      logCloud("cloud.computer_metrics_read_failed", { instanceId: id, message: error instanceof Error ? error.message : "unknown" });
      return null;
    }),
  ]);
  const base = running && fromEvent ? latest.restart_count : null;
  const restarts = base != null && health?.restartCount != null ? Math.max(0, health.restartCount - base) : null;
  // A report from before this stretch awake (the last one before a sleep) says nothing about now.
  const fresh = running && activity != null && awakeSince != null && activity.reported_at >= awakeSince - REPORT_CLOCK_SKEW_MS;
  const rawResources = fresh ? storedResourcesOf(activity.resources_json, id) : null;
  const brainResources = rawResources && awakeSince != null && rawResources.at >= awakeSince - REPORT_CLOCK_SKEW_MS ? rawResources : null;
  const memory: CloudResourcePressure | null = health?.memory ?? null;
  return {
    instanceId: id,
    status,
    awakeSince,
    activity: fresh
      ? {
          busy: activity.busy === 1,
          idleSince: activity.idle_since,
          sleepsAt: activity.sleeps_at,
          runningAgents: activity.running_agents,
          reportedAt: activity.reported_at,
          ...(activity.open_terminals != null ? { openTerminals: activity.open_terminals } : {}),
        }
      : null,
    restarts,
    memory,
    outOfMemory: health?.oomSuspected === true,
    disk: isMacRow(computer) ? macDiskOf(computer)
      : metrics?.diskBytes ? { usedBytes: metrics.diskBytes.value, limitBytes: metrics.limits.diskBytes, at: metrics.diskBytes.at } : null,
    verdicts: verdictsOf(health),
    cpu: running ? cpuStatusOf(metrics, brainResources, computer) : null,
    memoryUsage: running ? memoryStatusOf(metrics, brainResources, computer) : null,
    runCost: computeRunCost(computer, running, awakeSince, now, recordedFreeMs),
    readAt: now,
  };
}

/** A Mac's drive from this run's own report only; null while it isn't running or before this run's first report. */
function macDiskOf(computer: ComputerRow): CloudComputerStatus["disk"] {
  const live = macLiveDrive(computer);
  return live ? { usedBytes: live.usedBytes, limitBytes: live.totalBytes, at: live.at } : null;
}

/** `GET /cloud/instances/:id/status`, kept a few seconds in this colo so several open menus share one provider read. */
export async function readComputerStatus(
  env: Pick<CloudEnv, "DB" | "CLOUD_ENVIRONMENT">,
  provider: Pick<CloudProvider, "instanceHealth" | "instanceMetrics">,
  computer: ComputerRow,
  now: number,
): Promise<CloudComputerStatus> {
  const cache = await openCache();
  const url = cacheUrl(env, computer.instance_id);
  if (cache) {
    const hit = await cache.match(url).catch((error: unknown) => {
      logCloud("cloud.computer_status_cache_failed", { step: "match", instanceId: computer.instance_id, message: errorMessage(error) });
      return undefined;
    });
    const kept = hit ? await hit.json().catch((error: unknown) => {
      logCloud("cloud.computer_status_cache_failed", { step: "read", instanceId: computer.instance_id, message: errorMessage(error) });
      return null;
    }) as CloudComputerStatus | null : null;
    if (kept && kept.instanceId === computer.instance_id) return kept;
  }
  const status = await buildComputerStatus(env, provider, computer, now);
  if (cache) {
    await cache.put(url, new Response(JSON.stringify(status), {
      headers: { "content-type": "application/json", "cache-control": `max-age=${STATUS_CACHE_TTL_S}` },
    })).catch((error: unknown) => {
      logCloud("cloud.computer_status_cache_failed", { step: "put", instanceId: computer.instance_id, message: errorMessage(error) });
    });
  }
  return status;
}
