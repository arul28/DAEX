import { freePlanGithubOf, isUnverifiedFreeAccount, settleFreePlanGithub } from "./freePlanGithub";
import { readCloudSettings } from "./settings";
import { spendStatements, evaluateUnverifiedSpendBackstop, unverifiedLimit } from "./unverifiedBackstop";
/**
 * The ADE Cloud iPhone: an iOS Simulator on NoMac or on Revyl, one per ADE
 * account.
 *
 * Which provider: `CLOUD_PHONE_PROVIDER` (`nomac`, the default, or `revyl`),
 * or the owner's per-account choice on the beta list (testers). A provider
 * with no key set is never picked. Every phone keeps the provider it started
 * on (`cloud_phones.provider`), so a change of setting reaches only new phones.
 * Each provider's side is its own file, one record each behind one seam
 * (`phoneProvider.ts`): NoMac's in `phoneNomac.ts`, Revyl's in `phoneRevyl.ts`.
 * This file keeps the rows, credits, access and routes, the same for both.
 *
 * The providers' keys live only in their files. A NoMac brain gets a token for
 * one phone (it can drive that phone, never start, list or stop one) and a
 * person's window gets a view link signed for their account alone. Revyl has
 * no per-phone token, so its calls go through `POST /cloud/phone/call`. See
 * docs/features/apple-device/ade-cloud-iphone.md.
 *
 * Who may use it: `CLOUD_PHONE_ACCESS` (`beta`, the default: the owner's list
 * in `cloud_phone_beta`; `all`; `off`). `CLOUD_PHONES_PAUSED=1` refuses new
 * phones while running ones finish.
 *
 * Credits: the phone draws from the account's one credit balance at one
 * credit a minute (`credits.ts`): the plan's credits, then earned ones, then
 * any minute while extra credits are on. Each phone is a `cloud_phones` row,
 * counted in the period it started in, settled by NoMac's signed webhook and,
 * for one that was missed, by the ten-minute check. Rows from before credits
 * (`credits = 0`) are history only: they charge nothing and count nothing.
 *
 * The guard: every NoMac phone starts with NoMac's own spend cap and time
 * limit set to what the account may still use, so it stops by itself there; a
 * Revyl phone has none, so its `stop_at` is set at its start. What the account
 * may use can shrink while it runs (extra credits off, a computer using
 * credits, a new period, access or the account taken away), and NoMac can't
 * lower a running phone's limit, so the phone gets a `stop_at` here and the
 * minute tick stops it then (`enforcePhoneAllowance`, `stopPhonesDue`). ADE
 * never pays for a minute nobody pays for.
 */

import { handleMacWebhook } from "./macProvider";
import { accountBlocked, isCloudBlocked, sendOwnerAlert } from "./blocks";
import { PHONE_CREDIT_MILLI_PER_MINUTE, accountWithUnsettledPhones, phoneBilledSecondsSql, phoneChargeSql, phoneCreditMilliOf, phoneRateOf, phoneSeconds, shownPhoneMinutes, unsettledPhoneMilli, wholePhoneMinutes } from "./credits";
import { PHONE_MILLI_PER_MINUTE_V3 } from "./plans";
import { settlePhoneAtEnd } from "./adPrice";
import type { GravityEnv } from "./gravity";
import { pricingV3Mode, pricingV3Reaches } from "./sponsoredSwitch";
import { captureBuildAllowanceHit, captureCloudPhone, type CloudWaitUntil } from "./analytics";
import { freeCapRefuses } from "./costReport";
import { readComputerSignal, settleFreePlanComputer } from "./freePlan";
import { payPromoQuietly } from "./promoCodes";
import {
  CLOUD_NO_FREE_PLAN_WAY_OUT,
  CLOUD_PATHS,
  CLOUD_PHONE_BUILD_NEEDS,
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_DEVICES,
  CLOUD_PHONE_PROVIDER_ABILITIES,
  CLOUD_PHONE_PROVIDERS,
  CLOUD_PHONE_CHAT_ID_PATTERN,
  CLOUD_PHONE_CHATS_PER_PHONE,
  CLOUD_PHONE_RECENT_SHOWN,
  cloudPhoneAbilitiesOf,
  cloudPhoneBuildNeedsOf,
  cloudPhoneLacks,
  isCloudPhoneDevice,
  isCloudPhoneProvider,
  normalizeCloudPhoneSlot,
  type CloudAccountPhone,
  type CloudPhoneAbility,
  type CloudPhoneAccess,
  type CloudPhoneChatUse,
  type CloudPhoneDevice,
  type CloudPhoneExtendResponse,
  type CloudPhoneMinutes,
  type CloudPhoneProvider,
  type CloudPhoneProviderChoice,
  type CloudPhoneProviderChoiceAnswer,
  type CloudPhoneStart,
  type CloudPhoneState,
  type CloudPhoneSummary,
  type CloudPhoneToolchain,
  type CloudPhoneUse,
  type CloudPhoneView,
} from "./contract";
import { readBoundedBody } from "../sinkUtils";
import { ACCOUNT_DELETED_MESSAGE, deletedAccountKey, deletionRecorded, isDeletedAccountKey } from "./deletedAccount";
import { CLOUD_PLANS } from "./plans";
import { installAnswer, isArtifactAction, parseArtifact, resolveArtifact, routeArtifactInstall } from "./phoneArtifacts";
import { pruneBuildCache, recordBuild, unrecordedBuilds } from "./phoneBuildCache";
import { resolveExpoGo } from "./phoneExpoGo";
import { forgetNomacLabelDetailed, isHashedPhoneLabel, nomac, nomacSignatureValid, nomacTunnel, parsePhoneLabel, phoneLabelFor, resolvedPhoneLabelFor, sessionOf, webhookEndReason, webhookQueueExpiresAt } from "./phoneNomac";
import { LIVE_STATES, isoMs, sentryCode, type PhoneRead, type PhoneSession, type PhoneWhere } from "./phoneProvider";
import { findUntrackedRevylSession, forgetRevylAccount, readRevylPhoneDetailed, revylCreateRelay, revylHeartbeatRelay, revylRevokeRelay } from "./phoneRevyl";
import { REVYL_BUILD_MAX_SECONDS, buildRunning, dropEndedReleaseSecrets, isRevylBuildAction, reconcileActiveRevylBuild, reconcileBuild, routeBuildLookup, routeRevylBuild, type DeviceBuildGrant, type RevylBuildEnd, type SimulatorBuildGrant } from "./phoneRevylBuild";
import { BUILD_MIN_SECONDS, buildAsPhone, buildHoldMilli, openBuildsRead, settleBuildAtEnd, simulatorBuildsRead, standaloneAllowance, type PhoneBuildKind, type PhoneBuildRow } from "./phoneBuildMeter";
import { UUID, callParts, knownWorkspace, workspaceJson } from "./phoneRevylWorkspace";
import { routeRevylRelease } from "./phoneRevylRelease";
import { routeRevylBuildDownloadUrl, routeRevylUnsignedIpa } from "./phoneRevylUnsignedIpa";
import type { RelayEnv } from "./accountVault";
import { PHONE_PROVIDERS, UNSURE_START_MS, abilitiesByRequest, abilityWords, buildGaps, clientDrives, definitelyRefused, deviceBuildLimitMicros, encodeUnsureStart, heldToUnsureStart, nextAbilities, phoneBusy, pickedProviderOf, routeForBuilds, routeForNeeds, routeOf, startOnRoute, unsureStartOf, type PhoneRoute, type StartReservationRow } from "./phoneRoute";
import { phoneViewerPage } from "./phoneViewerPage";
import { CLOUD_PHONE_EXTENDED_MAX_MINUTES, CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES, CLOUD_PHONE_MAX_MINUTES, CLOUD_PHONE_PROVIDER_IDLE_SECONDS } from "../../../desktop/src/shared/cloudPhone";
import { warnHours } from "./hoursWarnings";
import { fail, json, readJson } from "./http";
import {
  accountRules,
  earnedLeftForLimits,
  extraActiveForLimits,
  hasNoFreePlan,
  hoursState,
  includedMilliOf,
  isCompAccount,
  listComputers,
  liveUsedMilli,
  loadAccount,
  logCloud,
  planIdOf,
  reportCloudFailure,
  stripeRules,
  testPlanOf,
  withBotLinks,
  type AccountRow,
  type CloudEnv,
  type ComputerRow,
} from "./store";

/** Webhook delivery ids are kept this long against repeats. */
const DELIVERY_KEEP_MS = 30 * 24 * 60 * 60_000;
/** The ten-minute check reads at most this many live phones, and accounts to warn, a run. */
const CHECK_BATCH = 200;
/** The minute tick stops at most this many phones whose time ran out. */
const STOPS_PER_TICK = 50;
/** A row still `live` this long after it started is read from NoMac even when recent (a phone runs 2 hours at most). */
const LIVE_STALE_MS = 3 * 60 * 60_000;

/** A `cloud_phones` row (migration 0048). */
export type PhoneRow = {
  phone_id: string;
  user_id: string;
  device: string | null;
  state: "live" | "ended";
  created_at: number;
  ready_at: number | null;
  ended_at: number | null;
  billed_seconds: number;
  cost_micros: number;
  end_reason: string | null;
  free: number;
  /** When the account stops paying for this live phone (ms), or null: its NoMac limits are the stop. */
  stop_at: number | null;
  stopping_at?: number | null;
  updated_at: number;
  /** Who runs it (migration 0057): `nomac` for every phone before then. Text in D1: read it through `whereOfRow`. */
  provider: string;
  /** When a person last opened its controls (ms, migration 0110), or null while only agents used it. */
  person_at?: number | null;
  /** Revyl's workflow run for the phone, which its device calls name; null for NoMac. */
  provider_ref: string | null;
  /** 1: it counts in credits (`credits.ts`, migration 0059) and goes into `used_milli`. 0: a phone from before credits, history only (it charges and counts nothing). */
  credits: number;
  /** How much of its billed minutes is already in `used_milli` (thousandths of a credit). */
  credited_milli: number;
  /** Pricing v3 (migration 0073): its full rate a minute (500), or null for 1,000, the rate before. */
  rate_milli?: number | null;
  /** Pricing v3: what its minutes at the ad price took off its credits (`adPrice.ts`). */
  ad_saved_milli?: number;
  /** Pricing v3: the start of its running ad minutes, or null on the full price. */
  ad_mark_at?: number | null;
  /** Pricing v3 (migration 0075): where the minutes taken off end, kept on the full price; only grows. */
  ad_paid_until?: number | null;
  /** Pricing v3: the lowest ad rate a minute any minute was taken off at; its charge's floor (`credits.ts`). */
  ad_rate_milli?: number | null;
  /** Tester-only multi-slot identifier (migration 0118; `"default"` for regular accounts). */
  slot?: string;
  /** Pending uncertain extension target timestamps (for idempotent replay and committed-budget accounting). */
  pending_extend_target_max?: number | null;
  pending_extend_target_stop?: number | null;
  /** Explicit extended hard ceiling in ms (migration 0118; null until extended via `/cloud/phone/extend`). */
  max_end_at?: number | null;
  /** Timestamp of the last successful provider observation (migration 0119; never bumped by stop_at tightening). */
  provider_seen_at?: number | null;
  /** Only on a simulator build read as a phone (`buildAsPhone`): the most seconds it may count. */
  max_seconds?: number | null;
  /** Per-phone extension claim timestamp in ms (migration 0119). */
  extend_claim?: number | null;
  /** Monotonic version incremented on committed extensions (migration 0119). */
  extend_version?: number;
  /** Explicit incremental deadline requested via `/cloud/phone/extend` so later allowance checks never widen past it (#8). */
  requested_stop_at?: number | null;
};

/**
 * A start's claim on its account (`phone_start_claim`) lapses after this: a
 * start that died holding it. Longer than the slowest start's own timeouts
 * (Revyl's: its workspace, active sessions, `start_device`'s two minutes and
 * the read, about five minutes; then a failover to NoMac), so a slow start
 * still holds it while it runs.
 */
const PHONE_START_CLAIM_MS = 8 * 60_000;

/* ---- The providers ---- */

/** Why a phone ended, in NoMac's words, once it has. */
const endReasonOf = (session: PhoneSession): string | null => session.ended?.reason ?? session.end_reason ?? session.failure_code ?? null;

/** Where a phone runs, from its row (none: NoMac's). */
const whereOfRow = (row: Pick<PhoneRow, "provider" | "provider_ref" | "device"> | null): PhoneWhere =>
  ({ provider: isCloudPhoneProvider(row?.provider) ? row.provider : "nomac", ref: row?.provider_ref ?? null, device: row?.device ?? null });

/** One phone as its provider answers it now, or null when it can't be read. */
const readPhone = (env: CloudEnv, userId: string, phoneId: string, where: PhoneWhere): Promise<PhoneRead | null> =>
  PHONE_PROVIDERS[where.provider].read(env, userId, phoneId, where);

/** Where a phone this Worker keeps runs, from its row. */
async function phoneWhere(env: Pick<CloudEnv, "DB">, phoneId: string): Promise<PhoneWhere> {
  return whereOfRow(await env.DB.prepare("select provider, provider_ref, device from cloud_phones where phone_id = ?").bind(phoneId).first<Pick<PhoneRow, "provider" | "provider_ref" | "device">>());
}

/* ---- The phones an account started (`cloud_phones`) ---- */

/** The columns NoMac's answer fills, in `savePhone`'s and `updatePhone`'s order. */
function phoneFacts(session: PhoneSession, now: number) {
  const ended = !LIVE_STATES.has(session.state);
  const micros = Number(session.cost?.accrued_microunits ?? 0);
  return {
    ended,
    device: session.device ?? null,
    state: ended ? "ended" : "live",
    readyAt: isoMs(session.ready_at),
    endedAt: ended ? isoMs(session.ended?.at) ?? isoMs(session.shutdown_at) ?? now : null,
    billedSeconds: Math.max(0, Math.floor(Number(session.cost?.billed_seconds ?? 0)) || 0),
    costMicros: Number.isSafeInteger(micros) && micros > 0 ? micros : 0,
    endReason: ended ? endReasonOf(session) : null,
  };
}

/** How a known row takes a newer answer: an ended phone never goes back to live, billed time and cost only grow. */
/**
 * End reasons of a phone ended at its last known time because its provider stopped answering (`checkUnreadPhone`):
 * the provider said it has no such phone, its reads only failed, or they failed and a later stop landed. Its charge
 * stays the seconds known at that end: a later answer (a webhook, a stop) never adds billed seconds to it.
 */
type EndedUnreadReason = "unread_gone" | "unreadable" | "unreadable_stopped";
const ENDED_UNREAD_SQL = "('unread_gone', 'unreadable', 'unreadable_stopped')";

const PHONE_MERGE_SQL = `
  state = case when cloud_phones.state = 'ended' then 'ended' else excluded.state end,
  device = coalesce(excluded.device, cloud_phones.device),
  ready_at = coalesce(cloud_phones.ready_at, excluded.ready_at),
  ended_at = coalesce(cloud_phones.ended_at, excluded.ended_at),
  billed_seconds = case when cloud_phones.end_reason in ${ENDED_UNREAD_SQL} then cloud_phones.billed_seconds
    else max(cloud_phones.billed_seconds, excluded.billed_seconds) end,
  cost_micros = max(cloud_phones.cost_micros, excluded.cost_micros),
  end_reason = coalesce(cloud_phones.end_reason, excluded.end_reason),
  free = max(cloud_phones.free, excluded.free),
  provider_ref = coalesce(cloud_phones.provider_ref, excluded.provider_ref),
  stop_at = case
    when cloud_phones.stop_at is null then excluded.stop_at
    when excluded.stop_at is null then cloud_phones.stop_at
    else min(cloud_phones.stop_at, excluded.stop_at)
  end,
  max_end_at = coalesce(cloud_phones.max_end_at, excluded.max_end_at),
  provider_seen_at = max(coalesce(cloud_phones.provider_seen_at, 0), excluded.provider_seen_at),
  updated_at = max(cloud_phones.updated_at, excluded.updated_at)`;

/** A credits phone's billed seconds at `now` in thousandths of a credit, as SQL on its `cloud_phones` row (`phoneBilledSeconds`). */
const billedCreditMilliSql = (now: number): string => phoneChargeSql(phoneBilledSecondsSql(now));

/**
 * A credits phone's newly billed seconds into its account's credits
 * (`used_milli`): what its billed seconds add past what was already counted
 * (`credited_milli`), so a repeated answer adds nothing, and a phone charged
 * by the old whole-minute rule (`credits.ts`) never gets credits back. Only for a phone
 * started in the account's current period: one that ran across the turn had
 * its time so far charged to the ending period by the turn
 * (`startFreshPeriod`), and its later minutes are not charged to the new one.
 * Statements for the save's own batch, after its upsert.
 */
function phoneCreditStatements(db: D1Database, phoneId: string, now: number): D1PreparedStatement[] {
  const billed = billedCreditMilliSql(now);
  const newMilli = `(select max(0, ${billed} - credited_milli) from cloud_phones
    where phone_id = ? and credits = 1 and created_at >= cloud_accounts.period_start)`;
  return [
    db.prepare(`update cloud_accounts set used_milli = used_milli + ${newMilli}, updated_at = ?
      where user_id = (select user_id from cloud_phones where phone_id = ? and credits = 1) and coalesce(${newMilli}, 0) > 0`)
      .bind(phoneId, now, phoneId, phoneId),
    db.prepare(`update cloud_phones set credited_milli = ${billed}
      where phone_id = ? and credits = 1 and credited_milli < ${billed}`).bind(phoneId),
  ];
}

/**
 * Keeps what NoMac said about a phone this account started. A late or
 * repeated answer can't undo a newer one (`PHONE_MERGE_SQL`). `free` is
 * whether the account was on free rules when the phone started (only for a
 * new row). A new row counts in credits; its new billed minutes go into the
 * account's credits in the same write.
 */
async function savePhone(
  env: CloudEnv,
  userId: string,
  session: PhoneSession,
  now: number,
  {
    free = false,
    onlyLiveAccount = false,
    enforceMaxPhones = false,
    rateMilli = null,
    slot = CLOUD_PHONE_DEFAULT_SLOT,
    initialStopAt = null,
    initialMaxEndAt = null,
    alongside = [],
    onSavedRow,
  }: {
    free?: boolean;
    onlyLiveAccount?: boolean;
    enforceMaxPhones?: boolean;
    rateMilli?: number | null;
    slot?: string;
    initialStopAt?: number | null;
    initialMaxEndAt?: number | null;
    alongside?: readonly D1PreparedStatement[];
    onSavedRow?: (row: PhoneRow | null) => void;
  } = {},
): Promise<boolean> {
  const facts = phoneFacts(session, now);
  // Pricing v3: its last minutes at the ad price go in before its final charge (`adPrice.ts`).
  if (facts.ended) await settlePhoneAtEnd(env as GravityEnv, session.id, Math.min(facts.endedAt ?? now, now));
  // `onlyLiveAccount`: a new row only while the account exists, checked in this write, so a deletion
  // that re-keyed its phones meanwhile never gets a row under the person's id back.
  // `enforceMaxPhones`: also fence live commits against concurrent max_phones reductions without
  // exempting an already-inserted webhook row (#12).
  // The spend write checks the account in this transaction, including webhook
  // and reconciliation updates which do not supply the start's free flag. The
  // row says whose it is: a deletion can have moved it to the hash meanwhile.
  const spend = [...new Set([userId, await deletedAccountKey(userId)])].flatMap((id) => spendStatements(env, id, session.provider ?? "nomac", facts.costMicros, now, session.id,
    { sql: "exists (select 1 from cloud_phones where user_id = ? and phone_id = ?)", binds: [id, session.id] }));
  const batchResults = await env.DB.batch([
    env.DB.prepare(`
      insert into cloud_phones (phone_id, user_id, device, state, created_at, ready_at, ended_at, billed_seconds, cost_micros, end_reason, free, stop_at, updated_at, provider, provider_ref, credits, rate_milli, slot, max_end_at, provider_seen_at)
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?
      where (? = 0 or exists (select 1 from cloud_accounts where user_id = ? and deleted_at is null))
        and (
          ? = 0
          or ? = 'ended'
          or (select count(*) from cloud_phones where user_id = ? and state = 'live' and phone_id != ?)
             < coalesce((select max_phones from cloud_phone_beta where user_id = ?), 1)
        )
      on conflict(phone_id) do update set ${PHONE_MERGE_SQL}
    `).bind(
      session.id, userId, facts.device, facts.state, isoMs(session.created_at) ?? now, facts.readyAt, facts.endedAt,
      facts.billedSeconds, facts.costMicros, facts.endReason, free ? 1 : 0, initialStopAt, now, session.provider ?? "nomac", session.ref ?? null, rateMilli, slot, initialMaxEndAt, now,
      onlyLiveAccount ? 1 : 0, userId,
      enforceMaxPhones ? 1 : 0, facts.state, userId, session.id, userId,
    ),
    ...spend,
    ...phoneCreditStatements(env.DB, session.id, now),
    ...(facts.ended
      ? [env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)").bind(userId, session.id, userId)]
      : []),
    ...alongside,
    ...(onSavedRow ? [env.DB.prepare("select * from cloud_phones where phone_id = ?").bind(session.id)] : []),
  ]);
  const [saved, charge] = batchResults;
  if (onSavedRow) {
    onSavedRow((batchResults.at(-1)?.results?.[0] as PhoneRow | undefined) ?? null);
  }
  if (spend.length && charge.meta.changes) await evaluateUnverifiedSpendBackstop(env, now);
  return (saved?.meta.changes ?? 0) > 0;
}

/**
 * NoMac's answer for a phone this Worker keeps. A phone with no row yet (its
 * start's answer was lost, or the save failed) is recovered when its label
 * names a live account this Worker has, so its minutes are still counted; another
 * environment's phones (accounts this Worker doesn't have) are left alone.
 * Answers the row's account and its state before, or null.
 */
async function updatePhone(env: CloudEnv, session: PhoneSession, now: number): Promise<{ userId: string; wasEnded: boolean } | null> {
  const known = await env.DB.prepare("select user_id, state from cloud_phones where phone_id = ?").bind(session.id).first<{ user_id: string; state: string }>();
  if (known) {
    await savePhone(env, known.user_id, session, now);
    return { userId: known.user_id, wasEnded: known.state === "ended" };
  }
  let parsedLabel = parsePhoneLabel(session.label);
  if (!parsedLabel && isHashedPhoneLabel(session.label)) {
    const mapped = await env.DB.prepare("select user_id, slot from cloud_phone_slots where nomac_label = ?")
      .bind(session.label).first<{ user_id: string; slot: string }>();
    if (mapped) parsedLabel = { userId: mapped.user_id, slot: mapped.slot };
  }
  const userId = parsedLabel?.userId ?? null;
  const slot = parsedLabel?.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
  const provider = session.provider ?? "nomac";
  const [account, candidateReservation] = userId
    ? await Promise.all([
        env.DB.prepare("select plan, stripe_status, comp_plan from cloud_accounts where user_id = ? and deleted_at is null")
          .bind(userId).first<Pick<AccountRow, "plan" | "stripe_status" | "comp_plan">>(),
        env.DB.prepare("select * from cloud_phone_start_reservations where user_id = ? and slot = ? and provider = ? and deleted_tombstone = 0")
          .bind(userId, slot, provider).first<StartReservationRow>(),
      ])
    : [null, null];
  if (!userId || !account) return null;
  const sessionCreatedMs = isoMs(session.created_at);
  // Only match a reservation when provider, label (if recorded), and creation window agree (prevents a NoMac webhook from consuming a Revyl reservation).
  const reservation = candidateReservation
    && (!candidateReservation.label || !session.label || candidateReservation.label === session.label)
    && (!candidateReservation.provider_phone_id || candidateReservation.provider_phone_id === session.id)
    && (sessionCreatedMs == null || Math.abs(sessionCreatedMs - candidateReservation.created_at) <= UNSURE_START_MS)
    ? candidateReservation
    : null;
  const createdMs = sessionCreatedMs ?? reservation?.created_at ?? now;
  const requestedMinutes = reservation?.requested_minutes && reservation.requested_minutes > 0
    ? reservation.requested_minutes
    : CLOUD_PHONE_MAX_MINUTES;
  const initialMaxEndAt = createdMs + requestedMinutes * 60_000;
  const initialStopAt = !PHONE_PROVIDERS[provider].ownsTimeLimit ? now : initialMaxEndAt;
  const rateMilli = reservation?.rate_milli ?? await phoneStartRate(env, userId);
  const saved = await savePhone(env, userId, session, now, {
    free: accountRules(account) === "free",
    onlyLiveAccount: true,
    rateMilli,
    slot,
    initialStopAt,
    initialMaxEndAt,
    alongside: [
      env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)")
        .bind(userId, session.id, userId),
      ...(reservation
        ? [env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ? and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)")
            .bind(userId, slot, reservation.idempotency_key, session.id, userId)]
        : []),
    ],
  });
  if (!saved) return null;
  // Enforce block status, entitlement & max_phones on webhook-recovered live sessions while keeping their billing row intact (#12).
  if (phoneFacts(session, now).state === "live") {
    const [blocked, access, liveCountRow] = await Promise.all([
      isCloudBlocked(env, userId),
      phoneAccess(env, userId),
      env.DB.prepare("select count(*) as cnt from cloud_phones where user_id = ? and state = 'live'").bind(userId).first<{ cnt: number }>(),
    ]);
    if (blocked || access.access !== "on" || Number(liveCountRow?.cnt ?? 0) > access.maxPhones) {
      const stopWhy = blocked ? "account_blocked" : access.access !== "on" ? "access_removed" : "phone_limit_reached";
      const stopped = await stopPhone(env, userId, session.id, now, stopWhy);
      if (!stopped && blocked) {
        // Ensure the 1-minute stopPhonesDue cron retries immediately on transient provider failure.
        await env.DB.prepare("update cloud_phones set stop_at = min(coalesce(stop_at, ?), ?), updated_at = ? where phone_id = ? and state = 'live'")
          .bind(now, now, now, session.id).run();
      }
    }
  }
  logCloud("cloud.phone_recovered", { userId, phoneId: session.id, slot });
  return { userId, wasEnded: false };
}

/** The phones an account started since `since` (its period's start), newest first. */
export async function periodPhones(env: Pick<CloudEnv, "DB">, userId: string, since: number): Promise<PhoneRow[]> {
  const rows = await env.DB.prepare("select * from cloud_phones where user_id = ? and created_at >= ? order by created_at desc")
    .bind(userId, since).all<PhoneRow>();
  return rows.results ?? [];
}


/**
 * What the period's phones and simulator builds that one chat drove used
 * (`CloudPhoneState.chatUse`): every one, not only the newest shown in
 * `recent`, by the account's links. `phones` counts the phones alone.
 */
