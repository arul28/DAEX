/**
 * Muscle memory for computer use: flows an agent finished once, kept so the
 * next run can replay them without asking a model.
 *
 * One small file per flow in `ADE_HOME/cache/cua-muscle-memory/`, named by the
 * surface and a hash of the scope and the goal. The folder is the index: a
 * lookup opens one file, nothing loads at startup, a damaged file costs one
 * flow, and a file's modified time is when the flow last ran.
 *
 * Private to this machine: never a skill, never in a project, never in a
 * prompt. No typed value is stored, and a flow that touches a secret is refused.
 *
 * A replay is: `lookupFlow`, then for each step `matchStep` right before the
 * action, `recordHealedStep` when a model found the renamed target, and
 * `recordReplayOutcome` once at the end.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CUA_SURFACES, type CuaSurface } from "../../../../shared/types/cuaTelemetry";
import type {
  CuaFlow,
  CuaFlowKey,
  CuaFlowStep,
  CuaFlowStepInput,
  CuaGoalTemplateResult,
  CuaLiveElement,
  CuaParameterizedFlowMatch,
  CuaParameterizedLookupKey,
  CuaParameterizedMatchOptions,
  CuaParameterizedOutcomeResult,
  CuaParameterizedRefusal,
  CuaParameterizedStep,
  CuaParameterizedStepMatch,
  CuaParameterizedTemplateSummary,
  CuaRecordParameterizedInput,
  CuaRecordParameterizedResult,
  CuaRecordRefusal,
  CuaRecordResult,
  CuaTargetFingerprint,
  CuaTypedText,
} from "../../../../shared/types/cuaMuscleMemory";
import { recordCuaError, recordCuaReplay } from "../../analytics/cuaProductAnalytics";
import { resolveAdeHomeForOwnership } from "../../chat/chatRuntimeOwnership";
import { isRecord } from "../../shared/utils";
import { writeFileAtomic } from "../../state/durableFile";
import { withSyncFileLock } from "../../state/syncFileLock";
import {
  cleanSteps,
  holdsSecret,
  isSensitiveLiveElement,
  liveElementLabel,
  matchStep,
  repeatsTyped,
} from "./stepFingerprint";

export { fingerprintElement, matchStep } from "./stepFingerprint";

const FORMAT_VERSION = 1;
const MAX_FLOWS = 500;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TEMPLATES_PER_SCOPE = 24;
const MAX_TEMPLATE_SLOTS = 4;
const MAX_TEMPLATE_GOAL_CHARS = 240;
const MAX_SLOT_VALUE_CHARS = 80;
const UNUSED_TTL_MS = 30 * 24 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
/** A flow that fails this many runs in a row, with no heal, describes a screen that is gone. */
const MAX_MISSES_IN_A_ROW = 3;

type StoredFlow = {
  v: number;
  /** New on each `recordFlow`, so a heal never lands in another recording's step. */
  revision: string;
  misses: number;
  steps: CuaFlowStep[];
};

type StoredParameterizedTemplate = {
  id: string;
  revision: string;
  pattern: string;
  slotCount: number;
  steps: CuaParameterizedStep[];
  misses: number;
  hits: number;
  lastUsedAt: number;
};

type StoredTemplateScope = {
  v: number;
  templates: StoredParameterizedTemplate[];
};

// ── Files ──────────────────────────────────────────────────────────────────

const FILE_NAME = /^([a-z_]+)\.[0-9a-f]{32}\.json$/;
const TPL_FILE_NAME = /^tpl\.([a-z_]+)\.[0-9a-f]{32}\.json$/;
const FLOW_ID = /^([a-z_]+\.[0-9a-f]{32})\.([0-9a-f]{8})$/;
const TEMPLATE_ID = /^(tpl\.[a-z_]+\.[0-9a-f]{32})\.([0-9a-f]{16})\.([0-9a-f]{8})$/;

const cacheDir = (): string => path.join(resolveAdeHomeForOwnership(), "cache", "cua-muscle-memory");
const filePathOf = (name: string): string => path.join(cacheDir(), name);

function surfaceOfFile(name: string): CuaSurface | null {
  const surface = FILE_NAME.exec(name)?.[1] ?? TPL_FILE_NAME.exec(name)?.[1];
  return CUA_SURFACES.find((known) => known === surface) ?? null;
}

function fileNameOf({ surface, scopeKey, goalKey }: CuaFlowKey): string | null {
  const scope = scopeKey.trim();
  const goal = goalKey.replace(/\s+/g, " ").trim().toLowerCase();
  if (!CUA_SURFACES.includes(surface) || !scope || !goal) return null;
  const hash = createHash("sha256").update(JSON.stringify([scope, goal])).digest("hex").slice(0, 32);
  return `${surface}.${hash}.json`;
}

