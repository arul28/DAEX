import { randomUUID } from "node:crypto";
import { HELD_ATTACHMENT_PATH_PREFIX } from "../../../shared/cloudLaneLaunch";
import { DRAFT_VALIDATION } from "../../../shared/draftValidation";
import { AdeExpectedError } from "../../../shared/expectedError";
import { parseMessageAuthor } from "../../../shared/messageAuthor";
import {
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_GRACE_SECONDS,
  MAX_DRAFT_SCHEDULE_LEAD_MS,
  MAX_DRAFTS,
  MAX_SCHEDULED_DRAFTS,
  type AdeMessageAuthor,
  type AgentChatFileRef,
  type DraftDeliveryPolicy,
  type DraftEntry,
  type DraftKind,
  type DraftScheduledBy,
  type DraftScheduleInput,
  type DraftStatus,
  type DraftTargetKind,
} from "../../../shared/types/chat";
import type { AdeDb } from "../state/kvDb";
import type { SqlValue } from "../state/kvDb";

/**
 * The slice of the project database the draft store needs. Every public
 * function takes this rather than `AdeDb` because the chat service reaches its
 * database through a guarded `args.db` whose members are optional there.
 */
export type DraftDb = Pick<AdeDb, "get" | "all" | "run"> & Partial<Pick<AdeDb, "sync" | "runChanged">>;

export {
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFTS,
  MAX_SCHEDULED_DRAFTS,
};
export const MAX_DRAFT_TEXT_CHARS = 200_000;
export const MAX_DRAFT_ATTACHMENT_PATH_CHARS = 8_192;

/**
 * Statuses a scheduled send can still act on. These rows are never pruned:
 * losing an armed send is the failure this feature exists to prevent.
 */
export const PENDING_DRAFT_STATUSES: readonly DraftStatus[] = [
  "scheduled",
  "sending",
  "blocked",
];

type DraftRow = {
  id: string;
  text: string;
  attachments_json: string;
  attachment_origin_site_id: string | null;
  provider: string | null;
  model_id: string | null;
  model: string | null;
  created_at: string;
  updated_at: string | null;
  kind: string | null;
  status: string | null;
  scheduled_at: string | null;
  delivery_policy: string | null;
  grace_seconds: number | null;
  target_kind: string | null;
  target_session_id: string | null;
  target_lane_id: string | null;
  target_machine_key: string | null;
  origin_session_id: string | null;
  permission_mode: string | null;
  thinking: string | null;
  scheduled_by: string | null;
  scheduled_by_session_id: string | null;
  fired_at: string | null;
  last_error: string | null;
  move_away_held_at: string | null;
  armed_by_site_id: string | null;
  author_json: string | null;
  created_by_person: number | null;
};

const DRAFT_COLUMNS = `
  id, text, attachments_json, attachment_origin_site_id, provider, model_id, model, created_at,
  updated_at, kind, status, scheduled_at, delivery_policy, grace_seconds, target_kind,
  target_session_id, target_lane_id, target_machine_key, origin_session_id, permission_mode,
  thinking, scheduled_by, scheduled_by_session_id, fired_at, last_error, move_away_held_at, armed_by_site_id,
  author_json, created_by_person
`;

function optionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizeAttachmentItem(candidate: unknown): AgentChatFileRef {
  if (!candidate || typeof candidate !== "object") {
    throw new Error(DRAFT_VALIDATION.invalidAttachments);
  }
  const attachment = candidate as Partial<AgentChatFileRef>;
  const path = typeof attachment.path === "string" ? attachment.path.trim() : "";
  if (!path || path.length > MAX_DRAFT_ATTACHMENT_PATH_CHARS) {
    throw new Error(DRAFT_VALIDATION.invalidPath);
  }
  if (attachment.type === "image-url") {
    const url = typeof attachment.url === "string" ? attachment.url.trim() : "";
    if (!url || url !== path || url.length > MAX_DRAFT_ATTACHMENT_PATH_CHARS) {
      throw new Error(DRAFT_VALIDATION.invalidImageUrl);
    }
    let protocol: string;
    try {
      protocol = new URL(url).protocol;
    } catch {
      throw new Error(DRAFT_VALIDATION.invalidImageUrl);
    }
    if (protocol !== "https:" && protocol !== "http:") {
      throw new Error(DRAFT_VALIDATION.invalidImageUrl);
    }
    return { path: url, type: "image-url", url };
  }
  if (attachment.type !== "image") {
    throw new Error(DRAFT_VALIDATION.invalidType);
  }
  if (path.startsWith(HELD_ATTACHMENT_PATH_PREFIX)) {
    throw new Error(DRAFT_VALIDATION.uploadRequired);
  }
  return { path, type: "image" };
}

function normalizeAttachments(value: unknown): AgentChatFileRef[] {
  if (!Array.isArray(value)) return [];
  if (value.length > MAX_DRAFT_ATTACHMENTS) {
    throw new Error(DRAFT_VALIDATION.tooManyAttachments);
  }
  return value.map(normalizeAttachmentItem);
}

function parseAttachments(json: string): { items: AgentChatFileRef[]; count: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { items: [], count: 0 };
  }
  if (!Array.isArray(parsed)) return { items: [], count: 0 };
  if (parsed.length > MAX_DRAFT_ATTACHMENTS) return { items: [], count: parsed.length };
  const items: AgentChatFileRef[] = [];
  for (const candidate of parsed) {
    try {
      items.push(normalizeAttachmentItem(candidate));
    } catch {
      // Keep valid neighbors, but count unusable references so delivery waits for every image.
    }
  }
  return { items, count: parsed.length };
}

type DraftSiteDb = Pick<AdeDb, "get"> & Partial<Pick<AdeDb, "sync">>;

function normalizeSiteId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

function currentSiteId(db: DraftSiteDb): string | null {
  try {
    const siteId = normalizeSiteId(db.sync?.getSiteId());
    if (siteId) return siteId;
  } catch {
    // Fall through to the SQL read for narrow test/runtime adapters.
  }
  try {
    return normalizeSiteId(db.get<{ site_id: string }>(
      "select lower(hex(crsql_site_id())) as site_id",
    )?.site_id);
  } catch {
    return null;
  }
}

const DRAFT_KINDS: readonly DraftKind[] = ["draft", "scheduled"];
const DRAFT_STATUSES: readonly DraftStatus[] = [
  "draft",
  "scheduled",
  "sending",
  "sent",
  "missed",
  "blocked",
  "cancelled",
];
const DELIVERY_POLICIES: readonly DraftDeliveryPolicy[] = ["wait", "strict", "grace"];
const TARGET_KINDS: readonly DraftTargetKind[] = ["existing", "new"];

function asEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? value as T
    : null;
}

function fromRow(row: DraftRow, localSiteId: string | null): DraftEntry {
  const storedAttachments = parseAttachments(row.attachments_json);
  const originMatches = Boolean(
    localSiteId
    && normalizeSiteId(row.attachment_origin_site_id) === localSiteId,
  );
  const attachments = storedAttachments.items.filter((attachment) => (
    attachment.type !== "image" || originMatches
  ));
  return {
    id: row.id,
    text: row.text,
    attachments,
    attachmentCount: storedAttachments.count,
    attachmentsAvailable: attachments.length === storedAttachments.count,
    provider: row.provider,
    modelId: row.model_id,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
    kind: asEnum(row.kind, DRAFT_KINDS) ?? "draft",
    status: asEnum(row.status, DRAFT_STATUSES) ?? "draft",
    scheduledAt: row.scheduled_at,
    deliveryPolicy: asEnum(row.delivery_policy, DELIVERY_POLICIES) ?? undefined,
    graceSeconds: typeof row.grace_seconds === "number" ? row.grace_seconds : undefined,
    targetKind: asEnum(row.target_kind, TARGET_KINDS) ?? undefined,
    targetSessionId: row.target_session_id,
    targetLaneId: row.target_lane_id,
    targetMachineKey: row.target_machine_key,
    originSessionId: row.origin_session_id,
    permissionMode: row.permission_mode,
    thinking: row.thinking,
    scheduledBy: asEnum(row.scheduled_by, ["user", "agent"] as const) ?? undefined,
    scheduledBySessionId: row.scheduled_by_session_id,
    firedAt: row.fired_at,
    lastError: row.last_error,
    moveAwayHeldAt: row.move_away_held_at,
    author: parseStoredAuthor(row.author_json),
    ...(row.created_by_person === 1 ? { createdByPerson: true } : {}),
  };
}

