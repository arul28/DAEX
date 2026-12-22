import path from "node:path";
import { qwenConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  createFileRecordCache,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  readFilePrefix,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import {
  acpDiscoveryRecord,
  collectNewestSessions,
  compact,
  expandHomePath,
  neutralRecord,
  readJsonlWindow,
  safeLookupId,
  startsWithAdeGuidance,
  summarizeNeutralRecords,
  type NeutralSessionRecord,
} from "./discoverAcpShared";

/**
 * Qwen Code (verified against 0.22.3) keeps one JSONL per session at
 * `<runtime>/projects/<sanitizeCwd(projectRoot)>/chats/<sessionId>.jsonl`, with
 * a `<sessionId>.runtime.json` sidecar (`work_dir`) while the CLI runs.
 *
 * `<runtime>` is Qwen's own `Storage.getRuntimeBaseDir()`: `QWEN_RUNTIME_DIR`,
 * else `QWEN_HOME`, else `~/.qwen`. Both env values accept a leading `~`.
 *
 * Records share one envelope — `{ uuid, parentUuid, sessionId, timestamp,
 * type: user|assistant|tool_result|system, cwd, provenance, message }`. Text
 * lives in `message.parts[].text` (Gemini-style parts; assistant role is
 * `"model"`, reasoning parts carry `thought: true`).
 */
export function qwenSessionRoot(args: Pick<ExternalSessionDiscoveryArgs, "homeDir" | "env">): string {
  const env = args.env ?? process.env;
  const homeDir = resolveHomeDir(args);
  const runtimeDir = env.QWEN_RUNTIME_DIR?.trim();
  if (runtimeDir) return expandHomePath(runtimeDir, homeDir);
  const qwenHome = env.QWEN_HOME?.trim();
  if (qwenHome) return expandHomePath(qwenHome, homeDir);
  return qwenConfigHome({ env: {}, homeDir });
}

/** Qwen's `sanitizeCwd`: lowercased on Windows, every non-alphanumeric to `-`. */
export function qwenProjectSlugForCwd(cwd: string): string {
  const normalized = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  return normalized.replace(/[^a-zA-Z0-9]/gu, "-");
}

function qwenPartsText(message: Record<string, unknown> | null): string | null {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const text = parts
    .map(asRecord)
    .filter((part): part is Record<string, unknown> => part != null && part.thought !== true)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((value) => value.trim().length > 0)
    .join("\n");
  return text || null;
}

/** A user record the person typed, as opposed to one Qwen injected. */
export function isQwenPromptRecord(record: Record<string, unknown>): boolean {
  if (record.type !== "user") return false;
  const provenance = asString(record.provenance);
  return provenance == null || provenance === "real_user";
}

function neutralQwenRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  const message = asRecord(record.message);
  if (isQwenPromptRecord(record)) return neutralRecord("user", qwenPartsText(message), asString(record.timestamp));
  if (record.type === "assistant") return neutralRecord("assistant", qwenPartsText(message), asString(record.timestamp));
  return null;
}

function systemSubtype(record: Record<string, unknown>): string | null {
  return record.type === "system" ? asString(record.subtype) : null;
}

type QwenCandidate = ExternalSessionFileCandidate<{ id: string }>;

