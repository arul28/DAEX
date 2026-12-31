import * as Sentry from "@sentry/cloudflare";
import { requestMachineKey } from "../machineGrants";
import { checkMissingObject, storageAccessFailed } from "../operationalFailures";
import {
  CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
  CLOUD_CHAT_MAX_ACCOUNT_BYTES,
  CLOUD_CHAT_MAX_PAGE_PARTS,
  CLOUD_CHAT_MAX_PART_BYTES,
  CLOUD_CHAT_PROOF_ID,
  CLOUD_CHAT_PROOF_MAX_BYTES,
  CLOUD_CHAT_PROOF_MAX_PER_CHAT,
  CLOUD_CHAT_PROOF_MIME,
  CLOUD_CHAT_PROOF_SOURCE_HEADER,
  CLOUD_CHAT_PROOF_COPY_HEADER,
  cloudChatProofKindOf,
  type CloudChatProofSource,
  type CloudChatComputer,
  type CloudChatMoveResult,
  type CloudChatPartResponse,
  type CloudChatRow,
  type CloudChatRowInput,
  type CloudChatSettleResponse,
  CLOUD_PATHS,
  type CloudChatTranscriptPage,
  type CloudComputerDeleteReason,
  CLOUD_INSTANCE_ID,
  cloudChatRowSettingsOf,
  cloudLaneColorOf,
  cloudSessionLeadOf,
  cloudWorkGroupOf,
} from "./contract";
import { LEAD_STAYS_OPEN_MESSAGE } from "../../../desktop/src/shared/lead";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, fail, json, pageCursorOf, pageCursorSql, readJson } from "./http";
import { inList, projectKeysOf } from "./repositoryAddresses";
import { lastLaneSizes, type PreloadedKeptLanes } from "./lanesWithoutComputer";
import { macReaches } from "./macSwitch";
import { normalizeSessionStatusNote } from "../../../desktop/src/shared/sessionStatusNote";
import { payPromoQuietly } from "./promoCodes";
import type { CloudProvider } from "./provider";
import { rewardAfterCloudChat } from "./referrals";
import { releaseComputersOfEndedCopies } from "./runnerComputers";
import { captureCloudSafety, type CloudWaitUntil } from "./analytics";
import { drainPages, logCloud, moveQueuedMessagesStatement, ownMachineMoveTarget, ownedComputer, warnCloud, workedSinceMoveSql, type CloudEnv } from "./store";
import { digestFor, openBytes, openText, sealBytes, sealText, userKeys, type UserKeys } from "./seal";
import { deleteCapsule, deleteCapsulesForLane, deleteCapsulesForMachine } from "./forkCapsules";
import { deleteGitSummariesForMachineStatement, deleteGitSummaryForLaneStatement } from "./gitSummaries";
import { deleteMentionSnapshotsForMachineStatement, dropChatFromMentionSnapshots } from "./mentionSnapshots";
import { deleteAllAccountPrProof } from "./prProof";
import { callingComputer, cliSessionCopy, deleteSessionCopiesForLane, deleteSessionCopiesForMachine, listSessionRows, readCappedJson } from "./sessionCopies";
import { readBoundedBytes } from "../sinkUtils";
import { publishedStatement, storageGeneration, sweep, sweepStatement, unclaimedUpload } from "./storageSweeps";
import { editedSinceSave, inComputerLane, laneRowsSql, movePendingEditsStatements, notDeletedSql, pendingValues, pendingValuesAtSave, sessionDeleted, showPendingSettles, type SummaryPatch } from "./sessionEditRows";

/**
 * Saved chats (README, "Saved chats"). After each turn a computer sends the new
 * part of a chat here, so its chats stay readable while it is asleep, stopped,
 * out of hours, or deleted. The computer's own history stays the source of
 * truth; this is a copy.
 *
 * Parts live in R2, sealed per object with AES-GCM under one random key per
 * user. That key is sealed with `CLOUD_CHAT_MASTER_KEY` and kept in D1, apart
 * from the chats. **Platform encryption, not end-to-end**, like the vault
 * (`apps/push-relay/src/accountVault.ts`): whoever holds the Worker's secret can
 * read a chat; a dump of the bucket or the database alone reveals nothing.
 *
 * The same secret also keys the stored computer ids of the free plan
 * (`freePlan.ts`): rotating it orphans every free-plan claim, so every computer
 * could claim the free plan again. Rotate it only together with a plan for those.
 *
 * Every read looks up the row under the caller's own account, so another
 * account's chat answers 404 exactly like one that doesn't exist. No chat text
 * reaches a log line, an error message, or Sentry: a part is opaque bytes here.
 */

const SEQ = /^[1-9][0-9]{0,8}$/;
/** Room for the JSON around a part in the request body. */
const PUT_BODY_OVERHEAD_BYTES = 64 * 1024;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 500;
const DEFAULT_PAGE_PARTS = 6;
/** A page stops at about this much text, so one response stays a sane size. */
const PAGE_TARGET_BYTES = 8 * 1024 * 1024;
/** A page reads at most this many parts per part it returns, empty ones included. */
const PAGE_READS_PER_PART = 8;
/** How many of a project's other chats are asked for a proof the chat itself doesn't hold, and how many at once. */
const PROOF_HOLDER_MAX_COPIES = 200;
const PROOF_HOLDER_BATCH = 20;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const notFound = () => fail("not_found", "That saved chat doesn't exist.", 404);
export const unavailable = () => {
  storageAccessFailed("chat", "unavailable");
  return fail("unavailable", "Saved chats aren't available right now. Try again soon.", 503);
};

const partAad = (userId: string, machineKey: string, chatId: string, seq: number): string =>
  `ade.cloud.chat.part.v1\0${userId}\0${machineKey}\0${chatId}\0${seq}`;
const summaryAad = (userId: string, machineKey: string, chatId: string): string =>
  `ade.cloud.chat.summary.v1\0${userId}\0${machineKey}\0${chatId}`;
const proofAad = (userId: string, machineKey: string, chatId: string, artifactId: string): string =>
  `ade.cloud.chat.proof.v1\0${userId}\0${machineKey}\0${chatId}\0${artifactId}`;

/**
 * Every object of one chat copy sits under its row's prefix (`cloud_chat_copies.r2_key`). A new copy
 * takes a prefix of its own (`~` is in no row id), so a copy saved again after a delete never writes
 * where that delete still sweeps. An older row keeps `chats/{user}/{machine}/{chat}/`, which holds no
 * newer copy's objects.
 */
const newChatPrefix = (userId: string, machineKey: string, chatId: string): string =>
  `chats/${userId}/${machineKey}/${chatId}~${storageGeneration()}/`;
const partKey = (prefix: string, seq: number): string => `${prefix}${String(seq).padStart(10, "0")}`;
/** A chat's proof sits under its copy's prefix, so the copy's delete and sweep take it too. No part key starts with `proof/`. */
const proofPrefix = (prefix: string): string => `${prefix}proof/`;
const proofKey = (prefix: string, artifactId: string): string => `${proofPrefix(prefix)}${artifactId}`;

export type CopyRow = {
  user_id: string;
  machine_key: string;
  chat_id: string;
  instance_id: string | null;
  project_key: string | null;
  lane_id: string | null;
  summary_sealed: string | null;
  r2_key: string;
  last_activity_at: number | null;
  last_seq: number;
  bytes: number;
  updated_at: number;
  /** Migration 0039: the parent chat ADE started this one from, and how. */
  parent_chat_id?: string | null;
  spawn_kind?: string | null;
  /** Migration 0039: the saved chat a fork restore moved to this row. */
  forked_from_machine_key?: string | null;
  forked_from_chat_id?: string | null;
  /** Migration 0039: the machine key its parts and summary are sealed under; null is `machine_key`. */
  aad_machine_key?: string | null;
  /** Migration 0104: epoch ms when the chat was settled (ADE-325), or null. */
  settled_at?: number | null;
  /** Number of stored pictures and reserved creates, seeded on first write. */
  proof_count?: number | null;
};

/** The machine key a row's parts and summary are sealed under: it stays when a move re-keys the row. */
const sealKeyOf = (row: Pick<CopyRow, "machine_key" | "aad_machine_key">): string => row.aad_machine_key ?? row.machine_key;

function bucketFor(env: Pick<CloudEnv, "CLOUD_CHATS">): R2Bucket | null {
  return env.CLOUD_CHATS ?? null;
}

/** The row a fork restore moved this chat to, if one did. */
export async function movedRow(env: CloudEnv, userId: string, fromMachineKey: string, chatId: string): Promise<CopyRow | null> {
  return await env.DB.prepare(`
    select * from cloud_chat_copies where user_id = ? and forked_from_machine_key = ? and forked_from_chat_id = ? and chat_id = ?
    order by updated_at desc limit 1
  `).bind(userId, fromMachineKey, chatId, chatId).first<CopyRow>();
}

export async function copyRow(env: CloudEnv, userId: string, machineKey: string, chatId: string): Promise<CopyRow | null> {
  return env.DB.prepare("select * from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ?")
    .bind(userId, machineKey, chatId).first<CopyRow>();
}

async function accountBytes(env: CloudEnv, userId: string): Promise<number> {
  const row = await env.DB.prepare("select coalesce(sum(bytes), 0) as total from cloud_chat_copies where user_id = ?").bind(userId).first<{ total: number }>();
  return row?.total ?? 0;
}

/** The row's text fields and their lengths; the others are checked on their own. */
type RowTextKey = Exclude<keyof CloudChatRowInput, "settings" | "laneColor" | "settledAt" | "pinned" | "snoozedUntil" | "workGroup" | "lead" | "startedAt" | "statusNote" | "restLine" | "reportingTakenOver" | "parentKnown">;
const SUMMARY_LIMITS: Record<RowTextKey, number> = {
  title: 300,
  laneId: 160,
  laneName: 200,
  status: 40,
  toolType: 40,
  provider: 60,
  model: 300,
  projectKey: 300,
  projectId: 160,
  projectRoot: 1000,
  lastActivityAt: 40,
  parentChatId: 160,
  spawnKind: 40,
};

/** An ISO time as a row carries it, or null when it isn't one. */
export function isoTimeOf(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim().slice(0, 40) : "";
  return text && !Number.isNaN(Date.parse(text)) ? text : null;
}

/** The status note in a saved row, checked and capped (`normalizeSessionStatusNote`); null when it says there is none, undefined when it says nothing. */
function statusNoteOf(value: unknown): string | null | undefined {
  return value === null ? null : typeof value === "string" ? normalizeSessionStatusNote(value) : undefined;
}

