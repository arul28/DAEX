import * as Sentry from "@sentry/cloudflare";
import { accountDistinctId, uuidFromSeed } from "../sinkUtils";
import type { CloudBackupFailurePhase, CloudRestoreResult, CloudFreeModelsErrorCode, CloudPlanId, CloudTierId } from "./contract";
import { isDeletedAccountKey } from "./deletedAccount";
import type { GithubAppClientKind, GithubAppClientReturnStatus, GithubAppConnectMode, GithubAppSetupAction } from "../githubApp/contract";
import { readClerkUser } from "./email";
import { admitThrottledReport, logCloud, registerRateLimitTelemetry, reportOutage, sendCloudFailure, type CloudDb, type CloudEnv } from "./store";

/**
 * ADE Cloud's server-side product analytics (docs/logging.md, "ADE Cloud
 * (server-side)"). The Worker is where every create, grow, refusal and plan
 * change is decided, for every client version and for work nobody watches,
 * so it records them, not the apps.
 *
 * Closed names and values only: no instance id, name, size in numbers, price,
 * message or Stripe id. A disk's size and what a day cost DAEX go as closed
 * buckets (`cloudDiskBucket`, `cloudCostBucket`); the owner's exact numbers are
 * in `cloud_account_days` (`costReport.ts`). The distinct id is the same account hash the apps
 * identify with, and `is_internal` marks DAEX's own accounts
 * (`sendAccountEvent`). The uuid comes from the account, the action, a key and a
 * time bucket, so a retry or a repeat inside the bucket stays one event.
 */

export type CloudAction = "create" | "move" | "copy" | "tier_change" | "grow" | "delete" | "plan_change" | "refused" | "survey_reward" | "owner_bonus";
/** Who an action came from. `stripe_backstop`: a plan change the Stripe backstop applied for an event that never came; `owner`: the owner tool. */
export type CloudActionOrigin = "person" | "agent" | "system" | "stripe_backstop" | "owner";
/** The refusals worth counting, as the codes and reasons the routes answer with. */
export type CloudRefusal =
  | "out_of_hours"
  | "free_github_hold"
  /** Past the hidden cap on computers awake at once (never a plan limit). */
  | "awake_cap"
  /** Past the plan's computer limit (Pricing v2, `computer_limit`). */
  | "computer_limit"
  /** An outside agent (ADE MCP) starting ADE Cloud work on the free plan (`outside_agent_free_plan`). */
  | "outside_agent_free"
  | "tier_limit"
  /** Past the disk a Free account's computers may hold together (`FREE_PLAN_DISK_GB`). */
  | "plan_disk"
  | "owner_limit"
  | "over_plan_limits";

export type CloudSnapshotMode = "warm" | "cold_queued" | "cold" | "none";

export type CloudActionEvent = {
  action: CloudAction;
  plan: CloudPlanId;
  origin: CloudActionOrigin;
  /** True when the account is on an owner-gifted plan (non-paying), so PostHog can separate gifted use from paying customers. */
  comp?: boolean;
  /** Explicit person-property update (`cloud_comp`) on comp transitions (gift granted, revoked, expired, or replaced by Stripe). */
  setCompPerson?: boolean;
  /** The computer's size in the main list; `other` for a size with no tier. */
  tier?: CloudTierId | "other" | null;
  refusal?: CloudRefusal;
  /** What was refused. */
  refusedAction?: CloudRefusedAction;
  /** Closed per-repo warm snapshot mode on computer creates (`warm` | `cold_queued` | `cold` | `none`). */
  cloudSnapshot?: CloudSnapshotMode;
};

export type CloudRefusedAction = "create" | "move" | "copy" | "tier_change" | "grow" | "wake";

/** Holds a promise past the response, when the Worker gave a way to. */
export type CloudWaitUntil = ((promise: Promise<unknown>) => void) | undefined;

const CAPTURE_TIMEOUT_MS = 2_000;
const HOUR_MS = 60 * 60_000;
const BUILD_ATTEMPT_MS = 10 * 60_000;
const MINUTE_MS = 60_000;

/** What a capture reads: PostHog's token and host, and Clerk's key for `is_internal`. */
type AnalyticsEnv = Pick<CloudEnv, "POSTHOG_PROJECT_TOKEN" | "POSTHOG_HOST" | "CLERK_SECRET_KEY">;