function templateFileNameOf(surface: CuaSurface, scopeKey: string): string | null {
  const scope = scopeKey.trim();
  if (!CUA_SURFACES.includes(surface) || !scope) return null;
  const hash = createHash("sha256").update(JSON.stringify([scope])).digest("hex").slice(0, 32);
  return `tpl.${surface}.${hash}.json`;
}

const flowIdOf = (name: string, revision: string): string => `${name.slice(0, -".json".length)}.${revision}`;
const templateIdOf = (name: string, patternId: string, revision: string): string =>
  `${name.slice(0, -".json".length)}.${patternId}.${revision}`;

function parseFlowId(flowId: string): { name: string; surface: CuaSurface; revision: string } | null {
  const parts = FLOW_ID.exec(flowId);
  const name = `${parts?.[1]}.json`;
  const surface = surfaceOfFile(name);
  return parts && surface ? { name, surface, revision: parts[2]! } : null;
}

function parseTemplateId(
  templateId: string,
): { name: string; surface: CuaSurface; patternId: string; revision: string } | null {
  const parts = TEMPLATE_ID.exec(templateId);
  const name = `${parts?.[1]}.json`;
  const surface = surfaceOfFile(name);
  return parts && surface ? { name, surface, patternId: parts[2]!, revision: parts[3]! } : null;
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** True when the file is gone. A file Windows still holds open is tried again by the next sweep. */
function remove(name: string, surface: CuaSurface | null): boolean {
  try {
    fs.unlinkSync(filePathOf(name));
    return true;
  } catch (error) {
    if (isMissing(error)) return true;
    if (surface) recordCuaError({ surface, errorCode: "muscle_memory_delete_failed" });
    return false;
  }
}

function drop(name: string, surface: CuaSurface, stepCount?: number): boolean {
  if (!remove(name, surface)) return false;
  recordCuaReplay({ surface, outcome: "pruned", stepCount });
  return true;
}

function parseFlow(text: string): StoredFlow | null {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.v !== FORMAT_VERSION || !Array.isArray(raw.steps)) return null;
  if (typeof raw.revision !== "string" || !/^[0-9a-f]{8}$/.test(raw.revision)) return null;
  const steps = cleanSteps(raw.steps);
  if (!steps.ok) return null;
  const misses = typeof raw.misses === "number" && raw.misses > 0 ? raw.misses : 0;
  return { v: FORMAT_VERSION, revision: raw.revision, misses, steps: steps.value };
}

/** The flow, or null when there is none to use. A damaged file is deleted: it is a cache. */
function read(name: string, surface: CuaSurface): StoredFlow | null {
  let text: string;
  try {
    const filePath = filePathOf(name);
    const { size, mtimeMs } = fs.statSync(filePath);
    if (Date.now() - mtimeMs > UNUSED_TTL_MS) {
      drop(name, surface);
      return null;
    }
    text = size > MAX_FILE_BYTES ? "" : fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (!isMissing(error)) recordCuaError({ surface, errorCode: "muscle_memory_read_failed" });
    return null;
  }
  try {
    const flow = parseFlow(text);
    if (flow) return flow;
  } catch {
    // Not JSON: damaged, like a file with the wrong shape.
  }
  recordCuaError({ surface, errorCode: "muscle_memory_corrupt" });
  remove(name, surface);
  return null;
}

/** Why the flow could not be saved, or null when it was. */
function write(name: string, surface: CuaSurface, flow: StoredFlow): CuaRecordRefusal | null {
  const text = JSON.stringify(flow);
  // `read` takes a larger file for a damaged one.
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) return "invalid_flow";
  try {
    writeFileAtomic(filePathOf(name), text, { mode: 0o600 });
    return null;
  } catch {
    recordCuaError({ surface, errorCode: "muscle_memory_write_failed" });
    return "storage_failed";
  }
}

/** One read-change-write at a time across the processes that share this home, so none undoes another's. */
function locked<T>(surface: CuaSurface, change: () => T): T {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
  } catch {
    recordCuaError({ surface, errorCode: "muscle_memory_write_failed" });
  }
  return withSyncFileLock(`${cacheDir()}.lock`, change);
}

// ── Limits ─────────────────────────────────────────────────────────────────

let sweptAt = 0;

function listFiles(): string[] {
  try {
    return fs.readdirSync(cacheDir());
  } catch {
    return []; // No folder yet, or none to read: nothing to prune.
  }
}