async function chatUseOf(env: Pick<CloudEnv, "DB">, userId: string, chatId: string, rows: readonly PhoneRow[], builds: readonly PhoneRow[], now: number): Promise<CloudPhoneChatUse> {
  const linked = await env.DB.prepare("select phone_id from cloud_phone_chats where user_id = ? and chat_id = ?").bind(userId, chatId).all<{ phone_id: string }>();
  const ids = new Set((linked.results ?? []).map((row) => row.phone_id));
  const used = rows.filter((row) => ids.has(row.phone_id));
  const seconds = [...used, ...builds.filter((row) => ids.has(row.phone_id))].reduce((sum, row) => sum + phoneSeconds(row, now), 0);
  return { minutes: shownPhoneMinutes(seconds), seconds, phones: used.length };
}

/**
 * `POST /cloud/phone/chat`: links a chat to a phone of this account, in one
 * write that holds only for the account's own phone of its current period
 * (another account's phone id, or an older phone, links nothing), and for at
 * most `CLOUD_PHONE_CHATS_PER_PHONE` chats a phone. A repeat changes nothing.
 * The period's turn removes the links of the phones before it
 * (`startFreshPeriod`), so the table holds one period's phones at most.
 */
async function linkPhoneChat(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const phoneId = typeof body?.phoneId === "string" ? body.phoneId : "";
  const chatId = typeof body?.chatId === "string" ? body.chatId : "";
  if (!phoneId || phoneId.length > 200 || !CLOUD_PHONE_CHAT_ID_PATTERN.test(chatId)) return fail("bad_request", "phoneId and chatId are the phone's id and the chat's id.", 400);
  const saved = await env.DB.prepare(`
    insert into cloud_phone_chats (phone_id, user_id, chat_id, created_at)
    select p.phone_id, p.user_id, ?, ? from cloud_phones p join cloud_accounts a on a.user_id = p.user_id
    where p.phone_id = ? and p.user_id = ? and p.created_at >= a.period_start
      and (select count(*) from cloud_phone_chats where phone_id = p.phone_id) < ?
    on conflict (phone_id, chat_id) do nothing
  `).bind(chatId, now, phoneId, userId, CLOUD_PHONE_CHATS_PER_PHONE).run();
  return json({ ok: true, linked: (saved.meta?.changes ?? 0) > 0 });
}

/** The period's phones as a person reads where the minutes went (rows are newest first). */
function recentPhonesOf(rows: readonly PhoneRow[], now: number, withProvider = false): CloudPhoneUse[] {
  return rows.slice(0, CLOUD_PHONE_RECENT_SHOWN).map((row) => ({
    id: row.phone_id,
    startedAt: row.created_at,
    endedAt: row.state === "live" ? null : row.ended_at,
    minutes: wholePhoneMinutes(phoneSeconds(row, now)),
    seconds: phoneSeconds(row, now),
    device: row.device,
    ended: row.state === "live" ? null : row.end_reason ?? "on_its_own",
    // A tester's own phones name their provider (`CloudPhoneUse.provider`).
    ...(withProvider ? { provider: isCloudPhoneProvider(row.provider) ? row.provider : "nomac" as const } : {}),
  }));
}

/** Authoritative Cloud iPhone usage today (UTC) across all account sessions overlapping the current UTC day. */
function usageTodayUtcOf(
  rows: readonly PhoneRow[],
  now: number,
  activeReservations: readonly Pick<StartReservationRow, "slot" | "requested_minutes">[] = [],
  targetSlot = CLOUD_PHONE_DEFAULT_SLOT,
): { seconds: number; minutes: number; committedSeconds: number; slotRemainingSeconds: number } {
  const startOfUtcDayMs = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  let totalSeconds = 0;
  let liveRemainingSeconds = 0;
  let slotRemainingSeconds = 0;
  const liveSlots = new Set<string>();
  for (const row of rows) {
    const startedMs = row.created_at;
    if (!Number.isFinite(startedMs)) continue;
    const endedMs = row.state === "live" ? null : (row.ended_at ?? null);
    const overlapsToday = startedMs >= startOfUtcDayMs || endedMs === null || endedMs >= startOfUtcDayMs;
    if (row.state === "live") {
      const rowSlot = row.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
      liveSlots.add(rowSlot);
      const hardMax = phoneHardMaxAt(row.created_at, row.max_end_at);
      const baseEnd = Math.min(hardMax, row.stop_at ?? hardMax);
      const pendingEnd = row.pending_extend_target_stop != null && row.pending_extend_target_stop > now
        ? row.pending_extend_target_stop
        : 0;
      const effectiveEnd = Math.max(baseEnd, pendingEnd);
      const rem = Math.max(0, Math.ceil((effectiveEnd - now) / 1000));
      liveRemainingSeconds += rem;
      if (rowSlot === targetSlot) slotRemainingSeconds += rem;
    }
    if (!overlapsToday) continue;
    const rawSeconds = phoneSeconds(row, now);
    if (rawSeconds <= 0) continue;
    if (startedMs < startOfUtcDayMs) {
      const effectiveEndMs = endedMs ?? now;
      const todayOverlapSeconds = Math.max(0, Math.ceil((effectiveEndMs - startOfUtcDayMs) / 1000));
      totalSeconds += Math.min(rawSeconds, todayOverlapSeconds);
    } else {
      totalSeconds += rawSeconds;
    }
  }
  let reservedSeconds = 0;
  for (const res of activeReservations) {
    if (liveSlots.has(res.slot)) continue;
    const mins = typeof res.requested_minutes === "number" && res.requested_minutes > 0
      ? Math.min(CLOUD_PHONE_MAX_MINUTES, res.requested_minutes)
      : CLOUD_PHONE_MAX_MINUTES;
    reservedSeconds += mins * 60;
  }
  return {
    seconds: totalSeconds,
    minutes: Math.round((totalSeconds / 60) * 10) / 10,
    committedSeconds: totalSeconds + liveRemainingSeconds + reservedSeconds,
    slotRemainingSeconds,
  };
}

/** Stops one phone at its provider and saves its end. Answers false when the provider refused (it is tried again later). */
async function stopPhone(env: CloudEnv, userId: string, phoneId: string, now: number, why: string): Promise<boolean> {
  // Mark `stopping_at` BEFORE provider dispatch so concurrent `extendPhone` calls refuse to extend a stopping session.
  await env.DB.prepare("update cloud_phones set stopping_at = coalesce(stopping_at, ?) where phone_id = ? and state = 'live'")
    .bind(now, phoneId).run();
  const where = await phoneWhere(env, phoneId);
  const provider = PHONE_PROVIDERS[where.provider];
  const stopped = await provider.stop(env, userId, phoneId, where);
  if (!stopped.ok) {
    // Clear `stopping_at` on definite 4xx refusal, OR after a 5xx/timeout if a follow-up provider read confirms
    // the phone is still healthy and live (not stopping/ended), so a transient stop 5xx never deadlocks future extensions.
    if (stopped.status >= 400 && stopped.status < 500) {
      await env.DB.prepare("update cloud_phones set stopping_at = null where phone_id = ? and stopping_at = ?")
        .bind(phoneId, now).run();
    } else {
      const confirmed = await readPhone(env, userId, phoneId, where).catch(() => null);
      if (confirmed && LIVE_STATES.has(confirmed.session.state) && confirmed.session.state !== "stopping") {
        await env.DB.prepare("update cloud_phones set stopping_at = null where phone_id = ? and stopping_at = ?")
          .bind(phoneId, now).run();
      } else if (confirmed && !LIVE_STATES.has(confirmed.session.state) && confirmed.session.state !== "stopping") {
        await savePhone(env, userId, confirmed.session, now);
      }
    }
    // A phone that won't stop keeps costing: Sentry hears of it, per the provider's code.
    const { status, code } = stopped;
    reportCloudFailure(`${provider.stopFailedEvent}${sentryCode(code)}`, { userId, phoneId, why, status, code }, "cloud-phone");
    return false;
  }
  if (stopped.after) await savePhone(env, userId, stopped.after.session, now);
  else if (stopped.status === 404) {
    await settlePhoneAtEnd(env as GravityEnv, phoneId, now);
    await env.DB.batch([
      env.DB.prepare("update cloud_phones set state = 'ended', ended_at = coalesce(ended_at, ?), end_reason = coalesce(end_reason, 'gone'), updated_at = ? where phone_id = ?")
        .bind(now, now, phoneId),
      env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ?").bind(userId),
    ]);
  }
  // If `stopped.ok` succeeded without a readable `after` session, `stopping_at` stays set so the phone can never be extended
  // while waiting for the next check/webhook to settle its ended row.
  logCloud("cloud.phone_stopped", { userId, phoneId, why });
  return true;
}

/** Stops every live phone of an account (a block, a removal from the beta, a deletion). */
export async function stopAccountPhones(env: CloudEnv, userId: string, now: number, why: string): Promise<void> {
  const live = await env.DB.prepare("select phone_id from cloud_phones where user_id = ? and state = 'live'").bind(userId).all<{ phone_id: string }>();
  for (const { phone_id: phoneId } of live.results ?? []) {
    const stopped = await stopPhone(env, userId, phoneId, now, why);
    if (!stopped) {
      await env.DB.prepare("update cloud_phones set stop_at = min(coalesce(stop_at, ?), ?), updated_at = ? where phone_id = ? and state = 'live'")
        .bind(now, now, now, phoneId).run();
    }
  }
}

/** The credits the period's phones used (thousandths), a running one's time so far included. Rows from before credits count none. */
function phoneCreditsUsedOf(rows: readonly PhoneRow[], now: number): number {
  let usedMilli = 0;
  for (const row of rows) if (row.credits === 1) usedMilli += Math.max(phoneCreditMilliOf(row, now), row.credited_milli);
  return usedMilli;
}

/* ---- Who may use it, and how much ---- */

/** The server's switch: `beta` (the owner's list), `all`, or `off`. */
export function phoneAccessSetting(env: Pick<CloudEnv, "CLOUD_PHONE_ACCESS">): "beta" | "all" | "off" {
  const value = env.CLOUD_PHONE_ACCESS?.trim().toLowerCase();
  return value === "all" || value === "off" ? value : "beta";
}

/** Some provider can start phones here. */
const anyProviderConfigured = (env: CloudEnv): boolean => CLOUD_PHONE_PROVIDERS.some((provider) => PHONE_PROVIDERS[provider].canStart(env));

/** Some provider's key is set: phones already running there are still read, held to their minutes and stopped. */
const anyProviderKey = (env: CloudEnv): boolean => CLOUD_PHONE_PROVIDERS.some((provider) => PHONE_PROVIDERS[provider].hasKey(env));

/** Whether the environment has phone provider keys configured and the switch is not `off`. */
export function phoneAccessConfigured(env: CloudEnv): boolean {
  return anyProviderKey(env) && phoneAccessSetting(env) !== "off";
}

export type PhoneAccessResult = {
  access: CloudPhoneAccess;
  choice: { provider: CloudPhoneProviderChoice; picked: CloudPhoneProvider | null } | null;
  /** Maximum concurrent live phones permitted for this account (1 for all regular accounts; testers may override). */
  maxPhones: number;
};

/**
 * Who may use the phone, and for a tester (on the beta list) the provider
 * they picked for their phones (`choice`, `auto` for the fixed order) and
 * their tester concurrency override (`max_phones`, 1 by default). One read
 * of the beta row, which says all three.
 */
export async function phoneAccess(env: CloudEnv, userId: string): Promise<PhoneAccessResult> {
  // A key, not a start: a provider switched off for new phones (Revyl's) keeps its running ones usable.
  if (!anyProviderKey(env)) return { access: "off", choice: null, maxPhones: 1 };
  const setting = phoneAccessSetting(env);
  if (setting === "off") return { access: "off", choice: null, maxPhones: 1 };
  const row = await env.DB.prepare("select provider, max_phones from cloud_phone_beta where user_id = ?").bind(userId).first<{ provider: string | null; max_phones?: number | null }>();
  const picked = pickedProviderOf(row?.provider);
  const maxPhones = Math.max(1, Math.min(10, Math.floor(Number(row?.max_phones ?? 1) || 1)));
  // Not on the list (under `beta`): hidden everywhere (Pricing v2). `soon` is never sent any more.
  return { access: setting === "all" || row ? "on" : "off", choice: row ? { provider: picked ?? "auto", picked } : null, maxPhones };
}

/**
 * `POST /cloud/phone/provider` `{ provider }`: a tester picks the provider
 * every phone of theirs starts on (`auto`: NoMac, then Revyl on a paid plan).
 * Only on the beta list; the live phone keeps its own, the next one follows.
 */
async function setProviderChoice(request: Request, env: CloudEnv, userId: string): Promise<Response> {
  const body = await readJson(request);
  const provider = body?.provider;
  if (provider !== "auto" && !isCloudPhoneProvider(provider)) return fail("bad_request", `provider is auto, ${CLOUD_PHONE_PROVIDERS.join(" or ")}.`, 400);
  const saved = await env.DB.prepare("update cloud_phone_beta set provider = ? where user_id = ?").bind(provider === "auto" ? null : provider, userId).run();
  if ((saved.meta?.changes ?? 0) !== 1) return fail("phone_not_on_account", "Only DAEX Cloud iPhone testers can pick a provider.", 403);
  logCloud("cloud.phone_provider_picked", { userId, provider });
  return json({ ok: true, provider } satisfies CloudPhoneProviderChoiceAnswer);
}

type PhoneUsage = {
  /** Whole minutes the period's phones used (credits phones only, `wholePhoneMinutes`), a running one's time so far included. */
  used: number;
  /** The seconds `used` comes from, as their charge counts them (`phoneSeconds`). */
  usedSeconds: number;
  /** Minutes the account's credits still run a phone for (the plan's, then earned ones), at one credit a minute. */
  left: number;
  /** Extra credits are on: a phone keeps going past `left`, each minute an extra credit. */
  extraOn: boolean;
};

/**
 * The account's hours used now: computers' running stretches and running
 * phones' unsettled minutes included; and what a minute of a new phone costs
 * it (`phoneRateMilli`: 500 under Pricing v3, else one credit).
 */
export type PhoneCredits = { liveUsedMilli: number; phoneRateMilli?: number };

/** A new phone's full rate a minute: 500 under Pricing v3 (`adPrice.ts`), else null (one credit, the rate before). */
export async function phoneStartRate(env: CloudEnv, userId: string): Promise<number | null> {
  return (await pricingV3Reaches(env, userId, await pricingV3Mode(env))) ? PHONE_MILLI_PER_MINUTE_V3 : null;
}

/**
 * The account's `PhoneCredits`. `reload`: read the account again (a phone's
 * save since `account` was read may have added to `used_milli`), in one read
 * with the phones' settled marks. `live`: the live phone's own rate (its
 * `rate_milli`, null: 1,000), which its minutes left and its stop time
 * follow, whatever the switch says now; with none, a new phone's.
 */
export async function phoneCreditsFor(env: CloudEnv, account: AccountRow, now: number, { reload = false, live }: { reload?: boolean; live?: { rateMilli: number | null } } = {}): Promise<PhoneCredits> {
  const phoneRateMilli = live ? live.rateMilli ?? PHONE_CREDIT_MILLI_PER_MINUTE : (await phoneStartRate(env, account.user_id)) ?? PHONE_CREDIT_MILLI_PER_MINUTE;
  if (reload) {
    const read = await accountWithUnsettledPhones(env, account.user_id, now);
    if (read.liveUsedMilli != null) return { liveUsedMilli: read.liveUsedMilli, phoneRateMilli };
  }
  const [computers, unsettled] = await Promise.all([
    listComputers(env, account.user_id),
    unsettledPhoneMilli(env, account, now),
  ]);
  return { liveUsedMilli: liveUsedMilli(account, computers, now) + unsettled, phoneRateMilli };
}

/**
 * Where the account's phone stands this period. The phone has no minutes of
 * its own: what it may use is what the account's credits allow, one credit a
 * minute (the plan's, then earned ones, then any minute while extra credits
 * are on, which bill it as an extra credit).
 */
export function phoneUsageOf(account: AccountRow, rows: readonly PhoneRow[], now: number, credits: PhoneCredits): PhoneUsage {
  // The hours used now, the running phone's time its provider hasn't billed yet included.
  const live = credits.liveUsedMilli;
  const leftMilli = Math.max(0, includedMilliOf(account) - live) + Math.max(0, earnedLeftForLimits(account, live));
  let usedSeconds = 0;
  for (const row of rows) if (row.credits === 1) usedSeconds += phoneSeconds(row, now);
  return { used: wholePhoneMinutes(usedSeconds), usedSeconds, left: Math.floor(leftMilli / (credits.phoneRateMilli ?? PHONE_CREDIT_MILLI_PER_MINUTE)), extraOn: extraActiveForLimits(account) };
}

/** Minutes a phone may still run for the account: the credits left, then (extra credits on) one phone's longest. */
const allowedMinutes = (usage: PhoneUsage): number => usage.left + (usage.extraOn ? CLOUD_PHONE_MAX_MINUTES : 0);

/**
 * Shared running minutes remaining across concurrent live phones with per-phone rates `ratesMilli`.
 * Divides remaining credits by the sum of live rates so mixed Pricing v3 / legacy rates never
 * over-grant or prematurely cut off concurrent phones.
 */
function sharedAllowedMinutes(account: AccountRow, liveUsedMilliValue: number, ratesMilli: ReadonlyArray<number | null | undefined>): number {
  const totalRateMilli = ratesMilli.reduce<number>((sum, rate) => sum + (rate ?? PHONE_CREDIT_MILLI_PER_MINUTE), 0);
  if (totalRateMilli <= 0) return 0;
  const leftMilli = Math.max(0, includedMilliOf(account) - liveUsedMilliValue) + Math.max(0, earnedLeftForLimits(account, liveUsedMilliValue));
  return Math.floor(leftMilli / totalRateMilli) + (extraActiveForLimits(account) ? CLOUD_PHONE_MAX_MINUTES : 0);
}

/** The minutes the credits run the phone for. `included` is used plus left, so an older client's "left of included" reads right. */
const minutesOf = (usage: PhoneUsage): CloudPhoneMinutes => ({ included: usage.used + usage.left, used: usage.used, left: usage.left, usedSeconds: usage.usedSeconds });

/** Kept for desktop builds before 1.2.135, which read `phone.extra.available` unguarded; remove after. */
const LEGACY_PHONE_EXTRA: CloudAccountPhone["extra"] = { available: false, enabled: false, centsPerMinute: null, monthlyLimitCents: null, usedMinutes: 0, usedCents: 0 };

/** Synchronous assembly of `CloudAccountState.phone` from preloaded `phoneAccess` + `periodPhones`. */
export function phoneAccountStateFrom(
  account: AccountRow,
  now: number,
  credits: PhoneCredits,
  accessResult: PhoneAccessResult,
  periodRows: readonly PhoneRow[],
): CloudAccountPhone {
  const { access, choice } = accessResult;
  const rows = access === "on" ? periodRows : [];
  // A running phone's minutes left follow the rate it bills at (`rate_milli`, null: 1,000), not a new phone's.
  const liveRow = rows.find((row) => row.state === "live" && row.credits === 1);
  const rated = liveRow ? { ...credits, phoneRateMilli: liveRow.rate_milli ?? PHONE_CREDIT_MILLI_PER_MINUTE } : credits;
  return {
    access,
    ...(choice ? { providerChoice: choice.provider } : {}),
    creditsUsedMilli: access === "on" ? phoneCreditsUsedOf(rows, now) : 0,
    // Kept for CLI and desktop builds before 1.2.135 (`ade cloud status` reads it here); remove after.
    ...(access === "on" ? { minutes: minutesOf(phoneUsageOf(account, rows, now, rated)) } : {}),
    extra: LEGACY_PHONE_EXTRA,
  };
}

/** `CloudAccountState.phone`, from D1 alone (no call to a provider): the account read is polled. */
export async function phoneAccountState(env: CloudEnv, account: AccountRow, now: number, credits: PhoneCredits): Promise<CloudAccountPhone> {
  const accessResult = await phoneAccess(env, account.user_id);
  const rows = accessResult.access === "on" ? await periodPhones(env, account.user_id, account.period_start) : [];
  return phoneAccountStateFrom(account, now, credits, accessResult, rows);
}

/* ---- The phone as ADE shows it ---- */

function summaryOfSession(session: PhoneSession, stopNotice: unknown, personAt: number | null = null, slot = CLOUD_PHONE_DEFAULT_SLOT): CloudPhoneSummary {
  const live = LIVE_STATES.has(session.state);
  const notice = stopNotice as { message?: unknown } | null | undefined;
  const provider = session.provider ?? "nomac";
  return {
    provider,
    personAt,
    idleSeconds: CLOUD_PHONE_PROVIDER_IDLE_SECONDS[provider] ?? CLOUD_PHONE_PROVIDER_IDLE_SECONDS.nomac,
    id: session.id,
    state: session.state === "ready" ? "ready" : live ? "starting" : "ended",
    device: session.device ?? "iphone",
    readyAt: isoMs(session.ready_at),
    queueUntil: session.state === "queued" ? isoMs(session.queue_expires_at) : null,
    endReason: live ? null : endReasonOf(session),
    stopNotice: typeof notice?.message === "string" ? notice.message : null,
    ...(slot !== CLOUD_PHONE_DEFAULT_SLOT ? { slot } : {}),
  };
}

/** The hard ceiling for one live phone: its persisted provider ceiling (`max_end_at`, capped at 8 hours), or 2 hours by default. */
function phoneHardMaxAt(createdAt: number, maxEndAt: number | null | undefined): number {
  const baseMax = createdAt + CLOUD_PHONE_MAX_MINUTES * 60_000;
  const extendedMax = createdAt + CLOUD_PHONE_EXTENDED_MAX_MINUTES * 60_000;
  return maxEndAt != null ? Math.min(maxEndAt, extendedMax) : baseMax;
}

type PhoneContext = {
  account: AccountRow;
  slot: string;
  label: string | null;
  usage: PhoneUsage;
  /** What `usage` was counted with (the live phone's own rate, or a new one's), to count it again after a payment. */
  credits: PhoneCredits;
  /** The account's live phone in `slot` as its provider answers it now, or null. */
  live: { session: PhoneSession; stopNotice: unknown; createdAt: number; stopAt: number | null; maxEndAt: number | null; where: PhoneWhere; personAt: number | null } | null;
  /** The account's newest phone, live or not: a new start's idempotency key names it. */
  lastPhoneId: string | null;
  /** The live row's phone in `slot` when its provider couldn't be read now: a stop still reaches it. */
  liveRowId: string | null;
  /** This period's phone rows, newest first. */
  rows: PhoneRow[];
  /** This period's simulator builds, as phones (`buildAsPhone`): they use the same credits. */
  builds: PhoneRow[];
  /** New-phone start rate already resolved for this account (`phoneStartRate`). */
  startRateMilli: number | null;
  /** Account's live credit usage in milli-credits at `now`, for exact multi-rate division. */
  liveUsedMilli: number;
  /** Credits an open build may still use of its granted time (`buildHoldMilli`): not free for a phone. Never shown as used. */
  buildHoldMilli: number;
  /** Authoritative total Cloud iPhone usage today (UTC) across all account sessions + committed live/reserved time. */
  usageTodayUtc: { seconds: number; minutes: number; committedSeconds: number; slotRemainingSeconds: number };
};

/** The account, its usage and its live phone for `slot`: one provider read, and only when a phone is live in that slot. */
async function phoneContext(
  env: CloudEnv,
  userId: string,
  now: number,
  options: { account?: AccountRow; slot?: string } = {},
): Promise<PhoneContext | Response> {
  const slot = options.slot ?? CLOUD_PHONE_DEFAULT_SLOT;
  // Use a bounded NoMac label so long account IDs + valid slots stay usable, and defer validation to NoMac-only paths.
  const label = await resolvedPhoneLabelFor(userId, slot);
  const account = options.account ?? await loadAccount(env, userId, now);
  const startOfUtcDayMs = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  // Batch period phones, any cross-period live phone for this slot, newest phone id, live computers, UTC-day usage rows,
  // active start reservations and simulator builds in ONE D1 round trip while resolving the account's phone start rate in parallel.
  const [[periodRes, liveRes, newestRes, computersRes, todayRes, reservationsRes, buildsRes], startRateMilli] = await Promise.all([
    env.DB.batch([
      env.DB.prepare("select * from cloud_phones where user_id = ? and created_at >= ? order by created_at desc")
        .bind(userId, account.period_start),
      env.DB.prepare("select * from cloud_phones where user_id = ? and slot = ? and state = 'live' order by created_at desc limit 1")
        .bind(userId, slot),
      env.DB.prepare("select phone_id from cloud_phones where user_id = ? order by created_at desc limit 1")
        .bind(userId),
      env.DB.prepare("select * from cloud_computers where user_id = ? and deleted_at is null")
        .bind(userId),
      env.DB.prepare("select * from cloud_phones where user_id = ? and (created_at >= ? or ended_at >= ? or state = 'live')")
        .bind(userId, startOfUtcDayMs, startOfUtcDayMs),
      env.DB.prepare("select slot, requested_minutes, updated_at from cloud_phone_start_reservations where user_id = ? and deleted_tombstone = 0 and updated_at > ?")
        .bind(userId, now - UNSURE_START_MS),
      // A build that began before the UTC day can run into it (its claim holds two hours at most).
      simulatorBuildsRead(env.DB, userId, Math.min(account.period_start, startOfUtcDayMs - 3 * 60 * 60_000)),
    ]),
    phoneStartRate(env, userId),
  ]);
  const activeReservations = (reservationsRes?.results ?? []) as Array<Pick<StartReservationRow, "slot" | "requested_minutes">>;
  let rows = (periodRes?.results ?? []) as PhoneRow[];
  const todayRowsById = new Map<string, PhoneRow>();
  for (const row of (todayRes?.results ?? []) as PhoneRow[]) {
    todayRowsById.set(row.phone_id, row);
  }
  const buildRows = (buildsRes?.results ?? []) as PhoneBuildRow[];
  const allBuilds = buildRows.map((row) => buildAsPhone(row, now));
  const builds = allBuilds.filter((row) => row.created_at >= account.period_start);
  let live: PhoneContext["live"] = null;
  // The live phone for this slot may be from an earlier period (it ran across the turn).
  const liveRow = rows.find((row) => row.state === "live" && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) === slot)
    ?? ((liveRes?.results?.[0] as PhoneRow | undefined) ?? null);
  let unreadLiveRowId: string | null = null;
  if (liveRow) {
    const where = whereOfRow(liveRow);
    const read = await readPhone(env, userId, liveRow.phone_id, where);
    if (!read) unreadLiveRowId = liveRow.phone_id;
    if (read) {
      let saved: PhoneRow | null = null;
      await savePhone(env, userId, read.session, now, { slot, onSavedRow: (row) => { saved = row; } });
      // A stop saved `ended` while this read was in flight: the row's state wins over the older answer.
      if (saved) {
        const savedRow: PhoneRow = saved;
        const idx = rows.findIndex((row) => row.phone_id === savedRow.phone_id);
        if (idx >= 0) {
          rows = rows.slice();
          rows[idx] = savedRow;
        } else if (savedRow.created_at >= account.period_start) {
          rows = [savedRow, ...rows].sort((a, b) => b.created_at - a.created_at);
        }
        todayRowsById.set(liveRow.phone_id, savedRow);
        if (LIVE_STATES.has(read.session.state) && savedRow.state === "live") {
          live = {
            ...read,
            createdAt: liveRow.created_at,
            stopAt: savedRow.stop_at ?? liveRow.stop_at ?? null,
            maxEndAt: savedRow.max_end_at ?? liveRow.max_end_at ?? null,
            where: { ...where, ref: read.session.ref ?? where.ref },
            personAt: liveRow.person_at ?? null,
          };
        }
      }
    }
  }
  const newestId = rows[0]?.phone_id ?? (newestRes?.results?.[0] as { phone_id: string } | undefined)?.phone_id ?? null;
  // When no phone is live in this slot and no phone or build across the account, use the batched computer list directly.
  // A build may run on from the period before (a phone stops at the turn): its time since then is unsettled too.
  const anyLive = rows.some((row) => row.state === "live") || allBuilds.some((row) => row.state === "live");
  const credits: PhoneCredits = liveRow || anyLive
    ? await phoneCreditsFor(env, account, now, {
        reload: true,
        ...(liveRow && (live || unreadLiveRowId) ? { live: { rateMilli: liveRow.rate_milli ?? null } } : {}),
      })
    : {
        liveUsedMilli: liveUsedMilli(account, await withBotLinks(env, (computersRes?.results ?? []) as ComputerRow[]), now),
        phoneRateMilli: startRateMilli ?? undefined,
      };
  return {
    account,
    slot,
    label,
    usage: phoneUsageOf(account, [...rows, ...builds], now, credits),
    credits,
    live,
    lastPhoneId: newestId,
    liveRowId: unreadLiveRowId,
    rows,
    builds,
    startRateMilli,
    liveUsedMilli: credits.liveUsedMilli,
    buildHoldMilli: buildHoldMilli(buildRows, now),
    usageTodayUtc: usageTodayUtcOf([...todayRowsById.values(), ...allBuilds], now, activeReservations, slot),
  };
}