/**
 * `prompt_stashes.author_json` is a CRR column: every replica of the owner's
 * project database (the owner's other machines and phones) can write it, and
 * the change syncs here. So the stored author says who a draft is FOR the
 * owner's own devices; it is never proof of who wrote it, and nothing may
 * grant or refuse a right because of it. A guest is not a replica and cannot
 * write it (guests are roster peers with no changesets).
 */
function parseStoredAuthor(value: string | null): AdeMessageAuthor | null {
  if (!value) return null;
  try {
    return parseMessageAuthor(JSON.parse(value));
  } catch {
    return null;
  }
}

/**
 * Newest-first ordering across replicas. `created_at` is a hybrid stamp: this
 * machine's wall clock, or one millisecond past the newest row it has already
 * seen. That keeps locally-created rows on top even when this machine's clock
 * lags the machine that created the newest synced row.
 */
function nextCreatedAt(db: DraftDb): string {
  const latest = db.get<{ created_at: string }>(
    "select created_at from prompt_stashes order by created_at desc limit 1",
  )?.created_at;
  const latestTimestamp = latest ? Date.parse(latest) : Number.NaN;
  return new Date(Math.max(
    Date.now(),
    Number.isFinite(latestTimestamp) ? latestTimestamp + 1 : 0,
  )).toISOString();
}

/**
 * Strictly-increasing `updated_at` stamp for one row. Stays a plain ISO instant
 * for crash recovery, while ensuring same-millisecond edits, claim -> outcome transitions,
 * and first writes to legacy rows (`updated_at IS NULL`) always produce a
 * distinct version token.
 */
function nextUpdatedAt(
  previousUpdatedAt: string | null | undefined,
  fallbackCreatedAt?: string | null,
): string {
  const baseline = previousUpdatedAt ?? fallbackCreatedAt ?? null;
  const previousMs = baseline ? Date.parse(baseline) : Number.NaN;
  return new Date(Math.max(
    Date.now(),
    Number.isFinite(previousMs) ? previousMs + 1 : 0,
  )).toISOString();
}

type DraftLockDb = Partial<Pick<AdeDb, "sync">> & object;
type DraftRetentionDb = Pick<AdeDb, "run"> & Partial<Pick<AdeDb, "sync">>;

/**
 * Per-DB, per-draft-id same-host serialization for in-flight manual sends.
 *
 * Only genuinely armed scheduled rows (`kind = 'scheduled'`, `status = 'scheduled'`)
 * persist `status = 'sending'` into SQLite (so crash recovery never
 * re-arms plain, sent, cancelled, missed, or blocked rows after a crash). Other
 * manual sends keep their persisted status, atomically bump `updated_at`, and hold
 * this in-process lock through dispatch so competing same-host sends, edits,
 * claims, deletes, and retention prunes cannot race them.
 */
const inFlightManualSendsByDb = new WeakMap<object, Set<string>>();

function manualSendLockKey(db: DraftLockDb): object {
  return db.sync ?? db;
}

function activeManualSendIds(db: DraftLockDb): string[] {
  const active = inFlightManualSendsByDb.get(manualSendLockKey(db));
  return active && active.size > 0 ? Array.from(active) : [];
}

function isDraftManualSendInFlight(db: DraftLockDb, id: string): boolean {
  return inFlightManualSendsByDb.get(manualSendLockKey(db))?.has(id) ?? false;
}

function acquireDraftManualSendLock(db: DraftLockDb, id: string): (() => void) | null {
  const key = manualSendLockKey(db);
  let active = inFlightManualSendsByDb.get(key);
  if (active?.has(id)) return null;
  if (!active) {
    active = new Set();
    inFlightManualSendsByDb.set(key, active);
  }
  active.add(id);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active.delete(id);
    if (active.size === 0) {
      inFlightManualSendsByDb.delete(key);
    }
  };
}

function pruneStatusList(): string {
  return PENDING_DRAFT_STATUSES.map((status) => `'${status}'`).join(", ");
}

/**
 * Convergent retention. Scheduled rows that can still fire are never touched;
 * plain drafts and finished sends are pruned beyond their own caps, oldest
 * first. The single DELETE stays safe on partially converged replicas: adding
 * rows cannot promote an entry that was already outside the top N.
 *
 * The cap is a count, never an age. Skew is handled at the stamp instead —
 * `nextCreatedAt` never issues a timestamp older than the newest row this
 * machine has already seen — and a send armed on another machine is exempt.
 *
 * Same-DB in-flight manual sends are excluded only on the outer DELETE so the
 * inner OFFSET cap never shifts to evict a different row while they dispatch;
 * once `release()` runs in `finally`, the next retention pass prunes normally.
 */
function pruneDraftRetention(db: DraftRetentionDb): void {
  const pending = pruneStatusList();
  const inFlightIds = activeManualSendIds(db);
  const excludeInFlightClause = inFlightIds.length > 0
    ? `\n      and id not in (${inFlightIds.map(() => "?").join(", ")})`
    : "";
  const plainParams: SqlValue[] = inFlightIds.length > 0
    ? [MAX_DRAFTS, ...inFlightIds]
    : [MAX_DRAFTS];
  const scheduledParams: SqlValue[] = inFlightIds.length > 0
    ? [MAX_SCHEDULED_DRAFTS, ...inFlightIds]
    : [MAX_SCHEDULED_DRAFTS];

  db.run(
    `
      delete from prompt_stashes
      where id in (
        select id
        from prompt_stashes
        where coalesce(kind, 'draft') = 'draft'
        order by created_at desc, id desc
        limit -1 offset ?
      )${excludeInFlightClause}
    `,
    plainParams,
  );

  db.run(
    `
      delete from prompt_stashes
      where id in (
        select id
        from prompt_stashes
        where kind = 'scheduled'
          and coalesce(status, 'draft') not in (${pending})
        order by created_at desc, id desc
        limit -1 offset ?
      )${excludeInFlightClause}
    `,
    scheduledParams,
  );
}

/** Plain-draft rows (the ones the 20-row ceiling applies to). */
function countPlainDrafts(db: DraftDb): number {
  return db.get<{ count: number }>(
    "select count(*) as count from prompt_stashes where coalesce(kind, 'draft') = 'draft'",
  )?.count ?? 0;
}

function countPendingScheduledDrafts(db: DraftDb): number {
  return db.get<{ count: number }>(
    `
      select count(*) as count
      from prompt_stashes
      where kind = 'scheduled' and status in (${pruneStatusList()})
    `,
  )?.count ?? 0;
}

export function listDrafts(
  db: DraftDb,
  // The whole retained set, not the plain-draft cap: a caller listing drafts
  // is showing them to someone, and an armed send that fell past the newest
  // twenty plain drafts would otherwise be invisible while still firing. The
  // ceiling covers both the pending sends (which are never pruned) and the
  // finished ones that count against the same cap.
  limit = MAX_DRAFTS + (2 * MAX_SCHEDULED_DRAFTS),
): DraftEntry[] {
  pruneDraftRetention(db);
  const normalizedLimit = Number.isFinite(limit) ? Math.floor(limit) : MAX_DRAFTS;
  const safeLimit = Math.max(1, Math.min(MAX_DRAFTS + (2 * MAX_SCHEDULED_DRAFTS), normalizedLimit));
  return db.all<DraftRow>(
    `
      select ${DRAFT_COLUMNS}
      from prompt_stashes
      order by created_at desc, id desc
      limit ?
    `,
    [safeLimit],
  ).map((row) => fromRow(row, currentSiteId(db)));
}

