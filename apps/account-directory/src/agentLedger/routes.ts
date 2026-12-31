import {
  AGENT_LEDGER_COMMAND_MAX,
  AGENT_LEDGER_KEY_PATTERN,
  AGENT_LEDGER_MACHINE_KEY_MAX,
  AGENT_LEDGER_MAX_BATCH,
  AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY,
  AGENT_LEDGER_MAX_WRITES_PER_DAY,
  AGENT_LEDGER_META_MAX,
  AGENT_LEDGER_NOTE_MAX,
  AGENT_LEDGER_PULL_MAX_LIMIT,
  AGENT_LEDGER_RETENTION_DAYS,
  AGENT_LEDGER_SENTIMENT_MAX,
  AGENT_LEDGER_SESSION_ID_MAX,
  AGENT_LEDGER_SESSION_ID_PATTERN,
  AGENT_LEDGER_SESSION_WINDOW_MS,
  AGENT_LEDGER_SUMMARY_MAX,
  AGENT_LEDGER_SURFACE_MAX,
  AGENT_LEDGER_WISH_MAX,
  isAgentLedgerCategory,
  isAgentLedgerSeverity,
  isAgentLedgerSource,
  isAgentLedgerStatus,
  normalizeAgentLedgerKey,
  type AgentLedgerOwnerAccountRecord,
  type AgentLedgerStoredEntry,
} from "../../../desktop/src/shared/agentLedger";
import { authenticate, type CallerTokenEnv } from "../callerToken";
import { accountBlocked, isCloudBlocked } from "../cloud/blocks";
import { CLOUD_PATHS } from "../cloud/contract";
import {
  ROW_ID,
  UNREADABLE_REQUEST_MESSAGE,
  badRequest,
  clippedText,
  fail,
  json,
  readJson,
  shortString,
  tooManyRequests,
} from "../cloud/http";
import { clerkUserIdsFor } from "../cloud/phoneBeta";
import { logCloud, takeRequest, type CloudEnv } from "../cloud/store";
import { refuseSignedOutMachine } from "../machineGrants";

/**
 * Opt-in account-linked Agent Friction & Feedback Ledger.
 *
 * Account routes (Clerk bearer, brains only — no CORS):
 * - `GET /account/ledger/status`    -> `{ ok: true, enabled, updatedAt }`
 * - `POST /account/ledger/entries`  -> batch upsert scrubbed session ledger entries
 *                                      (403 `ledger_disabled` when account is not opted in)
 * - `DELETE /account/ledger/entries` -> delete caller's ledger entries (GDPR/CCPA self-service;
 *                                       preserves daily quota counters)
 *
 * Owner route (`POST /cloud/owner/ledger`, `CLOUD_OWNER_TOKEN` checked by `safety.ts`):
 * - `{ action: "set_account", email | userId, enabled?: boolean, note? }`
 * - `{ action: "list_accounts" }`
 * - `{ action: "resolve", keys?, entries?, before?, reopen?, note? }`
 * - `{ action: "pull", includeResolved?, days?, since?, category?, status?, source?, severity?, provider?, os?, userId?, limit?, cursor? }`
 * - `{ action: "delete_account", userId }`
 */

export type AccountLedgerEnv = CallerTokenEnv & {
  DB: D1Database;
};

export const OWNER_LEDGER_PATH = "/cloud/owner/ledger";

const STATUS_PATH = CLOUD_PATHS.accountLedgerStatus;
const ENTRIES_PATH = CLOUD_PATHS.accountLedgerEntries;
const DAY_MS = 24 * 60 * 60_000;
const RETENTION_MS = AGENT_LEDGER_RETENTION_DAYS * DAY_MS;
const DAY_COUNTER_RETENTION_DAYS = 8;
const CLEANUP_BATCH_LIMIT = 500;
const CLERK_USER_ID_PATTERN = /^user_[A-Za-z0-9]+$/;