/** Drops flows unused for 30 days, then the least recently used beyond `keep`. */
function prune(keep: number): number {
  sweptAt = Date.now();
  let pruned = 0;
  const flows: Array<{ name: string; surface: CuaSurface; usedAt: number }> = [];
  for (const name of listFiles()) {
    let usedAt: number;
    try {
      usedAt = fs.statSync(filePathOf(name)).mtimeMs;
    } catch {
      continue; // Another process just removed it.
    }
    const surface = surfaceOfFile(name);
    const stale = sweptAt - usedAt > UNUSED_TTL_MS;
    if (surface && !stale) flows.push({ name, surface, usedAt });
    else if (surface && drop(name, surface)) pruned += 1;
    // Anything else here is a temp file a crash left behind.
    else if (!surface && stale) remove(name, null);
  }
  flows.sort((a, b) => a.usedAt - b.usedAt);
  for (const { name, surface } of flows.slice(0, Math.max(0, flows.length - keep))) {
    if (drop(name, surface)) pruned += 1;
  }
  return pruned;
}

/** Applies the limits now. Saving a flow does it too, at most once a day or when the cache is full. */
export function pruneStaleFlows(): { pruned: number } {
  return { pruned: prune(MAX_FLOWS) };
}

// ── The cache ──────────────────────────────────────────────────────────────

/** Pure existence check for an unexpired exact flow file, without recording a miss event. */
export function hasExactFlow(key: CuaFlowKey): boolean {
  const name = fileNameOf(key);
  if (!name) return false;
  try {
    const { size, mtimeMs } = fs.statSync(filePathOf(name));
    return size > 0 && size <= MAX_FILE_BYTES && Date.now() - mtimeMs <= UNUSED_TTL_MS;
  } catch {
    return false;
  }
}

/** The saved flow for this goal, or null. Reads one file, and counts a miss when there is none. */
export function lookupFlow(key: CuaFlowKey): CuaFlow | null {
  const name = fileNameOf(key);
  if (!name) return null;
  const flow = read(name, key.surface);
  if (!flow) {
    recordCuaReplay({ surface: key.surface, outcome: "miss" });
    return null;
  }
  return { flowId: flowIdOf(name, flow.revision), surface: key.surface, steps: flow.steps };
}

/** Saves a flow that just worked, over any earlier one for the same goal. */
export function recordFlow(input: CuaFlowKey & CuaTypedText & { steps: readonly CuaFlowStepInput[] }): CuaRecordResult {
  const { surface } = input;
  const name = fileNameOf(input);
  if (!name) return { recorded: false, reason: "invalid_flow" };
  const steps = cleanSteps(input.steps, input.typed);
  if (!steps.ok) return { recorded: false, reason: steps.reason };
  const revision = randomBytes(4).toString("hex");
  const refusal = locked(surface, () => {
    const files = listFiles();
    const added = files.includes(name) ? 0 : 1;
    if (files.length + added > MAX_FLOWS || Date.now() - sweptAt > SWEEP_INTERVAL_MS) prune(MAX_FLOWS - added);
    return write(name, surface, { v: FORMAT_VERSION, revision, misses: 0, steps: steps.value });
  });
  return refusal ? { recorded: false, reason: refusal } : { recorded: true, flowId: flowIdOf(name, revision) };
}

/** The flow this id still names, or null when it was dropped or recorded again. */
function readCurrent(id: { name: string; surface: CuaSurface; revision: string }): StoredFlow | null {
  const flow = read(id.name, id.surface);
  return flow?.revision === id.revision ? flow : null;
}

/** Replaces one step's target after a model found it again, so the next run matches. */
export function recordHealedStep(input: CuaTypedText & {
  flowId: string;
  stepIndex: number;
  newFingerprint: CuaTargetFingerprint;
  risky?: number;
  healMs: number;
}): CuaRecordResult {
  const id = parseFlowId(input.flowId);
  if (!id) return { recorded: false, reason: "flow_replaced" };
  return locked(id.surface, () => {
    const flow = readCurrent(id);
    if (!flow) return { recorded: false, reason: "flow_replaced" };
    if (!flow.steps[input.stepIndex]) return { recorded: false, reason: "invalid_flow" };
    const steps = cleanSteps(flow.steps.map((step, index) => (
      index === input.stepIndex ? { ...step, target: input.newFingerprint, risky: input.risky } : step
    )), input.typed);
    if (!steps.ok) return { recorded: false, reason: steps.reason };
    const refusal = write(id.name, id.surface, { ...flow, misses: 0, steps: steps.value });
    if (refusal) return { recorded: false, reason: refusal };
    recordCuaReplay({ surface: id.surface, outcome: "healed", stepCount: flow.steps.length, healMs: input.healMs });
    return { recorded: true, flowId: input.flowId };
  });
}

/**
 * How a replay ended: `hit` when every step ran, healed ones included, `miss`
 * when it was given up. The third miss in a row drops the flow.
 */
