/**
 * Read-only access to agy's own session log.
 *
 * Every agy conversation is a SQLite file,
 * `~/.gemini/antigravity-cli/conversations/<conversationId>.db`, with a
 * `steps` table (`idx`, `step_type`, `step_payload`). A payload is a protobuf
 * message (exa.cortex_pb trajectory steps). Only length-delimited fields are
 * read here, and only the ones verified on agy 1.5.6 (Windows, 2026-11-12;
 * unchanged on 1.5.19, 2026-11-28):
 *
 * | step_type | meaning | fields read |
 * |---|---|---|
 * | 14 | the user's message | 19.2 text |
 * | 15 | the agent's reply | 20.1 text, 20.3 thinking, 20.7 tool calls (1 id, 2 name, 3 args JSON) |
 * | 17 | an error (see `antigravityTurnOutcome.ts`) | the payload's text |
 * | 101 | a message from another conversation (a subagent's result) | 114.2.1 title, 114.2.10.1 content, 114.4.3 sender id |
 * | any other | a tool's step | 5.4 tool call (1 id, 2 name, 3 args JSON), 140.2.1 result text |
 *
 * A step's `status` column: 3 done, 6 cancelled (also a command stopped by
 * `session/cancel`, 1.5.19), 12 interrupted (read as cancelled), 7 failed or
 * denied, 9 waiting for the user's approval; 5 cleared: an ended step agy took
 * out of its context when it compacted (seen 1.5.19, most of a long log).
 * Anything else (1 pending, 2 running, 8 generating, 11 queued) reads as
 * still running, which the importer skips. A call refused at its permission
 * check is 7 with "user denied permission" in the step's `error_details`
 * column (1.5.20), read as `refused`.
 *
 * A reply's or tool's step has its time at 5.6 (1 seconds). A tool's result
 * text opens with a "Created At: …" and a "Completed At: …" line, which are
 * dropped.
 *
 * The conversation's own metadata is `trajectory_metadata_blob.data`: 1.1 the
 * workspace as a `file://` URL (7 when 1 is missing), 2 the creation time
 * (1 seconds), and, for a conversation an ACP client opened with a system
 * prompt, an `acp_system_prompt` entry (1 the key, 2 the text). A subagent's
 * conversation starts with a `101` message from its parent.
 *
 * The decoder never throws: a payload it cannot read is `{ kind: "other" }`.
 * A future agy that renumbers a field makes the reader see less, never
 * crash; the pin keeps the format fixed between upgrades.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import { hasTable, openReadOnlyDatabase } from "../../../projects/readOnlySqlite";
import { antigravityCliDir } from "../../../ai/antigravityAuth";
import { getMachineMainLogger } from "../../../logging/machineLogger";
import { pathKey } from "../../../shared/pathCompare";
import type { AgentChatProviderRetry } from "../../../../../shared/types";
import { SESSION_STALE_AFTER_MS } from "../../../../../shared/sessionCanonicalState";
import { isAgentConversationId } from "../../../../../shared/types/teamBoard";

/** One step's payload is read up to this many bytes. */
const MAX_PAYLOAD_BYTES = 256 * 1024;
/** The longest text read from one field; a longer one is cut here. */
const TEXT_LIMIT = 32_000;

export type AntigravityToolCall = { id: string; name: string; args: string };

export type AntigravityStep =
  | { kind: "user"; idx: number; text: string }
  | {
    kind: "reply";
    idx: number;
    text: string;
    thinking: string;
    toolCalls: AntigravityToolCall[];
    atMs: number | null;
    /** "running" while agy still writes it (generating). */
    status: AntigravityStepStatus;
  }
  | { kind: "message"; idx: number; senderId: string | null; title: string; content: string }
  | {
    kind: "tool";
    idx: number;
    toolCall: AntigravityToolCall;
    text: string;
    atMs: number | null;
    status: AntigravityStepStatus;
    /** The call was refused at its permission check (`error_details`; only `readAntigravitySteps` reads it). */
    refused?: true;
  }
  | { kind: "error"; idx: number; text: string }
  | { kind: "other"; idx: number; type: number };

/** A tool step's state, from the `steps.status` column (CORTEX_STEP_STATUS_*). */
export type AntigravityStepStatus = "done" | "cancelled" | "failed" | "waiting" | "running";

function stepStatus(value: unknown): AntigravityStepStatus {
  switch (value) {
    // Known active statuses (PENDING=1, RUNNING=2, GENERATING=8, QUEUED=11).
    case 1:
    case 2:
    case 8:
    case 11:
      return "running";
    case 9: return "waiting";
    case 3: return "done";
    // CLEARED: finished, then dropped from the agent's context.
    case 5: return "done";
    case 6: return "cancelled";
    // INTERRUPTED: stopped mid-run and never resumed.
    case 12: return "cancelled";
    case 7: return "failed";
    // Fail closed on unknown/future enum values so an unrecognized terminal
    // status never pins a chat as busy for hours.
    default: return "done";
  }
}

