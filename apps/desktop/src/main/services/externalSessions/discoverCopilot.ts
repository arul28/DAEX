import path from "node:path";
import { copilotConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  readFilePrefix,
  resolveHomeDir,
  safeReadDir,
  safeStat,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  acpDiscoveryRecord,
  collectNewestSessions,
  compact,
  neutralRecord,
  readJsonlWindow,
  safeLookupId,
  summarizeNeutralRecords,
  type NeutralSessionRecord,
} from "./discoverAcpShared";
import { ADE_AGENT_PROMPT_OPENING, LEGACY_ADE_AGENT_PROMPT_OPENING } from "../ai/tools/systemPrompt";

/**
 * GitHub Copilot CLI (verified against 1.0.88) keeps each session in
 * `$COPILOT_HOME/session-state/<uuid>/` (`COPILOT_HOME` defaults to
 * `~/.copilot`):
 *
 * - `workspace.yaml` — flat `key: value` lines: `id, cwd, git_root, branch,
 *   client_name, name, summary, created_at, updated_at`. `name` is sometimes a
 *   `|-` block scalar.
 * - `events.jsonl` — `{ type, data, id, timestamp }`: `session.start`
 *   (`data.context.cwd`), `user.message` (`data.content`, `data.source`),
 *   `assistant.message` (`data.content`, `data.toolRequests`),
 *   `tool.execution_start|complete`, `session.model_change` (`data.newModel`).
 *
 * Sessions created by ADE itself (`client_name` `ade`, `ade-probe`,
 * `ade-telemetry-probe`, …) and folders without a single prompt are left out.
 * Sub-agents run inside their parent session, so there are no child folders.
 */
function copilotSessionStateDir(args: ExternalSessionDiscoveryArgs): string {
  return path.join(
    copilotConfigHome({ env: args.env ?? process.env, homeDir: resolveHomeDir(args) }),
    "session-state",
  );
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  return value;
}

/**
 * Top-level scalars of a flat YAML document. Handles plain, quoted, and block
 * (`|`, `|-`, `>`, `>-`) values; nested maps and lists are skipped. Enough for
 * Copilot's `workspace.yaml` without taking a YAML dependency.
 */
export function parseFlatYaml(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const match = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:\s+(.*))?$/u.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const rawValue = (match[2] ?? "").replace(/\s+#.*$/u, "").trim();
    const block = /^([|>])([+-]?)$/u.exec(rawValue);
    if (block) {
      const body: string[] = [];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        if (next.trim() && !/^\s/u.test(next)) break;
        body.push(next);
        index += 1;
      }
      const indent = Math.min(...body.filter((entry) => entry.trim()).map((entry) => /^\s*/u.exec(entry)![0].length));
      const stripped = body.map((entry) => entry.slice(Number.isFinite(indent) ? indent : 0));
      const joined = block[1] === ">"
        ? stripped.join(" ").replace(/\s+/gu, " ")
        : stripped.join("\n");
      result[key] = block[2] === "+" ? joined : joined.replace(/\s+$/u, "");
      continue;
    }
    if (!rawValue) continue;
    result[key] = unquoteYamlScalar(rawValue);
  }
  return result;
}

/**
 * ADE's SDK chats from before they named themselves recorded the SDK default
 * `client_name: sdk`. Their first system message opens with the coding-agent
 * prompt ADE appends (`ADE_AGENT_PROMPT_OPENING`, or the pre-rename
 * `LEGACY_ADE_AGENT_PROMPT_OPENING` that older and side-by-side installs wrote).
 */
function isUnnamedAdeSdkSession(workspace: Record<string, string>, head: readonly Record<string, unknown>[]): boolean {
  if (workspace.client_name !== "sdk") return false;
  const system = head.find((record) => record.type === "system.message");
  const content = asString(asRecord(system?.data)?.content);
  if (!content) return false;
  return content.includes(ADE_AGENT_PROMPT_OPENING) || content.includes(LEGACY_ADE_AGENT_PROMPT_OPENING);
}

function copilotEventText(record: Record<string, unknown>): string | null {
  const content = asRecord(record.data)?.content;
  return typeof content === "string" ? content : null;
}

/**
 * A prompt the person typed. Autopilot writes its own "keep going" turns as
 * `user.message` with `source: "autopilot"`; those are not prompts.
 */
export function isCopilotPrompt(record: Record<string, unknown>): boolean {
  if (record.type !== "user.message") return false;
  const source = asString(asRecord(record.data)?.source);
  return source == null || source === "user";
}

export function neutralCopilotRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  if (isCopilotPrompt(record)) return neutralRecord("user", copilotEventText(record), asString(record.timestamp));
  if (record.type === "assistant.message") {
    return neutralRecord("assistant", copilotEventText(record), asString(record.timestamp));
  }
  return null;
}

type CopilotCandidate = {
  id: string;
  workspace: Record<string, string>;
  eventsPath: string;
  mtimeMs: number;
  size: number;
};