export function recordReplayOutcome(input: { flowId: string; outcome: "hit" | "miss"; savedMs?: number | null }): void {
  const id = parseFlowId(input.flowId);
  if (!id) return;
  const { outcome } = input;
  locked(id.surface, () => {
    const flow = readCurrent(id);
    const stepCount = flow?.steps.length;
    recordCuaReplay({ surface: id.surface, outcome, stepCount, savedMs: outcome === "hit" ? input.savedMs : null });
    if (!flow) return;
    const misses = outcome === "hit" ? 0 : flow.misses + 1;
    if (misses >= MAX_MISSES_IN_A_ROW) drop(id.name, id.surface, stepCount);
    // The write also moves the modified time, which is what "last used" is.
    else write(id.name, id.surface, { ...flow, misses });
  });
}

// ── Parameterized templates ────────────────────────────────────────────────

const FILLER_PREFIX_RE =
  /^(?:(?:um+|uh+|hmm+|er+|ah+|okay|ok|hey|hi|alright|all right|now|so|well|please|pls|can you|could you|would you|will you|just|go ahead and|kindly)\s*,?\s*)+/iu;
const TRAILING_PUNCT_RE = /[.!?,;:]+$/gu;
const DESTRUCTIVE_GOAL_RE =
  /\b(?:delete|erase|remove|discard|destroy|wipe|purge|reset|unsubscribe|deactivate|buy|pay|payment|purchase|order|checkout|subscribe|upgrade|send|submit|post|publish|reply|respond|email|text|message|dm|transfer|charge|renew|confirm|authorize|approve|grant|share|quit|shut\s+down|restart|reboot|logout|log\s+out|sign\s+out)\b|\p{Sc}\s*\d|\d\s*(?:\p{Sc}|usd|eur|gbp|\/mo)/iu;
const PASSWORD_GOAL_RE =
  /\b(?:pass\s*(?:word|code|phrase|wd|key)|pin\s*code|otp|totp|mfa|2fa|cvv|cvc|csc|ssn|iban|credit\s*card|debit\s*card|card\s*num(?:ber)?|api\s*key|private\s*key|access\s*key|secret\s*key|seed\s*phrase|recovery\s*phrase|verification\s*code|security\s*code|login\s*code|bank\s*account|routing\s*num(?:ber)?|social\s*security)\b|\b(?:enter|type|fill|input|set|change|paste|use)\b[^.!?\n]{0,30}\b(?:pin|secret|token|credential|code)\b/iu;
const SLOT_TOKEN_RE = /\{slot(\d+)\}/g;
const SLOT_REF_RE = /^slot(\d+)$/;
const ADJACENT_SLOTS_RE = /\{slot\d+\}\s*\{slot\d+\}/;
const IS_WORD_CHAR = /[\p{L}\p{N}]/u;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes conversational filler prefixes and trailing punctuation while preserving slot casing. */
export function stripGoalConversationalChrome(raw: string): string {
  const normalized = String(raw || "")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized
    .replace(FILLER_PREFIX_RE, "")
    .replace(TRAILING_PUNCT_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isDestructiveGoalText(text: string): boolean {
  return DESTRUCTIVE_GOAL_RE.test(text);
}

export function isPasswordOrSecretGoalText(text: string): boolean {
  return holdsSecret(text) || PASSWORD_GOAL_RE.test(text);
}

function patternKeyOf(pattern: string): string {
  return createHash("sha256").update(pattern).digest("hex").slice(0, 16);
}

function buildTemplateRegex(pattern: string): RegExp {
  const source = `^${escapeRegex(pattern).replace(/\\\{slot(\d+)\\\}/g, `(?<slot$1>[^\\r\\n]{1,${MAX_SLOT_VALUE_CHARS}}?)`)}$`;
  return new RegExp(source, "i");
}

function normalizeTypedNeedle(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function findBoundaryMatch(haystack: string, needle: string): number {
  const startsWord = /^[\p{L}\p{N}]/u.test(needle);
  const endsWord = /[\p{L}\p{N}]$/u.test(needle);
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) return -1;
    const before = idx > 0 ? haystack[idx - 1]! : "";
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : "";
    if ((!startsWord || !IS_WORD_CHAR.test(before)) && (!endsWord || !IS_WORD_CHAR.test(after))) {
      return idx;
    }
    from = idx + 1;
  }
  return -1;
}

function validateStoredPattern(pattern: string, slotCount: number): boolean {
  if (!pattern || pattern.length > MAX_TEMPLATE_GOAL_CHARS) return false;
  if (!Number.isInteger(slotCount) || slotCount < 0 || slotCount > MAX_TEMPLATE_SLOTS) return false;
  if (isPasswordOrSecretGoalText(pattern) || isDestructiveGoalText(pattern)) return false;
  if (ADJACENT_SLOTS_RE.test(pattern)) return false;
  const seen = new Set<number>();
  for (const match of pattern.matchAll(SLOT_TOKEN_RE)) {
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 0 || index >= slotCount || seen.has(index)) return false;
    seen.add(index);
  }
  if (seen.size !== slotCount) return false;
  const literalChars = pattern.replace(SLOT_TOKEN_RE, "").replace(/[^\p{L}\p{N}]/gu, "");
  return literalChars.length >= 2;
}