export function antigravityConversationsDir(cliDir = antigravityCliDir()): string {
  return path.join(cliDir, "conversations");
}

export function antigravityConversationFile(conversationId: string, cliDir?: string): string | null {
  if (!isAgentConversationId(conversationId)) return null;
  return path.join(antigravityConversationsDir(cliDir), `${conversationId}.db`);
}

/**
 * Size and mtime of a log and its WAL: a cheap "did agy write to it" key,
 * read without blocking (the team board asks every 2 s). Null when neither
 * file is there.
 */
export async function antigravityLogSignature(file: string): Promise<string | null> {
  const part = (target: string) => fs.promises.stat(target).then((stat) => `${stat.size}:${stat.mtimeMs}`, () => null);
  const [log, wal] = await Promise.all([part(file), part(`${file}-wal`)]);
  return log == null && wal == null ? null : `${log ?? "-"}|${wal ?? "-"}`;
}

/** Max bytes read from a swarm `members.json` roster file. */
const MAX_SWARM_ROSTER_BYTES = 1024 * 1024;

export type AntigravitySwarmMemberState = "working" | "parked" | "stopped" | "killed";

/** What `members.json` says about one worker. Never says "working" by itself: see `antigravitySwarmWorkerState`. */
export type AntigravitySwarmMemberRecord = {
  /** The coordinator took it off the swarm, or its run was stopped. */
  removed: "killed" | "stopped" | null;
  /** It waits for a board message (used only while its own log cannot be read). */
  waits: boolean;
};

export type AntigravitySwarmMember = {
  name: string;
  conversationId: string;
  role: string;
  record: AntigravitySwarmMemberRecord;
};

export type AntigravitySwarmRoster = {
  title: string | null;
  members: AntigravitySwarmMember[];
};

function plainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Where agy 1.5.x writes a native `/swarm`'s live roster:
 * `<cliDir>/brain/<conversationId>/.system_generated/swarm/members.json`.
 */
export function antigravitySwarmMembersFile(sessionId: string, cliDir = antigravityCliDir()): string | null {
  if (!isAgentConversationId(sessionId)) return null;
  return path.join(cliDir, "brain", sessionId, ".system_generated", "swarm", "members.json");
}

export function antigravitySwarmMemberRecord(member: Record<string, unknown>): AntigravitySwarmMemberRecord {
  const word = (value: unknown) => (typeof value === "string" ? value.trim().toUpperCase() : "");
  const desired = word(member.desired_state);
  const phase = word(member.phase);
  const wake = word(member.wake_mode);
  return {
    removed: member.killed === true || desired === "KILLED" || phase === "KILLED"
      ? "killed"
      : desired === "STOPPED" || phase === "STOPPED" ? "stopped" : null,
    // What would wake it says nothing about one agy has just started.
    waits: phase === "WAITING" || (phase !== "RUNNING" && (wake === "MENTIONS" || wake === "ANYTHING")),
  };
}

/**
 * A helper with no new step for this long is not counted as working. One inside
 * a tool writes nothing until that tool ends, so it gets as long as a command.
 */
export function antigravityHelperSilenceLimitMs(inTool: boolean): number {
  return inTool ? SESSION_STALE_AFTER_MS : 30 * 60_000;
}

/**
 * The one answer to "is this swarm worker really working", for the chat's
 * cards, the counts, keep-awake and the Team panel.
 *
 * `phase: "RUNNING"` in the roster does not mean working: agy keeps it on a
 * worker parked in `swarm_wait` (seen 1.5.32: six parked workers, all RUNNING).
 * So the worker's own log decides (`readAntigravityRunState`), and the roster
 * only while there is no log. `silentMs` is how long ago the worker last did
 * something in the process that runs it now, null when it did nothing there: a
 * worker cut off by a restart ends its log mid-work for good.
 */
export function antigravitySwarmWorkerState(
  record: AntigravitySwarmMemberRecord,
  run: AntigravityRunState | null,
  silentMs: number | null,
): AntigravitySwarmMemberState {
  if (record.removed) return record.removed;
  if (run ? run.state === "waiting" : record.waits) return "parked";
  return silentMs !== null && silentMs <= antigravityHelperSilenceLimitMs(run?.toolRunning === true) ? "working" : "parked";
}

/**
 * Read-only, bounded snapshot of a conversation's native `/swarm` roster
 * (`members.json`). Excludes the coordinator itself so callers see only worker
 * conversations. Returns `null` when no swarm roster exists or cannot be read.
 */
