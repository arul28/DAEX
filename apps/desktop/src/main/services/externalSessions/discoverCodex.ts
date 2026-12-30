import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { hasColumn } from "../projects/readOnlySqlite";
import {
  asEpochMs,
  asRecord,
  asString,
  canonicalCodexRecords,
  cleanSessionTitle,
  clipExternalSessionText,
  closeExternalSessionDb,
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  EXTERNAL_SESSION_READ_BUDGET_MULTIPLIER,
  firstUserTextFromRecords,
  isCanonicalCodexUserRecord,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  openExternalSessionDb,
  parseJsonlTextRecords,
  readBoundedJsonlFile,
  readFileSuffix,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  safeStat,
  sessionFileCandidate,
  sortDiscoveryRecords,
  sortFileCandidatesByMtime,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { providerConfigHomeDirs } from "./adeConfigHomes";
import { scanJsonlBackward } from "./events/paging";
import type {
  AgentChatCodexApprovalPolicy,
  AgentChatCodexSandbox,
  AgentChatPermissionMode,
  TerminalResumeLaunchConfig,
} from "../../../shared/types";

const CODEX_ZST_MAX_OUT_BYTES = 128 * 1024;
const CODEX_ZST_MAX_IN_BYTES = 256 * 1024;
/** Second, larger read of a compressed rollout whose first window ends before the person's first prompt. */
const CODEX_ZST_FIRST_PROMPT_BYTES = 1024 * 1024;
const CODEX_RECENT_SCAN_FLOOR = 1000;

/** Codex's own thread store. Present since the multi-agent rewrite; absent on older installs. */
export const CODEX_STATE_DB_BASENAME = "state_5.sqlite";
/** Upper bound on rows pulled from `threads` in one discovery pass. */
const CODEX_STATE_DB_ROW_CEILING = 20_000;
/** DB text columns only feed a clipped preview, but DAEX's own guidance (up to ~8 KB) can come before the prompt. */
const CODEX_STATE_DB_TEXT_MAX_CHARS = 32 * 1024;

type CodexIndexEntry = {
  id: string;
  title: string | null;
  updatedAt: number | null;
};

type CodexSessionMeta = {
  id: string;
  cwd: string | null;
  createdAt: number | null;
  title: string | null;
  /** Raw: a plain string for interactive rollouts, an object for spawned subagents. */
  source: unknown;
  originator: string | null;
  agentRole: string | null;
  /** Set when this rollout replays another thread's transcript before diverging. */
  forkedFromId: string | null;
};

type CodexParsedRollout = {
  meta: CodexSessionMeta | null;
  preview: string | null;
  createdAt: number | null;
  title: string | null;
  messageCount: number | null;
  launch: TerminalResumeLaunchConfig | null;
  messages: ReturnType<typeof recentExternalSessionMessagesFromRecords> | null;
};

const codexRolloutCache = createFileRecordCache<CodexParsedRollout>(4_000);

type CodexSessionCandidate = ExternalSessionFileCandidate;

/**
 * Everything needed to build one discovery record, from whichever authority
 * produced it. The state DB fills these directly; the file scan reconstructs
 * them from `session_meta` prefixes.
 */
type CodexRecordSeed = {
  id: string;
  rolloutPath: string;
  cwd: string | null;
  title: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  mtimeMs: number;
  size: number;
  parsed: CodexParsedRollout | null;
  /** Used only when the rollout file cannot be decompressed/parsed. */
  fallbackPreview: string | null;
  /** Parent threads collapsed into this fork; see `isCodexForkContinuation`. */
  lineageIds?: string[];
  recoveryOrigin?: ExternalSessionDiscoveryRecord["recoveryOrigin"];
};

/**
 * Per-discovery-run classification state. The warned set keeps one telemetry
 * line per unrecognized `source` per run instead of one per rollout.
 */
type CodexClassifyContext = {
  logger: ExternalSessionDiscoveryArgs["logger"];
  scanStats: ExternalSessionDiscoveryArgs["scanStats"];
  warnedSources: Set<string>;
  /** ADE's own threads count too (Recently deleted reads one back by id). */
  includeAdeOwned?: boolean;
};

const codexIndexCache = createFileRecordCache<Map<string, CodexIndexEntry>>(16);

function readCodexIndex(indexPath: string): Map<string, CodexIndexEntry> {
  const stat = safeStat(indexPath);
  if (!stat?.isFile()) return new Map();
  const mtimeMs = Math.floor(stat.mtimeMs);
  const hit = codexIndexCache.get(indexPath, stat.size, mtimeMs);
  if (hit) return hit;

  const map = new Map<string, CodexIndexEntry>();
  const text = readFileSuffix(indexPath, 2 * 1024 * 1024);
  if (!text) return map;
  for (const line of text.split(/\r?\n/u)) {
    const record = asRecord(safeParseJson(line));
    if (!record) continue;
    const id = asString(record.id) ?? asString(record.session_id) ?? asString(record.sessionId);
    if (!id) continue;
    map.set(id, {
      id,
      title: cleanSessionTitle(asString(record.thread_name))
        ?? cleanSessionTitle(asString(record.threadName))
        ?? cleanSessionTitle(asString(record.name))
        ?? cleanSessionTitle(asString(record.title)),
      updatedAt: asEpochMs(record.updated_at) ?? asEpochMs(record.updatedAt) ?? null,
    });
  }
  codexIndexCache.set(indexPath, stat.size, mtimeMs, map);
  return map;
}

function titleFromCodexPayload(payload: Record<string, unknown>, indexed: CodexIndexEntry | undefined): string | null {
  return cleanSessionTitle(asString(payload.thread_name))
    ?? cleanSessionTitle(asString(payload.threadName))
    ?? cleanSessionTitle(asString(payload.name))
    ?? indexed?.title
    ?? null;
}

function parseCodexSessionMetaFromRecord(first: unknown): CodexSessionMeta | null {
  const record = asRecord(first);
  const payload = asRecord(record?.payload);
  const type = asString(record?.type);
  if (type !== "session_meta" || !payload || !record) return null;
  const id = asString(payload.id) ?? asString(payload.session_id) ?? asString(payload.sessionId);
  if (!id) return null;
  return {
    id,
    cwd: normalizeProviderCwd(asString(payload.cwd)),
    createdAt: asEpochMs(payload.timestamp) ?? asEpochMs(record.timestamp),
    title: titleFromCodexPayload(payload, undefined),
    source: payload.source,
    originator: asString(payload.originator),
    agentRole: asString(payload.agent_role) ?? asString(payload.agentRole),
    forkedFromId: asString(payload.forked_from_id) ?? asString(payload.forkedFromId),
  };
}

/**
 * Bounded streaming prefix decompression for `.jsonl.zst` rollouts.
 * Stops as soon as `maxOutBytes` are produced so a 50 MB compressed rollout
 * yields its `session_meta`, first prompt, and initial `turn_context` in <1 ms
 * without decompressing the entire archive or blocking the event loop.
 */
function readZstdPrefix(
  filePath: string,
  fileSize: number,
  maxOutBytes = CODEX_ZST_MAX_OUT_BYTES,
  maxInBytes = CODEX_ZST_MAX_IN_BYTES,
): Promise<{ text: string; coveredWholeFile: boolean } | null> {
  if (typeof zlib.createZstdDecompress !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let outLen = 0;
    let truncated = false;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (!ok && outLen === 0) {
        resolve(null);
        return;
      }
      const combined = outLen > 0 ? Buffer.concat(chunks, outLen) : Buffer.alloc(0);
      const sliced = combined.length > maxOutBytes ? combined.subarray(0, maxOutBytes) : combined;
      resolve({
        text: sliced.toString("utf8"),
        coveredWholeFile: ok && !truncated && fileSize <= maxInBytes,
      });
    };
    const dec = zlib.createZstdDecompress();
    const rs = fs.createReadStream(filePath, {
      start: 0,
      end: Math.max(0, Math.min(fileSize, maxInBytes) - 1),
      highWaterMark: 16 * 1024,
    });
    dec.on("data", (chunk: Buffer) => {
      if (done) return;
      chunks.push(chunk);
      outLen += chunk.length;
      if (outLen >= maxOutBytes) {
        truncated = true;
        rs.destroy();
        dec.destroy();
        finish(true);
      }
    });
    dec.on("end", () => finish(true));
    dec.on("error", () => {
      rs.destroy();
      finish(false);
    });
    rs.on("error", () => {
      dec.destroy();
      finish(false);
    });
    rs.pipe(dec);
  });
}

