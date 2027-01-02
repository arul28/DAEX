import { spendStatements, evaluateUnverifiedSpendBackstop } from "./unverifiedBackstop";
import { TIMED_WAKE_CAP_FREE, effectiveTimedWakeStreak } from "../cloudWake";
import { unverifiedFreeAccountCheck } from "./freePlanGithub";
import { syncAdPricesInTick, syncComputerPrice, syncPhonePricesInTick } from "./adPrice";
import { runWithConcurrency } from "./concurrency";
import type { GravityEnv } from "./gravity";
import { carryLaunchMessagesForComputer, expireChatMessages } from "./chatMessages";
import { runLinearRenewalCron } from "./linearRenewal";
import { captureCloudDay, type CloudDayCost, type CloudWaitUntil } from "./analytics";
import { captureAdoptedComputerAction } from "./adoptedActionAnalytics";
import { MAC_RECONCILED_DAY, reconcileDays, unexplainedMacMinutes } from "./cronReconcile";
import { cancelTimedWakes, type WakeBlock } from "./accountNotices";
import { forgetDeletedAccountComputers } from "./accountDeletion";
import { resolvePendingPhoneBeta } from "./phoneBeta";
import { enforcePhoneAllowance, reconcileOpenBuilds, runPhoneChecks, stopPhonesDue } from "./phones";
import { liveCreditPhonesRead, unsettledPhoneMilliByUser, unsettledPhoneMilliOfRead, upstreamCreditsRead, upstreamUsedMilliOfRead } from "./credits";
import { sendCloudEmail } from "./email";
import { hoursWarningDue, warnHours } from "./hoursWarnings";
import { laneFactsStatement } from "./lanesWithoutComputer";
import { botFactsStatement } from "./botComputers";
import { markRestedWithBackups } from "./laneBackups";
import { refreshSnapshotStorage } from "./snapshotStorage";
import { sweepLeftovers } from "./storageSweeps";
import { finishOrphanedSessionEdits } from "./sessionEdits";
import type { CloudInstance } from "./contract";
import { refreshCostEstimate, runDailyCostReport } from "./costReport";
import { REVYL_COST_DAYS_BACK, recordRevylDayCosts } from "./phoneRevyl";
import { AWAKE_COMPUTER_CAP, cloudSizeFor, usesHours, computeCostMicrosFor, isMeteredStatus, isRestingStatus, tierOf, utcDay } from "./plans";
import { CloudProviderError, TRY_AGAIN_CODE, type CloudProvider } from "./provider";
import { createComputerProvider } from "./computerProvider";
import { runMacDriveUpkeep } from "./macDrives";
import { isMacRow, runMacTick, stopMac } from "./macProvider";
import { runPlanLimitChecks } from "./planCleanup";
import { idleSleepBusy } from "./idleSleep";
import { enforceBlocksInTick } from "./safety";
import { computersJoiningLaunches } from "./launches";
import { computersInJobs, liveJobSql } from "./jobs";
import { KEEP_AWAKE_STATE_COMMAND, onlyTimerKeepsAwake } from "./computerCommands";
import { ASK_SIGN_IN_AFTER_MS, computersSigningIn, foundSignedOut, recordIfSignedOut } from "./computerSignIn";
import { CloudUpdateInProgressError, automaticUpdateTarget, followAccountTrack, readUpdateTargets, resolveCloudAccountTracks, runCloudAutoUpdates, startCloudUpdate, updateBootStatements } from "./updates";
import {
  withBotLinks,
  PAID_RULES_SQL,
  PENDING_TIMEOUT_MS,
  adoptionStatements,
  diskDayStatement,
  hasNoFreePlan,
  freeWakeStatements,
  freeWindowGuard,
  goneFromProviderStatements,
  groupByUser,
  hoursState,
  isOutOfHours,
  isCompAccount,
  isOwnEnvironment,
  isPendingId,
  isProductionCloud,
  cloudEnvironmentOf,
  MOVE_GRACE_MS,
  liveUpstreamLeftMilli,
  liveUsedMilli,
  logCloud,
  nameMachineAfterComputerStatement,
  planIdOf,
  reportCloudFailure,
  readForTick,
  readSetting,
  readTimeSetting,
  restartStretchStatements,
  rollPeriodIfDue,
  statusChangeStatements,
  statusGuard,
  serverMoveToSql,
  tookPlaceStatement,
  writeSetting,
  RESIZE_UNANSWERED_ACTION,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";
import { deleteThroughGate } from "./deleteGate";
import { sweepOrphanVerifyRunners } from "./verifyCloudRunner";

/**
 * The minute cron for ADE Cloud (README, "ADE Cloud account"). One provider
 * list per tick, no writes unless something changed, nothing at all when no
 * computer exists. Daily and ten-minute work ride the same tick behind a
 * stored time.
 */

const NO_CHECK_IN_MS = 10 * 60_000;
/**
 * A computer silent for `ASK_SIGN_IN_AFTER_MS` is asked whether it lost its sign-in, up to here: the provider
 * sleeps an idle one after 4 to 5 quiet minutes, and nobody would know. The three minutes are three ticks.
 */
const ASK_SIGN_IN_UNTIL_MS = 5 * 60_000;
/** Most of them asked in one tick: when the account server itself was away, every computer looks silent. */
const ASK_SIGN_IN_PER_TICK = 8;
/** An awake computer whose reports name no agent at work for this long is asked what keeps it awake (`updateKeptAwakeByTimer`). */
const NO_AGENT_WORK_MS = 6 * 60 * 60_000;
const ASK_WHY_AWAKE_TIMEOUT_MS = 15_000;
/** Most of them asked in one run of the ten-minute checks: each may start an update. */
const ASK_WHY_AWAKE_PER_RUN = 8;
/** A grow the provider hasn't reported yet is left alone this long, so the tick can't give its room away. */
const DISK_GROW_SETTLE_MS = 10 * 60_000;
/**
 * SQL: the row's claim is of a resize that went over an unanswered one (`handleResize`) and has its own answer to come.
 * What the provider shows may be the earlier one landing after all, so it doesn't end this claim.
 */
const OVER_UNANSWERED_RESIZE_SQL = `(exists (select 1 from cloud_power_log pl where pl.instance_id = cloud_computers.instance_id and pl.action = '${RESIZE_UNANSWERED_ACTION}'
    and pl.created_at < cloud_computers.disk_reserved_at and pl.created_at >= cloud_computers.disk_reserved_at - ${2 * DISK_GROW_SETTLE_MS})
  and not exists (select 1 from cloud_power_log pl where pl.instance_id = cloud_computers.instance_id and pl.action = '${RESIZE_UNANSWERED_ACTION}' and pl.created_at = cloud_computers.disk_reserved_at))`;
/** Exec gets this long; the command gives itself 40 s. */
const PREPARE_STOP_TIMEOUT_MS = 45_000;
/** `ade brain update` puts the newer ADE on the disk (`$ADE_HOME/bin`), which the image's PATH doesn't reach. */
const PREPARE_STOP_COMMAND = 'PATH="$ADE_HOME/bin:$PATH" ade cloud prepare-stop --timeout 40 --json';
const ZERO_STOP_RETRY_GUARD_MS = 2 * 60_000;
const STOP_RETRIES = 3;
const STOP_RETRY_DELAY_MS = 3_000;
const GONE_CHECKS_PER_TICK = 5;
/** Daily work waits for the provider's compute meter to land. */
const DAILY_AFTER_HOUR_UTC = 2;
/** Most accounts one tick starts a new period for; the rest wait for the next minute. */
const PERIOD_ROLLS_PER_TICK = 200;
/** How long a daily run holds its claim, so overlapping ticks don't both run it. */
const DAILY_CLAIM_MS = 15 * 60_000;
const OWNER_CHECK_INTERVAL_MS = 10 * 60_000;
const OWNER_ALERT_REPEAT_MS = 24 * 60 * 60_000;
const WALLET_ALERT_USD = 15;
const AWAKE_LIMIT_ALERT_FRACTION = 0.8;

type TickComputer = ComputerRow & { last_seen_at: number | null };

export async function runCloudMinuteCron(env: CloudEnv, options: { now?: number; provider?: CloudProvider; waitUntil?: CloudWaitUntil } = {}): Promise<void> {
  const now = options.now ?? Date.now();
  const waitUntil = options.waitUntil;
  // Independent per-minute maintenance tasks run concurrently before the compute tick:
  // chat message expiry, leftover R2 sweeps, Linear grant renewal, and phone stops -> pricing sync.
  await Promise.all([
    expireChatMessages(env, now).catch((error: unknown) => {
      reportCloudFailure("cloud.chat_messages_sweep_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
    sweepLeftovers(env, now).catch((error: unknown) => {
      reportCloudFailure("cloud.storage_sweeps_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
    finishOrphanedSessionEdits(env, now).catch((error: unknown) => {
      reportCloudFailure("cloud.session_edits_sweep_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
    runLinearRenewalCron(env, now).catch((error: unknown) => {
      reportCloudFailure("cloud.linear_renewal_cron_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
    (async () => {
      await stopPhonesDue(env, now).catch((error: unknown) => {
        reportCloudFailure("cloud.phone_stops_failed", { message: error instanceof Error ? error.message : "unknown" });
      });
      await reconcileOpenBuilds(env, now, waitUntil).catch((error: unknown) => {
        reportCloudFailure("cloud.phone_builds_failed", { message: error instanceof Error ? error.message : "unknown" });
      });
      // Pricing v3: each cloud iPhone on its price now, with or without computers (`adPrice.ts`). Never throws.
      await syncPhonePricesInTick(env as GravityEnv, now);
    })(),
  ]);
  // The DAEX Cloud Mac (`macProvider.ts`): held starts, extends, the switch going back, orphans. Its own NoMac
  // reads, beside the Linux tick (never ahead of it: a slow NoMac must not make the zero stop late), awaited at the end.
  const macTick = runMacTick(env, now).catch((error: unknown) => {
    reportCloudFailure("cloud.mac_tick_failed", { message: error instanceof Error ? error.message : "unknown" });
  });
  try {
    await runComputerTick(env, now, options, waitUntil);
  } finally {
    await macTick;
    await evaluateUnverifiedSpendBackstop(env, now, waitUntil);
  }
}

async function runComputerTick(env: CloudEnv, now: number, options: { provider?: CloudProvider }, waitUntil: CloudWaitUntil | undefined): Promise<void> {
  const key = env.AGENT37_API_KEY?.trim();
  if (!key && !env.NOMAC_API_KEY?.trim()) return;
  const rows = await env.DB.prepare(`
    select c.*, m.last_seen_at as last_seen_at
    from cloud_computers c
    left join machines m on m.user_id = c.user_id and m.machine_key = c.machine_key
    where c.deleted_at is null
  `).all<TickComputer>();
  // Each one's bot link (`withBotLinks`): a CTO home already its bot's skips the backfill below.
  const computers = await withBotLinks(env, rows.results ?? []);
  // The router: a Mac's row goes to NoMac, every other computer to Agent 37 (`createComputerProvider`).
  const provider = options.provider ?? createComputerProvider(env);
  if (!provider) return;
  // The account jobs (disk days to bill, the month's cost against the owner's limit) and Verify orphan reaper run with no computer left too.
  if (computers.length === 0) {
    await sweepOrphanVerifyRunners(env, provider, now, { waitUntil }).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_orphan_sweep_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
    await runOwnerChecks(env, provider, [], [], now);
    await runDaily(env, provider, [], now, waitUntil);
    return;
  }

  const instances = await readForTick(env, "cloud.tick_list_failed", now, () => provider.listInstances());
  if (!instances) {
    // The list only moves statuses and finds gone computers; the zero stop and the warnings read the rows. So an
    // unreadable list (Agent 37 down or its key missing, or the Mac's key missing) never lets a computer of either
    // kind run past 0 credits unwarned: each stop goes to its own provider, and one that fails is reported.
    await sweepOrphanVerifyRunners(env, provider, now, { instances: null, waitUntil }).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_orphan_sweep_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
    await settleAccounts(env, provider, computers.filter((computer) => !isPendingId(computer.instance_id)), now);
    await runOwnerChecks(env, provider, [], computers, now);
    return;
  }

  const byId = new Map(instances.map((instance) => [instance.id, instance]));
  const pendingStatements: D1PreparedStatement[] = [];
  const pendingAdoptions: Array<{ at: number; row: TickComputer; instance: CloudInstance }> = [];
  const pendingDeletes: string[] = [];
  const live: TickComputer[] = [];
  // Accounts whose disk the provider just confirmed (a lost create or copy adopted, a lost grow settled): today's disk row follows.
  const diskConfirmed = new Map<string, true>();
  const taken = new Set(computers.filter((computer) => !isPendingId(computer.instance_id)).map((computer) => computer.instance_id));
  for (const computer of computers) {
    if (isPendingId(computer.instance_id)) {
      adoptPending(env, computer, instances, taken, now, pendingStatements, pendingAdoptions, pendingDeletes, live);
      if (!isPendingId(computer.instance_id)) diskConfirmed.set(computer.user_id, true);
    } else {
      live.push(computer);
    }
  }
  if (pendingStatements.length) {
    const pendingResults = await env.DB.batch([...pendingStatements, ...await diskDayStatements(env, diskConfirmed, now)]);
    for (const adoption of pendingAdoptions) {
      if (pendingResults[adoption.at]?.meta.changes === 1) {
        await captureAdoptedComputerAction(env, waitUntil, { row: adoption.row, instance: adoption.instance, now });
      }
    }
  }
  diskConfirmed.clear();
  if (pendingDeletes.length) {
    await env.DB.batch(pendingDeletes.flatMap((id) => [
      env.DB.prepare("delete from cloud_computers where instance_id = ?").bind(id),
      env.DB.prepare("delete from cloud_bot_computers where instance_id = ?").bind(id),
      env.DB.prepare("delete from cloud_chat_runners where instance_id = ?").bind(id),
    ]));
  }

  const statements: D1PreparedStatement[] = [];
  const gone: TickComputer[] = [];
  const keyed: string[] = [];
  for (const computer of live) {
    const instance = byId.get(computer.instance_id);
    if (!instance) {
      gone.push(computer);
      continue;
    }
    statements.push(...(updateBootStatements(env, computer, instance.status, now) ?? statusChangeStatements(env, computer, instance.status, now, "seen_by_tick")));
    if (instance.metadata.ade_machine_key && instance.metadata.ade_machine_key !== computer.machine_key) {
      computer.machine_key = instance.metadata.ade_machine_key;
      keyed.push(computer.instance_id);
      statements.push(env.DB.prepare("update cloud_computers set machine_key = ? where instance_id = ?").bind(computer.machine_key, computer.instance_id));
      const named = nameMachineAfterComputerStatement(env, computer, computer.machine_key);
      if (named) statements.push(named);
    }
    // The lane it holds, kept on its row so the 30-day rule and a freed lane never depend on a live read.
    const lane = laneFactsStatement(env, computer.instance_id, computer, instance.metadata);
    if (lane) statements.push(lane);
    // A CTO home made before bots is its project's bot (`botComputers.ts`).
    const bot = botFactsStatement(env, computer.instance_id, computer, instance.metadata, now);
    if (bot) statements.push(bot);
    // The provider's disk is the truth. A grow whose answer was lost settles from it, running or not: at once when
    // it shows the new size, or after the settle window (then the room goes back); a grow that landed is billed
    // from today's row. With no grow waiting, a row ahead of a resting computer comes back down.
    const disk = instance.resources?.disk;
    const pending = computer.disk_reserved_at != null;
    // A size change claims the computer the same way with its disk as it was (`handleResize`): the disk says nothing about it.
    const grows = computer.disk_confirmed_gb !== computer.disk_gb;
    const expired = pending && now - computer.disk_reserved_at! >= DISK_GROW_SETTLE_MS;
    // With no reading of the disk, a claim still expires: back to the size before it.
    const settled = disk != null && disk > 0 ? disk : expired ? computer.disk_confirmed_gb ?? computer.disk_gb : null;
    const settles = settled != null && (pending ? grows && settled >= computer.disk_gb || expired : settled !== computer.disk_gb && isRestingStatus(instance.status));
    if (settles) {
      const heldOn = expired ? "0" : OVER_UNANSWERED_RESIZE_SQL;
      statements.push(env.DB.prepare(`update cloud_computers set disk_gb = ?, disk_confirmed_gb = case when ${heldOn} then ? end, disk_reserved_at = case when ${heldOn} then disk_reserved_at end
        where instance_id = ? and disk_gb = ? and disk_reserved_at is ?`)
        .bind(settled, settled, computer.instance_id, computer.disk_gb, computer.disk_reserved_at));
      if (pending) diskConfirmed.set(computer.user_id, true);
      computer.disk_gb = settled;
      computer.disk_reserved_at = null;
      computer.disk_confirmed_gb = null;
    }
    statements.push(...shapeFromProviderStatements(env, computer, instance, now));
  }
  statements.push(...await diskDayStatements(env, diskConfirmed, now));
  if (statements.length) await env.DB.batch(statements);
  // Pricing v3: each running computer on its price now; a window that ended goes back at its end (`adPrice.ts`).
  await syncAdPricesInTick(env as GravityEnv, live, now);
  // A chat launch's follow-ups that waited for the computer's key join its chat.
  for (const instanceId of keyed) await carryLaunchMessagesForComputer(env, instanceId, now);

  await confirmGone(env, provider, gone, live, now);
  // The owner's block list: a computer of a blocked account that isn't stopped (one a launch finished after the block) is stopped now.
  try {
    await enforceBlocksInTick(env, provider, live, now);
  } catch (error) {
    reportCloudFailure("cloud.block_tick_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  await settleAccounts(env, provider, live, now);
  // Rollbacks for updates that never reported in. A resting computer is never updated here (that would wake it).
  try {
    // A Mac has no template update: its drive brings its own DAEX (`boot.sh`).
    await runCloudAutoUpdates(env, provider, live.filter((computer) => !isMacRow(computer)), now);
  } catch (error) {
    reportCloudFailure("cloud.auto_updates_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  // Run `sleepUnseen` before `sleepHungComputers` so both never race on the same silent computer row.
  await sleepUnseen(env, provider, live, now);
  await Promise.all([
    sleepHungComputers(env, provider, live, now),
    askSilentSignIns(env, provider, live, now),
    sweepOrphanVerifyRunners(env, provider, now, { instances, waitUntil }).catch((error: unknown) => {
      reportCloudFailure("cloud.verify_orphan_sweep_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
  ]);
  await runOwnerChecks(env, provider, instances, live, now);
  await runDaily(env, provider, live, now, waitUntil);
}

/**
 * The provider's CPU and memory are the truth too. A resize the computer asked
 * for restarts it, which drops that request, and the Worker keeps its writes
 * alive for only 30 s after a disconnect: one the provider took longer over
 * leaves the row at the old size, shown and billed as it. The time so far is
 * charged at the old size and the new size starts its stretch here, guarded
 * so a resize that did finish its own writes meanwhile is not charged twice.
 */
function shapeFromProviderStatements(env: CloudEnv, computer: TickComputer, instance: CloudInstance, now: number): D1PreparedStatement[] {
  const cpu = instance.resources?.cpu;
  const memory = instance.resources?.memory;
  if (!cpu || !memory || instance.status === "updating") return [];
  if (cpu === computer.cpu && memory === computer.memory_gb) return [];
  const size = cloudSizeFor(computer.type, cpu, memory);
  if (!size) return [];
  logCloud("cloud.shape_from_provider", { instanceId: computer.instance_id, from: { cpu: computer.cpu, memory: computer.memory_gb }, to: { cpu, memory } });
  const statements: D1PreparedStatement[] = [];
  if (size.multiplierMilli !== computer.multiplier_milli && computer.awake_since != null && computer.awake_since <= now) {
    statements.push(...restartStretchStatements(env, computer, now));
  }
  // Off any ad price: Pricing v3's step later in this tick puts the new size on its price (`syncAdPricesInTick`).
  statements.push(env.DB.prepare("update cloud_computers set cpu = ?, memory_gb = ?, multiplier_milli = ?, ad_full_milli = null where instance_id = ? and cpu = ? and memory_gb = ?")
    .bind(size.cpu, size.memoryGb, size.multiplierMilli, computer.instance_id, computer.cpu, computer.memory_gb));
  computer.cpu = size.cpu;
  computer.memory_gb = size.memoryGb;
  computer.multiplier_milli = size.multiplierMilli;
  computer.ad_full_milli = null;
  // The size change this claim was for is done. A grow's stays until the disk shows it (`disk_confirmed_gb`).
  if (computer.disk_reserved_at != null && computer.disk_confirmed_gb === computer.disk_gb) {
    statements.push(env.DB.prepare(`update cloud_computers set disk_reserved_at = null, disk_confirmed_gb = null where instance_id = ? and disk_reserved_at = ? and not ${OVER_UNANSWERED_RESIZE_SQL}`)
      .bind(computer.instance_id, computer.disk_reserved_at));
    computer.disk_reserved_at = null;
    computer.disk_confirmed_gb = null;
  }
  return statements;
}

/** A reservation the Worker didn't finish: adopted by its request tag, or given up on. */
function adoptPending(
  env: CloudEnv,
  computer: TickComputer,
  instances: CloudInstance[],
  taken: Set<string>,
  now: number,
  statements: D1PreparedStatement[],
  adoptions: Array<{ at: number; row: TickComputer; instance: CloudInstance }>,
  deletes: string[],
  live: TickComputer[],
): void {
  // The tag comes from the client: one that matches a computer already in a row
  // adopts nothing, and that reservation times out like any other. Another
  // server's computer (a provider key shared for a test) is never adopted.
  const instance = computer.request_id
    ? instances.find((entry) => entry.metadata.ade_request_id === computer.request_id && !taken.has(entry.id) && isOwnEnvironment(env, entry))
    : undefined;
  if (instance) {
    taken.add(instance.id);
    const machineKey = instance.metadata.ade_machine_key ?? null;
    adoptions.push({ at: statements.length, row: computer, instance });
    statements.push(...adoptionStatements(env, { pendingId: computer.instance_id, instance, machineKey, now, reason: "adopted_by_tick" }));
    computer.instance_id = instance.id;
    computer.machine_key = machineKey ?? computer.machine_key;
    computer.status = instance.status;
    computer.status_changed_at = now;
    computer.awake_since = isMeteredStatus(instance.status) ? now : null;
    computer.last_awake_at = now;
    live.push(computer);
    return;
  }
  if (now - computer.created_at > PENDING_TIMEOUT_MS) deletes.push(computer.instance_id);
}

/** A computer missing from the list is confirmed by id before its row is closed. */
async function confirmGone(env: CloudEnv, provider: CloudProvider, gone: TickComputer[], live: TickComputer[], now: number): Promise<void> {
  for (const computer of gone.slice(0, GONE_CHECKS_PER_TICK)) {
    try {
      await provider.getInstance(computer.instance_id);
    } catch (error) {
      if (!(error instanceof CloudProviderError && error.status === 404)) continue;
      const [logged] = await env.DB.batch(goneFromProviderStatements(env, computer, now));
      live.splice(live.indexOf(computer), 1);
      // Our own delete closed it after this tick read it: nothing went missing.
      if (!logged?.meta?.changes) continue;
      // Nobody here deleted it: worth a look every time.
      reportCloudFailure("cloud.computer_gone", { instanceId: computer.instance_id });
    }
  }
}

async function accountsOf(env: CloudEnv, byUser: Map<string, unknown>): Promise<AccountRow[]> {
  const userIdsJson = JSON.stringify([...byUser.keys()]);
  const [accounts, upstreamCredits] = await env.DB.batch([
    env.DB.prepare("select * from cloud_accounts where user_id in (select value from json_each(?))").bind(userIdsJson),
    env.DB.prepare("select user_id, period_start, used_milli from cloud_upstream_credits where user_id in (select value from json_each(?))").bind(userIdsJson),
  ]);
  const rows = (accounts?.results ?? []) as AccountRow[];
  const byUserPeriod = new Map(((upstreamCredits?.results ?? []) as Array<{ user_id: string; period_start: number; used_milli: number }>).map((entry) => [`${entry.user_id}:${entry.period_start}`, entry.used_milli]));
  for (const account of rows) {
    account.upstream_used_milli = byUserPeriod.get(`${account.user_id}:${account.period_start}`) ?? 0;
  }
  return rows;
}

/**
 * The account, its computers' stretches and its running credits phones read in one batch (one
 * snapshot), the tick's `owned` rows updated in place: what a stop, a price move or a phone's
 * settle since the tick's read charged is counted once. Null when the read fails: the tick's own
 * rows decide, as before.
 */
async function freshAccountAndComputers(env: CloudEnv, userId: string, owned: TickComputer[], now: number): Promise<{ account: AccountRow; phoneMilli: number } | null> {
  try {
    const [accounts, rows, phones, upstreamCredits] = await env.DB.batch([
      env.DB.prepare("select * from cloud_accounts where user_id = ?").bind(userId),
      env.DB.prepare("select instance_id, status, status_changed_at, awake_since, multiplier_milli, ad_full_milli from cloud_computers where instance_id in (select value from json_each(?))")
        .bind(JSON.stringify(owned.map((computer) => computer.instance_id))),
      liveCreditPhonesRead(env.DB, userId),
      upstreamCreditsRead(env.DB, userId),
    ]);
    const account = (accounts?.results as AccountRow[] | undefined)?.[0];
    if (!account) return null;
    account.upstream_used_milli = upstreamUsedMilliOfRead(upstreamCredits, account);
    type Fresh = Pick<TickComputer, "instance_id" | "status" | "status_changed_at" | "awake_since" | "multiplier_milli" | "ad_full_milli">;
    const byId = new Map(((rows?.results ?? []) as Fresh[]).map((row) => [row.instance_id, row]));
    for (const computer of owned) {
      const row = byId.get(computer.instance_id);
      if (row) Object.assign(computer, row);
    }
    return { account, phoneMilli: unsettledPhoneMilliOfRead(phones, account, now) };
  } catch (error) {
    reportCloudFailure("cloud.tick_fresh_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

/**
 * Period rolls, the 80/95/zero warnings, and the 0-hours stop. At 0 hours
 * only the computers whose size uses hours stop and lose their timed wakes:
 * a Small computer keeps working (Pricing v2), except on an account with no
 * free plan (`hasNoFreePlan`), which runs nothing once it is out. Answers the
 * accounts with computers that may not wake.
 */
async function settleAccounts(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number): Promise<Set<string>> {
  const byUser = groupByUser(computers);
  if (byUser.size === 0) return new Set();
  const accounts = await accountsOf(env, byUser);
  let rolls = 0;
  /** Accounts with computers that may not wake now (0 hours), why, and the Small ones that still may. */
  const blockedWhy = new Map<string, { reason: WakeBlock; keep: string[] }>();
  // Running credits phones' minutes their provider hasn't billed yet: spent already, as the limits count them.
  // Read for the period before a roll; a phone of a rolled account is settled into its old period by the roll.
  const phones = await unsettledPhoneMilliByUser(env, accounts.filter((row) => row.deleted_at == null), now);
  let inJobsPromise: Promise<Set<string>> | null = null;
  const readInJobs = (): Promise<Set<string>> => (inJobsPromise ??= computersInJobs(env));
  const isUnverifiedFree = unverifiedFreeAccountCheck(env, accounts.map((row) => row.user_id));
  const unverifiedSpendCharges: D1PreparedStatement[] = [];
  await runWithConcurrency(accounts, 6, async (row) => {
    // Most accounts roll at once on the 1st: a tick does its share and leaves the rest due.
    if (row.deleted_at == null && row.period_end <= now && ++rolls > PERIOD_ROLLS_PER_TICK) return;
    try {
      if (row.deleted_at != null) {
        // A create that was still running when the account was deleted lands here once adopted.
        for (const computer of byUser.get(row.user_id) ?? []) {
          await deleteThroughGate(env, provider, computer, { who: "system", reason: "account_deleted" }, { ask: { at: now, save: "none" } });
        }
        await forgetDeletedAccountComputers(env, row.user_id);
        return;
      }
      let account = await rollPeriodIfDue(env, row, now);
      const owned = byUser.get(account.user_id) ?? [];
      // A roll restarted the open stretches at this instant (see startFreshPeriod).
      if (account !== row) {
        for (const computer of owned) if (computer.awake_since != null && computer.awake_since <= now) computer.awake_since = now;
      }
      if (await isUnverifiedFree(account)) {
        const charges = owned.flatMap((c) => c.awake_since == null || c.awake_since >= now ? [] :
          spendStatements(env, account.user_id, "compute", computeCostMicrosFor(now - c.awake_since,
            { type: c.type, cpu: c.cpu, memoryGb: c.memory_gb }), now, c.instance_id + ":" + c.awake_since, statusGuard(c)));
        if (charges.length) unverifiedSpendCharges.push(...charges);
      }
      let phoneMilli = account === row ? phones.get(account.user_id) ?? 0 : 0;
      let used = liveUsedMilli(account, owned, now) + phoneMilli;
      let state = hoursState(account, used);
      // The rows are from the tick's start: a request since (a stop, a move between prices) may have charged
      // an open stretch into `used_milli`, which the stale row would count again. Before a stop or a
      // warning acts on it, the account and its awake computers are read again, together.
      if (account === row && (state === "zero" || hoursWarningDue(account, state)) && owned.some((computer) => computer.awake_since != null)) {
        const fresh = await freshAccountAndComputers(env, account.user_id, owned, now);
        if (fresh) {
          // The phones are read again too: a phone's settle meanwhile moved its use into `used_milli`.
          ({ account, phoneMilli } = fresh);
          used = liveUsedMilli(account, owned, now) + phoneMilli;
          state = hoursState(account, used);
        }
      }
      const runsNothing = hasNoFreePlan(account);
      await warnHours(env, account, state, used, now, runsNothing);
      if (state === "zero") {
        const upstreamHasCredits = liveUpstreamLeftMilli(account, owned, now) > 0;
        const stopped = owned.filter((computer) => {
          if (computer.upstream && upstreamHasCredits) return false;
          return runsNothing || usesHours(computer.multiplier_milli);
        });
        blockedWhy.set(account.user_id, {
          reason: "out_of_hours",
          keep: owned.filter((computer) => !stopped.includes(computer)).map((computer) => computer.instance_id),
        });
        await stopAll(env, provider, stopped, now, "out_of_hours", readInJobs);
        // A credits phone uses the same balance: held to it now, not at its next check.
        if (phones.has(account.user_id)) await enforcePhoneAllowance(env, account.user_id, now);
      }
    } catch (error) {
      // One account's failure must not cost every other account its tick.
      reportCloudFailure("cloud.tick_account_failed", { userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
    }
  });
  // Flush all unverified-account compute spend statements sequentially in bounded batches (avoiding
  // N+1 contention on `(bucket_hour, 'compute')` across accounts; `statusGuard` keeps stopped VMs idempotent).
  for (let i = 0; i < unverifiedSpendCharges.length; i += 60) {
    try {
      await env.DB.batch(unverifiedSpendCharges.slice(i, i + 60));
    } catch (error) {
      reportCloudFailure("cloud.unverified_spend_batch_failed", {
        batchStart: i,
        statements: Math.min(60, unverifiedSpendCharges.length - i),
        message: error instanceof Error ? error.message : "unknown",
      });
    }
  }
  // One query however many accounts are blocked. Scheduled work is refused while wakes are: a timed
  // wake reaches only a sleeping computer, and these are stopped.
  // The person hears once a period that their timed wake-ups were cancelled (`accountNotices.ts`).
  await cancelTimedWakes(env, blockedWhy, now);
  return new Set(blockedWhy.keys());
}

/**
 * Asks each awake computer to interrupt its work and save it (its chats and
 * each lane's backup, `prepare-stop`), then stops it; a sleeper just stops.
 * For the computers whose wakes are refused at 0 hours: the sizes that use
 * hours, or every one on an account with no free plan. A computer whose prepare-stop reported current backups
 * rests with them (`markRestedWithBackups`), so a cleanup can delete it later
 * with no wake. Nothing wakes it again for free.
 */
async function stopAll(
  env: CloudEnv,
  provider: CloudProvider,
  computers: TickComputer[],
  now: number,
  reason: WakeBlock,
  readInJobs: () => Promise<Set<string>> = () => computersInJobs(env),
): Promise<void> {
  // A server move in flight finishes first (it is bounded): stopped mid-copy, both computers would be left half-moved.
  const inJobs = await readInJobs();
  await runWithConcurrency(computers, 4, async (computer) => {
    if (computer.cold_storage === 1) return;
    if (inJobs.has(computer.instance_id)) return;
    if (computer.free_wake_until != null && computer.free_wake_until > now) return;
    const stoppable = isMeteredStatus(computer.status) || computer.status === "sleeping" || computer.status === "waking" || computer.status === "starting";
    if (!stoppable) return;
    if (computer.zero_stop_started_at != null && now - computer.zero_stop_started_at < ZERO_STOP_RETRY_GUARD_MS) return;
    await env.DB.prepare("update cloud_computers set zero_stop_started_at = ? where instance_id = ?").bind(now, computer.instance_id).run();
    computer.zero_stop_started_at = now;
    let backupReportId: string | null = null;
    if (isMeteredStatus(computer.status)) {
      let liveStatus: string;
      try {
        // Re-check live provider status so an instance that already slept is never woken by exec right before stop.
        liveStatus = (await provider.getInstance(computer.instance_id)).status;
      } catch (error) {
        // Never cold-stop an awake box without running PREPARE_STOP_COMMAND on a transient status read outage; next tick retries.
        reportCloudFailure("cloud.prepare_stop_status_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
        return;
      }
      if (isMeteredStatus(liveStatus)) {
        try {
          const result = await provider.exec(computer.instance_id, PREPARE_STOP_COMMAND, PREPARE_STOP_TIMEOUT_MS);
          backupReportId = result.exitCode === 0 ? prepareStopBackupReportId(result.stdout) : null;
          logCloud("cloud.prepare_stop_done", { instanceId: computer.instance_id, exitCode: result.exitCode, backups: backupReportId != null });
        } catch (error) {
          reportCloudFailure("cloud.prepare_stop_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
        }
      }
    }
    if (await stopWithRetry(env, provider, computer, now, reason)) {
      await markRestedWithBackups(env, computer.instance_id, backupReportId, now);
    }
  });
}

/** True when the computer is stopped now. */
async function stopWithRetry(env: CloudEnv, provider: CloudProvider, computer: TickComputer, now: number, reason: string): Promise<boolean> {
  for (let attempt = 0; attempt < STOP_RETRIES; attempt += 1) {
    try {
      const status = await provider.stopInstance(computer.instance_id, reason);
      const statements = statusChangeStatements(env, computer, status, now, reason);
      if (statements.length) await env.DB.batch(statements);
      return true;
    } catch (error) {
      if (error instanceof CloudProviderError && error.status === 400) {
        // Cold storage: a stop can't apply. If something wakes it, a later tick stops it.
        await env.DB.prepare("update cloud_computers set cold_storage = 1 where instance_id = ?").bind(computer.instance_id).run();
        computer.cold_storage = 1;
        return false;
      }
      if (!(error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE)) {
        reportCloudFailure("cloud.stop_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
        return false;
      }
      if (attempt < STOP_RETRIES - 1) await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_DELAY_MS));
    }
  }
  return false;
}

/** `ade cloud prepare-stop --json`: the backup report its save made, when it says every lane is saved. */
export function prepareStopBackupReportId(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown> | null;
    const result = (parsed?.result && typeof parsed.result === "object" ? parsed.result : parsed) as Record<string, unknown> | null;
    // Only a stop that was really prepared: a turn still running (or a chat not saved) can write after the save.
    if (!result || result.stillRunning !== 0 || result.chatsNotUploaded !== 0 || result.timedOut !== false) return null;
    const backups = result.backups as Record<string, unknown> | null | undefined;
    return backups && backups.state === "current" && typeof backups.reportId === "string" ? backups.reportId : null;
  } catch {
    return null;
  }
}

/**
 * Awake with no check-in for 10 minutes, or never checked in at all: sleep it.
 * A server launch's new computer has no machine row to check in with until it
 * signed in, and a person may take a while to tap Approve: it stays awake
 * while its launch is joining, up to the join window's end.
 */
async function sleepUnseen(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number): Promise<void> {
  const unseen = computers.filter((computer) => (computer.free_wake_until == null || computer.free_wake_until <= now) && silentMs(computer, now) > NO_CHECK_IN_MS);
  await runWithConcurrency(await withoutJoiningOrInJob(env, unseen, now), 4, async (computer) => {
    try {
      // It may run and only be signed out: asked while it is awake, so its person reads that and not "offline".
      await recordIfSignedOut(env, provider, computer, now);
      // The answer can take a while: a sign-in asked for meanwhile keeps it awake.
      if ((await computersSigningIn(env, now)).includes(computer.instance_id)) return;
      const status = await provider.sleepInstance(computer.instance_id, "no_check_in");
      const statements = statusChangeStatements(env, computer, status, now, "no_check_in");
      if (statements.length) await env.DB.batch(statements);
      logCloud("cloud.slept_no_check_in", { instanceId: computer.instance_id });
    } catch (error) {
      reportCloudFailure("cloud.backstop_sleep_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  });
}

/** Dead/unreachable brain backstop (neither `/activity` nor `machines.last_seen_at` fresh for 30m). */
const HUNG_DEAD_BRAIN_MS = 30 * 60_000;
/** Alive-but-stuck-idle backstop (0 running agents and no `/use` for 90m — safely above older brains' 60m `/use` throttle and 60m quiet builds). */
const HUNG_IDLE_NO_AGENTS_MS = 90 * 60_000;

/**
 * Server-side hung/stuck-idle safety net for BOTH Linux and Mac computers:
 * - Unreachable/hung brain: running >= 30m with neither `/activity` (`reported_at`) nor `machines.last_seen_at`
 *   updated in the last 30m (checking `last_seen_at` protects older brains on long single agent runs).
 * - Stuck idle (e.g. forgotten open terminal or old brain stuck `busy=1`): running >= 90m with `running_agents = 0`,
 *   no real work (`last_active_at`) for >= 90m, and `agents_quiet_since` >= 90m ago.
 * Never interrupts computers with `running_agents > 0`, recent `last_active_at < 90m`, active builds, joining launches, server jobs, or active sign-in.
 */
async function sleepHungComputers(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number): Promise<void> {
  const candidates = computers.filter((computer) =>
    computer.status === "running"
    && computer.awake_since != null
    && computer.idle_claimed_at == null
    && (computer.free_wake_until == null || computer.free_wake_until <= now)
    && now - Math.max(computer.status_changed_at ?? computer.awake_since, computer.update_started_at ?? 0) >= HUNG_DEAD_BRAIN_MS
    && now - (computer.last_awake_at ?? computer.awake_since) >= HUNG_DEAD_BRAIN_MS,
  );
  if (candidates.length === 0) return;
  const eligible = await withoutJoiningOrInJob(env, candidates, now, "none");
  if (eligible.length === 0) return;
  const idsJson = JSON.stringify(eligible.map((computer) => computer.instance_id));
  const userIdsJson = JSON.stringify([...new Set(eligible.map((computer) => computer.user_id))]);
  const [activityBatch, guardBatch, paidBatch] = await env.DB.batch([
    env.DB.prepare(`
      select instance_id, running_agents, reported_at, agents_quiet_since
      from cloud_computer_activity
      where instance_id in (select value from json_each(?))
    `).bind(idsJson),
    env.DB.prepare(`
      select instance_id, guard_active_at, active_work_at, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start
      from cloud_wake_guards
      where instance_id in (select value from json_each(?))
    `).bind(idsJson),
    env.DB.prepare(`
      select user_id from cloud_accounts
      where user_id in (select value from json_each(?)) and (${PAID_RULES_SQL})
    `).bind(userIdsJson),
  ]);
  const activityRows = (activityBatch?.results ?? []) as Array<{
    instance_id: string;
    running_agents: number;
    reported_at: number;
    agents_quiet_since: number | null;
  }>;
  const guardRows = (guardBatch?.results ?? []) as Array<{
    instance_id: string;
    guard_active_at: number | null;
    active_work_at: number | null;
    timed_wake_streak: number | null;
    timed_wake_streak_active_at: number | null;
    timed_wake_window_start: number | null;
  }>;
  const paidUsers = new Set(((paidBatch?.results ?? []) as Array<{ user_id: string }>).map((row) => row.user_id));
  const activityById = new Map(activityRows.map((row) => [row.instance_id, row]));
  const guardById = new Map(guardRows.map((row) => [row.instance_id, row]));
  const hung = eligible.filter((computer) => {
    const activity = activityById.get(computer.instance_id);
    const guard = guardById.get(computer.instance_id);
    const effectiveLastActiveAt = Math.max(computer.last_active_at ?? 0, guard?.guard_active_at ?? 0) || null;
    const activeWorkFresh = guard?.active_work_at != null && now - guard.active_work_at < HUNG_DEAD_BRAIN_MS;
    const activityStale = !activity || now - activity.reported_at >= HUNG_DEAD_BRAIN_MS;
    const seenStale = computer.last_seen_at == null || now - computer.last_seen_at >= HUNG_DEAD_BRAIN_MS;
    if (activityStale && seenStale && (effectiveLastActiveAt == null || now - effectiveLastActiveAt >= HUNG_DEAD_BRAIN_MS)) {
      return true;
    }
    const awakeMs = Math.min(
      now - Math.max(computer.status_changed_at ?? computer.awake_since!, computer.update_started_at ?? 0),
      now - (computer.last_awake_at ?? computer.awake_since!),
    );
    const staleHumanWork = effectiveLastActiveAt == null || now - effectiveLastActiveAt >= HUNG_IDLE_NO_AGENTS_MS;
    // Free computers that already hit the 24h unattended timed-wake cap with 90m+ of zero human
    // activity are put to sleep even if their cron loop still holds `running_agents > 0`.
    if (
      !paidUsers.has(computer.user_id)
      && awakeMs >= HUNG_IDLE_NO_AGENTS_MS
      && staleHumanWork
      && effectiveTimedWakeStreak(guard, now) >= TIMED_WAKE_CAP_FREE
    ) {
      return true;
    }
    if (
      awakeMs >= HUNG_IDLE_NO_AGENTS_MS
      && staleHumanWork
      && activity != null
      && activity.running_agents === 0
      && !activeWorkFresh
      && now - (activity.agents_quiet_since ?? activity.reported_at) >= HUNG_IDLE_NO_AGENTS_MS
    ) {
      return true;
    }
    return false;
  });
  if (hung.length === 0) return;
  const signingIn = new Set(await computersSigningIn(env, now));
  await runWithConcurrency(hung.filter((computer) => !signingIn.has(computer.instance_id)), 4, async (computer) => {
    try {
      if (isMacRow(computer)) {
        await stopMac(env, computer, now, "hung_backstop");
      } else {
        const status = await provider.sleepInstance(computer.instance_id, "hung_backstop");
        const statements = statusChangeStatements(env, computer, status, now, "hung_backstop");
        if (statements.length) await env.DB.batch(statements);
      }
      logCloud("cloud.slept_hung_backstop", { instanceId: computer.instance_id, mac: isMacRow(computer) });
    } catch (error) {
      reportCloudFailure("cloud.hung_backstop_sleep_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  });
}

/** Finds the computers that lost their sign-in while they are still awake to say so (`ASK_SIGN_IN_AFTER_MS`). */
async function askSilentSignIns(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number): Promise<void> {
  const silent = computers.filter((computer) => {
    const ms = silentMs(computer, now);
    return !foundSignedOut(computer) && ms > ASK_SIGN_IN_AFTER_MS && ms <= ASK_SIGN_IN_UNTIL_MS;
  });
  const due = await withoutJoiningOrInJob(env, silent, now);
  await runWithConcurrency(nextInTurn(due, ASK_SIGN_IN_PER_TICK, 60_000, now), 4, async (computer) => {
    await recordIfSignedOut(env, provider, computer, now);
  });
}

/** Others at each run: the ones that give no useful answer stay in the list, and must not take every question. */
function nextInTurn<T>(due: T[], perRun: number, runEveryMs: number, now: number): T[] {
  const first = due.length > 0 ? (Math.floor(now / runEveryMs) * perRun) % due.length : 0;
  return [...due.slice(first), ...due.slice(0, first)].slice(0, perRun);
}

/** How long an awake computer has said nothing; 0 for one at rest. */
function silentMs(computer: TickComputer, now: number): number {
  if (computer.status !== "running" || computer.awake_since == null) return 0;
  // Its wake, not its stretch: a rate move (Pricing v3) or the daily settle restarts the stretch, not the clock.
  // An update restarts it: its new image starts quiet.
  return now - Math.max(computer.last_seen_at ?? 0, computer.status_changed_at ?? computer.awake_since, computer.update_started_at ?? 0);
}

/**
 * The computers without those a step here must leave alone: one that joins its
 * account, or one in a server job. When either can't be read, a step on silent
 * computers goes on with those that checked in before; `unread: "none"` waits.
 */
async function withoutJoiningOrInJob(env: CloudEnv, computers: TickComputer[], now: number, unread: "checked_in" | "none" = "checked_in"): Promise<TickComputer[]> {
  if (computers.length === 0) return [];
  // Unread, any computer that never checked in may be a launch's still joining: those wait for a tick that reads.
  const joining = await computersJoiningLaunches(env, now).catch((error: unknown) => {
    reportCloudFailure("cloud.launch_joining_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  });
  // A server move pauses its old computer's ADE (no check-ins) and waits on the new one: both stay awake until it ends.
  const inJobs = await computersInJobs(env).catch((error: unknown) => {
    reportCloudFailure("cloud.jobs_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  });
  if (unread === "none" && (!joining || !inJobs)) return [];
  return computers.filter((computer) => (inJobs ? !inJobs.has(computer.instance_id) : computer.last_seen_at != null)
    && (joining ? !joining.has(computer.instance_id) : computer.last_seen_at != null));
}

/**
 * What a computer's own note can't say, read after its answer (that can take a while): a sign-in asked for, a
 * person's last act or a queued message (as for an idle sleep), and a move or a disk grow, which a restart would end.
 */
async function updateMustWait(env: CloudEnv, computer: ComputerRow, now: number): Promise<boolean> {
  const settled = await env.DB.prepare(`
    select 1 as ok from cloud_computers c where c.instance_id = ? and c.disk_reserved_at is null and c.moving_from is null
      and not exists (select 1 from cloud_computers m where m.moving_from = c.instance_id and m.deleted_at is null)
  `).bind(computer.instance_id).first<{ ok: number }>();
  return !settled || (await computersSigningIn(env, now)).includes(computer.instance_id) || await idleSleepBusy(env, computer, now) != null;
}

/**
 * An update for a computer that never rests. A computer updates itself at a
 * wake or when it is idle, and a chat's timer that is always due within
 * minutes lets neither come: it stays on its old version for good, and a fault
 * of that version that keeps it awake is never repaired. A sleep would not end
 * it, as the same timer wakes it again. So one with no agent at work for hours
 * is asked what keeps it awake, and when only a timer does, it takes the
 * update an idle computer takes. The timer goes on after it.
 */
async function updateKeptAwakeByTimer(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number): Promise<void> {
  // Its brain checks in, so the note it wrote is what it sees now (versions before 1.2.153 write it on a change only).
  const awake = computers.filter((computer) => !isMacRow(computer) && computer.status === "running" && computer.idle_claimed_at == null
    && now - (computer.status_changed_at ?? now) >= NO_AGENT_WORK_MS && silentMs(computer, now) <= NO_CHECK_IN_MS);
  if (awake.length === 0) return;
  const rows = (await env.DB.prepare(`
    select instance_id from cloud_computer_activity
    where instance_id in (select value from json_each(?)) and busy = 1 and running_agents = 0 and coalesce(agents_quiet_since, reported_at) <= ?
  `).bind(JSON.stringify(awake.map((computer) => computer.instance_id)), now - NO_AGENT_WORK_MS).all<{ instance_id: string }>()).results ?? [];
  const quiet = new Set(rows.map((row) => row.instance_id));
  const eligible = await withoutJoiningOrInJob(env, awake.filter((entry) => quiet.has(entry.instance_id)), now, "none");
  if (!eligible.length) return;
  const targets = await readUpdateTargets(env);
  const tracks = await resolveCloudAccountTracks(env, eligible.map((computer) => computer.user_id), now);
  const behind: Array<{ computer: TickComputer; target: string }> = [];
  for (const computer of eligible) {
    await followAccountTrack(env, computer, now, { targets, tracks });
    const target = automaticUpdateTarget(computer, targets, now);
    if (target) behind.push({ computer, target });
  }
  await runWithConcurrency(nextInTurn(behind, ASK_WHY_AWAKE_PER_RUN, OWNER_CHECK_INTERVAL_MS, now), 4, async ({ computer, target }) => {
    try {
      // A command wakes a computer at rest, and the row can be a little behind.
      if ((await provider.getInstance(computer.instance_id)).status !== "running") return;
      const state = await provider.exec(computer.instance_id, KEEP_AWAKE_STATE_COMMAND, ASK_WHY_AWAKE_TIMEOUT_MS);
      const onlyTimer = state.exitCode === 0 && onlyTimerKeepsAwake(state.stdout);
      logCloud("cloud.long_awake_asked", { instanceId: computer.instance_id, awakeMs: now - computer.status_changed_at!, onlyTimer, target });
      if (!onlyTimer || await updateMustWait(env, computer, now)) return;
      await startCloudUpdate(env, provider, computer, {
        reason: "idle",
        target,
        expectsReport: true,
        now,
        onFreeWindowClosed: (closedAt) => syncComputerPrice(env as GravityEnv, computer, closedAt),
      });
    } catch (error) {
      if (error instanceof CloudUpdateInProgressError) return;
      reportCloudFailure("cloud.long_awake_update_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  });
}

async function runOwnerChecks(env: CloudEnv, provider: CloudProvider, instances: CloudInstance[], computers: TickComputer[], now: number): Promise<void> {
  const last = await readTimeSetting(env, "owner_check_at");
  if (now - last < OWNER_CHECK_INTERVAL_MS) return;
  await writeSetting(env, "owner_check_at", String(now), now);
  // This month's estimated cost, for the owner's hard limit (D1 only).
  try {
    await refreshCostEstimate(env, computers, now);
  } catch (error) {
    reportCloudFailure("cloud.cost_estimate_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  try {
    await endMoves(env, now);
  } catch (error) {
    reportCloudFailure("cloud.move_end_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  // The ADE Cloud iPhone: live phones read again and held to their credits, and the balance's warnings.
  try {
    await runPhoneChecks(env, now);
  } catch (error) {
    reportCloudFailure("cloud.phone_checks_failed", { step: "checks", message: error instanceof Error ? error.message : "unknown" });
  }
  // Tester emails the owner added before their account had them: asked of Clerk again, each about hourly.
  try {
    await resolvePendingPhoneBeta(env, now);
  } catch (error) {
    reportCloudFailure("cloud.phone_checks_failed", { step: "beta_pending", message: error instanceof Error ? error.message : "unknown" });
  }
  // A cheaper plan's limits: an account over the plan in force is told once (new computers are refused). Nothing is freed here.
  try {
    await runPlanLimitChecks(env, computers, now);
  } catch (error) {
    reportCloudFailure("cloud.plan_cleanup_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  try {
    await updateKeptAwakeByTimer(env, provider, computers, now);
  } catch (error) {
    reportCloudFailure("cloud.long_awake_update_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  // The hidden awake cap: a wake through ADE waits or is refused at it, but a request
  // straight to a computer wakes it too, so an account past it is reported here.
  const awakeByUser = new Map<string, number>();
  for (const computer of computers) if (isMeteredStatus(computer.status)) awakeByUser.set(computer.user_id, (awakeByUser.get(computer.user_id) ?? 0) + 1);
  const pastCap = [...awakeByUser].filter(([, count]) => count > AWAKE_COMPUTER_CAP);
  for (const [userId, count] of pastCap) reportCloudFailure("cloud.awake_cap_passed", { userId, awake: count, cap: AWAKE_COMPUTER_CAP });
  const billing = await readForTick(env, "cloud.billing_read_failed", now, () => provider.billing());
  if (!billing) return;
  const alerts: string[] = [];
  // The wallet is the provider key's, shared by any server that holds it: production alone tells the owner about it.
  if (isProductionCloud(env)) {
    if (billing.balanceUsd != null && billing.balanceUsd < WALLET_ALERT_USD) {
      alerts.push(`The Agent 37 wallet is at $${billing.balanceUsd.toFixed(2)}, under $${WALLET_ALERT_USD}.`);
    }
    if (!billing.autoTopUpEnabled) alerts.push("Automatic top-up is off on the Agent 37 wallet.");
  }
  // This server's computers only: another server's awake ones are its own to report.
  const awake = instances.filter((instance) => instance.status === "running" && isOwnEnvironment(env, instance)).length;
  if (billing.instanceLimit != null && awake >= billing.instanceLimit * AWAKE_LIMIT_ALERT_FRACTION) {
    alerts.push(`${awake} computers are awake, against a limit of ${billing.instanceLimit}.`);
  }
  for (const [userId, count] of pastCap) alerts.push(`Account ${userId} has ${count} computers awake, past the cap of ${AWAKE_COMPUTER_CAP}.`);
  if (alerts.length === 0) return;
  const lastAlert = await readTimeSetting(env, "owner_alert_at");
  logCloud("cloud.owner_alert", { alerts });
  if (now - lastAlert < OWNER_ALERT_REPEAT_MS) return;
  await writeSetting(env, "owner_alert_at", String(now), now);
  const server = isProductionCloud(env) ? "" : ` (${cloudEnvironmentOf(env)})`;
  const sent = await sendCloudEmail(env, { owner: true, subject: `DAEX Cloud${server} needs attention`, text: alerts.join("\n"), failure: { event: "cloud.owner_alert_not_sent" } });
  // Given back when it didn't go out, so the next check tries again.
  if (sent === "failed") await writeSetting(env, "owner_alert_at", String(lastAlert), now);
}

/**
 * Ends the moves that are over: the source was deleted (the move worked) or
 * the new computer was (it failed). A source still there after
 * `MOVE_GRACE_MS` counts again, with the new computer: toward the computer
 * limit (`accountComputerCountSql`) and today's disk row.
 */
async function endMoves(env: CloudEnv, now: number): Promise<void> {
  const rows = await env.DB.prepare(`
    select m.instance_id, m.user_id, m.moving_from, (m.deleted_at is null and s.instance_id is not null) as source_left,
      exists (select 1 from cloud_jobs f where ${serverMoveToSql("f", "m")} and f.state in ('failed', 'cancelled')) or m.instance_id like 'pending:%' as failed
    from cloud_computers m
    left join cloud_computers s on s.instance_id = m.moving_from and s.deleted_at is null
    where m.moving_from is not null and (m.deleted_at is not null or s.instance_id is null or (m.created_at <= ?
      -- A server move still running, or being undone, holds its grace until it ends (it is bounded by its own limits).
      and not exists (select 1 from cloud_jobs j where ${serverMoveToSql("j", "m")} and ${liveJobSql("j")})))
  `).bind(now - MOVE_GRACE_MS).all<{ instance_id: string; user_id: string; moving_from: string; source_left: number; failed: number }>();
  const ended = rows.results ?? [];
  if (ended.length === 0) return;
  const statements = ended.map((row) => env.DB.prepare("update cloud_computers set moving_from = null where instance_id = ?").bind(row.instance_id));
  const sourceLeft = ended.filter((row) => row.source_left);
  const left = new Map(sourceLeft.map((row) => [row.user_id, true]));
  if (left.size) {
    // The desktop didn't finish the move (closed, or the delete failed): both computers count now. The new one may
    // hold the old one's chats, so what they borrowed outlives a later delete of the old one. Not after a server's move
    // that failed: its lane stayed on the old one.
    statements.push(...sourceLeft.filter((row) => !row.failed).map((row) => tookPlaceStatement(env, { sourceId: row.moving_from, targetId: row.instance_id, userId: row.user_id }, now)));
    reportCloudFailure("cloud.move_source_left", { count: left.size });
    statements.push(...await diskDayStatements(env, left, now));
  }
  await env.DB.batch(statements);
}

/** Today's disk row for each account in `users` (not deleted), to run after the writes that changed its disk. */
async function diskDayStatements(env: CloudEnv, users: Map<string, unknown>, now: number): Promise<D1PreparedStatement[]> {
  if (users.size === 0) return [];
  return (await accountsOf(env, users)).filter((account) => account.deleted_at == null).map((account) => diskDayStatement(env, account, now));
}

async function runDaily(env: CloudEnv, provider: CloudProvider, computers: TickComputer[], now: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (new Date(now).getUTCHours() < DAILY_AFTER_HOUR_UTC) return;
  const today = utcDay(now);
  const last = await readSetting(env, "last_daily_day");
  if (last === today) return;
  // The day is only marked done once its report went out, so a run that dies before is tried again.
  const claimedAt = await readTimeSetting(env, "daily_claim_at");
  if (now - claimedAt < DAILY_CLAIM_MS) return;
  await writeSetting(env, "daily_claim_at", String(now), now);

  await settleOpenStretches(env, computers, now);
  const macCheck = unexplainedMacMinutes(env, last, today, now).catch((error: unknown) => {
    reportCloudFailure("cloud.mac_reconcile_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
    return { complete: false, unexplained: [] };
  });
  const unexplained = await reconcileDays(env, provider, last, today, now);
  const mac = await macCheck;
  unexplained.push(...mac.unexplained);
  let told = true;
  if (unexplained.length) {
    const lines = unexplained.map((entry) => `${entry.instanceId} on ${entry.day}: ${entry.minutes} minutes`);
    // A billing mismatch: the provider counted awake time ADE didn't.
    reportCloudFailure("cloud.reconcile_unexplained", { count: unexplained.length });
    told = await sendCloudEmail(env, { owner: true, subject: "DAEX Cloud minutes the power log can't explain", text: lines.join("\n") }) !== "failed";
  }
  // Mac minutes whose email didn't go out are read and told again by the next run.
  if (mac.complete && (told || !mac.unexplained.length)) await writeSetting(env, MAC_RECONCILED_DAY, today, now);
  const yesterday = utcDay(Date.parse(`${today}T00:00:00Z`) - 86_400_000);
  // Each step stands alone: one failing must not cost the others or the day's mark.
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      reportCloudFailure(`cloud.daily_${name}_failed`, { message: error instanceof Error ? error.message : "unknown" });
    }
  };
  await step("disk_baseline", () => writeDiskBaseline(env, computers, now));
  // A kept Mac drive NoMac would delete after 30 unused days gets a short session (ADE pays; `macDrives.ts`).
  await step("mac_drive_upkeep", async () => { await runMacDriveUpkeep(env, now); });
  // Revyl's builds for the last few days (a day that failed or filled in late is read again), before the report reads them.
  const revylDays = Array.from({ length: REVYL_COST_DAYS_BACK }, (_, index) => utcDay(Date.parse(`${today}T00:00:00Z`) - (REVYL_COST_DAYS_BACK - index) * 86_400_000));
  await step("revyl_day_costs", () => recordRevylDayCosts(env, revylDays, now));
  await step("snapshot_storage", () => refreshSnapshotStorage(env, provider, now));
  await step("cost_report", async () => { await runDailyCostReport(env, yesterday, { provider, waitUntil, now }); });
  // Done from here: the owner has the report's email. PostHog sends to every account can outlast this
  // run, and a day not marked would send that email again.
  await writeSetting(env, "last_daily_day", today, now);
  await step("analytics", () => captureDailyAnalytics(env, waitUntil, computers, yesterday));
}

/** Today's starting disk for each account with computers, so a day with no change still has its row. */
async function writeDiskBaseline(env: CloudEnv, computers: TickComputer[], now: number): Promise<void> {
  const statements = await diskDayStatements(env, groupByUser(computers), now);
  if (statements.length) await env.DB.batch(statements);
}

/**
 * One `ade_cloud_day` per account with power changes on `day` (the power
 * log), a disk held that day (`cloud_disk_days`: a big one that slept all day
 * costs without one wake), any cost (`cloud_account_days`: only a
 * repository's snapshots, or only the iPhone), or a snapshot whose size, so
 * its cost, isn't known. What the day cost is the report's, which ran just before,
 * without DAEX Free Models (`model_cost_micros`): those run with no computer.
 */
async function captureDailyAnalytics(env: CloudEnv, waitUntil: CloudWaitUntil, computers: TickComputer[], day: string): Promise<void> {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  const start = Date.parse(`${day}T00:00:00Z`);
  const end = start + 86_400_000;
  const [rows, diskRows, costRows] = await Promise.all([
    env.DB.prepare(`
      select user_id, action, count(*) as n from cloud_power_log
      where created_at >= ? and created_at < ? group by user_id, action
    `).bind(start, end).all<{ user_id: string; action: string; n: number }>(),
    // The largest as that day recorded it, never as it is now: a grow after midnight isn't in it.
    env.DB.prepare("select user_id, coalesce(largest_gb, peak_gb) as largest_gb from cloud_disk_days where day = ? and peak_gb > 0")
      .bind(day).all<{ user_id: string; largest_gb: number }>(),
    env.DB.prepare(`
      select user_id, cost_micros - model_cost_micros as costMicros, compute_cost_micros as computeMicros, disk_cost_micros as diskMicros, snapshot_cost_micros as snapshotMicros, phone_micros as phoneMicros,
        snapshot_unknown_count as unknownSnapshots, container_count as containers, vm_count as vms
      from cloud_account_days where day = ?
    `).bind(day).all<CloudDayCost & { user_id: string; costMicros: number }>(),
  ]);
  const largest = new Map((diskRows.results ?? []).map((row) => [row.user_id, row.largest_gb]));
  const costs = new Map((costRows.results ?? []).map((row) => [row.user_id, row]));
  const counts = new Map<string, { wakes: number; sleeps: number; stops: number; starts: number }>(
    [...(diskRows.results ?? []), ...(costRows.results ?? []).filter((row) => row.costMicros > 0 || row.unknownSnapshots > 0)].map((row) => [row.user_id, { wakes: 0, sleeps: 0, stops: 0, starts: 0 }]),
  );
  for (const row of rows.results ?? []) {
    const entry = counts.get(row.user_id) ?? { wakes: 0, sleeps: 0, stops: 0, starts: 0 };
    if (row.action === "wake") entry.wakes += row.n;
    else if (row.action === "sleep") entry.sleeps += row.n;
    else if (row.action === "stop") entry.stops += row.n;
    else if (row.action === "start") entry.starts += row.n;
    counts.set(row.user_id, entry);
  }
  if (counts.size === 0) return;
  const accounts = await accountsOf(env, counts);
  const owned = groupByUser(computers);
  // Six at a time, the connections a Worker opens at once: a send that queues behind a long line times out and is lost.
  const sends: Promise<unknown>[] = [];
  for (const account of accounts) {
    const entry = counts.get(account.user_id);
    if (!entry) continue;
    captureCloudDay(env, (send) => { sends.push(send); }, account.user_id, day, planIdOf(account), {
      ...entry, computers: owned.get(account.user_id)?.length ?? 0, largestDiskGb: largest.get(account.user_id) ?? 0, cost: costs.get(account.user_id) ?? null,
    }, isCompAccount(account));
    if (sends.length === 6) await Promise.all(sends.splice(0));
  }
  waitUntil?.(Promise.all(sends));
}

/**
 * Writes the free time of the earlier days (an update's window, a move's, an owed delete's) to its days while the
 * computer stays awake. It is otherwise written when the stretch closes, and the reconcile of those days, which runs
 * next, would charge it as minutes nobody metered. A window that ended goes; one still open goes on from today. A
 * window of today stays: a sign-in that finishes still charges its wait from it.
 */
function recordPastFreeTime(env: CloudEnv, computer: ComputerRow, now: number): D1PreparedStatement[] {
  const start = computer.free_wake_started_at;
  const until = computer.free_wake_until;
  if (start == null || until == null || utcDay(start) === utcDay(now)) return [];
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const ended = until <= now;
  // The window alone: a rate change since this tick read the row moves `awake_since` and keeps the window.
  const guard = freeWindowGuard(computer);
  const next = ended ? { start: null, until: null } : { start: today, until };
  const statements = [
    ...freeWakeStatements(env, computer, ended ? now : today, guard),
    env.DB.prepare(`update cloud_computers set free_wake_started_at = ?, free_wake_until = ? where instance_id = ? and ${guard.sql}`)
      .bind(next.start, next.until, computer.instance_id, ...guard.binds),
  ];
  computer.free_wake_started_at = next.start;
  computer.free_wake_until = next.until;
  return statements;
}

async function settleOpenStretches(env: CloudEnv, computers: TickComputer[], now: number): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  for (const computer of computers) {
    if (computer.awake_since == null) continue;
    statements.push(...recordPastFreeTime(env, computer, now));
    if (computer.awake_since > now) continue;
    // Guarded: a sleep since this tick read the row has already charged this stretch.
    statements.push(...restartStretchStatements(env, computer, now));
  }
  if (statements.length) await env.DB.batch(statements);
}
