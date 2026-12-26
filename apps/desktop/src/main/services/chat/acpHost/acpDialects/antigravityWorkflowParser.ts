/**
 * Read-only protobuf and SQLite parser for Antigravity dynamic workflows
 * (`run_workflow`, `CortexStepGeneric` `step_type = 132`).
 *
 * Kept separate from `antigravityWorkflowWork.ts` (stateful tracking and event
 * projection) so parsing logic stays pure, bounded, and directly testable.
 */

import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import { AGENT_CHAT_WORKFLOW_TEXT_MAX_CHARS } from "../../../../../shared/types/chat";
import { hasTable, openReadOnlyDatabase } from "../../../projects/readOnlySqlite";
import type { AntigravityStepStatus } from "./antigravitySessionLog";

export const MAX_WORKFLOW_PAYLOAD_BYTES = 1024 * 1024;
export const MAX_CHILD_PAYLOAD_BYTES = 256 * 1024;
export const MAX_ERROR_BYTES = 4 * 1024;
export const MAX_PHASES = 50;
export const MAX_AGENTS = 300;
export const STEP_TYPE_USER = 14;
export const STEP_TYPE_REPLY = 15;
export const STEP_TYPE_ERROR = 17;
export const STEP_TYPE_GENERIC = 132;

const TEXT_CLIP = AGENT_CHAT_WORKFLOW_TEXT_MAX_CHARS - 1;
const SUMMARY_LIMIT = 8_000;
const RESULT_HEADER = /^Created At: [^\n]*\nCompleted At: [^\n]*\n/;
const utf8Decoder = new TextDecoder("utf-8");

// ── minimal bounded protobuf reader ──────────────────────────────────────────

type Field = readonly [number, Uint8Array | number];

function parseFields(bytes: Uint8Array | undefined): Field[] {
  if (!bytes || bytes.length === 0) return [];
  const out: Field[] = [];
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("truncated");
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
      if (wire === 0) out.push([field, varint()]);
      else if (wire === 1) offset += 8;
      else if (wire === 5) offset += 4;
      else if (wire === 2) {
        const length = varint();
        out.push([field, bytes.subarray(offset, Math.min(bytes.length, offset + length))]);
        offset += length;
      } else {
        throw new Error("wire");
      }
    }
  } catch {
    // Truncated or unreadable tail: keep everything parsed before it.
  }
  return out;
}

function isBytes(value: Uint8Array | number): value is Uint8Array {
  return typeof value !== "number";
}

export function sub(bytes: Uint8Array | undefined, ...fieldPath: number[]): Uint8Array | undefined {
  let current = bytes;
  for (const number of fieldPath) {
    const entry = parseFields(current).find(([field]) => field === number)?.[1];
    current = entry !== undefined && isBytes(entry) ? entry : undefined;
    if (!current) return undefined;
  }
  return current;
}

export function allBytes(bytes: Uint8Array | undefined, fieldNumber: number): Uint8Array[] {
  return parseFields(bytes).flatMap(([field, value]) => (field === fieldNumber && isBytes(value) ? [value] : []));
}

export function varintAt(bytes: Uint8Array | undefined, fieldNumber: number): number | null {
  const entry = parseFields(bytes).find(([field]) => field === fieldNumber)?.[1];
  return typeof entry === "number" && Number.isFinite(entry) ? entry : null;
}

export function decodeText(bytes: Uint8Array | undefined, maxChars = 32_000): string {
  if (!bytes || bytes.length === 0) return "";
  const decoded = utf8Decoder.decode(bytes);
  return decoded.length > maxChars ? decoded.slice(0, maxChars) : decoded;
}

export function textAt(bytes: Uint8Array | undefined, ...fieldPath: number[]): string {
  return decodeText(sub(bytes, ...fieldPath));
}

// ── shared helpers ───────────────────────────────────────────────────────────