export function readAntigravitySwarmRoster(sessionId: string, cliDir?: string): AntigravitySwarmRoster | null {
  const file = antigravitySwarmMembersFile(sessionId, cliDir);
  if (!file) return null;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    warnUnreadable(file, error);
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_SWARM_ROSTER_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    // Transient mid-write JSON truncation retries on the next poll; log other I/O errors.
    if (!(error instanceof SyntaxError)) warnUnreadable(file, error);
    return null;
  }
  const record = plainRecord(parsed);
  const rawMembers = plainRecord(record?.members);
  if (!record || !rawMembers) return null;
  const title = typeof record.title === "string" && record.title.trim() ? record.title.trim().slice(0, 200) : null;
  const members: AntigravitySwarmMember[] = [];
  for (const [name, entry] of Object.entries(rawMembers)) {
    const item = plainRecord(entry);
    if (!item) continue;
    const conversationId = typeof item.conversation_id === "string" ? item.conversation_id.trim() : "";
    if (!conversationId || !isAgentConversationId(conversationId) || conversationId === sessionId) continue;
    const role = typeof item.role === "string" && item.role.trim() ? item.role.trim() : "worker";
    if (role.toLowerCase() === "coordinator") continue;
    members.push({
      name: name.trim().replace(/^@/, "") || conversationId.slice(0, 8),
      conversationId,
      role,
      record: antigravitySwarmMemberRecord(item),
    });
  }
  return { title, members };
}

// ── protobuf: length-delimited fields only ──────────────────────────────────

/** A length-delimited field's bytes, or a varint's value. */
type Field = readonly [number, Uint8Array | number];

/**
 * The fields of one message. A payload read with a size cap can end inside a
 * field: that field keeps the bytes that are there, and the fields before it
 * are kept, so a long message is shortened rather than lost.
 */
function fields(bytes: Uint8Array, strict = false): Field[] {
  const out: Field[] = [];
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined || (strict && shift === 63 && byte > 1)) throw new Error("invalid varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("overlong");
  };
  try {
    while (offset < bytes.length) {
      const key = varint();
      const wire = key % 8;
      const field = Math.floor(key / 8);
      if (strict && (!field || field > 0x1fffffff)) throw new Error("invalid field");
      if (wire === 0) out.push([field, varint()]);
      else if (wire === 1) offset += 8;
      else if (wire === 5) offset += 4;
      else if (wire === 2) {
        const length = varint();
        out.push([field, bytes.subarray(offset, Math.min(bytes.length, offset + length))]);
        offset += length;
      } else throw new Error("wire");
      if (strict && offset > bytes.length) throw new Error("truncated field");
    }
  } catch (error) {
    if (strict) throw error;
    // Cut or unreadable from here on: keep what came before.
  }
  return out;
}

function safeFields(bytes: Uint8Array | undefined): Field[] {
  return bytes ? fields(bytes) : [];
}

const decoder = new TextDecoder("utf-8");

function isBytes(value: Uint8Array | number): value is Uint8Array {
  return typeof value !== "number";
}

function sub(bytes: Uint8Array | undefined, ...path: number[]): Uint8Array | undefined {
  let current = bytes;
  for (const number of path) {
    const value = safeFields(current).find(([field]) => field === number)?.[1];
    current = value !== undefined && isBytes(value) ? value : undefined;
    if (!current) return undefined;
  }
  return current;
}

function all(bytes: Uint8Array | undefined, number: number): Uint8Array[] {
  return safeFields(bytes).flatMap(([field, value]) => (field === number && isBytes(value) ? [value] : []));
}

function varintAt(bytes: Uint8Array | undefined, number: number): number | null {
  const value = safeFields(bytes).find(([field]) => field === number)?.[1];
  return typeof value === "number" ? value : null;
}

function text(bytes: Uint8Array | undefined, ...path: number[]): string {
  const value = sub(bytes, ...path);
  if (!value) return "";
  const decoded = decoder.decode(value);
  return decoded.length > TEXT_LIMIT ? decoded.slice(0, TEXT_LIMIT) : decoded;
}

function toolCall(bytes: Uint8Array | undefined): AntigravityToolCall | null {
  if (!bytes) return null;
  const name = text(bytes, 2);
  if (!name) return null;
  // Workflow children return their full answer through `finish(result=...)`;
  // keep the full decoded payload (still bounded by MAX_PAYLOAD_BYTES per step)
  // so answers over TEXT_LIMIT stay valid JSON for transcript rendering.
  const rawArgs = name === "finish" ? sub(bytes, 3) : undefined;
  return { id: text(bytes, 1), name, args: rawArgs ? decoder.decode(rawArgs) : text(bytes, 3) };
}

/** A message from another conversation: a subagent's result, or a subagent's first step. */
const STEP_TYPE_MESSAGE = 101;
const RESULT_HEADER = /^Created At: [^\n]*\nCompleted At: [^\n]*\n/;

function stepTime(payload: Uint8Array): number | null {
  const seconds = varintAt(sub(payload, 5, 6), 1);
  return seconds && seconds > 0 ? seconds * 1000 : null;
}

/**
 * A refused call's `error_details` (1.5.20): "permission check failed for
 * … : user denied permission to run command". Matched on the words, not on a
 * field number, so a renumbered field still reads.
 */
const REFUSAL = /\bdenied permission\b/i;