function readRowInput(value: unknown): CloudChatRowInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const pick = (key: RowTextKey): string | null => {
    const entry = record[key];
    if (entry == null) return null;
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    return trimmed ? trimmed.slice(0, SUMMARY_LIMITS[key]) : null;
  };
  const laneId = pick("laneId");
  if (laneId && !ROW_ID.test(laneId)) return null;
  const lastActivity = pick("lastActivityAt");
  if (lastActivity && Number.isNaN(Date.parse(lastActivity))) return null;
  // Ids only: a parent id that isn't one is left out, never a refused part (an older server ignored it).
  const parentChatId = pick("parentChatId");
  const spawnKind = pick("spawnKind");
  // Null says "none" only when the row says that it knows: an older computer sends null when it doesn't.
  const saysNone = record.parentKnown === true;
  return {
    title: pick("title"),
    laneId,
    laneName: pick("laneName"),
    status: pick("status"),
    toolType: pick("toolType"),
    provider: pick("provider"),
    model: pick("model"),
    projectKey: pick("projectKey"),
    projectId: pick("projectId"),
    projectRoot: pick("projectRoot"),
    lastActivityAt: lastActivity,
    // Null: the chat reports to nobody now. Not said, or not an id: the copy keeps what it has.
    ...((saysNone && record.parentChatId === null) || (parentChatId && ROW_ID.test(parentChatId)) ? { parentChatId } : {}),
    ...((saysNone && record.spawnKind === null) || (spawnKind && /^[a-z][a-z0-9_-]{0,39}$/.test(spawnKind)) ? { spawnKind } : {}),
    // Settings that don't check out are left out, never a refused part.
    settings: cloudChatRowSettingsOf(record.settings, record),
    // Not a `#rrggbb` hex: null, never a refused part.
    laneColor: cloudLaneColorOf(record.laneColor),
    ...(typeof record.pinned === "boolean" ? { pinned: record.pinned } : {}),
    snoozedUntil: isoTimeOf(record.snoozedUntil),
    // Preserve `undefined` when omitted by an older computer so an existing server-side settle is not cleared.
    ...(Object.hasOwn(record, "settledAt")
      ? {
          settledAt: isoTimeOf(record.settledAt),
        }
      : {}),
    workGroup: cloudWorkGroupOf(record.workGroup),
    lead: cloudSessionLeadOf(record.lead),
    startedAt: isoTimeOf(record.startedAt),
    statusNote: statusNoteOf(record.statusNote),
    restLine: statusNoteOf(record.restLine),
    ...(typeof record.reportingTakenOver === "boolean" ? { reportingTakenOver: record.reportingTakenOver } : {}),
  };
}

const PART_WRITE = "chat_part_put";

// The SDK finishes R2 spans before put() rejects, and ends the HTTP span before it
// captures the throw. Redact at the source, including the head() on a replay.
function protectPartTrace(request: Request): (() => void) | undefined {
  try {
    const scope = Sentry.getIsolationScope();
    const client = scope.getClient();
    if (!client || scope.getScopeData().sdkProcessingMetadata.normalizedRequest?.url !== request.url) return;
    scope.setSDKProcessingMetadata({ normalizedRequest: { url: "/cloud/chats/:machine/:chat/parts/:seq" } });
    const active = Sentry.getActiveSpan();
    if (!active) return;
    const root = Sentry.getRootSpan(active);
    Sentry.updateSpanName(root, PART_WRITE);
    root.setAttributes({ "url.full": undefined, "url.path": undefined, "url.query": undefined, "url.fragment": undefined });
    if (!root.isRecording()) return;
    return client.on("spanStart", span => {
      try {
        if (Sentry.getRootSpan(span) === root) {
          // A conflicting create can also list this chat's prefix to clean up its unpublished parts.
          span.setAttributes({ "cloudflare.r2.request.key": undefined, "cloudflare.r2.request.prefix": undefined });
        }
      } catch { /* Tracing must never change an R2 call. */ }
    });
  } catch {
    // A broken SDK must not prevent a write.
    return;
  }
}

// Only the SDK's original unhandled exception should report this failure.
function partWriteFailed(error: unknown, stage: "create" | "append" | "replace"): void {
  try {
    const scope = Sentry.getIsolationScope();
    if (!scope.getClient() || error == null) return;
    const code = error instanceof Error && error.message.endsWith("(10043)") ? "service_unavailable" : "unknown";
    const active = Sentry.getActiveSpan();
    const spanId = active && Sentry.getRootSpan(active).spanContext().spanId;
    scope.addEventProcessor((event, hint) => {
      const transaction = event.type === "transaction" && spanId && event.contexts?.trace?.span_id === spanId;
      if (!transaction && hint.originalException !== error) return event;
      hint.attachments = [];
      delete event.request;
      delete event.breadcrumbs;
      if (event.transaction) event.transaction = PART_WRITE;
      if (!transaction) event.tags = { ...event.tags, component: "r2", operation: PART_WRITE, stage, failure_code: code };
      return event;
    });
  } catch {
    // Never mask the storage error.
  }
}

/**
 * `PUT /cloud/chats/:machine/:chat/parts/:seq`, from the computer. Parts append
 * by sequence, and every path through here can be replayed:
 *
 * - the same part again answers 200; the newest one still brings its row,
 *   which can be newer than the row of the upload whose answer was lost;
 * - the newest part may be sent again with more text (the computer retries an
 *   upload whose answer it never saw, and by then the chat has grown);
 * - an older part sent with different text, or a gap, answers 409 with the
 *   sequence the server expects, and the computer starts over.
 */