export function stepStatus(value: unknown): AntigravityStepStatus {
  switch (value) {
    case 3:
    case 5:
      return "done";
    case 6:
    case 12:
      return "cancelled";
    case 7:
      return "failed";
    case 9:
      return "waiting";
    default:
      return "running";
  }
}

export function clipWorkflowText(value: string | null | undefined, limit = TEXT_CLIP): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

export function clipSummary(value: string, limit = SUMMARY_LIMIT): string {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

export function cleanErrorText(raw: Uint8Array | string | null | undefined): string {
  if (!raw) return "";
  const text = typeof raw === "string" ? raw : decodeText(raw, MAX_ERROR_BYTES);
  return text.replace(/[\p{Cc}\uFFFD]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function logSignature(file: string | null): string {
  if (!file) return "";
  const part = (target: string) => {
    try {
      const stat = fs.statSync(target);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return "-";
    }
  };
  return `${part(file)}|${part(`${file}-wal`)}`;
}

export function withReadOnlyStepsDb<T>(file: string | null, read: (db: DatabaseSyncType, errorCol: string) => T): T | undefined {
  if (!file) return undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return undefined;
  } catch {
    return undefined;
  }
  let db: DatabaseSyncType | null = null;
  try {
    db = openReadOnlyDatabase(file, { leaveNoFiles: true });
    db.exec("PRAGMA busy_timeout = 50");
    if (!hasTable(db, "steps")) return undefined;
    const hasErrorDetails = db
      .prepare("SELECT 1 AS present FROM pragma_table_info('steps') WHERE name = 'error_details'")
      .get() !== undefined;
    const errorCol = hasErrorDetails ? `substr(error_details, 1, ${MAX_ERROR_BYTES})` : "NULL";
    return read(db, errorCol);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

export function stepTimestampMs(payload: Uint8Array, ...metaFields: number[]): number | null {
  const meta = sub(payload, 5);
  if (!meta) return null;
  for (const field of metaFields) {
    const seconds = varintAt(sub(meta, field), 1);
    if (seconds && seconds > 0) return seconds * 1000;
  }
  return null;
}

export function formatFinishValue(rawArgs: string): string | null {
  const parsed = parseJsonObject(rawArgs);
  const value = "result" in parsed ? parsed.result : parsed;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object") {
    try {
      const json = JSON.stringify(value);
      return json && json !== "{}" ? json : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function readStepUsageTokens(payload: Uint8Array): number {
  const usage = sub(payload, 5, 9);
  if (!usage) return 0;
  const input = varintAt(usage, 2) ?? 0;
  const output = varintAt(usage, 3) ?? 0;
  const cacheWrite = varintAt(usage, 4) ?? 0;
  const cacheRead = varintAt(usage, 5) ?? 0;
  const total = input + output + cacheWrite + cacheRead;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

// ── parsing `run_workflow` steps & structured logs ───────────────────────────

export type WorkflowStatus = "running" | "completed" | "failed" | "stopped";

export type ParsedWorkflowAgentRef = {
  conversationId: string;
  name: string;
  agentType?: string;
  phaseTitle?: string;
  statusHint?: WorkflowStatus;
  resultPreview?: string;
};

export type ParsedAntigravityWorkflowStep = {
  idx: number;
  callId: string;
  name: string;
  status: WorkflowStatus;
  phases: string[];
  agents: ParsedWorkflowAgentRef[];
  logs: string[];
  outputPreview?: string;
  errorText?: string;
  startedAtMs: number | null;
  completedAtMs: number | null;
};

const SUBTITLE_STATUS_TOKENS = new Map<string, WorkflowStatus>([
  ["running", "running"],
  ["active", "running"],
  ["in progress", "running"],
  ["done", "completed"],
  ["completed", "completed"],
  ["complete", "completed"],
  ["finished", "completed"],
  ["failed", "failed"],
  ["error", "failed"],
  ["cancelled", "stopped"],
  ["canceled", "stopped"],
  ["stopped", "stopped"],
]);

function parseAgentSubtitle(subtitle: string): {
  agentType?: string;
  statusHint?: WorkflowStatus;
} {
  const parts = subtitle.split(/\s*·\s*/).map((part) => part.trim()).filter(Boolean);
  let agentType: string | undefined;
  let statusHint: WorkflowStatus | undefined;
  for (const part of parts) {
    const matchedStatus = SUBTITLE_STATUS_TOKENS.get(part.toLowerCase());
    if (matchedStatus) {
      statusHint = matchedStatus;
      continue;
    }
    if (/^(?:turn\s+\d+|\d+(?:\.\d+)?[km]?\s*tok(?:ens?)?|\d+(?:\.\d+)?[ms])$/i.test(part)) {
      continue;
    }
    if (!agentType) agentType = part;
  }
  return { ...(agentType ? { agentType } : {}), ...(statusHint ? { statusHint } : {}) };
}

/**
 * Parses agy's structured workflow log lines (`Logs:` section in `140.2.1` or
 * `101` background task notification):
 * - `- [phase] <Title>`
 * - `- [agent:<type>] <Role>: <status> (<uuid>): <result>`
 * - `- <plain log line>`
 */
export function parseWorkflowLogLines(text: string): {
  phases: string[];
  agents: Map<string, ParsedWorkflowAgentRef>;
  logs: string[];
  outputPreview?: string;
} {
  const phases: string[] = [];
  const seenPhases = new Set<string>();
  const agents = new Map<string, ParsedWorkflowAgentRef>();
  const logs: string[] = [];
  let currentPhase: string | undefined;

  let outputPreview: string | undefined;
  const outputMarker = /\r?\nOutput:\r?\n([\s\S]*)$/.exec(text);
  const body = outputMarker ? text.slice(0, outputMarker.index) : text;
  if (outputMarker?.[1]?.trim()) {
    const firstLine = outputMarker[1].trim().split(/\r?\n/)[0]?.trim();
    if (firstLine) outputPreview = firstLine;
  }

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ")) continue;
    const line = trimmed.slice(2).trim();
    if (!line) continue;

    const phaseMatch = /^\[phase\]\s+(.+)$/i.exec(line);
    if (phaseMatch) {
      const title = phaseMatch[1]!.trim();
      if (title) {
        currentPhase = title;
        if (!seenPhases.has(title) && phases.length < MAX_PHASES) {
          seenPhases.add(title);
          phases.push(title);
        }
      }
      continue;
    }

    const agentMatch = /^\[agent:([^\]]+)\]\s+(.+?):\s+(done|completed|running|failed|error|cancelled|canceled|stopped)\s+\(([\w-]{8,64})\)(?::\s*(.*))?$/i.exec(line);
    if (agentMatch) {
      const agentType = agentMatch[1]!.trim();
      const name = agentMatch[2]!.trim();
      const statusHint = SUBTITLE_STATUS_TOKENS.get(agentMatch[3]!.toLowerCase());
      const conversationId = agentMatch[4]!.trim();
      const rawPreview = agentMatch[5]?.trim();
      const unquotedPreview = rawPreview && rawPreview.startsWith("\"") && rawPreview.endsWith("\"") && rawPreview.length >= 2
        ? rawPreview.slice(1, -1)
        : rawPreview;
      agents.set(conversationId, {
        conversationId,
        name: name || "Workflow agent",
        ...(agentType ? { agentType } : {}),
        ...(currentPhase ? { phaseTitle: currentPhase } : {}),
        ...(statusHint ? { statusHint } : {}),
        ...(unquotedPreview ? { resultPreview: unquotedPreview } : {}),
      });
      continue;
    }

    logs.push(line);
  }

  return { phases, agents, logs, ...(outputPreview ? { outputPreview } : {}) };
}

function readWorkflowName(args: Record<string, unknown>, genericArgs: Map<string, string>, titleParts: readonly string[]): string {
  const description = (typeof args.Description === "string" ? args.Description : genericArgs.get("Description") ?? "").trim();
  if (description) return description;
  const scriptPath = (typeof args.ScriptPath === "string" ? args.ScriptPath : genericArgs.get("ScriptPath") ?? "").trim();
  if (scriptPath) {
    const base = path.basename(scriptPath, path.extname(scriptPath)).trim();
    if (base) return base;
  }
  const firstTitle = titleParts[0]?.trim();
  if (firstTitle) {
    const stripped = firstTitle.replace(/\s+workflow$/i, "").trim();
    if (stripped) return stripped;
  }
  return "Dynamic workflow";
}

function resolveWorkflowStatus(
  stepState: AntigravityStepStatus,
  titlePrefix: string,
  resultText: string,
): WorkflowStatus {
  const prefix = titlePrefix.trim().toLowerCase();
  if (stepState === "failed" || prefix === "failed") return "failed";
  if (stepState === "cancelled" || prefix === "cancelled" || prefix === "canceled" || prefix === "stopped") return "stopped";
  if (stepState === "running" || stepState === "waiting" || prefix === "running") return "running";
  // A background workflow's tool call initially returns "Tool is running as a
  // background task..." before its step is updated with the final result.
  if (resultText.startsWith("Tool is running as a background task") && prefix !== "ran") return "running";
  return "completed";
}

/**
 * Parses one `run_workflow` step payload (`CortexStepGeneric`, `step_type = 132`)
 * into phases, agents, logs, and status.
 */
export function parseAntigravityWorkflowStep(
  idx: number,
  payload: Uint8Array | null,
  rawStatus: unknown,
  errorDetails: Uint8Array | null = null,
): ParsedAntigravityWorkflowStep | null {
  if (!payload) return null;
  const callBytes = sub(payload, 5, 4);
  if (!callBytes || textAt(callBytes, 2) !== "run_workflow") return null;

  const callId = textAt(callBytes, 1).trim();
  const args = parseJsonObject(textAt(callBytes, 3));
  const generic = sub(payload, 140);
  const genericArgs = new Map<string, string>();
  for (const entry of allBytes(generic, 1)) {
    const key = textAt(entry, 1).trim();
    if (key) genericArgs.set(key, textAt(entry, 2));
  }

  const resultMsg = sub(generic, 2);
  const resultText = textAt(resultMsg, 1).replace(RESULT_HEADER, "");
  const renderInfo = sub(resultMsg, 3);
  const titlePrefix = textAt(renderInfo, 5);
  const titleParts = allBytes(renderInfo, 9).map((part) => textAt(part, 1).trim()).filter(Boolean);

  const phases: string[] = [];
  const seenPhases = new Set<string>();
  const addPhase = (title: string) => {
    const trimmed = title.trim();
    if (!trimmed || seenPhases.has(trimmed) || phases.length >= MAX_PHASES) return;
    seenPhases.add(trimmed);
    phases.push(trimmed);
  };

  const agents: ParsedWorkflowAgentRef[] = [];
  const agentsById = new Map<string, ParsedWorkflowAgentRef>();
  const logs: string[] = [];
  let outputPreview: string | undefined;
  let currentPhase: string | undefined;

  // 1. Primary source: live `StepRenderInfo.content_blocks` (`140.2.3.10`).
  for (const block of allBytes(renderInfo, 10)) {
    const markdown = textAt(block, 1).trim();
    if (markdown) {
      const heading = /^#{1,6}\s+(.+)$/m.exec(markdown);
      if (heading) {
        currentPhase = heading[1]!.trim();
        addPhase(currentPhase);
      }
      continue;
    }

    const agentRef = sub(block, 4);
    if (agentRef) {
      const conversationId = textAt(agentRef, 1).trim();
      if (!conversationId) continue;
      const title = textAt(agentRef, 2).trim() || `Agent #${agents.length + 1}`;
      const subtitle = parseAgentSubtitle(textAt(agentRef, 3));
      const existing = agentsById.get(conversationId);
      if (existing) {
        existing.name = title;
        if (subtitle.agentType) existing.agentType = subtitle.agentType;
        if (subtitle.statusHint) existing.statusHint = subtitle.statusHint;
        if (currentPhase && !existing.phaseTitle) existing.phaseTitle = currentPhase;
      } else if (agents.length < MAX_AGENTS) {
        const ref: ParsedWorkflowAgentRef = {
          conversationId,
          name: title,
          ...(subtitle.agentType ? { agentType: subtitle.agentType } : {}),
          ...(currentPhase ? { phaseTitle: currentPhase } : {}),
          ...(subtitle.statusHint ? { statusHint: subtitle.statusHint } : {}),
        };
        agentsById.set(conversationId, ref);
        agents.push(ref);
      }
      continue;
    }

    const stepBlock = sub(block, 5);
    if (stepBlock) {
      const nestedRender = sub(stepBlock, 1);
      const icon = textAt(nestedRender, 6).trim();
      if (icon === "notes") {
        for (const inner of allBytes(nestedRender, 10)) {
          for (const line of textAt(inner, 1).split(/\r?\n/)) {
            const cleaned = line.trim().replace(/^-\s+/, "").trim();
            if (cleaned) logs.push(cleaned);
          }
        }
      } else if (icon === "terminal" && !outputPreview) {
        for (const inner of allBytes(nestedRender, 10)) {
          const firstLine = textAt(inner, 3, 4).trim().split(/\r?\n/)[0]?.trim();
          if (firstLine) {
            outputPreview = firstLine;
            break;
          }
        }
      }
    }
  }

  // 2. Supplement / fallback from `140.2.1` structured `Logs:` and `Output:`.
  const fromLogs = parseWorkflowLogLines(resultText);
  for (const phase of fromLogs.phases) addPhase(phase);
  for (const [conversationId, fromLog] of fromLogs.agents) {
    const existing = agentsById.get(conversationId);
    if (existing) {
      if (!existing.agentType && fromLog.agentType) existing.agentType = fromLog.agentType;
      if (!existing.phaseTitle && fromLog.phaseTitle) existing.phaseTitle = fromLog.phaseTitle;
      if (fromLog.statusHint) existing.statusHint = fromLog.statusHint;
      if (fromLog.resultPreview) existing.resultPreview = fromLog.resultPreview;
    } else if (agents.length < MAX_AGENTS) {
      agentsById.set(conversationId, fromLog);
      agents.push(fromLog);
    }
  }
  if (!logs.length && fromLogs.logs.length) logs.push(...fromLogs.logs);
  if (!outputPreview && fromLogs.outputPreview) outputPreview = fromLogs.outputPreview;

  // Also grab current phase from title_parts (`· <Phase>`) if no blocks landed yet.
  if (!phases.length) {
    for (const part of titleParts.slice(1)) {
      const cleaned = part.replace(/^·\s*/, "").trim();
      if (cleaned && !/^\d+\/\d+\s+agents?$/i.test(cleaned)) addPhase(cleaned);
    }
  }

  const status = resolveWorkflowStatus(stepStatus(rawStatus), titlePrefix, resultText);
  const errorText = status === "failed"
    ? cleanErrorText(errorDetails) || (resultText.trim() || undefined)
    : undefined;

  return {
    idx,
    callId,
    name: readWorkflowName(args, genericArgs, titleParts),
    status,
    phases,
    agents,
    logs,
    ...(outputPreview ? { outputPreview } : {}),
    ...(errorText ? { errorText } : {}),
    startedAtMs: stepTimestampMs(payload, 32, 6, 1),
    completedAtMs: status === "running" ? null : stepTimestampMs(payload, 8, 7),
  };
}