export function isAccountLedgerRequest(url: URL): boolean {
  const path = url.pathname.replace(/\/+$/, "");
  return path === STATUS_PATH || path === ENTRIES_PATH;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

type ParsedEntry = Omit<AgentLedgerStoredEntry, "userId" | "machineKey" | "resolvedAt" | "resolvedNote">;

function parseEntry(value: unknown, now: number): ParsedEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  if (!sessionId || sessionId.length > AGENT_LEDGER_SESSION_ID_MAX || !AGENT_LEDGER_SESSION_ID_PATTERN.test(sessionId)) return null;
  const keyRaw = typeof raw.key === "string" ? normalizeAgentLedgerKey(raw.key) : "";
  if (!keyRaw || !AGENT_LEDGER_KEY_PATTERN.test(keyRaw)) return null;
  if (!isAgentLedgerCategory(raw.category)) return null;
  if (!isAgentLedgerSource(raw.source)) return null;
  if (!isAgentLedgerStatus(raw.status)) return null;
  if (!isAgentLedgerSeverity(raw.severity)) return null;
  const surface = clippedText(raw.surface, AGENT_LEDGER_SURFACE_MAX);
  const summary = clippedText(raw.summary, AGENT_LEDGER_SUMMARY_MAX);
  if (!surface || !summary) return null;

  const wish = clippedText(raw.wish, AGENT_LEDGER_WISH_MAX);
  const userSentiment = clippedText(raw.userSentiment, AGENT_LEDGER_SENTIMENT_MAX);
  const commandOrError = clippedText(raw.commandOrError, AGENT_LEDGER_COMMAND_MAX);
  const hitCountRaw = typeof raw.hitCount === "number" && Number.isFinite(raw.hitCount) ? Math.floor(raw.hitCount) : 1;
  const hitCount = Math.max(1, Math.min(hitCountRaw, 1_000));

  const updatedRaw = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
    ? Math.floor(raw.updatedAt)
    : now;
  const updatedAt = Math.min(updatedRaw, now);
  const firstRaw = typeof raw.firstSeenAt === "number" && Number.isFinite(raw.firstSeenAt) && raw.firstSeenAt > 0
    ? Math.floor(raw.firstSeenAt)
    : updatedAt;
  const firstSeenAt = Math.min(firstRaw, updatedAt);

  return {
    sessionId,
    key: keyRaw,
    category: raw.category,
    source: raw.source,
    status: raw.status,
    severity: raw.severity,
    surface,
    summary,
    wish,
    userSentiment,
    commandOrError,
    hitCount,
    daexVersion: shortString(raw.daexVersion, AGENT_LEDGER_META_MAX),
    channel: shortString(raw.channel, AGENT_LEDGER_META_MAX),
    os: shortString(raw.os, AGENT_LEDGER_META_MAX),
    arch: shortString(raw.arch, AGENT_LEDGER_META_MAX),
    provider: shortString(raw.provider, AGENT_LEDGER_META_MAX),
    model: shortString(raw.model, AGENT_LEDGER_META_MAX),
    chatMode: shortString(raw.chatMode, AGENT_LEDGER_META_MAX),
    isCloud: raw.isCloud === true,
    isRemote: raw.isRemote === true,
    firstSeenAt,
    updatedAt,
  };
}

type StoredRow = {
  user_id: string;
  session_id: string;
  entry_key: string;
  machine_key: string | null;
  category: string;
  source: string;
  status: string;
  resolved_at: number | null;
  resolved_note: string | null;
  severity: string;
  surface: string;
  summary: string;
  wish: string | null;
  user_sentiment: string | null;
  command_or_error: string | null;
  hit_count: number;
  daex_version: string | null;
  channel: string | null;
  os: string | null;
  arch: string | null;
  provider: string | null;
  model: string | null;
  chat_mode: string | null;
  is_cloud: number;
  is_remote: number;
  first_seen_at: number;
  updated_at: number;
};

function rowToStoredEntry(row: StoredRow): AgentLedgerStoredEntry {
  return {
    userId: row.user_id,
    sessionId: row.session_id,
    key: row.entry_key,
    machineKey: row.machine_key,
    resolvedAt: row.resolved_at,
    resolvedNote: row.resolved_note,
    category: isAgentLedgerCategory(row.category) ? row.category : "other",
    source: isAgentLedgerSource(row.source) ? row.source : "agent_friction",
    status: isAgentLedgerStatus(row.status) ? row.status : "open",
    severity: isAgentLedgerSeverity(row.severity) ? row.severity : "papercut",
    surface: row.surface,
    summary: row.summary,
    wish: row.wish,
    userSentiment: row.user_sentiment,
    commandOrError: row.command_or_error,
    hitCount: row.hit_count,
    daexVersion: row.daex_version,
    channel: row.channel,
    os: row.os,
    arch: row.arch,
    provider: row.provider,
    model: row.model,
    chatMode: row.chat_mode,
    isCloud: Boolean(row.is_cloud),
    isRemote: Boolean(row.is_remote),
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
  };
}