/** A live phone from an earlier period ran under that period's terms. */
const startedBeforePeriod = (context: PhoneContext): boolean => context.live != null && context.live.createdAt < context.account.period_start;

/** Binary UTF-16 codepoint ordering matching SQLite's `ORDER BY created_at ASC, phone_id ASC`. */
const compareLivePhones = (a: { created_at: number; phone_id: string }, b: { created_at: number; phone_id: string }): number =>
  (a.created_at - b.created_at) || (a.phone_id < b.phone_id ? -1 : a.phone_id > b.phone_id ? 1 : 0);

/**
 * Holds EVERY live phone of an account to what the account may use now.
 * Loops all live rows for `user_id` and divides `allowedMinutes` safely across
 * concurrent live phones. Any phone that must stop (credits used, access or
 * account taken away, a new period, past its max duration, or excess concurrency
 * past remaining minutes) is stopped immediately; remaining live phones get
 * updated `stop_at` ceilings strictly fenced on generation so stale snapshots
 * can NEVER widen a sibling's deadline.
 */
export async function enforcePhoneAllowance(env: CloudEnv, userId: string, now: number): Promise<"none" | "stopped" | "stop_failed" | "running"> {
  const MAX_ENFORCE_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ENFORCE_ATTEMPTS; attempt += 1) {
    const [genRes, liveRes] = await env.DB.batch([
      env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?").bind(userId),
      env.DB.prepare("select * from cloud_phones where user_id = ? and state = 'live' order by created_at asc, phone_id asc").bind(userId),
    ]);
    const snapshotGen = Number((genRes?.results?.[0] as { gen?: number } | undefined)?.gen ?? 0);
    const liveRows = (liveRes?.results ?? []) as PhoneRow[];
    if (!liveRows.length) return "none";

    // Read every live phone from its provider and persist latest billed seconds.
    // Keep unreadable rows too so they still count in the concurrency split and stop when due.
    const alive: Array<{ row: PhoneRow; session: PhoneSession; where: PhoneWhere }> = [];
    const unreadable: PhoneRow[] = [];
    for (const row of liveRows) {
      const where = whereOfRow(row);
      const read = await readPhone(env, userId, row.phone_id, where);
      if (!read) {
        unreadable.push(row);
        continue;
      }
      await savePhone(env, userId, read.session, now, { slot: row.slot ?? CLOUD_PHONE_DEFAULT_SLOT });
      const saved = await env.DB.prepare("select state, stop_at, max_end_at, requested_stop_at, pending_extend_target_stop from cloud_phones where phone_id = ?")
        .bind(row.phone_id).first<Pick<PhoneRow, "state" | "stop_at" | "max_end_at" | "requested_stop_at" | "pending_extend_target_stop">>();
      if (LIVE_STATES.has(read.session.state) && saved?.state === "live") {
        alive.push({
          row: { ...row, stop_at: saved.stop_at ?? row.stop_at, max_end_at: saved.max_end_at ?? row.max_end_at, requested_stop_at: saved.requested_stop_at, pending_extend_target_stop: saved.pending_extend_target_stop },
          session: read.session,
          where: { ...where, ref: read.session.ref ?? where.ref },
        });
      }
    }
    if (!alive.length && !unreadable.length) return "none";

    // Re-read the account generation after provider I/O: if the live-phone set or limits changed meanwhile,
    // NEVER authorize writes from this invalidated snapshot (retry while attempts remain, else preserve
    // conservative existing deadlines for the next tick).
    const afterIo = await env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?")
      .bind(userId).first<{ gen: number }>();
    const afterIoGen = Number(afterIo?.gen ?? 0);
    if (afterIoGen !== snapshotGen) {
      if (attempt + 1 < MAX_ENFORCE_ATTEMPTS) continue;
      return "running";
    }

    const account = await loadAccount(env, userId, now);
    const [accessResult, blocked] = await Promise.all([
      phoneAccess(env, userId),
      isCloudBlocked(env, userId),
    ]);

    // Refresh unreadable rows' persisted deadlines BEFORE classifying mandatory stops so expired rows
    // never displace healthy current-period survivors when selecting the `maxPhones` oldest slots (#12).
    const unreadableFresh = new Map<string, { stopAt: number | null; maxEndAt: number | null }>();
    const liveUnreadable: PhoneRow[] = [];
    for (const row of unreadable) {
      const fresh = await env.DB.prepare("select state, stop_at, max_end_at from cloud_phones where phone_id = ?")
        .bind(row.phone_id).first<Pick<PhoneRow, "state" | "stop_at" | "max_end_at">>();
      if (fresh?.state !== "live") continue;
      liveUnreadable.push(row);
      unreadableFresh.set(row.phone_id, { stopAt: fresh.stop_at ?? row.stop_at ?? null, maxEndAt: fresh.max_end_at ?? row.max_end_at ?? null });
    }

    const mandatoryStopReason = (row: PhoneRow, isUnreadable: boolean): string | null => {
      const meta = isUnreadable ? unreadableFresh.get(row.phone_id) : null;
      const stopAt = isUnreadable ? (meta?.stopAt ?? null) : (row.stop_at ?? null);
      const maxEndAt = isUnreadable ? (meta?.maxEndAt ?? null) : (row.max_end_at ?? null);
      const hardMax = phoneHardMaxAt(row.created_at, maxEndAt);
      if (row.created_at < account.period_start) return "period_changed";
      if (isUnreadable && stopAt != null && stopAt <= now) return "stop_at";
      if (now >= hardMax) return "time_limit";
      // The end the person asked for, or the phone's part of their daily cap; an extension on its way still counts.
      if (row.requested_stop_at != null && row.requested_stop_at <= now && (row.pending_extend_target_stop ?? 0) <= now) return "time_limit";
      if (accessResult.access !== "on") return "access_removed";
      if (blocked) return "account_blocked";
      return null;
    };

    const mandatoryReasons = new Map<string, string>();
    for (const row of liveUnreadable) {
      const why = mandatoryStopReason(row, true);
      if (why) mandatoryReasons.set(row.phone_id, why);
    }
    for (const entry of alive) {
      const why = mandatoryStopReason(entry.row, false);
      if (why) mandatoryReasons.set(entry.row.phone_id, why);
    }

    // Choose `maxPhones` oldest survivors ONLY from phones that are NOT already mandatory stops (#12).
    const healthyCandidates = [
      ...alive.map((entry) => entry.row),
      ...liveUnreadable,
    ].filter((row) => !mandatoryReasons.has(row.phone_id)).sort(compareLivePhones);
    const excessPhoneIds = new Set(healthyCandidates.slice(accessResult.maxPhones).map((row) => row.phone_id));

    let anyStopped = false;
    let anyStopFailed = false;
    const stoppedIds = new Set<string>();

    // Stop mandatory-stop and excess phones FIRST so only phones whose stops SUCCEED drop out of the
    // credit split; any phone whose stop fails stays counted in the denominator (#9).
    const preStopTargets: Array<{ row: PhoneRow; why: string; isUnreadable: boolean }> = [
      ...liveUnreadable
        .filter((row) => mandatoryReasons.has(row.phone_id) || excessPhoneIds.has(row.phone_id))
        .map((row) => ({ row, why: mandatoryReasons.get(row.phone_id) ?? "phone_limit_reduced", isUnreadable: true })),
      ...alive
        .filter((entry) => mandatoryReasons.has(entry.row.phone_id) || excessPhoneIds.has(entry.row.phone_id))
        .map((entry) => ({ row: entry.row, why: mandatoryReasons.get(entry.row.phone_id) ?? "phone_limit_reduced", isUnreadable: false })),
    ];
    for (const target of preStopTargets) {
      if (target.isUnreadable) {
        const stopAt = unreadableFresh.get(target.row.phone_id)?.stopAt ?? null;
        if (stopAt == null || stopAt > now) {
          await env.DB.prepare("update cloud_phones set stop_at = ? where phone_id = ? and state = 'live'")
            .bind(now, target.row.phone_id).run();
        }
      } else {
        await env.DB.prepare("update cloud_phones set stop_at = ?, updated_at = ? where phone_id = ? and state = 'live'")
          .bind(now, now, target.row.phone_id).run();
      }
      const stopped = await stopPhone(env, userId, target.row.phone_id, now, target.why);
      if (stopped) {
        anyStopped = true;
        stoppedIds.add(target.row.phone_id);
      } else {
        anyStopFailed = true;
      }
    }

    // Re-read the confirmed live set and generation atomically AFTER pre-stops so:
    // 1. Any stop that returned 200 with `after: null` (still `state = 'live'`) remains in the billing denominator (#9),
    // 2. Any concurrent start/change is detected immediately and retried instead of relying on arithmetic gen guesses.
    const [freshLiveRes, freshGenRes, openBuildsRes] = await env.DB.batch([
      env.DB.prepare("select * from cloud_phones where user_id = ? and state = 'live' order by created_at asc, phone_id asc").bind(userId),
      env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?").bind(userId),
      openBuildsRead(env.DB, userId),
    ]);
    const freshLiveRows = (freshLiveRes?.results ?? []) as PhoneRow[];
    const preWriteGen = Number((freshGenRes?.results?.[0] as { gen?: number } | undefined)?.gen ?? 0);
    if (!freshLiveRows.length) {
      if (anyStopFailed) return "stop_failed";
      return anyStopped ? "stopped" : "none";
    }
    const initialLiveIds = new Set(liveRows.map((row) => row.phone_id));
    const newLiveAppeared = freshLiveRows.some((row) => !initialLiveIds.has(row.phone_id));
    if (newLiveAppeared && attempt + 1 < MAX_ENFORCE_ATTEMPTS) {
      continue;
    }
    const freshLiveIds = new Set(freshLiveRows.map((row) => row.phone_id));
    const freshById = new Map(freshLiveRows.map((row) => [row.phone_id, row]));
    const remainingUnreadable = liveUnreadable
      .filter((row) => freshLiveIds.has(row.phone_id))
      .map((row) => freshById.get(row.phone_id) ?? row);
    const remainingAlive = alive
      .filter((entry) => freshLiveIds.has(entry.row.phone_id))
      .map((entry) => ({ ...entry, row: freshById.get(entry.row.phone_id) ?? entry.row }));
    const billingPool = [...freshLiveRows].sort(compareLivePhones);

    const liveRates = billingPool.map((row) => row.rate_milli);
    const minLiveRate = Math.min(...liveRates.map((rate) => rate ?? PHONE_CREDIT_MILLI_PER_MINUTE));
    const credits = await phoneCreditsFor(env, account, now, { reload: true, live: { rateMilli: minLiveRate } });
    // What an open build may still use is its own: the phones share the rest.
    const committedMilli = credits.liveUsedMilli + buildHoldMilli((openBuildsRes?.results ?? []) as PhoneBuildRow[], now);
    const leftMilli = Math.max(0, includedMilliOf(account) - committedMilli) + Math.max(0, earnedLeftForLimits(account, committedMilli));
    const extraOn = extraActiveForLimits(account);
    const perPhoneMinutes = sharedAllowedMinutes(account, committedMilli, liveRates);

    const canWiden = !newLiveAppeared;

    let survivingCount = 0;
    // Account for still-live phones whose pre-stop failed or wasn't confirmed terminal so they consume their
    // share of `leftMilli` in final-minute allocation (#9).
    let survivingRateMilli = freshLiveRows
      .filter((row) => mandatoryReasons.has(row.phone_id) || excessPhoneIds.has(row.phone_id))
      .reduce((sum, row) => sum + (row.rate_milli ?? PHONE_CREDIT_MILLI_PER_MINUTE), 0);
    let staleWrite = !canWiden;

    // Enforce credits on remaining unreadable rows (excluding ones already failed-to-stop above).
    for (const row of remainingUnreadable) {
      if (mandatoryReasons.has(row.phone_id) || excessPhoneIds.has(row.phone_id)) continue;
      const meta = unreadableFresh.get(row.phone_id);
      const stopAt = row.stop_at ?? meta?.stopAt ?? null;
      const maxEndAt = row.max_end_at ?? meta?.maxEndAt ?? null;
      const requestedCap = row.requested_stop_at ?? Number.POSITIVE_INFINITY;
      const hardMax = phoneHardMaxAt(row.created_at, maxEndAt);
      const entryRate = row.rate_milli ?? PHONE_CREDIT_MILLI_PER_MINUTE;
      const creditsOut = !extraOn && (leftMilli < entryRate || (perPhoneMinutes <= 0 && survivingRateMilli + entryRate > leftMilli));
      const why = creditsOut ? "minutes_used" : null;
      if (why) {
        if (stopAt == null || stopAt > now) {
          await env.DB.prepare("update cloud_phones set stop_at = ? where phone_id = ? and state = 'live'")
            .bind(now, row.phone_id).run();
        }
        const stopped = await stopPhone(env, userId, row.phone_id, now, why);
        if (stopped) anyStopped = true;
        else anyStopFailed = true;
      } else {
        survivingCount += 1;
        survivingRateMilli += entryRate;
        const shareMinutes = Math.max(1, perPhoneMinutes);
        const nextStopAt = Math.min(stopAt ?? Number.POSITIVE_INFINITY, requestedCap, now + shareMinutes * 60_000, hardMax);
        if (canWiden && Number.isFinite(nextStopAt) && (stopAt == null || nextStopAt < stopAt)) {
          const updated = await env.DB.prepare(`
            update cloud_phones set stop_at = ?
            where phone_id = ? and state = 'live'
              and exists (select 1 from cloud_accounts where user_id = ? and coalesce(phone_allowance_gen, 0) = ?)
          `).bind(nextStopAt, row.phone_id, userId, preWriteGen).run();
          if ((updated.meta?.changes ?? 0) === 0) staleWrite = true;
        }
      }
    }

    for (const entry of remainingAlive) {
      if (mandatoryReasons.has(entry.row.phone_id) || excessPhoneIds.has(entry.row.phone_id)) continue;
      const hardMax = phoneHardMaxAt(entry.row.created_at, entry.row.max_end_at);
      const requestedCap = entry.row.requested_stop_at ?? Number.POSITIVE_INFINITY;
      const entryRate = entry.row.rate_milli ?? PHONE_CREDIT_MILLI_PER_MINUTE;
      const creditsOut = !extraOn && (leftMilli < entryRate || (perPhoneMinutes <= 0 && survivingRateMilli + entryRate > leftMilli));
      const why = creditsOut ? "minutes_used" : null;

      if (why) {
        await env.DB.prepare("update cloud_phones set stop_at = ?, updated_at = ? where phone_id = ? and state = 'live'")
          .bind(now, now, entry.session.id).run();
        const stopped = await stopPhone(env, userId, entry.session.id, now, why);
        if (stopped) anyStopped = true;
        else anyStopFailed = true;
        continue;
      }

      survivingCount += 1;
      survivingRateMilli += entryRate;
      const shareMinutes = Math.max(1, perPhoneMinutes);
      const nextStopAt = Math.min(now + shareMinutes * 60_000, hardMax, requestedCap);
      if (canWiden) {
        const updated = await env.DB.prepare(`
          update cloud_phones set stop_at = ?, updated_at = ?
          where phone_id = ? and state = 'live'
            and exists (select 1 from cloud_accounts where user_id = ? and coalesce(phone_allowance_gen, 0) = ?)
        `).bind(nextStopAt, now, entry.session.id, userId, preWriteGen).run();
        if ((updated.meta?.changes ?? 0) === 0) staleWrite = true;
      } else {
        // External generation changed: only tighten, NEVER widen existing stop_at!
        await env.DB.prepare(`
          update cloud_phones set stop_at = min(coalesce(stop_at, ?), ?)
          where phone_id = ? and state = 'live' and (stop_at is null or stop_at > ?)
        `).bind(nextStopAt, nextStopAt, entry.session.id, nextStopAt).run();
      }
    }

    if (staleWrite && attempt + 1 < MAX_ENFORCE_ATTEMPTS) {
      continue;
    }
    if (anyStopFailed) return "stop_failed";
    if (!alive.length && !anyStopped) return "none";
    if (anyStopped && survivingCount === 0) return "stopped";
    return survivingCount > 0 ? "running" : "stopped";
  }
  return "running";
}

/**
 * Drains durable NoMac label-deletion obligations left by starts racing account deletion.
 * Bounded to 5 rows per tick with exponential backoff rotation so persistent failures
 * never starve later cleanup records, and retains rows whose `retain_until > now` on 404
 * until an in-flight start window has elapsed (#1).
 */