function buildParsedRollout(
  head: unknown[],
  tail: unknown[],
  all: unknown[] | null,
  includeTailMessages: boolean,
): CodexParsedRollout {
  // Only line 1 is trusted: a fork replays the parent transcript verbatim, so a
  // forked rollout carries the parent's `session_meta` again further down.
  const meta = parseCodexSessionMetaFromRecord(head[0]);
  const first = asRecord(head[0]);
  const payload = asRecord(first?.payload);
  return {
    meta,
    preview: firstCodexUserText(head),
    createdAt: meta?.createdAt ?? asEpochMs(payload?.timestamp) ?? asEpochMs(first?.timestamp),
    title: meta?.title ?? titleFromCodexPayload(payload ?? {}, undefined),
    messageCount: all ? countExternalSessionUserMessages(all, "codex") : null,
    launch: codexLaunchFromRecords(head),
    messages: includeTailMessages
      ? recentExternalSessionMessagesFromRecords(canonicalCodexRecords(tail))
      : null,
  };
}

/**
 * Reads and caches a Codex rollout (`.jsonl` or `.jsonl.zst`) with bounded I/O.
 * Plain files <= 128 KiB are read whole once; larger files read 64 KiB head +
 * 64 KiB tail; `.jsonl.zst` files stream at most 128 KiB decompressed.
 */
async function readCodexRolloutCached(
  filePath: string,
  size: number,
  mtimeMs: number,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): Promise<CodexParsedRollout | null> {
  const hit = codexRolloutCache.get(filePath, size, mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  let parsed: CodexParsedRollout | null = null;
  if (filePath.endsWith(".jsonl.zst")) {
    const read = async (maxOutBytes?: number, maxInBytes?: number) => {
      const decompressed = await readZstdPrefix(filePath, size, maxOutBytes, maxInBytes);
      if (!decompressed) return null;
      const records = parseJsonlTextRecords(decompressed.text);
      const whole = decompressed.coveredWholeFile;
      return { whole, rollout: buildParsedRollout(records, records, whole ? records : null, whole) };
    };
    let result = await read();
    if (!result) {
      if (scanStats) scanStats.unreadable += 1;
      return null;
    }
    if (!result.rollout.preview && !result.whole) {
      result = await read(CODEX_ZST_FIRST_PROMPT_BYTES, CODEX_ZST_FIRST_PROMPT_BYTES) ?? result;
    }
    parsed = result.rollout;
  } else {
    const bounded = readBoundedJsonlFile(filePath, size, (rows) => firstCodexUserText(rows) != null);
    if (!bounded) {
      if (scanStats) scanStats.unreadable += 1;
      return null;
    }
    parsed = buildParsedRollout(bounded.head, bounded.tail, bounded.all, true);
  }
  codexRolloutCache.set(filePath, size, mtimeMs, parsed);
  return parsed;
}

function sortedChildDirs(dir: string, pattern: RegExp): string[] {
  return safeReadDir(dir)
    .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left));
}

function matchesCodexLookup(entryName: string, sessionId: string | null): boolean {
  if (!sessionId) return true;
  return entryName.endsWith(`-${sessionId}.jsonl`) || entryName.endsWith(`-${sessionId}.jsonl.zst`);
}

export function probeCodexRolloutFile(
  threadId: string,
  opts: { codexHome?: string; maxEntries?: number; maxDurationMs?: number } = {},
): boolean | null {
  const normalizedThreadId = threadId.trim();
  if (!normalizedThreadId) return false;
  const configuredHome = opts.codexHome?.trim()
    || (typeof process.env.CODEX_HOME === "string" ? process.env.CODEX_HOME.trim() : "");
  const sessionsDir = path.join(configuredHome ? path.resolve(configuredHome) : path.join(resolveHomeDir({}), ".codex"), "sessions");
  const maxEntries = Math.max(1, Math.min(opts.maxEntries ?? 4_096, 20_000));
  const maxDurationMs = Math.max(1, Math.min(opts.maxDurationMs ?? 50, 500));
  const deadline = Date.now() + maxDurationMs;
  const pending = [sessionsDir];
  let scanned = 0;

  try {
    if (!fs.existsSync(sessionsDir)) return false;
    while (pending.length) {
      if (scanned >= maxEntries || Date.now() > deadline) return null;
      const dir = pending.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (scanned >= maxEntries || Date.now() > deadline) return null;
        scanned += 1;
        if (entry.isFile() && matchesCodexLookup(entry.name, normalizedThreadId)) return true;
        if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
      }
    }
    return false;
  } catch {
    return null;
  }
}

