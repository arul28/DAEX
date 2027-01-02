/**
 * What a Verify review costs in DAEX Cloud credits. Nobody watches a review, so no sponsored card can
 * show: every size bills at its full rate. There is no ad price, and Small is not free on any plan. A
 * review on the person's own computer uses no credits.
 *
 * The server meters a run by its own clock. What a computer says about credits is never read.
 */
import { cloudShapeOfSizeId, type CloudTierId } from "../../../desktop/src/shared/cloudTiers";
import type { VerifyCloudRates, VerifyCloudShape, VerifyComputeConfig, VerifyMachineTarget } from "../../../desktop/src/shared/verify/verifyTypes";
import type { CloudWaitUntil } from "./analytics";
import { ACCOUNT_BLOCKED_MESSAGE } from "./blocks";
import { freeCapRefuses } from "./costReport";
import { accountWithUnsettledPhones } from "./credits";
import { isFreeAccountNetworkBlocked } from "./freeNetworks";
import { freePlanGithubOf, isFreeGithubHeld, settleIfFreeGithubHeld } from "./freePlanGithub";
import {
  MAC_MILLI_PER_MINUTE,
  SHOWN_CREDIT_MILLI,
  SMALL_NO_CARDS_RATE_MILLI,
  cloudSizeFor,
  isLegacySize,
  v3FullRateMilli,
  type CloudSize,
} from "./plans";
import { readCloudSettings } from "./settings";
import {
  earnedLeftForLimits,
  extraActiveForLimits,
  includedMilliOf,
  isOutOfHours,
  isProduction,
  loadAccount,
  type CloudDb,
  type CloudEnv,
} from "./store";

/** Account-wide ceiling on simultaneously live disposable Cloud Verify sandboxes. */
export const MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT = 4;

/**
 * Resolves a `VerifyCloudShape` to its offered `CloudSize`, or null when the shape is
 * unknown or a retired legacy size (`vm-2x4`, `vm-4x32`).
 */
export function verifyCloudSizeOf(shape: VerifyCloudShape): CloudSize | null {
  if (shape.kind === "mac") return cloudSizeFor("mac", 6, 8);
  const spec = cloudShapeOfSizeId(shape.kind === "full_vm" ? "large" : shape.size);
  const size = cloudSizeFor(spec.type, spec.cpu, spec.memoryGb);
  if (!size || isLegacySize(size) || !size.offered) return null;
  return size;
}

/** Thousandths of a Medium-hour for each hour, as `CloudSize.multiplierMilli`. */
export function verifyRateMilli(target: VerifyMachineTarget): number {
  if (target.kind === "own_machine") return 0;
  if (target.shape.kind === "mac") return MAC_MILLI_PER_MINUTE * 60;
  // "Full VM" without a size is the main list's first full computer.
  const shape = cloudShapeOfSizeId(target.shape.kind === "full_vm" ? "large" : target.shape.size);
  const size = cloudSizeFor(shape.type, shape.cpu, shape.memoryGb);
  // A size that left the catalog costs at least what Small does, never nothing.
  // Small NEVER runs free on Verify (unattended, no ads) — always SMALL_NO_CARDS_RATE_MILLI (5 cr/hr).
  return size && size.tier !== "small" ? v3FullRateMilli(size.multiplierMilli) : SMALL_NO_CARDS_RATE_MILLI;
}

/** A run's credits for `ms` of its computer: by the second, a part thousandth up. */
export const verifyCreditsMilli = (target: VerifyMachineTarget, ms: number): number =>
  Math.ceil((Math.ceil(Math.max(0, ms) / 1_000) * verifyRateMilli(target)) / 3_600);

/** What a review holds of the month's cap until it ends: its whole time cap. `capMilli` is null without a cap. */
export const verifyReservation = (compute: Pick<VerifyComputeConfig, "monthlyCreditCap" | "timeCapMinutes">, target: VerifyMachineTarget): { rateMilli: number; reservedMilli: number; capMilli: number | null } => ({
  rateMilli: verifyRateMilli(target),
  reservedMilli: verifyCreditsMilli(target, compute.timeCapMinutes * 60_000),
  capMilli: compute.monthlyCreditCap === null ? null : compute.monthlyCreditCap * SHOWN_CREDIT_MILLI,
});

/** What a running run used by `now`, an SQL expression: the same sum as `verifyCreditsMilli`, up to its time cap. */
export const accruedCreditsSql = (now: string): string =>
  `min(reserved_milli, ((max(0, cast(${now} as integer) - started_at) + 999) / 1000 * rate_milli + 3599) / 3600)`;

/**
 * Sets a run's credits as the server ends it, for a run whose computer no longer says so itself.
 * Binds the time. One that never started costs nothing.
 */
export const CHARGE_ENDED_RUN_SQL = `credits_milli = case status when 'running'
  then max(credits_milli, ${accruedCreditsSql("?")}) else credits_milli end`;

