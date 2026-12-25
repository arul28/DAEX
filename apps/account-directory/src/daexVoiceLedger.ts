import * as Sentry from "@sentry/cloudflare";
import { VOICE_CALL_LIMIT_MS } from "../../desktop/src/shared/codexVoice";
import { DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS } from "../../desktop/src/shared/daexVoiceProtocol";
import { utcDayKey } from "./sinkUtils";

/**
 * D1 budget, admission-hold, revocation, settlement, cleanup, and account
 * deletion accounting for DAEX Voice (`voice_usage_days` + `voice_sessions`).
 */

/** Fleet-wide aggregate row in `voice_usage_days`; Clerk user ids never collide with this. */
export const VOICE_FLEET_ROW = "__all__";
const KEEP_DAYS = 45;

// Bounded per-call spend hold at admission ($0.25, about 10 minutes of audio both
// ways, the longest call), tracked separately from settled `estimated_cost_micros`
// in `voice_usage_days.reserved_cost_micros`.
// Daily USD limits (`DAEX_VOICE_DAILY_*_CAP_USD`) act as admission thresholds
// (settled spend is recorded truthfully once a live call ends, and blocks new
// calls once `estimated + reserved + hold > threshold`). Google's Live
// Interactions `auth_tokens` enforce `expire_time` as a hard deadline ("messages
// rejected after this time"), so a hold expires 5 minutes after its token. A
// client reports at hangup and retries for about a minute at most.
export const DEFAULT_RESERVED_CALL_SPEND_MICROS = 250_000;
const VOICE_FLOOR_WINDOW_SECONDS = Math.max(1, Math.floor(VOICE_CALL_LIMIT_MS / 1_000));
export const EXPIRED_HOLD_MS = (DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS + 5 * 60) * 1000;
const SESSION_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const REVOKE_DB_RETRY_DELAYS_MS = [50, 150] as const;

// Initial admission hold for a session row (legacy rows minted before migration
// 0157 have initial_hold_micros = 0 and fall back to reserved/provisional).
const sqlInitialHold = (p = ""): string =>
  `case when ${p}initial_hold_micros > 0 then ${p}initial_hold_micros else max(${p}reserved_cost_micros, ${p}provisional_cost_micros) end`;

// Minimum spend floor (micro-dollars) for a token confirmed revoked at
// `revokedExpr`: pro-rated across the 10-minute call window, capped at the
// admission hold. Same-second cancel (<1s) floors to 0; >=10m floors to full hold.
const sqlRevokedFloor = (revokedExpr: string, p = ""): string =>
  `cast(((${sqlInitialHold(p)} * min(${VOICE_FLOOR_WINDOW_SECONDS}, max(0, cast((${revokedExpr} - ${p}created_at) / 1000 as integer))) + ${Math.floor(VOICE_FLOOR_WINDOW_SECONDS / 2)}) / ${VOICE_FLOOR_WINDOW_SECONDS}) as integer)`;

// Spend already booked on a settled row. Covers both new-Worker settlements
// (`settled_cost_micros`) and old-Worker settlements made during the
// migrate-before-deploy window (which reduced `reserved_cost_micros` without
// populating `settled_cost_micros`).
const sqlBookedSettledCost = (p = ""): string =>
  `max(${p}settled_cost_micros, max(0, ${p}initial_hold_micros - ${p}reserved_cost_micros))`;

// Additional spend to book against a remaining hold when a settled session is
// later revoked or expires after having already reported lower spend.
const sqlRevokedShortfall = (revokedExpr: string, p = ""): string =>
  `min(${p}reserved_cost_micros, max(0, (${sqlRevokedFloor(revokedExpr, p)}) - ${sqlBookedSettledCost(p)}))`;

// Spend to book when releasing a remaining hold on expiry or account deletion:
// - Unsettled (`settled_at is null`): full remaining hold counts as spend.
// - Pre-0157 settled (`initial_hold_micros = 0`) or rolling-deploy rows
//   (`auth_token_hash is null`, where the old Worker could not save `revoked_at`):
//   release residual hold at 0 so honest deploy-window calls are not overcharged.
// - New-Worker settled & unrevoked (`auth_token_hash is not null`): full remaining hold.
// - Settled & revoked with residual hold (rolling-deploy split-brain): revoked shortfall.
const sqlReleaseHoldCharge = (p = ""): string => `case
  when ${p}settled_at is null then ${p}reserved_cost_micros
  when ${p}initial_hold_micros = 0 then 0
  when ${p}revoked_at is null then case when ${p}auth_token_hash is not null then ${p}reserved_cost_micros else 0 end
  else ${sqlRevokedShortfall(`${p}revoked_at`, p)}
end`;