function listQwenCandidates(
  projectsDir: string,
  scopeRoots: readonly string[] | null | undefined,
  lookupId: string | null,
): QwenCandidate[] {
  const candidates: QwenCandidate[] = [];
  for (const projectEntry of safeReadDir(projectsDir)) {
    if (!projectEntry.isDirectory()) continue;
    // The folder is Qwen's lossy slug of the project root. It cannot be turned
    // back into a path, but a slug that does not start with a scope root's slug
    // cannot hold a session inside it, so those folders are skipped unopened.
    if (!slugMatchesScopeRoots(projectEntry.name, scopeRoots, qwenProjectSlugForCwd)) continue;
    const chatsDir = path.join(projectsDir, projectEntry.name, "chats");
    const fileNames = lookupId
      ? [`${lookupId}.jsonl`]
      : safeReadDir(chatsDir)
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name);
    for (const fileName of fileNames) {
      const id = path.basename(fileName, ".jsonl");
      if (!id) continue;
      const candidate = sessionFileCandidate(path.join(chatsDir, fileName), { id });
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
}

function runtimeWorkDir(sessionFile: string): string | null {
  const sidecar = sessionFile.replace(/\.jsonl$/u, ".runtime.json");
  const text = readFilePrefix(sidecar, 64 * 1024);
  return text ? asString(asRecord(safeParseJson(text))?.work_dir) : null;
}

type CachedQwenSession = {
  skip: boolean;
  isAdeChat: boolean;
  id: string;
  cwd: string | null;
  title: string | null;
  preview: string | null;
  messages: ReturnType<typeof summarizeNeutralRecords>["messages"];
  createdAt: number | null;
  updatedAt: number | null;
  messageCount: number | null;
  model: string | null;
};

const qwenSessionCache = createFileRecordCache<CachedQwenSession>(4_000);

function readQwenSessionCached(
  candidate: QwenCandidate,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): CachedQwenSession {
  const hit = qwenSessionCache.get(candidate.filePath, candidate.size, candidate.mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  const window = readJsonlWindow(candidate.filePath, candidate.size);
  const head = window.head;
  const tail = window.tail;
  const everything = window.all ?? [...head, ...tail];

  const recordCwd = [...tail].reverse().map((record) => asString(record.cwd)).find(Boolean)
    ?? head.map((record) => asString(record.cwd)).find(Boolean)
    ?? runtimeWorkDir(candidate.filePath);
  const cwd = normalizeProviderCwd(recordCwd);

  const hasAttribution = head.some((record) => systemSubtype(record) === "attribution_snapshot");
  const firstPrompt = head.find(isQwenPromptRecord);
  const isAdeChat = !hasAttribution && startsWithAdeGuidance(qwenPartsText(asRecord(firstPrompt?.message)));

  const summary = summarizeNeutralRecords("qwen", {
    head: compact(head.map(neutralQwenRecord)),
    tail: compact(tail.map(neutralQwenRecord)),
    all: window.all ? compact(window.all.map(neutralQwenRecord)) : null,
  });
  if (!summary.hasPrompt) {
    const entry: CachedQwenSession = {
      skip: true, isAdeChat, id: candidate.id, cwd, title: null, preview: null,
      messages: [], createdAt: null, updatedAt: null, messageCount: null, model: null,
    };
    qwenSessionCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
    return entry;
  }

  const customTitle = everything
    .filter((record) => systemSubtype(record) === "custom_title")
    .map((record) => asString(asRecord(record.systemPayload)?.customTitle))
    .filter(Boolean)
    .at(-1);
  const model = everything
    .map((record) => (
      systemSubtype(record) === "session_model"
        ? asString(asRecord(record.systemPayload)?.modelId)
        : record.type === "assistant" ? asString(record.model) : null
    ))
    .filter((value): value is string => Boolean(value))
    .at(-1);
  const lastAt = [...tail].reverse().map((record) => asEpochMs(record.timestamp)).find((value) => value != null);

  const entry: CachedQwenSession = {
    skip: false,
    isAdeChat,
    id: asString(head[0]?.sessionId) ?? candidate.id,
    cwd,
    title: cleanSessionTitle(customTitle),
    preview: summary.preview,
    messages: summary.messages,
    createdAt: head.map((record) => asEpochMs(record.timestamp)).find((value) => value != null) ?? null,
    updatedAt: Math.max(lastAt ?? 0, candidate.mtimeMs) || null,
    messageCount: summary.messageCount,
    model: model ?? null,
  };
  qwenSessionCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
  return entry;
}

function qwenRecordFromCandidate(
  candidate: QwenCandidate,
  scopeRoots: readonly string[] | null | undefined,
  includeAdeOwned: boolean,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): ExternalSessionDiscoveryRecord | null {
  const parsed = readQwenSessionCached(candidate, scanStats);
  if (parsed.skip) return null;
  if (!cwdIsInScope(parsed.cwd, scopeRoots)) return null;
  if (!includeAdeOwned && parsed.isAdeChat) return null;

  return acpDiscoveryRecord({
    provider: "qwen",
    id: parsed.id,
    cwd: parsed.cwd,
    title: parsed.title,
    preview: parsed.preview,
    messages: parsed.messages,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    messageCount: parsed.messageCount,
    launch: parsed.model ? { model: parsed.model } : null,
    filePath: candidate.filePath,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** Lists Qwen sessions from the provider's own on-disk store. */
export async function discoverQwenSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const projectsDir = path.join(qwenSessionRoot(args), "projects");
  return collectNewestSessions({
    candidates: listQwenCandidates(projectsDir, args.scopeRoots, lookupId),
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => qwenRecordFromCandidate(candidate, args.scopeRoots, args.includeAdeOwned === true, args.scanStats),
  });
}