/**
 * SQLite JSON expression that atomically finalizes `steps_json` when a run is cancelled,
 * superseded, failed, or skipped: every `'running'` step transitions to `runningStatus`
 * (`'cancelled'` or `'failed'`) with `endedAt = endedAtParam`, and every `'pending'` step
 * transitions to `'skipped'` with `endedAt = endedAtParam`, freezing all step durations.
 */
export const finalizeVerifyStepsSql = (endedAtParam: string, runningStatus: "cancelled" | "failed" = "cancelled"): string =>
  `steps_json = coalesce((select json_group_array(case json_extract(value, '$.status') when 'running' then json_set(value, '$.status', '${runningStatus}', '$.startedAt', coalesce(json_extract(value, '$.startedAt'), cast(${endedAtParam} as integer)), '$.endedAt', coalesce(json_extract(value, '$.endedAt'), cast(${endedAtParam} as integer))) when 'pending' then json_set(value, '$.status', 'skipped', '$.endedAt', coalesce(json_extract(value, '$.endedAt'), cast(${endedAtParam} as integer))) else json(value) end) from (select value from json_each(steps_json) order by cast(key as integer))), steps_json)`;

/**
 * Atomic, idempotent D1 statements that settle any unbilled `credits_milli - billed_milli`
 * delta from ONE Verify run into `cloud_accounts.used_milli`. Must execute in the same
 * `env.DB.batch([...])` as the run credit update so concurrent updates/cancels/reaps
 * never double-bill or lose credits.
 */
export function settleVerifyRunCreditsStatements(env: CloudDb, userId: string, runId: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(`
      update cloud_accounts
      set used_milli = used_milli + coalesce((
        select max(0, credits_milli - billed_milli) from cloud_verify_runs
        where run_id = ?1 and user_id = ?2 and credits_milli > billed_milli
      ), 0), updated_at = ?3
      where user_id = ?2 and exists (
        select 1 from cloud_verify_runs
        where run_id = ?1 and user_id = ?2 and credits_milli > billed_milli
      )
    `).bind(runId, userId, now),
    env.DB.prepare(`
      update cloud_verify_runs
      set billed_milli = credits_milli
      where run_id = ?1 and user_id = ?2 and credits_milli > billed_milli
    `).bind(runId, userId),
  ];
}

/**
 * Atomic, idempotent D1 statements that settle any unbilled Verify credits across ALL
 * runs of `userId` (used after bulk transitions like `closeLost`, `endAll`, `cancelOlder`).
 */
export function settleUserVerifyCreditsStatements(env: CloudDb, userId: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(`
      update cloud_accounts
      set used_milli = used_milli + coalesce((
        select sum(max(0, credits_milli - billed_milli)) from cloud_verify_runs
        where user_id = ?1 and credits_milli > billed_milli
      ), 0), updated_at = ?2
      where user_id = ?1 and exists (
        select 1 from cloud_verify_runs
        where user_id = ?1 and credits_milli > billed_milli
      )
    `).bind(userId, now),
    env.DB.prepare(`
      update cloud_verify_runs
      set billed_milli = credits_milli
      where user_id = ?1 and credits_milli > billed_milli
    `).bind(userId),
  ];
}

/**
 * Enforces free-plan anti-abuse and owner cap guardrails for Cloud Verify creation:
 * - Free-plan GitHub hold (`settleIfFreeGithubHeld` + `isFreeGithubHeld`)
 * - Free network block (`isFreeAccountNetworkBlocked`)
 * - Owner's monthly free-use dollar cap (`freeCapRefuses`)
 * - Account-wide live disposable Verify sandbox cap (`MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT`)
 */
export async function checkVerifyCloudEligibility(
  env: CloudEnv,
  userId: string,
  now: number,
  options: { waitUntil?: CloudWaitUntil; checkConcurrency?: boolean } = {},
): Promise<{ ok: true } | { ok: false; code: string; message: string; status: number }> {
  let account = await loadAccount(env, userId, now);
  if (await isFreeAccountNetworkBlocked(env, userId, now)) {
    return { ok: false, code: "account_blocked", message: ACCOUNT_BLOCKED_MESSAGE, status: 403 };
  }
  if (await settleIfFreeGithubHeld(env, account, { now, waitUntil: options.waitUntil })) {
    account = await loadAccount(env, userId, now);
  }
  const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
  const enforceClosedGate = isProduction(env) || account.unverified_admitted_at != null;
  if (isFreeGithubHeld(account) && (gateOpen || (enforceClosedGate && account.free_github_hold !== "no_github"))) {
    const hold = await freePlanGithubOf(env, account);
    return { ok: false, code: "free_github_hold", message: hold.sentence ?? "This account's free plan is on hold.", status: 403 };
  }
  if (await freeCapRefuses(env, account, now, options.waitUntil)) {
    return { ok: false, code: "unavailable", message: "DAEX Cloud can't start a Verify sandbox right now. Try again soon.", status: 503 };
  }
  if (options.checkConcurrency) {
    // Count BOTH in-flight running Cloud runs (pre-provision) AND live non-destroying runner boxes (H1).
    const liveCount = await env.DB.prepare(`
      select count(*) as cnt from (
        select run_id from cloud_verify_runs
        where user_id = ?1 and status = 'running' and json_extract(target_json, '$.kind') = 'cloud'
        union
        select run_id from cloud_verify_runners
        where user_id = ?1 and destroyed_at is null and state <> 'destroying'
      )
    `).bind(userId).first<{ cnt: number }>();
    if ((liveCount?.cnt ?? 0) >= MAX_CONCURRENT_VERIFY_RUNNERS_PER_ACCOUNT) {
      return { ok: false, code: "verify_busy", message: "Too many Cloud Verify sandboxes are running on this account.", status: 429 };
    }
  }
  return { ok: true };
}