// Effective settled spend for `/voice/usage`:
// - Confirmed revoked: at least the pro-rated floor for how long the token lived.
// - Unrevoked after hold/token expiry: at least the full admission hold (never erases provisional spend).
// - Unrevoked while token is still active: reported spend now; residual hold stays locked until revoke or cron.
const sqlUsageEffectiveCost = (reportedExpr: string, cutoffExpr: string): string => `case
  when revoked_at is not null then max(${reportedExpr}, ${sqlRevokedFloor("revoked_at")})
  when provisional_cost_micros > 0 or created_at <= ${cutoffExpr} then max(${reportedExpr}, ${sqlInitialHold()})
  else ${reportedExpr}
end`;

// Portion of `reserved_cost_micros` released by `/voice/usage`:
// Full release only once the token is confirmed dead or expired; otherwise keep the residual hold.
const sqlUsageReservedRelease = (cutoffExpr: string, reportedExpr: string): string => `case
  when revoked_at is not null or provisional_cost_micros > 0 or created_at <= ${cutoffExpr} then reserved_cost_micros
  else min(reserved_cost_micros, ${reportedExpr})
end`;

/** Synthetic `voice_usage_days.user_id` row key for voice preview rate limits. */
export function voiceSampleRowKey(userId: string): string {
  return `sample:${userId}`;
}

export type DaexVoiceUsagePayload = {
  durationSeconds: number;
  inputAudioTokens: number;
  inputVideoTokens: number;
  inputTextTokens: number;
  cachedInputTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
  groundedSearches: number;
};

export type DayUsageRow = { calls: number; estimated_cost_micros: number; reserved_cost_micros: number };

export async function readDayUsage(db: D1Database, day: string, row: string): Promise<DayUsageRow> {
  const result = await db.prepare(
    "select calls, estimated_cost_micros, reserved_cost_micros from voice_usage_days where day = ? and user_id = ?",
  ).bind(day, row).first<DayUsageRow>();
  return {
    calls: Number(result?.calls ?? 0) || 0,
    estimated_cost_micros: Number(result?.estimated_cost_micros ?? 0) || 0,
    reserved_cost_micros: Number(result?.reserved_cost_micros ?? 0) || 0,
  };
}

export async function claimCallSlot(
  db: D1Database,
  day: string,
  row: string,
  callCap: number,
  spendCapMicros: number,
  reservedMicros: number,
  nowMs: number,
): Promise<boolean> {
  if (callCap <= 0 || spendCapMicros <= 0) return false;
  const reserve = Math.max(0, Math.floor(reservedMicros));
  if (reserve > spendCapMicros) return false;
  const result = await db.prepare(
    reserve > 0
      ? `
        insert into voice_usage_days (day, user_id, calls, reserved_cost_micros, updated_at)
        values (?, ?, 1, ?, ?)
        on conflict(day, user_id) do update set
          calls = calls + 1,
          reserved_cost_micros = reserved_cost_micros + excluded.reserved_cost_micros,
          updated_at = excluded.updated_at
        where calls < ? and estimated_cost_micros + reserved_cost_micros + excluded.reserved_cost_micros <= ?
      `
      : `
        insert into voice_usage_days (day, user_id, calls, reserved_cost_micros, updated_at)
        values (?, ?, 1, 0, ?)
        on conflict(day, user_id) do update set
          calls = calls + 1,
          updated_at = excluded.updated_at
        where calls < ? and estimated_cost_micros + reserved_cost_micros < ?
      `,
  ).bind(...(reserve > 0 ? [day, row, reserve, nowMs, callCap, spendCapMicros] : [day, row, nowMs, callCap, spendCapMicros])).run();
  return (result.meta?.changes ?? 0) === 1;
}

export async function refundCallSlot(
  db: D1Database,
  day: string,
  row: string,
  reservedMicros: number,
  nowMs: number,
): Promise<void> {
  const reserve = Math.max(0, Math.floor(reservedMicros));
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await db.prepare(
        "update voice_usage_days set calls = max(0, calls - 1), reserved_cost_micros = max(0, reserved_cost_micros - ?), updated_at = ? where day = ? and user_id = ?",
      ).bind(reserve, nowMs, day, row).run();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  Sentry.captureException(lastError, {
    level: "warning",
    fingerprint: ["daex_voice", "refund_slot_failed"],
    tags: { "voice.route": "session" },
  });
}