async function drainPendingLabelDeletes(env: CloudEnv, now: number): Promise<void> {
  if (!env.NOMAC_API_KEY?.trim()) return;
  const rows = (await env.DB.prepare(
    "select label, retain_until, attempts from cloud_phone_label_deletes where next_attempt_at <= ? order by next_attempt_at asc, created_at asc limit 5",
  ).bind(now).all<{ label: string; retain_until: number; attempts: number }>()).results ?? [];
  for (const row of rows) {
    try {
      await forgetNomacLabelDetailed(env, row.label);
      if (now >= row.retain_until) {
        await env.DB.prepare("delete from cloud_phone_label_deletes where label = ? and retain_until = ?")
          .bind(row.label, row.retain_until).run();
      } else {
        // An in-flight start may still materialize after an early 2xx or 404: keep the obligation
        // until `retain_until` so a guaranteed final deletion attempt runs after the window (#1).
        const nextAt = Math.min(row.retain_until, now + 60_000);
        await env.DB.prepare("update cloud_phone_label_deletes set attempts = attempts + 1, next_attempt_at = ? where label = ?")
          .bind(nextAt, row.label).run();
      }
    } catch (error) {
      const backoffMs = Math.min(30 * 60_000, 60_000 * (2 ** Math.min(row.attempts, 5)));
      await env.DB.prepare("update cloud_phone_label_deletes set attempts = attempts + 1, next_attempt_at = ? where label = ?")
        .bind(now + backoffMs, row.label).run().catch(() => undefined);
      reportCloudFailure("cloud.phone_label_delete_retry_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }
}

/** The minute tick: live phones whose `stop_at` passed stop FIRST, then bounded cleanup drains. */
export async function stopPhonesDue(env: CloudEnv, now: number): Promise<void> {
  if (!anyProviderKey(env)) return;
  const due = await env.DB.prepare("select phone_id, user_id from cloud_phones where state = 'live' and stop_at is not null and stop_at <= ? limit ?")
    .bind(now, STOPS_PER_TICK).all<{ phone_id: string; user_id: string }>();
  for (const row of due.results ?? []) {
    try {
      // A deleted account's phone (its start ended after the deletion and its stop failed): its Revyl
      // workspace, kept under the same key, is disconnected first (that stops its phones; a failure is
      // tried again next tick), then the phone is stopped until it is.
      if (isDeletedAccountKey(row.user_id)) {
        await forgetRevylAccount(env, row.user_id);
        await stopPhone(env, row.user_id, row.phone_id, now, "account_deleted");
        continue;
      }
      // Held to what the account may use now: given more since (extra credits back on), it gets a later stop_at and runs on.
      const outcome = await enforcePhoneAllowance(env, row.user_id, now);
      // NoMac couldn't read the phone (no live phone found): the row's own stop_at still stops it.
      if (outcome === "none") {
        // Still due: a later stop_at written meanwhile (extra credits back on) wins.
        const still = await env.DB.prepare("select 1 from cloud_phones where phone_id = ? and state = 'live' and stop_at is not null and stop_at <= ?").bind(row.phone_id, now).first();
        if (still) await stopPhone(env, row.user_id, row.phone_id, now, "stop_at");
      }
    } catch (error) {
      reportCloudFailure("cloud.phone_stop_due_failed", { userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
    }
  }
  await drainPendingLabelDeletes(env, now);
}

/**
 * Free rules for where a phone may start: the real plan's, or a Free test
 * plan's (the account test tool), so an owner acting as Free sees Free's
 * routes. A test only ever makes it stricter: a paid test plan never gives a
 * free account the paid plans' fallback, and billing keeps the real plan.
 */
const routesAsFree = (account: AccountRow): boolean => accountRules(account) === "free" || testPlanOf(account) === "free";

/* ---- Routes ---- */

function readDevice(value: unknown): CloudPhoneDevice | null | undefined {
  if (value === undefined || value === null) return undefined;
  return isCloudPhoneDevice(value) ? value : null;
}

const formatDay = (ms: number): string => new Date(ms).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Why a new phone may not start, as the person reads it, or null when it may. */
const startRefusal = (context: PhoneContext): { code: string; message: string } | null =>
  allowedMinutes(context.usage) > 0 ? null : creditsOut(context.account, "Your DAEX Cloud credits are used up, so the iPhone can't start.");

/** No credits for `what`, with what to do next. */
function creditsOut(account: AccountRow, what: string): { code: string; message: string } {
  const next = accountRules(account) === "free"
    ? "Pick a plan in Settings › DAEX Cloud for more"
    : stripeRules(account) === "paid"
      ? "Turn on extra credits in Settings › DAEX Cloud to keep going"
      : "Pick a plan in Settings › DAEX Cloud to add extra credits";
  // No rate in the words: it is a credit a minute before Pricing v3, and 5 shown credits (half an old one) under it.
  return { code: "phone_credits_out", message: `${what} ${next}, or wait until ${formatDay(account.period_end)}.` };
}

/** A phone or device build start settles both claims before checking the account's limits. */
async function settleStartAccount(env: CloudEnv, account: AccountRow, request: Request, now: number, waitUntil?: CloudWaitUntil): Promise<AccountRow> {
  const [computerChanged, githubChanged] = await Promise.all([
    settleFreePlanComputer(env, account, readComputerSignal(request), "use", { now, waitUntil }),
    settleFreePlanGithub(env, account, { now, waitUntil }),
  ]);
  return computerChanged || githubChanged ? loadAccount(env, account.user_id, now) : account;
}

async function freeGateClosed(env: CloudEnv, account: AccountRow): Promise<boolean> {
  return await isUnverifiedFreeAccount(env, account) && (await readCloudSettings(env)).free_github_gate !== "open";
}

/**
 * Why the account may not start a new phone now (or a build that spends like
 * one), or null: the pause, the owner's free-use cap (`freeCap`: a new free
 * phone is refused as a new free computer is, never naming why), then the
 * credits. `reason` names it for the caller's log line and PostHog.
 */
async function newPhoneRefusal(env: CloudEnv, context: PhoneContext, now: number, { freeCap, waitUntil }: { freeCap: boolean; waitUntil?: CloudWaitUntil }): Promise<{ reason: string; answer: Response } | null> {
  if (env.CLOUD_PHONES_PAUSED?.trim() === "1") return { reason: "paused", answer: fail("phone_paused", "New DAEX Cloud iPhones are paused for a moment. Try again soon.", 503) };
  if (await freeGateClosed(env, context.account)) {
    if (context.account.free_github_hold != null && (context.account.free_github_hold === "github_used" || await isUnverifiedFreeAccount(env, context.account))) {
      const hold = await freePlanGithubOf(env, context.account, "phone");
      return { reason: "free_github_hold", answer: fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403) };
    }
    return { reason: "github_required", answer: fail("github_required", "Connect GitHub or add a card to start a cloud iPhone.", 403) };
  }
  if (freeCap && await freeCapRefuses(env, context.account, now, waitUntil)) {
    return { reason: "free_cap", answer: fail("phone_unavailable", "The DAEX Cloud iPhone can't start right now. Try again soon.", 503) };
  }
  const credits = startRefusal(context);
  if (credits) {
    if (accountRules(context.account) === "free" && context.account.free_github_hold != null
        && (context.account.free_github_hold === "github_used" || await isUnverifiedFreeAccount(env, context.account))) {
      const hold = await freePlanGithubOf(env, context.account, "phone");
      return { reason: "free_github_hold", answer: fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403) };
    }
    return { reason: credits.code, answer: fail(credits.code, credits.message, 402, { minutes: minutesOf(context.usage) }) };
  }
  return null;
}

/**
 * `/cloud/phone`, `/cloud/phone/view` and `/cloud/phone/call` for a signed-in
 * caller (`routes.ts` checked the sign-in and the owner's block first).
 */
export async function routePhone(request: Request, path: string, env: RelayEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response | null> {
  if (
    path !== CLOUD_PATHS.phone
    && path !== CLOUD_PATHS.phoneView
    && path !== CLOUD_PATHS.phoneCall
    && path !== CLOUD_PATHS.phoneTunnel
    && path !== CLOUD_PATHS.phoneExtend
    && path !== CLOUD_PATHS.phoneProvider
    && path !== CLOUD_PATHS.phoneChat
  ) return null;
  const { access, choice, maxPhones } = await phoneAccess(env, userId);
  const picked = choice?.picked ?? null;
  if (path === CLOUD_PATHS.phoneProvider) {
    return request.method === "POST" ? setProviderChoice(request, env, userId) : fail("not_found", "DAEX Cloud has no such route.", 404);
  }
  // A link only names a phone the account already has, whatever the access says now (its minutes were counted).
  if (path === CLOUD_PATHS.phoneChat) {
    return request.method === "POST" ? linkPhoneChat(request, env, userId, now) : fail("not_found", "DAEX Cloud has no such route.", 404);
  }

  if (path === CLOUD_PATHS.phone && request.method === "GET") {
    if (access !== "on") return json({ access, minutes: null, phone: null } satisfies CloudPhoneState);
    const params = new URL(request.url).searchParams;
    const slot = normalizeCloudPhoneSlot(params.get("slot"));
    if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
    const context = await phoneContext(env, userId, now, { slot });
    if (context instanceof Response) return context;
    const chat = params.get("chat");
    return json({
      access,
      minutes: minutesOf(context.usage),
      phone: context.live ? summaryOfSession(context.live.session, context.live.stopNotice, context.live.personAt, slot) : null,
      ...(context.liveRowId ? { unreadable: true } : {}),
      recent: recentPhonesOf(context.rows, now, choice !== null),
      abilities: context.live ? [...CLOUD_PHONE_PROVIDER_ABILITIES[context.live.where.provider]] : nextAbilities(env, picked),
      ...(context.live ? {} : abilitiesByRequest(env, picked)),
      toolchains: toolchainsOf(env, context, picked),
      usageTodayUtc: context.usageTodayUtc,
      ...(PHONE_PROVIDERS.revyl.canStart(env) ? { freeSignedRelease: true as const, installsByArtifact: true as const } : {}),
      ...(chat && CLOUD_PHONE_CHAT_ID_PATTERN.test(chat) ? { chatUse: await chatUseOf(env, userId, chat, context.rows, context.builds, now) } : {}),
    } satisfies CloudPhoneState);
  }

  // Stopping your own phone is always allowed, whatever the access says now.
  // `?phoneId=`: stop only that phone. `?slot=`: stop the live phone in that slot (default `"default"`).
  if (path === CLOUD_PATHS.phone && request.method === "DELETE") {
    if (!anyProviderKey(env)) return json({ ok: true, stopped: false });
    const params = new URL(request.url).searchParams;
    const slot = normalizeCloudPhoneSlot(params.get("slot"));
    if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
    const named = params.get("phoneId");
    // If phoneId is explicitly named, look up that exact live phone even across slots.
    if (named) {
      const row = await env.DB.prepare("select phone_id, slot from cloud_phones where user_id = ? and phone_id = ? and state = 'live'")
        .bind(userId, named).first<{ phone_id: string; slot: string }>();
      if (!row || (params.has("slot") && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot)) return json({ ok: true, stopped: false });
      if (!(await stopPhone(env, userId, row.phone_id, now, "person"))) {
        return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
      }
      return json({ ok: true, stopped: true });
    }
    const context = await phoneContext(env, userId, now, { slot });
    if (context instanceof Response) return context;
    const phoneId = context.live?.session.id ?? context.liveRowId;
    if (!phoneId) return json({ ok: true, stopped: false });
    if (!(await stopPhone(env, userId, phoneId, now, "person"))) {
      return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
    }
    return json({ ok: true, stopped: true });
  }

  if (access !== "on") {
    // Set up, but this account isn't on the beta list: the one answer that isn't "try again".
    return anyProviderConfigured(env) && phoneAccessSetting(env) === "beta"
      ? fail("phone_not_on_account", "The DAEX Cloud iPhone isn't on this account.", 403)
      : fail("phone_unavailable", "The DAEX Cloud iPhone isn't available right now.", 503);
  }
  if (path === CLOUD_PATHS.phoneCall) {
    return request.method === "POST" ? routePhoneCall(request, env, userId, picked, now, waitUntil) : fail("not_found", "DAEX Cloud has no such route.", 404);
  }
  if (path === CLOUD_PATHS.phoneTunnel) {
    if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
    const body = await readJson(request);
    if (!body) return fail("bad_request", "That request could not be read.", 400);
    const action = typeof body.action === "string" ? body.action : "create";
    if (action === "heartbeat" || action === "revoke") {
      const relayId = typeof body.relayId === "string" ? body.relayId.trim() : "";
      if (!relayId) return fail("bad_request", "relayId is required.", 400);
      const outcome = action === "heartbeat"
        ? await revylHeartbeatRelay(env, userId, relayId)
        : await revylRevokeRelay(env, userId, relayId);
      return outcome instanceof Response ? outcome : json(outcome);
    }
    if (action !== "create") return fail("bad_request", "Unsupported tunnel action.", 400);
    const slot = normalizeCloudPhoneSlot(body.slot);
    if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
    if (typeof body.phoneId !== "string" || !body.phoneId) return fail("bad_request", "The live phone ID is required.", 400);
    const row = await env.DB.prepare("select phone_id, provider, provider_ref, device, slot from cloud_phones where user_id = ? and phone_id = ? and state = 'live'")
      .bind(userId, body.phoneId).first<Pick<PhoneRow, "phone_id" | "provider" | "provider_ref" | "device" | "slot">>();
    if (!row || (body.slot !== undefined && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot)) {
      return fail("phone_not_running", "The cloud iPhone this command was using has stopped.", 409);
    }
    const provider = whereOfRow(row).provider;
    const lacks = cloudPhoneLacks(provider, ["tunnel"]);
    if (lacks.length) return fail("phone_lacks", `Your running DAEX Cloud iPhone can't ${abilityWords(lacks)}. Stop it (daex apple stop), then run the command again: a new one that can starts.`, 409);
    // The brain waits for readiness directly. Its first tunnel may beat the ready webhook.
    const tunnelAccess = provider === "revyl"
      ? await revylCreateRelay(env, userId)
      : await nomacTunnel(env, row.phone_id);
    return tunnelAccess instanceof Response ? tunnelAccess : json(tunnelAccess);
  }
  if (path === CLOUD_PATHS.phoneExtend) {
    if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
    return extendPhone(request, env, userId, now);
  }
  if (path === CLOUD_PATHS.phoneView) {
    if (request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
    const body = await readJson(request);
    if (!body) return fail("bad_request", "That request could not be read.", 400);
    const slot = normalizeCloudPhoneSlot(body.slot);
    if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
    const requestedPhoneId = typeof body.phoneId === "string" && body.phoneId ? body.phoneId : null;
    const row = requestedPhoneId
      ? await env.DB.prepare("select * from cloud_phones where user_id = ? and phone_id = ? and state = 'live'")
          .bind(userId, requestedPhoneId).first<PhoneRow>()
      : await env.DB.prepare("select * from cloud_phones where user_id = ? and slot = ? and state = 'live' order by created_at desc limit 1")
          .bind(userId, slot).first<PhoneRow>();
    const notRunning = () => fail("phone_not_running", requestedPhoneId ? "The cloud iPhone this command was using has stopped." : "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
    if (!row || (body.slot !== undefined && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot)) return notRunning();
    if (await phoneExpired(env, userId, row, now, waitUntil)) return notRunning();
    const where = whereOfRow(row);
    const read = await readPhone(env, userId, row.phone_id, where);
    if (!read || read.session.id !== row.phone_id) {
      if (await PHONE_PROVIDERS[where.provider].gone(env, userId, row.phone_id, where)) return notRunning();
      return fail("phone_unavailable", "Your DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
    }
    // A concurrent stop wins even if the provider answered this read before the stop.
    let saved: PhoneRow | null = null;
    await savePhone(env, userId, read.session, now, { slot: row.slot ?? slot, onSavedRow: (current) => { saved = current; } });
    const current = saved as PhoneRow | null;
    if (!current || current.user_id !== userId || current.state !== "live" || await phoneExpired(env, userId, current, Date.now(), waitUntil)) return notRunning();
    const ref = read.session.ref ?? where.ref;
    const label = where.provider === "nomac" ? await resolvedPhoneLabelFor(userId, row.slot ?? slot) : null;
    // The view: a control link by default (the person uses the phone in the pane).
    const view = await PHONE_PROVIDERS[where.provider].view(env, {
      userId,
      phone: { id: row.phone_id, ref },
      label,
      control: body.control !== false,
      origin: new URL(request.url).origin,
      now,
    });
    if (view instanceof Response) return view;
    // A person at its controls, through whichever computer: every brain's after-turn stop leaves this phone alone.
    const viewedAt = Date.now();
    const valid = "user_id = ? and phone_id = ? and state = 'live' and stopping_at is null and (stop_at is null or stop_at > ?) and (max_end_at is null or max_end_at > ?)";
    const binds = [userId, row.phone_id, viewedAt, viewedAt];
    const stillLive = body.control !== false
      ? (await env.DB.prepare(`update cloud_phones set person_at = ? where ${valid}`).bind(viewedAt, ...binds).run()).meta.changes === 1
      : await env.DB.prepare(`select 1 from cloud_phones where ${valid}`).bind(...binds).first();
    if (!stillLive) return notRunning();
    return json(view satisfies CloudPhoneView);
  }
  if (path !== CLOUD_PATHS.phone || request.method !== "POST") return fail("not_found", "DAEX Cloud has no such route.", 404);
  const body = await readJson(request);
  if (!body) return fail("bad_request", "That request could not be read.", 400);
  const slot = normalizeCloudPhoneSlot(body.slot);
  if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
  // A start is use of the free plan: one free plan per computer and per GitHub account, as a computer's start
  // settles them (`routes.ts`), only once the account may use the phone at all.
  const account = await loadAccount(env, userId, now);
  const preloadedAccount = await settleStartAccount(env, account, request, now, waitUntil);
  const context = await phoneContext(env, userId, now, { account: preloadedAccount, slot });
  if (context instanceof Response) return context;
  return startPhone(request, body, env, userId, now, context, picked, maxPhones, waitUntil);
}

/** Per-phone extension claim TTL: prevents concurrent extend calls from racing provider mutations. */
const PHONE_EXTEND_CLAIM_MS = 60_000;

/**
 * `POST /cloud/phone/extend` `{ phoneId?, slot?, minutes? }`:
 * extends an active cloud iPhone session cleanly up to 8 hours when the account
 * still has credits, preventing mid-work cold reboots.
 *
 * Serialized per phone (`extend_claim`) with optimistic `extend_version` and
 * account-generation checks so concurrent extensions never lose updates or
 * diverge from NoMac, and extension responses never promise time past the
 * account's effective credit ceiling.
 */
async function extendPhone(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  if (await isCloudBlocked(env, userId)) return accountBlocked();
  const body = await readJson(request);
  if (!body) return fail("bad_request", "That request could not be read.", 400);
  const slot = normalizeCloudPhoneSlot(body.slot);
  if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
  const requestedMinutes = body.minutes === undefined ? 60 : Number(body.minutes);
  if (!Number.isFinite(requestedMinutes) || requestedMinutes < 1 || requestedMinutes > CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES) {
    return fail("bad_request", `minutes must be between 1 and ${CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES}.`, 400);
  }
  let dailyCapMinutes: number | null = null;
  if (body.dailyCapMinutes !== undefined) {
    if (typeof body.dailyCapMinutes !== "number" || !Number.isInteger(body.dailyCapMinutes) || body.dailyCapMinutes < 1 || body.dailyCapMinutes > 24 * 60) {
      return fail("bad_request", "dailyCapMinutes must be a whole number from 1 to 1440.", 400);
    }
    dailyCapMinutes = body.dailyCapMinutes;
  }
  const isAutoExtend = body.auto === true;
  const context = await phoneContext(env, userId, now, { slot });
  if (context instanceof Response) return context;
  const live = context.live;
  if (!live || (typeof body.phoneId === "string" && body.phoneId && body.phoneId !== live.session.id)) {
    return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
  }
  if (startedBeforePeriod(context)) {
    return fail("phone_period_changed", "This cloud iPhone started in a previous billing period and cannot be extended.", 409);
  }

  // Acquire per-phone extension lock so two concurrent extend requests cannot both mutate the provider,
  // and refuse any phone that is actively stopping (`stopping_at is not null`).
  const tryClaimExtend = () => env.DB.prepare(`
    update cloud_phones set extend_claim = ?
    where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
      and (extend_claim is null or extend_claim < ?)
  `).bind(now, live.session.id, userId, now - PHONE_EXTEND_CLAIM_MS).run();
  let claim = await tryClaimExtend();
  if ((claim.meta?.changes ?? 0) !== 1) {
    const stillLive = await env.DB.prepare("select stopping_at from cloud_phones where phone_id = ? and user_id = ? and state = 'live'")
      .bind(live.session.id, userId).first<{ stopping_at: number | null }>();
    // Reconcile a stale uncertain `stopping_at` marker (> 30s old, e.g. from a transient stop 5xx) via provider read.
    if (stillLive && stillLive.stopping_at != null && now - stillLive.stopping_at >= 30_000) {
      const confirmed = await readPhone(env, userId, live.session.id, live.where).catch(() => null);
      if (confirmed && LIVE_STATES.has(confirmed.session.state) && confirmed.session.state !== "stopping") {
        await env.DB.prepare("update cloud_phones set stopping_at = null where phone_id = ? and stopping_at = ?")
          .bind(live.session.id, stillLive.stopping_at).run();
        claim = await tryClaimExtend();
      } else if (confirmed && !LIVE_STATES.has(confirmed.session.state) && confirmed.session.state !== "stopping") {
        await savePhone(env, userId, confirmed.session, now);
      }
    }
    if ((claim.meta?.changes ?? 0) !== 1) {
      const recheck = await env.DB.prepare("select stopping_at from cloud_phones where phone_id = ? and user_id = ? and state = 'live'")
        .bind(live.session.id, userId).first<{ stopping_at: number | null }>();
      return recheck && recheck.stopping_at == null
        ? fail("phone_extending", "This DAEX Cloud iPhone is already being extended. Try again in a moment.", 409)
        : fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
    }
  }
  try {
    const [[rowRes, genRes, liveRowsRes, openBuildsRes], accessResult] = await Promise.all([
      env.DB.batch([
        env.DB.prepare(`
          select state, created_at, stop_at, max_end_at, stopping_at,
                 coalesce(extend_version, 0) as extend_version,
                 pending_extend_minutes, pending_extend_key, pending_extend_base_max,
                 pending_extend_target_max, pending_extend_target_stop
          from cloud_phones where phone_id = ? and user_id = ?
        `).bind(live.session.id, userId),
        env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?")
          .bind(userId),
        env.DB.prepare("select phone_id, provider, rate_milli, created_at from cloud_phones where user_id = ? and state = 'live' order by created_at asc, phone_id asc")
          .bind(userId),
        openBuildsRead(env.DB, userId),
      ]),
      phoneAccess(env, userId),
    ]);
    type ExtendPhoneRow = {
      state: string;
      created_at: number;
      stop_at: number | null;
      max_end_at: number | null;
      stopping_at: number | null;
      extend_version: number;
      pending_extend_minutes: number | null;
      pending_extend_key: string | null;
      pending_extend_base_max: number | null;
      pending_extend_target_max: number | null;
      pending_extend_target_stop: number | null;
    };
    const phoneRow = rowRes?.results?.[0] as ExtendPhoneRow | undefined;
    if (!phoneRow || phoneRow.state !== "live" || phoneRow.stopping_at != null) {
      return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
    }
    const hasUnexpiredPendingReplay = Boolean(
      phoneRow.pending_extend_key
      && phoneRow.pending_extend_minutes != null
      && phoneRow.pending_extend_minutes > 0
      && phoneRow.pending_extend_target_stop != null
      && now < phoneRow.pending_extend_target_stop,
    );
    if (phoneRow.stop_at != null && now >= phoneRow.stop_at && !hasUnexpiredPendingReplay) {
      return fail("phone_not_running", "Your DAEX Cloud iPhone reached its session time limit and has stopped.", 409);
    }
    // Never let background auto-extension widen a session whose initial deadline was capped below the standard session length.
    if (isAutoExtend && phoneRow.max_end_at != null && phoneRow.max_end_at < phoneRow.created_at + CLOUD_PHONE_MAX_MINUTES * 60_000) {
      return fail("phone_at_longest", "This spend-capped DAEX Cloud iPhone session cannot auto-extend.", 409);
    }
    const snapshotGen = Number((genRes?.results?.[0] as { gen?: number } | undefined)?.gen ?? 0);
    const liveRows = (liveRowsRes?.results ?? []) as Array<{ phone_id: string; provider: string | null; rate_milli: number | null; created_at: number }>;

    // Reject extensions for any excess slot when `maxPhones` was lowered.
    const slotOrderIndex = liveRows.findIndex((r) => r.phone_id === live.session.id);
    if (slotOrderIndex >= accessResult.maxPhones) {
      return fail("phone_limit_reached", "This cloud iPhone exceeds your account's concurrent phone limit and cannot be extended. Stop excess phones first.", 409);
    }

    const liveRates = liveRows.length ? liveRows.map((row) => row.rate_milli) : [context.startRateMilli];
    const perPhoneAllowed = sharedAllowedMinutes(context.account, context.liveUsedMilli + buildHoldMilli((openBuildsRes?.results ?? []) as PhoneBuildRow[], now), liveRates);
    const extraOn = extraActiveForLimits(context.account);
    if (perPhoneAllowed <= 0) {
      const refusal = startRefusal(context);
      return fail(refusal?.code ?? "phone_credits_out", refusal?.message ?? "Your DAEX Cloud credits are used up, so the iPhone can't be extended.", 402);
    }

    const absoluteMax = phoneRow.created_at + CLOUD_PHONE_EXTENDED_MAX_MINUTES * 60_000;
    const creditCeilingAt = extraOn ? absoluteMax : now + perPhoneAllowed * 60_000;
    const effectiveCeilingAt = Math.min(absoluteMax, creditCeilingAt);
    const currentMax = phoneHardMaxAt(phoneRow.created_at, phoneRow.max_end_at);
    const currentEffectiveEnd = Math.min(currentMax, phoneRow.stop_at ?? currentMax);
    const baselineEnd = Math.max(now, currentEffectiveEnd);

    const providerServer = PHONE_PROVIDERS[live.where.provider];
    let providerExtendMinutes: number;
    let idempotencyKey: string | null = null;
    let nextMaxEndAt: number;
    let nextStopAt: number;

    // Serialize spend-capped extensions under the account-wide `phone_start_claim` BEFORE committing
    // `pending_extend_target_stop` so concurrent extensions on different slots or machines cannot double-spend
    // the remaining daily budget, releasing the account claim before any external provider call.
    const reservePendingExtend = async (): Promise<Response | null> => {
      if (dailyCapMinutes !== null) {
        const startOfUtcDayMs = Date.UTC(
          new Date(now).getUTCFullYear(),
          new Date(now).getUTCMonth(),
          new Date(now).getUTCDate(),
        );
        const [todayRowsRes, reservationsRes, todayBuildsRes] = await env.DB.batch([
          env.DB.prepare("select * from cloud_phones where user_id = ? and (created_at >= ? or ended_at >= ? or state = 'live')")
            .bind(userId, startOfUtcDayMs, startOfUtcDayMs),
          env.DB.prepare("select slot, requested_minutes from cloud_phone_start_reservations where user_id = ? and deleted_tombstone = 0 and updated_at > ?")
            .bind(userId, now - UNSURE_START_MS),
          simulatorBuildsRead(env.DB, userId, startOfUtcDayMs - 3 * 60 * 60_000),
        ]);
        const freshToday = usageTodayUtcOf(
          [...(todayRowsRes?.results ?? []) as PhoneRow[], ...((todayBuildsRes?.results ?? []) as PhoneBuildRow[]).map((row) => buildAsPhone(row, now))],
          now,
          (reservationsRes?.results ?? []) as Array<Pick<StartReservationRow, "slot" | "requested_minutes">>,
          slot,
        );
        if (hasUnexpiredPendingReplay) {
          if (freshToday.committedSeconds > dailyCapMinutes * 60) {
            return fail("spend_cap_reached", `Extending would exceed today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day).`, 402);
          }
          return null;
        }
        const addedSeconds = Math.max(
          Math.round(requestedMinutes) * 60,
          Math.max(0, Math.ceil((nextStopAt - baselineEnd) / 1000)),
        );
        const uncommittedSeconds = Math.max(0, dailyCapMinutes * 60 - freshToday.committedSeconds);
        if (uncommittedSeconds < 60 || addedSeconds > uncommittedSeconds) {
          return fail("spend_cap_reached", `Extending would exceed today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day).`, 402);
        }
      }
      if (!hasUnexpiredPendingReplay && providerServer.extend && providerExtendMinutes > 0 && idempotencyKey) {
        const pendingSaved = await env.DB.prepare(`
          update cloud_phones
          set pending_extend_minutes = ?, pending_extend_key = ?, pending_extend_base_max = ?,
              pending_extend_target_max = ?, pending_extend_target_stop = ?
          where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
            and extend_claim = ? and coalesce(extend_version, 0) = ?
        `).bind(
          providerExtendMinutes, idempotencyKey, currentMax, nextMaxEndAt, nextStopAt,
          live.session.id, userId, now, phoneRow.extend_version,
        ).run();
        if ((pendingSaved.meta?.changes ?? 0) !== 1) {
          return fail("phone_not_running", "Your DAEX Cloud iPhone stopped while being extended.", 409);
        }
      } else if (dailyCapMinutes !== null && !hasUnexpiredPendingReplay) {
        // Reserve the added daily budget in D1 immediately under `phone_start_claim` for local-only (Revyl) extensions
        // so another slot's start/extend sees it before `commitRes` finishes.
        const budgetReserved = await env.DB.prepare(`
          update cloud_phones
          set pending_extend_target_stop = ?
          where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
            and extend_claim = ? and coalesce(extend_version, 0) = ?
        `).bind(nextStopAt, live.session.id, userId, now, phoneRow.extend_version).run();
        if ((budgetReserved.meta?.changes ?? 0) !== 1) {
          return fail("phone_not_running", "Your DAEX Cloud iPhone stopped while being extended.", 409);
        }
      }
      return null;
    };

    if (phoneRow.pending_extend_key && phoneRow.pending_extend_minutes != null && phoneRow.pending_extend_minutes > 0) {
      // An earlier extension had an uncertain provider outcome: resolve THAT exact immutable mutation
      // (same idempotency key and same provider minutes) before accepting any new mutation (#7).
      idempotencyKey = phoneRow.pending_extend_key;
      providerExtendMinutes = phoneRow.pending_extend_minutes;
      nextMaxEndAt = Math.min(absoluteMax, phoneRow.pending_extend_target_max ?? Math.max(currentMax, (phoneRow.pending_extend_base_max ?? currentMax) + providerExtendMinutes * 60_000));
      nextStopAt = Math.min(phoneRow.pending_extend_target_stop ?? nextMaxEndAt, effectiveCeilingAt);
    } else {
      if (now >= absoluteMax || currentEffectiveEnd >= absoluteMax) {
        return fail("phone_at_longest", "This DAEX Cloud iPhone has reached its 8-hour maximum session length.", 409);
      }

      // Incremental headroom strictly beyond the current effective deadline so we never promise unusable time.
      const headroomMinutes = Math.floor((effectiveCeilingAt - baselineEnd) / 60_000);
      if (headroomMinutes <= 0) {
        if (!extraOn && creditCeilingAt <= baselineEnd + 60_000) {
          const refusal = startRefusal(context);
          return fail(refusal?.code ?? "phone_credits_out", refusal?.message ?? "Your remaining DAEX Cloud credits don't cover extending this iPhone further.", 402);
        }
        return fail("phone_at_longest", "This DAEX Cloud iPhone has reached its maximum session length.", 409);
      }

      const extendMinutes = Math.min(Math.round(requestedMinutes), headroomMinutes);
      const targetEndAt = Math.min(effectiveCeilingAt, baselineEnd + extendMinutes * 60_000);
      providerExtendMinutes = Math.max(0, Math.ceil((targetEndAt - Math.max(now, currentMax)) / 60_000));
      nextMaxEndAt = Math.min(absoluteMax, Math.max(currentMax, targetEndAt));
      // Keep effective deadline bounded by `targetEndAt`: NEVER jump `stop_at` up to `currentMax` (#8)!
      nextStopAt = Math.min(targetEndAt, effectiveCeilingAt);

      if (providerServer.extend && providerExtendMinutes > 0) {
        idempotencyKey = `ade-phone-extend-${userId}-${live.session.id}-v${phoneRow.extend_version}-${crypto.randomUUID()}`;
      }
    }

    if (dailyCapMinutes !== null) {
      const accountClaim = await env.DB.prepare(
        "update cloud_accounts set phone_start_claim = ? where user_id = ? and deleted_at is null and (phone_start_claim is null or phone_start_claim < ?)",
      ).bind(now, userId, now - PHONE_START_CLAIM_MS).run();
      if ((accountClaim.meta?.changes ?? 0) !== 1) {
        return fail("phone_extending", "Your DAEX Cloud iPhone is busy updating its session budget. Try again in a moment.", 409);
      }
      try {
        const refused = await reservePendingExtend();
        if (refused) return refused;
      } finally {
        await env.DB.prepare("update cloud_accounts set phone_start_claim = null where user_id = ? and phone_start_claim = ?")
          .bind(userId, now).run();
      }
    } else {
      const refused = await reservePendingExtend();
      if (refused) return refused;
    }

    if (providerServer.extend && providerExtendMinutes > 0 && idempotencyKey) {
      const extended = await providerServer.extend(env, userId, live.session.id, providerExtendMinutes, idempotencyKey);
      if (!extended.ok) {
        // Clear pending mutation ONLY on definite 4xx refusal; keep it persisted on uncertain 5xx/timeout (#7)!
        const definiteRefusal = extended.atLongest || (extended.status >= 400 && extended.status < 500 && extended.status !== 408 && extended.status !== 429);
        if (definiteRefusal) {
          await env.DB.prepare(`
            update cloud_phones
            set pending_extend_minutes = null, pending_extend_key = null, pending_extend_base_max = null,
                pending_extend_target_max = null, pending_extend_target_stop = null
            where phone_id = ? and user_id = ? and extend_claim = ?
          `).bind(live.session.id, userId, now).run();
        }
        if (extended.atLongest) {
          return fail("phone_at_longest", "This DAEX Cloud iPhone has reached its 8-hour maximum session length.", 409);
        }
        reportCloudFailure("cloud.phone_extend_failed", { userId, phoneId: live.session.id, status: extended.status, code: extended.code }, "cloud-phone");
        return fail("phone_unavailable", "The DAEX Cloud iPhone couldn't be extended right now. Try again in a moment.", extended.status >= 500 ? 502 : 400);
      }
      if (extended.session) await savePhone(env, userId, extended.session, now, { slot });
    }

    // A build claimed meanwhile may have held this phone to its part of the daily cap (`claimBuild`): that end stays.
    const [commitRes] = await env.DB.batch([
      env.DB.prepare(`
        update cloud_phones
        set max_end_at = ?,
            requested_stop_at = case
              when exists (select 1 from cloud_accounts where user_id = ? and coalesce(phone_allowance_gen, 0) = ?)
                or not exists (select 1 from cloud_phone_builds where user_id = ? and ended_at is null and credits = 1)
                then ?
              else min(coalesce(requested_stop_at, ?), ?)
            end,
            stop_at = case
              when exists (select 1 from cloud_accounts where user_id = ? and coalesce(phone_allowance_gen, 0) = ?)
                then ?
              else min(coalesce(stop_at, ?), ?)
            end,
            extend_version = coalesce(extend_version, 0) + 1,
            pending_extend_minutes = null,
            pending_extend_key = null,
            pending_extend_base_max = null,
            pending_extend_target_max = null,
            pending_extend_target_stop = null,
            updated_at = ?
        where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
          and extend_claim = ? and coalesce(extend_version, 0) = ?
      `).bind(nextMaxEndAt, userId, snapshotGen, userId, nextStopAt, nextStopAt, nextStopAt, userId, snapshotGen, nextStopAt, nextStopAt, nextStopAt, now, live.session.id, userId, now, phoneRow.extend_version),
      env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ?").bind(userId),
    ]);
    if ((commitRes?.meta?.changes ?? 0) !== 1) {
      return fail("phone_not_running", "Your DAEX Cloud iPhone stopped while being extended.", 409);
    }

    // If a concurrent slot started/changed while we extended, reconcile immediately, preserve the requested
    // effective ceiling (`nextStopAt`) so reconciliation cannot jump to the full provider ceiling (#8), and report true time.
    const postGenRow = await env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?")
      .bind(userId).first<{ gen: number }>();
    let effectiveEndAt = nextStopAt;
    if (Number(postGenRow?.gen ?? 0) !== snapshotGen + 1) {
      await enforcePhoneAllowance(env, userId, now);
      await env.DB.prepare(`
        update cloud_phones set stop_at = min(coalesce(stop_at, ?), ?)
        where phone_id = ? and user_id = ? and state = 'live' and (stop_at is null or stop_at > ?)
      `).bind(nextStopAt, nextStopAt, live.session.id, userId, nextStopAt).run();
      const refreshed = await env.DB.prepare("select state, stop_at, max_end_at from cloud_phones where phone_id = ?")
        .bind(live.session.id).first<{ state: string; stop_at: number | null; max_end_at: number | null }>();
      if (refreshed?.state !== "live") {
        return fail("phone_not_running", "Your DAEX Cloud iPhone stopped while being extended.", 409);
      }
      const refreshedMax = phoneHardMaxAt(phoneRow.created_at, refreshed.max_end_at);
      effectiveEndAt = Math.min(nextStopAt, refreshedMax, refreshed.stop_at ?? refreshedMax);
    }
    const reportedExtendedMinutes = Math.max(0, Math.floor((effectiveEndAt - baselineEnd) / 60_000));
    logCloud("cloud.phone_extended", { userId, phoneId: live.session.id, provider: live.where.provider, extendedMinutes: reportedExtendedMinutes, slot });
    return json({ ok: true, phoneId: live.session.id, extendedMinutes: reportedExtendedMinutes, maxEndAt: effectiveEndAt } satisfies CloudPhoneExtendResponse);
  } finally {
    await env.DB.prepare(`
      update cloud_phones
      set extend_claim = null,
          pending_extend_target_stop = case when pending_extend_key is null then null else pending_extend_target_stop end
      where phone_id = ? and extend_claim = ?
    `).bind(live.session.id, now).run();
  }
}

/** A refusal's `error.code` (logs, PostHog). */
const refusalCode = async (answer: Response): Promise<string> =>
  (await answer.clone().json().catch(() => null) as { error?: { code?: string } } | null)?.error?.code ?? "refused";

/** Serialize phone and runner admission across workers through the durable reservation write. */
async function claimPhoneStart(env: CloudEnv, userId: string, now: number): Promise<boolean> {
  const claimed = await env.DB.prepare("update cloud_accounts set phone_start_claim = ?1 where user_id = ?2 and deleted_at is null and not exists (select 1 from account_erasures where user_id = ?2) and (phone_start_claim is null or phone_start_claim < ?3)")
    .bind(now, userId, now - PHONE_START_CLAIM_MS).run();
  return claimed.meta.changes === 1;
}

async function releasePhoneStart(env: CloudEnv, userId: string, now: number): Promise<void> {
  await env.DB.prepare("update cloud_accounts set phone_start_claim = null where user_id = ? and phone_start_claim = ?").bind(userId, now).run();
}

/** Where a new phone may start: the plan's order, then what the start needs (`routeForNeeds`). */
function routeOfStart(
  env: CloudEnv, picked: CloudPhoneProvider | null, free: boolean, drives: (provider: CloudPhoneProvider) => boolean,
  wanted: { needs: readonly CloudPhoneAbility[]; device?: CloudPhoneDevice; strict?: boolean } = { needs: [] },
): PhoneRoute | Response {
  const route = routeOf(env, { picked, free }, drives);
  return route instanceof Response ? route : routeForNeeds(env, route, { ...wanted, free, drives });
}

/**
 * `POST /cloud/phone` `{ device?, attach?, providers?, needs?, builds?, missing?, slot?, strictProvider? }`:
 * starts the account's phone in `slot` (default `"default"`) or answers its live one.
 */
async function startPhone(
  request: Request,
  body: Record<string, unknown>,
  env: CloudEnv,
  userId: string,
  now: number,
  context: PhoneContext,
  picked: CloudPhoneProvider | null,
  maxPhones: number,
  waitUntil?: CloudWaitUntil,
): Promise<Response> {
  if (await isCloudBlocked(env, userId)) return accountBlocked();
  const plan = planIdOf(context.account);
  const slot = context.slot;
  const strict = body.strictProvider === true;
  if (slot !== CLOUD_PHONE_DEFAULT_SLOT && maxPhones <= 1) {
    return fail(
      "phone_limit_reached",
      "Named phone slots (--slot) are only available on accounts that allow more than one DAEX Cloud iPhone at a time. This account allows 1 phone; omit --slot to use the default phone.",
      403,
    );
  }
  let requestedMaxMinutes = CLOUD_PHONE_MAX_MINUTES;
  if (body.maxMinutes !== undefined) {
    if (typeof body.maxMinutes !== "number" || !Number.isInteger(body.maxMinutes) || body.maxMinutes < 1 || body.maxMinutes > CLOUD_PHONE_MAX_MINUTES) {
      return fail("bad_request", `maxMinutes must be a whole number from 1 to ${CLOUD_PHONE_MAX_MINUTES}.`, 400);
    }
    requestedMaxMinutes = body.maxMinutes;
  }
  let dailyCapMinutes: number | null = null;
  if (body.dailyCapMinutes !== undefined) {
    if (typeof body.dailyCapMinutes !== "number" || !Number.isInteger(body.dailyCapMinutes) || body.dailyCapMinutes < 1 || body.dailyCapMinutes > 24 * 60) {
      return fail("bad_request", "dailyCapMinutes must be a whole number from 1 to 1440.", 400);
    }
    dailyCapMinutes = body.dailyCapMinutes;
  }
  let appPackage: string | undefined;
  if (body.appPackage !== undefined) {
    if (typeof body.appPackage !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(body.appPackage.trim())) {
      return fail("bad_request", "appPackage must be a valid iOS bundle identifier.", 400);
    }
    appPackage = body.appPackage.trim();
  }
  let buildVersion: string | undefined;
  if (body.buildVersion !== undefined) {
    if (typeof body.buildVersion !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.buildVersion.trim())) {
      return fail("bad_request", "buildVersion must be a valid build version UUID.", 400);
    }
    buildVersion = body.buildVersion.trim();
  }
  let initialLocale: string | undefined;
  const rawLocale = body.initialLocale ?? body.initial_locale;
  if (rawLocale !== undefined) {
    if (typeof rawLocale !== "string" || !/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/.test(rawLocale.trim())) {
      return fail("bad_request", "initialLocale must be a valid locale identifier (e.g. en_US or ja-JP).", 400);
    }
    initialLocale = rawLocale.trim();
  }
  // An app to put on the phone, by its identity alone: the server finds the link (`phoneArtifacts.ts`).
  const artifact = body.artifact === undefined ? null : parseArtifact(body.artifact);
  if (artifact instanceof Response) return artifact;
  if (artifact?.kind === "simulator") buildVersion ??= artifact.versionId;
  let device = readDevice(body.device);
  if (device === null) return fail("bad_request", `device is one of ${CLOUD_PHONE_DEVICES.join(", ")}.`, 400);
  const needs = cloudPhoneAbilitiesOf(body.needs);
  // A brain from before Revyl took launch values (no `launchValues`) refuses them on a Revyl phone itself, after the
  // phone started: for a start that needs them it can't drive Revyl, so it is told to update before any phone starts.
  const drivesAny = clientDrives(body.providers);
  const drives = needs.includes("launchEnv") && body.launchValues !== true
    ? (provider: CloudPhoneProvider) => provider !== "revyl" && drivesAny(provider)
    : drivesAny;
  // An app that is built already needs no phone that can build it.
  const builds = artifact ? [] : cloudPhoneBuildNeedsOf(body.builds);
  // `missing` (an older brain's report that NoMac lacked the Metal toolchain) is read no more: NoMac has it.
  const free = routesAsFree(context.account);
  const gapped = buildGaps(builds);
  // A phone from an earlier period ran under that period's terms: it ends, and a new one starts on this period's.
  // Not for `attach` (Keep on): the allowance check ends that phone on its own schedule.
  if (context.live && startedBeforePeriod(context) && body.attach !== true) {
    // A stop the provider refused leaves that phone running: no second one beside it.
    if (!(await stopPhone(env, userId, context.live.session.id, now, "period_changed"))) {
      return fail("phone_unavailable", "Your DAEX Cloud iPhone from last period couldn't be stopped yet. Try again in a moment.", 503);
    }
    // The new phone is held to what reaches the account now, not to the stopped one's billing.
    const fresh = await phoneContext(env, userId, now, { slot });
    if (fresh instanceof Response) return fresh;
    context = { ...fresh, live: null };
  }
  let session = context.live?.session ?? null;
  let reused = Boolean(session);
  let provider: CloudPhoneProvider = context.live?.where.provider ?? "nomac";
  // `attach`: a token for the live phone only (a brain keeping it on); never a start. A client that can't
  // drive the live phone's provider (an old brain, a Revyl phone) is told it isn't running.
  // A live phone whose provider can't answer just now may still run: never told as off.
  if (body.attach === true && !session && context.liveRowId) return fail("phone_unavailable", "Your DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 503);
  if (body.attach === true && (!session || !drives(provider))) return fail("phone_not_running", "Your DAEX Cloud iPhone isn't running.", 409);
  // A plain start from that client, with such a phone live: it can't drive what it would get (an empty token).
  if (session && !drives(provider)) {
    return fail("phone_needs_update", "Your DAEX Cloud iPhone is running somewhere this version of DAEX can't drive. Update DAEX, or stop the phone first.", 409);
  }
  // A running phone keeps its provider: one that can't do what this start needs is never swapped quietly.
  const lacked = session && body.attach !== true ? cloudPhoneLacks(provider, needs) : [];
  if (lacked.length) {
    // Whether a new phone could: said now, not after a stop.
    const next = routeOfStart(env, picked, free, drives, { needs, strict });
    if (next instanceof Response) return next;
    if (!next.order.length) return phoneBusy();
    return fail("phone_lacks", `Your running DAEX Cloud iPhone can't ${abilityWords(lacked)}. Stop it (daex apple stop), then run the command again: a new one that can starts.`, 409);
  }
  if (session && device && session.device && session.device !== device) {
    return fail("phone_running", `Your DAEX Cloud iPhone is already running as ${session.device}. Stop it first (daex apple stop) to start an ${device}.`, 409);
  }
  // The live phone's provider can't build what this start needs (a tester's strict pick stays theirs): swapped for one that
  // can, but only once a start may go there; a refusal leaves the live phone as it is and burns no unverified quota.
  const swapping = session && body.attach !== true && builds.length && gapped.has(provider) && (!picked || !strict);
  let unverifiedChecked = false;
  let install: CloudPhoneStart["artifact"];
  let claimHeld = false;
  const startingElsewhere = (): Response => fail("phone_starting", "Your DAEX Cloud iPhone is starting. Try again in a moment.", 409);
  try {
    if (session && swapping) {
      const refused = (answer: Response, reason: string): Response => {
        logCloud("cloud.phone_start_refused", { userId, code: reason, builds, provider });
        captureCloudPhone(env, waitUntil, userId, { step: "refused", plan, ...(isCompAccount(context.account) ? { comp: true } : {}), reason }, reason, now);
        return answer;
      };
      const held = await newPhoneRefusal(env, context, now, { freeCap: true, waitUntil });
      if (held) return refused(held.answer, held.reason);
      // The new phone is the same model as the one it replaces (a launch names none).
      const swapDevice = device ?? (isCloudPhoneDevice(session.device) ? session.device : undefined);
      const swap = routeOfStart(env, picked, free, drives, { needs, ...(swapDevice ? { device: swapDevice } : {}), strict });
      const usable = swap instanceof Response
        ? swap
        : routeForBuilds(env, swap, { builds, gapped, needs, ...(swapDevice ? { device: swapDevice } : {}), free, drives, strict });
      if (usable instanceof Response) return refused(usable, await refusalCode(usable));
      // Acquire the shared account start claim BEFORE destructive swap work (`stopPhone`) and hold it through
      // replacement admission so a concurrent build or start never causes us to lose a working phone.
      if (!(await claimPhoneStart(env, userId, now))) {
        return await deletionRecorded(env, userId) ? fail("not_found", ACCOUNT_DELETED_MESSAGE, 404) : startingElsewhere();
      }
      claimHeld = true;
      // Verify unsure-start / active-reservation holds, concurrency limits, and shared multi-slot credits BEFORE
      // burning unverified quota or stopping the live phone.
      const [heldRes, reservationsRes, liveRowsRes, openBuildsRes] = await env.DB.batch([
        env.DB.prepare("select phone_start_unsure, phone_start_unsure_at from cloud_accounts where user_id = ? and deleted_at is null").bind(userId),
        env.DB.prepare("select slot, provider, updated_at from cloud_phone_start_reservations where user_id = ? and deleted_tombstone = 0 and updated_at > ?").bind(userId, now - UNSURE_START_MS),
        env.DB.prepare("select slot, rate_milli from cloud_phones where user_id = ? and state = 'live'").bind(userId),
        openBuildsRead(env.DB, userId),
      ]);
      const heldAccount = (heldRes?.results?.[0] as Pick<AccountRow, "phone_start_unsure" | "phone_start_unsure_at"> | undefined) ?? null;
      if (!heldAccount) return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
      const activeReservations = (reservationsRes?.results ?? []) as Array<Pick<StartReservationRow, "slot" | "provider" | "updated_at">>;
      const liveRows = (liveRowsRes?.results ?? []) as Array<{ slot: string | null; rate_milli: number | null }>;
      const liveSlots = new Set(liveRows.map((row) => row.slot ?? CLOUD_PHONE_DEFAULT_SLOT));
      const slotReservation = activeReservations.find((r) => r.slot === slot) ?? null;
      const effectiveHeld = !heldAccount.phone_start_unsure && slotReservation && isCloudPhoneProvider(slotReservation.provider)
        ? { phone_start_unsure: encodeUnsureStart(slotReservation.provider, slot), phone_start_unsure_at: slotReservation.updated_at }
        : heldAccount;
      const heldRoute = heldToUnsureStart(usable, effectiveHeld, now, slot);
      if (heldRoute instanceof Response) return refused(heldRoute, "phone_start_unsure");
      if (!heldRoute.order.some((p) => cloudPhoneLacks(p, needs).length === 0)) {
        return refused(fail("phone_unavailable", "Your last DAEX Cloud iPhone start didn't finish answering, and that phone may still be coming up. Try again in a few minutes.", 503), "phone_start_unsure");
      }
      const unsure = unsureStartOf(effectiveHeld, now);
      const otherSlotReservation = activeReservations.find((r) => r.slot !== slot && !liveSlots.has(r.slot));
      if ((unsure && unsure.slot !== slot && !liveSlots.has(unsure.slot)) || otherSlotReservation) {
        return refused(fail("phone_unavailable", "Your last DAEX Cloud iPhone start didn't finish answering, and that phone may still be coming up. Try again in a few minutes.", 503), "phone_start_unsure");
      }
      const siblingRates: Array<number | null> = liveRows
        .filter((row) => (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot)
        .map((row) => row.rate_milli);
      if (siblingRates.length >= maxPhones) {
        return refused(
          fail("phone_limit_reached", `You already have ${siblingRates.length} cloud iPhone${siblingRates.length === 1 ? "" : "s"} running (limit ${maxPhones}). Stop one first (daex apple stop).`, 409),
          "phone_limit_reached",
        );
      }
      if (sharedAllowedMinutes(context.account, context.liveUsedMilli + buildHoldMilli((openBuildsRes?.results ?? []) as PhoneBuildRow[], now), [...siblingRates, context.startRateMilli]) <= 0) {
        return refused(
          fail("phone_credits_out", "Your remaining DAEX Cloud credits aren't enough to run another concurrent cloud iPhone right now.", 402, { minutes: minutesOf(context.usage) }),
          "phone_credits_out",
        );
      }
      if (dailyCapMinutes !== null) {
        const otherCommittedSeconds = Math.max(context.usageTodayUtc.seconds, context.usageTodayUtc.committedSeconds - context.usageTodayUtc.slotRemainingSeconds);
        if (dailyCapMinutes * 60 - otherCommittedSeconds < 60) {
          return refused(fail("spend_cap_reached", `Today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day) has been reached.`, 402), "spend_cap_reached");
        }
      }
      const network = await unverifiedLimit(env, request, context.account, "cloud_create", now, waitUntil);
      if (network.refusal) return network.refusal;
      unverifiedChecked = true;
      if (!(await stopPhone(env, userId, session.id, now, "build_tool"))) {
        return fail("phone_unavailable", "Your DAEX Cloud iPhone couldn't be swapped for one that can build this app yet. Try again in a moment.", 503);
      }
      logCloud("cloud.phone_build_swap", { userId, phoneId: session.id, from: provider, builds });
      device = swapDevice;
      const fresh = await phoneContext(env, userId, now, { slot });
      if (fresh instanceof Response) return fresh;
      context = { ...fresh, live: null };
      session = null;
      reused = false;
    }
    if (!session) {
      const refusal = await newPhoneRefusal(env, context, now, { freeCap: true, waitUntil });
      if (refusal) {
        logCloud("cloud.phone_start_refused", { userId, code: refusal.reason, left: context.usage.left, used: context.usage.used });
        captureCloudPhone(env, waitUntil, userId, { step: "refused", plan, ...(isCompAccount(context.account) ? { comp: true } : {}), reason: refusal.reason }, refusal.reason, now);
        return refusal.answer;
      }
      if (!unverifiedChecked) {
        const network = await unverifiedLimit(env, request, context.account, "cloud_create", now, waitUntil);
        if (network.refusal) return network.refusal;
      }
      // A live phone in this slot whose provider couldn't answer for now may still be running: ask again, or stop it.
      if (context.liveRowId) {
        logCloud("cloud.phone_start_refused", { userId, code: "phone_unreadable", phoneId: context.liveRowId });
        return fail("phone_unavailable", "Your DAEX Cloud iPhone isn't answering right now. Try again in a moment, or stop it first.", 503);
      }
      // Before any phone starts: an app that isn't this account's, or has no link, starts none.
      const app = artifact ? await resolveArtifact(env, userId, artifact, new URL(request.url).origin, now) : null;
      if (app instanceof Response) return app;
      if (app?.bundleId) appPackage ??= app.bundleId;
      // One start per account at a time, across providers and machines: enforces `count(live) < max_phones` atomically
      // and fences starts against account deletion, recorded or run.
      if (!claimHeld) {
        if (!(await claimPhoneStart(env, userId, now))) {
          return await deletionRecorded(env, userId) ? fail("not_found", ACCOUNT_DELETED_MESSAGE, 404) : startingElsewhere();
        }
        claimHeld = true;
      }
      let begun: Awaited<ReturnType<typeof startOnRoute>>;
      let priorLiveCount = 0;
      let minutes = Math.min(requestedMaxMinutes, allowedMinutes(context.usage));
      const planned = routeOfStart(env, picked, free, drives, { needs, ...(device ? { device } : {}), strict });
      if (planned instanceof Response) {
        const code = await refusalCode(planned);
        logCloud("cloud.phone_start_refused", { userId, code, ...(needs.length ? { needs } : {}), ...(device ? { device } : {}) });
        captureCloudPhone(env, waitUntil, userId, { step: "refused", plan, ...(isCompAccount(context.account) ? { comp: true } : {}), reason: code }, code, now);
        return planned;
      }
      // A project's build tool one provider lacks: the route goes where it builds, or the person is told why not.
      const routed = routeForBuilds(env, planned, { builds, gapped, needs, ...(device ? { device } : {}), free, drives, strict });
      if (routed instanceof Response) {
        const code = await refusalCode(routed);
        logCloud("cloud.phone_start_refused", { userId, code, builds });
        captureCloudPhone(env, waitUntil, userId, { step: "refused", plan, ...(isCompAccount(context.account) ? { comp: true } : {}), reason: code }, code, now);
        return routed;
      }
      const startOfUtcDayMs = Date.UTC(
        new Date(now).getUTCFullYear(),
        new Date(now).getUTCMonth(),
        new Date(now).getUTCDate(),
      );
      // Read unsure-start state, durable start reservations, any racing live phone in this slot, live phones' slots/rates,
      // and today's UTC usage rows atomically after claiming `phone_start_claim` (serializing across all machines).
      const [heldRes, slotLiveRes, liveRowsRes, reservationsRes, todayRowsRes, buildsRes] = await env.DB.batch([
        env.DB.prepare("select phone_start_unsure, phone_start_unsure_at from cloud_accounts where user_id = ? and deleted_at is null").bind(userId),
        env.DB.prepare("select 1 from cloud_phones where user_id = ? and slot = ? and state = 'live' limit 1").bind(userId, slot),
        env.DB.prepare("select slot, rate_milli from cloud_phones where user_id = ? and state = 'live'").bind(userId),
        env.DB.prepare("select * from cloud_phone_start_reservations where user_id = ? and deleted_tombstone = 0").bind(userId),
        env.DB.prepare("select * from cloud_phones where user_id = ? and (created_at >= ? or ended_at >= ? or state = 'live')").bind(userId, startOfUtcDayMs, startOfUtcDayMs),
        simulatorBuildsRead(env.DB, userId, startOfUtcDayMs - 3 * 60 * 60_000),
      ]);
      const buildsNow = (buildsRes?.results ?? []) as PhoneBuildRow[];
      const held = (heldRes?.results?.[0] as Pick<AccountRow, "phone_start_unsure" | "phone_start_unsure_at"> | undefined) ?? null;
      if (!held) return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
      const allReservations = (reservationsRes?.results ?? []) as StartReservationRow[];
      const activeReservations = allReservations.filter((r) => r.updated_at > now - UNSURE_START_MS);
      const slotReservation = activeReservations.find((r) => r.slot === slot) ?? null;
      const effectiveHeld = !held.phone_start_unsure && slotReservation && isCloudPhoneProvider(slotReservation.provider)
        ? { phone_start_unsure: encodeUnsureStart(slotReservation.provider, slot), phone_start_unsure_at: slotReservation.updated_at }
        : held;
      const route = heldToUnsureStart(routed, effectiveHeld, now, slot);
      if (route instanceof Response) {
        logCloud("cloud.phone_start_refused", { userId, code: "phone_start_unsure", provider: effectiveHeld.phone_start_unsure ?? null });
        return route;
      }
      // The route holds only providers that do all the needs (`routeForNeeds`); a held route (a lost start's
      // provider) may not: no billed phone starts that can't do what was asked.
      route.order = route.order.filter((provider) => cloudPhoneLacks(provider, needs).length === 0);
      if (!route.order.length) {
        logCloud("cloud.phone_start_refused", { userId, code: "phone_start_unsure", needs });
        return fail("phone_unavailable", "Your last DAEX Cloud iPhone start didn't finish answering, and that phone may still be coming up. Try again in a few minutes.", 503);
      }
      // A start in this slot that finished between this request's read and its claim: its phone is the answer next time.
      if (slotLiveRes?.results?.[0]) return startingElsewhere();
      const activeLiveRows = (liveRowsRes?.results ?? []) as Array<{ slot: string | null; rate_milli: number | null }>;
      priorLiveCount = activeLiveRows.length;
      const unsure = unsureStartOf(effectiveHeld, now);
      // Recover or wait out any uncertain start or active reservation on another slot before starting a new slot.
      const otherSlotReservation = activeReservations.find((r) => r.slot !== slot && !activeLiveRows.some((row) => (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) === r.slot));
      if ((unsure && unsure.slot !== slot && !activeLiveRows.some((row) => (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) === unsure.slot)) || otherSlotReservation) {
        logCloud("cloud.phone_start_refused", { userId, code: "phone_start_unsure", provider: unsure?.provider ?? otherSlotReservation?.provider ?? null, slot: unsure?.slot ?? otherSlotReservation?.slot ?? null });
        return fail("phone_unavailable", "Your last DAEX Cloud iPhone start didn't finish answering, and that phone may still be coming up. Try again in a few minutes.", 503);
      }
      if (priorLiveCount >= maxPhones) {
        logCloud("cloud.phone_start_refused", { userId, code: "phone_limit_reached", liveCount: priorLiveCount, maxPhones });
        return fail("phone_limit_reached", `You already have ${priorLiveCount} cloud iPhone${priorLiveCount === 1 ? "" : "s"} running (limit ${maxPhones}). Stop one first (daex apple stop).`, 409);
      }
      // Divide remaining allowed minutes safely using exact per-phone rates across all concurrent live phones.
      const combinedRates: Array<number | null> = [...activeLiveRows.map((row) => row.rate_milli), context.startRateMilli];
      // An open build keeps the credits it was granted: a phone that comes up beside it shares what is left.
      const dividedAllowed = sharedAllowedMinutes(context.account, context.liveUsedMilli + buildHoldMilli(buildsNow, now), combinedRates);
      if (dividedAllowed <= 0) {
        return fail("phone_credits_out", "Your remaining DAEX Cloud credits aren't enough to run another concurrent cloud iPhone right now.", 402, { minutes: minutesOf(context.usage) });
      }
      minutes = Math.min(requestedMaxMinutes, dividedAllowed);
      // Authoritative account-wide daily spend-cap check inside the serialized `phone_start_claim` critical section
      // so concurrent starts from multiple machines can never exceed a synced daily cap.
      // Exclude THIS slot's own pending reservation so retrying an uncertain start recovers cleanly instead of self-blocking.
      if (dailyCapMinutes !== null) {
        const otherSlotReservations = activeReservations.filter((r) => r.slot !== slot);
        const freshToday = usageTodayUtcOf([...(todayRowsRes?.results ?? []) as PhoneRow[], ...buildsNow.map((row) => buildAsPhone(row, now))], now, otherSlotReservations, slot);
        const otherCommittedSeconds = Math.max(freshToday.seconds, freshToday.committedSeconds - freshToday.slotRemainingSeconds);
        const remainingDailySeconds = Math.max(0, dailyCapMinutes * 60 - otherCommittedSeconds);
        if (remainingDailySeconds < 60) {
          logCloud("cloud.phone_start_refused", { userId, code: "spend_cap_reached", dailyCapMinutes, committedSeconds: otherCommittedSeconds, slot });
          return fail("spend_cap_reached", `Today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day) has been reached.`, 402);
        }
        minutes = Math.min(minutes, Math.floor(remainingDailySeconds / 60));
      }
      // Record NoMac-eligible slots durably before calling the provider, conditioned on a live account,
      // without ever deleting an existing journal row if the account was deleted concurrently (#1).
      if (route.order.includes("nomac") && context.label && (slot !== CLOUD_PHONE_DEFAULT_SLOT || isHashedPhoneLabel(context.label))) {
        const [, liveCheck] = await env.DB.batch([
          env.DB.prepare(`
            insert into cloud_phone_slots (user_id, slot, created_at, nomac_label)
            select ?, ?, ?, ?
            where exists (select 1 from cloud_accounts where user_id = ? and deleted_at is null)
            on conflict(user_id, slot) do update set nomac_label = coalesce(excluded.nomac_label, cloud_phone_slots.nomac_label)
          `).bind(userId, slot, now, context.label, userId),
          env.DB.prepare("select 1 as ok from cloud_accounts where user_id = ? and deleted_at is null").bind(userId),
        ]);
        if (!liveCheck?.results?.[0]) {
          return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
        }
      }
      begun = await startOnRoute(
        env,
        route,
        userId,
        {
          userId,
          label: context.label,
          slot,
          device,
          minutes,
          lastPhoneId: context.lastPhoneId,
          now,
          rateMilli: context.startRateMilli,
          ...(appPackage ? { appPackage } : {}),
          ...(buildVersion ? { buildVersion } : {}),
          ...(initialLocale ? { initialLocale } : {}),
          ...(app ? { app } : {}),
        },
        { priorUnsure: unsure, existingReservation: slotReservation },
      );
      if (begun instanceof Response) {
        // If the account was deleted while an uncertain NoMac/Revyl start was in flight, retain durable
        // cleanup obligations (`retain_until` + reservation tombstone) so a premature 404 cannot drop them (#1).
        if (!definitelyRefused(begun)) {
          const stillLive = await env.DB.prepare("select 1 from cloud_accounts where user_id = ? and deleted_at is null").bind(userId).first();
          if (!stillLive) {
            const retainUntil = now + UNSURE_START_MS;
            if (route.order.includes("nomac") && context.label && env.NOMAC_API_KEY?.trim()) {
              await forgetNomacLabelDetailed(env, context.label).catch(() => "failed" as const);
            }
            // Always retain NoMac label cleanup through `retainUntil` on uncertain starts even if early delete returned 204 (#1).
            const keepLabelDelete = Boolean(route.order.includes("nomac") && context.label);
            await env.DB.batch([
              ...(keepLabelDelete
                ? [env.DB.prepare(`
                    insert into cloud_phone_label_deletes (label, created_at, retain_until, attempts, next_attempt_at)
                    values (?, ?, ?, 0, ?)
                    on conflict(label) do update set retain_until = max(cloud_phone_label_deletes.retain_until, excluded.retain_until), next_attempt_at = min(cloud_phone_label_deletes.next_attempt_at, excluded.next_attempt_at)
                  `).bind(context.label!, now, retainUntil, now + 60_000)]
                : []),
              env.DB.prepare("update cloud_phone_start_reservations set deleted_tombstone = 1, next_attempt_at = ? where user_id = ? and slot = ?")
                .bind(now + 60_000, userId, slot),
            ]);
          }
        }
        return begun;
      }
      // Atomically commit the phone row (fenced on BOTH live account AND current `max_phones` grant!),
      // its initial deadline (`stop_at` + `max_end_at`), reservation completion (conditioned on `cloud_phones` existing!),
      // sibling `stop_at` tightening (without touching `updated_at`/`provider_seen_at`), and generation bump.
      // Keep provider replay minutes immutable on provider dispatch while clamping D1 effective deadlines to current `minutes`.
      const res = begun.reservation;
      const providerMinutes = res.requested_minutes != null && res.requested_minutes > 0 ? res.requested_minutes : minutes;
      const effectiveMinutes = Math.min(providerMinutes, minutes);
      const rateMilli = res.rate_milli ?? context.startRateMilli;
      const phoneCreatedMs = isoMs(begun.started.session.created_at) ?? (begun.started.reused ? res.created_at : now);
      // Bound `max_end_at` by `effectiveMinutes` too so allowance reconciliation or reservation replay can never widen a capped session.
      const initialMaxEndAt = begun.started.rejection ? now : phoneCreatedMs + effectiveMinutes * 60_000;
      const initialStopAt = !PHONE_PROVIDERS[begun.provider].ownsTimeLimit
        ? Math.min(initialMaxEndAt, now + effectiveMinutes * 60_000)
        : (priorLiveCount > 0 || effectiveMinutes < providerMinutes || requestedMaxMinutes < CLOUD_PHONE_MAX_MINUTES)
          ? Math.min(initialMaxEndAt, now + effectiveMinutes * 60_000)
          : null;
      const clearNomac = encodeUnsureStart("nomac", slot);
      const clearRevyl = encodeUnsureStart("revyl", slot);
      const shareStop = now + effectiveMinutes * 60_000;
      const savedPhoneId = begun.started.session.id;
      const startedEnded = phoneFacts(begun.started.session, now).ended;
      const alongsideCommit: D1PreparedStatement[] = [
        env.DB.prepare(`
          update cloud_accounts
          set phone_start_unsure = case when phone_start_unsure in (?, ?) or coalesce(phone_start_unsure_at, 0) <= ? then null else phone_start_unsure end,
              phone_start_unsure_at = case when phone_start_unsure in (?, ?) or coalesce(phone_start_unsure_at, 0) <= ? then null else phone_start_unsure_at end,
              phone_allowance_gen = phone_allowance_gen + 1
          where user_id = ? and deleted_at is null
            and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)
        `).bind(clearNomac, clearRevyl, now - UNSURE_START_MS, clearNomac, clearRevyl, now - UNSURE_START_MS, userId, savedPhoneId, userId),
        env.DB.prepare(`
          delete from cloud_phone_start_reservations
          where user_id = ? and slot = ? and idempotency_key = ?
            and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)
        `).bind(userId, slot, res.idempotency_key, savedPhoneId, userId),
        // Tighten sibling live phones' stop_at without modifying `updated_at` or `provider_seen_at` (preserving stale-phone recovery).
        ...(priorLiveCount > 0 && !startedEnded
          ? [env.DB.prepare(`
              update cloud_phones set stop_at = ?1
              where user_id = ?2 and state = 'live' and phone_id != ?3 and (stop_at is null or stop_at > ?1)
                and exists (select 1 from cloud_phones where phone_id = ?3 and user_id = ?2)
            `).bind(shareStop, userId, savedPhoneId)]
          : []),
      ];
      const committed = await savePhone(env, userId, begun.started.session, now, {
        free: accountRules(context.account) === "free",
        onlyLiveAccount: true,
        enforceMaxPhones: !startedEnded,
        rateMilli,
        slot,
        initialStopAt,
        initialMaxEndAt,
        alongside: alongsideCommit,
      });
      if (!committed) {
        const { provider: gone, started: { session: orphan } } = begun;
        const stillLiveAccount = await env.DB.prepare("select 1 from cloud_accounts where user_id = ? and deleted_at is null")
          .bind(userId).first();
        if (stillLiveAccount) {
          // Account is still live, so the commit failed because `max_phones` was lowered concurrently during dispatch (#12):
          // stop the overflow session AND persist/settle its ended billing row BEFORE clearing recovery state so
          // provisioning/runtime charges are never lost!
          const existingRow = await env.DB.prepare("select 1 from cloud_phones where phone_id = ? and user_id = ?").bind(orphan.id, userId).first();
          let settledOverflow = false;
          if (existingRow) {
            settledOverflow = await stopPhone(env, userId, orphan.id, now, "phone_limit_reached");
          } else {
            const stoppedRes = await PHONE_PROVIDERS[gone].stop(env, userId, orphan.id, { provider: gone, ref: orphan.ref ?? null, device: orphan.device ?? null })
              .catch((): { ok: false } => ({ ok: false }));
            if (stoppedRes.ok) {
              const endedSession: PhoneSession = "after" in stoppedRes && stoppedRes.after
                ? stoppedRes.after.session
                : { ...orphan, state: "stopped", ended: { reason: "stopped", at: new Date(now).toISOString() } };
              settledOverflow = await savePhone(env, userId, endedSession, now, {
                free: accountRules(context.account) === "free",
                onlyLiveAccount: true,
                enforceMaxPhones: false,
                rateMilli,
                slot,
                initialStopAt: now,
                initialMaxEndAt,
              });
            }
          }
          if (settledOverflow) {
            await env.DB.batch([
              env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
                .bind(userId, slot, res.idempotency_key),
              env.DB.prepare("update cloud_accounts set phone_start_unsure = null, phone_start_unsure_at = null where user_id = ? and phone_start_unsure in (?, ?)")
                .bind(userId, clearNomac, clearRevyl),
            ]);
          }
          logCloud("cloud.phone_start_refused", { userId, code: "phone_limit_reached", raceStopped: settledOverflow, slot });
          return fail("phone_limit_reached", "Your account's concurrent cloud iPhone limit was reduced while starting. Stop another cloud iPhone first (daex apple stop).", 409);
        }
        // Account was deleted while the provider started it: stop phone, disconnect Revyl, and retain durable NoMac cleanup (#1).
        const stopped = await PHONE_PROVIDERS[gone].stop(env, userId, orphan.id, { provider: gone, ref: orphan.ref ?? null, device: orphan.device ?? null })
          .catch((): { ok: false } => ({ ok: false }));
        const forgotten = await forgetRevylAccount(env, userId).then(() => true, () => false);
        const needNomacLabelCleanup = (gone === "nomac" || route.order.includes("nomac")) && Boolean(context.label);
        const nomacOutcome = !needNomacLabelCleanup
          ? "deleted" as const
          : env.NOMAC_API_KEY?.trim()
            ? await forgetNomacLabelDetailed(env, context.label!).catch(() => "failed" as const)
            : "failed" as const;
        const nomacConfirmedDeleted = nomacOutcome === "deleted";
        reportCloudFailure("cloud.phone_start_account_gone", { userId, phoneId: orphan.id, provider: gone, stopped: stopped.ok, forgotten, nomacOutcome }, "cloud-phone");
        const retainUntil = now + UNSURE_START_MS;
        const cleanupStmts: D1PreparedStatement[] = [
          env.DB.prepare("delete from cloud_phone_slots where user_id = ? and slot = ?").bind(userId, slot),
          ...(stopped.ok && forgotten && nomacConfirmedDeleted
            ? [env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?").bind(userId, slot, res.idempotency_key)]
            : [env.DB.prepare("update cloud_phone_start_reservations set deleted_tombstone = 1, next_attempt_at = ? where user_id = ? and slot = ?").bind(now + 60_000, userId, slot)]),
        ];
        if (!nomacConfirmedDeleted && context.label) {
          cleanupStmts.push(env.DB.prepare(`
            insert into cloud_phone_label_deletes (label, created_at, retain_until, attempts, next_attempt_at)
            values (?, ?, ?, 0, ?)
            on conflict(label) do update set retain_until = max(cloud_phone_label_deletes.retain_until, excluded.retain_until), next_attempt_at = min(cloud_phone_label_deletes.next_attempt_at, excluded.next_attempt_at)
          `).bind(context.label, now, retainUntil, now + 60_000));
        }
        if (!stopped.ok || !forgotten) {
          const hashed = await deletedAccountKey(userId);
          cleanupStmts.push(
            env.DB.prepare(`insert into cloud_phones (phone_id, user_id, device, state, created_at, updated_at, provider, provider_ref, stop_at, slot)
              values (?, ?, ?, 'live', ?, ?, ?, ?, ?, ?) on conflict(phone_id) do nothing`)
              .bind(orphan.id, hashed, orphan.device ?? null, now, now, gone, orphan.ref ?? null, now, slot),
            env.DB.prepare("update cloud_phone_revyl set user_id = ? where user_id = ?").bind(hashed, userId),
          );
        }
        await env.DB.batch(cleanupStmts);
        return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
      }
      await releasePhoneStart(env, userId, now);
      claimHeld = false;
      const { started, reason } = begun;
      if (started.rejection) return started.rejection;
      provider = begun.provider;
      ({ session, reused } = started);
      if (started.install && !reused && app) install = installAnswer(started.install, 1, app);
      // If reservation recovery resolved a previously started session that has already ended, `savePhone` has now
      // settled its billing row and cleared the reservation; return retryable 409 so the caller starts a fresh phone.
      if (phoneFacts(session, now).ended) {
        logCloud("cloud.phone_start_settled_ended", { userId, phoneId: session.id, provider, route: reason, slot });
        return fail("phone_starting", "Your previous DAEX Cloud iPhone ended and was settled. Retrying will start a fresh one.", 409);
      }
      // If orphan recovery adopted a live session with a different device model than requested, save succeeded (billed accurately)
      // and now report the device mismatch instead of returning the wrong device mislabeled.
      if (reused && device && session.device && session.device !== device) {
        return fail("phone_running", `Your DAEX Cloud iPhone is already running as ${session.device}. Stop it first (daex apple stop) to start an ${device}.`, 409);
      }
      logCloud("cloud.phone_started", { userId, phoneId: session.id, reused, device: session.device ?? "iphone", minutes, extra: context.usage.left === 0, provider, route: reason, slot, ...(needs.length ? { needs } : {}), ...(builds.length ? { builds } : {}) });
      if (!reused) {
        captureCloudPhone(env, waitUntil, userId, {
          step: "started",
          plan,
          ...(isCompAccount(context.account) ? { comp: true } : {}),
          device: session.device ?? "iphone",
          minutesLeft: context.usage.left,
          extra: context.usage.left === 0,
          provider,
          route: reason,
        }, session.id, now);
      }
    }
  } finally {
    if (claimHeld) await releasePhoneStart(env, userId, now);
  }
  // An iPhone is a first DAEX Cloud use too: an accepted promo code's credits land now.
  const usage = (await payPromoQuietly(env, userId, { now, waitUntil })) === "paid"
    ? phoneUsageOf(await loadAccount(env, userId, now), [...context.rows, ...context.builds], now, context.credits)
    : context.usage;
  // If reusing an already-running session under a spend cap, tighten ONLY when its remaining time exceeds the
  // allowed daily budget (never double-counting or shortening an already-capped live session on reattach).
  if (reused && session && (body.maxMinutes !== undefined || dailyCapMinutes !== null)) {
    let tightenMinutes: number | null = body.maxMinutes !== undefined ? requestedMaxMinutes : null;
    if (dailyCapMinutes !== null) {
      const today = context.usageTodayUtc;
      const otherCommitted = Math.max(today.seconds, today.committedSeconds - today.slotRemainingSeconds);
      const allowedForSlotSeconds = Math.max(0, dailyCapMinutes * 60 - otherCommitted);
      if (today.slotRemainingSeconds > allowedForSlotSeconds) {
        if (allowedForSlotSeconds < 60) {
          return fail("spend_cap_reached", `Today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day) has been reached.`, 402);
        }
        const allowedMin = Math.floor(allowedForSlotSeconds / 60);
        tightenMinutes = tightenMinutes !== null ? Math.min(tightenMinutes, allowedMin) : allowedMin;
      }
    }
    if (tightenMinutes !== null) {
      const capDeadline = now + tightenMinutes * 60_000;
      await env.DB.prepare(`
        update cloud_phones
        set stop_at = min(coalesce(stop_at, ?), ?),
            max_end_at = min(coalesce(max_end_at, ?), ?),
            updated_at = ?
        where phone_id = ? and user_id = ? and state = 'live'
      `).bind(capDeadline, capDeadline, capDeadline, capDeadline, now, session.id, userId).run();
    }
  }
  const drive = await PHONE_PROVIDERS[provider].startAnswer(env, session, userId, now);
  if (drive instanceof Response) return drive;
  return json({ phone: summaryOfSession(session, null, null, slot), reused, token: drive.token, minutes: minutesOf(usage), apiBase: drive.apiBase, provider, ...(install ? { artifact: install } : {}) } satisfies CloudPhoneStart);
}

/** Calls and view links share the same deadline fence. A committed extension wins the race with a stale read. */
async function phoneExpired(
  env: CloudEnv, userId: string, row: Pick<PhoneRow, "phone_id" | "stop_at" | "max_end_at" | "stopping_at">,
  now: number, waitUntil?: CloudWaitUntil,
): Promise<boolean> {
  if (row.stopping_at != null) return true;
  if ((row.stop_at == null || row.stop_at > now) && (row.max_end_at == null || row.max_end_at > now)) return false;
  const claimed = await env.DB.prepare(`
    update cloud_phones set stopping_at = ?
    where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
      and (stop_at <= ? or max_end_at <= ?)
      and (pending_extend_target_stop is null or pending_extend_target_stop <= ?)
  `).bind(now, row.phone_id, userId, now, now, now).run();
  if (claimed.meta.changes === 1) {
    const stopWork = stopPhone(env, userId, row.phone_id, now, "time_limit").catch(() => false);
    if (waitUntil) waitUntil(stopWork);
    else await stopWork;
    return true;
  }
  return !(await env.DB.prepare(`
    select 1 from cloud_phones where phone_id = ? and user_id = ? and state = 'live' and stopping_at is null
      and (stop_at is null or stop_at > ?) and (max_end_at is null or max_end_at > ?)
  `).bind(row.phone_id, userId, now, now).first());
}

/**
 * `POST /cloud/phone/call`: one call to the live phone at a provider with no
 * per-phone token. Brains poll it (`wait`, a build's status), so a phone's
 * call reads the live row alone: no account load, no provider read, no write.
 * A build's own calls (`isRevylBuildAction`) belong to the account, not to a
 * phone: they run with or without one up (`routeRevylBuild`), and all but
 * following a started build (`build.status`, `build.logs`, `build.cancel`) are held to what a
 * start is held to (`buildRefusal`).
 */
async function routePhoneCall(request: Request, env: RelayEnv, userId: string, picked: CloudPhoneProvider | null, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", "That request could not be read.", 400);
  const slot = normalizeCloudPhoneSlot(body.slot);
  if (!slot) return fail("bad_request", "slot must be 1 to 16 lowercase letters, digits, _ or -.", 400);
  const startRunner = body.action === "build.start" || body.action === "build.release" || body.action === "build.unsigned_ipa";
  if (!startRunner) return dispatchPhoneCall(request, env, userId, picked, now, body, slot, waitUntil);
  if (!(await claimPhoneStart(env, userId, now))) {
    if (await deletionRecorded(env, userId)) return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
    // A first-ever device build may arrive before the account has been created.
    const existing = await env.DB.prepare("select 1 from cloud_accounts where user_id = ?").bind(userId).first();
    if (existing) return buildRunning();
    await loadAccount(env, userId, now);
    if (!(await claimPhoneStart(env, userId, now))) return buildRunning();
  }
  try {
    // A lost phone start may already use credits before it has a row in cloud_phones: a build that uses them too waits
    // for it, whichever provider it went to. The install link and TestFlight builds use none.
    const pending = body.action === "build.start" ? await env.DB.prepare(`
      select 1 from cloud_phone_start_reservations where user_id = ?
        and deleted_tombstone = 0 and (provider_phone_id is not null or updated_at > ?) limit 1
    `).bind(userId, now - UNSURE_START_MS).first() : null;
    if (pending) return fail("phone_starting", "Your DAEX Cloud iPhone is starting. Try again in a moment.", 409);
    return await dispatchPhoneCall(request, env, userId, picked, now, body, slot, waitUntil);
  } finally {
    await releasePhoneStart(env, userId, now);
  }
}

async function dispatchPhoneCall(
  request: Request, env: RelayEnv, userId: string, picked: CloudPhoneProvider | null, now: number,
  body: Record<string, unknown>, slot: string, waitUntil?: CloudWaitUntil,
): Promise<Response> {
  // These two need no phone and spend nothing.
  if (body.action === "build.lookup") return routeBuildLookup(env, userId, callParts(body).args, now);
  if (body.action === "expo_go.resolve") {
    const found = await resolveExpoGo(env, callParts(body).args);
    return found instanceof Response ? found : json(found);
  }
  // Look up by explicit phoneId when provided (so multi-slot callers always hit their exact phone), else by slot.
  // LEFT JOIN `cloud_phone_revyl` + include `recording_ref` in the same query to save 1-2 serial D1 round-trips per Revyl call.
  type CallPhoneRow = Pick<PhoneRow, "phone_id" | "provider" | "provider_ref" | "device" | "ready_at" | "slot" | "stop_at" | "max_end_at" | "stopping_at"> & {
    recording_ref: string | null;
    revyl_external_id: string | null;
    revyl_app_id: string | null;
  };
  const row = typeof body.phoneId === "string" && body.phoneId
    ? await env.DB.prepare(`
        select p.phone_id, p.provider, p.provider_ref, p.device, p.ready_at, p.slot, p.stop_at, p.max_end_at, p.stopping_at, p.recording_ref,
               r.external_id as revyl_external_id, r.app_id as revyl_app_id
        from cloud_phones p
        left join cloud_phone_revyl r on r.user_id = p.user_id
        where p.user_id = ? and p.phone_id = ? and p.state = 'live'
      `).bind(userId, body.phoneId).first<CallPhoneRow>()
    : await env.DB.prepare(`
        select p.phone_id, p.provider, p.provider_ref, p.device, p.ready_at, p.slot, p.stop_at, p.max_end_at, p.stopping_at, p.recording_ref,
               r.external_id as revyl_external_id, r.app_id as revyl_app_id
        from cloud_phones p
        left join cloud_phone_revyl r on r.user_id = p.user_id
        where p.user_id = ? and p.slot = ? and p.state = 'live'
        order by p.created_at desc limit 1
      `).bind(userId, slot).first<CallPhoneRow>();
  const onEnded = (end: RevylBuildEnd, job: string) => buildEndedFor(env, userId, end, job, now, waitUntil);
  // Install links and signed releases run without a phone or credits. Validate arguments before settlement
  // and unverified network counting so malformed requests never consume network quota.
  if (body.action === "build.release" || body.action === "build.unsigned_ipa") {
    const preflight = await deviceBuildPreflight(env, userId, now, waitUntil);
    if (preflight) return preflight;
    const kind = body.action === "build.release" ? "release" as const : "unsigned_ipa" as const;
    const mayBuild = () => deviceBuildAllowance(env, userId, now, kind, onEnded, waitUntil, request);
    return body.action === "build.release"
      ? routeRevylRelease(env, userId, body, now, { mayBuild, onEnded, authorization: request.headers.get("authorization") })
      : routeRevylUnsignedIpa(env, userId, body, now, { mayBuild, onEnded });
  }
  if (body.action === "build.download_url") {
    return routeRevylBuildDownloadUrl(env, userId, body, now);
  }
  if (isRevylBuildAction(body.action)) {
    // A brain from before builds used credits starts one without asking its person: refused before anything is spent.
    if (body.action === "build.start" && body.buildCredits !== true) {
      return fail("phone_needs_update", "Update DAEX to build on the cloud iPhone: a build now uses credits, and this version can't ask you first.", 409);
    }
    // Reject explicit identity mismatch if `phoneId` points to a live phone on a DIFFERENT slot.
    if (row && body.slot !== undefined && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot) {
      return fail("phone_not_running", "The cloud iPhone this command was using belongs to a different slot.", 409);
    }
    // If `phoneId` was stale (phone stopped/replaced), resolve the live phone currently on `slot` (#22).
    const slotRow = row
      ?? (typeof body.phoneId === "string" && body.phoneId
        ? await env.DB.prepare("select phone_id, provider, provider_ref, device, ready_at, slot from cloud_phones where user_id = ? and slot = ? and state = 'live' order by created_at desc limit 1")
            .bind(userId, slot).first<Pick<PhoneRow, "phone_id" | "provider" | "provider_ref" | "device" | "ready_at" | "slot">>()
        : null);
    const revylPhone = slotRow && whereOfRow(slotRow).provider === "revyl" ? slotRow.phone_id : null;
    return routeRevylBuild(env, userId, body, now, {
      // The phone it runs beside, whoever runs that one: the build follows its ad price too.
      phoneId: slotRow?.phone_id ?? null,
      slot,
      mayBuild: (again) => buildAllowance(env, userId, body, picked, now, slot, onEnded, {
        hasLiveRevylPhone: revylPhone != null,
        startRequest: body.action === "build.start" ? request : undefined,
        again,
        waitUntil,
      }),
      mayUploadDeviceBuild: async (kind) => (await deviceBuildAllowance(env, userId, now, kind, onEnded, waitUntil)).refusal,
      onEnded,
      onUnused: () => giveBackPhoneTime(env, userId, now, waitUntil),
    });
  }
  if (!row || (body.slot !== undefined && (row.slot ?? CLOUD_PHONE_DEFAULT_SLOT) !== slot)) {
    return fail("phone_not_running", typeof body.phoneId === "string" && body.phoneId ? "The cloud iPhone this command was using has stopped." : "Your DAEX Cloud iPhone isn't running. Start it first.", 409);
  }
  if (await phoneExpired(env, userId, row, now, waitUntil)) {
    return fail("phone_not_running", "Your DAEX Cloud iPhone reached its session time limit and has stopped.", 409);
  }
  const where = whereOfRow(row);
  const workspace = row.revyl_external_id
    ? { user_id: userId, external_id: row.revyl_external_id, app_id: row.revyl_app_id ?? null }
    : null;
  // An app by its identity goes on any provider's phone (`phoneArtifacts.ts`). A phone that still starts says so itself.
  if (isArtifactAction(body.action)) {
    return routeArtifactInstall(env, userId, PHONE_PROVIDERS[where.provider], { id: row.phone_id, ref: where.ref, workspace }, body, new URL(request.url).origin, now);
  }
  const call = PHONE_PROVIDERS[where.provider].call;
  if (!call) return fail("bad_request", "This phone takes its calls directly.", 400);
  if (row.ready_at == null) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
  return call(env, userId, { id: row.phone_id, ref: where.ref, workspace, recordingRef: row.recording_ref ?? null }, body, now);
}

/** After a build ended: its analytics, and its unused time back to the phones beside it. */
async function buildEndedFor(env: CloudEnv, userId: string, end: RevylBuildEnd, job: string, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  await captureBuildEnd(env, userId, end, job, now, waitUntil);
  await giveBackPhoneTime(env, userId, now, waitUntil);
}

/** A build held time from the live phones: their ends are counted again now, not at the ten-minute check. A failure waits for that check. */
async function giveBackPhoneTime(env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  const live = await env.DB.prepare("select 1 from cloud_phones where user_id = ? and state = 'live' and credits = 1 limit 1").bind(userId).first();
  if (!live) return;
  const work = enforcePhoneAllowance(env, userId, now).then(() => undefined, (error: unknown) => {
    reportCloudFailure("cloud.phone_allowance_check_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  });
  if (waitUntil) waitUntil(work);
  else await work;
}

/**
 * A build's end in PostHog (`ade_cloud_phone` step `built`): its outcome, the
 * runner minutes it used and whether a phone was up. Once per build (its job
 * hashed into the uuid, never sent). The plan is read now (one D1 read, once
 * per build).
 */
async function captureBuildEnd(env: CloudEnv, userId: string, end: RevylBuildEnd, job: string, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  if (!env.POSTHOG_PROJECT_TOKEN?.trim()) return;
  // Read before the answer goes back (the send itself is held by `waitUntil`); a failed read never fails the call.
  const account = await env.DB.prepare("select plan, paid_plan, stripe_status, comp_plan from cloud_accounts where user_id = ?").bind(userId)
    .first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan">>()
    .catch((error: unknown) => {
      logCloud("cloud.phone_build_capture_failed", { message: error instanceof Error ? error.message : "unknown" });
      return null;
    });
  captureCloudPhone(env, waitUntil, userId, {
    step: "built",
    plan: account ? planIdOf(account) : "free",
    ...(account && isCompAccount(account) ? { comp: true } : {}),
    reason: end.outcome,
    billedMinutes: Math.ceil(end.seconds / 60),
    provider: "revyl",
    route: end.route,
  }, job, now);
}

/**
 * Whether a simulator build may run on a runner now, and the time it is
 * granted: what the account's credits still pay for, shared with the phones
 * that are up (`phoneStopAt` and, for the cap, `phoneCap` hold them to their part), within the daily cap
 * the brain sent and never past a build's longest. Always checks the pause,
 * the free plan's gates, the credits and, once per start, the network's
 * unverified limit. `again`: the account changed since, so its time is counted
 * from fresh reads; the start is not counted twice.
 */
async function buildAllowance(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  picked: CloudPhoneProvider | null,
  now: number,
  slot: string,
  onEnded: (end: RevylBuildEnd, job: string) => Promise<void>,
  { hasLiveRevylPhone, startRequest, again = false, waitUntil }: { hasLiveRevylPhone: boolean; startRequest?: Request; again?: boolean; waitUntil?: CloudWaitUntil },
): Promise<SimulatorBuildGrant> {
  let dailyCapMinutes: number | null = null;
  if (body.dailyCapMinutes !== undefined) {
    if (typeof body.dailyCapMinutes !== "number" || !Number.isInteger(body.dailyCapMinutes) || body.dailyCapMinutes < 1 || body.dailyCapMinutes > 24 * 60) {
      return { refusal: fail("bad_request", "dailyCapMinutes must be a whole number from 1 to 1440.", 400) };
    }
    dailyCapMinutes = body.dailyCapMinutes;
  }
  let preloadedAccount: AccountRow | undefined;
  if (startRequest) {
    // A build that ended with nobody following it still holds its granted time: settled first.
    await reconcileActiveRevylBuild(env, userId, now, onEnded).catch(() => false);
    if (!again) preloadedAccount = await settleStartAccount(env, await loadAccount(env, userId, now), startRequest, now, waitUntil);
  }
  // Before the reads it guards: a phone that starts or gets more time after this makes the claim count again.
  const gen = startRequest ? await env.DB.prepare("select coalesce(phone_allowance_gen, 0) as gen from cloud_accounts where user_id = ?").bind(userId).first<{ gen: number }>() : null;
  const context = await phoneContext(env, userId, now, { account: preloadedAccount, slot });
  if (context instanceof Response) return { refusal: context };
  const { account } = context;
  const refusal = await newPhoneRefusal(env, context, now, { freeCap: true, waitUntil });
  if (refusal) return { refusal: refusal.reason === "phone_credits_out" ? buildCreditsOut(context) : refusal.answer };
  if (!hasLiveRevylPhone && context.live?.where.provider !== "revyl") {
    const drives = clientDrives(body.providers);
    const builds = cloudPhoneBuildNeedsOf(body.builds);
    const device = isCloudPhoneDevice(body.device) ? body.device : undefined;
    const free = routesAsFree(account);
    const planned = routeOfStart(env, picked, free, drives, { needs: [], ...(device ? { device } : {}) });
    if (planned instanceof Response) return { refusal: planned };
    const routed = routeForBuilds(env, planned, { builds, gapped: buildGaps(builds), needs: [], ...(device ? { device } : {}), free, drives });
    if (routed instanceof Response) return { refusal: routed };
    if (routed.order[0] !== "revyl") return { refusal: fail("phone_builds_on_phone", "This account's cloud iPhone builds on the phone itself, so a build starts the phone.", 409) };
  }
  const grant = { refusal: null, maxSeconds: REVYL_BUILD_MAX_SECONDS, rateMilli: context.startRateMilli, allowanceGen: gen?.gen ?? 0, free: accountRules(account) === "free" };
  if (!startRequest) return grant;
  if (context.builds.some((row) => row.state === "live")) return { refusal: buildRunning() };
  const phones = (await env.DB.prepare("select rate_milli from cloud_phones where user_id = ? and state = 'live' and credits = 1").bind(userId).all<{ rate_milli: number | null }>()).results ?? [];
  const phoneMilli = phones.reduce((sum, row) => sum + phoneRateOf(row), 0);
  const buildMilli = phoneRateOf({ rate_milli: context.startRateMilli });
  let phoneStopAt = Infinity;
  let phoneCap: { at: number; phones: number } | undefined;
  if (!extraActiveForLimits(account)) {
    const leftMilli = Math.max(0, includedMilliOf(account) - context.liveUsedMilli) + Math.max(0, earnedLeftForLimits(account, context.liveUsedMilli));
    grant.maxSeconds = Math.min(grant.maxSeconds, Math.floor((leftMilli * 60) / (phoneMilli + buildMilli)));
    if (grant.maxSeconds < BUILD_MIN_SECONDS) return { refusal: buildCreditsOut(context) };
  }
  if (dailyCapMinutes !== null) {
    // The phones' own part of the day is counted as used so far, then shared: a phone started under the cap holds all of it.
    const leftSeconds = Math.max(0, dailyCapMinutes * 60 - context.usageTodayUtc.seconds);
    grant.maxSeconds = Math.min(grant.maxSeconds, Math.floor(leftSeconds / (phones.length + 1)));
    if (grant.maxSeconds < BUILD_MIN_SECONDS) {
      return { refusal: fail("spend_cap_reached", `Today's DAEX Cloud iPhone daily spend cap (${dailyCapMinutes} min/day) has been reached.`, 402) };
    }
    if (phones.length) {
      phoneStopAt = now + Math.floor((leftSeconds - grant.maxSeconds) / phones.length) * 1000;
      phoneCap = { at: phoneStopAt, phones: phones.length };
    }
  }
  if (phones.length && !extraActiveForLimits(account)) {
    const leftMilli = Math.max(0, includedMilliOf(account) - context.liveUsedMilli) + Math.max(0, earnedLeftForLimits(account, context.liveUsedMilli));
    phoneStopAt = Math.min(phoneStopAt, now + Math.floor(((leftMilli - (grant.maxSeconds * buildMilli) / 60) * 60) / phoneMilli) * 1000);
  }
  if (!again) {
    const network = await unverifiedLimit(env, startRequest, account, "cloud_create", now, waitUntil);
    if (network.refusal) return { refusal: network.refusal };
  }
  return { ...grant, ...(Number.isFinite(phoneStopAt) ? { phoneStopAt } : {}), ...(phoneCap ? { phoneCap } : {}) };
}

/** A build with less than a minute of credits left. */
function buildCreditsOut(context: PhoneContext): Response {
  const { code, message } = creditsOut(context.account, "Your DAEX Cloud credits are used up, so the build can't start.");
  return fail(code, message, 402, { minutes: minutesOf(context.usage) });
}

/** Read-only availability & monthly free-cap preflight for device builds, before argument validation or network accounting. */
async function deviceBuildPreflight(
  env: CloudEnv,
  userId: string,
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<Response | null> {
  if (env.CLOUD_PHONES_PAUSED?.trim() === "1") {
    return fail("phone_paused", "New DAEX Cloud builds are paused for a moment. Try again soon.", 503);
  }
  const unavailable = () => fail("phone_unavailable", "DAEX Cloud can't build this app right now. Build on a Mac or try again later.", 503);
  if (!PHONE_PROVIDERS.revyl.canStart(env)) return unavailable();
  const account = await loadAccount(env, userId, now);
  if (await freeCapRefuses(env, account, now, waitUntil)) return unavailable();
  return null;
}

/**
 * Install links and TestFlight builds share one monthly runner allowance
 * (`standaloneAllowance`), an open one's granted time included. Phones and
 * simulator builds use credits and never touch it.
 */
async function deviceBuildAllowance(
  env: CloudEnv,
  userId: string,
  now: number,
  kind: Exclude<PhoneBuildKind, "simulator">,
  onEnded: (end: RevylBuildEnd, job: string) => Promise<void>,
  waitUntil?: CloudWaitUntil,
  startRequest?: Request,
): Promise<DeviceBuildGrant> {
  if (env.CLOUD_PHONES_PAUSED?.trim() === "1") {
    return { refusal: fail("phone_paused", "New DAEX Cloud builds are paused for a moment. Try again soon.", 503) };
  }
  const unavailable = () => fail("phone_unavailable", "DAEX Cloud can't build this app right now. Build on a Mac or try again later.", 503);
  if (!PHONE_PROVIDERS.revyl.canStart(env)) return { refusal: unavailable() };
  let account = await loadAccount(env, userId, now);
  if (startRequest) {
    account = await settleStartAccount(env, account, startRequest, now, waitUntil);
  } else if (await settleFreePlanGithub(env, account, { now, waitUntil })) {
    account = await loadAccount(env, userId, now);
  }
  if (await freeCapRefuses(env, account, now, waitUntil)) return { refusal: unavailable() };
  const plan = routesAsFree(account) ? "free" : planIdOf(account);
  if (plan === "free") {
    if (account.free_refused_at != null) {
      return { refusal: fail("free_plan_refused", CLOUD_NO_FREE_PLAN_WAY_OUT.trim(), 403) };
    }
    if (account.free_github_hold != null && (account.free_github_hold === "github_used" || await isUnverifiedFreeAccount(env, account))) {
      const hold = await freePlanGithubOf(env, account, "build");
      return { refusal: fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403) };
    }
    // Zero-credit device builds (`build.release` / `build.unsigned_ipa`) always require GitHub or a card on Free,
    // even when global enrollment is open, while live Cloud iPhone simulators stay open on Day 1.
    if (await isUnverifiedFreeAccount(env, account)) {
      return { refusal: fail("github_required", "Connect GitHub or add a card to start a cloud build.", 403) };
    }
  }
  if (startRequest) {
    const network = await unverifiedLimit(env, startRequest, account, "cloud_create", now, waitUntil);
    if (network.refusal) return { refusal: network.refusal };
  }
  const limitMicros = deviceBuildLimitMicros(CLOUD_PLANS[plan].priceUsd);
  // A build that ended with nobody following it still holds all it was granted: settled first, so the next one gets
  // its full time. One database read when no build is open.
  await reconcileActiveRevylBuild(env, userId, now, onEnded).catch(() => false);
  const budget = await standaloneAllowance(env, userId, account.period_start, now, limitMicros);
  if (budget.seconds < BUILD_MIN_SECONDS) {
    // An open build holds the rest: wait for it, the allowance isn't used up.
    if (budget.reservedMicros > 0) return { refusal: buildRunning() };
    const hit = {
      plan,
      kind,
      free: accountRules(account) === "free",
      stage: startRequest ? "start" as const : "upload" as const,
      allowance_micros: limitMicros,
      spent_micros: budget.spentMicros,
      reserved_micros: budget.reservedMicros,
    };
    reportCloudFailure("cloud_build_allowance_hit", { userId }, "cloud-builds", hit);
    captureBuildAllowanceHit(env, waitUntil, userId, hit, now);
    return { refusal: fail("phone_busy", BUILD_ALLOWANCE_USED, 503, { reason: "cloud_build_allowance" }) };
  }
  return { refusal: null, maxSeconds: Math.min(REVYL_BUILD_MAX_SECONDS, budget.seconds), free: accountRules(account) === "free" };
}

/** Said when the month's install link and TestFlight builds are used up. The limit itself is DAEX's own and is never named. */
const BUILD_ALLOWANCE_USED = "DAEX Cloud is seeing heavy usage right now, so cloud install-link and TestFlight builds are temporarily unavailable. Try again later, or build on a Mac. Your Cloud iPhone and chats still work.";

/**
 * What the account's builds use (`CloudPhoneState.toolchains`): the live
 * phone's, or each place a new phone or build may go, the same on every plan,
 * so an agent picks before it spends a minute. `lacks`: build tools the
 * provider's builds never have. Never names a provider.
 */
function toolchainsOf(env: CloudEnv, context: PhoneContext, picked: CloudPhoneProvider | null): CloudPhoneToolchain[] {
  const route = context.live ? { order: [context.live.where.provider] } : routeOf(env, { picked, free: false }, () => true);
  if (route instanceof Response) return [];
  return route.order.map((provider) => ({
    ...PHONE_PROVIDERS[provider].toolchain(env),
    lacks: CLOUD_PHONE_BUILD_NEEDS.filter((need) => buildGaps([need]).has(provider)),
  }));
}

/** `GET /cloud/phone/viewer`: ADE's page for a phone streamed over WebRTC (Revyl's). Static; the link's `#` part names the phone. */
export const isPhoneViewerRequest = (path: string, method: string): boolean => path === CLOUD_PATHS.phoneViewer && method === "GET";
export const handlePhoneViewer = (): Response => phoneViewerPage();

/* ---- NoMac's webhook ---- */

export const isNomacWebhookRequest = (path: string, method: string): boolean => path === CLOUD_PATHS.nomacWebhook && method === "POST";

/**
 * `POST /cloud/nomac/webhook`: NoMac's signed deliveries. A phone's ready and
 * end settle its row (an end with its billed minutes and cost), for phones
 * this Worker started only; low credit, and an auto top-up that stopped, alert
 * the owner (`alertNomacCredit`). A delivery id is
 * counted once its work is done, so a retry of one that failed or was cut
 * does the work, and one after a success does nothing. Answers within NoMac's
 * 5 s (no slow provider call first): NoMac retries anything else.
 */
export async function handleNomacWebhook(request: Request, env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const secret = env.NOMAC_WEBHOOK_SECRET?.trim();
  if (!secret) return fail("unavailable", "The NoMac webhook isn't set up.", 503);
  // Read with a cap, never whole: an unsigned sender could otherwise make the Worker buffer any size.
  const read = await readBoundedBody(request, 256_000);
  if (!read.ok) {
    logCloud("cloud.nomac_webhook_refused", { reason: "too_large" });
    return fail("bad_request", "That delivery is too large.", 413);
  }
  const raw = read.text;
  if (!(await nomacSignatureValid(secret, request.headers.get("nomac-signature"), raw, now))) {
    logCloud("cloud.nomac_webhook_refused", {});
    return fail("unauthorized", "That signature isn't valid.", 401);
  }
  type Delivery = { id?: unknown; type?: unknown; data?: { session?: unknown } & Record<string, unknown> };
  const event = ((): Delivery | null => {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? parsed as Delivery : null;
    } catch {
      return null;
    }
  })();
  if (!event) return fail("bad_request", "That delivery could not be read.", 400);
  const id = typeof event?.id === "string" && event.id ? event.id : request.headers.get("nomac-delivery");
  const type = typeof event?.type === "string" ? event.type : "";
  if (!id) return fail("bad_request", "That delivery has no id.", 400);
  // Counted only once its work is done (below): a delivery cut part way, or one that failed, is done again
  // when NoMac sends it again. Every handler below is safe to run twice.
  if (await env.DB.prepare("select 1 as hit from cloud_nomac_deliveries where id = ?").bind(id).first()) return json({ ok: true, duplicate: true });

  try {
    if (type === "phone.queued") {
      // Waiting in line for capacity is free: record/refresh the queued row with zero charge and surface queue_expires_at calmly.
      const given = sessionOf(event?.data?.session);
      if (given) {
        const queueExpiresAt = given.queue_expires_at ?? webhookQueueExpiresAt(event.data);
        const queuedSession: PhoneSession = {
          ...given,
          state: "queued",
          ready_at: null,
          queue_expires_at: queueExpiresAt,
          cost: { billed_seconds: 0, accrued_microunits: "0" },
        };
        const known = await updatePhone(env, queuedSession, now);
        logCloud("cloud.phone_queued", {
          userId: known?.userId ?? null,
          phoneId: queuedSession.id,
          reason: webhookEndReason(event.data) ?? "capacity",
          queueExpiresAt,
        });
      }
    } else if (type.startsWith("phone.")) {
      const given = sessionOf(event?.data?.session);
      // The end's reason comes beside the session (`data.reason`), never in it: the row and the analytics keep it.
      const reason = type === "phone.ended" ? webhookEndReason(event.data) : null;
      const session = given && reason && !given.ended?.reason ? { ...given, ended: { ...given.ended, reason } } : given;
      const known = session ? await updatePhone(env, session, now) : null;
      if (session && known && type === "phone.ended" && !known.wasEnded) {
        const account = await env.DB.prepare("select plan, paid_plan, stripe_status, comp_plan from cloud_accounts where user_id = ?")
          .bind(known.userId).first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan">>();
        captureCloudPhone(env, waitUntil, known.userId, {
          step: "ended",
          plan: account ? planIdOf(account) : "free",
          ...(account && isCompAccount(account) ? { comp: true } : {}),
          device: session.device ?? "iphone",
          reason: endReasonOf(session) ?? "stopped",
          billedMinutes: Math.ceil(Number(session.cost?.billed_seconds ?? 0) / 60),
        }, session.id, now);
      }
    } else if (type.startsWith("mac.") || type.startsWith("drive.")) {
      // The DAEX Cloud Mac (`macProvider.ts`): an unknown or stale session is nothing; the tick is the backstop.
      const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : null;
      await handleMacWebhook(env, type, data, now, waitUntil);
    } else if (type === "credit.low" || type === "credit.auto_top_up") {
      await alertNomacCredit(env, type, event.data ?? {}, now, waitUntil);
    }
  } catch (error) {
    // Not counted, so NoMac's retry of this delivery is done rather than taken as a repeat.
    reportCloudFailure("cloud.nomac_webhook_failed", { type, message: error instanceof Error ? error.message : "unknown" });
    return fail("unavailable", "That delivery could not be saved. Send it again.", 503);
  }
  await env.DB.prepare("insert or ignore into cloud_nomac_deliveries (id, received_at) values (?, ?)").bind(id, now).run();
  return json({ ok: true });
}

/**
 * NoMac's prepaid credit, which Macs and iPhones share. `credit.low` alerts unless auto top-up is on (credit comes by
 * itself; a charge that then fails has its own delivery). `credit.auto_top_up` alerts when no more credit comes: a
 * charge failed, it paused, or it reached its monthly limit. A charge that added credit is only logged.
 */
async function alertNomacCredit(env: CloudEnv, type: "credit.low" | "credit.auto_top_up", data: Record<string, unknown>, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  const day = new Date(now).toISOString().slice(0, 10);
  const word = (value: unknown): string | null => (typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : null);
  // After the answer when it can: the email's own send can outlast the 5 s NoMac waits. It never throws.
  const alertOwner = async (alert: Parameters<typeof sendOwnerAlert>[1]): Promise<void> => {
    const sent = sendOwnerAlert(env, alert, now, waitUntil);
    if (waitUntil) waitUntil(sent);
    else await sent;
  };
  const topUp = data.auto_top_up && typeof data.auto_top_up === "object" ? data.auto_top_up as Record<string, unknown> : null;
  if (type === "credit.low") {
    if (topUp?.state === "on") {
      logCloud("cloud.nomac_credit_low_topping_up", {});
      return;
    }
    await alertOwner({
      key: `nomac_credit_low:${day}`,
      kind: "nomac_credit_low",
      userId: null,
      subject: "DAEX Cloud: NoMac credit is low",
      reason: `NoMac's prepaid credit covers less than an hour of the Macs and iPhones running now${topUp?.state === "paused" ? ", and its auto top-up is paused" : ""}. Add credit at nomac.app before every DAEX Cloud Mac and iPhone stops.`,
    });
    return;
  }
  const action = word(data.action);
  const what = action === "failed" ? "couldn't charge the card and is paused"
    : action === "paused" ? "is paused"
    : action === "limit_reached" ? "reached its monthly limit"
    : null;
  if (!action || !what) {
    logCloud("cloud.nomac_auto_top_up", { action });
    return;
  }
  const why = word(data.reason);
  await alertOwner({
    key: `nomac_auto_top_up:${action}:${day}`,
    kind: "nomac_auto_top_up",
    userId: null,
    subject: "DAEX Cloud: NoMac auto top-up stopped",
    reason: `NoMac's auto top-up ${what}${why ? ` (${why.replaceAll("_", " ")})` : ""}, so no more credit comes by itself. Fix it or add credit at nomac.app before every DAEX Cloud Mac and iPhone stops.`,
  });
}

/* ---- The ten-minute check (`cron.ts`) ---- */

/**
 * A live phone its provider hasn't answered for (each read in the ten-minute checks fails) is ended after this long
 * when the provider says it has no such phone (`gone`: nothing there to cut)...
 */
const GONE_END_MS = 20 * 60_000;
/**
 * ...and after this long when its reads only fail (a 5xx or a timeout): the phone may still run there, so a short
 * outage of the provider's API never ends a phone someone is using.
 */
const UNREADABLE_END_MS = 60 * 60_000;
/** A phone ended unread (`unreadable`) is asked to stop again on each check this long, until the provider answers. */
const UNREADABLE_STOP_RETRY_MS = 2 * 60 * 60_000;

type CheckedPhone = Pick<PhoneRow, "phone_id" | "user_id" | "updated_at" | "provider_seen_at" | "provider" | "provider_ref" | "device">;

/**
 * A live phone its provider didn't answer for in this check. Its last known time is its last successful provider
 * observation (`provider_seen_at`, falling back to `updated_at` for legacy rows), which moves only with provider
 * answers (a read, a webhook, a start, a stop) and NEVER with shared `stop_at` tightening.
 */
async function checkUnreadPhone(env: CloudEnv, row: CheckedPhone, now: number): Promise<void> {
  const lastKnown = row.provider_seen_at ?? row.updated_at;
  const unread = now - lastKnown;
  if (unread < GONE_END_MS) return;
  const where = whereOfRow(row);
  const provider = PHONE_PROVIDERS[where.provider];
  if (await provider.gone(env, row.user_id, row.phone_id, where)) return endAtLastKnown(env, row, now, "unread_gone");
  if (unread < UNREADABLE_END_MS) return;
  // Re-verify observation timestamp in D1 right before issuing a destructive stop so a concurrent webhook/read
  // that refreshed `provider_seen_at` cannot be killed by a stale checker snapshot.
  const current = await env.DB.prepare("select state, coalesce(provider_seen_at, updated_at) as seen from cloud_phones where phone_id = ?")
    .bind(row.phone_id).first<{ state: string; seen: number }>();
  if (!current || current.state !== "live" || current.seen !== lastKnown) return;
  const stopped = await provider.stop(env, row.user_id, row.phone_id, where).catch(() => null);
  if (stopped?.ok && stopped.after) {
    await savePhone(env, row.user_id, stopped.after.session, now);
    return;
  }
  await endAtLastKnown(env, row, now, stopped?.ok ? "unread_gone" : "unreadable");
}

async function endAtLastKnown(env: CloudEnv, row: CheckedPhone, now: number, reason: EndedUnreadReason): Promise<void> {
  const lastKnown = row.provider_seen_at ?? row.updated_at;
  // Only the row this check read: an answer that came while the provider was asked moved `provider_seen_at`/`updated_at`.
  // Atomically mark ended and bump `phone_allowance_gen` in one batch.
  const [ended] = await env.DB.batch([
    env.DB.prepare("update cloud_phones set state = 'ended', ended_at = coalesce(ended_at, ?), end_reason = coalesce(end_reason, ?), updated_at = ? where phone_id = ? and state = 'live' and coalesce(provider_seen_at, updated_at) = ?")
      .bind(lastKnown, reason, now, row.phone_id, lastKnown),
    env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phones where phone_id = ? and state = 'ended' and end_reason = ? and ended_at = ?)")
      .bind(row.user_id, row.phone_id, reason, lastKnown),
  ]);
  if (!ended?.meta.changes) return;
  // The ad minutes settle before the charge reads them, as at any end.
  await settlePhoneAtEnd(env as GravityEnv, row.phone_id, lastKnown);
  await env.DB.batch(phoneCreditStatements(env.DB, row.phone_id, now));
  reportCloudFailure("cloud.phone_ended_unread", { userId: row.user_id, phoneId: row.phone_id, provider: row.provider ?? "nomac", reason, unreadForMinutes: Math.round((now - lastKnown) / 60_000) }, "cloud-phone");
}

/**
 * Phones ended unread (`unreadable`) in the last `UNREADABLE_STOP_RETRY_MS`: the provider may still run one, so each
 * check asks its stop again until the provider answers (the phone stopped, or a 404: gone), then the end reason says
 * which. The charge never changes here: the person was charged the seconds known at its end, and a later answer
 * of the provider's is not read into it (DAEX pays the provider for any time past that).
 */
async function retryUnreadableStops(env: CloudEnv, now: number): Promise<void> {
  const rows = await env.DB.prepare("select phone_id, user_id, updated_at, provider, provider_ref, device from cloud_phones where state = 'ended' and end_reason = 'unreadable' and updated_at >= ? limit ?")
    .bind(now - UNREADABLE_STOP_RETRY_MS, CHECK_BATCH).all<CheckedPhone>();
  for (const row of rows.results ?? []) {
    if (isDeletedAccountKey(row.user_id)) continue;
    try {
      const where = whereOfRow(row);
      const stopped = await PHONE_PROVIDERS[where.provider].stop(env, row.user_id, row.phone_id, where).catch(() => null);
      if (!stopped?.ok) continue;
      await env.DB.prepare("update cloud_phones set end_reason = ? where phone_id = ? and end_reason = 'unreadable'")
        .bind(stopped.status === 404 ? "unread_gone" : "unreadable_stopped", row.phone_id).run();
      logCloud("cloud.phone_unreadable_stopped", { userId: row.user_id, phoneId: row.phone_id, status: stopped.status });
    } catch (error) {
      reportCloudFailure("cloud.phone_unreadable_stop_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }
}

/**
 * Every ten minutes: live phones are read from NoMac (a missed webhook can't
 * leave one counted forever) and held to what their account may use now
 * (`enforcePhoneAllowance`); each account that used its phone in the last day
 * hears the credit balance's warnings; old delivery ids are dropped.
 */
/** Reconciles unfinished start reservations (including deletion tombstones) with per-row claims and backoff rotation. */
async function reconcileStartReservations(env: CloudEnv, now: number): Promise<void> {
  const rows = (await env.DB.prepare(`
    select r.* from cloud_phone_start_reservations r
    left join cloud_accounts a on a.user_id = r.user_id
    where r.next_attempt_at <= ?
      and r.updated_at <= ?
      and (r.claim_until is null or r.claim_until < ?)
      and (a.phone_start_claim is null or a.phone_start_claim < ?)
    order by r.next_attempt_at asc, r.created_at asc limit 10
  `).bind(now, now - 2 * 60_000, now, now - PHONE_START_CLAIM_MS).all<StartReservationRow>()).results ?? [];
  const bumpBackoff = async (res: StartReservationRow, token: string): Promise<void> => {
    const attempts = (res.attempts ?? 0) + 1;
    const delayMs = Math.min(10 * 60_000, 60_000 * attempts);
    await env.DB.prepare(`
      update cloud_phone_start_reservations
      set attempts = ?, next_attempt_at = ?, claim_token = null, claim_until = null
      where user_id = ? and slot = ? and idempotency_key = ? and claim_token = ?
    `).bind(attempts, now + delayMs, res.user_id, res.slot, res.idempotency_key, token).run().catch(() => undefined);
  };
  for (const res of rows) {
    const claimToken = crypto.randomUUID();
    const claimed = await env.DB.prepare(`
      update cloud_phone_start_reservations
      set claim_token = ?, claim_until = ?
      where user_id = ? and slot = ? and idempotency_key = ?
        and (claim_until is null or claim_until < ?)
    `).bind(claimToken, now + 120_000, res.user_id, res.slot, res.idempotency_key, now).run();
    if ((claimed.meta?.changes ?? 0) !== 1) continue;
    try {
      const account = await env.DB.prepare("select user_id, deleted_at, plan, stripe_status, comp_plan from cloud_accounts where user_id = ?")
        .bind(res.user_id).first<{ user_id: string; deleted_at: number | null; plan: string; stripe_status: string | null; comp_plan: string | null }>();
      const isDeleted = res.deleted_tombstone === 1 || !account || account.deleted_at != null;
      const expired = res.created_at <= now - UNSURE_START_MS && res.updated_at <= now - UNSURE_START_MS;
      const requestedMinutes = res.requested_minutes && res.requested_minutes > 0 ? res.requested_minutes : CLOUD_PHONE_MAX_MINUTES;

      if (res.provider === "revyl") {
        const expectedDevice = res.device && isCloudPhoneDevice(res.device) ? res.device : null;
        // First check recorded `provider_phone_id` directly so sessions that already idled out and disappeared
        // from `/execution/device-sessions/active` are STILL recovered and billed (#6).
        let recoveredRevyl: PhoneSession | null = null;
        if (res.provider_phone_id) {
          const direct = await readRevylPhoneDetailed(env, res.user_id, res.provider_phone_id, null);
          if (direct.kind === "error") {
            await bumpBackoff(res, claimToken);
            continue;
          }
          if (direct.kind === "ok") {
            // Validate provider-reported device model on direct-ID recovery too (#14).
            if (direct.hasRawDeviceField && !direct.rawDevice) {
              await bumpBackoff(res, claimToken);
              continue;
            }
            const actualDevice = direct.rawDevice ?? expectedDevice;
            recoveredRevyl = { ...direct.session, ...(actualDevice ? { device: actualDevice } : {}) };
          }
        }
        if (!recoveredRevyl) {
          const found = await findUntrackedRevylSession(env, res.user_id, res.slot, { expectedDevice });
          if (found.kind === "error") {
            await bumpBackoff(res, claimToken);
            continue;
          }
          if (found.kind === "found") {
            recoveredRevyl = found.session;
          }
        }
        if (recoveredRevyl) {
          const orphan = recoveredRevyl;
          const isOrphanLive = LIVE_STATES.has(orphan.state);
          // Do not adopt a live Revyl orphan onto a slot while an account StoreKit mutation lock is held (#25).
          if (isOrphanLive && !isDeleted) {
            const skLocked = await env.DB.prepare("select 1 from cloud_phone_storekit_locks where user_id = ? and locked_until > ?")
              .bind(res.user_id, now).first();
            if (skLocked) {
              await bumpBackoff(res, claimToken);
              continue;
            }
          }
          if (isDeleted) {
            const stopped = isOrphanLive
              ? await PHONE_PROVIDERS.revyl.stop(env, res.user_id, orphan.id, { provider: "revyl", ref: orphan.ref ?? null, device: orphan.device ?? null })
                  .catch((): { ok: false } => ({ ok: false }))
              : { ok: true as const };
            const forgotten = await forgetRevylAccount(env, res.user_id).then(() => true, () => false);
            if (stopped.ok && forgotten && expired) {
              await env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
                .bind(res.user_id, res.slot, res.idempotency_key).run();
            } else {
              await bumpBackoff(res, claimToken);
            }
            continue;
          }
          const rateMilli = res.rate_milli ?? await phoneStartRate(env, res.user_id);
          const createdMs = isoMs(orphan.created_at) ?? res.created_at;
          const saved = await savePhone(env, res.user_id, { ...orphan, provider: "revyl" }, now, {
            free: accountRules({ plan: account.plan === "paid" ? "paid" : "free", stripe_status: account.stripe_status, comp_plan: account.comp_plan }) === "free",
            onlyLiveAccount: true,
            rateMilli,
            slot: res.slot,
            initialStopAt: isOrphanLive ? now : null,
            initialMaxEndAt: createdMs + requestedMinutes * 60_000,
            alongside: [
              env.DB.prepare(`
                delete from cloud_phone_start_reservations
                where user_id = ? and slot = ? and idempotency_key = ?
                  and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)
              `).bind(res.user_id, res.slot, res.idempotency_key, orphan.id, res.user_id),
              env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)")
                .bind(res.user_id, orphan.id, res.user_id),
            ],
          });
          if (saved) {
            if (isOrphanLive) await enforcePhoneAllowance(env, res.user_id, now);
          } else {
            await bumpBackoff(res, claimToken);
          }
          continue;
        }
        // Only clear an unresolved Revyl reservation on empty scan AFTER the full UNSURE_START_MS window (#6)!
        if (expired) {
          if (isDeleted) {
            const forgotten = await forgetRevylAccount(env, res.user_id).then(() => true, () => false);
            if (!forgotten) {
              await bumpBackoff(res, claimToken);
              continue;
            }
          }
          await env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
            .bind(res.user_id, res.slot, res.idempotency_key).run();
        } else {
          await bumpBackoff(res, claimToken);
        }
      } else if (res.provider === "nomac" && env.NOMAC_API_KEY?.trim()) {
        const label = res.label ?? await resolvedPhoneLabelFor(res.user_id, res.slot);
        if (!label) {
          if (expired) {
            await env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
              .bind(res.user_id, res.slot, res.idempotency_key).run();
          } else {
            await bumpBackoff(res, claimToken);
          }
          continue;
        }
        const listed = await nomac(env, "GET", `/api/v1/simulator/sessions?${new URLSearchParams({ label, limit: "20" }).toString()}`).catch(() => ({ status: 504, body: null }));
        if (listed.status !== 200) {
          await bumpBackoff(res, claimToken);
          continue;
        }
        const sessions = Array.isArray(listed.body?.sessions) ? (listed.body.sessions as unknown[]).map(sessionOf) : [];
        let adopted = false;
        for (const session of sessions) {
          if (!session) continue;
          const isLive = LIVE_STATES.has(session.state);
          const sessionCreatedMs = isoMs(session.created_at);
          // Reconcile BOTH live sessions AND recently completed sessions (including ones without `created_at`) (#1, #6)!
          if (!isLive && sessionCreatedMs != null && sessionCreatedMs < res.created_at - 60_000) continue;
          const exists = await env.DB.prepare("select 1 from cloud_phones where phone_id = ?").bind(session.id).first();
          if (exists) continue;
          if (isDeleted) {
            const nomacOutcome = await forgetNomacLabelDetailed(env, label).catch(() => "failed" as const);
            const retainUntil = Math.max(now, res.created_at + UNSURE_START_MS);
            const confirmedPostWindow = expired && (nomacOutcome === "deleted" || nomacOutcome === "not_found");
            await env.DB.batch([
              ...(confirmedPostWindow
                ? []
                : [env.DB.prepare(`
                    insert into cloud_phone_label_deletes (label, created_at, retain_until, attempts, next_attempt_at)
                    values (?, ?, ?, 0, ?)
                    on conflict(label) do update set retain_until = max(cloud_phone_label_deletes.retain_until, excluded.retain_until), next_attempt_at = min(cloud_phone_label_deletes.next_attempt_at, excluded.next_attempt_at)
                  `).bind(label, now, retainUntil, Math.min(retainUntil, now + 60_000))]),
              env.DB.prepare("delete from cloud_phone_slots where user_id = ? and slot = ?").bind(res.user_id, res.slot),
              ...(confirmedPostWindow
                ? [env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?").bind(res.user_id, res.slot, res.idempotency_key)]
                : []),
            ]);
            if (!confirmedPostWindow) await bumpBackoff(res, claimToken);
            adopted = true;
            break;
          }
          const rateMilli = res.rate_milli ?? await phoneStartRate(env, res.user_id);
          const createdMs = sessionCreatedMs ?? res.created_at;
          const saved = await savePhone(env, res.user_id, { ...session, provider: "nomac" }, now, {
            free: accountRules({ plan: account.plan === "paid" ? "paid" : "free", stripe_status: account.stripe_status, comp_plan: account.comp_plan }) === "free",
            onlyLiveAccount: true,
            rateMilli,
            slot: res.slot,
            initialStopAt: isLive ? now : null,
            initialMaxEndAt: createdMs + requestedMinutes * 60_000,
            alongside: [
              env.DB.prepare(`
                delete from cloud_phone_start_reservations
                where user_id = ? and slot = ? and idempotency_key = ?
                  and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)
              `).bind(res.user_id, res.slot, res.idempotency_key, session.id, res.user_id),
              env.DB.prepare("update cloud_accounts set phone_allowance_gen = phone_allowance_gen + 1 where user_id = ? and exists (select 1 from cloud_phones where phone_id = ? and user_id = ?)")
                .bind(res.user_id, session.id, res.user_id),
            ],
          });
          if (saved) {
            if (isLive) await enforcePhoneAllowance(env, res.user_id, now);
            adopted = true;
          } else {
            await bumpBackoff(res, claimToken);
          }
          break;
        }
        if (!adopted) {
          if (expired) {
            if (isDeleted) {
              // Require a final label deletion after the uncertainty window before dropping the deletion tombstone (#1).
              const finalOutcome = await forgetNomacLabelDetailed(env, label).catch(() => "failed" as const);
              if (finalOutcome === "failed") {
                await bumpBackoff(res, claimToken);
                continue;
              }
            }
            await env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
              .bind(res.user_id, res.slot, res.idempotency_key).run();
          } else {
            await bumpBackoff(res, claimToken);
          }
        }
      } else if (expired) {
        await env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and idempotency_key = ?")
          .bind(res.user_id, res.slot, res.idempotency_key).run();
      } else {
        await bumpBackoff(res, claimToken);
      }
    } catch (error) {
      await bumpBackoff(res, claimToken);
      reportCloudFailure("cloud.phone_reservation_reconcile_failed", { userId: res.user_id, slot: res.slot, message: error instanceof Error ? error.message : "unknown" });
    }
  }
}

/** Open builds asked about in one minute tick, and how many at once. */
const BUILDS_PER_TICK = 50;
const BUILDS_AT_ONCE = 5;

/**
 * The minute tick's open builds, of every kind: Revyl is asked how each is
 * doing, so one that nobody follows (DAEX closed, a status read lost) still
 * charges what it ran, ends, and counts on the unverified total as it runs.
 * Picked at random, so one that keeps failing never holds up the rest.
 */
export async function reconcileOpenBuilds(env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  const rows = (await env.DB.prepare("select * from cloud_phone_builds where ended_at is null order by random() limit ?").bind(BUILDS_PER_TICK).all<PhoneBuildRow>()).results ?? [];
  for (let at = 0; at < rows.length; at += BUILDS_AT_ONCE) {
    await Promise.all(rows.slice(at, at + BUILDS_AT_ONCE).map((row) =>
      reconcileBuild(env, row, now, (end, job) => buildEndedFor(env, row.user_id, end, job, now, waitUntil)).catch((error: unknown) => {
        reportCloudFailure("cloud.phone_build_check_failed", { userId: row.user_id, message: error instanceof Error ? error.message : "unknown" }, "cloud-builds");
      })));
  }
}

/**
 * TestFlight builds whose App Store Connect key is still at Revyl: normally
 * it goes as the build ends (`endBuild`); here a delete that failed is tried
 * again. A few accounts a run, picked at random so one that keeps failing
 * never holds up the rest.
 */
async function endUnfollowedReleases(env: CloudEnv, now: number): Promise<void> {
  const rows = await env.DB.prepare("select user_id from cloud_phone_builds where secret_ref is not null group by user_id order by random() limit 20").all<{ user_id: string }>();
  for (const { user_id: userId } of rows.results ?? []) {
    if (isDeletedAccountKey(userId)) continue;
    try {
      await reconcileActiveRevylBuild(env, userId, now, (end, job) => buildEndedFor(env, userId, end, job, now));
      const workspace = await knownWorkspace(env, userId);
      if (workspace) await dropEndedReleaseSecrets(env, workspace);
    } catch (error) {
      reportCloudFailure("cloud.phone_release_check_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    }
  }
}

/** Finished builds that aren't on record for reuse yet (Revyl couldn't confirm the app then) are read once more, and old records go. */
async function recordFinishedBuilds(env: CloudEnv, now: number): Promise<void> {
  try {
    for (const row of await unrecordedBuilds(env, now, 10)) {
      const workspace = row.job && UUID.test(row.job) && !isDeletedAccountKey(row.user_id) ? await knownWorkspace(env, row.user_id) : null;
      if (!workspace) continue;
      const status = await workspaceJson(env, workspace, "GET", `/apps/remote/${encodeURIComponent(row.job!)}/status`);
      if (status.status === 200) await recordBuild(env, workspace, row, status.body, now);
    }
    await pruneBuildCache(env, now);
  } catch (error) {
    reportCloudFailure("cloud.phone_build_cache_check_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-builds");
  }
}

export async function runPhoneChecks(env: CloudEnv, now: number): Promise<void> {
  if (!anyProviderKey(env)) return;
  await reconcileStartReservations(env, now);
  // Before the live phones, so a phone this check ends unread waits for the next one to be asked again.
  await retryUnreadableStops(env, now);
  const live = await env.DB.prepare("select phone_id, user_id, created_at, updated_at, provider_seen_at, provider, provider_ref, device from cloud_phones where state = 'live' order by coalesce(provider_seen_at, updated_at) limit ?")
    .bind(CHECK_BATCH).all<Pick<PhoneRow, "phone_id" | "user_id" | "created_at" | "updated_at" | "provider_seen_at" | "provider" | "provider_ref" | "device">>();
  for (const row of live.results ?? []) {
    if (isDeletedAccountKey(row.user_id)) continue;
    const lastSeen = row.provider_seen_at ?? row.updated_at;
    // A phone read in the last few minutes (a pane open, a webhook) is fresh enough.
    if (now - lastSeen < 5 * 60_000 && now - row.created_at < LIVE_STALE_MS) continue;
    try {
      const read = await readPhone(env, row.user_id, row.phone_id, whereOfRow(row));
      if (read) await savePhone(env, row.user_id, read.session, now);
      // Its provider didn't answer for it: after a while it ends at the last time it was known (`checkUnreadPhone`).
      else await checkUnreadPhone(env, row, now);
    } catch (error) {
      reportCloudFailure("cloud.phone_check_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }
  // A Revyl phone saved as ended on its stop had only an estimate then: its final time is read once more.
  const settling = await env.DB.prepare("select phone_id, user_id, created_at, updated_at, provider, provider_ref, device from cloud_phones where state = 'ended' and provider = 'revyl' and ended_at >= ? limit ?")
    .bind(now - 15 * 60_000, CHECK_BATCH).all<Pick<PhoneRow, "phone_id" | "user_id" | "created_at" | "updated_at" | "provider" | "provider_ref" | "device">>();
  for (const row of settling.results ?? []) {
    if (isDeletedAccountKey(row.user_id)) continue;
    try {
      const read = await readPhone(env, row.user_id, row.phone_id, whereOfRow(row));
      if (read) await savePhone(env, row.user_id, read.session, now);
    } catch (error) {
      reportCloudFailure("cloud.phone_check_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }
  for (const userId of new Set((live.results ?? []).map((row) => row.user_id))) {
    if (isDeletedAccountKey(userId)) continue;
    try {
      await enforcePhoneAllowance(env, userId, now);
    } catch (error) {
      reportCloudFailure("cloud.phone_allowance_check_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    }
  }

  const active = await env.DB.prepare("select distinct user_id from cloud_phones where updated_at >= ? limit ?").bind(now - 24 * 60 * 60_000, CHECK_BATCH).all<{ user_id: string }>();
  for (const { user_id: userId } of active.results ?? []) {
    if (isDeletedAccountKey(userId)) continue;
    try {
      const account = await loadAccount(env, userId, now);
      if ((await phoneAccess(env, userId)).access !== "on") continue;
      // The phone has no minutes of its own: the balance's emails warn (an account with no computer in
      // the minute tick hears them only from here).
      const { liveUsedMilli: live } = await phoneCreditsFor(env, account, now);
      await warnHours(env, account, hoursState(account, live), live, now, hasNoFreePlan(account));
    } catch (error) {
      reportCloudFailure("cloud.phone_warning_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
    }
  }

  await endUnfollowedReleases(env, now);
  await recordFinishedBuilds(env, now);
  await drainPendingLabelDeletes(env, now);
  await env.DB.prepare("delete from cloud_nomac_deliveries where received_at < ?").bind(now - DELIVERY_KEEP_MS).run();
}

/** A deleted account's open builds end now with the time Revyl confirms, or the time they were seen to run. Never fails the deletion. */
async function settleBuildsOfDeleted(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    await reconcileActiveRevylBuild(env, userId, now, async () => undefined);
    const open = (await env.DB.prepare("select * from cloud_phone_builds where user_id = ? and ended_at is null").bind(userId).all<PhoneBuildRow>()).results ?? [];
    for (const row of open) {
      const ran = row.run_started_at != null ? Math.ceil((now - row.run_started_at) / 1000) : 0;
      await settleBuildAtEnd(env, row, null, { outcome: "account_deleted", costSeconds: Math.min(REVYL_BUILD_MAX_SECONDS, Math.max(row.metered_seconds, ran)) }, now);
    }
  } catch (error) {
    reportCloudFailure("cloud.phone_build_settle_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-builds");
  }
}

/**
 * An account's deletion: its phone stops, NoMac forgets what it kept for the
 * label (saved states, replays, workspace), and it leaves the beta list. Its
 * `cloud_phones` rows are re-keyed by `accountDeletion.ts` (the cost report
 * keeps them). NoMac's billing records stay under the label (an id, never an
 * email). Throws while NoMac still saves the last phone's replay, so the
 * deletion is retried.
 */
export async function deleteAccountPhone(env: Pick<CloudEnv, "DB" | "NOMAC_API_KEY" | "REVYL_PARTNER_API_KEY" | "CLOUD_PHONE_ACCESS">, userId: string): Promise<void> {
  const now = Date.now();
  // Its open builds first, while Revyl can still say what they ran: each charges and counts its time, then ends here.
  await settleBuildsOfDeleted(env as CloudEnv, userId, now);
  // Revyl first: disconnecting the workspace stops its phones and revokes its credentials. Its failure
  // never blocks NoMac's cleanup; it is thrown after, so the deletion is retried.
  let revylFailure: unknown = null;
  await forgetRevylAccount(env, userId).catch((error: unknown) => {
    revylFailure = error;
  });
  const [slotRowsRes, journalSlotRowsRes, reservationRowsRes, unsureRow] = await Promise.all([
    env.DB.prepare("select distinct slot from cloud_phones where user_id = ? and provider = 'nomac'").bind(userId).all<{ slot: string | null }>(),
    env.DB.prepare("select slot, nomac_label from cloud_phone_slots where user_id = ?").bind(userId).all<{ slot: string; nomac_label: string | null }>(),
    env.DB.prepare("select slot, provider, label, updated_at from cloud_phone_start_reservations where user_id = ?").bind(userId).all<{ slot: string; provider: string; label: string | null; updated_at: number }>(),
    env.DB.prepare("select phone_start_unsure, phone_start_unsure_at from cloud_accounts where user_id = ?").bind(userId).first<Pick<AccountRow, "phone_start_unsure" | "phone_start_unsure_at">>(),
  ]);
  const slotRows = slotRowsRes.results ?? [];
  const journalSlotRows = journalSlotRowsRes.results ?? [];
  const allReservations = reservationRowsRes.results ?? [];
  const nomacReservations = allReservations.filter((r) => r.provider === "nomac");
  const unsure = unsureRow ? unsureStartOf(unsureRow, now) : null;
  const inFlightNomacReservations = nomacReservations.filter((r) => r.updated_at > now - UNSURE_START_MS);
  const hasInFlightNomac = inFlightNomacReservations.length > 0 || unsure?.provider === "nomac";
  const hadPhone = slotRows.length > 0 || journalSlotRows.length > 0 || nomacReservations.length > 0 || unsure?.provider === "nomac";
  const inBeta = await env.DB.prepare("select 1 from cloud_phone_beta where user_id = ?").bind(userId).first();
  const slots = new Set<string>([
    CLOUD_PHONE_DEFAULT_SLOT,
    ...slotRows.map((row) => row.slot || CLOUD_PHONE_DEFAULT_SLOT),
    ...journalSlotRows.map((row) => row.slot || CLOUD_PHONE_DEFAULT_SLOT),
    ...nomacReservations.map((row) => row.slot || CLOUD_PHONE_DEFAULT_SLOT),
    ...(unsure?.provider === "nomac" ? [unsure.slot] : []),
  ]);
  // NoMac is skipped only for an account that could never have started a phone. One that could
  // may have a phone with no row (its start's answer was lost), so its labels are always cleaned.
  const cleanedLabels: string[] = [];
  const retainedLabels: string[] = [];
  const retainUntil = now + UNSURE_START_MS;
  if (hadPhone || inBeta || phoneAccessSetting(env) === "all") {
    // No key: a phone with a row means data at NoMac, tried again later; none means no phone could start here.
    if (env.NOMAC_API_KEY?.trim()) {
      const labels = new Set<string>();
      for (const row of journalSlotRows) {
        if (row.nomac_label) labels.add(row.nomac_label);
      }
      for (const row of nomacReservations) {
        if (row.label) labels.add(row.label);
      }
      for (const slot of slots) {
        const direct = phoneLabelFor(userId, slot);
        if (direct) labels.add(direct);
        const resolved = await resolvedPhoneLabelFor(userId, slot);
        if (resolved) labels.add(resolved);
      }
      for (const label of labels) {
        await forgetNomacLabelDetailed(env, label);
        // When an uncertain NoMac start is still in flight, even an early 204/2xx or 404 cannot prove
        // the in-flight start won't materialize afterward: retain the obligation through `retainUntil` (#1).
        if (hasInFlightNomac) {
          retainedLabels.push(label);
        } else {
          cleanedLabels.push(label);
        }
      }
    } else if (hadPhone) {
      throw new Error("phone_cleanup_no_key");
    }
  }
  // Keep in-flight reservations as deletion tombstones until their dispatch window expires (#1),
  // while immediately deleting expired reservations, beta grants, and slot journals.
  await env.DB.batch([
    env.DB.prepare("delete from cloud_phone_beta_pending where email in (select lower(trim(email)) from cloud_phone_beta where user_id = ? and email is not null)").bind(userId),
    env.DB.prepare("delete from cloud_phone_beta where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_phone_slots where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and updated_at <= ?").bind(userId, now - UNSURE_START_MS),
    env.DB.prepare("update cloud_phone_start_reservations set deleted_tombstone = 1, next_attempt_at = ? where user_id = ? and updated_at > ?").bind(now + 60_000, userId, now - UNSURE_START_MS),
    ...cleanedLabels.map((label) => env.DB.prepare("delete from cloud_phone_label_deletes where label = ?").bind(label)),
    ...retainedLabels.map((label) => env.DB.prepare(`
      insert into cloud_phone_label_deletes (label, created_at, retain_until, attempts, next_attempt_at)
      values (?, ?, ?, 0, ?)
      on conflict(label) do update set retain_until = max(cloud_phone_label_deletes.retain_until, excluded.retain_until), next_attempt_at = min(cloud_phone_label_deletes.next_attempt_at, excluded.next_attempt_at)
    `).bind(label, now, retainUntil, now + 60_000)),
  ]);
  if (revylFailure) throw revylFailure;
}