export function getDraft(db: DraftDb, id: string): DraftEntry | null {
  const normalizedId = id.trim();
  if (!normalizedId) return null;
  const row = db.get<DraftRow>(
    `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
    [normalizedId],
  );
  return row ? fromRow(row, currentSiteId(db)) : null;
}

/**
 * Image paths this machine owns and must not hand to the stale temporary-
 * attachment sweep while a draft still needs them.
 */
export function listDraftAttachmentPaths(
  db: Pick<AdeDb, "get" | "all" | "run"> & Partial<Pick<AdeDb, "sync">>,
  options: { failClosedOnMissingSiteId?: boolean } = {},
): Set<string> {
  pruneDraftRetention(db);
  const localSiteId = currentSiteId(db);
  if (!localSiteId && !options.failClosedOnMissingSiteId) return new Set();
  const rows = db.all<Pick<DraftRow, "attachments_json" | "attachment_origin_site_id">>(
    `
      select attachments_json, attachment_origin_site_id
      from prompt_stashes
    `,
  );
  return new Set(rows.flatMap((row) => (
    !localSiteId || normalizeSiteId(row.attachment_origin_site_id) === localSiteId
      ? parseAttachments(row.attachments_json).items
        .filter((attachment) => attachment.type === "image")
        .map((attachment) => attachment.path)
      : []
  )));
}

type NormalizedSchedule = {
  scheduledAt: string;
  targetKind: DraftTargetKind;
  targetSessionId: string | null;
  targetLaneId: string | null;
  targetMachineKey: string | null;
  deliveryPolicy: DraftDeliveryPolicy;
  graceSeconds: number | null;
  provider: string | null;
  modelId: string | null;
  model: string | null;
  permissionMode: string | null;
  thinking: string | null;
  scheduledBy: DraftScheduledBy;
  scheduledBySessionId: string | null;
};

function normalizeSchedule(value: unknown, nowMs = Date.now()): NormalizedSchedule {
  const args = objectRecord(value);
  const scheduledAt = typeof args.scheduledAt === "string" ? args.scheduledAt.trim() : "";
  if (!scheduledAt) throw new Error(DRAFT_VALIDATION.missingTime);
  const fireAt = Date.parse(scheduledAt);
  if (!Number.isFinite(fireAt)) {
    throw new Error(DRAFT_VALIDATION.invalidTime);
  }
  if (fireAt <= nowMs) {
    throw new Error(DRAFT_VALIDATION.pastTime);
  }
  if (fireAt - nowMs > MAX_DRAFT_SCHEDULE_LEAD_MS) {
    throw new Error(DRAFT_VALIDATION.tooFarAhead);
  }

  const targetKind = asEnum(args.targetKind, TARGET_KINDS);
  if (!targetKind) {
    throw new Error(DRAFT_VALIDATION.missingTarget);
  }
  const targetSessionId = optionalString(args.targetSessionId);
  const targetLaneId = optionalString(args.targetLaneId);
  // The target is always explicit: a schedule never guesses where to send.
  if (targetKind === "existing" && !targetSessionId) {
    throw new Error(DRAFT_VALIDATION.missingChat);
  }
  if (targetKind === "new" && !targetLaneId) {
    throw new Error(DRAFT_VALIDATION.missingLane);
  }
  // A brand-new chat has to be created with a real model, so require one here
  // rather than discovering the gap at fire time when nobody is watching. A
  // client that only knows the model id is accepted: the launch resolves an
  // empty runtime-facing string, and a non-empty one is honoured as given.
  const newChatModel = draftLaunchModel({
    model: typeof args.model === "string" ? args.model : null,
    modelId: typeof args.modelId === "string" ? args.modelId : null,
  });
  if (targetKind === "new" && !newChatModel) {
    throw new Error(DRAFT_VALIDATION.missingModel);
  }

  const deliveryPolicy = asEnum(args.deliveryPolicy, DELIVERY_POLICIES) ?? "wait";
  let graceSeconds: number | null = null;
  if (deliveryPolicy === "grace") {
    const raw = args.graceSeconds;
    if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
      throw new Error(DRAFT_VALIDATION.invalidGrace);
    }
    if (raw > MAX_DRAFT_GRACE_SECONDS) {
      throw new Error(DRAFT_VALIDATION.longGrace);
    }
    graceSeconds = raw;
  }

  return {
    scheduledAt: new Date(fireAt).toISOString(),
    targetKind,
    targetSessionId: targetKind === "existing" ? targetSessionId : null,
    targetLaneId: targetKind === "new" ? targetLaneId : null,
    targetMachineKey: optionalString(args.targetMachineKey),
    deliveryPolicy,
    graceSeconds,
    provider: optionalString(args.provider),
    modelId: optionalString(args.modelId),
    model: optionalString(args.model),
    permissionMode: optionalString(args.permissionMode),
    thinking: optionalString(args.thinking),
    scheduledBy: asEnum(args.scheduledBy, ["user", "agent"] as const) ?? "user",
    scheduledBySessionId: optionalString(args.scheduledBySessionId),
  };
}

/**
 * The model that starts a chat for a "new chat" send.
 *
 * One definition, used both when a schedule is armed and when it is delivered.
 * They disagreed once — arm accepted a model id, delivery demanded the
 * runtime-facing string — and the result was a row that armed cleanly and then
 * blocked forever, so this is shared rather than restated.
 */
export function draftLaunchModel(input: {
  model?: string | null;
  modelId?: string | null;
}): string | null {
  return optionalString(input.model) ?? optionalString(input.modelId);
}

/**
 * The host's mark on `chat.createDraft` / `chat.updateDraft` arguments that a
 * person's surface sent them (the RPC server sets it for the desktop). A
 * symbol, so no payload (a CLI's JSON, an automation step, a sync peer) can
 * carry it: only code in this process can.
 */
const DRAFT_ARGS_FROM_PERSON = Symbol.for("ade.draftArgsFromPerson");

export function markDraftArgsFromPerson<T extends Record<string, unknown>>(args: T): T {
  (args as Record<symbol, unknown>)[DRAFT_ARGS_FROM_PERSON] = true;
  return args;
}

export function draftArgsFromPerson(args: unknown): boolean {
  return Boolean(args && typeof args === "object" && (args as Record<symbol, unknown>)[DRAFT_ARGS_FROM_PERSON] === true);
}

export function createDraft(
  db: DraftDb,
  value: unknown,
  /**
   * Host-only. `value` comes from a caller and its `author` is never read;
   * the host passes the author it verified here (lane sharing), and
   * `createdByPerson` when the caller's connection is a person's surface
   * (the desktop, a paired phone or web client), never from `value`.
   */
  options: { author?: AdeMessageAuthor | null; createdByPerson?: boolean } = {},
): DraftEntry {
  const author = options.author ? parseMessageAuthor(options.author) : null;
  const createdByPerson = options.createdByPerson === true;
  const args = objectRecord(value);
  const text = typeof args.text === "string" ? args.text : "";
  const attachments = normalizeAttachments(args.attachments);
  const hasLocalImages = attachments.some((attachment) => attachment.type === "image");
  const attachmentOriginSiteId = hasLocalImages
    ? currentSiteId(db)
    : null;
  if (hasLocalImages && !attachmentOriginSiteId) {
    throw new Error(DRAFT_VALIDATION.missingSite);
  }
  const schedule = args.schedule == null || args.schedule === undefined
    ? null
    : normalizeSchedule(args.schedule);
  if (!text.trim() && attachments.length === 0) {
    throw new Error(DRAFT_VALIDATION.empty);
  }
  if (text.length > MAX_DRAFT_TEXT_CHARS) {
    throw new Error(DRAFT_VALIDATION.tooLarge);
  }
  if (schedule && countPendingScheduledDrafts(db) >= MAX_SCHEDULED_DRAFTS) {
    throw new Error(DRAFT_VALIDATION.scheduleLimit);
  }
  if (!schedule && countPlainDrafts(db) >= MAX_DRAFTS) {
    pruneDraftRetention(db);
  }

  const nowIso = new Date().toISOString();
  const entry: DraftEntry = {
    id: randomUUID(),
    text,
    attachments,
    attachmentCount: attachments.length,
    attachmentsAvailable: true,
    provider: schedule?.provider ?? optionalString(args.provider),
    modelId: schedule?.modelId ?? optionalString(args.modelId),
    model: schedule?.model ?? optionalString(args.model),
    createdAt: nextCreatedAt(db),
    updatedAt: nowIso,
    kind: schedule ? "scheduled" : "draft",
    status: schedule ? "scheduled" : "draft",
    scheduledAt: schedule?.scheduledAt ?? null,
    deliveryPolicy: schedule?.deliveryPolicy,
    graceSeconds: schedule?.graceSeconds ?? undefined,
    targetKind: schedule?.targetKind,
    targetSessionId: schedule?.targetSessionId ?? null,
    targetLaneId: schedule?.targetLaneId ?? null,
    targetMachineKey: schedule?.targetMachineKey ?? null,
    originSessionId: optionalString(args.originSessionId),
    permissionMode: schedule?.permissionMode ?? null,
    thinking: schedule?.thinking ?? null,
    scheduledBy: schedule?.scheduledBy,
    scheduledBySessionId: schedule?.scheduledBySessionId ?? null,
    firedAt: null,
    lastError: null,
    moveAwayHeldAt: null,
    author,
    ...(createdByPerson ? { createdByPerson: true } : {}),
  };
  db.run(
    `
      insert into prompt_stashes(
        id, text, attachments_json, attachment_origin_site_id, provider, model_id, model, created_at,
        updated_at, kind, status, scheduled_at, delivery_policy, grace_seconds, target_kind,
        target_session_id, target_lane_id, target_machine_key, origin_session_id, permission_mode,
        thinking, scheduled_by, scheduled_by_session_id, fired_at, last_error, armed_by_site_id, author_json,
        created_by_person
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      entry.id,
      entry.text,
      JSON.stringify(entry.attachments),
      attachmentOriginSiteId,
      entry.provider,
      entry.modelId,
      entry.model ?? null,
      entry.createdAt,
      nowIso,
      entry.kind ?? "draft",
      entry.status ?? "draft",
      entry.scheduledAt ?? null,
      entry.deliveryPolicy ?? null,
      entry.graceSeconds ?? null,
      entry.targetKind ?? null,
      entry.targetSessionId ?? null,
      entry.targetLaneId ?? null,
      entry.targetMachineKey ?? null,
      entry.originSessionId ?? null,
      entry.permissionMode ?? null,
      entry.thinking ?? null,
      entry.scheduledBy ?? null,
      entry.scheduledBySessionId ?? null,
      null,
      null,
      // The runtime that arms a send owns its delivery when it names no machine.
      schedule ? currentSiteId(db) : null,
      author ? JSON.stringify(author) : null,
      createdByPerson ? 1 : null,
    ],
  );

  pruneDraftRetention(db);
  return entry;
}