/** One event to PostHog's capture API; nothing without a token. Throws when PostHog can't be reached. */
export async function sendAnalyticsEvent(env: AnalyticsEnv, body: Record<string, unknown>): Promise<boolean> {
  const token = env.POSTHOG_PROJECT_TOKEN?.trim();
  if (!token) return true;
  const host = (env.POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(/\/+$/, "");
  const response = await fetch(`${host}/i/v0/e/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: token, ...body }),
    signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
  });
  if (!response.ok) {
    logCloud("cloud.analytics_capture_failed", { status: response.status });
    return false;
  }
  return true;
}

/** The distinct id for an owner-wide event that belongs to no account (a cap threshold). */
const SERVER_DISTINCT_ID = "ade-cloud-server";

const INTERNAL_KEPT_MS = 10 * MINUTE_MS;
const INTERNAL_KEYS_MAX = 1_000;
/**
 * Answers this isolate keeps (no answer: a minute), so a client that retries in a loop costs Clerk one read.
 * Settled answers only: a request never waits on I/O another request started, so overlapping events each read.
 */
const internalAccounts = new Map<string, { internal: boolean | null; until: number }>();

function keptInternal(userId: string): { internal: boolean | null } | undefined {
  const kept = internalAccounts.get(userId);
  return kept && kept.until > Date.now() ? kept : undefined;
}

/** Whether the account is DAEX's own (`hasInternalFlag`), or null when Clerk gave no answer. */
async function isInternalAccount(env: AnalyticsEnv, userId: string): Promise<boolean | null> {
  const kept = keptInternal(userId);
  if (kept) return kept.internal;
  const user = await readClerkUser(env, userId).catch(() => null);
  // A read with no answer never takes back what an overlapping one learned.
  const internal = user ? user.internal : keptInternal(userId)?.internal ?? null;
  if (internal === null) logCloud("cloud.analytics_internal_unread");
  if (internalAccounts.size >= INTERNAL_KEYS_MAX) internalAccounts.clear();
  internalAccounts.set(userId, { internal, until: Date.now() + (internal === null ? MINUTE_MS : INTERNAL_KEPT_MS) });
  return internal;
}

/**
 * One event on an account's distinct id, or on the server's (`userId` null).
 * Adds `is_internal`, which the dashboards filter on, by the rule the sign-up
 * uses. An event about the server, or with no answer from Clerk, goes without it.
 */
async function sendAccountEvent(
  env: AnalyticsEnv,
  userId: string | null,
  event: { event: string; uuid: string; timestamp: string; properties: Record<string, unknown> },
): Promise<boolean> {
  const internal = userId ? await isInternalAccount(env, userId) : null;
  return sendAnalyticsEvent(env, {
    ...event,
    distinct_id: userId ? await accountDistinctId(userId) : SERVER_DISTINCT_ID,
    properties: { ...event.properties, ...(internal === null ? {} : { is_internal: internal }) },
  });
}

/**
 * The runtime's own `waitUntil`, from the Worker's entry (`index.ts`): a caller far from the request often has none,
 * and an event nobody holds is cut off with the invocation. Unset in a benchmark, where nothing cuts it off.
 */
let runtimeWaitUntil: CloudWaitUntil;
export function holdAnalyticsWith(waitUntil: NonNullable<CloudWaitUntil>): void {
  runtimeWaitUntil = waitUntil;
  registerRateLimitTelemetry((env, userId, bucket, now) => {
    captureCloudSafety(env as AnalyticsEnv, undefined, userId === "*" ? null : userId, "bucket_rate_limited", bucket, now, { bucket });
  });
}

function hold(waitUntil: CloudWaitUntil, work: Promise<void>): void {
  // Analytics never fails a request or a tick.
  const quiet = work.catch((error: unknown) => {
    logCloud("cloud.analytics_capture_failed", { message: error instanceof Error ? error.name : "unknown" });
  });
  (waitUntil ?? runtimeWaitUntil)?.(quiet);
}

type WorkReason = CloudRestoreResult | "backup_not_current" | "backup_never_saved" | "backup_incomplete"
  | "prepare_stop_failed" | "backup_unsupported" | "computer_awake" | "computer_deleting" | "work_changed"
  | "other" | "too_large" | "read_failed" | "save_failed" | "older_version" | "ignored_not_saved"
  | "free_check" | "free_push" | "free_recheck"
  | "not_found" | "exception" | "without_copy" | "gone" | "without_computer" | "after_retry";

export type BackupSaveFailure =
  | { code: "lane_failed"; step: Exclude<CloudBackupFailurePhase, "interrupted"> }
  | { code: "report_incomplete"; step: "report" }
  | { code: "fingerprint_missing" | "backup_missing" | "fingerprint_mismatch"; step: "verify" };

// The cached SDK compares consecutive messages without tags or a time limit. A later hourly report
// can be identical, so alternate between two fixed forms when the same failure recurs.
let lastBackupTitle = "";

export function workPlatform(owner: { type?: string | null; provider?: string | null }) {
  return owner.provider === "nomac" || owner.type === "mac" ? "mac" : owner.type ? "linux" : "unknown";
}

/** Closed values only. A report id deduplicates upload retries. No paths, instance ids or exception text in properties. */
export function captureCloudWork(
  env: CloudDb & AnalyticsEnv, owner: { user_id: string; type?: string | null; provider?: string | null },
  action: "save" | "save_before_delete" | "delete" | "free" | "restore_listing" | "restore_files" | "restore_extras",
  outcome: "completed" | "failed" | "held" | "pending" | "partial" | "current",
  reason: WorkReason | null, now: number, reportId?: string, saveFailures?: readonly BackupSaveFailure[],
): void {
  // Even a synchronous SDK or waitUntil error must leave the original result intact.
  try {
    if (isDeletedAccountKey(owner.user_id)) return;
    const platform = workPlatform(owner);
    if (action === "save" && outcome === "failed" && saveFailures) {
      const event = "cloud.backup_save_failed";
      for (const { code, step } of saveFailures) {
        if (!admitThrottledReport([event, platform, code, step].join(":"), now)) continue;
        try {
          const title = `${event}: ${platform} ${code} (${step})`;
          lastBackupTitle = lastBackupTitle === title ? `${title} (repeat)` : title;
          const tags = { area: "cloud", component: platform, failure_code: code, failure_step: step };
          Sentry.withScope(scope => {
            scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment }, hint) => {
              // Attachments travel beside the event. Leave the caller's scope intact for other captures.
              hint.attachments = [];
              return {
                event_id, timestamp, platform, release, dist, environment,
                message: event, level: "warning", fingerprint: [event],
                tags: { worker: "ade-account-directory", ...tags },
              };
            });
            Sentry.captureMessage(lastBackupTitle, { level: "warning", fingerprint: [event], tags });
          });
        } catch {
          // A broken SDK must not prevent the existing PostHog report or the other phases.
        }
      }
    }
    // A blocked deletion is normally the safety check doing its job. Count bursts even without PostHog.
    if (outcome === "held" && (reason === "backup_never_saved" || reason === "backup_not_current" || reason === "backup_incomplete" || reason === "backup_unsupported")) {
      // The window may mix causes and operations. These tags describe only the triggering refusal.
      hold(undefined, reportOutage(env, "cloud.backup_refusals_spike", { component: platform, code: reason, step: action }, now,
        { key: "cloud_backup_refusals_" + platform, windowMs: 10 * MINUTE_MS }));
    }
    if (action.startsWith("restore_") && (outcome === "failed" || outcome === "partial")) {
      const event = outcome === "partial" ? "cloud.restore_incomplete" : "cloud.restore_failed";
      const meta = { component: platform, step: action, code: reason };
      logCloud(event, meta);
      if (admitThrottledReport([event, platform, action, reason].join(":"))) sendCloudFailure(event, meta);
    }
    if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
    hold(undefined, (async () => {
      await sendAccountEvent(env, owner.user_id, {
        event: "ade_cloud_work",
        uuid: reportId ? await uuidFromSeed(["cloud-work", owner.user_id, action, outcome, reason, reportId].join(":")) : crypto.randomUUID(),
        timestamp: new Date(now).toISOString(),
        properties: { client: "account", action, outcome, platform, ...(reason ? { reason } : {}), $geoip_disable: true },
      });
    })());
  } catch {
    logCloud("cloud.work_capture_failed", { action, outcome });
  }
}

/** Never forward an open-ended error code from the provider. */
export function workRefusal(code: string): WorkReason {
  switch (code) {
    case "backup_not_current": case "backup_never_saved": case "backup_incomplete":
    case "prepare_stop_failed": case "backup_unsupported": case "computer_awake":
    case "computer_deleting": case "work_changed": return code;
    default: return "other";
  }
}

/**
 * One `ade_cloud_action`. `key` names what it was done to (an instance id,
 * hashed into the uuid and never sent). A refusal is one event per account,
 * refusal and hour; anything else one per account, action, key and minute.
 */
export function captureCloudAction(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: CloudActionEvent, key: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucketMs = event.action === "refused" ? HOUR_MS : MINUTE_MS;
  const bucket = Math.floor(now / bucketMs) * bucketMs;
  const seedKey = event.action === "refused" ? `${event.refusal}` : key;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_action",
      uuid: await uuidFromSeed(`ade-cloud-action-v1:${userId}:${event.action}:${seedKey}:${bucket}`),
      timestamp: new Date(bucket).toISOString(),
      properties: {
        client: "account",
        action: event.action,
        plan: event.plan,
        origin: event.origin,
        ...(event.comp ? { comp: true } : {}),
        ...(event.setCompPerson !== undefined ? { $set: { cloud_comp: event.setCompPerson } } : {}),
        ...(event.tier ? { tier: event.tier } : {}),
        ...(event.refusal ? { refusal: event.refusal } : {}),
        ...(event.refusedAction ? { refused_action: event.refusedAction } : {}),
        ...(event.cloudSnapshot ? { cloud_snapshot: event.cloudSnapshot } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/** One request's analytics: who, which plan, from where, about what. */
export type CloudActionTracker = {
  /** Records an action that happened. */
  track: (event: Pick<CloudActionEvent, "action" | "tier" | "cloudSnapshot">) => void;
  /** Records a refusal of `refusedAction` and hands its response back to return. */
  refuse: <T>(refused: { response: T; refusal: CloudRefusal }) => T;
};

export function cloudActionTracker(args: {
  env: CloudEnv;
  waitUntil: CloudWaitUntil;
  userId: string;
  plan: CloudPlanId;
  comp?: boolean;
  origin: CloudActionOrigin;
  /** What it was done to, hashed into the uuid. */
  key: string;
  refusedAction: CloudRefusedAction;
  now: number;
}): CloudActionTracker {
  const { env, waitUntil, userId, plan, comp, origin, key, refusedAction, now } = args;
  return {
    track: (event) => captureCloudAction(env, waitUntil, userId, { ...event, plan, ...(comp ? { comp: true } : {}), origin }, key, now),
    refuse: (refused) => {
      captureCloudAction(env, waitUntil, userId, { action: "refused", refusal: refused.refusal, refusedAction, plan, ...(comp ? { comp: true } : {}), origin }, key, now);
      return refused.response;
    },
  };
}

/** Counts a day's power changes can reach; more reads as this many. */
const DAY_COUNT_CAP = 1000;

/** A disk's size, in the steps the idle cleanup treats alike (`CLOUD_IDLE_DISK_DAYS`; disks are multiples of 4 GB). */
export type CloudDiskBucket = "none" | "0-20" | "24-40" | "44+";
export const cloudDiskBucket = (gb: number): CloudDiskBucket => (gb > 40 ? "44+" : gb > 20 ? "24-40" : gb > 0 ? "0-20" : "none");

/** What a day cost DAEX, in dollars. */
export type CloudCostBucket = "0" | "under_0.01" | "0.01-0.10" | "0.10-1" | "1+";
export const cloudCostBucket = (micros: number): CloudCostBucket =>
  (micros <= 0 ? "0" : micros < 10_000 ? "under_0.01" : micros < 100_000 ? "0.01-0.10" : micros < 1_000_000 ? "0.10-1" : "1+");

/** The part of a day's cost that was the biggest. */
type CloudCostDriver = "compute" | "disk" | "snapshots" | "phone" | "none";

/** What the day's report found for the account (`cloud_account_days`); absent when the report didn't run. */
export type CloudDayCost = { computeMicros: number; diskMicros: number; snapshotMicros: number; phoneMicros: number; unknownSnapshots: number; containers: number; vms: number };

export type CloudDayCounts = { wakes: number; sleeps: number; stops: number; starts: number; computers: number; largestDiskGb: number; cost: CloudDayCost | null };

function costDriverOf(cost: CloudDayCost): CloudCostDriver {
  const parts: Array<[CloudCostDriver, number]> = [["compute", cost.computeMicros], ["disk", cost.diskMicros], ["snapshots", cost.snapshotMicros], ["phone", cost.phoneMicros]];
  const [driver, micros] = parts.reduce((most, part) => (part[1] > most[1] ? part : most));
  return micros > 0 ? driver : "none";
}

/**
 * One `ade_cloud_day` per account and UTC day, from the daily run: how often
 * its computers woke and slept, and what the day cost by kind. An account
 * whose computers slept all day has one too: its disks cost all the same.
 */
export function captureCloudDay(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, day: string, plan: CloudPlanId, counts: CloudDayCounts, comp = false): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const cap = (value: number) => Math.min(DAY_COUNT_CAP, Math.max(0, Math.floor(value)));
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_day",
      uuid: await uuidFromSeed(`ade-cloud-day-v1:${userId}:${day}`),
      timestamp: `${day}T12:00:00.000Z`,
      properties: {
        client: "account",
        plan,
        ...(comp ? { comp: true } : {}),
        wakes: cap(counts.wakes),
        sleeps: cap(counts.sleeps),
        stops: cap(counts.stops),
        starts: cap(counts.starts),
        computers: cap(counts.computers),
        largest_disk: cloudDiskBucket(counts.largestDiskGb),
        ...(counts.cost ? {
          containers: cap(counts.cost.containers),
          full_computers: cap(counts.cost.vms),
          compute_cost: cloudCostBucket(counts.cost.computeMicros),
          disk_cost: cloudCostBucket(counts.cost.diskMicros),
          snapshot_cost: cloudCostBucket(counts.cost.snapshotMicros),
          phone_cost: cloudCostBucket(counts.cost.phoneMicros),
          cost_driver: costDriverOf(counts.cost),
          unsized_snapshots: cap(counts.cost.unknownSnapshots),
        } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- Referrals and the free plan per computer (`referrals.ts`, `freePlan.ts`) ---- */

/** One step of a referral. No code, email or other account's id is ever sent. */
export type CloudReferralStep = "code_entered" | "reward_paid" | "reward_refused" | "cap_reached";

export type CloudReferralEvent = {
  step: CloudReferralStep;
  /** `code_entered`: whether it was taken. */
  result?: "accepted" | "refused";
  /** Why a code or a reward was refused (`CloudInviteRefusalReason`, or `friend_computer_used` | `same_computer`). */
  reason?: string;
  /** `reward_paid`: which side this account is, and whether the referrer got theirs too. */
  role?: "friend" | "referrer";
  referrerRewarded?: boolean;
};

/**
 * One `ade_cloud_referral` per account, step and `key` (hashed into the uuid,
 * never sent) and hour, so a retry stays one event.
 */
export function captureCloudReferral(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: CloudReferralEvent, key: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = Math.floor(now / HOUR_MS) * HOUR_MS;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_referral",
      uuid: await uuidFromSeed(`ade-cloud-referral-v1:${userId}:${event.step}:${event.result ?? ""}:${event.reason ?? ""}:${key}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        step: event.step,
        ...(event.result ? { result: event.result } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.role ? { role: event.role } : {}),
        ...(event.referrerRewarded !== undefined ? { referrer_rewarded: event.referrerRewarded } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

export type CloudPromoEvent = {
  /** `redeemed`: accepted. `refused`: not accepted. `paid`: the credits landed. `payout_refused`: they can't. */
  step: "redeemed" | "refused" | "paid" | "payout_refused";
  /** A code DAEX made (`cloud_promo_codes`), never what a person typed. */
  code?: string;
  milli?: number;
  /** Why it was refused (`CloudInviteRefusalReason`). */
  reason?: string;
  /** How the code arrived: a person's app, or the sign-up that carried it. */
  via?: "app" | "sign_up";
};

/** One `ade_cloud_promo_code` per account, step, code and reason, and hour for a refusal, so a retry stays one event. */
export function captureCloudPromo(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: CloudPromoEvent, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = event.step === "refused" ? Math.floor(now / HOUR_MS) * HOUR_MS : 0;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_promo_code",
      uuid: await uuidFromSeed(`ade-cloud-promo-v1:${userId}:${event.step}:${event.code ?? ""}:${event.reason ?? ""}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        step: event.step,
        ...(event.code ? { promo_code: event.code } : {}),
        ...(event.milli !== undefined ? { credits_milli: event.milli } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.via ? { via: event.via } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/**
 * - `claimed`: a computer's free plan went to this account.
 * - `restored`: an account refused before claimed a computer of its own.
 * - `refused`: the computer already gave another account its free hours.
 * - `id_unreadable`: the computer couldn't read its OS id, so nothing was claimed.
 * - `unclaimed_use`: free hours used with no computer seen (phone or MCP only).
 * The GitHub rules (`freePlanGithub.ts`):
 * - `github_missing`: free hours held, no GitHub connected.
 * - `github_too_new`: held, the GitHub account is younger than 30 days.
 * - `github_used`: held, that GitHub account already gives another ADE account its free plan.
 * - `github_check_failed`: held while GitHub couldn't be asked (tried again later).
 * - `github_released`: a hold cleared, so the free hours came back.
 * - `github_claimed`: this account's GitHub account now holds its free plan.
 * - `card_unlock_started`: the person opened the card page (no charge) for a too-new GitHub account.
 * - `card_unlocked`: a card saved with no charge unlocked a too-new GitHub account.
 * - `card_refused`: the card was saved, but it already unlocked another account or is blocked.
 * - `card_unlock_incomplete`: the card page was left, or its bank check failed, with no card saved (seen by the
 *   Stripe backstop, an hour or more later; dated when the page opened).
 * - `card_unlock_not_succeeded`: the card page finished, but Stripe didn't save the card.
 * Free's Small with sponsored cards (`sponsoredSmall.ts`), counted only when a Small computer's rate moved:
 * - `small_lapsed`: its yes had no US look for 7 days, so its Small computers went on credits (the minute
 *   tick, or a switch or test-plan change that re-rated them).
 * - `small_restored`: a US look (or a US yes over a lapsed one) made them free again (after a lapse, or a yes
 *   given outside the US).
 * The step implies a yes; it carries no country or network.
 */
export type CloudFreePlanStep =
  | "claimed" | "restored" | "refused" | "id_unreadable" | "unclaimed_use"
  | "github_missing" | "github_too_new" | "github_used" | "github_check_failed" | "github_released" | "github_claimed" | "card_unlock_started" | "card_unlocked"
  | "card_refused" | "card_unlock_incomplete" | "card_unlock_not_succeeded"
  | "small_lapsed" | "small_restored";

/** One `ade_cloud_free_plan` per account, step and day. The computer's id is never sent. */
export function captureCloudFreePlan(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, step: CloudFreePlanStep, platform: string | null, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const day = Math.floor(now / (24 * HOUR_MS)) * 24 * HOUR_MS;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_free_plan",
      uuid: await uuidFromSeed(`ade-cloud-free-plan-v1:${userId}:${step}:${day}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        step,
        ...(platform ? { platform } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- The account's GitHub App connect (`githubApp/routes.ts`) ---- */

/**
 * - `started`: a connect opened GitHub (`connect_mode`: `install_and_auth`, GitHub's
 *   one-screen Install & Authorize; `oauth_reauth`, the sign-in alone).
 * - `returned`: GitHub sent the person back (`status`: `ok`, `denied`, `error`,
 *   `expired`, or `requested` when an organization's owners must approve; `setup_action`
 *   after the install page).
 * - `connected`: the person confirmed and the account's grant is saved.
 * Never a GitHub login, an installation id, a repository or a token.
 */
export type GithubAppConnectStep = "started" | "returned" | "connected";

export type GithubAppConnectEvent = {
  step: GithubAppConnectStep;
  client: GithubAppClientKind;
  connectMode: GithubAppConnectMode;
  status?: GithubAppClientReturnStatus;
  setupAction?: GithubAppSetupAction | null;
};

/** One `ade_github_app_connect` per account, step and sign-in (`signInId`, hashed into the uuid, never sent). */
export function captureGithubAppConnect(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  userId: string,
  event: GithubAppConnectEvent,
  signInId: string,
  now: number,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_github_app_connect",
      uuid: await uuidFromSeed(`ade-github-app-connect-v1:${userId}:${event.step}:${signInId}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: event.client,
        step: event.step,
        connect_mode: event.connectMode,
        ...(event.status ? { status: event.status } : {}),
        ...(event.setupAction ? { setup_action: event.setupAction } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- A cloud start's provider sign-in step (`signIns.ts`, `launches.ts`) ---- */

/**
 * - `shown`: a launch reached its provider sign-in step.
 * - `code_sent` / `code_refused`: a code pasted from the provider's page, and the computer refusing it.
 * - `signed_in`: the step ended signed in and the chat starts.
 * - `timed_out`: the computer gave up at the end of the wait.
 * - `cancelled`: the person cancelled the start in the step.
 * - `free_model`: the chat started on DAEX Free Models instead.
 */
export type CloudSignInStep = "shown" | "code_sent" | "code_refused" | "signed_in" | "timed_out" | "cancelled" | "free_model" | "switched_model";
/** Which screen acted; `computer` for the computer's own reports. */
export type CloudSignInClient = "desktop" | "web" | "ios" | "computer";

/**
 * One `ade_cloud_sign_in_step` per account, step and `key` (a launch or a sign-in job, hashed into the
 * uuid, never sent): the provider and the client only. Never a link, a code or any text.
 */
export function captureCloudSignInStep(
  env: CloudEnv,
  waitUntil: CloudWaitUntil | undefined,
  userId: string,
  event: { step: CloudSignInStep; provider: string | null; client: CloudSignInClient },
  key: string,
  now: number,
): void {
  if (!waitUntil || !env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_sign_in_step",
      uuid: await uuidFromSeed(`ade-cloud-sign-in-step-v1:${userId}:${event.step}:${key}:${event.step === "code_sent" || event.step === "code_refused" ? now : ""}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: event.client,
        step: event.step,
        ...(event.provider ? { provider: event.provider } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- Idle cleanup (`idleCleanup.ts`) ---- */

/**
 * - `warned`: the first warning went out (email and in-app).
 * - `emailed`: a follow-up email (free: about 6 hours before; paid: one a day).
 * - `saved`: every lane's work was saved (a lane backup) before the delete.
 * - `push_refused`: a lane's work wasn't saved, so the computer was kept (the old name stays for the dashboards).
 * - `deleted`: the computer was deleted; its lane stays.
 * - `kept`: the person kept it after a warning (`how`: `button`, `used`,
 *   `hours_back`, or `scheduled`: it has a timed wake-up booked).
 * - `failed`: an ADE-side failure that didn't keep the computer for good
 *   (`reason`: `email_failed`, `delete_failed`, `run_failed`); retried later.
 */
export type CloudIdleCleanupStep = "warned" | "emailed" | "saved" | "push_refused" | "deleted" | "kept" | "failed";

export type CloudIdleCleanupEvent = {
  step: CloudIdleCleanupStep;
  plan: CloudPlanId;
  comp?: boolean;
  /** `push_refused` and `failed`: the closed code (`push_left_work`, `prepare_stop_failed`, `wake_timeout`, `delete_failed` ...). */
  reason?: string;
  /** `kept`: how. */
  how?: "button" | "used" | "hours_back" | "scheduled";
  /** `warned` and `deleted`: the computer's disk, which sets how many days it had. */
  disk?: CloudDiskBucket;
};

/** One `ade_cloud_idle_cleanup` per account, step, computer (hashed into the uuid, never sent) and hour. */
export function captureCloudIdleCleanup(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: CloudIdleCleanupEvent, key: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = Math.floor(now / HOUR_MS) * HOUR_MS;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_idle_cleanup",
      uuid: await uuidFromSeed(`ade-cloud-idle-cleanup-v1:${userId}:${event.step}:${key}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        step: event.step,
        plan: event.plan,
        ...(event.comp ? { comp: true } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.how ? { how: event.how } : {}),
        ...(event.disk ? { disk: event.disk } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- Safety (`blocks.ts`, `safety.ts`, `costReport.ts`) ---- */

/**
 * - `first_chat`: the account's first saved cloud chat part (once).
 * - `free_cap_50` / `free_cap_80` / `free_cap_100`: free use this month passed that share of the owner's cap (owner-wide, once a month each).
 * - `free_cap_refused`: a free account's new computer or disk grow was refused at the cap.
 * - `blocked` / `unblocked`: the owner blocked or unblocked the account.
 * - `card_reused`: a card that already unlocked free hours on another account was tried again.
 * - `blocked_returned`: a blocked GitHub account or card came back on this account.
 * - `rate_limited`: too many new computers or launches in an hour.
 * - `creates_paused`: a new computer or launch refused by the owner's kill switch.
 * - `signup_burst`: sign-ups from one address reached the hourly alarm.
 * - `ad_cloud_request`: under Pricing v3, a proof or ad request came from the network of the account's own cloud computers and didn't count (`adPrice.ts`; once a week per account).
 * - `ad_cloud_network`: under Pricing v3, a proof came from DAEX Cloud's network but none of the account's computers (a VPN there) and counted (`adPrice.ts`; once a week per account).
 * - `small_cloud_look`: a US look or yes that keeps Free's Small free came from ADE Cloud's network (the account's own computers', or one an ADE Cloud computer joined from) (`sponsoredSmall.ts`; once a week per account).
 */
export type CloudSafetyStep =
  | "first_chat"
  | "free_cap_50" | "free_cap_80" | "free_cap_100" | "free_cap_refused"
  | "blocked" | "unblocked" | "card_reused" | "blocked_returned"
  | "rate_limited" | "creates_paused" | "signup_burst" | "small_cloud_look" | "ad_cloud_request" | "ad_cloud_network"
  | "unverified_backstop_warn" | "unverified_backstop_tripped"
  | "free_github_gate_admitted" | "unverified_ip_rate_limited"
  | "burst_hold" | "blocked_email_domain" | "blocked_route_hit"
  | "scripted_ad_scraper" | "synthetic_chat_cap" | "bucket_rate_limited"
  | "zero_fill_cooldown" | "zero_fill_sustained_pause" | "zero_fill_recovered"
  | "ad_price_zero_fill_refused"
  | "fallback_spend_warn" | "fallback_hard_cap";

export type CloudSafetyOperation =
  | "hosted_create" | "cloud_create" | "free_model_turn"
  | "cloud_launch" | "cloud" | "automation" | "phone_build"
  | "account_projects" | "git_proxy" | "voice" | "surveys" | "updates"
  | "ad_proof" | "gravity" | "free_models" | "signup" | "secondary_account";

export type CloudSafetyExtra = {
  spendMicros?: number;
  activeAccountCount?: number;
  operation?: CloudSafetyOperation;
  bucket?: string;
};

/** In-isolate hourly dedup for `captureCloudSafety` so busy minutes or retry floods never emit redundant PostHog fetches. */
const safetySent = new Set<string>();
const SAFETY_SENT_MAX = 1_000;

/** One `ade_cloud_safety` per account (or the server), step, `key` (hashed into the uuid, never sent) and hour. */
export function captureCloudSafety(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  userId: string | null,
  step: CloudSafetyStep,
  key: string,
  now: number,
  extra?: CloudSafetyExtra,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = Math.floor(now / HOUR_MS) * HOUR_MS;
  const dedupKey = `${userId ?? SERVER_DISTINCT_ID}:${step}:${key}:${bucket}`;
  if (safetySent.has(dedupKey)) return;
  if (safetySent.size >= SAFETY_SENT_MAX) safetySent.clear();
  safetySent.add(dedupKey);
  // A deleted account's key is no person: its event counts for nobody.
  const person = userId && isDeletedAccountKey(userId) ? null : userId;
  hold(waitUntil, (async () => {
    try {
      const ok = await sendAccountEvent(env, person, {
        event: "ade_cloud_safety",
        uuid: await uuidFromSeed(`ade-cloud-safety-v1:${dedupKey}`),
        // The bucket's own time: PostHog drops a repeat across isolates by its uuid and its time.
        timestamp: new Date(bucket).toISOString(),
        properties: {
          client: "account",
          step,
          ...(extra?.spendMicros != null && Number.isFinite(extra.spendMicros) ? { spend_micros: Math.max(0, Math.round(extra.spendMicros)) } : {}),
          ...(extra?.activeAccountCount != null && Number.isFinite(extra.activeAccountCount) ? { active_account_count: Math.max(0, Math.round(extra.activeAccountCount)) } : {}),
          ...(extra?.operation ? { operation: extra.operation } : {}),
          ...(extra?.bucket ? { bucket: extra.bucket } : {}),
          ...(person ? {} : { $process_person_profile: false }),
          $geoip_disable: true,
        },
      });
      if (!ok) safetySent.delete(dedupKey);
    } catch (error) {
      safetySent.delete(dedupKey);
      throw error;
    }
  })());
}

/* ---- The ADE Cloud iPhone (`phones.ts`) ---- */

/**
 * - `started`: a new phone started (`extra`: on extra credits, the plan's were used up).
 * - `ended`: NoMac said a phone ended (`reason`: `stopped`, `idle`, `time_limit`, `spend_cap`, ...; `billedMinutes`).
 * - `refused`: a start was refused (`reason`: `phone_credits_out`, `paused`, `free_cap`).
 * - `provider` and `route` (on `started`): who runs it, and why it went there
 *   (`lock`: the owner set this account to one; `default`; `need`: only it can
 *   do what the start asked; `failover`: the first refused). Internal only.
 */
export type CloudPhoneEvent = {
  /** `built`: a build on a provider's runners ended (`reason`: how; `billedMinutes`: runner minutes; `route`: with a phone up or before one). */
  step: "started" | "ended" | "refused" | "built";
  plan: CloudPlanId;
  comp?: boolean;
  device?: string;
  reason?: string;
  minutesLeft?: number;
  extra?: boolean;
  billedMinutes?: number;
  provider?: string;
  route?: string;
};

/** One `ade_cloud_phone` per account, step and phone (hashed into the uuid, never sent); a refusal one per reason and hour. */
export function captureCloudPhone(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: CloudPhoneEvent, key: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = event.step === "refused" ? Math.floor(now / HOUR_MS) * HOUR_MS : 0;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_cloud_phone",
      uuid: await uuidFromSeed(`ade-cloud-phone-v1:${userId}:${event.step}:${key}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        step: event.step,
        plan: event.plan,
        ...(event.comp ? { comp: true } : {}),
        ...(event.device ? { device: event.device } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.minutesLeft != null ? { minutes_left: event.minutesLeft } : {}),
        ...(event.extra != null ? { extra: event.extra } : {}),
        ...(event.billedMinutes != null ? { billed_minutes: event.billedMinutes } : {}),
        ...(event.provider ? { provider: event.provider } : {}),
        ...(event.route ? { route: event.route } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/** The month's install link and TestFlight builds are used up (`deviceBuildAllowance`): what was asked, and the money (micro-dollars). */
export type BuildAllowanceHit = {
  plan: CloudPlanId;
  kind: "release" | "unsigned_ipa";
  free: boolean;
  /** `upload`: refused before its app was sent. `start`: at the build itself. */
  stage: "upload" | "start";
  allowance_micros: number;
  spent_micros: number;
  reserved_micros: number;
};

/** One `cloud_build_allowance_hit` per account, kind and ten minutes: an upload refused and its start, or a retry, are one attempt. */
export function captureBuildAllowanceHit(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, hit: BuildAllowanceHit, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucket = Math.floor(now / BUILD_ATTEMPT_MS) * BUILD_ATTEMPT_MS;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "cloud_build_allowance_hit",
      uuid: await uuidFromSeed(`cloud-build-allowance-hit-v1:${userId}:${hit.kind}:${bucket}`),
      // The bucket's own time: PostHog drops a repeat by its uuid and its time.
      timestamp: new Date(bucket).toISOString(),
      properties: { client: "account", ...hit, $geoip_disable: true },
    });
  })());
}

/* ---- Texting a scout (`scoutTexts.ts`) ---- */

export type ScoutTextsEvent = {
  /**
   * `active_day`: a day with at least one text. `offline`: a text nobody's computer picked up.
   * `missed`: a day an account wasn't offered it because every seat was taken. `seats` (low, full): the seats run out.
   */
  step: "set_up" | "on" | "active_day" | "offline" | "warned" | "off" | "missed" | "seats";
  reason?: string;
};

/** One `ade_scout_texts` per account, step and key. Never a number, a name or a word of a text. */
export function captureScoutTexts(env: CloudEnv, waitUntil: CloudWaitUntil, userId: string, event: ScoutTextsEvent, key: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_scout_texts",
      uuid: await uuidFromSeed(`ade-scout-texts-v1:${userId}:${event.step}:${event.reason ?? ""}:${key}`),
      timestamp: new Date(now).toISOString(),
      properties: { client: "account", step: event.step, ...(event.reason ? { reason: event.reason } : {}), $geoip_disable: true },
    });
  })());
}

/* ---- DAEX Upstream (`upstream.ts`) ---- */

/** `github_connected`: the person connected GitHub for the pull requests, before or in a task. */
export type UpstreamTaskStep = "github_connected" | "started" | "pull_open" | "merged" | "closed";

/**
 * One `ade_upstream_task` per task and step, however often it is read. `launchId` (for `github_connected`, the
 * sign-in's id) is hashed into the uuid and never sent, like the project and the issue.
 */
export function captureUpstreamTask(env: AnalyticsEnv, waitUntil: CloudWaitUntil, userId: string, step: UpstreamTaskStep, launchId: string, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_upstream_task",
      uuid: await uuidFromSeed(`ade-upstream-task-v1:${userId}:${launchId}:${step}`),
      timestamp: new Date(now).toISOString(),
      properties: { client: "account", step, $geoip_disable: true },
    });
  })());
}