async function handlePutPart(request: Request, env: CloudEnv, userId: string, machineKey: string, chatId: string, seq: number, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  const bucket = bucketFor(env);
  if (!bucket) {
    logCloud("cloud.chat_bucket_missing", { userId });
    return unavailable();
  }
  const body = await readCappedJson(request, CLOUD_CHAT_MAX_PART_BYTES + PUT_BODY_OVERHEAD_BYTES);
  if (!body.ok) {
    if (body.tooLarge) {
      logCloud("cloud.chat_part_too_large", { userId, machineKey, chatId, seq });
      return fail("part_too_large", "That part of the chat is too large to save.", 413);
    }
    return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  }
  const record = body.value;
  const text = typeof record.text === "string" ? record.text : null;
  const instanceId = typeof record.instanceId === "string" ? record.instanceId.trim() : "";
  if (text == null || !instanceId) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const rowInput = readRowInput(record.row);
  if (!rowInput) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const plain = encoder.encode(text);
  if (plain.byteLength > CLOUD_CHAT_MAX_PART_BYTES) {
    logCloud("cloud.chat_part_too_large", { userId, machineKey, chatId, seq, bytes: plain.byteLength });
    return fail("part_too_large", "That part of the chat is too large to save.", 413);
  }
  // Called from the computer: only its owner's computers save here.
  const [computer, keys, existing] = await Promise.all([
    ownedComputer(env, userId, instanceId),
    userKeys(env, userId, now),
    copyRow(env, userId, machineKey, chatId),
  ]);
  if (!computer) return fail("not_found", "DAEX Cloud has no such computer.", 404);
  if (!keys) return unavailable();

  if (!existing && await movedRow(env, userId, machineKey, chatId)) {
    // The chat lives on under the other computer's key: a new copy here would list it twice.
    return fail("chat_moved", "This chat moved to another computer. Save it from there.", 409);
  }
  const lastSeq = existing?.last_seq ?? 0;
  // A chat a fork restore moved here keeps its parts where they are, sealed under its first machine key.
  const prefix = existing?.r2_key ?? newChatPrefix(userId, machineKey, chatId);
  const sealKey = existing ? sealKeyOf(existing) : machineKey;
  const key = partKey(prefix, seq);
  const digest = await digestFor(keys, plain);
  let replacedSize = 0;
  let sameText = false;
  if (seq <= lastSeq) {
    const stored = await bucket.head(key);
    sameText = stored?.customMetadata?.digest === digest;
    if (sameText && seq < lastSeq) {
      // An older part again: nothing to write. Its answer is what the computer missed. A first-chat
      // note that failed on the first try is tried again here (it is a conditional write).
      await noteFirstCloudChat(env, userId, now, waitUntil);
      return json({ ok: true, lastSeq } satisfies CloudChatPartResponse);
    }
    if (seq !== lastSeq) {
      logCloud("cloud.chat_part_conflict", { userId, machineKey, chatId, seq, lastSeq });
      return fail("sequence_conflict", "That part doesn't follow what is saved.", 409);
    }
    replacedSize = stored?.size ?? 0;
  } else if (seq !== lastSeq + 1) {
    logCloud("cloud.chat_part_gap", { userId, machineKey, chatId, seq, lastSeq });
    return fail("sequence_conflict", "That part doesn't follow what is saved.", 409);
  }

  // The newest part again with the same text: only its row is written.
  const sealed = sameText ? null : await sealBytes(keys.aes, partAad(userId, sealKey, chatId, seq), plain);
  const delta = sealed ? sealed.byteLength - replacedSize : 0;
  if (delta > 0 && await accountBytes(env, userId) + delta > CLOUD_CHAT_MAX_ACCOUNT_BYTES) {
    logCloud("cloud.chat_account_full", { userId, machineKey, chatId, limitBytes: CLOUD_CHAT_MAX_ACCOUNT_BYTES });
    return fail("account_full", "This account's saved chats are full. Delete some chats to save new ones.", 413);
  }

  // For any growing part write on an existing saved chat (replace or append),
  // reserve the positive delta atomically in D1 before touching R2 so a cap
  // rejection never overwrites a live object or leaves an uncounted orphan.
  const reserveExistingDelta = Boolean(existing && sealed && delta > 0);
  if (reserveExistingDelta) {
    const reserved = await env.DB.prepare(`
      update cloud_chat_copies set bytes = bytes + ?, updated_at = ?
      where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ? and last_seq = ?
        and (select coalesce(sum(bytes), 0) from cloud_chat_copies where user_id = ?) + ? <= ?
    `).bind(
      delta, now,
      userId, machineKey, chatId, prefix, lastSeq,
      userId, delta, CLOUD_CHAT_MAX_ACCOUNT_BYTES,
    ).run();
    if ((reserved.meta?.changes ?? 0) !== 1) {
      const current = await env.DB.prepare("select r2_key, last_seq from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ?")
        .bind(userId, machineKey, chatId).first<{ r2_key: string; last_seq: number }>();
      if (current && current.r2_key === prefix && current.last_seq === lastSeq && await accountBytes(env, userId) + delta > CLOUD_CHAT_MAX_ACCOUNT_BYTES) {
        logCloud("cloud.chat_account_full", { userId, machineKey, chatId, limitBytes: CLOUD_CHAT_MAX_ACCOUNT_BYTES });
        return fail("account_full", "This account's saved chats are full. Delete some chats to save new ones.", 413);
      }
      logCloud("cloud.chat_part_conflict", { userId, machineKey, chatId, seq, lastSeq, changed: true });
      return fail("sequence_conflict", "This chat's saved copy changed while that part was saved.", 409);
    }
  }

  // A new copy's prefix is recorded before its first part goes up, and the insert that publishes it
  // clears the record: a save that dies in between leaves parts the tick finds.
  const newPrefix = existing ? null : { key: prefix, exact: false };
  if (newPrefix) await sweepStatement(env, userId, newPrefix, now).run();
  if (sealed) {
    try {
      await bucket.put(key, sealed, { customMetadata: { digest } });
    } catch (error) {
      if (reserveExistingDelta) {
        await env.DB.prepare("update cloud_chat_copies set bytes = max(0, bytes - ?) where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ?")
          .bind(delta, userId, machineKey, chatId, prefix).run().catch(() => {});
      }
      partWriteFailed(error, !existing ? "create" : seq === lastSeq ? "replace" : "append");
      throw error;
    }
  }

  const row: CloudChatRow = {
    machineKey,
    chatId,
    instanceId,
    projectKey: rowInput.projectKey,
    projectId: rowInput.projectId,
    projectRoot: rowInput.projectRoot,
    laneId: rowInput.laneId,
    title: rowInput.title,
    laneName: rowInput.laneName,
    status: rowInput.status,
    toolType: rowInput.toolType,
    provider: rowInput.provider,
    model: rowInput.model,
    settings: rowInput.settings,
    laneColor: rowInput.laneColor ?? null,
    lastActivityAt: rowInput.lastActivityAt,
    lastSeq: Math.max(seq, lastSeq),
    updatedAt: now,
  };
  const lastActivityMs = rowInput.lastActivityAt ? Date.parse(rowInput.lastActivityAt) : null;
  const pending = await pendingValuesAtSave(env, keys, computer, { userId, machineKey, sessionId: chatId, lastActivityMs, saysGroup: rowInput.workGroup !== undefined }, now);
  const { settledAt: editedSettle, ...edited } = pending.values;
  // An older computer says nothing about the group, the Lead role, the start or the note: the copy keeps what it has.
  // So does one that names a peer, or no kind at all, with no word on who took the chat over.
  const keepsGroup = rowInput.workGroup === undefined && !pending.groupEnded;
  const keepsTakeover = rowInput.reportingTakenOver === undefined && (rowInput.spawnKind === undefined || rowInput.spawnKind === "peer");
  const held = existing && (keepsGroup || keepsTakeover || rowInput.lead === undefined || !rowInput.startedAt || rowInput.statusNote === undefined)
    ? await openSummary(keys, existing)
    : null;
  const workGroup = keepsGroup ? cloudWorkGroupOf(held?.workGroup) : rowInput.workGroup;
  const lead = rowInput.lead === undefined ? cloudSessionLeadOf(held?.lead) : rowInput.lead;
  const startedAt = rowInput.startedAt ?? isoTimeOf(held?.startedAt);
  const statusNote = rowInput.statusNote === undefined ? statusNoteOf(held?.statusNote) : rowInput.statusNote;
  const takenOver = keepsTakeover && typeof held?.reportingTakenOver === "boolean" ? held.reportingTakenOver : rowInput.reportingTakenOver;
  const summary = await sealText(keys.aes, summaryAad(userId, sealKey, chatId), encoder.encode(JSON.stringify({
    title: row.title,
    laneName: row.laneName,
    status: row.status,
    toolType: row.toolType,
    provider: row.provider,
    model: row.model,
    projectId: row.projectId,
    projectRoot: row.projectRoot,
    // When its computer saved it. Only here: a client's edit of the row (`patchChatSummary`, `settled_at`) keeps it.
    savedAt: now,
    // Sealed with the rest: they say how the person works, like the title.
    ...(row.settings ? { settings: row.settings } : {}),
    ...(row.laneColor ? { laneColor: row.laneColor } : {}),
    ...(rowInput.pinned ? { pinned: true } : {}),
    ...(rowInput.snoozedUntil ? { snoozedUntil: rowInput.snoozedUntil } : {}),
    ...(workGroup !== undefined ? { workGroup } : {}),
    ...(lead !== undefined ? { lead } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(statusNote ? { statusNote } : {}),
    ...(rowInput.restLine ? { restLine: rowInput.restLine } : {}),
    ...(takenOver !== undefined ? { reportingTakenOver: takenOver } : {}),
    ...edited,
  })));
  const settledAt = editedSettle !== undefined ? editedSettle : rowInput.settledAt;
  const hasSettledAt = settledAt !== undefined;
  const settledAtMs = settledAt ? Date.parse(settledAt) : null;
  // The row this part was read against, and only it: a copy deleted or made again since takes
  // nothing of this part. The computer then starts its copy over. Re-check the account byte cap
  // atomically inside the write so concurrent distinct saves cannot overshoot it.
  const remainingDelta = reserveExistingDelta ? 0 : delta;
  const fitsAccountCapSql = "(? <= 0 or (select coalesce(sum(bytes), 0) from cloud_chat_copies where user_id = ?) + ? <= ?)";
  const fitsAccountCapBinds = [remainingDelta, userId, remainingDelta, CLOUD_CHAT_MAX_ACCOUNT_BYTES];
  const written = existing
    ? await env.DB.prepare(`
      update cloud_chat_copies set
        instance_id = ?, project_key = coalesce(?, project_key), lane_id = coalesce(?, lane_id), summary_sealed = ?,
        last_activity_at = coalesce(?, last_activity_at), last_seq = max(last_seq, ?), bytes = max(0, bytes + ?), updated_at = ?,
        parent_chat_id = case when ? = 1 then ? else parent_chat_id end, spawn_kind = case when ? = 1 then ? else spawn_kind end,
        settled_at = case when ? = 1 then ? else settled_at end
      where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ? and ${fitsAccountCapSql}
    `).bind(
      instanceId, row.projectKey, row.laneId, summary, lastActivityMs, row.lastSeq, remainingDelta, now,
      rowInput.parentChatId !== undefined ? 1 : 0, rowInput.parentChatId ?? null, rowInput.spawnKind !== undefined ? 1 : 0, rowInput.spawnKind ?? null,
      hasSettledAt ? 1 : 0, settledAtMs,
      userId, machineKey, chatId, prefix, ...fitsAccountCapBinds,
    ).run()
    : (await env.DB.batch([
      // Only while the tick has not claimed the new prefix: a claimed one is gone.
      env.DB.prepare(`
        insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, project_key, lane_id, summary_sealed, r2_key, last_activity_at, last_seq, bytes, updated_at, parent_chat_id, spawn_kind, settled_at)
        select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where ${unclaimedUpload(prefix).sql} and ${fitsAccountCapSql}
        on conflict (user_id, machine_key, chat_id) do nothing
      `).bind(
        userId, machineKey, chatId, instanceId, row.projectKey, row.laneId, summary, prefix, lastActivityMs, row.lastSeq, remainingDelta, now,
        rowInput.parentChatId ?? null, rowInput.spawnKind ?? null, hasSettledAt ? settledAtMs : null, ...unclaimedUpload(prefix).binds, ...fitsAccountCapBinds,
      ),
      publishedStatement(env, prefix, {
        sql: "exists (select 1 from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ?)",
        binds: [userId, machineKey, chatId, prefix],
      }),
    ]))[0]!;
  if ((written.meta?.changes ?? 0) !== 1) {
    if (newPrefix) {
      // Never published: no row reads the new prefix.
      await sweep(env, [newPrefix]);
      // Report account_full only when no concurrent save created this chat row first.
      const createdByOther = await env.DB.prepare("select 1 as one from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ?")
        .bind(userId, machineKey, chatId).first();
      if (!createdByOther && remainingDelta > 0 && await accountBytes(env, userId) + remainingDelta > CLOUD_CHAT_MAX_ACCOUNT_BYTES) {
        logCloud("cloud.chat_account_full", { userId, machineKey, chatId, limitBytes: CLOUD_CHAT_MAX_ACCOUNT_BYTES });
        return fail("account_full", "This account's saved chats are full. Delete some chats to save new ones.", 413);
      }
    } else {
      // The part goes unless a row still reads its prefix (a move took the copy, parts and all).
      const kept = await env.DB.prepare("select 1 as kept from cloud_chat_copies where user_id = ? and r2_key = ?").bind(userId, prefix).first();
      if (!kept) await bucket.delete(key);
    }
    logCloud("cloud.chat_part_conflict", { userId, machineKey, chatId, seq, lastSeq, changed: true });
    return fail("sequence_conflict", "This chat's saved copy changed while that part was saved.", 409);
  }
  await showEditSinceSave(env, keys, userId, machineKey, chatId, pending.editedAt);
  // A saved part is the server's proof a chat ran on an ADE Cloud computer: it pays an
  // invited friend's pending referral (`referrals.ts`). Every save asks, not only a chat's
  // first, so a reward that failed is retried by the next save; with nothing pending that is
  // one primary-key read. Never fails the save.
  await rewardAfterCloudChat(env, userId, now);
  await payPromoQuietly(env, userId, { now, waitUntil });
  await noteFirstCloudChat(env, userId, now, waitUntil);
  return json({ ok: true, lastSeq: row.lastSeq } satisfies CloudChatPartResponse);
}

/**
 * `PUT /cloud/chats/:machine/:chat/proof/:artifact`, from the computer (its
 * instance header, like a capsule part): one picture the chat cited, or a
 * still of a cited video, saved before the computer rests. The body is the
 * picture itself; only WebP, PNG, JPEG and GIF are kept, by their first
 * bytes, at most `CLOUD_CHAT_PROOF_MAX_BYTES`, at most
 * `CLOUD_CHAT_PROOF_MAX_PER_CHAT` per chat. Only for a chat that already has
 * a saved copy here: the proof sits under the copy's prefix and its bytes
 * count in the copy's `bytes`, so the account cap holds and a delete of the
 * copy takes the proof with it. The same picture again writes nothing.
 */
async function handlePutProof(request: Request, env: CloudEnv, userId: string, machineKey: string, chatId: string, artifactId: string, now: number): Promise<Response> {
  const bucket = bucketFor(env);
  if (!bucket) {
    logCloud("cloud.chat_bucket_missing", { userId });
    return unavailable();
  }
  const tooLarge = () => fail("proof_too_large", "That proof is too large to save.", 413);
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > CLOUD_CHAT_PROOF_MAX_BYTES) return tooLarge();
  // A local helper has its own registered machine identity, never the parent's
  // instance header. The account route already rejects revoked machines.
  const helperCopy = request.headers.get(CLOUD_CHAT_PROOF_COPY_HEADER);
  if (helperCopy !== null) {
    const caller = requestMachineKey(request);
    if (!caller || !await env.DB.prepare("select 1 from machines where user_id = ? and machine_key = ?")
      .bind(userId, caller).first()) return notFound();
  } else if (!await callingComputer(env, request, userId, null)) {
    return fail("not_found", "DAEX Cloud has no such computer.", 404);
  }
  const read = await readBoundedBytes(request, CLOUD_CHAT_PROOF_MAX_BYTES);
  if (!read.ok) return tooLarge();
  const plain = read.bytes;
  if (plain.byteLength === 0) return fail("bad_request", "That proof is empty.", 400);
  const kind = cloudChatProofKindOf(plain);
  if (!kind) {
    logCloud("cloud.chat_proof_refused", { userId, machineKey, chatId, reason: "not_a_picture" });
    return fail("proof_unsupported", "Only WebP, PNG, JPEG and GIF pictures are saved as proof.", 415);
  }
  const source: CloudChatProofSource = request.headers.get(CLOUD_CHAT_PROOF_SOURCE_HEADER)?.trim() === "video" ? "video" : "image";
  const [row, keys] = await Promise.all([
    copyRow(env, userId, machineKey, chatId),
    userKeys(env, userId, now),
  ]);
  // Its own code: the computer stops sending this chat's proof until it saves a new copy.
  if (!row) return fail("copy_not_found", "This chat has no saved copy to keep proof with.", 404);
  if (!keys) return unavailable();
  const prefix = row.r2_key;
  if (helperCopy !== null && (source !== "image" || helperCopy !== await digestFor(keys, new TextEncoder().encode(prefix)))) {
    return notFound();
  }
  const key = proofKey(prefix, artifactId);
  const digest = await digestFor(keys, plain);
  const stored = await bucket.head(key);
  if (helperCopy !== null && stored) return json({ ok: true, bytes: stored.size });
  if (stored?.customMetadata?.digest === digest && stored.customMetadata.source === source) return json({ ok: true, bytes: stored.size });
  const slot = stored ? 0 : 1;
  let initialCount = row.proof_count;
  if (slot && initialCount == null) {
    const listed = await bucket.list({ prefix: proofPrefix(prefix), limit: CLOUD_CHAT_PROOF_MAX_PER_CHAT });
    initialCount = listed.truncated ? CLOUD_CHAT_PROOF_MAX_PER_CHAT : listed.objects.length;
  }
  const sealed = await sealBytes(keys.aes, proofAad(userId, sealKeyOf(row), chatId, artifactId), plain);
  const delta = sealed.byteLength - (stored?.size ?? 0);
  const conflict = () => {
    logCloud("cloud.chat_proof_conflict", { userId, machineKey, chatId });
    return fail("sequence_conflict", "This chat's saved copy changed while that proof was saved.", 409);
  };
  // Growth is reserved before the picture goes up, in one statement: the account's total and the
  // add are one atomic write, so pictures saved at once can't pass the cap together. A smaller
  // replacement frees its bytes only once it is stored, so a failed put never gives back more than it
  // took. Counted on the row it was read against: a copy deleted or made again since takes nothing of it.
  const growth = Math.max(0, delta);
  // Only the first create uses the R2 count. Concurrent writers see the
  // already reserved slots in D1. Replacements leave an unseeded count null.
  const reserved = await env.DB.prepare(`
    update cloud_chat_copies set bytes = bytes + ?, proof_count = coalesce(proof_count, ?) + ?
    where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ?
      and (? = 0 or coalesce(proof_count, ?) < ?)
      and (? = 0 or (select coalesce(sum(bytes), 0) from cloud_chat_copies where user_id = ?) + ? <= ?)
  `).bind(growth, initialCount ?? null, slot, userId, machineKey, chatId, prefix,
    slot, initialCount ?? null, CLOUD_CHAT_PROOF_MAX_PER_CHAT, growth, userId, growth, CLOUD_CHAT_MAX_ACCOUNT_BYTES).run();
  if ((reserved.meta?.changes ?? 0) !== 1) {
    const latest = await copyRow(env, userId, machineKey, chatId);
    if (growth === 0 || latest?.r2_key !== prefix) return conflict();
    if (slot && (latest.proof_count ?? initialCount ?? 0) >= CLOUD_CHAT_PROOF_MAX_PER_CHAT) {
      logCloud("cloud.chat_proof_refused", { userId, machineKey, chatId, reason: "chat_full", limit: CLOUD_CHAT_PROOF_MAX_PER_CHAT });
      return fail("proof_limit", `A saved chat keeps at most ${CLOUD_CHAT_PROOF_MAX_PER_CHAT} proof pictures.`, 409);
    }
    logCloud("cloud.chat_account_full", { userId, machineKey, chatId, limitBytes: CLOUD_CHAT_MAX_ACCOUNT_BYTES });
    return fail("account_full", "This account's saved chats are full. Delete some chats to save new ones.", 413);
  }
  const giveBack = (bytes: number) => env.DB.prepare(`
    update cloud_chat_copies set bytes = max(0, bytes - ?), proof_count = proof_count - ?
    where user_id = ? and r2_key = ?
  `).bind(bytes, slot, userId, prefix).run();
  let lostRace = false;
  try {
    const written = await bucket.put(key, sealed, {
      customMetadata: { digest, kind, source },
      onlyIf: stored ? { etagMatches: stored.etag } : { etagDoesNotMatch: "*" },
    });
    lostRace = written === null;
  } catch (error) {
    if (growth > 0) await giveBack(growth).catch((refundError) => warnCloud("cloud.chat_proof_refund_failed", { message: refundError instanceof Error ? refundError.message : "unknown" }));
    throw error;
  }
  if (lostRace) {
    await giveBack(growth);
    return conflict();
  }
  // The smaller picture is stored: the bytes it freed go back now.
  if (delta < 0) await giveBack(-delta);
  // The picture goes unless a row still reads its prefix (a move took the copy, proof and all):
  // a delete since the reservation took the bytes with its row and swept the prefix before this put.
  const kept = await env.DB.prepare("select 1 as kept from cloud_chat_copies where user_id = ? and r2_key = ?").bind(userId, prefix).first();
  if (!kept) {
    await bucket.delete(key);
    return conflict();
  }
  logCloud("cloud.chat_proof_saved", { userId, machineKey, chatId, proof: kind, source, bytes: plain.byteLength });
  return json({ ok: true, bytes: sealed.byteLength });
}