function prepareReleaseSessionHoldStmt(
  db: D1Database,
  args: {
    interactionId: string;
    userId: string;
    day: string;
    updatedAtMs: number;
    sessionWhere: string;
    chargeExpr: string;
  },
): D1PreparedStatement {
  return db.prepare(`
    update voice_usage_days
    set reserved_cost_micros = max(
      0,
      reserved_cost_micros - coalesce(
        (select reserved_cost_micros from voice_sessions where ${args.sessionWhere}),
        0
      )
    ),
    estimated_cost_micros = estimated_cost_micros + coalesce(
      (select ${args.chargeExpr} from voice_sessions where ${args.sessionWhere}),
      0
    ),
    updated_at = ?3
    where day = ?4 and user_id in (?2, ?5)
  `).bind(args.interactionId, args.userId, args.updatedAtMs, args.day, VOICE_FLEET_ROW);
}

/**
 * Persists confirmed token revocation and reconciles any residual hold if
 * `/voice/usage` already settled in parallel. Retries transient D1 failures
 * in-request so shipped clients that do not retry `/voice/revoke` still save
 * `revoked_at`; reports persistent failures to Sentry and returns `false`.
 */
export async function persistSessionRevocation(
  db: D1Database,
  args: { interactionId: string; userId: string; day: string; revokedAtMs: number },
): Promise<boolean> {
  // Legacy rows already settled before migration 0157 have `initial_hold_micros = 0`
  // and no recorded `settled_cost_micros`; release their residual hold without double-charging.
  const extraCharge = (revokedExpr: string): string => `case
    when initial_hold_micros > 0 then ${sqlRevokedShortfall(revokedExpr)}
    else 0
  end`;
  const runBatch = () => db.batch([
    prepareReleaseSessionHoldStmt(db, {
      interactionId: args.interactionId,
      userId: args.userId,
      day: args.day,
      updatedAtMs: args.revokedAtMs,
      sessionWhere: "interaction_id = ?1 and user_id = ?2 and revoked_at is null and settled_at is not null and reserved_cost_micros > 0",
      chargeExpr: extraCharge("?3"),
    }),
    db.prepare(`
      update voice_sessions
      set revoked_at = ?1,
        settled_cost_micros = case
          when settled_at is not null and reserved_cost_micros > 0 then settled_cost_micros + ${extraCharge("?1")}
          else settled_cost_micros
        end,
        reserved_cost_micros = case when settled_at is not null then 0 else reserved_cost_micros end
      where interaction_id = ?2 and user_id = ?3 and revoked_at is null
    `).bind(args.revokedAtMs, args.interactionId, args.userId),
  ]);
  let lastError: unknown = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await runBatch();
      return true;
    } catch (error) {
      lastError = error;
      const delayMs = REVOKE_DB_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  Sentry.captureException(lastError, {
    level: "error",
    fingerprint: ["daex_voice", "revoke_persist_failed"],
    tags: { "voice.route": "revoke" },
  });
  return false;
}

/**
 * Conditionally upserts settled usage and reconciles the session's admission
 * hold (`reserved_cost_micros`) and any expired `provisional_cost_micros`.
 */