/* ---- DAEX Free Models refusals (`freeModels.ts`) ---- */

/** The refusal's closed code: what the call's answer says in `error.code`. */
export type FreeModelsRefusalCode = CloudFreeModelsErrorCode | "provider_rate_limited";

/**
 * Which rule refused, for the codes that several rules share:
 * - `gate`: a rule before any limit (switch, GitHub lock, yes, watcher, country);
 * - `paused` / `slowed`: no card requested for too long, a background turn or an upstream per-user slowdown;
 * - `account_minute` / `global_minute`: the account's minute, or every account's minute together (429s);
 * - `daily`: the account's daily bar is used up (`free_models_limit`, a 403);
 * - `unverified_daily`: the own-key day of an account with neither GitHub nor a card is used up (`free_models_connect_github`);
 * - `fleet_daily`: every account's day on DAEX's own key is used up (`free_models_limit`, a 403), or held by running calls (a 429);
 * - `no_ads`: the account's network gets no ads, so an own-key model waits for one (`free_models_no_ads`);
 * - `network`: too many accounts, or attempts an hour, with neither GitHub nor a card on one network (`free_models_connect_github`);
 * - `gravity_daily`: the account's day at Gravity is used up, and DAEX's own key may not take its calls there or has no room for them (a 403);
 * - `upstream`: Gravity or the paid fallback refused or failed (with `upstream`).
 */