/**
 * Checks whether `userId`'s DAEX Cloud account balance can fund a Cloud Verify run
 * requiring `neededMilli` credits. Unlike interactive lanes, Small (`c-2x4`) is NEVER free
 * or unlimited on Verify (even on paid plans), so `neededMilli` is always checked against
 * plan + earned credits unless extra credits are enabled.
 *
 * When `admitBefore` is supplied (admission from queue), only `running` runs and queued runs
 * strictly older than `admitBefore` count against the balance so two concurrent queued runs
 * never mutually self-DoS when credits exist for one.
 */
export async function checkVerifyAccountCredits(
  env: CloudEnv,
  userId: string,
  neededMilli: number,
  now: number,
  excludeRunId?: string,
  admitBefore?: { createdAt: number; runId: string },
  superseding?: { repoKey: string; prNumber: number; headSha: string },
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (neededMilli <= 0) return { ok: true };
  // Ensure the account row exists and any due billing period has rolled before reading balance.
  await loadAccount(env, userId, now);
  // When replacing an older run on the same PR (`cancelStaleOnPush`), discount the older run's
  // unbilled future reservation down to what it actually accrued so far (matching `startRun`'s cap SQL).
  const reservationExpr = superseding
    ? `max(0, case when (repo_key = ?3 and pr_number = ?4 and head_sha <> ?5) then max(credits_milli, case when status = 'running' then ${accruedCreditsSql("?6")} else 0 end) else reserved_milli end - billed_milli)`
    : "max(0, reserved_milli - billed_milli)";
  const [{ account, liveUsedMilli, liveVerifyReservedMilli }, relevantVerify] = await Promise.all([
    accountWithUnsettledPhones(env, userId, now),
    admitBefore
      ? env.DB.prepare(`
          select coalesce(sum(max(0, reserved_milli - billed_milli)), 0) as reserved
          from cloud_verify_runs
          where user_id = ?1 and reserved_milli > 0 and (?2 is null or run_id <> ?2)
            and (status = 'running' or (status = 'queued' and (created_at < ?3 or (created_at = ?3 and run_id < ?4))))
        `).bind(userId, excludeRunId ?? null, admitBefore.createdAt, admitBefore.runId).first<{ reserved: number }>()
      : env.DB.prepare(`
          select coalesce(sum(${reservationExpr}), 0) as reserved
          from cloud_verify_runs
          where user_id = ?1 and status in ('queued', 'running') and reserved_milli > 0 and (?2 is null or run_id <> ?2)
        `).bind(
          userId,
          excludeRunId ?? null,
          ...(superseding ? [superseding.repoKey, superseding.prNumber, superseding.headSha, now] : []),
        ).first<{ reserved: number }>(),
  ]);
  if (!account || liveUsedMilli == null) {
    return { ok: false, message: "DAEX Cloud couldn't check your credit balance right now. Try again in a moment." };
  }
  if (extraActiveForLimits(account)) return { ok: true };
  // `liveUsedMilli` already includes `liveVerifyReservedMilli`; replace it with the scoped
  // Verify reservation count so we never double-count or include self/younger queued runs.
  const baseUsed = Math.max(0, liveUsedMilli - liveVerifyReservedMilli);
  const liveReserved = Math.max(0, relevantVerify?.reserved ?? 0);
  const totalUsed = baseUsed + liveReserved;
  if (isOutOfHours(account, totalUsed)) {
    return { ok: false, message: "You're out of DAEX Cloud credits for this period." };
  }
  const available = Math.max(0, includedMilliOf(account) - totalUsed) + earnedLeftForLimits(account, totalUsed);
  if (available < neededMilli) {
    return { ok: false, message: "Not enough DAEX Cloud credits remain for this Verify run's time cap." };
  }
  return { ok: true };
}

/** Shown credits an hour, for the pickers. */
export function verifyCloudRates(): VerifyCloudRates {
  const rate = (shape: VerifyCloudShape): number => verifyRateMilli({ kind: "cloud", shape }) / SHOWN_CREDIT_MILLI;
  const linux = (size: CloudTierId): number => rate({ kind: "linux", size });
  return { small: linux("small"), medium: linux("medium"), large: linux("large"), xlarge: linux("xlarge"), full_vm: rate({ kind: "full_vm" }), mac: rate({ kind: "mac" }) };
}