function collectCodexSessionCandidates(
  root: string,
  sessionId: string | null = null,
): CodexSessionCandidate[] {
  const candidates: CodexSessionCandidate[] = [];
  const years = sortedChildDirs(root, /^\d{4}$/u);
  for (const year of years) {
    const yearDir = path.join(root, year);
    for (const month of sortedChildDirs(yearDir, /^\d{2}$/u)) {
      const monthDir = path.join(yearDir, month);
      for (const day of sortedChildDirs(monthDir, /^\d{2}$/u)) {
        const dayDir = path.join(monthDir, day);
        for (const entry of safeReadDir(dayDir)) {
          if (!entry.isFile() || (!entry.name.endsWith(".jsonl") && !entry.name.endsWith(".jsonl.zst"))) {
            continue;
          }
          if (!matchesCodexLookup(entry.name, sessionId)) continue;
          const candidate = sessionFileCandidate(path.join(dayDir, entry.name), {});
          if (candidate) candidates.push(candidate);
        }
      }
    }
  }
  return candidates;
}

function collectRecentCodexSessionCandidates(
  root: string,
  limit: number,
  sessionId: string | null = null,
): CodexSessionCandidate[] {
  return sortFileCandidatesByMtime(collectCodexSessionCandidates(root, sessionId), limit);
}

/** Codex's home folder: `CODEX_HOME` when set, else `~/.codex`. */
export function codexHomeDir(args: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env"> = {}): string {
  const env = args.env ?? (args.homeDir ? undefined : process.env);
  const configured = typeof env?.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return configured ? path.resolve(configured) : path.join(resolveHomeDir(args), ".codex");
}

/**
 * Every Codex config directory ADE can be holding rollouts in, with the launch
 * identity that writes to each. See `providerConfigHomeDirs`.
 */
export function codexConfigHomeDirs(args: ExternalSessionDiscoveryArgs = {}): ExternalSessionConfigHome[] {
  return providerConfigHomeDirs("codex", codexHomeDir(args), args);
}

/**
 * The homes worth scanning for rollouts. A home with neither a rollout tree nor
 * its own thread store never wrote one (this keeps a Claude preset home, which
 * has `projects/` instead, out of the scan).
 */
function codexTranscriptHomes(args: ExternalSessionDiscoveryArgs): ExternalSessionConfigHome[] {
  return codexConfigHomeDirs(args).filter((home) => (
    safeReadDir(path.join(home.dir, "sessions")).length > 0
    || safeReadDir(path.join(home.dir, "archived_sessions")).length > 0
    || fs.existsSync(path.join(home.dir, CODEX_STATE_DB_BASENAME))
  ));
}

/**
 * Codex spawns subagents with an object-shaped `source`. The state DB stores
 * that column as its JSON serialization, so both representations must classify
 * the same way.
 */
function structuredCodexSource(rawSource: unknown): boolean {
  if (asRecord(rawSource)) return true;
  const text = asString(rawSource);
  return text != null && (text.startsWith("{") || text.startsWith("["));
}

/**
 * What an import list leaves out: runs without a person at a terminal, and the
 * threads DAEX's own chats and helpers start. The state DB filters on the same
 * lists in SQL, so its row ceiling counts sessions that can be listed.
 */
const CODEX_HIDDEN_SOURCES = ["exec", "vscode"];
const CODEX_HIDDEN_ORIGINATORS = ["ade", "ade_desktop", "codex desktop", "codex_exec"];
const CODEX_HIDDEN_ORIGINATOR_PREFIXES = ["codex_sdk", "ade-title"];

const sqlList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(", ");

const CODEX_IMPORTABLE_SOURCE_SQL = `COALESCE(t.agent_role, '') = ''
       AND (t.source IS NULL
            OR (lower(t.source) NOT IN (${sqlList(CODEX_HIDDEN_SOURCES)})
                AND substr(t.source, 1, 1) NOT IN ('{', '[')))`;

const CODEX_IMPORTABLE_ORIGINATOR_SQL = `(t.originator IS NULL
            OR (lower(t.originator) NOT IN (${sqlList(CODEX_HIDDEN_ORIGINATORS)})
                ${CODEX_HIDDEN_ORIGINATOR_PREFIXES
                  .map((prefix) => `AND substr(lower(t.originator), 1, ${prefix.length}) <> '${prefix}'`)
                  .join(" ")}))`;

/**
 * External import is for interactive CLI/user-shell rollouts. Known
 * non-interactive entrypoints are dropped; an unrecognized *string* source is
 * listed anyway, because a new Codex entrypoint silently disappearing from the
 * import list is worse than one extra row the user can ignore.
 */
function isImportableCodexSource(rawSource: unknown, ctx: CodexClassifyContext): boolean {
  if (ctx.includeAdeOwned) return true;
  if (structuredCodexSource(rawSource)) return false;
  const source = asString(rawSource)?.toLowerCase();
  if (!source) return true;
  if (CODEX_HIDDEN_SOURCES.includes(source)) return false;
  if (source === "cli" || source === "user_shell") return true;
  if (!ctx.warnedSources.has(source)) {
    ctx.warnedSources.add(source);
    ctx.logger?.warn?.("external_sessions.codex_unknown_source", { source });
  }
  return true;
}