export function deleteDraft(db: DraftDb, id: string): boolean {
  const normalizedId = id.trim();
  if (!normalizedId) {
    throw new Error("A draft id is required.");
  }
  if (isDraftManualSendInFlight(db, normalizedId)) {
    throw new AdeExpectedError("This draft is currently being sent and cannot be deleted right now.", "user");
  }
  const existing = db.get<{ id: string; status: string | null }>(
    "select id, status from prompt_stashes where id = ? limit 1",
    [normalizedId],
  );
  if (!existing) return false;
  if (existing.status === "sending") {
    throw new AdeExpectedError("This draft is currently being sent and cannot be deleted right now.", "user");
  }
  const deleteSql = "delete from prompt_stashes where id = ? and coalesce(status, 'draft') != 'sending'";
  if (db.runChanged) {
    if (db.runChanged(deleteSql, [normalizedId]) === 1) return true;
    const latest = db.get<{ status: string | null }>(
      "select status from prompt_stashes where id = ? limit 1",
      [normalizedId],
    );
    if (latest?.status === "sending") {
      throw new AdeExpectedError("This draft is currently being sent and cannot be deleted right now.", "user");
    }
    return false;
  }
  db.run(deleteSql, [normalizedId]);
  return true;
}

/**
 * Claim a draft before putting it in a composer, and return the claimed row.
 *
 * The delete *is* the claim: only the caller whose delete actually removed the
 * row may fill a composer, so the sequential two-machine case (restore on one
 * machine, then the other refreshes) can no longer put the same text in two
 * composers. Two humans clicking the same row on two machines at the same
 * instant is still decided by CRR convergence afterwards rather than before —
 * see docs/features/chat/drafts-and-scheduled-send.md.
 */