async function readAccountLedgerAccess(
  db: D1Database,
  userId: string,
): Promise<{ enabled: boolean; updatedAt: number | null; note: string | null; clearGeneration: number }> {
  const row = await db.prepare("select enabled, note, updated_at, clear_generation from account_ledger_access where user_id = ?")
    .bind(userId)
    .first<{ enabled: number; note: string | null; updated_at: number; clear_generation: number | null }>();
  if (!row) return { enabled: false, updatedAt: null, note: null, clearGeneration: 0 };
  return {
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
    note: row.note,
    clearGeneration: typeof row.clear_generation === "number" && Number.isFinite(row.clear_generation) ? row.clear_generation : 0,
  };
}

async function claimDailyWrites(
  db: D1Database,
  userId: string,
  day: string,
  wanted: number,
): Promise<{ claimed: number; remaining: number }> {
  if (wanted <= 0) {
    const existing = await db.prepare("select count from agent_feedback_ledger_days where user_id = ? and day = ?")
      .bind(userId, day).first<{ count: number }>();
    return { claimed: 0, remaining: Math.max(0, AGENT_LEDGER_MAX_WRITES_PER_DAY - (existing?.count ?? 0)) };
  }
  const tryClaim = async (count: number): Promise<boolean> => {
    const result = await db.prepare(`
      insert into agent_feedback_ledger_days (user_id, day, count) values (?, ?, ?)
      on conflict (user_id, day) do update set count = agent_feedback_ledger_days.count + excluded.count
        where agent_feedback_ledger_days.count + excluded.count <= ?
    `).bind(userId, day, count, AGENT_LEDGER_MAX_WRITES_PER_DAY).run();
    return (result.meta?.changes ?? 0) === 1;
  };

  if (wanted <= AGENT_LEDGER_MAX_WRITES_PER_DAY && await tryClaim(wanted)) {
    const after = await db.prepare("select count from agent_feedback_ledger_days where user_id = ? and day = ?")
      .bind(userId, day).first<{ count: number }>();
    return { claimed: wanted, remaining: Math.max(0, AGENT_LEDGER_MAX_WRITES_PER_DAY - (after?.count ?? wanted)) };
  }
  const row = await db.prepare("select count from agent_feedback_ledger_days where user_id = ? and day = ?")
    .bind(userId, day).first<{ count: number }>();
  const current = row?.count ?? 0;
  const left = Math.max(0, Math.min(wanted, AGENT_LEDGER_MAX_WRITES_PER_DAY - current));
  if (left <= 0) return { claimed: 0, remaining: 0 };
  if (await tryClaim(left)) {
    return { claimed: left, remaining: Math.max(0, AGENT_LEDGER_MAX_WRITES_PER_DAY - (current + left)) };
  }
  return { claimed: 0, remaining: 0 };
}

async function refundDailyWrites(db: D1Database, userId: string, day: string, count: number): Promise<void> {
  if (count <= 0) return;
  await db.prepare(`
    update agent_feedback_ledger_days
    set count = max(0, count - ?)
    where user_id = ? and day = ?
  `).bind(count, userId, day).run();
}