async function listCopilotCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<CopilotCandidate[]> {
  const stateDir = copilotSessionStateDir(args);
  const ids = lookupId
    ? [lookupId]
    : safeReadDir(stateDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const candidates: CopilotCandidate[] = [];
  for (const id of ids) {
    const y = yielder.maybeYield();
    if (y) await y;
    const sessionDir = path.join(stateDir, id);
    const eventsPath = path.join(sessionDir, "events.jsonl");
    const stat = safeStat(eventsPath);
    if (!stat?.isFile() || stat.size === 0) continue;
    const workspace = parseFlatYaml(readFilePrefix(path.join(sessionDir, "workspace.yaml"), 64 * 1024) ?? "");
    const clientName = workspace.client_name?.toLowerCase();
    const ownChatLookup = Boolean(lookupId) && args.includeAdeOwned === true && clientName === "ade";
    if (clientName?.startsWith("ade") && !ownChatLookup) continue;
    const yamlCwd = normalizeProviderCwd(workspace.cwd);
    if (yamlCwd && !cwdIsInScope(yamlCwd, args.scopeRoots)) continue;
    candidates.push({ id, workspace, eventsPath, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size });
  }
  return candidates;
}

type CachedCopilotSession = {
  skip: boolean;
  isUnnamedAdeSdk: boolean;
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

const copilotSessionCache = createFileRecordCache<CachedCopilotSession>(4_000);

function readCopilotSessionCached(
  candidate: CopilotCandidate,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): CachedCopilotSession {
  const hit = copilotSessionCache.get(candidate.eventsPath, candidate.size, candidate.mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  const window = readJsonlWindow(candidate.eventsPath, candidate.size);
  const start = window.head.find((record) => record.type === "session.start");
  const startData = asRecord(start?.data);
  const cwd = normalizeProviderCwd(
    candidate.workspace.cwd ?? asString(asRecord(startData?.context)?.cwd),
  );
  const isUnnamedAdeSdk = isUnnamedAdeSdkSession(candidate.workspace, window.head);
  const summary = summarizeNeutralRecords("copilot", {
    head: compact(window.head.map(neutralCopilotRecord)),
    tail: compact(window.tail.map(neutralCopilotRecord)),
    all: window.all ? compact(window.all.map(neutralCopilotRecord)) : null,
  });
  if (!summary.hasPrompt) {
    const entry: CachedCopilotSession = {
      skip: true, isUnnamedAdeSdk, id: candidate.id, cwd, title: null, preview: null,
      messages: [], createdAt: null, updatedAt: null, messageCount: null, model: null,
    };
    copilotSessionCache.set(candidate.eventsPath, candidate.size, candidate.mtimeMs, entry);
    return entry;
  }

  const everything = window.all ?? [...window.head, ...window.tail];
  const selectedModel = everything
    .map((record) => {
      const data = asRecord(record.data);
      if (record.type === "session.start" || record.type === "session.resume") return asString(data?.selectedModel);
      if (record.type === "session.model_change") return asString(data?.newModel);
      return null;
    })
    .filter((value): value is string => Boolean(value))
    .at(-1);
  const shutdownModel = everything
    .map((record) => (record.type === "session.shutdown" ? asString(asRecord(record.data)?.currentModel) : null))
    .filter((value): value is string => Boolean(value))
    .at(-1);
  const recorded = selectedModel ?? shutdownModel ?? null;
  const model = recorded === "auto" ? null : recorded;
  const updatedAt = asEpochMs(candidate.workspace.updated_at);
  const entry: CachedCopilotSession = {
    skip: false,
    isUnnamedAdeSdk,
    id: candidate.workspace.id?.trim() || asString(startData?.sessionId) || candidate.id,
    cwd,
    title: cleanSessionTitle(candidate.workspace.name) ?? cleanSessionTitle(candidate.workspace.summary),
    preview: summary.preview,
    messages: summary.messages,
    createdAt: asEpochMs(candidate.workspace.created_at) ?? asEpochMs(startData?.startTime),
    updatedAt: Math.max(updatedAt ?? 0, candidate.mtimeMs) || null,
    messageCount: summary.messageCount,
    model,
  };
  copilotSessionCache.set(candidate.eventsPath, candidate.size, candidate.mtimeMs, entry);
  return entry;
}

function copilotRecordFromCandidate(
  candidate: CopilotCandidate,
  scopeRoots: readonly string[] | null | undefined,
  includeAdeOwned: boolean,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): ExternalSessionDiscoveryRecord | null {
  const parsed = readCopilotSessionCached(candidate, scanStats);
  if (parsed.skip) return null;
  if (!cwdIsInScope(parsed.cwd, scopeRoots)) return null;
  if (!includeAdeOwned && parsed.isUnnamedAdeSdk) return null;

  return acpDiscoveryRecord({
    provider: "copilot",
    id: parsed.id,
    cwd: parsed.cwd,
    title: parsed.title,
    preview: parsed.preview,
    messages: parsed.messages,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    messageCount: parsed.messageCount,
    launch: parsed.model ? { model: parsed.model } : null,
    filePath: candidate.eventsPath,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
  });
}

/** Lists Copilot sessions from the provider's own on-disk store. */
export async function discoverCopilotSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const yielder = createBatchYielder(args.scanStats);
  const candidates = await listCopilotCandidates(args, lookupId, yielder);
  yielder.finish();
  return collectNewestSessions({
    candidates,
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => copilotRecordFromCandidate(candidate, args.scopeRoots, args.includeAdeOwned === true, args.scanStats),
  });
}