export function claimDraft(db: DraftDb, id: string, expectedUpdatedAt?: string): DraftEntry | null {
  const normalizedId = id.trim();
  if (!normalizedId) {
    throw new Error("A draft id is required.");
  }
  if (isDraftManualSendInFlight(db, normalizedId)) {
    throw new AdeExpectedError("This draft is currently being sent and cannot be attached right now.", "user");
  }
  // The runtime's SQLite handle is synchronous and single-connection, so the
  // read and the delete below cannot interleave with another claim here.
  const row = db.get<DraftRow>(
    `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
    [normalizedId],
  );
  if (!row) return null;
  if (expectedUpdatedAt !== undefined && (row.updated_at ?? row.created_at) !== expectedUpdatedAt) {
    throw new AdeExpectedError("This draft changed while it was opening. Try again.", "user");
  }
  const entry = fromRow(row, currentSiteId(db));
  if (entry.status === "sending") {
    throw new AdeExpectedError("This draft is currently being sent and cannot be attached right now.", "user");
  }
  // An armed send is not an attachable draft. Deleting it here would silently
  // cancel a send the user is still expecting; the scheduler must be the one
  // to consume it.
  if (entry.kind === "scheduled" && entry.status !== "sent" && entry.status !== "cancelled") {
    throw new AdeExpectedError("This is a scheduled send. Cancel its schedule before attaching it.", "user");
  }
  const deleteSql = expectedUpdatedAt === undefined
    ? "delete from prompt_stashes where id = ? and coalesce(status, 'draft') != 'sending'"
    : "delete from prompt_stashes where id = ? and coalesce(status, 'draft') != 'sending' and coalesce(updated_at, created_at) = ?";
  const deleteArgs = expectedUpdatedAt === undefined ? [normalizedId] : [normalizedId, expectedUpdatedAt];
  if (db.runChanged) {
    if (db.runChanged(deleteSql, deleteArgs) !== 1) {
      const latest = db.get<{ status: string | null }>(
        "select status from prompt_stashes where id = ? limit 1",
        [normalizedId],
      );
      if (latest?.status === "sending") {
        throw new AdeExpectedError("This draft is currently being sent and cannot be attached right now.", "user");
      }
      return null;
    }
    return entry;
  }
  db.run(deleteSql, deleteArgs);
  return entry;
}

/**
 * The columns `updateDraft` is allowed to write. Naming them as a union keeps
 * the patch object honest: a key that is not a real column is a compile error
 * rather than a silently ignored assignment.
 */
type DraftPatchColumn =
  | "text"
  | "kind"
  | "status"
  | "scheduled_at"
  | "delivery_policy"
  | "grace_seconds"
  | "target_kind"
  | "target_session_id"
  | "target_lane_id"
  | "target_machine_key"
  | "permission_mode"
  | "thinking"
  | "scheduled_by"
  | "scheduled_by_session_id"
  | "armed_by_site_id"
  | "model"
  | "provider"
  | "model_id"
  | "last_error"
  | "move_away_held_at"
  | "created_by_person";

function draftConflictError(
  row: DraftRow,
  intent: { hasSchedule: boolean; unschedule: boolean },
  guards: { expectedUpdatedAt: string | null; expectedStatus: DraftStatus | null },
): AdeExpectedError | null {
  const currentStatus = asEnum(row.status, DRAFT_STATUSES) ?? "draft";
  const currentUpdatedAt = row.updated_at ?? row.created_at;

  // Never mutate a row whose delivery is in flight: changing `updated_at`
  // invalidates the claim token (`setDraftStatusIfSending`), and changing
  // `status` can re-arm or revert an already-delivering send.
  if (currentStatus === "sending") {
    return new AdeExpectedError(
      "This draft is currently being sent and cannot be changed right now.",
      "user",
    );
  }
  if (intent.unschedule && currentStatus === "sent") {
    return new AdeExpectedError(
      "This draft was already sent and cannot be unscheduled.",
      "user",
    );
  }
  // Re-arming an already-sent row requires the caller to explicitly prove it
  // observed BOTH `status: "sent"` AND the current `updatedAt`. That preserves
  // intentional re-scheduling from a refreshed view while stopping stale forms,
  // hardcoded status overrides, and unversioned old clients from silently
  // re-arming a delivered message.
  if (
    intent.hasSchedule
    && currentStatus === "sent"
    && !(guards.expectedStatus === "sent" && guards.expectedUpdatedAt !== null)
  ) {
    return new AdeExpectedError(
      "This draft was already sent. Refresh drafts before scheduling it again.",
      "user",
    );
  }
  if (guards.expectedStatus !== null && currentStatus !== guards.expectedStatus) {
    if (currentStatus === "sent") {
      return new AdeExpectedError(
        "This draft was already sent and was not updated.",
        "user",
      );
    }
    return new AdeExpectedError(
      `This draft changed while you were editing it (status is now ${currentStatus}). Refresh drafts and try again.`,
      "user",
    );
  }
  if (guards.expectedUpdatedAt !== null && currentUpdatedAt !== guards.expectedUpdatedAt) {
    if (currentStatus === "sent") {
      return new AdeExpectedError(
        "This draft was already sent and was not updated.",
        "user",
      );
    }
    return new AdeExpectedError(
      "This draft was updated elsewhere while you were editing it. Refresh drafts and try again.",
      "user",
    );
  }
  return null;
}

/**
 * Edit a draft's text, or arm/retime/clear its schedule. Returns the updated
 * row, or null when the draft is gone (taken on another machine).
 *
 * `options.byPerson` is host-only, like `createDraft`'s `createdByPerson`:
 * an edit from anywhere else (an agent, a plain `daex drafts` shell) makes
 * the draft no longer the person's alone, so its delivery stops counting as theirs.
 */
export function updateDraft(db: DraftDb, value: unknown, options: { byPerson?: boolean } = {}): DraftEntry | null {
  const args = objectRecord(value);
  const id = optionalString(args.id);
  if (!id) throw new Error("A draft id is required.");
  if (isDraftManualSendInFlight(db, id)) {
    throw new AdeExpectedError(
      "This draft is currently being sent and cannot be changed right now.",
      "user",
    );
  }
  let expectedUpdatedAt: string | null = null;
  if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== null) {
    const parsed = optionalString(args.expectedUpdatedAt);
    if (!parsed) {
      throw new AdeExpectedError("Expected draft version is invalid.", "user");
    }
    expectedUpdatedAt = parsed;
  }
  let expectedStatus: DraftStatus | null = null;
  if (args.expectedStatus !== undefined && args.expectedStatus !== null) {
    const parsed = asEnum(args.expectedStatus, DRAFT_STATUSES);
    if (!parsed) {
      throw new AdeExpectedError("Expected draft status is invalid.", "user");
    }
    expectedStatus = parsed;
  }

  const existing = db.get<DraftRow>(
    `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
    [id],
  );
  if (!existing) return null;

  const unschedule = args.unschedule === true;
  const hasSchedule = !unschedule && args.schedule !== undefined && args.schedule !== null;
  const conflict = draftConflictError(
    existing,
    { hasSchedule, unschedule },
    { expectedUpdatedAt, expectedStatus },
  );
  if (conflict) throw conflict;

  const patch: Partial<Record<DraftPatchColumn, SqlValue>> = {};
  if (typeof args.text === "string") {
    if (args.text.length > MAX_DRAFT_TEXT_CHARS) {
      throw new Error(DRAFT_VALIDATION.tooLarge);
    }
    if (!args.text.trim() && parseAttachments(existing.attachments_json).items.length === 0) {
      // `createDraft` refuses an empty draft; an edit must not be the way in.
      throw new Error(DRAFT_VALIDATION.empty);
    }
    patch.text = args.text;
  }

  if (unschedule) {
    patch.kind = "draft";
    patch.status = "draft";
    patch.scheduled_at = null;
    patch.delivery_policy = null;
    patch.grace_seconds = null;
    patch.target_kind = null;
    patch.target_session_id = null;
    patch.target_lane_id = null;
    patch.target_machine_key = null;
    patch.model = null;
    patch.provider = null;
    patch.model_id = null;
    patch.permission_mode = null;
    patch.thinking = null;
    patch.scheduled_by = null;
    patch.scheduled_by_session_id = null;
    // Nothing to deliver any more, so nothing owns it either.
    patch.armed_by_site_id = null;
    patch.last_error = null;
    patch.move_away_held_at = null;
  } else if (hasSchedule) {
    const existingStatus = asEnum(existing.status, DRAFT_STATUSES) ?? "draft";
    const wasPending = (PENDING_DRAFT_STATUSES as readonly string[]).includes(existingStatus);
    if (!wasPending && countPendingScheduledDrafts(db) >= MAX_SCHEDULED_DRAFTS) {
      throw new Error(DRAFT_VALIDATION.scheduleLimit);
    }
    const schedule = normalizeSchedule(args.schedule);
    patch.kind = "scheduled";
    patch.status = "scheduled";
    patch.scheduled_at = schedule.scheduledAt;
    patch.delivery_policy = schedule.deliveryPolicy;
    patch.grace_seconds = schedule.graceSeconds;
    patch.target_kind = schedule.targetKind;
    patch.target_session_id = schedule.targetSessionId;
    patch.target_lane_id = schedule.targetLaneId;
    patch.target_machine_key = schedule.targetMachineKey;
    patch.model = schedule.model;
    // The retime writes the whole captured config back, not just the model:
    // leaving the old provider behind pointed the send at a different harness.
    patch.provider = schedule.provider;
    patch.model_id = schedule.modelId;
    patch.permission_mode = schedule.permissionMode;
    patch.thinking = schedule.thinking;
    patch.scheduled_by = schedule.scheduledBy;
    patch.scheduled_by_session_id = schedule.scheduledBySessionId;
    patch.armed_by_site_id = currentSiteId(db);
    patch.last_error = null;
    patch.move_away_held_at = null;
  }

  if (Object.keys(patch).length === 0) {
    return fromRow(existing, currentSiteId(db));
  }
  if (options.byPerson !== true && existing.created_by_person != null) patch.created_by_person = null;
  const keys = Object.keys(patch) as DraftPatchColumn[];
  const updatedAt = nextUpdatedAt(existing.updated_at, existing.created_at);
  const assignments = [...keys, "updated_at"].map((key) => `${key} = ?`).join(", ");
  const values = keys.map((key) => patch[key as DraftPatchColumn] as SqlValue);
  const whereClauses = [
    "id = ?",
    "coalesce(status, 'draft') != 'sending'",
  ];
  const whereValues: SqlValue[] = [id];
  const allowRearmingSent = hasSchedule && expectedStatus === "sent" && expectedUpdatedAt !== null;
  if (unschedule || (hasSchedule && !allowRearmingSent)) {
    whereClauses.push("coalesce(status, 'draft') != 'sent'");
  }
  if (expectedUpdatedAt !== null) {
    whereClauses.push("coalesce(updated_at, created_at) = ?");
    whereValues.push(expectedUpdatedAt);
  }
  if (expectedStatus !== null) {
    whereClauses.push("coalesce(status, 'draft') = ?");
    whereValues.push(expectedStatus);
  }
  const sql = `update prompt_stashes set ${assignments} where ${whereClauses.join(" and ")}`;
  const sqlValues = [...values, updatedAt, ...whereValues];
  const changed = db.runChanged
    ? db.runChanged(sql, sqlValues)
    : (() => {
        db.run(sql, sqlValues);
        return db.get<{ updated_at: string | null }>(
          "select updated_at from prompt_stashes where id = ? limit 1",
          [id],
        )?.updated_at === updatedAt
          ? 1
          : 0;
      })();
  if (changed !== 1) {
    const latest = db.get<DraftRow>(
      `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
      [id],
    );
    if (!latest) return null;
    throw draftConflictError(
      latest,
      { hasSchedule, unschedule },
      { expectedUpdatedAt, expectedStatus },
    ) ?? new AdeExpectedError(
      "This draft changed while you were editing it. Refresh drafts and try again.",
      "user",
    );
  }
  return getDraft(db, id);
}

/**
 * Take exclusive ownership of a due send before delivering it.
 *
 * The status flip is the claim: `scheduled` -> `sending` matches at most one
 * row, so the runtime that wins is the only one that delivers. This makes
 * delivery exactly-once per runtime across a restart or an overlapping sweep,
 * and it is what keeps a second brain from re-sending a row whose turn is
 * already in flight.
 */
export type ClaimScheduledDraftOptions = {
  /** Listed `updatedAt` (or `createdAt` fallback); rejects if the row was edited or retimed since listing. */
  expectedUpdatedAt?: string | null;
  /** Current wall-clock ms; rejects if the row was moved into the future since listing. */
  dueAtMs?: number;
};

export function claimScheduledDraft(
  db: DraftDb,
  id: string,
  options: ClaimScheduledDraftOptions = {},
): string | null {
  if (isDraftManualSendInFlight(db, id)) return null;
  // Strictly increasing, the way `nextCreatedAt` stamps a new row: the token
  // identifies THIS claim, and two claims inside one millisecond would
  // otherwise be indistinguishable, letting a superseded delivery write its
  // outcome over the claim that replaced it. It stays a plain ISO instant so
  // the stale sweep's `updated_at < cutoff` comparison keeps working.
  const previous = db.get<{
    kind: string | null;
    status: string | null;
    updated_at: string | null;
    created_at: string | null;
    scheduled_at: string | null;
  }>(
    "select kind, status, updated_at, created_at, scheduled_at from prompt_stashes where id = ? limit 1",
    [id],
  );
  if (!previous) return null;

  const expectedUpdatedAt = optionalString(options.expectedUpdatedAt);
  const dueAtIso = options.dueAtMs !== undefined && Number.isFinite(options.dueAtMs)
    ? new Date(options.dueAtMs).toISOString()
    : null;

  const claimedAt = nextUpdatedAt(previous.updated_at, previous.created_at);
  const whereClauses = [
    "id = ?",
    "kind = 'scheduled'",
    "status = 'scheduled'",
  ];
  const whereValues: SqlValue[] = [id];
  if (expectedUpdatedAt !== null) {
    whereClauses.push("coalesce(updated_at, created_at) = ?");
    whereValues.push(expectedUpdatedAt);
  }
  if (dueAtIso !== null) {
    whereClauses.push("scheduled_at is not null");
    whereClauses.push("scheduled_at <= ?");
    whereValues.push(dueAtIso);
  }
  const claimSql =
    `update prompt_stashes set status = 'sending', updated_at = ? where ${whereClauses.join(" and ")}`;
  const claimValues: SqlValue[] = [claimedAt, ...whereValues];
  if (db.runChanged) {
    return db.runChanged(claimSql, claimValues) === 1 ? claimedAt : null;
  }
  // Adapters without `runChanged` (narrow test doubles) fall back to a read
  // then write, which is still atomic inside one synchronous connection.
  if (previous.kind !== "scheduled" || previous.status !== "scheduled") return null;
  const currentUpdatedAt = previous.updated_at ?? previous.created_at;
  if (expectedUpdatedAt !== null && currentUpdatedAt !== expectedUpdatedAt) return null;
  if (dueAtIso !== null && (!previous.scheduled_at || previous.scheduled_at > dueAtIso)) return null;
  db.run(claimSql, claimValues);
  return claimedAt;
}

export type ManualDraftClaimResult =
  | {
    ok: true;
    entry: DraftEntry;
    claimToken: string;
    previousStatus: DraftStatus;
    /**
     * Status persisted in SQLite while this send is in flight: `"sending"` for
     * genuinely armed scheduled rows, and `previousStatus` for all other rows
     * so crash recovery never re-arms non-scheduled rows.
     */
    claimedStatus: DraftStatus;
    /** Releases the per-DB, per-draft same-host lock; always call in `finally`. */
    release: () => void;
  }
  | {
    ok: false;
    error: string;
  };

function draftSendNowConflictError(
  row: DraftRow,
  guards: { expectedUpdatedAt: string | null; expectedStatus: DraftStatus | null },
): string | null {
  const currentStatus = asEnum(row.status, DRAFT_STATUSES) ?? "draft";
  const currentUpdatedAt = row.updated_at ?? row.created_at;

  if (currentStatus === "sending") {
    return "This send is already going out.";
  }
  // Prevent stale panels, hardcoded status overrides, or unversioned calls from
  // re-sending an already-sent draft. Explicit intentional resend (e.g. CLI
  // `daex drafts now <sent-id>`) must supply BOTH `expectedStatus: "sent"` AND
  // the current `expectedUpdatedAt`.
  if (
    currentStatus === "sent"
    && !(guards.expectedStatus === "sent" && guards.expectedUpdatedAt !== null)
  ) {
    return "This draft was already sent.";
  }
  if (guards.expectedStatus !== null && currentStatus !== guards.expectedStatus) {
    return `This draft changed while you were viewing it (status is now ${currentStatus}). Refresh drafts and try again.`;
  }
  if (guards.expectedUpdatedAt !== null && currentUpdatedAt !== guards.expectedUpdatedAt) {
    return currentStatus === "sent"
      ? "This draft was already sent."
      : "This draft was updated elsewhere while you were viewing it. Refresh drafts and try again.";
  }
  return null;
}

/**
 * Atomically claim an eligible draft for immediate manual delivery ("Send now").
 *
 * Only genuinely armed scheduled rows (`kind = 'scheduled'`, `status = 'scheduled'`)
 * transition to persistent `status = 'sending'` (serializing with the automatic
 * scheduler and preserving existing crash recovery). All other manual sends
 * preserve their persisted status, atomically bump `updated_at` against the
 * observed status and version (even for unversioned calls), and hold a per-DB,
 * per-draft in-process lock through dispatch until `release()` runs in `finally`.
 */
export function claimDraftForManualSend(db: DraftDb, value: unknown): ManualDraftClaimResult {
  const args = typeof value === "string" ? { id: value } : objectRecord(value);
  const id = optionalString(args.id);
  if (!id) return { ok: false, error: "A draft id is required." };

  let expectedUpdatedAt: string | null = null;
  if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== null) {
    const parsed = optionalString(args.expectedUpdatedAt);
    if (!parsed) return { ok: false, error: "Expected draft version is invalid." };
    expectedUpdatedAt = parsed;
  }
  let expectedStatus: DraftStatus | null = null;
  if (args.expectedStatus !== undefined && args.expectedStatus !== null) {
    const parsed = asEnum(args.expectedStatus, DRAFT_STATUSES);
    if (!parsed) return { ok: false, error: "Expected draft status is invalid." };
    expectedStatus = parsed;
  }

  const release = acquireDraftManualSendLock(db, id);
  if (!release) return { ok: false, error: "This send is already going out." };

  let handedOff = false;
  try {
    const existing = db.get<DraftRow>(
      `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
      [id],
    );
    if (!existing) return { ok: false, error: "That draft is gone." };

    const preCheckError = draftSendNowConflictError(existing, { expectedUpdatedAt, expectedStatus });
    if (preCheckError) return { ok: false, error: preCheckError };

    const existingKind = asEnum(existing.kind, DRAFT_KINDS) ?? "draft";
    const previousStatus = asEnum(existing.status, DRAFT_STATUSES) ?? "draft";
    const existingUpdatedAt = existing.updated_at ?? existing.created_at;
    const isArmedScheduled = existingKind === "scheduled" && previousStatus === "scheduled";
    const claimedStatus: DraftStatus = isArmedScheduled ? "sending" : previousStatus;
    const claimedAt = nextUpdatedAt(existing.updated_at, existing.created_at);

    const sql = isArmedScheduled
      ? `update prompt_stashes set status = 'sending', updated_at = ?
         where id = ? and kind = 'scheduled' and status = 'scheduled' and coalesce(updated_at, created_at) = ?`
      : `update prompt_stashes set updated_at = ?
         where id = ?
           and coalesce(kind, 'draft') = ?
           and coalesce(status, 'draft') = ?
           and coalesce(updated_at, created_at) = ?`;
    const sqlValues: SqlValue[] = isArmedScheduled
      ? [claimedAt, id, existingUpdatedAt]
      : [claimedAt, id, existingKind, previousStatus, existingUpdatedAt];

    const changed = db.runChanged
      ? db.runChanged(sql, sqlValues)
      : (() => {
          db.run(sql, sqlValues);
          const post = db.get<{ status: string | null; updated_at: string | null }>(
            "select status, updated_at from prompt_stashes where id = ? limit 1",
            [id],
          );
          const postStatus = asEnum(post?.status, DRAFT_STATUSES) ?? "draft";
          return postStatus === claimedStatus && post?.updated_at === claimedAt ? 1 : 0;
        })();
    if (changed !== 1) {
      const latest = db.get<DraftRow>(
        `select ${DRAFT_COLUMNS} from prompt_stashes where id = ? limit 1`,
        [id],
      );
      if (!latest) return { ok: false, error: "That draft is gone." };
      return {
        ok: false,
        error: draftSendNowConflictError(latest, { expectedUpdatedAt, expectedStatus })
          ?? "This draft changed while you were viewing it. Refresh drafts and try again.",
      };
    }
    handedOff = true;
    return {
      ok: true,
      entry: fromRow(existing, currentSiteId(db)),
      claimToken: claimedAt,
      previousStatus,
      claimedStatus,
      release,
    };
  } finally {
    if (!handedOff) release();
  }
}