export type FreeModelsRefusalScope = "gate" | "paused" | "slowed" | "account_minute" | "global_minute" | "daily" | "unverified_daily" | "fleet_daily" | "no_ads" | "network" | "gravity_daily" | "upstream";

export type FreeModelsRefusalEvent = {
  code: FreeModelsRefusalCode;
  /** Only 403, 424 and 429 refusals are recorded. */
  httpStatus: 403 | 424 | 429;
  scope: FreeModelsRefusalScope;
  upstream?: "gravity" | "fallback";
  /** The account's plan when the refusal read it (`planIdOf`); absent before that read. */
  plan?: CloudPlanId;
  comp?: boolean;
  /** Closed ISO-3166 alpha-2 viewer country or `"unknown"`; never raw IPs. */
  country?: string;
};

/** Events one account sends a UTC day for one code and scope: enough to say which refusal fired, never a retry loop's every call. */
export const FREE_MODELS_REFUSAL_EVENTS_PER_DAY = 6;

/** The account's day count of one refusal (`cloud_sponsored_days`, under the account): also read as a sign of work (`lifecycleEmail/campaigns.ts`). */
export const freeModelsRefusalKind = (code: FreeModelsRefusalCode, scope: FreeModelsRefusalScope): string => `fm_refused:${code}:${scope}`;