export function parseAntigravityStep(
  idx: number,
  type: number,
  payload: Uint8Array | null,
  status: unknown = 3,
  errorDetails: Uint8Array | null = null,
): AntigravityStep {
  if (!payload) return { kind: "other", idx, type };
  if (type === 14) {
    const body = text(payload, 19, 2);
    return body ? { kind: "user", idx, text: body } : { kind: "other", idx, type };
  }
  if (type === 15) {
    const reply = sub(payload, 20);
    const toolCalls = all(reply, 7).map(toolCall).filter((call): call is AntigravityToolCall => call !== null);
    return {
      kind: "reply",
      idx,
      text: text(reply, 1),
      thinking: text(reply, 3),
      toolCalls,
      atMs: stepTime(payload),
      status: stepStatus(status),
    };
  }
  if (type === 17) return { kind: "error", idx, text: decoder.decode(payload).slice(0, 4_000) };
  if (type === STEP_TYPE_MESSAGE) {
    const message = sub(payload, 114);
    if (!message) return { kind: "other", idx, type };
    const senderId = text(message, 4, 3) || null;
    return {
      kind: "message",
      idx,
      senderId,
      title: text(message, 2, 1),
      content: text(message, 2, 10, 1) || text(message, 4, 4),
    };
  }
  const call = toolCall(sub(payload, 5, 4));
  if (call) {
    // A denied or unanswered call has no result.
    const resultText = text(payload, 140, 2, 1).replace(RESULT_HEADER, "");
    const refused = errorDetails !== null && REFUSAL.test(decoder.decode(errorDetails));
    return {
      kind: "tool",
      idx,
      toolCall: call,
      text: resultText,
      atMs: stepTime(payload),
      status: stepStatus(status),
      ...(refused ? { refused: true as const } : {}),
    };
  }
  return { kind: "other", idx, type };
}

// ── reading ────────────────────────────────────────────────────────────────

type StepRow = { idx?: unknown; type?: unknown; status?: unknown; payload?: unknown; error?: unknown };

function stepFromRow(row: StepRow): AntigravityStep[] {
  if (typeof row.idx !== "number" || typeof row.type !== "number") return [];
  return [parseAntigravityStep(
    row.idx,
    row.type,
    row.payload instanceof Uint8Array ? row.payload : null,
    row.status,
    row.error instanceof Uint8Array ? row.error : null,
  )];
}

/** One step's `error_details` is read up to this many bytes; the refusal is in its first line. */
const MAX_ERROR_BYTES = 4 * 1024;

/** Log files and error codes already warned about, so a poll of a locked log warns once. */
const warnedUnreadable = new Set<string>();
const WARNED_UNREADABLE_LIMIT = 200;

/**
 * A log that exists but cannot be read (locked, corrupt, no permission) reads
 * as empty to the caller; the machine log says why. A missing log is normal.
 */
function warnUnreadable(file: string, error: unknown): void {
  const record = error && typeof error === "object" ? error as { code?: unknown; errcode?: unknown } : null;
  if (record?.code === "ENOENT") return;
  const code = String(record?.errcode ?? record?.code ?? "unknown");
  const key = `${code} ${file}`;
  if (warnedUnreadable.has(key)) return;
  if (warnedUnreadable.size >= WARNED_UNREADABLE_LIMIT) warnedUnreadable.clear();
  warnedUnreadable.add(key);
  getMachineMainLogger().warn("agent_chat.antigravity_log_unreadable", {
    file,
    code,
    error: error instanceof Error ? error.message : String(error),
  });
}