/**
 * Record an outcome only while THIS claim token and expected status still own
 * the row. Armed scheduled claims expect `status = 'sending'`; non-scheduled
 * manual claims expect their preserved `previousStatus`.
 */
export function setDraftStatusIfClaimed(
  db: DraftDb,
  id: string,
  patch: {
    status: DraftStatus;
    firedAt?: string | null;
    lastError?: string | null;
    scheduledAt?: string | null;
    moveAwayHeldAt?: string | null;
  },
  claimedAt: string,
  expectedStatus: DraftStatus = "sending",
): boolean {
  const now = nextUpdatedAt(claimedAt);
  const updateScheduledAt = patch.scheduledAt !== undefined;
  const updateMoveAwayHeldAt = patch.moveAwayHeldAt !== undefined;
  const sql = `update prompt_stashes
       set status = ?, fired_at = coalesce(?, fired_at), last_error = ?,
           scheduled_at = case when ? = 1 then ? else scheduled_at end,
           move_away_held_at = case when ? = 1 then ? else move_away_held_at end,
           updated_at = ?
       where id = ? and coalesce(status, 'draft') = ? and updated_at = ?`;
  const values: SqlValue[] = [
    patch.status,
    patch.firedAt ?? null,
    patch.lastError ?? null,
    updateScheduledAt ? 1 : 0,
    patch.scheduledAt ?? null,
    updateMoveAwayHeldAt ? 1 : 0,
    patch.moveAwayHeldAt ?? null,
    now,
    id,
    expectedStatus,
    claimedAt,
  ];
  if (db.runChanged) {
    return db.runChanged(sql, values) === 1;
  }
  // Without a change count, re-read: our own write is the only one that leaves
  // this row's `updated_at` equal to the value just written.
  db.run(sql, values);
  return db.get<{ updated_at: string | null }>(
    "select updated_at from prompt_stashes where id = ? limit 1",
    [id],
  )?.updated_at === now;
}