async function handleReportEntries(
  request: Request,
  env: AccountLedgerEnv,
  userId: string,
  now: number,
): Promise<Response> {
  if (await isCloudBlocked(env, userId)) return accountBlocked();
  const access = await readAccountLedgerAccess(env.DB, userId);
  if (!access.enabled) {
    return fail("ledger_disabled", "Agent feedback ledger is not enabled for this account.", 403);
  }

  const allowed = await takeRequest(env, userId, "agent_ledger_write", now);
  if (!allowed) return tooManyRequests();

  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (typeof body.expectedUserId === "string" && body.expectedUserId.trim() && body.expectedUserId.trim() !== userId) {
    return fail("account_mismatch", "Upload belongs to a different DAEX account.", 409);
  }
  if (!Array.isArray(body.entries)) return badRequest("entries must be an array.");
  const clientClearGeneration =
    typeof body.clearGeneration === "number" && Number.isSafeInteger(body.clearGeneration) && body.clearGeneration >= 0
      ? body.clearGeneration
      : 0;
  if (body.entries.length === 0) {
    const { remaining } = await claimDailyWrites(env.DB, userId, utcDay(now), 0);
    return json({
      ok: true,
      accepted: 0,
      ignored: 0,
      deferredByQuota: 0,
      deferredKeys: [],
      rejected: 0,
      remainingToday: remaining,
      clearGeneration: access.clearGeneration,
    });
  }
  if (body.entries.length > AGENT_LEDGER_MAX_BATCH) {
    return badRequest(`At most ${AGENT_LEDGER_MAX_BATCH} ledger entries per request.`);
  }

  const machineKeyRaw = typeof body.machineKey === "string" ? body.machineKey.trim() : "";
  const machineKey = machineKeyRaw && machineKeyRaw.length <= AGENT_LEDGER_MACHINE_KEY_MAX && ROW_ID.test(machineKeyRaw)
    ? machineKeyRaw
    : null;

  // Deduplicate within the same batch by (sessionId, key), keeping the latest occurrence.
  const deduped = new Map<string, ParsedEntry>();
  let rejected = 0;
  for (const item of body.entries) {
    const parsed = parseEntry(item, now);
    if (!parsed) {
      rejected += 1;
      continue;
    }
    deduped.set(`${parsed.sessionId}\0${parsed.key}`, parsed);
  }

  const validEntries = [...deduped.values()];
  const day = utcDay(now);
  const { claimed, remaining } = await claimDailyWrites(env.DB, userId, day, validEntries.length);
  if (claimed <= 0 && validEntries.length > 0) {
    return json({
      ok: true,
      accepted: 0,
      ignored: 0,
      deferredByQuota: validEntries.length,
      deferredKeys: validEntries.map((entry) => ({ sessionId: entry.sessionId, key: entry.key })),
      rejected,
      remainingToday: 0,
      clearGeneration: access.clearGeneration,
    });
  }

  const toProcess = validEntries.slice(0, claimed);
  const deferredEntries = validEntries.slice(claimed);
  const deferredByQuota = deferredEntries.length;
  const deferredKeys = deferredEntries.map((entry) => ({ sessionId: entry.sessionId, key: entry.key }));

  // Enforce opt-in access, server-issued `clear_generation` (clock-skew safe),
  // and the per-session cap on new keys a day atomically inside SQL (no 24 hours
  // may hold more than the cap, in whatever order the notes arrive), and guard conflict
  // updates by `excluded.updated_at >= agent_feedback_ledger.updated_at` so
  // delayed out-of-order retries never overwrite newer state.
  const statements: D1PreparedStatement[] = toProcess.map((entry) =>
    env.DB.prepare(`
      insert into agent_feedback_ledger (
        user_id, session_id, entry_key, machine_key,
        category, source, status, severity,
        surface, summary, wish, user_sentiment, command_or_error,
        hit_count, daex_version, channel, os, arch,
        provider, model, chat_mode, is_cloud, is_remote,
        first_seen_at, updated_at
      )
      select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      where exists (
        select 1 from account_ledger_access
        where user_id = ? and enabled = 1 and clear_generation <= ?
      )
      and (
        exists (
          select 1 from agent_feedback_ledger
          where user_id = ? and session_id = ? and entry_key = ?
        )
        or (
          select count(*) from agent_feedback_ledger
          where user_id = ? and session_id = ? and first_seen_at > ? and first_seen_at <= ?
        ) < ?
        and not exists (
          select 1 from agent_feedback_ledger later
          where later.user_id = ? and later.session_id = ? and later.first_seen_at > ? and later.first_seen_at < ?
            and (
              select count(*) from agent_feedback_ledger prior
              where prior.user_id = later.user_id and prior.session_id = later.session_id
                and prior.first_seen_at > later.first_seen_at - ? and prior.first_seen_at <= later.first_seen_at
            ) >= ?
        )
      )
      on conflict (user_id, session_id, entry_key) do update set
        machine_key = coalesce(excluded.machine_key, agent_feedback_ledger.machine_key),
        category = excluded.category,
        source = excluded.source,
        status = case
          when agent_feedback_ledger.resolved_at is not null then 'resolved'
          when excluded.updated_at <= agent_feedback_ledger.reopened_at then 'open'
          when agent_feedback_ledger.status = 'resolved' and excluded.updated_at = agent_feedback_ledger.updated_at then 'resolved'
          else excluded.status
        end,
        severity = excluded.severity,
        surface = excluded.surface,
        summary = excluded.summary,
        wish = coalesce(excluded.wish, agent_feedback_ledger.wish),
        user_sentiment = coalesce(excluded.user_sentiment, agent_feedback_ledger.user_sentiment),
        command_or_error = coalesce(excluded.command_or_error, agent_feedback_ledger.command_or_error),
        hit_count = max(agent_feedback_ledger.hit_count, excluded.hit_count),
        daex_version = coalesce(excluded.daex_version, agent_feedback_ledger.daex_version),
        channel = coalesce(excluded.channel, agent_feedback_ledger.channel),
        os = coalesce(excluded.os, agent_feedback_ledger.os),
        arch = coalesce(excluded.arch, agent_feedback_ledger.arch),
        provider = coalesce(excluded.provider, agent_feedback_ledger.provider),
        model = coalesce(excluded.model, agent_feedback_ledger.model),
        chat_mode = coalesce(excluded.chat_mode, agent_feedback_ledger.chat_mode),
        is_cloud = excluded.is_cloud,
        is_remote = excluded.is_remote,
        first_seen_at = min(agent_feedback_ledger.first_seen_at, excluded.first_seen_at),
        updated_at = max(agent_feedback_ledger.updated_at, excluded.updated_at)
      where excluded.updated_at >= agent_feedback_ledger.updated_at
    `).bind(
      userId,
      entry.sessionId,
      entry.key,
      machineKey,
      entry.category,
      entry.source,
      entry.status,
      entry.severity,
      entry.surface,
      entry.summary,
      entry.wish,
      entry.userSentiment,
      entry.commandOrError,
      entry.hitCount,
      entry.daexVersion,
      entry.channel,
      entry.os,
      entry.arch,
      entry.provider,
      entry.model,
      entry.chatMode,
      entry.isCloud ? 1 : 0,
      entry.isRemote ? 1 : 0,
      entry.firstSeenAt,
      entry.updatedAt,
      userId,
      clientClearGeneration,
      userId,
      entry.sessionId,
      entry.key,
      userId,
      entry.sessionId,
      entry.firstSeenAt - AGENT_LEDGER_SESSION_WINDOW_MS,
      entry.firstSeenAt,
      AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY,
      userId,
      entry.sessionId,
      entry.firstSeenAt,
      entry.firstSeenAt + AGENT_LEDGER_SESSION_WINDOW_MS,
      AGENT_LEDGER_SESSION_WINDOW_MS,
      AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY,
    ),
  );

  let accepted = 0;
  let ignoredBySqlGuard = 0;
  if (statements.length > 0) {
    let outcomes: D1Result[];
    try {
      outcomes = await env.DB.batch(statements);
    } catch (error) {
      // Refund the claimed quota if the D1 batch failed before committing.
      await refundDailyWrites(env.DB, userId, day, claimed).catch(() => undefined);
      throw error;
    }
    for (const outcome of outcomes) {
      if ((outcome?.meta?.changes ?? 0) > 0) accepted += 1;
      else ignoredBySqlGuard += 1;
    }
  }
  if (ignoredBySqlGuard > 0) {
    await refundDailyWrites(env.DB, userId, day, ignoredBySqlGuard);
  }
  let responseClearGeneration = access.clearGeneration;
  if (ignoredBySqlGuard > 0) {
    const latestAccess = await readAccountLedgerAccess(env.DB, userId);
    responseClearGeneration = latestAccess.clearGeneration;
    if (accepted === 0 && !latestAccess.enabled) {
      return fail("ledger_disabled", "Agent feedback ledger is not enabled for this account.", 403);
    }
  }

  return json({
    ok: true,
    accepted,
    ignored: ignoredBySqlGuard,
    deferredByQuota,
    deferredKeys,
    rejected,
    remainingToday: remaining + ignoredBySqlGuard,
    clearGeneration: responseClearGeneration,
  });
}