function withLog<T>(file: string, read: (db: DatabaseSyncType) => T): T | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    warnUnreadable(file, error);
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(file, { leaveNoFiles: true });
    db.exec("PRAGMA busy_timeout = 50");
    return hasTable(db, "steps") ? read(db) : undefined;
  } catch (error) {
    warnUnreadable(file, error);
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

/** Only for explicit recovery. Read one complete prompt or answer, never tool
 * arguments, reasoning or arbitrary caller-supplied text. Keep live reads capped. */
export function readOriginalAntigravityMessage(
  file: string, idx: number, role: "user_message" | "text",
): { imported: string; full: string } | "oversize" | null {
  return withLog(file, (db) => {
    const row = db.prepare(
      "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= 1048576 THEN step_payload END AS payload FROM steps WHERE idx = ? AND step_type = ?",
    ).get<{ size: number; payload: unknown }>(idx, role === "user_message" ? 14 : 15);
    if (row && row.size > 1048576) return "oversize" as const;
    if (!(row?.payload instanceof Uint8Array)) return null;
    const path = role === "user_message" ? [19, 2] : [20, 1];
    // Reproduce the capped import, but never treat a partial protobuf as the original.
    const imported = text(row.payload.subarray(0, MAX_PAYLOAD_BYTES), ...path);
    let value: Uint8Array = row.payload;
    for (const number of path) {
      const matches = fields(value, true).filter(([field]) => field === number);
      const next = matches[0]?.[1];
      if (matches.length !== 1 || !(next instanceof Uint8Array)) return null;
      value = next;
    }
    return { imported, full: new TextDecoder("utf-8", { fatal: true }).decode(value) };
  }) ?? null;
}

/** The log's last step index, -1 for an empty log, `undefined` when unreadable. */
export function antigravityLastStepIndex(file: string): number | undefined {
  return withLog(file, (db) => {
    const index = db.prepare("SELECT max(idx) AS idx FROM steps").get<{ idx?: unknown }>()?.idx;
    return typeof index === "number" ? index : -1;
  });
}

/** Steps after `afterIdx`, oldest first, at most `limit`. */
export function readAntigravitySteps(file: string, afterIdx: number, limit = 200): AntigravityStep[] | undefined {
  return withLog(file, (db) => {
    // `error_details` says whether a failed call was refused; a log without the column reads without it.
    const hasErrorDetails = db
      .prepare("SELECT 1 AS present FROM pragma_table_info('steps') WHERE name = 'error_details'")
      .get() !== undefined;
    const error = hasErrorDetails ? `substr(error_details, 1, ${MAX_ERROR_BYTES})` : "NULL";
    return db
      .prepare(
        `SELECT idx, step_type AS type, status, substr(step_payload, 1, ?) AS payload, ${error} AS error FROM steps WHERE idx > ? ORDER BY idx LIMIT ?`,
      )
      .all<StepRow>(MAX_PAYLOAD_BYTES, afterIdx, limit)
      .flatMap(stepFromRow);
  });
}

/** The newest `limit` steps, oldest first. */
export function readAntigravityTail(file: string, limit = ANTIGRAVITY_RUN_STATE_STEPS): AntigravityStep[] | undefined {
  return readAntigravityStepsBefore(file, null, limit)?.rows.map((row) => row.step).reverse();
}

/** Whether a conversation's run goes on or has stopped, from the newest steps of its log. */
export type AntigravityRunState = {
  state: "working" | "waiting";
  /** The newest step's own time; null when none of the steps read carries one. */
  atMs: number | null;
  /** The same without the steps that only wait (`swarm_wait`): when it last did something. */
  workedAtMs: number | null;
  /** It is inside a tool call: no new step comes until that call ends. */
  toolRunning?: true;
};

/** The newest steps that say whether a run stopped. */
export const ANTIGRAVITY_RUN_STATE_STEPS = 6;
/** agy's last word on a run it gave up. Its other error steps are tries it repeats by itself. */
const RUN_ENDED_ERROR = /Agent execution terminated/;

/** The step's own time; null for the kinds that carry none. */
export function antigravityStepAtMs(step: AntigravityStep): number | null {
  return "atMs" in step ? step.atMs : null;
}

/** Null when the log cannot be read or is empty. */
export function readAntigravityRunState(file: string): AntigravityRunState | null {
  return antigravityRunStateOf(readAntigravityTail(file) ?? []);
}

/** The same, from the log's newest steps (`ANTIGRAVITY_RUN_STATE_STEPS`), oldest first. */
export function antigravityRunStateOf(steps: readonly AntigravityStep[]): AntigravityRunState | null {
  if (!steps.length) return null;
  const newestAt = (of: readonly AntigravityStep[]) => of.reduce<number | null>((newest, step) => {
    const at = antigravityStepAtMs(step);
    return at != null && (newest == null || at > newest) ? at : newest;
  }, null);
  const times = {
    atMs: newestAt(steps),
    workedAtMs: newestAt(steps.filter((step) => step.kind !== "tool" || step.toolCall.name !== "swarm_wait")),
  };
  const newest = steps.at(-1)!;
  if (newest.kind === "reply") {
    const closed = newest.status === "done" && !newest.toolCalls.length && Boolean(newest.text.trim());
    return { state: closed ? "waiting" : "working", ...times };
  }
  if (newest.kind === "tool") {
    // The results of the turn's last tool batch: a turn that parked in
    // `swarm_wait` waits; a tool left running in the background does not hold it.
    let parked = false;
    let toolRunning = false;
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i]!;
      if (step.kind !== "tool") break;
      if (step.toolCall.name === "swarm_wait" && (step.status === "done" || step.status === "running")) parked = true;
      if (step.status === "running") toolRunning = true;
    }
    if (parked) return { state: "waiting", ...times };
    return { state: "working", ...times, ...(toolRunning ? { toolRunning } : {}) };
  }
  if (newest.kind === "error" && RUN_ENDED_ERROR.test(newest.text)) return { state: "waiting", ...times };
  return { state: "working", ...times };
}

// No word boundary before it: the length byte in front can read as a letter.
const RETRY_ERROR = /API error \(attempt (\d+)\): ([^\n]*)/;
const RETRY_LOOKBACK_STEPS = 12;

/**
 * The retry agy is in the middle of, and the failed try's step, or null. Each failed try is an error step
 * ("API error (attempt 1): request failed: stream idle timeout (5m0s)…", seen
 * 1.5.32) in this conversation's own log, so it is never another chat's. Only
 * a try with nothing finished after it counts: an answer or a tool ends it, a
 * user message starts a request of its own, and any other error ("Agent
 * execution terminated…") is agy giving up.
 */