/**
 * The same account's newest other copy in this chat's project (any address
 * its repository had) that holds the proof, or null. The newest are asked
 * first, a few at a time, up to `PROOF_HOLDER_MAX_COPIES`.
 */
async function proofHolder(env: CloudEnv, bucket: R2Bucket, own: CopyRow, artifactId: string): Promise<CopyRow | null> {
  if (!own.project_key) return null;
  const project = inList("project_key", await projectKeysOf(env.DB, own.user_id, own.project_key));
  const { results } = await env.DB.prepare(`
    select * from cloud_chat_copies where user_id = ? and ${project.sql} and r2_key <> ?
    order by updated_at desc limit ?
  `).bind(own.user_id, project.bind, own.r2_key, PROOF_HOLDER_MAX_COPIES).all<CopyRow>();
  for (let from = 0; from < results.length; from += PROOF_HOLDER_BATCH) {
    const batch = results.slice(from, from + PROOF_HOLDER_BATCH);
    const held = await Promise.all(batch.map((copy) => bucket.head(proofKey(copy.r2_key, artifactId))));
    const holder = batch.find((_copy, index) => held[index] != null);
    if (holder) return holder;
  }
  return null;
}

/**
 * `GET /cloud/chats/:machine/:chat/proof/:artifact`: the saved picture,
 * opened, with a fixed type from what its bytes are (never from the request
 * or the computer), `nosniff`, shown inline and cached only privately. Read
 * under the caller's own account like the transcript, and by a moved chat's
 * old machine key too. A chat can cite a picture another chat's computer made
 * (an agent's report quoted here): its own copy never holds that one, so the
 * project's newest other copies answer for it. 404 when nothing was saved.
 */
async function handleGetProof(env: CloudEnv, userId: string, machineKey: string, chatId: string, artifactId: string, now: number): Promise<Response> {
  const bucket = bucketFor(env);
  if (!bucket) return unavailable();
  const own = await copyRow(env, userId, machineKey, chatId) ?? await movedRow(env, userId, machineKey, chatId);
  if (!own) return notFound();
  let row = own;
  let object = await bucket.get(proofKey(row.r2_key, artifactId));
  if (!object) {
    const other = await proofHolder(env, bucket, own, artifactId);
    if (other) {
      row = other;
      object = await bucket.get(proofKey(row.r2_key, artifactId));
    }
  }
  if (!object) return fail("not_found", "That proof isn't saved.", 404);
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  const opened = await openBytes(keys.aes, proofAad(userId, sealKeyOf(row), row.chat_id, artifactId), new Uint8Array(await object.arrayBuffer()));
  const kind = opened ? cloudChatProofKindOf(opened) : null;
  if (!opened || !kind) {
    logCloud("cloud.chat_proof_unreadable", { userId, machineKey, chatId });
    storageAccessFailed("proof", "unreadable");
    return fail("chat_unreadable", "This saved proof can't be read right now.", 503);
  }
  const source: CloudChatProofSource = object.customMetadata?.source === "video" ? "video" : "image";
  return new Response(opened as Uint8Array<ArrayBuffer>, {
    status: 200,
    headers: {
      "content-type": CLOUD_CHAT_PROOF_MIME[kind],
      "content-length": String(opened.byteLength),
      "x-content-type-options": "nosniff",
      "content-disposition": "inline",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=300",
      [CLOUD_CHAT_PROOF_SOURCE_HEADER]: source,
      // A browser client reads the source across origins.
      "access-control-expose-headers": CLOUD_CHAT_PROOF_SOURCE_HEADER,
    },
  });
}

/** Accounts this isolate already saw past their first chat: their saves skip the write below. */
const firstChatSeen = new Set<string>();
const FIRST_CHAT_SEEN_MAX = 10_000;

/**
 * The account's first saved cloud chat part, once (`cloud_accounts.first_chat_at`):
 * a log line and one `ade_cloud_safety` `first_chat`. Never fails the save.
 */