export async function handleAccountLedgerRequest(
  request: Request,
  env: AccountLedgerEnv,
  now = Date.now(),
): Promise<Response> {
  // Brains only — reject browser CORS origins cleanly.
  if (request.headers.get("origin")) {
    return fail("forbidden", "This route is only reachable from a DAEX runtime.", 403);
  }
  const path = new URL(request.url).pathname.replace(/\/+$/, "");

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    return auth.reason === "authentication unavailable"
      ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
      : fail("unauthorized", "Sign in to DAEX to use the agent feedback ledger.", 401);
  }
  const userId = auth.userId;

  const signedOut = await refuseSignedOutMachine(request, userId, env, { tokenIssuedAtMs: auth.tokenIssuedAtMs });
  if (signedOut) return signedOut;

  if (path === STATUS_PATH) {
    if (request.method !== "GET") return fail("method_not_allowed", "Use GET for ledger status.", 405);
    const access = await readAccountLedgerAccess(env.DB, userId);
    return json({ ok: true, enabled: access.enabled, updatedAt: access.updatedAt, clearGeneration: access.clearGeneration });
  }

  if (path === ENTRIES_PATH) {
    if (request.method === "DELETE") {
      const expectedUserId = new URL(request.url).searchParams.get("expectedUserId")?.trim() || null;
      if (expectedUserId && expectedUserId !== userId) {
        return fail("account_mismatch", "Delete request belongs to a different DAEX account.", 409);
      }
      const allowed = await takeRequest(env, userId, "agent_ledger_write", now);
      if (!allowed) return tooManyRequests();
      const { deleted, clearGeneration } = await deleteAgentLedgerEntriesOnly(env.DB, userId, now);
      logCloud("agent_ledger.user_deleted_entries", { userId, deleted, clearGeneration });
      return json({ ok: true, deleted, clearGeneration });
    }
    if (request.method !== "POST") return fail("method_not_allowed", "Use POST or DELETE for ledger entries.", 405);
    return handleReportEntries(request, env, userId, now);
  }

  return fail("not_found", "Unknown ledger route.", 404);
}