/**
 * Record an outcome only while THIS claim still owns the row.
 *
 * `claimedAt` is the token `claimScheduledDraft` wrote into `updated_at`, and
 * the write is refused unless it is still there. That is what makes it an
 * ownership check rather than a status check: the stale sweep returns a row to
 * the queue after ten minutes, and a runtime that re-claims it writes a new
 * token — so the first delivery cannot report an outcome over the second's
 * claim. Returns false when the write was refused.
 */
export function setDraftStatusIfSending(
  db: DraftDb,
  id: string,
  patch: {
    status: DraftStatus;
    firedAt?: string | null;
    lastError?: string | null;
    scheduledAt?: string | null;
    moveAwayHeldAt?: string | null;
  },
  claimedAt: string,
): boolean {
  return setDraftStatusIfClaimed(db, id, patch, claimedAt, "sending");
}

/** Statuses/errors the scheduler writes back onto a row. */
export function setDraftStatus(db: DraftDb,
  id: string,
  patch: {
    status: DraftStatus;
    firedAt?: string | null;
    lastError?: string | null;
    scheduledAt?: string | null;
    moveAwayHeldAt?: string | null;
  },
): void {
  const previous = db.get<{ updated_at: string | null; created_at: string | null }>(
    "select updated_at, created_at from prompt_stashes where id = ? limit 1",
    [id],
  );
  const now = nextUpdatedAt(previous?.updated_at, previous?.created_at);
  const updateScheduledAt = patch.scheduledAt !== undefined;
  const updateMoveAwayHeldAt = patch.moveAwayHeldAt !== undefined;
  db.run(
    `
      update prompt_stashes
      set status = ?, fired_at = coalesce(?, fired_at), last_error = ?,
          scheduled_at = case when ? = 1 then ? else scheduled_at end,
          move_away_held_at = case when ? = 1 then ? else move_away_held_at end,
          updated_at = ?
      where id = ?
    `,
    [
      patch.status,
      patch.firedAt ?? null,
      patch.lastError ?? null,
      updateScheduledAt ? 1 : 0,
      patch.scheduledAt ?? null,
      updateMoveAwayHeldAt ? 1 : 0,
      patch.moveAwayHeldAt ?? null,
      now,
      id,
    ],
  );
}

/**
 * Machine keys arrive from several places — this host's relay identity, the
 * desktop's machine picker, and the phone's account directory — and they are
 * equal as identity but not always as text. Comparing them normalized stops a
 * send from being stranded by casing alone.
 */
function sameMachineKey(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = left?.trim().toLowerCase();
  const b = right?.trim().toLowerCase();
  return Boolean(a) && Boolean(b) && a === b;
}