/**
 * A DAEX Free Models call refused with a 403, 424 or 429. Always counted for
 * the account, code and scope a UTC day (`freeModelsRefusalKind`), so the
 * server knows the account tried a call even when the refusal came before any
 * other row. While that day's count is at most
 * `FREE_MODELS_REFUSAL_EVENTS_PER_DAY`, also one `ade_free_models_refused`
 * with its closed code and scope (the desktop's `ade_error` sees only
 * `rate_limit`), one uuid per account, code, scope and minute. Closed values
 * only: never the prompt, the chat, the model's words, an address or an IP.
 * After the answer (`waitUntil`); a failure never touches the call.
 */
export function captureFreeModelsRefusal(
  env: AnalyticsEnv & { DB: D1Database },
  waitUntil: CloudWaitUntil,
  userId: string,
  event: FreeModelsRefusalEvent,
  now: number,
): void {
  const day = new Date(now).toISOString().slice(0, 10);
  const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  hold(waitUntil, (async () => {
    const counted = await env.DB.prepare(`
      insert into cloud_sponsored_days (day, user_id, kind, count) values (?, ?, ?, 1)
      on conflict (day, user_id, kind) do update set count = count + 1
      returning count
    `).bind(day, userId, freeModelsRefusalKind(event.code, event.scope)).first<{ count: number }>();
    if (!env.POSTHOG_PROJECT_TOKEN?.trim() || (counted?.count ?? Infinity) > FREE_MODELS_REFUSAL_EVENTS_PER_DAY) return;
    await sendAccountEvent(env, userId, {
      event: "ade_free_models_refused",
      uuid: await uuidFromSeed(`ade-free-models-refused-v1:${userId}:${event.code}:${event.scope}:${minute}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        code: event.code,
        http_status: event.httpStatus,
        scope: event.scope,
        ...(event.upstream ? { upstream: event.upstream } : {}),
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.comp ? { comp: true } : {}),
        ...(event.country ? { country: event.country } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/** Seed prefix for the nightly owner P&L and operational rollup (`ade_owner_day`). */
export const OWNER_DAY_UUID_PREFIX = "ade-owner-day-v1";

/**
 * One fleet-wide owner daily P&L, spend, income, ad delivery, partner balance,
 * and backlog summary emitted once per completed UTC day (`costReport.ts`).
 * Aggregate totals only: never user IDs, emails, prompts, replies, or per-user billing.
 * Money is USD (`null` when unreadable or unavailable, never a silent zero).
 */
export type OwnerDaySummary = {
  computedAtMs: number;
  // Spend by provider (USD)
  spendCloudflareUsd: number | null;
  spendAgent37Usd: number | null;
  spendNomacUsd: number | null;
  spendRevylUsd: number | null;
  spendOpenrouterUsd: number | null;
  spendTypesafeUsd: number | null;
  spendComposioUsd: number | null;
  spendVoiceUsd: number | null;
  spendDiskEstimateUsd: number | null;
  // Existing usage breakdown (USD)
  spendComputeUsd: number;
  spendDiskUsd: number;
  spendSnapshotsUsd: number;
  spendPhoneUsd: number;
  spendFreeModelsUsd: number;
  // Totals & fixed costs (USD)
  spendTotalUsd: number;
  fixedCostsMonthUsd: number | null;
  fixedCostsDayUsd: number | null;
  fixedCostsToDateUsd: number | null;
  // Stripe (USD, excluding owner & test accounts)
  stripeGrossUsd: number | null;
  stripeFeesUsd: number | null;
  stripeRefundsUsd: number | null;
  stripeNetUsd: number | null;
  stripeExcludedOwnerAndTestUsd: number | null;
  // Gravity (USD)
  gravityPublisherAdsUsd: number | null;
  gravityPublisherIndexUsd: number | null;
  gravityAdvertiseSpendUsd: number | null;
  // Income & net (USD)
  incomeTotalUsd: number | null;
  netUsd: number | null;
  // Ad delivery (total + Free Models vs Cloud/Phone where available)
  adImpressions: number | null;
  adClicks: number | null;
  adHides: number;
  adRequestsTotal: number;
  adFilledTotal: number;
  cloudPhoneAdRequests: number;
  cloudPhoneAdFilled: number;
  freeModelsAdRevenueUsd: number | null;
  freeModelsAdImpressions: number | null;
  freeModelsAdClicks: number | null;
  cloudPhoneAdRevenueUsd: number | null;
  cloudPhoneAdImpressions: number | null;
  cloudPhoneAdClicks: number | null;
  // Partner balances (point-in-time USD snapshots at nightly run time; never sum across days)
  balanceAgent37Usd: number | null;
  balanceNomacUsd: number | null;
  balanceOpenrouterUsd: number | null;
  balanceRevylCreditsUsd: number | null;
  // Idle cleanup failed-save backlog
  idleFailedSaveBacklog: number | null;
  idleFailedSaveDiskUsd: number | null;
  // Cost by account type (mutually exclusive USD partition of cloud_account_days)
  ownerCostUsd: number;
  giftedCostUsd: number;
  testCostUsd: number;
  freeCostUsd: number;
  paidStripeCostUsd: number;
  // Unreadable or estimated source names
  sourceGaps: string[];
};

const nullableUsd = (value: number | null): number | null =>
  value != null && Number.isFinite(value) ? Math.round(value * 1_000_000) / 1_000_000 : null;
const finiteUsd = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 1_000_000) / 1_000_000 : 0;
const nullableInt = (value: number | null): number | null =>
  value != null && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
const nonNegInt = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

/**
 * Builds the PostHog capture payload for `ade_owner_day`.
 * Pure helper so both the nightly cron and an optional dry-run/backfill script
 * produce the exact same event shape and deterministic UUID.
 */
export async function buildOwnerDayEventPayload(
  day: string,
  summary: OwnerDaySummary,
  revision?: string,
): Promise<{
  event: "ade_owner_day";
  distinct_id: typeof SERVER_DISTINCT_ID;
  uuid: string;
  timestamp: string;
  properties: Record<string, unknown>;
}> {
  const seed = revision ? `${OWNER_DAY_UUID_PREFIX}:${day}:${revision}` : `${OWNER_DAY_UUID_PREFIX}:${day}`;
  return {
    event: "ade_owner_day",
    distinct_id: SERVER_DISTINCT_ID,
    uuid: await uuidFromSeed(seed),
    timestamp: `${day}T12:00:00.000Z`,
    properties: {
      client: "account",
      activity_day: day,
      computed_at_ms: nonNegInt(summary.computedAtMs),
      spend_cloudflare_usd: nullableUsd(summary.spendCloudflareUsd),
      spend_agent37_usd: nullableUsd(summary.spendAgent37Usd),
      spend_nomac_usd: nullableUsd(summary.spendNomacUsd),
      spend_revyl_usd: nullableUsd(summary.spendRevylUsd),
      spend_openrouter_usd: nullableUsd(summary.spendOpenrouterUsd),
      spend_typesafe_usd: nullableUsd(summary.spendTypesafeUsd),
      spend_composio_usd: nullableUsd(summary.spendComposioUsd),
      spend_voice_usd: nullableUsd(summary.spendVoiceUsd),
      spend_disk_estimate_usd: nullableUsd(summary.spendDiskEstimateUsd),
      spend_compute_usd: finiteUsd(summary.spendComputeUsd),
      spend_disk_usd: finiteUsd(summary.spendDiskUsd),
      spend_snapshots_usd: finiteUsd(summary.spendSnapshotsUsd),
      spend_phone_usd: finiteUsd(summary.spendPhoneUsd),
      spend_free_models_usd: finiteUsd(summary.spendFreeModelsUsd),
      spend_total_usd: finiteUsd(summary.spendTotalUsd),
      fixed_costs_month_usd: nullableUsd(summary.fixedCostsMonthUsd),
      fixed_costs_day_usd: nullableUsd(summary.fixedCostsDayUsd),
      fixed_costs_to_date_usd: nullableUsd(summary.fixedCostsToDateUsd),
      stripe_gross_usd: nullableUsd(summary.stripeGrossUsd),
      stripe_fees_usd: nullableUsd(summary.stripeFeesUsd),
      stripe_refunds_usd: nullableUsd(summary.stripeRefundsUsd),
      stripe_net_usd: nullableUsd(summary.stripeNetUsd),
      stripe_excluded_owner_and_test_usd: nullableUsd(summary.stripeExcludedOwnerAndTestUsd),
      gravity_publisher_ads_usd: nullableUsd(summary.gravityPublisherAdsUsd),
      gravity_publisher_index_usd: nullableUsd(summary.gravityPublisherIndexUsd),
      gravity_advertise_spend_usd: nullableUsd(summary.gravityAdvertiseSpendUsd),
      income_total_usd: nullableUsd(summary.incomeTotalUsd),
      net_usd: nullableUsd(summary.netUsd),
      ad_impressions: nullableInt(summary.adImpressions),
      ad_clicks: nullableInt(summary.adClicks),
      ad_hides: nonNegInt(summary.adHides),
      ad_requests_total: nonNegInt(summary.adRequestsTotal),
      ad_filled_total: nonNegInt(summary.adFilledTotal),
      cloud_phone_ad_requests: nonNegInt(summary.cloudPhoneAdRequests),
      cloud_phone_ad_filled: nonNegInt(summary.cloudPhoneAdFilled),
      free_models_ad_revenue_usd: nullableUsd(summary.freeModelsAdRevenueUsd),
      free_models_ad_impressions: nullableInt(summary.freeModelsAdImpressions),
      free_models_ad_clicks: nullableInt(summary.freeModelsAdClicks),
      cloud_phone_ad_revenue_usd: nullableUsd(summary.cloudPhoneAdRevenueUsd),
      cloud_phone_ad_impressions: nullableInt(summary.cloudPhoneAdImpressions),
      cloud_phone_ad_clicks: nullableInt(summary.cloudPhoneAdClicks),
      balance_agent37_usd: nullableUsd(summary.balanceAgent37Usd),
      balance_nomac_usd: nullableUsd(summary.balanceNomacUsd),
      balance_openrouter_usd: nullableUsd(summary.balanceOpenrouterUsd),
      balance_revyl_credits_usd: nullableUsd(summary.balanceRevylCreditsUsd),
      idle_failed_save_backlog: nullableInt(summary.idleFailedSaveBacklog),
      idle_failed_save_disk_usd: nullableUsd(summary.idleFailedSaveDiskUsd),
      owner_cost_usd: finiteUsd(summary.ownerCostUsd),
      gifted_cost_usd: finiteUsd(summary.giftedCostUsd),
      test_cost_usd: finiteUsd(summary.testCostUsd),
      free_cost_usd: finiteUsd(summary.freeCostUsd),
      paid_stripe_cost_usd: finiteUsd(summary.paidStripeCostUsd),
      source_gaps: [...new Set(summary.sourceGaps)].sort(),
      $process_person_profile: false,
      $geoip_disable: true,
    },
  };
}

export function captureOwnerDay(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  day: string,
  summary: OwnerDaySummary,
  revision?: string,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    const payload = await buildOwnerDayEventPayload(day, summary, revision);
    await sendAccountEvent(env, null, {
      event: payload.event,
      uuid: payload.uuid,
      timestamp: payload.timestamp,
      properties: payload.properties,
    });
  })());
}

/** One fleet-wide Free Models & ad-fill daily summary emitted once per completed UTC day (`costReport.ts`). */
export type FreeModelsDaySummary = {
  requests: number;
  gravityCalls: number;
  fallbackCalls: number;
  fallbackMicros: number;
  adFilled: number;
  adRequests: number;
  adSuppressed: number;
  zeroFillStreak10: number;
  zeroFillStreak25: number;
};

export function captureFreeModelsDay(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  day: string,
  summary: FreeModelsDaySummary,
  now: number,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const nonNeg = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, null, {
      event: "ade_free_models_day",
      uuid: await uuidFromSeed(`ade-free-models-day-v1:${day}`),
      timestamp: `${day}T12:00:00.000Z`,
      properties: {
        client: "account",
        activity_day: day,
        requests: nonNeg(summary.requests),
        gravity_calls: nonNeg(summary.gravityCalls),
        fallback_calls: nonNeg(summary.fallbackCalls),
        fallback_micros: nonNeg(summary.fallbackMicros),
        ad_filled: nonNeg(summary.adFilled),
        ad_requests: nonNeg(summary.adRequests),
        ad_suppressed: nonNeg(summary.adSuppressed),
        zero_fill_streak_10: nonNeg(summary.zeroFillStreak10),
        zero_fill_streak_25: nonNeg(summary.zeroFillStreak25),
        $process_person_profile: false,
        $geoip_disable: true,
      },
    });
  })());
}

/** An account's daily bar crossed a step (`freeModelsBar.ts`). `topModel` is a DAEX Free Model's alias. */
export type FreeModelsBarEvent = { percent: 50 | 80 | 100; day: string; plan?: CloudPlanId; comp?: boolean; topModel?: string };

/**
 * One `ade_free_models_bar` per account, UTC day and step: how many people
 * come near the end of their day, on which plan and with which model. Closed
 * values only: never money, a chat or an address.
 */
export function captureFreeModelsBar(env: AnalyticsEnv, waitUntil: CloudWaitUntil, userId: string, event: FreeModelsBarEvent, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_free_models_bar",
      uuid: await uuidFromSeed(`ade-free-models-bar-v1:${userId}:${event.day}:${event.percent}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        percent_used: event.percent,
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.comp ? { comp: true } : {}),
        ...(event.topModel ? { top_model: event.topModel } : {}),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- Update rollout rings, kill switch, and Cloud update/rollback lifecycle ---- */

export type UpdateControlAction =
  | "track_changed"
  | "ring_assigned"
  | "ring_removed"
  | "release_pinned"
  | "release_unpinned"
  | "ring_promoted"
  | "release_revoked"
  | "release_unrevoked"
  | "rollout_halted"
  | "rollout_resumed"
  | "layer_offer_set"
  | "layer_offer_cleared"
  | "layer_rollout_percent_set"
  | "auto_brake_triggered"
  | "auto_promoted"
  | "cloud_returned_to_stable"
  | "cloud_return_held"
  | "cloud_boot_unhealthy"
  | "cloud_rollback_blocked"
  | "cloud_rolled_back"
  | "cloud_rollback_failed";

export type UpdateControlEvent = {
  action: UpdateControlAction;
  track?: "stable" | "beta" | "*";
  ring?: string;
  platform?: string;
  /** Closed reason code (never free-form operator text, emails, or paths). */
  reason?: string;
};

/**
 * One `ade_update_control` event per account (or the server for fleet-wide
 * control-plane changes), action, hashed `key` and bucket. Keeps rollout,
 * kill-switch, track switch, and Cloud safe-return / rollback transitions
 * visible in PostHog with zero PII.
 */
export function captureUpdateControl(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  userId: string | null,
  event: UpdateControlEvent,
  key: string,
  now: number,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const bucketMs = event.action === "cloud_return_held" ? HOUR_MS : MINUTE_MS;
  const bucket = Math.floor(now / bucketMs) * bucketMs;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_update_control",
      uuid: await uuidFromSeed(`ade-update-control-v1:${userId ?? SERVER_DISTINCT_ID}:${event.action}:${key}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        action: event.action,
        ...(event.track ? { track: event.track } : {}),
        ...(event.ring ? { ring: event.ring } : {}),
        ...(event.platform ? { platform: event.platform } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        ...(userId ? {} : { $process_person_profile: false }),
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- The Jev bonus (`jevBonus.ts`) ---- */

/** Answered calls sent to PostHog: one in this many, carried as `sample_weight`. */
const JEV_SAMPLE_WEIGHT = 100;
const JEV_REFUSAL_KEYS_MAX = 1_000;
/** Refusals this isolate already sent this hour: a client that retries in a loop costs one event. */
const jevRefusalsSent = new Set<string>();

export type JevBonusCall = {
  status: number;
  /** Why the call got no answer; absent on an answer. */
  reason?: string;
  plan?: CloudPlanId;
  comp?: boolean;
  mode?: "text" | "vision";
  inputTokens?: number;
  durationMs: number;
};

/**
 * One `ade_jev_bonus` per account, reason and hour for a call with no answer,
 * and a sample of the answered ones: at the fleet's daily ceiling, one event a
 * call would be the largest event ADE sends. Sum `sample_weight` to count calls.
 */
export function captureJevBonus(env: AnalyticsEnv, waitUntil: CloudWaitUntil, userId: string, call: JevBonusCall, now: number): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const refusalKey = call.reason
    ? `${userId}:${call.reason}:${call.mode ?? ""}:${Math.floor(now / HOUR_MS)}`
    : null;
  if (refusalKey) {
    if (jevRefusalsSent.has(refusalKey)) return;
    if (jevRefusalsSent.size >= JEV_REFUSAL_KEYS_MAX) jevRefusalsSent.clear();
    jevRefusalsSent.add(refusalKey);
  } else if (Math.random() * JEV_SAMPLE_WEIGHT >= 1) {
    return;
  }
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_jev_bonus",
      uuid: refusalKey ? await uuidFromSeed(`ade-jev-bonus-v1:${refusalKey}`) : crypto.randomUUID(),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        result: call.reason ? "refused" : "answered",
        status: call.status,
        ...(call.reason ? { reason: call.reason } : {}),
        ...(call.plan ? { plan: call.plan } : {}),
        ...(call.comp ? { comp: true } : {}),
        ...(call.mode ? { mode: call.mode } : {}),
        ...(call.inputTokens !== undefined ? { input_tokens: call.inputTokens } : {}),
        latency_ms: call.durationMs,
        sample_weight: refusalKey ? 1 : JEV_SAMPLE_WEIGHT,
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- DAEX Voice (`daexVoice.ts`) ---- */

const VOICE_REFUSAL_KEYS_MAX = 1_000;
/** Refusals this isolate already sent this hour so client retry loops cost one PostHog event. */
const voiceRefusalsSent = new Set<string>();

export type DaexVoiceAnalyticsEvent = {
  route: string;
  status: number;
  reason?: string;
  plan?: CloudPlanId;
  comp?: boolean;
  durationSeconds?: number;
  estimatedCostMicros?: number;
  latencyMs: number;
  /** Optional private dedupe seed (hashed into `uuid`, never sent as a property). */
  seedKey?: string;
};

/**
 * One `ade_daex_voice` event per session start/refusal (rate-limited to one per
 * account, route, reason, and hour), settled usage report, or failed web
 * connect (`webrtc`, refusals only). Closed fields only: never transcripts,
 * prompts, keys, or interaction IDs.
 */
export function captureDaexVoice(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  userId: string,
  event: DaexVoiceAnalyticsEvent,
  now: number,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const refusalKey = event.reason
    ? `${userId}:${event.route}:${event.reason}:${Math.floor(now / HOUR_MS)}`
    : null;
  if (refusalKey) {
    if (voiceRefusalsSent.has(refusalKey)) return;
    if (voiceRefusalsSent.size >= VOICE_REFUSAL_KEYS_MAX) voiceRefusalsSent.clear();
    voiceRefusalsSent.add(refusalKey);
  }
  const dedupeSeed = refusalKey
    ? `ade-daex-voice-refusal-v1:${refusalKey}`
    : event.seedKey
      ? `ade-daex-voice-v1:${userId}:${event.seedKey}`
      : null;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_daex_voice",
      uuid: dedupeSeed ? await uuidFromSeed(dedupeSeed) : crypto.randomUUID(),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        route: event.route,
        result: event.reason ? "refused" : "ok",
        status: event.status,
        ...(event.reason ? { reason: event.reason } : {}),
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.comp ? { comp: true } : {}),
        ...(event.durationSeconds != null ? { duration_seconds: event.durationSeconds } : {}),
        ...(event.estimatedCostMicros != null ? { estimated_cost_micros: event.estimatedCostMicros } : {}),
        latency_ms: event.latencyMs,
        $geoip_disable: true,
      },
    });
  })());
}

/* ---- Hosted Artifacts & Publish Move (`artifacts/*.ts`) ---- */

export type ArtifactsAnalyticsAction =
  | "repo_created"
  | "repo_quota_exceeded"
  | "repo_daily_limit"
  | "proxy_push_limit"
  | "proxy_upstream_error"
  | "storage_approaching_limit"
  | "storage_cap_hit"
  | "publish_started"
  | "publish_frozen"
  | "publish_switched"
  | "publish_aborted"
  | "publish_conflict";

export type ArtifactsAnalyticsEvent = {
  action: ArtifactsAnalyticsAction;
  httpStatus?: number;
  percentUsed?: 80 | 100;
  storageKind?: "daex" | "local";
  reason?: string;
};

/**
 * One `ade_artifacts` server event per account, action, hashed private key, and
 * dedupe window (daily for storage thresholds, hourly for rejections/errors,
 * per minute for repo create & publish transitions). Closed enums and numeric
 * status/threshold only: never tokens, repo names, owners, slugs, or paths.
 */
export function captureArtifactsEvent(
  env: AnalyticsEnv,
  waitUntil: CloudWaitUntil,
  userId: string,
  event: ArtifactsAnalyticsEvent,
  key: string,
  now: number,
): void {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const isDaily = event.action === "storage_approaching_limit" || event.action === "storage_cap_hit";
  const isMinute = event.action === "repo_created"
    || event.action === "publish_started"
    || event.action === "publish_frozen"
    || event.action === "publish_switched"
    || event.action === "publish_aborted";
  const bucketMs = isDaily ? 24 * HOUR_MS : isMinute ? MINUTE_MS : HOUR_MS;
  const bucket = Math.floor(now / bucketMs) * bucketMs;
  hold(waitUntil, (async () => {
    await sendAccountEvent(env, userId, {
      event: "ade_artifacts",
      uuid: await uuidFromSeed(`ade-artifacts-v1:${userId}:${event.action}:${event.reason ?? ""}:${key}:${bucket}`),
      timestamp: new Date(now).toISOString(),
      properties: {
        client: "account",
        action: event.action,
        ...(event.httpStatus != null ? { http_status: event.httpStatus } : {}),
        ...(event.percentUsed != null ? { percent_used: event.percentUsed } : {}),
        ...(event.storageKind ? { storage_kind: event.storageKind } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
        $geoip_disable: true,
      },
    });
  })());
}