/* ---- Owner routes (dispatched via `safety.ts` under `CLOUD_OWNER_TOKEN`) ---- */

function parsePullCursor(raw: unknown): { updatedAt: number; userId: string; sessionId: string; key: string } | null | "invalid" {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return "invalid";
  const parts = raw.split("\t");
  if (parts.length !== 4) return "invalid";
  const updatedAt = Number(parts[0]);
  if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0) return "invalid";
  const [userId, sessionId, key] = [parts[1]!, parts[2]!, parts[3]!];
  if (!userId || !sessionId || !key) return "invalid";
  return { updatedAt, userId, sessionId, key };
}

function encodePullCursor(entry: AgentLedgerStoredEntry): string {
  return `${entry.updatedAt}\t${entry.userId}\t${entry.sessionId}\t${entry.key}`;
}

async function ownerListAccounts(env: CloudEnv): Promise<Response> {
  const rows = await env.DB.prepare(
    "select user_id, enabled, note, updated_at from account_ledger_access order by updated_at desc limit 500",
  ).all<{ user_id: string; enabled: number; note: string | null; updated_at: number }>();
  const accounts: AgentLedgerOwnerAccountRecord[] = (rows.results ?? []).map((row) => ({
    userId: row.user_id,
    enabled: row.enabled === 1,
    note: row.note,
    updatedAt: row.updated_at,
  }));
  return json({ ok: true, accounts });
}

async function ownerSetAccount(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const rawUserId = typeof body.userId === "string" ? body.userId.trim() : "";
  const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!rawUserId && !rawEmail) return badRequest("Provide userId or email.");
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return badRequest("enabled must be a boolean when provided.");
  }

  let userIds: string[] = [];
  if (rawUserId) {
    if (!CLERK_USER_ID_PATTERN.test(rawUserId)) return badRequest("userId must be a Clerk user id (user_...).");
    userIds = [rawUserId];
  } else {
    const found = await clerkUserIdsFor(env, rawEmail);
    if (found === null) return fail("unavailable", "Clerk lookup failed or CLERK_SECRET_KEY is not configured.", 503);
    if (found.length === 0) return fail("not_found", `No verified Clerk account found for ${rawEmail}.`, 404);
    userIds = found;
  }

  const enabledArg = body.enabled as boolean | undefined;
  const note = clippedText(body.note, AGENT_LEDGER_NOTE_MAX);
  const accounts: AgentLedgerOwnerAccountRecord[] = [];

  for (const userId of userIds) {
    if (enabledArg !== undefined) {
      await env.DB.prepare(`
        insert into account_ledger_access (user_id, enabled, note, updated_at)
        values (?, ?, ?, ?)
        on conflict (user_id) do update set
          enabled = excluded.enabled,
          note = coalesce(excluded.note, account_ledger_access.note),
          updated_at = excluded.updated_at
      `).bind(userId, enabledArg ? 1 : 0, note, now).run();
      logCloud("agent_ledger.owner_account_updated", { userId, enabled: enabledArg });
    } else if (note !== null) {
      await env.DB.prepare(
        "update account_ledger_access set note = ?, updated_at = ? where user_id = ?",
      ).bind(note, now, userId).run();
    }
    const current = await readAccountLedgerAccess(env.DB, userId);
    accounts.push({
      userId,
      enabled: current.enabled,
      note: current.note,
      updatedAt: current.updatedAt ?? 0,
    });
  }
  return json({ ok: true, accounts });
}

async function ownerDeleteAccount(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (!CLERK_USER_ID_PATTERN.test(userId)) return badRequest("userId must be a Clerk user id (user_...).");
  const { deleted, clearGeneration } = await deleteAgentLedgerEntriesOnly(env.DB, userId, now);
  logCloud("agent_ledger.owner_deleted_entries", { userId, deleted, clearGeneration });
  return json({ ok: true, userId, deleted, clearGeneration });
}