/**
 * Generalizes a spoken or written goal + its typed values into a reusable,
 * secret-free template pattern (e.g. `"Search Kanye."` -> `"search {slot0}"`).
 *
 * Refuses destructive/send/reply/payment/password goals, secrets, values not
 * grounded in the goal, and overly broad patterns with no literal anchor.
 */
export function generalizeGoalTemplate(
  goal: string,
  typedValues: readonly string[] = [],
): CuaGoalTemplateResult {
  if (typeof goal !== "string" || !goal.trim() || goal.length > 2_000) {
    return { ok: false, reason: "invalid_flow" };
  }
  if (holdsSecret(goal) || PASSWORD_GOAL_RE.test(goal)) {
    return { ok: false, reason: "sensitive_input" };
  }
  if (isDestructiveGoalText(goal)) {
    return { ok: false, reason: "destructive_goal" };
  }
  const cleanGoal = stripGoalConversationalChrome(goal);
  if (!cleanGoal || cleanGoal.length > MAX_TEMPLATE_GOAL_CHARS) {
    return { ok: false, reason: "invalid_flow" };
  }
  if (isPasswordOrSecretGoalText(cleanGoal)) {
    return { ok: false, reason: "sensitive_input" };
  }
  if (isDestructiveGoalText(cleanGoal)) {
    return { ok: false, reason: "destructive_goal" };
  }
  const normGoal = cleanGoal.toLowerCase();
  if (/\{slot\d+\}/i.test(normGoal)) {
    return { ok: false, reason: "invalid_flow" };
  }
  if (typedValues.length > 8) {
    return { ok: false, reason: "invalid_flow" };
  }

  type PatternPart = { kind: "literal"; text: string } | { kind: "slot"; name: string };
  const parts: PatternPart[] = [{ kind: "literal", text: normGoal }];
  const assignedSlots = new Map<string, string>();
  const slotRefs: string[] = [];
  let slotCount = 0;

  for (const rawTyped of typedValues) {
    if (typeof rawTyped !== "string") return { ok: false, reason: "invalid_flow" };
    if (holdsSecret(rawTyped) || PASSWORD_GOAL_RE.test(rawTyped)) {
      return { ok: false, reason: "sensitive_input" };
    }
    const needle = normalizeTypedNeedle(rawTyped);
    if (!needle) return { ok: false, reason: "invalid_flow" };
    if (needle.length > MAX_SLOT_VALUE_CHARS) {
      return { ok: false, reason: "typed_text_not_parameterizable" };
    }
    if (isDestructiveGoalText(needle)) {
      return { ok: false, reason: "destructive_goal" };
    }

    let replaced = false;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (part.kind !== "literal") continue;
      const idx = findBoundaryMatch(part.text, needle);
      if (idx < 0) continue;
      if (slotCount >= MAX_TEMPLATE_SLOTS) return { ok: false, reason: "invalid_flow" };
      const slotName = `slot${slotCount}`;
      slotCount += 1;
      const before = part.text.slice(0, idx);
      const after = part.text.slice(idx + needle.length);
      const nextParts: PatternPart[] = [];
      if (before) nextParts.push({ kind: "literal", text: before });
      nextParts.push({ kind: "slot", name: slotName });
      if (after) nextParts.push({ kind: "literal", text: after });
      parts.splice(i, 1, ...nextParts);
      if (!assignedSlots.has(needle)) assignedSlots.set(needle, slotName);
      slotRefs.push(slotName);
      replaced = true;
      break;
    }

    if (!replaced) {
      const reused = assignedSlots.get(needle);
      if (!reused) return { ok: false, reason: "typed_text_not_parameterizable" };
      slotRefs.push(reused);
    }
  }

  const pattern = parts.map((part) => (part.kind === "slot" ? `{${part.name}}` : part.text)).join("");
  const literalOnly = parts.filter((part) => part.kind === "literal").map((part) => part.text).join(" ");
  if (typedValues.length > 0 && repeatsTyped(literalOnly, typedValues)) {
    return { ok: false, reason: "typed_text_not_parameterizable" };
  }
  if (!validateStoredPattern(pattern, slotCount)) {
    return { ok: false, reason: "pattern_too_broad" };
  }

  return {
    ok: true,
    pattern,
    patternKey: patternKeyOf(pattern),
    regex: buildTemplateRegex(pattern),
    slotCount,
    slotRefs,
  };
}