export function readAntigravityRetry(file: string): { idx: number; retry: AgentChatProviderRetry } | null {
  const steps = readAntigravityTail(file, RETRY_LOOKBACK_STEPS) ?? [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.kind === "error") {
      const match = RETRY_ERROR.exec(step.text);
      if (!match) return null;
      return { idx: step.idx, retry: { attempt: Number(match[1]), cause: /\bidle timeout\b/i.test(match[2]!) ? "silent" : "error" } };
    }
    // The next try, with nothing said yet. Once it has words, the model answers again.
    if (step.kind === "reply" && step.status === "running" && !step.text.trim() && !step.thinking.trim()) continue;
    if (step.kind === "message" || step.kind === "other") continue;
    return null;
  }
  return null;
}

/**
 * Steps before `beforeIdx` (all steps when null), newest first, at most
 * `limit`, each payload read up to 256 KiB. Paging backwards through a
 * whole conversation (the importer's preview and copy).
 */
export function readAntigravityStepsBefore(
  file: string,
  beforeIdx: number | null,
  limit: number,
  /** Stop once this many payload bytes are held (the step that crosses it is kept). */
  maxBytes = Number.POSITIVE_INFINITY,
): { rows: Array<{ step: AntigravityStep; bytes: number; clipped: boolean }>; more: boolean } | undefined {
  return withLog(file, (db) => {
    const rows: Array<{ step: AntigravityStep; bytes: number; clipped: boolean }> = [];
    let held = 0;
    let seen = 0;
    // Row by row, so a batch of large payloads is never all in memory at once.
    for (const raw of db
      .prepare(
        "SELECT idx, step_type AS type, status, substr(step_payload, 1, ?) AS payload, length(step_payload) AS full FROM steps WHERE idx < ? ORDER BY idx DESC LIMIT ?",
      )
      .iterate(MAX_PAYLOAD_BYTES, beforeIdx ?? Number.MAX_SAFE_INTEGER, limit)) {
      seen += 1;
      const row = raw as StepRow & { full?: unknown };
      if (typeof row.idx !== "number" || typeof row.type !== "number") continue;
      const payload = row.payload instanceof Uint8Array ? row.payload : null;
      const bytes = payload?.byteLength ?? 0;
      const step = parseAntigravityStep(row.idx, row.type, payload, row.status);
      // `clipped`: the payload was longer than what was read, or a text was
      // cut at the text limit.
      const clipped = (typeof row.full === "number" && row.full > bytes) || stepTextCut(step);
      rows.push({ step, bytes, clipped });
      held += bytes;
      if (held >= maxBytes) return { rows, more: true };
    }
    return { rows, more: seen >= limit };
  });
}

/** Steps one page of `readAntigravityStepsBeforeAsync` reads. */
const ASYNC_PAGE_STEPS = 200;
/** Payload bytes one page of `readAntigravityStepsBeforeAsync` holds. */
const ASYNC_PAGE_BYTES = 512 * 1024;

/**
 * `readAntigravityStepsBefore` in pages, giving the event loop back between
 * them. `node:sqlite` reads synchronously, so one read of a few megabytes
 * would hold the process for its whole length; a page holds it for at most
 * about `ASYNC_PAGE_BYTES`. Steps agy writes meanwhile come after the first
 * page and are not read. Stops early, with what it has, when `signal` aborts.
 */
export async function readAntigravityStepsBeforeAsync(
  file: string,
  beforeIdx: number | null,
  limit: number,
  maxBytes = Number.POSITIVE_INFINITY,
  signal?: AbortSignal,
): Promise<{ rows: Array<{ step: AntigravityStep; bytes: number; clipped: boolean }>; more: boolean } | undefined> {
  const rows: Array<{ step: AntigravityStep; bytes: number; clipped: boolean }> = [];
  let held = 0;
  let cursor = beforeIdx;
  for (;;) {
    const page = readAntigravityStepsBefore(
      file,
      cursor,
      Math.min(ASYNC_PAGE_STEPS, limit - rows.length),
      Math.min(ASYNC_PAGE_BYTES, maxBytes - held),
    );
    if (!page) return rows.length ? { rows, more: true } : undefined;
    for (const entry of page.rows) {
      rows.push(entry);
      held += entry.bytes;
    }
    const last = page.rows[page.rows.length - 1];
    if (!page.more || !last) return { rows, more: page.more };
    if (held >= maxBytes || rows.length >= limit) return { rows, more: true };
    cursor = last.step.idx;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (signal?.aborted) return { rows, more: true };
  }
}

/** Whether a step's text reached the text limit, so its end was cut. */
function stepTextCut(step: AntigravityStep): boolean {
  switch (step.kind) {
    case "user": return step.text.length >= TEXT_LIMIT;
    case "reply": return step.text.length >= TEXT_LIMIT || step.thinking.length >= TEXT_LIMIT;
    case "message": return step.content.length >= TEXT_LIMIT;
    default: return false;
  }
}