async function ownerResolveEntries(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const { keys = [], entries = [], reopen = false, before } = body;
  if (!Array.isArray(keys) || !Array.isArray(entries) || keys.length + entries.length > 100) {
    return badRequest("Supply arrays with at most 100 keys and entries combined.");
  }
  if (typeof reopen !== "boolean") return badRequest("Invalid reopen flag.");

  const selectors: string[] = [];
  const binds: Array<string | number> = [];
  // Bind lists as JSON so even 100 exact triples fit D1's parameter limit.
  if (keys.length) {
    const normalized = keys.map(key => typeof key === "string" ? normalizeAgentLedgerKey(key) : "");
    if (normalized.some(key => !AGENT_LEDGER_KEY_PATTERN.test(key))) return badRequest("Invalid ledger key.");
    selectors.push("entry_key in (select value from json_each(?))");
    binds.push(JSON.stringify(normalized));
  }
  if (entries.length) {
    const triples = [];
    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? normalizeAgentLedgerKey(entry.key) : "";
      if (!AGENT_LEDGER_KEY_PATTERN.test(key)
        || typeof entry.userId !== "string" || !CLERK_USER_ID_PATTERN.test(entry.userId)
        || typeof entry.sessionId !== "string" || !AGENT_LEDGER_SESSION_ID_PATTERN.test(entry.sessionId)) {
        return badRequest("Invalid ledger entry selector.");
      }
      triples.push([entry.userId, entry.sessionId, key]);
    }
    selectors.push(`(user_id, session_id, entry_key) in (
      select json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') from json_each(?)
    )`);
    binds.push(JSON.stringify(triples));
  }

  const where = selectors.length ? [`(${selectors.join(" or ")})`] : [];
  if (before !== undefined) {
    const cutoff = typeof before === "string" && /^\d{4}-\d{2}-\d{2}(T|$)/.test(before) ? Date.parse(before) : before;
    if (typeof cutoff !== "number" || !Number.isSafeInteger(cutoff) || cutoff <= 0) return badRequest("Invalid before cutoff.");
    where.push("updated_at < ?");
    binds.push(cutoff);
  }
  if (!where.length) return badRequest("Specify keys, entries or before.");
  if (reopen) where.push("status = 'resolved'");

  // updated_at tracks reports for pagination and retention, independent of owner actions.
  const status = reopen ? "open" : "resolved";
  const result = await env.DB.prepare(`
    update agent_feedback_ledger set status = ?, resolved_at = ?, reopened_at = ?, resolved_note = ?
    where ${where.join(" and ")}
  `).bind(status, reopen ? null : now, reopen ? now : null, reopen ? null : clippedText(body.note, AGENT_LEDGER_NOTE_MAX), ...binds).run();
  return json({ ok: true, updated: result.meta.changes, status });
}

async function ownerPullEntries(env: CloudEnv, body: Record<string, unknown>, now: number): Promise<Response> {
  const where: string[] = [];
  const binds: Array<string | number> = [];

  if (typeof body.since === "number" && Number.isFinite(body.since) && body.since > 0) {
    where.push("updated_at >= ?");
    binds.push(Math.floor(body.since));
  } else if (typeof body.days === "number" && Number.isFinite(body.days) && body.days > 0) {
    const clampedDays = Math.min(Math.floor(body.days), 365);
    where.push("updated_at >= ?");
    binds.push(now - clampedDays * DAY_MS);
  }

  if (body.category !== undefined) {
    if (!isAgentLedgerCategory(body.category)) return badRequest("Invalid category filter.");
    where.push("category = ?");
    binds.push(body.category);
  }
  if (body.status !== undefined) {
    if (!isAgentLedgerStatus(body.status)) return badRequest("Invalid status filter.");
    where.push("status = ?");
    binds.push(body.status);
  } else if (body.includeResolved !== true) {
    where.push("status <> 'resolved'");
  }
  if (body.source !== undefined) {
    if (!isAgentLedgerSource(body.source)) return badRequest("Invalid source filter.");
    where.push("source = ?");
    binds.push(body.source);
  }
  if (body.severity !== undefined) {
    if (!isAgentLedgerSeverity(body.severity)) return badRequest("Invalid severity filter.");
    where.push("severity = ?");
    binds.push(body.severity);
  }
  if (typeof body.provider === "string" && body.provider.trim()) {
    where.push("provider = ?");
    binds.push(body.provider.trim());
  }
  if (typeof body.os === "string" && body.os.trim()) {
    where.push("os = ?");
    binds.push(body.os.trim());
  }
  if (typeof body.userId === "string" && body.userId.trim()) {
    where.push("user_id = ?");
    binds.push(body.userId.trim());
  } else if (typeof body.email === "string" && body.email.trim()) {
    const found = await clerkUserIdsFor(env, body.email.trim().toLowerCase());
    if (found === null) return fail("unavailable", "Clerk lookup failed or CLERK_SECRET_KEY is not configured.", 503);
    if (found.length === 0) return json({ ok: true, entries: [], nextCursor: null });
    where.push(`user_id in (${found.map(() => "?").join(", ")})`);
    binds.push(...found);
  }

  const cursor = parsePullCursor(body.cursor);
  if (cursor === "invalid") return badRequest("Invalid cursor.");
  if (cursor) {
    where.push(`(
      updated_at < ?
      or (updated_at = ? and (
        user_id < ?
        or (user_id = ? and (
          session_id < ?
          or (session_id = ? and entry_key < ?)
        ))
      ))
    )`);
    binds.push(cursor.updatedAt, cursor.updatedAt, cursor.userId, cursor.userId, cursor.sessionId, cursor.sessionId, cursor.key);
  }

  const rawLimit = typeof body.limit === "number" && Number.isFinite(body.limit) ? Math.floor(body.limit) : 100;
  const limit = Math.max(1, Math.min(rawLimit, AGENT_LEDGER_PULL_MAX_LIMIT));
  const whereClause = where.length > 0 ? `where ${where.join(" and ")}` : "";

  const rows = await env.DB.prepare(`
    select
      user_id, session_id, entry_key, machine_key,
      category, source, status, severity,
      surface, summary, wish, user_sentiment, command_or_error,
      hit_count, daex_version, channel, os, arch,
      provider, model, chat_mode, is_cloud, is_remote,
      first_seen_at, updated_at, resolved_at, resolved_note
    from agent_feedback_ledger
    ${whereClause}
    order by updated_at desc, user_id desc, session_id desc, entry_key desc
    limit ?
  `).bind(...binds, limit + 1).all<StoredRow>();

  const all = (rows.results ?? []).map(rowToStoredEntry);
  const hasMore = all.length > limit;
  const entries = hasMore ? all.slice(0, limit) : all;
  const nextCursor = hasMore && entries.length > 0 ? encodePullCursor(entries[entries.length - 1]!) : null;
  return json({ ok: true, entries, nextCursor });
}