function cleanParameterizedSteps(
  inputs: readonly unknown[],
  slotCount: number,
  typed: readonly string[],
  autoSlotRefs?: readonly string[],
): { ok: true; value: CuaParameterizedStep[] } | { ok: false; reason: CuaParameterizedRefusal } {
  const cleaned = cleanSteps(inputs, typed);
  if (!cleaned.ok) return cleaned;

  const usedSlots = new Set<number>();
  const steps: CuaParameterizedStep[] = [];
  let fillIndex = 0;

  for (let i = 0; i < cleaned.value.length; i += 1) {
    const step = cleaned.value[i]!;
    const raw = inputs[i];
    const rawSlotRef = isRecord(raw) && typeof raw.slotRef === "string" ? raw.slotRef.trim() : undefined;

    if (step.action !== "fill" && rawSlotRef !== undefined) {
      return { ok: false, reason: "invalid_flow" };
    }
    if (
      (step.action === "click" || step.action === "select" || step.action === "toggle")
      && step.target.label
      && isDestructiveGoalText(step.target.label)
    ) {
      return { ok: false, reason: "destructive_goal" };
    }

    if (step.action === "fill") {
      const resolvedSlotRef = rawSlotRef ?? autoSlotRefs?.[fillIndex];
      fillIndex += 1;
      const match = resolvedSlotRef ? SLOT_REF_RE.exec(resolvedSlotRef) : null;
      const slotIndex = match ? Number(match[1]) : -1;
      if (!resolvedSlotRef || !match || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
        return { ok: false, reason: "typed_text_not_parameterizable" };
      }
      usedSlots.add(slotIndex);
      steps.push({ ...step, slotRef: resolvedSlotRef });
    } else {
      steps.push(step);
    }
  }

  if (slotCount > 0 && usedSlots.size !== slotCount) {
    return { ok: false, reason: "invalid_flow" };
  }
  return { ok: true, value: steps };
}

function parseTemplateScope(text: string): StoredTemplateScope | null {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || raw.v !== FORMAT_VERSION || !Array.isArray(raw.templates)) return null;
  if (raw.templates.length > MAX_TEMPLATES_PER_SCOPE) return null;
  const templates: StoredParameterizedTemplate[] = [];
  const seenIds = new Set<string>();
  for (const item of raw.templates) {
    if (!isRecord(item)) return null;
    if (typeof item.id !== "string" || !/^[0-9a-f]{16}$/.test(item.id) || seenIds.has(item.id)) return null;
    if (typeof item.revision !== "string" || !/^[0-9a-f]{8}$/.test(item.revision)) return null;
    if (typeof item.pattern !== "string" || typeof item.slotCount !== "number") return null;
    if (!validateStoredPattern(item.pattern, item.slotCount) || patternKeyOf(item.pattern) !== item.id) return null;
    if (!Array.isArray(item.steps)) return null;
    const steps = cleanParameterizedSteps(item.steps, item.slotCount, []);
    if (!steps.ok) return null;
    const misses = typeof item.misses === "number" && Number.isFinite(item.misses) && item.misses >= 0 ? item.misses : 0;
    const hits = typeof item.hits === "number" && Number.isFinite(item.hits) && item.hits >= 0 ? item.hits : 0;
    const lastUsedAt = typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt) && item.lastUsedAt > 0
      ? item.lastUsedAt
      : Date.now();
    seenIds.add(item.id);
    templates.push({
      id: item.id,
      revision: item.revision,
      pattern: item.pattern,
      slotCount: item.slotCount,
      steps: steps.value,
      misses,
      hits,
      lastUsedAt,
    });
  }
  return { v: FORMAT_VERSION, templates };
}

function readTemplateScope(name: string, surface: CuaSurface): StoredTemplateScope | null {
  let text: string;
  try {
    const filePath = filePathOf(name);
    const { size, mtimeMs } = fs.statSync(filePath);
    if (Date.now() - mtimeMs > UNUSED_TTL_MS) {
      drop(name, surface);
      return null;
    }
    text = size > MAX_FILE_BYTES ? "" : fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (!isMissing(error)) recordCuaError({ surface, errorCode: "muscle_memory_read_failed" });
    return null;
  }
  try {
    const scope = parseTemplateScope(text);
    if (scope) {
      const now = Date.now();
      return {
        v: FORMAT_VERSION,
        templates: scope.templates.filter((tpl) => now - tpl.lastUsedAt <= UNUSED_TTL_MS && tpl.misses < MAX_MISSES_IN_A_ROW),
      };
    }
  } catch {
    // Corrupt JSON: drop cache entry cleanly.
  }
  recordCuaError({ surface, errorCode: "muscle_memory_corrupt" });
  remove(name, surface);
  return null;
}

