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
import { cleanSteps } from "./stepFingerprint";

export { fingerprintElement, matchStep } from "./stepFingerprint";

const FORMAT_VERSION = 1;
const MAX_FLOWS = 500;
const MAX_FILE_BYTES = 64 * 1024;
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

// ── Files ──────────────────────────────────────────────────────────────────

const FILE_NAME = /^([a-z_]+)\.[0-9a-f]{32}\.json$/;
const FLOW_ID = /^([a-z_]+\.[0-9a-f]{32})\.([0-9a-f]{8})$/;

const cacheDir = (): string => path.join(resolveAdeHomeForOwnership(), "cache", "cua-muscle-memory");
const filePathOf = (name: string): string => path.join(cacheDir(), name);

function surfaceOfFile(name: string): CuaSurface | null {
  const surface = FILE_NAME.exec(name)?.[1];
  return CUA_SURFACES.find((known) => known === surface) ?? null;
}

function fileNameOf({ surface, scopeKey, goalKey }: CuaFlowKey): string | null {
  const scope = scopeKey.trim();
  const goal = goalKey.replace(/\s+/g, " ").trim().toLowerCase();
  if (!CUA_SURFACES.includes(surface) || !scope || !goal) return null;
  const hash = createHash("sha256").update(JSON.stringify([scope, goal])).digest("hex").slice(0, 32);
  return `${surface}.${hash}.json`;
}

const flowIdOf = (name: string, revision: string): string => `${name.slice(0, -".json".length)}.${revision}`;

function parseFlowId(flowId: string): { name: string; surface: CuaSurface; revision: string } | null {
  const parts = FLOW_ID.exec(flowId);
  const name = `${parts?.[1]}.json`;
  const surface = surfaceOfFile(name);
  return parts && surface ? { name, surface, revision: parts[2]! } : null;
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