function prepareConditionalUsageStmt(
  db: D1Database,
  day: string,
  row: string,
  interactionId: string,
  ownerUserId: string,
  usage: DaexVoiceUsagePayload,
  reportedCostMicros: number,
  tokenExpiryCutoffMs: number,
  nowMs: number,
): D1PreparedStatement {
  const reported = Math.max(0, Math.floor(reportedCostMicros));
  return db.prepare(`
    insert into voice_usage_days (
      day, user_id, calls, duration_seconds,
      input_audio_tokens, input_video_tokens, input_text_tokens,
      cached_input_tokens, output_audio_tokens, output_text_tokens, grounded_searches,
      estimated_cost_micros, reserved_cost_micros, updated_at
    )
    select ?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
      ${sqlUsageEffectiveCost("?11", "?12")},
      0, ?13
    from voice_sessions
    where interaction_id = ?14 and user_id = ?15 and settled_at is null
    on conflict(day, user_id) do update set
      duration_seconds = duration_seconds + excluded.duration_seconds,
      input_audio_tokens = input_audio_tokens + excluded.input_audio_tokens,
      input_video_tokens = input_video_tokens + excluded.input_video_tokens,
      input_text_tokens = input_text_tokens + excluded.input_text_tokens,
      cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
      output_audio_tokens = output_audio_tokens + excluded.output_audio_tokens,
      output_text_tokens = output_text_tokens + excluded.output_text_tokens,
      grounded_searches = grounded_searches + excluded.grounded_searches,
      estimated_cost_micros = max(
        0,
        estimated_cost_micros - coalesce(
          (select provisional_cost_micros from voice_sessions where interaction_id = ?14 and user_id = ?15 and settled_at is null),
          0
        )
      ) + excluded.estimated_cost_micros,
      reserved_cost_micros = max(
        0,
        reserved_cost_micros - coalesce(
          (select ${sqlUsageReservedRelease("?12", "?11")} from voice_sessions where interaction_id = ?14 and user_id = ?15 and settled_at is null),
          0
        )
      ),
      updated_at = excluded.updated_at
  `).bind(
    day,
    row,
    usage.durationSeconds,
    usage.inputAudioTokens,
    usage.inputVideoTokens,
    usage.inputTextTokens,
    usage.cachedInputTokens,
    usage.outputAudioTokens,
    usage.outputTextTokens,
    usage.groundedSearches,
    reported,
    tokenExpiryCutoffMs,
    nowMs,
    interactionId,
    ownerUserId,
  );
}

/**
 * Atomically settles a voice session's usage on both the user and `__all__`
 * fleet rows, returning `{ duplicate: true }` if already settled.
 */
export async function settleSessionUsage(
  db: D1Database,
  args: {
    interactionId: string;
    userId: string;
    day: string;
    usage: DaexVoiceUsagePayload;
    reportedCostMicros: number;
    tokenExpiryCutoffMs: number;
    settledAtMs: number;
  },
): Promise<{ duplicate: true } | { duplicate: false; committedCostMicros: number }> {
  const reported = Math.max(0, Math.floor(args.reportedCostMicros));
  const results = await db.batch([
    prepareConditionalUsageStmt(
      db,
      args.day,
      args.userId,
      args.interactionId,
      args.userId,
      args.usage,
      reported,
      args.tokenExpiryCutoffMs,
      args.settledAtMs,
    ),
    prepareConditionalUsageStmt(
      db,
      args.day,
      VOICE_FLEET_ROW,
      args.interactionId,
      args.userId,
      args.usage,
      reported,
      args.tokenExpiryCutoffMs,
      args.settledAtMs,
    ),
    db.prepare(`
      update voice_sessions
      set settled_at = ?1,
        initial_hold_micros = ${sqlInitialHold()},
        settled_cost_micros = ${sqlUsageEffectiveCost("?2", "?3")},
        provisional_cost_micros = 0,
        reserved_cost_micros = max(0, reserved_cost_micros - (${sqlUsageReservedRelease("?3", "?2")}))
      where interaction_id = ?4 and user_id = ?5 and settled_at is null
      returning settled_cost_micros
    `).bind(args.settledAtMs, reported, args.tokenExpiryCutoffMs, args.interactionId, args.userId),
  ]);
  const settledRow = results[2]?.results?.[0] as { settled_cost_micros?: number } | undefined;
  if (!settledRow) return { duplicate: true };
  const committed = settledRow.settled_cost_micros;
  return {
    duplicate: false,
    committedCostMicros: typeof committed === "number" && Number.isFinite(committed) ? committed : reported,
  };
}

/**
 * Prepared statements for `forgetDeletedAccountComputers` (`accountDeletion.ts`)
 * so account erasure clears user voice rows while moving any unsettled or
 * unrevoked residual holds into the fleet total atomically.
 */
export function voiceAccountDeletionStatements(db: D1Database, userId: string): D1PreparedStatement[] {
  return [
    db.prepare("delete from voice_usage_days where user_id in (?, ?)").bind(userId, voiceSampleRowKey(userId)),
    db.prepare(`
      update voice_usage_days set
        reserved_cost_micros = max(0, reserved_cost_micros - (
          select coalesce(sum(s.reserved_cost_micros), 0) from voice_sessions s where s.user_id = ?1 and s.day = voice_usage_days.day
        )),
        estimated_cost_micros = estimated_cost_micros + (
          select coalesce(sum(${sqlReleaseHoldCharge("s.")}), 0) from voice_sessions s
          where s.user_id = ?1 and s.day = voice_usage_days.day and s.reserved_cost_micros > 0
        )
      where user_id = ?2 and day in (select day from voice_sessions where user_id = ?1)
    `).bind(userId, VOICE_FLEET_ROW),
    db.prepare("delete from voice_sessions where user_id = ?").bind(userId),
  ];
}