/**
 * Scheduled sends that are due to fire on this machine, oldest fire time
 * first. `machineKey` filters to rows this runtime owns: another machine's
 * row is visible over sync but must not be delivered from here.
 *
 * A row already `sending` is excluded — it was claimed by a runtime and must
 * not be delivered twice. `createDraftClaimRecovery` returns one to the queue
 * if the runtime that claimed it died mid-send.
 */
export function listDueScheduledDrafts(
  db: DraftDb,
  machineKey: string | null,
  nowMs = Date.now(),
): DraftEntry[] {
  const nowIso = new Date(nowMs).toISOString();
  const localSiteId = currentSiteId(db);
  const rows = db.all<DraftRow>(
    `
      select ${DRAFT_COLUMNS}
      from prompt_stashes
      where kind = 'scheduled'
        and status = 'scheduled'
        and scheduled_at is not null
        and scheduled_at <= ?
      order by scheduled_at asc, created_at asc
    `,
    [nowIso],
  );
  const localSite = normalizeSiteId(localSiteId);

  return rows.filter((row) => {
    const target = row.target_machine_key?.trim() || null;
    // An explicitly named machine owns the send.
    if (target) return sameMachineKey(target, machineKey);
    // Otherwise the runtime that armed it does. A row from a build that did
    // not stamp one is left unowned so an already-armed send still fires.
    const armedBy = normalizeSiteId(row.armed_by_site_id);
    return armedBy == null || (localSite != null && armedBy === localSite);
  }).map((row) => fromRow(row, localSiteId));
}

const STALE_DRAFT_CLAIM_MS = 10 * 60_000;

export type DraftClaimRecovery = {
  releaseStale(nowMs: number): number;
  nextAt(minAt?: number, wakeOnly?: boolean): number | null;
};

/**
 * Snapshot unfinished sends before this runtime can claim anything. A quick
 * restart may find claims too young to release. Revisit only those tokens,
 * never a later send that happens to run for more than ten minutes.
 */
export function createDraftClaimRecovery(
  db: DraftDb,
  machineKey: () => string | null,
): DraftClaimRecovery {
  const rows = db.all<{
    id: string;
    updated_at: string;
    target_machine_key: string | null;
    armed_by_site_id: string | null;
  }>(`select id, updated_at, target_machine_key, armed_by_site_id from prompt_stashes
      where kind = 'scheduled' and status = 'sending' and updated_at is not null`);
  const pending = rows
    .filter((row) => !isDraftManualSendInFlight(db, row.id))
    // Preserve the strict updated_at < cutoff boundary.
    .map((row) => ({ ...row, releaseAt: Date.parse(row.updated_at) + STALE_DRAFT_CLAIM_MS + 1 }))
    .filter((row) => Number.isFinite(row.releaseAt))
    .sort((a, b) => a.releaseAt - b.releaseAt);

  // The bridge may not have a machine identity at startup. Check again
  // on the next scheduler sweep if ownership is still unknown.
  const owned = (row: typeof pending[number]): boolean | null => {
    const target = row.target_machine_key?.trim();
    const owner = target || normalizeSiteId(row.armed_by_site_id);
    if (!owner) return true;
    const local = target ? machineKey() : currentSiteId(db);
    return local ? sameMachineKey(owner, local) : null;
  };
  const stillClaimed = "id = ? and kind = 'scheduled' and status = 'sending' and updated_at = ?";

  return {
    releaseStale(nowMs) {
      let released = 0;
      for (let i = pending.length - 1; i >= 0; i--) {
        const row = pending[i]!;
        if (nowMs < row.releaseAt) continue;
        const local = owned(row);
        if (local == null) continue;
        if (local && !isDraftManualSendInFlight(db, row.id)) {
          const sql = `update prompt_stashes set status = 'scheduled' where ${stillClaimed}`;
          if (db.runChanged) released += db.runChanged(sql, [row.id, row.updated_at]);
          else db.run(sql, [row.id, row.updated_at]);
        }
        pending.splice(i, 1);
      }
      return released;
    },
    nextAt(minAt, wakeOnly) {
      return pending.find((row) => {
        if (minAt != null && row.releaseAt < minAt) return false;
        if (!wakeOnly) return true;
        // Avoid waking a sleeping machine for a claim that has since finished
        // or been replaced. The guarded update checks again on wake.
        return owned(row) && db.get(
          `select 1 from prompt_stashes where ${stillClaimed} and move_away_held_at is null`,
          [row.id, row.updated_at],
        );
      })?.releaseAt ?? null;
    },
  };
}

/** Every armed send, for the drafts list's Scheduled bucket. */
export function listScheduledDrafts(db: DraftDb): DraftEntry[] {
  const localSiteId = currentSiteId(db);
  return db.all<DraftRow>(
    `
      select ${DRAFT_COLUMNS}
      from prompt_stashes
      where kind = 'scheduled'
      order by scheduled_at asc, created_at desc
    `,
  ).map((row) => fromRow(row, localSiteId));
}

/**
 * A scheduled send this far past due is stuck retrying (its images never
 * came, its chat keeps failing), not about to go: a sleeping DAEX Cloud
 * computer is not woken or kept awake for it.
 */
export const OVERDUE_DRAFT_WAKE_IGNORE_MS = 10 * 60_000;

type OwnedDraftRow = Pick<DraftRow, "scheduled_at" | "target_machine_key" | "armed_by_site_id" | "move_away_held_at">;

/**
 * The soonest fire time of an armed send this machine owns that `counts`
 * keeps. Machine-untargeted rows belong to whichever runtime is running, so
 * they count here; another machine's targeted row does not.
 */
function soonestOwnedDraftFireAt(
  db: DraftDb,
  machineKey: string | null,
  counts: (row: OwnedDraftRow, fireAt: number) => boolean,
): number | null {
  const rows = db.all<OwnedDraftRow>(
    `
      select scheduled_at, target_machine_key, armed_by_site_id, move_away_held_at
      from prompt_stashes
      where kind = 'scheduled'
        and status = 'scheduled'
        and scheduled_at is not null
      order by scheduled_at asc
    `,
  );
  const localSite = normalizeSiteId(currentSiteId(db));
  for (const row of rows) {
    const target = row.target_machine_key?.trim() || null;
    if (target && !sameMachineKey(target, machineKey)) continue;
    if (!target) {
      const armedBy = normalizeSiteId(row.armed_by_site_id);
      if (armedBy != null && armedBy !== localSite) continue;
    }
    const fireAt = row.scheduled_at ? Date.parse(row.scheduled_at) : Number.NaN;
    if (Number.isFinite(fireAt) && counts(row, fireAt)) return fireAt;
  }
  return null;
}

/**
 * The soonest fire time this machine still has to fire, retries included, or
 * null when it owns nothing pending. The scheduler arms its timer on it.
 */
export function nextScheduledDraftFireAt(
  db: DraftDb,
  machineKey: string | null,
): number | null {
  return soonestOwnedDraftFireAt(db, machineKey, () => true);
}

/**
 * The soonest fire time worth waking a sleeping DAEX Cloud computer for, or
 * keeping it awake for. A send held because its chat moved to another machine
 * waits on that machine, not on this one's clock, and one more than
 * {@link OVERDUE_DRAFT_WAKE_IGNORE_MS} past due is stuck: neither counts, or
 * it would keep a paid computer running for good. Both still fire when the
 * computer is awake for anything else. `minAt` is the caller's own cutoff
 * for overdue timers: a send due before it does not count, so it never hides
 * a later one the caller would keep.
 */
export function nextWakeableDraftFireAt(
  db: DraftDb,
  machineKey: string | null,
  nowMs: number,
  minAt?: number,
): number | null {
  return soonestOwnedDraftFireAt(
    db,
    machineKey,
    (row, fireAt) => !row.move_away_held_at
      && fireAt > nowMs - OVERDUE_DRAFT_WAKE_IGNORE_MS
      && (minAt == null || fireAt >= minAt),
  );
}