export async function handleOwnerLedger(
  env: CloudEnv,
  body: Record<string, unknown>,
  now: number,
): Promise<Response> {
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action === "list_accounts") return ownerListAccounts(env);
  if (action === "set_account") return ownerSetAccount(env, body, now);
  if (action === "delete_account") return ownerDeleteAccount(env, body, now);
  if (action === "resolve") return ownerResolveEntries(env, body, now);
  if (action === "pull") return ownerPullEntries(env, body, now);
  return badRequest("Unknown ledger owner action.");
}

/* ---- Account erasure & scheduled retention cleanup ---- */

/**
 * Deletes the user's ledger entries and advances the server-issued
 * `clear_generation` counter so offline machines reconnecting later cannot
 * re-insert pre-clear entries regardless of clock skew.
 * Never resets daily write quota counters.
 */
async function deleteAgentLedgerEntriesOnly(
  db: D1Database,
  userId: string,
  now: number,
): Promise<{ deleted: number; clearGeneration: number }> {
  const [deletedEntries] = await db.batch([
    db.prepare("delete from agent_feedback_ledger where user_id = ?").bind(userId),
    db.prepare(`
      insert into account_ledger_access (user_id, enabled, clear_generation, updated_at)
      values (?, 0, 1, ?)
      on conflict (user_id) do update set
        clear_generation = account_ledger_access.clear_generation + 1
    `).bind(userId, now),
  ]);
  const access = await readAccountLedgerAccess(db, userId);
  return { deleted: deletedEntries?.meta?.changes ?? 0, clearGeneration: access.clearGeneration };
}

/** Full account erasure step (`accountErasure.ts`): wipes ledger rows, day counters, and opt-in flag. */
export async function deleteAgentLedgerAccount(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare("delete from agent_feedback_ledger where user_id = ?").bind(userId),
    db.prepare("delete from agent_feedback_ledger_days where user_id = ?").bind(userId),
    db.prepare("delete from account_ledger_access where user_id = ?").bind(userId),
  ]);
}

/** Scheduled cleanup (`index.ts`): deletes entries older than retention window and stale daily counters. */
export async function cleanupAgentLedger(env: { DB: D1Database }, now = Date.now()): Promise<void> {
  const cutoffMs = now - RETENTION_MS;
  const cutoffDay = utcDay(now - DAY_COUNTER_RETENTION_DAYS * DAY_MS);
  await env.DB.batch([
    env.DB.prepare(`
      delete from agent_feedback_ledger
      where rowid in (
        select rowid from agent_feedback_ledger where updated_at < ? limit ?
      )
    `).bind(cutoffMs, CLEANUP_BATCH_LIMIT),
    env.DB.prepare("delete from agent_feedback_ledger_days where day < ?").bind(cutoffDay),
  ]);
}