/** Conversation ids a launch step's result names (`"conversationId": "<id>"`). */
export function antigravityLaunchedConversationIds(resultText: string): string[] {
  const ids = new Set<string>();
  for (const match of resultText.matchAll(/"conversationId"\s*:\s*"([\w-]{8,64})"/g)) ids.add(match[1]!);
  return [...ids];
}

// ── whole conversations (the importer) ───────────────────────────────────────

const META_SEARCH_DEPTH = 8;
const SYSTEM_PROMPT_KEY = "acp_system_prompt";

export type AntigravityConversationMeta = {
  /** The folder the conversation ran in; null when agy recorded none. */
  workspace: string | null;
  createdAtMs: number | null;
  /** The system prompt an ACP client opened it with (ADE's guidance, for an ADE chat). */
  systemPrompt: string | null;
  /** True for a subagent's conversation: it opens with its parent's message. */
  isSubagent: boolean;
  /**
   * The conversation that started this one: agy's own parent fields, else the
   * sender of its opening message. Null when agy recorded only that it is a
   * subagent (a hidden conversation, or a bare `source_metadata` id).
   */
  parentConversationId: string | null;
  /** What a subagent's parent asked it, from the opening message; null for any other conversation. */
  openingMessage: string | null;
};

/** The local path of agy's `file://` workspace URL. */
export function antigravityWorkspacePath(url: string): string | null {
  if (!url.startsWith("file://")) return null;
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

/** The text of the first `{1: key, 2: text}` entry under `bytes`, searched depth-first. */
function keyedText(bytes: Uint8Array, key: string, depth: number): string | null {
  if (depth <= 0) return null;
  const entries = safeFields(bytes);
  if (text(bytes, 1) === key) {
    const value = text(bytes, 2);
    if (value) return value;
  }
  for (const [, value] of entries) {
    if (!isBytes(value) || value.length < key.length) continue;
    const found = keyedText(value, key, depth - 1);
    if (found) return found;
  }
  return null;
}

export function readAntigravityConversationMeta(file: string): AntigravityConversationMeta | undefined {
  return withLog(file, antigravityMetaFromDb);
}

/** The same, from a log the caller already opened. */
export function antigravityMetaFromDb(db: DatabaseSyncType): AntigravityConversationMeta {
  const first = db
    .prepare(
      `SELECT step_type AS type, CASE WHEN step_type = ${STEP_TYPE_MESSAGE} THEN substr(step_payload, 1, ?) END AS payload FROM steps ORDER BY idx LIMIT 1`,
    )
    .get<{ type?: unknown; payload?: unknown }>(MAX_PAYLOAD_BYTES);
  const isSubagentStep = first?.type === STEP_TYPE_MESSAGE;
  const opening = isSubagentStep && first?.payload instanceof Uint8Array
    ? parseAntigravityStep(0, STEP_TYPE_MESSAGE, first.payload)
    : null;
  const sender = opening?.kind === "message" ? opening.senderId : null;
  const senderId = sender && isAgentConversationId(sender) ? sender : null;
  const openingMessage = opening?.kind === "message" ? opening.content || opening.title || null : null;
  if (!hasTable(db, "trajectory_metadata_blob")) {
    return {
      workspace: null,
      createdAtMs: null,
      systemPrompt: null,
      isSubagent: isSubagentStep,
      parentConversationId: senderId,
      openingMessage,
    };
  }
  const row = db
    .prepare("SELECT substr(data, 1, ?) AS data FROM trajectory_metadata_blob LIMIT 1")
    .get<{ data?: unknown }>(MAX_PAYLOAD_BYTES);
  const blob = row?.data instanceof Uint8Array ? row.data : undefined;
  const seconds = varintAt(sub(blob, 2), 1);
  // Workflow agents (`run_workflow`) open with a user step (14) rather than
  // a parent message (101); agy links them via `source_metadata` (12: tool
  // parent conversation 12.1.1, direct conversation_id 12.4, or
  // hide_from_conversation_list 12.3 = 1) and, since 1.5.22,
  // `parent_conversation_id` (5). Top-level conversations set none of those.
  const hasParentLink = Boolean(
    text(blob, 5)
    || text(blob, 12, 1, 1)
    || text(blob, 12, 4)
    || varintAt(sub(blob, 12), 3) === 1,
  );
  return {
    workspace: antigravityWorkspacePath(text(blob, 1, 1)) ?? antigravityWorkspacePath(text(blob, 7)),
    createdAtMs: seconds && seconds > 0 ? seconds * 1000 : null,
    systemPrompt: blob ? keyedText(blob, SYSTEM_PROMPT_KEY, META_SEARCH_DEPTH) : null,
    isSubagent: isSubagentStep || hasParentLink,
    parentConversationId: text(blob, 5) || text(blob, 12, 1, 1) || senderId,
    openingMessage,
  };
}

/**
 * The agent's last reply text in a conversation: the newest reply step with
 * text after the newest user message, null when that message has none yet
 * (or the log cannot be read). A reply step with only tool calls is skipped.
 */
export function readAntigravityLastReply(file: string): string | null {
  return withLog(file, (db) => {
    for (const raw of db
      .prepare(
        "SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx DESC LIMIT 40",
      )
      .iterate(WINDOW_PAYLOAD_BYTES)) {
      const row = raw as { idx?: unknown; type?: unknown; payload?: unknown };
      if (typeof row.idx !== "number" || typeof row.type !== "number") continue;
      const step = parseAntigravityStep(row.idx, row.type, row.payload instanceof Uint8Array ? row.payload : null);
      if (step.kind === "user") return null;
      if (step.kind === "reply" && step.text.trim()) return step.text;
    }
    return null;
  }) ?? null;
}

/**
 * The conversation an agy TUI started in `cwd` since `sinceMs`: the one log
 * written since then whose workspace is that folder, with no ACP system
 * prompt (a DAEX chat's) and not a subagent's. Null when there is none or
 * more than one: two TUIs in one folder are no proof of either.
 */
export function findAntigravityTerminalConversation(args: {
  cwd: string;
  sinceMs: number;
  cliDir?: string;
}): string | null {
  const dir = antigravityConversationsDir(args.cliDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const key = (value: string) => pathKey(path.resolve(value));
  const cwd = key(args.cwd);
  const found: string[] = [];
  for (const name of names) {
    const match = /^([\w-]+)\.db$/u.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    let mtimeMs = 0;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue;
      mtimeMs = stat.mtimeMs;
      // While agy has the log open, its newest steps are in the WAL.
      mtimeMs = Math.max(mtimeMs, fs.statSync(`${file}-wal`).mtimeMs);
    } catch {
      // No WAL: the file's own time stands.
    }
    if (mtimeMs < args.sinceMs) continue;
    const meta = readAntigravityConversationMeta(file);
    if (!meta || meta.isSubagent || meta.systemPrompt || !meta.workspace) continue;
    if (meta.createdAtMs != null && meta.createdAtMs < args.sinceMs - 5_000) continue;
    if (key(meta.workspace) !== cwd) continue;
    found.push(match[1]!);
    if (found.length > 1) return null;
  }
  return found[0] ?? null;
}

export type AntigravityMessageWindow = {
  /** The user's messages in the whole conversation. */
  userMessageCount: number;
  /** The first messages and replies, oldest first. */
  head: Array<Extract<AntigravityStep, { kind: "user" | "reply" }>>;
  /** The last messages and replies, oldest first. */
  tail: Array<Extract<AntigravityStep, { kind: "user" | "reply" }>>;
};

const WINDOW_PAYLOAD_BYTES = 64 * 1024;

const WINDOW_HEAD_STEPS = 20;
const WINDOW_TAIL_STEPS = 40;

/** The user's messages and the agent's replies at both ends of a conversation, bounded. */
export function antigravityWindowFromDb(db: DatabaseSyncType): AntigravityMessageWindow {
  const messages = (order: "ASC" | "DESC", limit: number) => db
    .prepare(
      `SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx ${order} LIMIT ?`,
    )
    .all<{ idx?: unknown; type?: unknown; payload?: unknown }>(WINDOW_PAYLOAD_BYTES, limit)
    .flatMap((row) => {
      if (typeof row.idx !== "number" || typeof row.type !== "number") return [];
      const step = parseAntigravityStep(row.idx, row.type, row.payload instanceof Uint8Array ? row.payload : null);
      return step.kind === "user" || step.kind === "reply" ? [step] : [];
    });
  const count = db.prepare("SELECT count(*) AS count FROM steps WHERE step_type = 14").get<{ count?: unknown }>()?.count;
  return {
    userMessageCount: typeof count === "number" ? count : 0,
    head: messages("ASC", WINDOW_HEAD_STEPS),
    tail: messages("DESC", WINDOW_TAIL_STEPS).reverse(),
  };
}

/** The model id sits in the first KB of a `gen_metadata` row; a whole row can pass 1 MB. */
const GEN_METADATA_BYTES = 4096;

/**
 * The model of the last answer (`gen_metadata.data` 3.28). agy records a full
 * id (`gemini-4-neon-high`): the model DAEX lists plus the thinking level.
 */
export function antigravityLaunchFromDb(db: DatabaseSyncType): { model: string; reasoningEffort?: string } | null {
  if (!hasTable(db, "gen_metadata")) return null;
  const row = db
    .prepare("SELECT substr(data, 1, ?) AS data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
    .get<{ data?: unknown }>(GEN_METADATA_BYTES);
  const fullId = text(row?.data instanceof Uint8Array ? row.data : undefined, 3, 28).trim();
  if (!/^[\w.-]+$/u.test(fullId)) return null;
  const [, model, reasoningEffort] = /^(.+)-(minimal|low|medium|high|xhigh|max)$/u.exec(fullId) ?? [];
  return model && reasoningEffort ? { model, reasoningEffort } : { model: fullId };
}