function writeTemplateScope(
  name: string,
  surface: CuaSurface,
  templatesIn: StoredParameterizedTemplate[],
): CuaRecordRefusal | null {
  const templates = [...templatesIn].sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  while (templates.length > MAX_TEMPLATES_PER_SCOPE) templates.shift();
  if (templates.length === 0) {
    remove(name, surface);
    return null;
  }
  let text = JSON.stringify({ v: FORMAT_VERSION, templates });
  while (Buffer.byteLength(text) > MAX_FILE_BYTES && templates.length > 1) {
    templates.shift();
    text = JSON.stringify({ v: FORMAT_VERSION, templates });
  }
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) return "invalid_flow";
  try {
    writeFileAtomic(filePathOf(name), text, { mode: 0o600 });
    return null;
  } catch {
    recordCuaError({ surface, errorCode: "muscle_memory_write_failed" });
    return "storage_failed";
  }
}

function patternSpecificity(pattern: string): number {
  return pattern.replace(SLOT_TOKEN_RE, "").replace(/[^\p{L}\p{N}]/gu, "").length;
}

/**
 * Records a generalized, parameterized workflow template under `tpl.<surface>.<scopeHash>.json`.
 * Never persists any literal typed value, secret, or raw scope key.
 */
export function recordParameterizedFlow(input: CuaRecordParameterizedInput): CuaRecordParameterizedResult {
  const { surface, scopeKey, goal } = input;
  const name = templateFileNameOf(surface, scopeKey);
  if (!name) return { recorded: false, reason: "invalid_flow" };
  const typed = input.typed ?? [];
  const generalized = generalizeGoalTemplate(goal, typed);
  if (!generalized.ok) return { recorded: false, reason: generalized.reason };

  const steps = cleanParameterizedSteps(input.steps, generalized.slotCount, typed, generalized.slotRefs);
  if (!steps.ok) return { recorded: false, reason: steps.reason };

  const revision = randomBytes(4).toString("hex");
  const now = Date.now();
  const nextTemplate: StoredParameterizedTemplate = {
    id: generalized.patternKey,
    revision,
    pattern: generalized.pattern,
    slotCount: generalized.slotCount,
    steps: steps.value,
    misses: 0,
    hits: 0,
    lastUsedAt: now,
  };

  const refusal = locked(surface, () => {
    const files = listFiles();
    const exists = files.includes(name);
    const added = exists ? 0 : 1;
    if (files.length + added > MAX_FLOWS || Date.now() - sweptAt > SWEEP_INTERVAL_MS) prune(MAX_FLOWS - added);
    const existing = exists ? readTemplateScope(name, surface) : null;
    const kept = (existing?.templates ?? []).filter((tpl) => tpl.id !== nextTemplate.id);
    kept.push(nextTemplate);
    return writeTemplateScope(name, surface, kept);
  });

  if (refusal) return { recorded: false, reason: refusal };
  return {
    recorded: true,
    templateId: templateIdOf(name, nextTemplate.id, revision),
    pattern: nextTemplate.pattern,
    slotCount: nextTemplate.slotCount,
  };
}

/**
 * Lists sanitized active templates recorded for `(surface, scopeKey)`.
 * Patterns contain only `{slotN}` placeholders — never literal typed values.
 */
export function listParameterizedTemplates(
  key: { surface: CuaSurface; scopeKey: string },
): CuaParameterizedTemplateSummary[] {
  const name = templateFileNameOf(key.surface, key.scopeKey);
  if (!name) return [];
  const scope = readTemplateScope(name, key.surface);
  if (!scope) return [];
  return scope.templates.map((tpl) => ({
    templateId: templateIdOf(name, tpl.id, tpl.revision),
    surface: key.surface,
    pattern: tpl.pattern,
    slotCount: tpl.slotCount,
    steps: tpl.steps,
    hits: tpl.hits,
    misses: tpl.misses,
    lastUsedAt: tpl.lastUsedAt,
  }));
}

/**
 * Matches a spoken or written goal against parameterized templates for `(surface, scopeKey)`.
 * Pure local regex match (`~0.02 ms`, `$0`); fails closed on destructive or secret goals.
 */