function isImportableCodexOriginator(originator: string | null): boolean {
  if (!originator) return true;
  const value = originator.toLowerCase();
  return !CODEX_HIDDEN_ORIGINATORS.includes(value)
    && !CODEX_HIDDEN_ORIGINATOR_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function isImportableCodexSession(meta: CodexSessionMeta, ctx: CodexClassifyContext): boolean {
  if (meta.agentRole) return false;
  if (!isImportableCodexSource(meta.source, ctx)) return false;
  return ctx.includeAdeOwned === true || isImportableCodexOriginator(meta.originator);
}

function firstCodexUserText(records: unknown[]): string | null {
  const canonical = records.filter(isCanonicalCodexUserRecord);
  return canonical.length
    ? firstUserTextFromRecords(canonical)
    : firstUserTextFromRecords(records);
}

function codexApprovalPolicy(payload: Record<string, unknown>): AgentChatCodexApprovalPolicy | null {
  const value = (
    asString(payload.approval_policy)
    ?? asString(payload.approvalPolicy)
    ?? ""
  ).toLowerCase();
  if (value === "untrusted" || value === "on-request" || value === "on-failure" || value === "never") {
    return value;
  }
  return null;
}

function codexSandbox(payload: Record<string, unknown>): AgentChatCodexSandbox | null {
  const sandbox = asRecord(payload.sandbox_policy) ?? asRecord(payload.sandboxPolicy);
  const value = (
    asString(sandbox?.type)
    ?? asString(payload.sandbox_mode)
    ?? asString(payload.sandboxMode)
    ?? ""
  ).toLowerCase();
  if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") {
    return value;
  }
  return null;
}

function codexPermissionMode(
  approvalPolicy: AgentChatCodexApprovalPolicy | null,
  sandbox: AgentChatCodexSandbox | null,
): AgentChatPermissionMode | null {
  if (approvalPolicy === "never" && sandbox === "danger-full-access") return "full-auto";
  if (approvalPolicy === "untrusted" && sandbox === "workspace-write") return "edit";
  if (approvalPolicy === "on-request" && sandbox === "workspace-write") return "default";
  if (approvalPolicy === "on-request" && sandbox === "read-only") return "plan";
  return null;
}

function codexLaunchFromRecords(records: unknown[]): TerminalResumeLaunchConfig | null {
  let launch: TerminalResumeLaunchConfig | null = null;
  for (const item of records) {
    const record = asRecord(item);
    if (asString(record?.type)?.toLowerCase() !== "turn_context") continue;
    const payload = asRecord(record?.payload);
    if (!payload) continue;
    const model = asString(payload.model) ?? asString(payload.model_id) ?? asString(payload.modelId);
    const reasoningEffort = asString(payload.effort)
      ?? asString(payload.reasoning_effort)
      ?? asString(payload.reasoningEffort);
    const approvalPolicy = codexApprovalPolicy(payload);
    const sandbox = codexSandbox(payload);
    const permissionMode = codexPermissionMode(approvalPolicy, sandbox);
    const serviceTier = (asString(payload.service_tier) ?? asString(payload.serviceTier) ?? "").toLowerCase();
    const next: TerminalResumeLaunchConfig = {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(approvalPolicy ? { codexApprovalPolicy: approvalPolicy } : {}),
      ...(sandbox ? { codexSandbox: sandbox } : {}),
      ...(approvalPolicy && sandbox ? { codexConfigSource: "flags" as const } : {}),
      ...(serviceTier === "fast" ? { fastMode: true } : {}),
      ...(serviceTier === "default" || serviceTier === "standard" ? { fastMode: false } : {}),
      ...(serviceTier && serviceTier !== "fast" && serviceTier !== "default" && serviceTier !== "standard"
        ? { fastMode: null }
        : {}),
    };
    if (Object.keys(next).length) launch = { ...(launch ?? {}), ...next };
  }
  return launch;
}

async function latestCodexLaunchFromFile(
  filePath: string,
  logger: ExternalSessionDiscoveryArgs["logger"],
): Promise<TerminalResumeLaunchConfig | null> {
  let launch: TerminalResumeLaunchConfig | null = null;
  const scan = await scanJsonlBackward(filePath, {
    markers: ["turn_context"],
    visit: (record) => {
      const older = codexLaunchFromRecords([record]);
      if (older) launch = { ...older, ...(launch ?? {}) };
      return Boolean(
        launch?.model?.trim()
        && launch.reasoningEffort?.trim()
        && launch.codexApprovalPolicy
        && launch.codexSandbox,
      );
    },
  });
  if (scan?.truncated) {
    logger?.warn?.("external_sessions.codex_launch_scan_truncated", {
      filePath,
      bytesScanned: scan.bytesScanned,
      fileSize: scan.size,
    });
  }
  return launch;
}

async function codexLaunchForSeed(
  filePath: string,
  prefixLaunch: TerminalResumeLaunchConfig | null,
  exactLookup: boolean,
  logger: ExternalSessionDiscoveryArgs["logger"],
): Promise<TerminalResumeLaunchConfig | null> {
  if (!exactLookup) return prefixLaunch;
  const latestLaunch = await latestCodexLaunchFromFile(filePath, logger);
  if (latestLaunch) return latestLaunch;
  if (!prefixLaunch) return null;
  const fallback: TerminalResumeLaunchConfig = {
    ...(prefixLaunch.model !== undefined ? { model: prefixLaunch.model } : {}),
    ...(prefixLaunch.reasoningEffort !== undefined ? { reasoningEffort: prefixLaunch.reasoningEffort } : {}),
    ...(prefixLaunch.fastMode !== undefined ? { fastMode: prefixLaunch.fastMode } : {}),
    ...(prefixLaunch.codexFastMode !== undefined ? { codexFastMode: prefixLaunch.codexFastMode } : {}),
  };
  return Object.keys(fallback).length ? fallback : null;
}

function idFromCodexFilename(filePath: string): string | null {
  const base = path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/u, "");
  const match = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu);
  return match?.[1] ?? null;
}

/**
 * Resolve a Codex rollout file path by session/thread id with NO originator
 * filtering. Mirrors codex's own filename-suffix lookup; returns the newest
 * match or null.
 */