/**
 * One line for the owner's daily cost report (`costReport.ts`): month-to-date
 * DAEX Voice calls, active minutes, Google searches, and estimated Gemini
 * spend. Null when no voice calls ran this month.
 */
export async function voiceReportLine(
  env: { DB: D1Database },
  monthStart: string,
  day: string,
): Promise<string | null> {
  const row = await env.DB.prepare(`
    select coalesce(sum(calls), 0) as calls,
      coalesce(sum(duration_seconds), 0) as duration_seconds,
      coalesce(sum(grounded_searches), 0) as grounded_searches,
      coalesce(sum(estimated_cost_micros), 0) as cost_micros
    from voice_usage_days
    where user_id = ? and day >= ? and day <= ?
  `).bind(VOICE_FLEET_ROW, monthStart, day).first<{
    calls: number;
    duration_seconds: number;
    grounded_searches: number;
    cost_micros: number;
  }>();
  const calls = Number(row?.calls ?? 0) || 0;
  const durationSeconds = Number(row?.duration_seconds ?? 0) || 0;
  const costMicros = Number(row?.cost_micros ?? 0) || 0;
  if (calls === 0 && durationSeconds === 0 && costMicros === 0) return null;
  const minutes = Math.round(durationSeconds / 60);
  const usd = `$${(costMicros / 1_000_000).toFixed(2)}`;
  const searches = Number(row?.grounded_searches ?? 0) || 0;
  const searchPart = searches > 0 ? ` including ${searches} Google ${searches === 1 ? "search" : "searches"}` : "";
  return `DAEX Voice this month through ${day}: ${calls} ${calls === 1 ? "call" : "calls"}, ${minutes} ${minutes === 1 ? "minute" : "minutes"}, ${usd} estimated Gemini spend${searchPart}.`;
}

/**
 * Cron: close expired admission holds (sessions past `EXPIRED_HOLD_MS`; an
 * unreported or unrevoked call's hold counts as spend) and prune usage rows
 * older than 45 days and session records older than 2 days.
 */
export async function cleanupVoiceUsageDays(env: { DB: D1Database }, nowMs: number = Date.now()): Promise<void> {
  const holdCutoffMs = nowMs - EXPIRED_HOLD_MS;
  const expired = await env.DB.prepare(
    "select interaction_id, user_id, day from voice_sessions where reserved_cost_micros > 0 and created_at < ? limit 100",
  ).bind(holdCutoffMs).all<{ interaction_id: string; user_id: string; day: string }>();
  const expiredCharge = sqlReleaseHoldCharge();
  for (const row of expired.results ?? []) {
    // Any expired hold that was never settled OR never confirmed revoked at
    // Google becomes spend: an unrevoked token stayed usable for its full TTL.
    // The live hold, `settled_at`, and `revoked_at` are read inside the
    // transaction so a concurrent settlement/revoke is never double-counted, and
    // an unsettled row keeps `settled_at` null so a delayed `/voice/usage` still
    // reconciles against the floor.
    await env.DB.batch([
      prepareReleaseSessionHoldStmt(env.DB, {
        interactionId: row.interaction_id,
        userId: row.user_id,
        day: row.day,
        updatedAtMs: nowMs,
        sessionWhere: "interaction_id = ?1 and reserved_cost_micros > 0",
        chargeExpr: expiredCharge,
      }),
      env.DB.prepare(`
        update voice_sessions
        set provisional_cost_micros = case when settled_at is null then reserved_cost_micros else provisional_cost_micros end,
          settled_cost_micros = case when settled_at is not null then settled_cost_micros + ${expiredCharge} else settled_cost_micros end,
          reserved_cost_micros = 0
        where interaction_id = ? and reserved_cost_micros > 0
      `).bind(row.interaction_id),
    ]);
  }
  const cutoffDay = utcDayKey(nowMs - KEEP_DAYS * 24 * 60 * 60 * 1000);
  const sessionCutoffMs = nowMs - SESSION_RETENTION_MS;
  await env.DB.batch([
    env.DB.prepare("delete from voice_usage_days where day < ?").bind(cutoffDay),
    env.DB.prepare("delete from voice_sessions where created_at < ? and reserved_cost_micros = 0").bind(sessionCutoffMs),
  ]);
}