export function lookupParameterizedFlow(key: CuaParameterizedLookupKey): CuaParameterizedFlowMatch | null {
  const name = templateFileNameOf(key.surface, key.scopeKey);
  if (!name || typeof key.goal !== "string" || !key.goal.trim() || key.goal.length > 2_000) return null;
  if (holdsSecret(key.goal) || PASSWORD_GOAL_RE.test(key.goal) || isDestructiveGoalText(key.goal)) return null;
  const cleanGoal = stripGoalConversationalChrome(key.goal);
  if (!cleanGoal || cleanGoal.length > MAX_TEMPLATE_GOAL_CHARS) return null;
  if (isPasswordOrSecretGoalText(cleanGoal) || isDestructiveGoalText(cleanGoal)) return null;

  const scope = readTemplateScope(name, key.surface);
  if (!scope || scope.templates.length === 0) return null;

  const ordered = [...scope.templates].sort((a, b) =>
    patternSpecificity(b.pattern) - patternSpecificity(a.pattern)
    || a.slotCount - b.slotCount
    || b.lastUsedAt - a.lastUsedAt);

  for (const tpl of ordered) {
    const match = buildTemplateRegex(tpl.pattern).exec(cleanGoal);
    if (!match) continue;
    const slots: Record<string, string> = {};
    let valid = true;
    for (let i = 0; i < tpl.slotCount; i += 1) {
      const slotName = `slot${i}`;
      const val = (match.groups?.[slotName] ?? "").trim();
      if (
        !val
        || val.length > MAX_SLOT_VALUE_CHARS
        || isPasswordOrSecretGoalText(val)
        || isDestructiveGoalText(val)
      ) {
        valid = false;
        break;
      }
      slots[slotName] = val;
    }
    if (!valid) continue;
    return {
      templateId: templateIdOf(name, tpl.id, tpl.revision),
      surface: key.surface,
      pattern: tpl.pattern,
      slotCount: tpl.slotCount,
      slots,
      steps: tpl.steps,
    };
  }
  return null;
}

/**
 * Verifies a parameterized step against the live screen using every fail-closed
 * invariant of `matchStep`, plus live password/sensitive-target and slot checks.
 */
export function matchParameterizedStep<E extends CuaLiveElement>(
  step: CuaParameterizedStep,
  liveElements: readonly E[],
  opts: CuaParameterizedMatchOptions,
): CuaParameterizedStepMatch<E> {
  const base = matchStep(step, liveElements, opts);
  if (!base.matched) return base;

  if (base.element) {
    if (isSensitiveLiveElement(base.element, step.action)) {
      return { matched: false, reason: "sensitive_target" };
    }
    if (step.action === "click" || step.action === "select" || step.action === "toggle") {
      const label = liveElementLabel(base.element, step.action);
      if (label && isDestructiveGoalText(label)) {
        return { matched: false, reason: "sensitive_target" };
      }
    }
  }

  if (step.action === "fill") {
    const slotRef = step.slotRef;
    const rawValue = slotRef ? opts.slots?.[slotRef] : undefined;
    const fillValue = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!slotRef || !fillValue || fillValue.length > MAX_SLOT_VALUE_CHARS) {
      return { matched: false, reason: "missing_slot_value" };
    }
    if (isPasswordOrSecretGoalText(fillValue) || isDestructiveGoalText(fillValue)) {
      return { matched: false, reason: "sensitive_target" };
    }
    return { ...base, fillValue };
  }

  return base;
}

/**
 * Records the outcome of a parameterized template replay.
 * Resets consecutive misses on `"hit"` and auto-prunes on the 3rd consecutive `"miss"`.
 */
export function recordParameterizedOutcome(input: {
  templateId: string;
  outcome: "hit" | "miss";
  savedMs?: number | null;
}): CuaParameterizedOutcomeResult {
  const id = parseTemplateId(input.templateId);
  if (!id) return { pruned: false, misses: 0 };
  const { outcome } = input;
  return locked(id.surface, () => {
    const scope = readTemplateScope(id.name, id.surface);
    const index = scope?.templates.findIndex((tpl) => tpl.id === id.patternId && tpl.revision === id.revision) ?? -1;
    const current = index >= 0 ? scope!.templates[index]! : null;
    const stepCount = current?.steps.length;
    recordCuaReplay({
      surface: id.surface,
      outcome,
      stepCount,
      savedMs: outcome === "hit" ? input.savedMs : null,
    });
    if (!scope || !current) return { pruned: false, misses: 0 };

    const now = Date.now();
    if (outcome === "hit") {
      scope.templates[index] = { ...current, misses: 0, hits: current.hits + 1, lastUsedAt: now };
      writeTemplateScope(id.name, id.surface, scope.templates);
      return { pruned: false, misses: 0 };
    }

    const misses = current.misses + 1;
    if (misses >= MAX_MISSES_IN_A_ROW) {
      scope.templates.splice(index, 1);
      writeTemplateScope(id.name, id.surface, scope.templates);
      recordCuaReplay({ surface: id.surface, outcome: "pruned", stepCount });
      return { pruned: true, misses };
    }

    scope.templates[index] = { ...current, misses };
    writeTemplateScope(id.name, id.surface, scope.templates);
    return { pruned: false, misses };
  });
}