export function findCodexRolloutPathBySessionId(
  sessionId: string,
  args: ExternalSessionDiscoveryArgs = {},
): string | null {
  const lookupId = sessionId.trim();
  if (!lookupId) return null;
  const sessionsDir = path.join(codexHomeDir(args), "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  const candidates = collectRecentCodexSessionCandidates(sessionsDir, 1, lookupId);
  return candidates[0]?.filePath ?? null;
}

/**
 * Asynchronous, bounded counterpart for hot brain paths.
 */
export async function findCodexRolloutPathBySessionIdAsync(
  sessionId: string,
  args: ExternalSessionDiscoveryArgs = {},
): Promise<string | null> {
  return lookupCodexRollout(sessionId, codexHomeDir(args));
}

/** A move must distinguish an empty destination from a search with no safe winner. */
export async function findCodexRolloutForTransfer(threadId: string, home: string, createdAt: number | null) {
  return lookupCodexRollout(threadId, home, { createdAt });
}

async function lookupCodexRollout(
  sessionId: string,
  home: string,
  resume?: { createdAt: number | null },
): Promise<string | null> {
  const lookupId = sessionId.trim();
  if (!lookupId) return null;
  const sessionsDir = path.join(home, "sessions");
  // UUIDv7 gives the earliest possible creation day (allow a timezone
  // boundary). A restore can put another copy on any later day.
  const firstDay = resume?.createdAt == null ? null
    : new Date(resume.createdAt - 86_400_000).toISOString().slice(0, 10);
  const readDir = async (directory: string): Promise<fs.Dirent[]> => {
    try {
      return await fs.promises.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (resume && !(directory === sessionsDir && (error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
      return [];
    }
  };
  const sortedDirs = async (directory: string, pattern: RegExp): Promise<string[]> => {
    const entries = await readDir(directory);
    return entries
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a));
  };

  const matches: Array<{ filePath: string; mtimeMs: number }> = [];
  let scannedEntries = 0;
  for (const year of await sortedDirs(sessionsDir, /^\d{4}$/u)) {
    if (firstDay && year < firstDay.slice(0, 4)) break;
    const yearDir = path.join(sessionsDir, year);
    for (const month of await sortedDirs(yearDir, /^\d{2}$/u)) {
      if (firstDay && `${year}-${month}` < firstDay.slice(0, 7)) break;
      const monthDir = path.join(yearDir, month);
      for (const day of await sortedDirs(monthDir, /^\d{2}$/u)) {
        if (firstDay && `${year}-${month}-${day}` < firstDay) break;
        const dayDir = path.join(monthDir, day);
        for (const entry of await readDir(dayDir)) {
          scannedEntries += 1;
          if (scannedEntries > 10_000) break;
          if (
            !entry.isFile()
            || (!entry.name.endsWith(".jsonl") && !entry.name.endsWith(".jsonl.zst"))
            || !matchesCodexLookup(entry.name, lookupId)
          ) continue;
          const filePath = path.join(dayDir, entry.name);
          try {
            const stat = await fs.promises.stat(filePath);
            matches.push({ filePath, mtimeMs: stat.mtimeMs });
          } catch (error) {
            // A rollout can be pruned while its directory is being scanned.
            if (resume) throw error;
          }
        }
        if (scannedEntries > 10_000) break;
      }
      if (scannedEntries > 10_000) break;
    }
    if (scannedEntries > 10_000) break;
  }
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // An incomplete search or a tie has no safe winner. Let the caller
  // recover from the transcript instead of reviving an arbitrary copy.
  if (resume && (scannedEntries > 10_000 || (matches.length > 1 && matches[0]!.mtimeMs === matches[1]!.mtimeMs))) {
    throw new Error("DAEX couldn't determine which Codex history is current. The conversation was left in place.");
  }
  return matches[0]?.filePath ?? null;
}

/** Bounded even for a large compressed archive. */
export async function readCodexPrefix(file: string, size: number, max = 512 * 1024): Promise<string | null> {
  let prefix: string;
  if (file.endsWith(".zst")) {
    const decompressed = await readZstdPrefix(file, size, max, max);
    if (!decompressed) return null;
    prefix = decompressed.text;
  } else {
    const handle = await fs.promises.open(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(max, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      prefix = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  return prefix;
}

export function codexRolloutStartsWithThread(prefix: string, threadId: string): boolean {
  const first = safeParseJson(prefix.split("\n", 1)[0] ?? "");
  return parseCodexSessionMetaFromRecord(first)?.id === threadId;
}

/**
 * Codex's id lookup can miss a restored rollout even when the file is intact.
 * A resume by path takes precedence over threadId, so neither the filename nor
 * a path returned by another account is sufficient. Check the first record
 * (forks can contain the parent's metadata later) in this launch's own home.
 */
export async function verifiedCodexResumePath(
  threadId: string,
  codexHome: string,
  createdAt: number | null,
): Promise<string | null> {
  try {
    const file = await lookupCodexRollout(threadId, codexHome, { createdAt });
    if (!file || !matchesCodexLookup(path.basename(file), threadId)) return null;
    // The filesystem may spell this directory "Sessions". Use its real
    // spelling without folding distinct account paths on case-sensitive disks.
    const sessions = path.join(codexHome, "sessions");
    const [root, actual, dir, stat] = await Promise.all([
      fs.promises.realpath(sessions), fs.promises.realpath(file),
      fs.promises.lstat(sessions), fs.promises.lstat(file),
    ]);
    // Accept a symlinked config home, never a file or folder redirected out of it.
    if (!dir.isDirectory() || !stat.isFile()) return null;
    const relative = path.relative(sessions, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || path.join(root, relative) !== actual) return null;
    const prefix = await readCodexPrefix(actual, stat.size);
    return prefix && codexRolloutStartsWithThread(prefix, threadId) ? actual : null;
  } catch {
    // An unreadable or concurrently removed rollout is never a resume target.
    return null;
  }
}

function asDbEpochMs(value: unknown): number | null {
  if (typeof value === "bigint") return Number(value);
  return asEpochMs(value);
}

type CodexThreadRow = {
  id: string;
  rolloutPath: string;
  cwd: string | null;
  source: unknown;
  originator: string | null;
  agentRole: string | null;
  name: string | null;
  createdAt: number | null;
  updatedAt: number | null;
};

function codexThreadRow(value: unknown): CodexThreadRow | null {
  const record = asRecord(value);
  const id = asString(record?.id);
  const rolloutPath = asString(record?.rolloutPath);
  if (!record || !id || !rolloutPath) return null;
  return {
    id,
    rolloutPath,
    cwd: normalizeProviderCwd(asString(record.cwd)),
    source: record.source,
    originator: asString(record.originator),
    agentRole: asString(record.agentRole),
    name: asString(record.name),
    createdAt: asDbEpochMs(record.createdAtMs),
    updatedAt: asDbEpochMs(record.updatedAtMs),
  };
}

/**
 * Top-level threads only: every row in `thread_spawn_edges` is a spawned
 * subagent, and the DB knows about children whose own `session_meta` carries no
 * parent id at all. `archived` rollouts move out of `sessions/`, so excluding
 * them here matches what the file scan can see.
 */
const CODEX_TOP_LEVEL_THREAD_WHERE = `t.archived = 0
       AND NOT EXISTS (
             SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id = t.id
           )`;

export const CODEX_IMPORTABLE_THREAD_WHERE = `${CODEX_TOP_LEVEL_THREAD_WHERE}
       AND ${CODEX_IMPORTABLE_SOURCE_SQL}`;

export const CODEX_THREAD_UPDATED_AT_MS_SQL = "COALESCE(NULLIF(t.updated_at_ms, 0), t.updated_at * 1000)";

function codexThreadRowsSql(exactLookup: boolean, hasOriginatorCol: boolean, includeAdeOwned: boolean): string {
  return `
    SELECT t.id AS id,
           t.rollout_path AS rolloutPath,
           t.cwd AS cwd,
           t.source AS source,
           ${hasOriginatorCol ? "t.originator AS originator," : "NULL AS originator,"}
           t.agent_role AS agentRole,
           t.name AS name,
           COALESCE(NULLIF(t.created_at_ms, 0), t.created_at * 1000) AS createdAtMs,
           ${CODEX_THREAD_UPDATED_AT_MS_SQL} AS updatedAtMs
      FROM threads t
     WHERE ${includeAdeOwned ? CODEX_TOP_LEVEL_THREAD_WHERE : CODEX_IMPORTABLE_THREAD_WHERE}
       ${!includeAdeOwned && hasOriginatorCol ? `AND ${CODEX_IMPORTABLE_ORIGINATOR_SQL}` : ""}
       ${exactLookup ? "AND t.id = ?" : ""}
     ORDER BY updatedAtMs DESC, t.id DESC
     LIMIT ?
  `;
}

const CODEX_THREAD_TEXT_SQL = `
  SELECT substr(t.preview, 1, ?) AS preview,
         substr(t.first_user_message, 1, ?) AS firstUserMessage,
         substr(t.title, 1, ?) AS title
    FROM threads t
   WHERE t.id = ?
`;

function codexStateDbHasThreads(db: DatabaseSyncType): boolean {
  try {
    return db.prepare("SELECT 1 AS present FROM threads LIMIT 1").get() != null;
  } catch {
    return false;
  }
}

function codexThreadTextPreview(db: DatabaseSyncType, id: string): string | null {
  try {
    const row = asRecord(db.prepare(CODEX_THREAD_TEXT_SQL).get(
      CODEX_STATE_DB_TEXT_MAX_CHARS,
      CODEX_STATE_DB_TEXT_MAX_CHARS,
      CODEX_STATE_DB_TEXT_MAX_CHARS,
      id,
    ));
    // Clean each candidate individually so a guidance-only `preview` falls
    // through to `firstUserMessage` / `title` instead of hiding them.
    return clipExternalSessionText(asString(row?.preview))
      ?? clipExternalSessionText(asString(row?.firstUserMessage))
      ?? clipExternalSessionText(asString(row?.title));
  } catch {
    return null;
  }
}

/**
 * Resolves a DB-recorded rollout path to the actual file on disk, including
 * `.jsonl.zst` when Codex compressed a `.jsonl` rollout in place. Returns null
 * when no rollout file exists on disk.
 */
function resolveCodexRolloutOnDisk(
  codexDir: string,
  rolloutPath: string,
  allowArchived = false,
): { filePath: string; mtimeMs: number; size: number } | null {
  const candidates: string[] = [rolloutPath];
  if (rolloutPath.endsWith(".jsonl")) candidates.push(`${rolloutPath}.zst`);
  if (allowArchived) {
    const archived = path.join(codexDir, "archived_sessions", path.basename(rolloutPath));
    candidates.push(archived);
    if (archived.endsWith(".jsonl")) candidates.push(`${archived}.zst`);
  }
  for (const candidate of candidates) {
    const stat = safeStat(candidate);
    if (stat?.isFile()) {
      return { filePath: candidate, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
    }
  }
  return null;
}

function isCodexForkContinuation(row: CodexThreadRow, forkedAtById: Map<string, number>): boolean {
  const forkedAt = forkedAtById.get(row.id);
  return forkedAt != null && (row.updatedAt ?? 0) <= forkedAt;
}

async function codexSeedsFromStateDb(
  args: ExternalSessionDiscoveryArgs,
  codexDir: string,
  limit: number,
  lookupId: string | null,
  ctx: CodexClassifyContext,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<CodexRecordSeed[] | null> {
  const db = openExternalSessionDb(path.join(codexDir, CODEX_STATE_DB_BASENAME), args.logger);
  if (!db) return null;
  if (ctx.scanStats) ctx.scanStats.filesRead += 1;
  try {
    const hasOriginatorCol = hasColumn(db, "threads", "originator");
    const statement = db.prepare(codexThreadRowsSql(lookupId != null, hasOriginatorCol, ctx.includeAdeOwned === true));
    const rowIter = (lookupId != null
      ? statement.iterate(lookupId, CODEX_STATE_DB_ROW_CEILING)
      : statement.iterate(CODEX_STATE_DB_ROW_CEILING)) as IterableIterator<Record<string, unknown>>;

    const forkedAtById = new Map<string, number>();
    const forkSeedsByParent = new Map<string, CodexRecordSeed[]>();
    const seeds: CodexRecordSeed[] = [];
    let sawAnyRow = false;
    for (const rawRow of rowIter) {
      sawAnyRow = true;
      if (seeds.length >= limit) break;
      const y = yielder.maybeYield();
      if (y) await y;
      const row = codexThreadRow(rawRow);
      if (!row) continue;
      if (row.agentRole) continue;
      if (!isImportableCodexSource(row.source, ctx)) continue;
      if (!ctx.includeAdeOwned && row.originator && !isImportableCodexOriginator(row.originator)) continue;
      if (!cwdIsInScope(row.cwd, args.scopeRoots)) continue;

      // Threads with no rollout file on disk (neither .jsonl nor .jsonl.zst) must not be offered.
      const onDisk = resolveCodexRolloutOnDisk(codexDir, row.rolloutPath);
      if (!onDisk) continue;

      const parsed = await readCodexRolloutCached(onDisk.filePath, onDisk.size, onDisk.mtimeMs, ctx.scanStats);
      const meta = parsed?.meta ?? null;
      if (meta && !isImportableCodexSession(meta, ctx)) continue;

      const forkedFromId = meta?.forkedFromId ?? null;
      if (forkedFromId) {
        const forkedAt = row.createdAt ?? meta?.createdAt;
        if (forkedAt != null) {
          forkedAtById.set(forkedFromId, Math.max(forkedAtById.get(forkedFromId) ?? 0, forkedAt));
        }
      }

      if (isCodexForkContinuation(row, forkedAtById)) {
        const absorbing = forkSeedsByParent.get(row.id) ?? [];
        for (const forkSeed of absorbing) {
          forkSeed.lineageIds = [...new Set([...(forkSeed.lineageIds ?? []), row.id])];
        }
        if (forkedFromId && absorbing.length) {
          forkSeedsByParent.set(forkedFromId, [
            ...(forkSeedsByParent.get(forkedFromId) ?? []),
            ...absorbing,
          ]);
        }
        continue;
      }

      const seed: CodexRecordSeed = {
        id: row.id,
        rolloutPath: onDisk.filePath,
        cwd: row.cwd ?? meta?.cwd ?? null,
        title: row.name ?? meta?.title ?? null,
        createdAt: row.createdAt ?? parsed?.createdAt ?? null,
        updatedAt: row.updatedAt,
        mtimeMs: onDisk.mtimeMs,
        size: onDisk.size,
        parsed,
        fallbackPreview: parsed?.preview ? null : codexThreadTextPreview(db, row.id),
      };
      seeds.push(seed);
      if (forkedFromId) {
        const siblings = forkSeedsByParent.get(forkedFromId) ?? [];
        siblings.push(seed);
        forkSeedsByParent.set(forkedFromId, siblings);
      }
    }
    if (!sawAnyRow && !codexStateDbHasThreads(db)) return null;
    return seeds;
  } catch (error) {
    // A damaged page fails in the middle of the rows. The rollout files still hold every session.
    args.logger?.warn?.("external_sessions.codex_state_db_query_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    closeExternalSessionDb(db);
  }
}

/** The originators DAEX's own chats give their app-server (`clientInfo.name`). Its title and fork helpers use other names. */
const DAEX_CHAT_ORIGINATORS: ReadonlySet<string> = new Set(["ade", "ade_desktop"]);

/** The parent a spawned thread's own `session_meta.source` names, or null. */
function codexSourceParentThreadId(rawSource: unknown): string | null {
  const text = asString(rawSource);
  const source = asRecord(rawSource) ?? (text?.startsWith("{") ? asRecord(safeParseJson(text)) : null);
  return asString(asRecord(asRecord(source?.subagent)?.thread_spawn)?.parent_thread_id);
}

/**
 * The threads DAEX's own chats ran, for a recovery. Supports both plain `.jsonl`
 * and compressed `.jsonl.zst` rollouts (archived included).
 */
async function codexRecoverySeeds(
  args: ExternalSessionDiscoveryArgs,
  codexDir: string,
  limit: number,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<CodexRecordSeed[]> {
  const db = openExternalSessionDb(path.join(codexDir, CODEX_STATE_DB_BASENAME), args.logger);
  if (!db) return [];
  if (args.scanStats) args.scanStats.filesRead += 1;
  try {
    const hasOriginatorCol = hasColumn(db, "threads", "originator");
    const parentId = args.recovery?.parentSessionId ?? null;
    const [where, params] = lookupId
      ? ["t.id = ?", [lookupId]]
      : parentId
        ? ["e.parent_thread_id = ?", [parentId]]
        : ["e.child_thread_id IS NULL AND COALESCE(t.agent_role, '') = ''", []];
    const rows = db.prepare(`
      SELECT t.id AS id, t.rollout_path AS rolloutPath, t.cwd AS cwd, t.source AS source,
             ${hasOriginatorCol ? "t.originator AS originator," : "NULL AS originator,"}
             t.agent_role AS agentRole, t.name AS name,
             COALESCE(NULLIF(t.created_at_ms, 0), t.created_at * 1000) AS createdAtMs,
             ${CODEX_THREAD_UPDATED_AT_MS_SQL} AS updatedAtMs,
             e.parent_thread_id AS parentThreadId
        FROM threads t
        LEFT JOIN thread_spawn_edges e ON e.child_thread_id = t.id
       WHERE ${where}
       ORDER BY updatedAtMs DESC, t.id DESC
       LIMIT ?
    `).all(...params, CODEX_STATE_DB_ROW_CEILING);
    const seeds: CodexRecordSeed[] = [];
    let unproven = 0;
    for (const raw of rows) {
      if (seeds.length >= limit) break;
      const y = yielder.maybeYield();
      if (y) await y;
      const row = codexThreadRow(raw);
      if (!row || !cwdIsInScope(row.cwd, args.scopeRoots) || args.recovery?.isHeld?.(row.id)) continue;
      if (row.originator && !DAEX_CHAT_ORIGINATORS.has(row.originator.toLowerCase())) continue;
      const onDisk = resolveCodexRolloutOnDisk(codexDir, row.rolloutPath, true);
      if (!onDisk) {
        unproven += 1;
        continue;
      }
      const parsed = await readCodexRolloutCached(onDisk.filePath, onDisk.size, onDisk.mtimeMs, args.scanStats);
      const meta = parsed?.meta ?? null;
      if (!meta || meta.id !== row.id) {
        unproven += 1;
        continue;
      }
      if (!DAEX_CHAT_ORIGINATORS.has(meta.originator?.toLowerCase() ?? "")) continue;
      const storeParent = asString(asRecord(raw)?.parentThreadId);
      const ownParent = codexSourceParentThreadId(meta.source) ?? codexSourceParentThreadId(row.source);
      if (storeParent && ownParent && storeParent !== ownParent) continue;
      const parentSessionId = storeParent ?? ownParent;
      if (!parentSessionId && (row.agentRole || meta.agentRole || structuredCodexSource(meta.source))) continue;
      if (!lookupId && !parentId && parentSessionId) continue;
      seeds.push({
        id: row.id,
        rolloutPath: onDisk.filePath,
        cwd: row.cwd ?? meta.cwd,
        title: row.name ?? meta.title,
        createdAt: row.createdAt ?? parsed?.createdAt ?? null,
        updatedAt: row.updatedAt,
        mtimeMs: onDisk.mtimeMs,
        size: onDisk.size,
        parsed,
        fallbackPreview: null,
        recoveryOrigin: { startedBy: "daex", parentSessionId },
      });
    }
    if (unproven) args.logger?.warn?.("external_sessions.codex_recovery_unproven", { count: unproven });
    return seeds;
  } catch (error) {
    args.logger?.warn?.("external_sessions.codex_state_db_query_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    closeExternalSessionDb(db);
  }
}

/**
 * Pre-state-DB discovery: walk `sessions/YYYY/MM/DD` and classify each rollout
 * from its `session_meta` prefix. Only reachable when the state DB is missing,
 * unreadable, or shaped differently than this build expects.
 */
async function codexSeedsFromFiles(
  sessionsDir: string,
  limit: number,
  lookupId: string | null,
  scopeRoots: string[] | null | undefined,
  ctx: CodexClassifyContext,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<CodexRecordSeed[]> {
  if (!fs.existsSync(sessionsDir)) return [];
  const scoped = Boolean(scopeRoots?.length);
  const scanLimit = Math.max(CODEX_RECENT_SCAN_FLOOR, limit * 20);
  const candidates = scoped
    ? collectCodexSessionCandidates(sessionsDir, lookupId)
    : collectRecentCodexSessionCandidates(sessionsDir, scanLimit, lookupId);
  const seedsById = new Map<string, CodexRecordSeed>();

  for (const candidate of candidates) {
    const y = yielder.maybeYield();
    if (y) await y;
    const parsed = await readCodexRolloutCached(candidate.filePath, candidate.size, candidate.mtimeMs, ctx.scanStats);
    const meta = parsed?.meta ?? null;
    const compressed = candidate.filePath.endsWith(".jsonl.zst");
    if (!compressed && !meta) continue;
    if (meta && !isImportableCodexSession(meta, ctx)) continue;
    const id = meta?.id ?? idFromCodexFilename(candidate.filePath);
    if (!id || (lookupId && id !== lookupId)) continue;
    if (!cwdIsInScope(meta?.cwd ?? null, scopeRoots)) continue;
    const existing = seedsById.get(id);
    if (existing && existing.mtimeMs >= candidate.mtimeMs) continue;
    seedsById.set(id, {
      id,
      rolloutPath: candidate.filePath,
      cwd: meta?.cwd ?? null,
      title: meta?.title ?? null,
      createdAt: parsed?.createdAt ?? null,
      updatedAt: null,
      mtimeMs: candidate.mtimeMs,
      size: candidate.size,
      parsed,
      fallbackPreview: null,
    });
  }

  const seedLimit = scoped ? limit : Math.max(limit * EXTERNAL_SESSION_READ_BUDGET_MULTIPLIER, limit);
  return Array.from(seedsById.values())
    .sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id))
    .slice(0, seedLimit);
}

async function codexRecordFromSeed(
  seed: CodexRecordSeed,
  indexed: CodexIndexEntry | undefined,
  exactLookup: boolean,
  logger: ExternalSessionDiscoveryArgs["logger"],
): Promise<ExternalSessionDiscoveryRecord> {
  const parsed = seed.parsed;
  const updatedAt = Math.max(seed.updatedAt ?? 0, indexed?.updatedAt ?? 0, seed.mtimeMs);
  const launch = await codexLaunchForSeed(seed.rolloutPath, parsed?.launch ?? null, exactLookup, logger);
  const record = recordWithFile({
    provider: "codex",
    id: seed.id,
    cwd: seed.cwd,
    title: cleanSessionTitle(seed.title) ?? parsed?.title ?? indexed?.title ?? null,
    preview: parsed?.preview ?? seed.fallbackPreview,
    ...(parsed?.messages ? { messages: parsed.messages } : {}),
    createdAt: seed.createdAt ?? parsed?.createdAt ?? null,
    updatedAt: updatedAt || null,
    messageCount: parsed?.messageCount ?? null,
    launch,
    filePath: seed.rolloutPath,
    sourceMtimeMs: seed.mtimeMs,
    sizeBytes: seed.size,
  });
  if (seed.lineageIds?.length) record.lineageIds = seed.lineageIds;
  if (seed.recoveryOrigin) record.recoveryOrigin = seed.recoveryOrigin;
  return record;
}

export async function discoverCodexSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
  const lookupId = args.sessionId?.trim() || null;
  const ctx: CodexClassifyContext = {
    logger: args.logger,
    scanStats: args.scanStats,
    warnedSources: new Set(),
    includeAdeOwned: args.includeAdeOwned === true,
  };
  const yielder = createBatchYielder(args.scanStats);
  try {
    type HomeSeed = {
      seed: CodexRecordSeed;
      configHome: ExternalSessionConfigHome;
      index: Map<string, CodexIndexEntry>;
      stamp: number;
    };
    const byId = new Map<string, HomeSeed>();
    for (const configHome of codexTranscriptHomes(args)) {
      const y = yielder.maybeYield();
      if (y) await y;
      const index = readCodexIndex(path.join(configHome.dir, "session_index.jsonl"));
      const seeds = args.recovery
        ? await codexRecoverySeeds(args, configHome.dir, limit, lookupId, yielder)
        : (await codexSeedsFromStateDb(args, configHome.dir, limit, lookupId, ctx, yielder))
          ?? (await codexSeedsFromFiles(path.join(configHome.dir, "sessions"), limit, lookupId, args.scopeRoots, ctx, yielder));
      for (const seed of seeds) {
        const stamp = Math.max(seed.updatedAt ?? 0, seed.mtimeMs);
        const existing = byId.get(seed.id);
        if (existing && existing.stamp >= stamp) continue;
        byId.set(seed.id, { seed, configHome, index, stamp });
      }
    }

    const records: ExternalSessionDiscoveryRecord[] = [];
    for (const { seed, configHome, index } of byId.values()) {
      const y = yielder.maybeYield();
      if (y) await y;
      const record = await codexRecordFromSeed(seed, index.get(seed.id), lookupId != null, args.logger);
      record.configHome = configHome;
      records.push(record);
    }

    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}