async function noteFirstCloudChat(env: CloudEnv, userId: string, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (firstChatSeen.has(userId)) return;
  try {
    const result = await env.DB.prepare("update cloud_accounts set first_chat_at = ? where user_id = ? and first_chat_at is null").bind(now, userId).run();
    if (firstChatSeen.size >= FIRST_CHAT_SEEN_MAX) firstChatSeen.clear();
    firstChatSeen.add(userId);
    if ((result.meta.changes ?? 0) !== 1) return;
    logCloud("cloud.first_chat", { userId });
    // The request's waitUntil: the event must outlive the answer, since `first_chat_at` is already saved.
    captureCloudSafety(env, waitUntil, userId, "first_chat", "first_chat", now);
  } catch (error) {
    logCloud("cloud.first_chat_note_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

export function rowToJson(row: CopyRow, summary: Record<string, unknown> | null): CloudChatRow {
  const workGroup = cloudWorkGroupOf(summary?.workGroup);
  const lead = cloudSessionLeadOf(summary?.lead);
  const startedAt = isoTimeOf(summary?.startedAt);
  const statusNote = statusNoteOf(summary?.statusNote);
  const restLine = statusNoteOf(summary?.restLine);
  const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
  return {
    machineKey: row.machine_key,
    chatId: row.chat_id,
    instanceId: row.instance_id,
    projectKey: row.project_key,
    projectId: text(summary?.projectId),
    projectRoot: text(summary?.projectRoot),
    laneId: row.lane_id,
    title: text(summary?.title),
    laneName: text(summary?.laneName),
    status: text(summary?.status),
    toolType: text(summary?.toolType),
    provider: text(summary?.provider),
    model: text(summary?.model),
    settings: cloudChatRowSettingsOf(summary?.settings, summary),
    laneColor: cloudLaneColorOf(summary?.laneColor),
    lastActivityAt: row.last_activity_at != null ? new Date(row.last_activity_at).toISOString() : null,
    // A Lead stays open: a mark an older app left on it is not told to anyone.
    settledAt: row.settled_at != null && !lead ? new Date(row.settled_at).toISOString() : null,
    pinned: summary?.pinned === true,
    snoozedUntil: lead ? null : isoTimeOf(summary?.snoozedUntil),
    ...(workGroup !== undefined ? { workGroup } : {}),
    ...(lead !== undefined ? { lead } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(statusNote ? { statusNote } : {}),
    ...(restLine ? { restLine } : {}),
    ...(typeof summary?.reportingTakenOver === "boolean" ? { reportingTakenOver: summary.reportingTakenOver } : {}),
    lastSeq: row.last_seq,
    updatedAt: row.updated_at,
    parentChatId: row.parent_chat_id ?? null,
    spawnKind: row.spawn_kind ?? null,
    forkedFrom: row.forked_from_machine_key && row.forked_from_chat_id ? { machineKey: row.forked_from_machine_key, chatId: row.forked_from_chat_id } : null,
  };
}

export async function openSummary(keys: UserKeys, row: CopyRow): Promise<Record<string, unknown> | null> {
  if (!row.summary_sealed) return null;
  const opened = await openText(keys.aes, summaryAad(row.user_id, sealKeyOf(row), row.chat_id), row.summary_sealed);
  const value = opened ? parseJson(decoder.decode(opened)) : undefined;
  if (value === undefined) {
    logCloud("cloud.chat_summary_unreadable", { userId: row.user_id, machineKey: row.machine_key, chatId: row.chat_id });
    return null;
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The Leads among these chats, as the copy says that the computer `machineKey` saved. A chat that moved has several copies.
 * Without one of that computer, the one speaks of the computer it took the place of last (`cloud_computer_moves`), and only
 * without any of those another one. Of two alike, the one whose computer saved it last (`savedAt`): `updated_at` moves with
 * a client's edit too, and an edit decides nothing here. A chat that the old computer worked on after the move did not go
 * along, and one made a Lead there after it (`promotedAt`) was none when it moved: neither says anything of the new one. A
 * Lead missed here loses nothing, as its own computer takes no settle for it.
 * Null when that can't be read now.
 */
export async function savedLeadIds(env: CloudEnv, userId: string, chatIds: readonly string[], machineKey: string, now: number): Promise<Set<string> | null> {
  const rows = (await env.DB.prepare(`
    with recursive source(instance_id, moves, moved_at) as (
      select instance_id, 0, null from cloud_computers where user_id = ?1 and lower(machine_key) = lower(?3)
      union
      select m.source_instance_id, source.moves + 1, m.created_at from source
      join cloud_computer_moves m on m.target_instance_id = source.instance_id and m.user_id = ?1
      where source.moves < 100
    ), nearest(instance_id, moves, moved_at) as (select instance_id, min(moves), moved_at from source group by instance_id)
    select k.*, nearest.moved_at, case when lower(k.machine_key) = lower(?3) then -1 else nearest.moves end as moves_away
    from cloud_chat_copies k left join nearest on nearest.instance_id = k.instance_id
    where k.user_id = ?1 and k.chat_id in (select value from json_each(?2))
      and (nearest.moved_at is null or not coalesce(${workedSinceMoveSql("nearest.moved_at")}, 0))
  `).bind(userId, JSON.stringify(chatIds), machineKey).all<CopyRow & { moved_at: number | null; moves_away: number | null }>()).results ?? [];
  if (!rows.some((row) => row.summary_sealed)) return new Set();
  const keys = await userKeys(env, userId, now);
  if (!keys) return null;
  const copies = await Promise.all(rows.map(async (row) => {
    const summary = await openSummary(keys, row);
    const lead = cloudSessionLeadOf(summary?.lead);
    return {
      chatId: row.chat_id,
      movesAway: row.moves_away ?? Infinity,
      // One saved before this was kept has its last work, which only its computer writes too.
      savedAt: typeof summary?.savedAt === "number" ? summary.savedAt : row.last_activity_at ?? 0,
      isLead: Boolean(lead && (row.moved_at == null || Date.parse(lead.promotedAt) <= row.moved_at)),
    };
  }));
  // The last copy of a chat wins.
  copies.sort((a, b) => (a.movesAway === b.movesAway ? a.savedAt - b.savedAt : a.movesAway > b.movesAway ? -1 : 1));
  const isLead = new Map(copies.map((copy) => [copy.chatId, copy.isLead] as const));
  return new Set([...isLead].flatMap(([chatId, lead]) => (lead ? [chatId] : [])));
}

/** 403: every app version shows the sentence of one as it is. */
export const leadStaysOpen = () => fail("lead_stays_open", LEAD_STAYS_OPEN_MESSAGE, 403);

/** The title of a chat or CLI session as its newest saved copy has it; null when none is saved, or it can't be read. */
export async function savedChatTitle(env: CloudEnv, userId: string, chatId: string, now: number): Promise<string | null> {
  const [chat, cli] = await Promise.all([
    env.DB.prepare("select * from cloud_chat_copies where user_id = ? and chat_id = ? order by updated_at desc limit 1").bind(userId, chatId).first<CopyRow>(),
    env.DB.prepare("select machine_key from cloud_session_copies where user_id = ? and session_id = ? and kind = 'cli' order by updated_at desc limit 1")
      .bind(userId, chatId).first<{ machine_key: string }>(),
  ]);
  const keys = chat || cli ? await userKeys(env, userId, now) : null;
  if (!keys) return null;
  const title = chat ? (await openSummary(keys, chat))?.title : (await cliSessionCopy(env, keys, userId, cli!.machine_key, chatId))?.title;
  return typeof title === "string" ? title.replace(/\s+/g, " ").trim() || null : null;
}

/**
 * Writes a client's change into a saved chat's row, so every client reads it
 * while the computer rests. A row saved again meanwhile is read again, and
 * `patchOf` with it; the list's order stays, since the chat itself did not
 * move on. A chat's settle has its own column. False when the row does not
 * show the change; one that can't be read is left as it is.
 */
export async function patchChatSummary(env: CloudEnv, keys: UserKeys, row: CopyRow, patchOf: () => Promise<SummaryPatch>): Promise<boolean> {
  let current: CopyRow | null = row;
  for (let attempt = 0; attempt < 3 && current; attempt += 1) {
    const { settledAt: _ownColumn, ...patch } = await patchOf();
    if (!Object.keys(patch).length) return true;
    const summary = await openSummary(keys, current);
    if (!summary && current.summary_sealed) return false;
    const sealed = await sealText(keys.aes, summaryAad(current.user_id, sealKeyOf(current), current.chat_id), encoder.encode(JSON.stringify({ ...summary, ...patch })));
    const written = await env.DB.prepare("update cloud_chat_copies set summary_sealed = ? where user_id = ? and machine_key = ? and chat_id = ? and summary_sealed is ?")
      .bind(sealed, current.user_id, current.machine_key, current.chat_id, current.summary_sealed).run();
    if ((written.meta?.changes ?? 0) > 0) return true;
    current = await copyRow(env, row.user_id, row.machine_key, row.chat_id);
  }
  return false;
}

/** Shows an edit that came while a save of this chat was on its way: the save wrote what it read before. */
async function showEditSinceSave(env: CloudEnv, keys: UserKeys, userId: string, machineKey: string, chatId: string, editedAt: number | null): Promise<void> {
  const values = await editedSinceSave(env, keys, userId, machineKey, chatId, editedAt);
  if (!values) return;
  if (values.settledAt !== undefined) await showPendingSettles(env, userId, machineKey, [chatId]);
  const row = await copyRow(env, userId, machineKey, chatId);
  if (row) await patchChatSummary(env, keys, row, () => pendingValues(env, keys, userId, machineKey, chatId));
}

/** The parsed value, or undefined when it isn't JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function clampedInt(raw: string | null, fallback: number, max: number): number {
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

/** A delete log reason (`deleteComputer`'s `reason`) as a person reads it. */
function computerDeleteReason(reason: string | null | undefined): CloudComputerDeleteReason {
  switch (reason) {
    case "user":
      return "you";
    case "freed":
      return "freed";
    case "idle_cleanup":
      return "idle";
    case "plan_limit":
      return "plan";
    case "automation_run_done":
      return "automation";
    case "project_delete":
      return "project";
    case "lane_launch_cancelled":
    case "create_failed":
      return "launch";
    default:
      return reason?.startsWith("launch_") ? "launch" : "other";
  }
}

/** D1 refuses a statement with too many bound values; `in (…)` reads go in chunks. */
const D1_IN_CHUNK = 90;

type ComputerRow = { instance_id: string; machine_key: string | null; deleted_at: number | null; mac_delete_after_save_at?: number | null; mac_delete_after_save_json?: string | null };

/** Why a Mac waiting on its delete was deleted (`markMacDeleteAfterSave`): its mark's reason, a launch's when it names none. */
function markedDeleteReason(json: string | null | undefined): CloudComputerDeleteReason {
  try {
    const why = json ? JSON.parse(json) as { reason?: unknown } | null : null;
    return typeof why?.reason === "string" ? computerDeleteReason(why.reason) : "launch";
  } catch {
    return "launch";
  }
}

/** The rows of `select … where user_id = ? and <column> in (values)`, read in chunks. */
async function rowsIn<T>(env: CloudEnv, select: string, column: string, userId: string, values: readonly string[]): Promise<T[]> {
  const rows: T[] = [];
  for (let start = 0; start < values.length; start += D1_IN_CHUNK) {
    const chunk = values.slice(start, start + D1_IN_CHUNK);
    const read = await env.DB.prepare(`${select} where user_id = ? and ${column} in (${chunk.map(() => "?").join(", ")})`).bind(userId, ...chunk).all<T>();
    rows.push(...(read.results ?? []));
  }
  return rows;
}

/**
 * Whether each listed chat's computer still exists, from the account's own
 * computer rows (deleted rows stay, marked `deleted_at`) and the delete log.
 * One live computer with the chat's machine key means it exists: the key is
 * the ADE on that computer, whichever computer row saved the chat. Else the
 * chat is matched by the computer that saved it, else by the newest deleted
 * computer with its key.
 */
export type SavedChatsPreloaded = {
  liveComputers?: ReadonlyArray<ComputerRow> | Promise<ReadonlyArray<ComputerRow>>;
  keptLanes?: PreloadedKeptLanes | Promise<PreloadedKeptLanes>;
  macShown?: boolean | Promise<boolean>;
};

async function savedChatComputers(
  env: CloudEnv,
  userId: string,
  page: readonly CopyRow[],
  preloaded?: SavedChatsPreloaded,
): Promise<(row: CopyRow) => CloudChatComputer | null> {
  if (page.length === 0) return () => null;
  const preloadedLive = preloaded?.liveComputers ? await preloaded.liveComputers : null;
  const byInstance = new Map<string, ComputerRow>();
  const byMachineKey = new Map<string, ComputerRow[]>();
  const registerComputer = (computer: ComputerRow): void => {
    if (byInstance.has(computer.instance_id)) return;
    byInstance.set(computer.instance_id, computer);
    const key = computer.machine_key?.toLowerCase();
    if (!key) return;
    const list = byMachineKey.get(key);
    if (list) list.push(computer);
    else byMachineKey.set(key, [computer]);
  };
  if (preloadedLive) {
    for (const computer of preloadedLive) registerComputer(computer);
  }
  const hasPreloadedLiveMatch = (row: CopyRow): boolean => {
    const sameKey = byMachineKey.get(row.machine_key.toLowerCase());
    return Boolean(sameKey?.some((computer) => computer.deleted_at == null && computer.mac_delete_after_save_at == null));
  };
  // Only query D1 for rows not already matched to a preloaded live computer.
  const unresolved = preloadedLive ? page.filter((row) => !hasPreloadedLiveMatch(row)) : page;
  if (unresolved.length > 0) {
    const select = "select instance_id, machine_key, deleted_at, mac_delete_after_save_at, mac_delete_after_save_json from cloud_computers";
    const [byId, byKey] = await Promise.all([
      rowsIn<ComputerRow>(env, select, "instance_id", userId, [...new Set(unresolved.flatMap((row) => (row.instance_id ? [row.instance_id] : [])))]),
      rowsIn<ComputerRow>(env, select, "lower(machine_key)", userId, [...new Set(unresolved.map((row) => row.machine_key.toLowerCase()))]),
    ]);
    for (const computer of [...byId, ...byKey]) registerComputer(computer);
  }
  const matchOf = (row: CopyRow) => {
    const sameKey = byMachineKey.get(row.machine_key.toLowerCase()) ?? [];
    const live = sameKey.find((computer) => computer.deleted_at == null && computer.mac_delete_after_save_at == null);
    if (live) return live;
    const own = row.instance_id ? byInstance.get(row.instance_id) : undefined;
    return own
      ?? sameKey.reduce<ComputerRow | undefined>((newest, computer) => (!newest || (computer.deleted_at ?? 0) > (newest.deleted_at ?? 0) ? computer : newest), undefined);
  };
  const gone = [...new Set(page.map(matchOf).filter((computer) => computer && computer.deleted_at != null).map((computer) => computer!.instance_id))];
  const goneOf = (computer: ComputerRow | undefined) => computer != null && (computer.deleted_at != null || computer.mac_delete_after_save_at != null);
  const goneLaneIds = page.flatMap((row) => (row.lane_id && goneOf(matchOf(row)) ? [row.lane_id] : []));
  const [logged, sizes] = await Promise.all([
    gone.length > 0
      ? rowsIn<{ instance_id: string; reason: string; created_at: number }>(
          env, "select instance_id, reason, created_at from cloud_delete_log", "instance_id", userId, gone,
        )
      : Promise.resolve([]),
    goneLaneIds.length > 0
      ? Promise.resolve(preloaded?.keptLanes).then((keptLanes) =>
          lastLaneSizes(
            env,
            userId,
            goneLaneIds,
            () => (preloaded?.macShown !== undefined ? Promise.resolve(preloaded.macShown) : macReaches(env, userId)),
            keptLanes ? { keptLanes } : undefined,
          ))
      : Promise.resolve(new Map()),
  ]);
  // The oldest entry wins: the delete is logged first, so a later close (the tick finding it gone) never hides its reason.
  logged.sort((a, b) => a.created_at - b.created_at);
  const reasons = new Map<string, string>();
  for (const entry of logged) if (!reasons.has(entry.instance_id)) reasons.set(entry.instance_id, entry.reason);
  return (row) => {
    const computer = matchOf(row);
    if (!computer) return null;
    const last = row.lane_id ? sizes.get(row.lane_id) : undefined;
    const size = { sizeId: last?.sizeId ?? null, shapeId: last?.shapeId ?? null };
    // A Mac that waits only for its delete (a launch's, `deleteLaunchComputer`, or a person's, `handleDelete`) reads as
    // deleted, as in the computer list, for the reason its mark keeps.
    if (computer.deleted_at == null && computer.mac_delete_after_save_at != null) {
      return { state: "deleted", deletedAt: computer.mac_delete_after_save_at, reason: markedDeleteReason(computer.mac_delete_after_save_json), ...size };
    }
    if (computer.deleted_at == null) return { state: "exists" };
    return { state: "deleted", deletedAt: computer.deleted_at, reason: computerDeleteReason(reasons.get(computer.instance_id)), ...size };
  };
}

/**
 * One page of saved chats, newest activity first; `cursor` names the last row of the previous page (`pageCursorSql`).
 * `lane` keeps one lane's; `notMachine` leaves out one machine's (a kept lane's restore lists what is not on it yet).
 */
export async function listSavedChats(
  env: CloudEnv,
  keys: UserKeys,
  userId: string,
  filter: {
    machine?: string | null;
    notMachine?: string | null;
    project?: string | null;
    projectKeys?: readonly string[];
    lane?: string | null;
    cursor?: string | null;
    limit: number;
    preloaded?: SavedChatsPreloaded;
  },
): Promise<{ chats: CloudChatRow[]; nextCursor: string | null }> {
  const cursor = pageCursorSql(filter.cursor, "chat_id");
  const where = ["user_id = ?", notDeletedSql("cloud_chat_copies")];
  const binds: Array<string | number> = [userId];
  if (filter.machine) {
    where.push("machine_key = ?");
    binds.push(filter.machine);
  }
  if (filter.notMachine) {
    where.push("lower(machine_key) <> lower(?)");
    binds.push(filter.notMachine);
  }
  if (filter.lane) {
    const lane = laneRowsSql(userId, filter.lane);
    where.push(lane.sql);
    binds.push(...lane.binds);
  }
  if (filter.projectKeys?.length) {
    const project = inList("project_key", [...filter.projectKeys]);
    where.push(project.sql);
    binds.push(project.bind);
  } else if (filter.project) {
    // Every address of the repository: chats saved before a rename, or on a machine that reads the other name.
    const project = inList("project_key", await projectKeysOf(env.DB, userId, filter.project));
    where.push(project.sql);
    binds.push(project.bind);
  }
  if (cursor) {
    where.push(cursor.sql);
    binds.push(...cursor.binds);
  }
  const rows = await env.DB.prepare(`select * from cloud_chat_copies where ${where.join(" and ")} order by updated_at desc, chat_id desc, machine_key desc limit ?`)
    .bind(...binds, filter.limit + 1).all<CopyRow>();
  const results = rows.results ?? [];
  const page = results.slice(0, filter.limit);
  const [summaries, computerOf] = await Promise.all([
    Promise.all(page.map((row) => openSummary(keys, row))),
    savedChatComputers(env, userId, page, filter.preloaded),
  ]);
  const listed = await inComputerLane<CloudChatRow>(env, userId, "cloud_chat_copies", page.map((row, index) => ({ ...rowToJson(row, summaries[index] ?? null), computer: computerOf(row) })));
  const chats = filter.lane ? listed.filter((chat) => chat.laneId === filter.lane) : listed;
  const last = page[page.length - 1];
  return { chats, nextCursor: results.length > filter.limit && last ? pageCursorOf(last.updated_at, last.chat_id, last.machine_key) : null };
}

/** `GET /cloud/chats?machine&notMachine&project&lane&limit&cursor`: newest activity first. */
async function handleList(url: URL, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const machine = url.searchParams.get("machine")?.trim() || null;
  const notMachine = url.searchParams.get("notMachine")?.trim() || null;
  const lane = url.searchParams.get("lane")?.trim() || null;
  if ([machine, notMachine, lane].some((value) => value && !ROW_ID.test(value))) return json({ chats: [], nextCursor: null });
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  return json(await listSavedChats(env, keys, userId, {
    machine,
    notMachine,
    lane,
    project: url.searchParams.get("project")?.trim() || null,
    cursor: url.searchParams.get("cursor"),
    limit: clampedInt(url.searchParams.get("limit"), DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT),
  }));
}

/**
 * `GET /cloud/chats/:machine/:chat?before&limit`. Newest parts first, each one
 * JSON lines of chat events. `before` is exclusive; `limit` is a page of parts.
 * Empty parts (a row sent with no new text) are left out and don't count,
 * but a page reads at most `limit * PAGE_READS_PER_PART` parts.
 */
async function handleGetChat(url: URL, env: CloudEnv, userId: string, machineKey: string, chatId: string, now: number): Promise<Response> {
  const bucket = bucketFor(env);
  if (!bucket) return unavailable();
  // The owner check, on every read: the row is looked up under the caller's account.
  // A client that still names the old machine key of a moved chat reads it where it is now.
  const row = await copyRow(env, userId, machineKey, chatId) ?? await movedRow(env, userId, machineKey, chatId);
  if (!row || await sessionDeleted(env, userId, row.chat_id)) return notFound();
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();

  const beforeRaw = url.searchParams.get("before");
  const beforeParsed = beforeRaw ? Number(beforeRaw) : Number.NaN;
  const before = Number.isInteger(beforeParsed) && beforeParsed > 0 ? Math.min(beforeParsed, row.last_seq + 1) : row.last_seq + 1;
  const limit = clampedInt(url.searchParams.get("limit"), DEFAULT_PAGE_PARTS, CLOUD_CHAT_MAX_PAGE_PARTS);

  const parts: CloudChatTranscriptPage["parts"] = [];
  let bytes = 0;
  let seq = before - 1;
  let reads = 0;
  // Skipped empty parts still cost a read, so a page reads at most this many; `nextBefore` carries on from there.
  const maxReads = limit * PAGE_READS_PER_PART;
  const sealKey = sealKeyOf(row);
  const summaryPromise = openSummary(keys, row);
  // Fetch & decrypt parts in parallel, bounded by how many average-sized parts
  // fit in the remaining page budget so small-part chats run 6-wide while
  // multi-MiB chats neither spike Worker RAM nor discard extra R2 Class B GETs.
  const avgPartBytes = row.last_seq > 0 && row.bytes > 0 ? row.bytes / row.last_seq : 0;
  while (seq >= 1 && parts.length < limit && bytes < PAGE_TARGET_BYTES && reads < maxReads) {
    const estFits = avgPartBytes > 0 ? Math.max(1, Math.ceil((PAGE_TARGET_BYTES - bytes) / avgPartBytes)) : 6;
    const batchCount = Math.min(6, estFits, limit - parts.length, maxReads - reads, seq);
    const batchSeqs: number[] = [];
    for (let i = 0; i < batchCount; i += 1) batchSeqs.push(seq - i);
    const batchResults = await Promise.all(
      batchSeqs.map(async (partSeq) => {
        const object = await bucket.get(partKey(row.r2_key, partSeq));
        if (!object) return { partSeq, status: "missing" as const };
        const opened = await openBytes(keys.aes, partAad(userId, sealKey, row.chat_id, partSeq), new Uint8Array(await object.arrayBuffer()));
        if (!opened) return { partSeq, status: "unreadable" as const };
        return { partSeq, status: "ok" as const, opened };
      }),
    );
    for (const item of batchResults) {
      if (parts.length >= limit || bytes >= PAGE_TARGET_BYTES || reads >= maxReads) break;
      seq = item.partSeq - 1;
      reads += 1;
      if (item.status === "missing") {
        // A part R2 no longer has: the copy is damaged. Say so instead of hiding the gap.
        logCloud("cloud.chat_part_missing", { userId, machineKey, chatId, seq: item.partSeq });
        await checkMissingObject("chat", async () => {
          const live = await copyRow(env, userId, row.machine_key, row.chat_id);
          return live?.r2_key === row.r2_key && live.last_seq >= item.partSeq && !await sessionDeleted(env, userId, row.chat_id);
        });
        return fail("chat_unreadable", "This saved chat can't be read right now.", 503);
      }
      if (item.status === "unreadable") {
        logCloud("cloud.chat_part_unreadable", { userId, machineKey, chatId, seq: item.partSeq });
        storageAccessFailed("chat", "unreadable");
        return fail("chat_unreadable", "This saved chat can't be read right now.", 503);
      }
      // An empty part only carried a row (a title, settings or lane color changed with no new text):
      // left out, so it never takes a page's place and hides the history before it (the phone reads one part).
      if (item.opened.byteLength === 0) continue;
      bytes += item.opened.byteLength;
      parts.push({ seq: item.partSeq, text: decoder.decode(item.opened) });
    }
  }
  const summary = await summaryPromise;
  return json({
    chat: (await inComputerLane(env, userId, "cloud_chat_copies", [rowToJson(row, summary)]))[0]!,
    parts,
    hasMore: seq >= 1,
    nextBefore: seq >= 1 ? seq + 1 : null,
  } satisfies CloudChatTranscriptPage);
}

async function deleteObjectsUnder(bucket: R2Bucket, prefix: string): Promise<number> {
  let cursor: string | undefined;
  let removed = 0;
  for (;;) {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length) {
      await bucket.delete(keys);
      removed += keys.length;
    }
    if (!listed.truncated) return removed;
    cursor = listed.cursor;
  }
}

/**
 * Deletes the transcripts a deleted chat's subagents saved beside it: rows of
 * their own that no list shows (`CLOUD_NATIVE_SUBAGENT_SPAWN_KIND`). Only once
 * the account has no copy of the chat: a move that ran meanwhile keeps both.
 */
async function deleteOrphanedSubagentCopies(env: CloudEnv, userId: string, parentChatId: string, allowMissingBucket?: boolean): Promise<void> {
  const rows = await env.DB.prepare(`
    select machine_key, chat_id from cloud_chat_copies
    where user_id = ? and parent_chat_id = ? and spawn_kind = ?
      and not exists (select 1 from cloud_chat_copies where user_id = ? and chat_id = ?)
  `).bind(userId, parentChatId, CLOUD_NATIVE_SUBAGENT_SPAWN_KIND, userId, parentChatId).all<{ machine_key: string; chat_id: string }>();
  for (const row of rows.results ?? []) await deleteSavedChat(env, userId, row.machine_key, row.chat_id, { followMove: false, allowMissingBucket });
}

/**
 * Deletes one saved chat. A chat the account doesn't have is already deleted.
 * A client that still names the old machine key of a moved chat deletes it
 * where it is now, as its read does (`handleGetChat`), and its subagents'
 * transcripts with it; a lane's cleanup (`followMove: false`) deletes only the
 * row under the key it listed.
 */
export async function deleteSavedChat(
  env: CloudEnv,
  userId: string,
  namedMachineKey: string,
  chatId: string,
  options: { followMove?: boolean; keepOwnMenus?: boolean; allowMissingBucket?: boolean } = {},
): Promise<boolean> {
  const bucket = bucketFor(env);
  if (!bucket && !options.allowMissingBucket) throw new Error("cloud_chats_bucket_missing");
  const row = await copyRow(env, userId, namedMachineKey, chatId)
    ?? (options.followMove === false ? null : await movedRow(env, userId, namedMachineKey, chatId));
  if (!row) {
    // Deleted already; a delete that failed part way leaves its subagents' transcripts to this one.
    if (options.followMove !== false) await deleteOrphanedSubagentCopies(env, userId, chatId, options.allowMissingBucket);
    return false;
  }
  const machineKey = row.machine_key;
  // The exact row's delete is the claim, before its parts go: a move that took the row since
  // keeps it under its new key, and its parts with it (a move leaves the parts where they are).
  // The same write records its prefix to sweep, so a sweep that fails is finished by the tick.
  const exactRow = {
    sql: "exists (select 1 from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ?)",
    binds: [userId, machineKey, chatId, row.r2_key],
  };
  // The messages go first, while the row is still the one read: a newer copy at this address keeps its own.
  const deleted = await env.DB.batch([
    env.DB.prepare(`delete from cloud_chat_messages where user_id = ? and machine_key = ? and chat_id = ? and ${exactRow.sql}`)
      .bind(userId, machineKey, chatId, ...exactRow.binds),
    sweepStatement(env, userId, { key: row.r2_key, exact: false }, Date.now(), exactRow),
    env.DB.prepare("delete from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ? and r2_key = ?").bind(userId, machineKey, chatId, row.r2_key),
  ]);
  if ((deleted[2]?.meta?.changes ?? 0) !== 1) return false;
  // The saved @ menus that list it drop it first, before the cleanup below that can fail (a retry finds no row).
  // A caller deleting the whole lane deletes this computer's menus after; the computer it moved from still drops it.
  const now = Date.now();
  if (!options.keepOwnMenus) await dropChatFromMentionSnapshots(env, userId, machineKey, chatId, now);
  if (row.forked_from_machine_key && row.forked_from_machine_key !== machineKey) await dropChatFromMentionSnapshots(env, userId, row.forked_from_machine_key, chatId, now);
  // Its fork capsule goes too: under this key, and under the key it moved from.
  await deleteCapsule(env, userId, machineKey, chatId);
  if (row.forked_from_machine_key && row.forked_from_machine_key !== machineKey) await deleteCapsule(env, userId, row.forked_from_machine_key, chatId);
  await sweep(env, [{ key: row.r2_key, exact: false }]);
  if (options.followMove !== false) await deleteOrphanedSubagentCopies(env, userId, chatId, options.allowMissingBucket);
  logCloud("cloud.chat_deleted", { userId, machineKey, chatId });
  return true;
}

/**
 * `POST /cloud/chats/:m/:c/move`, from the new computer of a fork restore:
 * re-keys the saved chat to the new computer's machine key with its full
 * history. The parts stay where they are, sealed under the first key
 * (`aad_machine_key`), so nothing is uploaded again and the chat lists once.
 * Its queued messages (`moveQueuedMessagesStatement`) and its subagents'
 * transcripts follow it; its capsule, now used, goes, unless the caller keeps
 * it (`keepCapsule`) and deletes it after its restore. The same move again
 * answers the moved row.
 *
 * With no `instanceId`, the person's own signed-in machine takes the chat
 * (a kept lane moved to it): only from a deleted computer's key, only to one
 * of the account's own machines (`ownMachineMoveTarget`). The row then has
 * no computer, so it lists as that machine's chat, not a deleted computer's.
 * The row takes the destination key as the account stores it.
 */
async function handleMove(request: Request, env: CloudEnv, userId: string, machineKey: string, chatId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const requestedKey = typeof body?.toMachineKey === "string" ? body.toMachineKey.trim() : "";
  const named = body?.instanceId;
  const instanceId = typeof named === "string" ? named.trim() : "";
  // No `instanceId`: the person's own machine takes a chat whose computer is deleted (a kept lane moved to it).
  const ownMachine = named == null;
  // `keepCapsule`: the caller deletes the capsule itself once its restore succeeded, so a failed restore can read it again.
  const keepCapsule = body?.keepCapsule === true;
  if (!ROW_ID.test(requestedKey) || (!ownMachine && !CLOUD_INSTANCE_ID.test(instanceId))) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  // The row's computer after the move: the cloud computer that asks, or none for the person's own machine.
  let targetInstanceId: string | null = null;
  // The destination key as the account stores it: reads match it exactly.
  let toMachineKey = requestedKey;
  if (ownMachine) {
    const target = await ownMachineMoveTarget(env, userId, machineKey, requestedKey);
    if (!target.ok) return fail(target.code, target.message, target.status);
    toMachineKey = target.machineKey;
  } else {
    const computer = await ownedComputer(env, userId, instanceId);
    // Only the caller's own computer, and only to its own machine key.
    if (!computer || computer.deleted_at != null) return fail("not_found", "DAEX Cloud has no such computer.", 404);
    if (computer.machine_key && computer.machine_key.toLowerCase() !== requestedKey.toLowerCase()) {
      return fail("wrong_machine", "A chat moves only to the machine key of the computer that asks.", 409);
    }
    targetInstanceId = computer.instance_id;
    toMachineKey = computer.machine_key ?? requestedKey;
  }
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  const answer = async (row: CopyRow, moved: boolean) => json({ chat: rowToJson(row, await openSummary(keys, row)), moved } satisfies CloudChatMoveResult);
  const source = await copyRow(env, userId, machineKey, chatId);
  if (machineKey === toMachineKey) return source ? answer(source, false) : notFound();
  const target = await copyRow(env, userId, toMachineKey, chatId);
  if (!source) {
    // Moved already: the same move again answers the moved row.
    return target && target.forked_from_machine_key === machineKey && target.forked_from_chat_id === chatId ? answer(target, false) : notFound();
  }
  if (target) return fail("chat_exists", "The new computer already has a saved copy of this chat.", 409);
  const moved = await env.DB.batch([
    env.DB.prepare(`
      update cloud_chat_copies set machine_key = ?, instance_id = ?, forked_from_machine_key = ?, forked_from_chat_id = ?,
        aad_machine_key = coalesce(aad_machine_key, machine_key), updated_at = ?
      where user_id = ? and machine_key = ? and chat_id = ?
    `).bind(toMachineKey, targetInstanceId, machineKey, chatId, now, userId, machineKey, chatId),
    // Its subagents' transcripts go with it, only when it moved: they are read under the chat's key, and a
    // lane's cleanup deletes what stays under the old one. A transcript saved under the new key already wins.
    env.DB.prepare(`
      update cloud_chat_copies set machine_key = ?, instance_id = ?, forked_from_machine_key = ?, forked_from_chat_id = chat_id,
        aad_machine_key = coalesce(aad_machine_key, machine_key), updated_at = ?
      where user_id = ? and machine_key = ? and parent_chat_id = ? and spawn_kind = ?
        and exists (select 1 from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ? and forked_from_machine_key = ?)
        and chat_id not in (select chat_id from cloud_chat_copies where user_id = ? and machine_key = ?)
    `).bind(
      toMachineKey, targetInstanceId, machineKey, now, userId, machineKey, chatId, CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
      userId, toMachineKey, chatId, machineKey, userId, toMachineKey,
    ),
    moveQueuedMessagesStatement(env, { userId, fromMachineKey: machineKey, toMachineKey, chatId, instanceId: targetInstanceId, now }),
    // Only a cloud computer reads them.
    ...(targetInstanceId ? movePendingEditsStatements(env, {
      userId, fromMachineKey: machineKey, toMachineKey, sessionId: chatId,
      onlyIf: { sql: "exists (select 1 from cloud_chat_copies where user_id = ? and machine_key = ? and chat_id = ? and forked_from_machine_key = ?)", binds: [userId, toMachineKey, chatId, machineKey] },
    }) : []),
  ]);
  if ((moved[0]?.meta?.changes ?? 0) !== 1) return notFound();
  // Used now. A caller that keeps it reads it from the key the row moved from (`forkedFrom`) until its restore succeeds.
  if (!keepCapsule) await deleteCapsule(env, userId, machineKey, chatId);
  logCloud("cloud.chat_moved", { userId, instanceId: targetInstanceId, ownMachine, keptCapsule: keepCapsule });
  const row = await copyRow(env, userId, toMachineKey, chatId);
  return row ? answer(row, true) : notFound();
}

/** A list of the lane files what its computer saved from the main checkout under it (`inComputerLane`), so the lane's delete takes that too. */
async function fileUnderLane(env: CloudEnv, userId: string, machineKey: string, laneId: string): Promise<void> {
  const holds = await env.DB.prepare("select 1 from cloud_computers where user_id = ? and lower(machine_key) = lower(?) and lane_id = ? limit 1")
    .bind(userId, machineKey, laneId).first();
  const keys = holds ? await userKeys(env, userId, Date.now()) : null;
  if (!keys) return;
  const page = { machine: machineKey, lane: laneId, limit: 200 };
  for (let cursor: string | null = null, first = true; first || cursor; first = false) cursor = (await listSavedChats(env, keys, userId, { ...page, cursor })).nextCursor;
  for (let cursor: string | null = null, first = true; first || cursor; first = false) cursor = (await listSessionRows(env, keys, userId, { ...page, cursor })).nextCursor;
}

/** Deletes a lane's saved chats on one computer. A computer's chats survive the computer only when explicitly kept; a lane's don't survive the lane. */
export async function deleteSavedChatsForLane(
  env: CloudEnv,
  userId: string,
  machineKey: string,
  laneId: string,
  options: { allowMissingBucket?: boolean; includeMentionSnapshots?: boolean } = {},
): Promise<number> {
  await fileUnderLane(env, userId, machineKey, laneId);
  const rows = await env.DB.prepare("select chat_id from cloud_chat_copies where user_id = ? and machine_key = ? and lane_id = ?")
    .bind(userId, machineKey, laneId).all<{ chat_id: string }>();
  let removed = 0;
  for (const row of rows.results ?? []) {
    if (await deleteSavedChat(env, userId, machineKey, row.chat_id, { followMove: false, keepOwnMenus: true, allowMissingBucket: options.allowMissingBucket })) removed += 1;
  }
  // The lane's CLI and shell copies, Git summary and left capsules go with it.
  await deleteSessionCopiesForLane(env, userId, machineKey, laneId);
  await deleteCapsulesForLane(env, userId, machineKey, laneId);
  await deleteGitSummaryForLaneStatement(env, userId, machineKey, laneId).run();
  // So does the computer's saved `@` menu: a cloud computer holds one lane, and the menu lists its files.
  if (options.includeMentionSnapshots !== false) {
    await deleteMentionSnapshotsForMachineStatement(env, userId, machineKey).run();
  }
  return removed;
}

/**
 * Deletes every saved chat, CLI/shell copy, fork capsule, Git summary and queued
 * message saved under one deleted computer's `machineKey` (`@` menus are owned
 * separately by `deleteMenusWithComputer`). With `workedAfter` (another
 * computer took its place then), only what had work there later: the rest went
 * along. A change it never read goes with its session's copy; one whose copy
 * stays has nobody to do it, and the tick ends it (`finishOrphanedSessionEdits`).
 */
export async function deleteSavedDataForMachine(
  env: CloudEnv,
  userId: string,
  machineKey: string,
  workedAfter: number | null = null,
): Promise<number> {
  const removed = await drainPages(
    async (limit) => (await env.DB.prepare("select chat_id from cloud_chat_copies where user_id = ?1 and machine_key = ?2 and (?3 is null or last_activity_at > ?3) limit ?4")
      .bind(userId, machineKey, workedAfter, limit).all<{ chat_id: string }>()).results ?? [],
    async (rows) => {
      let deleted = 0;
      for (const row of rows) {
        if (await deleteSavedChat(env, userId, machineKey, row.chat_id, { followMove: false, keepOwnMenus: true, allowMissingBucket: true })) {
          deleted += 1;
        }
        if (workedAfter != null) await deleteOrphanedSubagentCopies(env, userId, row.chat_id, true);
      }
      return deleted;
    },
  );
  await deleteSessionCopiesForMachine(env, userId, machineKey, workedAfter);
  const editsGone = env.DB.prepare(`
    delete from cloud_session_edits as e where e.user_id = ?1 and e.machine_key = ?2
      and not exists (select 1 from cloud_chat_copies k where k.user_id = ?1 and k.machine_key = ?2 and k.chat_id = coalesce(e.deleted_with, e.session_id))
      and not exists (select 1 from cloud_session_copies k where k.user_id = ?1 and k.machine_key = ?2 and k.session_id = coalesce(e.deleted_with, e.session_id))
  `).bind(userId, machineKey);
  if (workedAfter != null) {
    await editsGone.run();
    return removed;
  }
  await deleteCapsulesForMachine(env, userId, machineKey);
  await env.DB.batch([
    env.DB.prepare("delete from cloud_chat_messages where user_id = ? and machine_key = ?").bind(userId, machineKey),
    editsGone,
    deleteGitSummariesForMachineStatement(env, userId, machineKey),
  ]);
  return removed;
}

/**
 * Deletes a lane's saved chats under every computer they were filed under: a
 * lane kept without a computer can have had several (a move, a new computer),
 * and a client sees only the keys of the chats it listed. The lane's deleted
 * computers count too, so one that left only a saved `@` menu loses it.
 */
export async function deleteSavedChatsForLaneEverywhere(
  env: CloudEnv,
  userId: string,
  laneId: string,
  keepMachineKey: string | null = null,
  options: { allowMissingBucket?: boolean; includeMentionSnapshots?: boolean } = {},
): Promise<number> {
  const keys = await env.DB.prepare(`
    select machine_key from cloud_chat_copies where user_id = ? and lane_id = ?
    union select machine_key from cloud_session_copies where user_id = ? and lane_id = ?
    union select machine_key from cloud_fork_capsules where user_id = ? and lane_id = ?
    union select machine_key from cloud_git_summaries where user_id = ? and lane_id = ?
    union select machine_key from cloud_computers where user_id = ? and lane_id = ? and deleted_at is not null and machine_key is not null
      and machine_key not in (select machine_key from cloud_computers where user_id = ? and deleted_at is null and machine_key is not null)
  `).bind(userId, laneId, userId, laneId, userId, laneId, userId, laneId, userId, laneId, userId).all<{ machine_key: string }>();
  let removed = 0;
  for (const row of keys.results ?? []) {
    // A lane moved to the person's own machine keeps what moved there.
    if (keepMachineKey && row.machine_key.toLowerCase() === keepMachineKey.toLowerCase()) continue;
    removed += await deleteSavedChatsForLane(env, userId, row.machine_key, laneId, options);
  }
  return removed;
}

/**
 * Deletes every saved chat of an account and its key. Deleting the key is what
 * makes it final: anything a later retry missed can no longer be opened.
 */
export async function deleteAllAccountChats(env: Pick<CloudEnv, "DB" | "CLOUD_CHATS">, userId: string): Promise<number> {
  const bucket = bucketFor(env);
  // Saved chats, CLI and shell copies, fork capsules and lane backups: every object this account has in the bucket.
  let removed = 0;
  if (bucket) {
    for (const prefix of [`chats/${userId}/`, `sessions/${userId}/`, `capsules/${userId}/`, `backups/${userId}/`]) removed += await deleteObjectsUnder(bucket, prefix);
  }
  removed += await deleteAllAccountPrProof(env, userId);
  await env.DB.batch([
    env.DB.prepare("delete from cloud_chat_copies where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_chat_messages where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_session_copies where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_session_edits where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_git_summaries where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_mention_snapshots where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_fork_capsules where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_lane_backups where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_deleted_lanes where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_user_keys where user_id = ?").bind(userId),
    // Their objects went with the account's prefixes above.
    env.DB.prepare("delete from cloud_storage_sweeps where user_id = ?").bind(userId),
  ]);
  logCloud("cloud.chats_deleted_for_account", { userId, removed });
  return removed;
}

/** `POST /cloud/chats/:machine/settle`: settle or unsettle saved chats without waking a computer (ADE-325). */
async function handleSettleChats(
  request: Request,
  env: CloudEnv,
  userId: string,
  machineKey: string,
  now: number,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const rawIds = Array.isArray(body.chatIds) ? body.chatIds : null;
  const settled = typeof body.settled === "boolean" ? body.settled : null;
  if (!rawIds || settled === null) {
    return fail("bad_request", "Expected { chatIds, settled }.", 400);
  }
  let chatIds: string[] = [...new Set(rawIds.filter((id: unknown): id is string => typeof id === "string" && ROW_ID.test(id)))].slice(0, 200);
  if (chatIds.length === 0) {
    return json({ ok: true, chatIds: [], settledAt: settled ? new Date(now).toISOString() : null } satisfies CloudChatSettleResponse);
  }
  if (settled) {
    // The others of the request still settle; a Lead is left out of the answer.
    const leads = await savedLeadIds(env, userId, chatIds, machineKey, now);
    if (!leads) return unavailable();
    chatIds = chatIds.filter((id) => !leads.has(id));
    if (chatIds.length === 0) return leadStaysOpen();
  }
  const nextSettledAt = settled ? now : null;
  const results = await env.DB.batch([
    ...chatIds.map((chatId) =>
      env.DB.prepare(`
        update cloud_chat_copies
        set settled_at = ?, updated_at = max(updated_at, ?)
        where user_id = ? and machine_key = ? and chat_id = ?
      `).bind(nextSettledAt, now, userId, machineKey, chatId)),
    // An earlier settle its computer has yet to do (`sessionEdits.ts`) takes this newer word.
    env.DB.prepare(`
      update cloud_session_edits set settled_at = ?, updated_at = max(updated_at + 1, ?)
      where user_id = ? and machine_key = ? and session_id in (select value from json_each(?)) and settled_at is not null and deleted_at is null
    `).bind(nextSettledAt ?? 0, now, userId, machineKey, JSON.stringify(chatIds)),
  ]);
  const changed = chatIds.filter((_, index) => (results[index]?.meta?.changes ?? 0) > 0);
  logCloud("cloud.chats_settled", { userId, machineKey, settled, requested: chatIds.length, changed: changed.length });
  return json({
    ok: true,
    chatIds: changed,
    settledAt: settled ? new Date(now).toISOString() : null,
  } satisfies CloudChatSettleResponse);
}

/** The saved-chat routes under `/cloud/chats`. The caller already passed the access gate. */
export async function routeSavedChats(request: Request, url: URL, path: string, env: CloudEnv, userId: string, now: number, waitUntil?: CloudWaitUntil, provider?: CloudProvider | null): Promise<Response> {
  const segments = path.slice(CLOUD_PATHS.chats.length).split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  });
  if (segments.length === 0) {
    return request.method === "GET" ? handleList(url, env, userId, now) : notFound();
  }
  const [machineKey, second, third, fourth] = segments;
  if (!machineKey || !ROW_ID.test(machineKey) || segments.length > 4) return notFound();
  if (segments.length === 2 && second === "settle" && request.method === "POST") {
    return handleSettleChats(request, env, userId, machineKey, now);
  }
  if (segments.length === 2 && second && ROW_ID.test(second)) {
    if (request.method === "GET") return handleGetChat(url, env, userId, machineKey, second, now);
    if (request.method === "DELETE") {
      if (!bucketFor(env)) return unavailable();
      return await releaseComputersOfEndedCopies(url, env, userId, { chatId: second }, { provider, now, waitUntil }) ?? json({ deleted: await deleteSavedChat(env, userId, machineKey, second) });
    }
    return notFound();
  }
  if (segments.length === 3 && second && ROW_ID.test(second) && third === "move" && request.method === "POST") {
    return handleMove(request, env, userId, machineKey, second, now);
  }
  if (segments.length === 3 && second === "lanes" && third && ROW_ID.test(third) && request.method === "DELETE") {
    if (!bucketFor(env)) return unavailable();
    return await releaseComputersOfEndedCopies(url, env, userId, { machineKey, laneId: third }, { provider, now, waitUntil }) ?? json({ deleted: await deleteSavedChatsForLane(env, userId, machineKey, third) });
  }
  if (segments.length === 4 && second && ROW_ID.test(second) && third === "parts" && fourth && SEQ.test(fourth) && request.method === "PUT") {
    const release = protectPartTrace(request);
    try {
      return await handlePutPart(request, env, userId, machineKey, second, Number(fourth), now, waitUntil);
    } finally {
      try { release?.(); } catch { /* Preserve the response or original error. */ }
    }
  }
  if (segments.length === 3 && second && ROW_ID.test(second) && third === "proof" && request.method === "GET") {
    // The helper only needs the destination and existing ids. No transcript,
    // picture downloads, project-wide search or connection to the computer.
    const bucket = bucketFor(env);
    if (!bucket) return unavailable();
    const row = await copyRow(env, userId, machineKey, second) ?? await movedRow(env, userId, machineKey, second);
    if (!row) {
      // A first turn can still be running. Never poll a personal or deleted
      // computer for a copy it won't create.
      const parent = await env.DB.prepare("select 1 from cloud_computers where user_id = ? and machine_key = ? and deleted_at is null")
        .bind(userId, machineKey).first();
      return parent ? json({ machineKey, copy: null, artifactIds: [] }) : notFound();
    }
    const keys = await userKeys(env, userId, now);
    if (!keys) return unavailable();
    const prefix = proofPrefix(row.r2_key);
    const listed = await bucket.list({ prefix, limit: CLOUD_CHAT_PROOF_MAX_PER_CHAT });
    return json({
      machineKey: row.machine_key,
      copy: await digestFor(keys, new TextEncoder().encode(row.r2_key)),
      artifactIds: listed.objects.map(({ key }) => key.slice(prefix.length)),
    });
  }
  if (segments.length === 4 && second && ROW_ID.test(second) && third === "proof" && fourth && CLOUD_CHAT_PROOF_ID.test(fourth)) {
    if (request.method === "PUT") return handlePutProof(request, env, userId, machineKey, second, fourth, now);
    if (request.method === "GET") return handleGetProof(env, userId, machineKey, second, fourth, now);
  }
  return notFound();
}
