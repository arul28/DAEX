import path from "node:path";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { kimiCodeConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  createBatchYielder,
  cwdIsInScope,
  extractText,
  normalizeExternalSessionLimit,
  readJsonlRecordsFromSuffix,
  readSmallJson,
  resolveHomeDir,
  safeReadDir,
  safeStat,
  sessionFileCandidate,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";
import {
  collectNewestSessions,
  compact,
  createSessionReader,
  isAdeChatOpeningPrompt,
  neutralRecord,
  safeLookupId,
  type NeutralSessionRecord,
  type SessionHistoryFile,
} from "./discoverAcpShared";

/**
 * Kimi Code (written against 0.39.1; layout re-checked on 2.3.1 and 2.8.1).
 *
 * The layout below was read from the shipped `kimi` bundle, from no-prompt
 * sessions (2.3.1, 2.8.1) and from prompted ones (2.5.3). Every read is
 * defensive — any missing or unexpected piece yields a thinner row or no row,
 * never a throw.
 *
 * Layout (`KIMI_CODE_HOME`, default `~/.kimi-code`):
 *
 * - `projects.json` (2.8+) — `{ schema_version: 2, projects: {
 *   "wd_<slug>_<sha256(root)[:12]>": { root, name, kind, … } } }`, migrated
 *   once from `workspaces.json` — `{ workspaces: { "wd_…":
 *   { root, name, created_at, last_opened_at } } }`, which older builds write.
 *   See {@link readKimiWorkspaceRoots}.
 * - `session_index.jsonl` — `{ sessionId, sessionDir, workDir }` rows, and
 *   `{ sessionId, deleted: true }` tombstones.
 * - `sessions/<workspaceId>/<sessionId>/state.json` — `{ title, customTitle,
 *   isCustomTitle, lastPrompt, workDir, archived, custom }`.
 * - `sessions/<workspaceId>/<sessionId>/agents/main/wire.jsonl` — agent
 *   records: `context.append_message` (`message: { role, content, origin }`),
 *   `turn_begin` (`userInput`, `time`), `turn.prompt`, loop events. Sessions
 *   migrated from the legacy CLI keep `context.jsonl` (`{ role, content }`) at
 *   the session root instead.
 */
function kimiHome(args: ExternalSessionDiscoveryArgs): string {
  return kimiCodeConfigHome({ env: args.env ?? process.env, homeDir: resolveHomeDir(args) });
}

/** The default home, then each preset and route home ADE runs Kimi on (`KIMI_CODE_HOME`). */
function kimiHomes(args: ExternalSessionDiscoveryArgs): Array<{ home: string; configHome: ExternalSessionConfigHome | null }> {
  return uniqueByPath([
    { home: kimiHome(args), configHome: null },
    ...adeHarnessConfigHomes("kimi", args).map((configHome) => ({ home: configHome.dir, configHome })),
  ], (entry) => entry.home);
}

/**
 * Kimi's workspace registry, `bucket id -> root`. Kimi 2.8 moved it from
 * `workspaces.json` (`{ workspaces: { … } }`) to `projects.json`
 * (`{ schema_version: 2, projects: { … } }`): it migrates once and leaves the
 * old file behind, and an older Kimi on the same home keeps writing the old
 * one. Both are read; `projects.json` wins for an id in both.
 */
export function readKimiWorkspaceRoots(home: string): Map<string, string> {
  const roots = new Map<string, string>();
  for (const [file, key] of [["projects.json", "projects"], ["workspaces.json", "workspaces"]] as const) {
    const entries = asRecord(readSmallJson(path.join(home, file), 4 * 1024 * 1024)?.[key]);
    for (const [id, value] of Object.entries(entries ?? {})) {
      const root = asString(asRecord(value)?.root);
      if (root && !roots.has(id)) roots.set(id, root);
    }
  }
  return roots;
}

/** `sessionId -> workDir` from the global index, minus deleted sessions. */
function readSessionIndex(home: string): { workDirs: Map<string, string>; deleted: Set<string> } {
  const workDirs = new Map<string, string>();
  const deleted = new Set<string>();
  for (const record of readJsonlRecordsFromSuffix(path.join(home, "session_index.jsonl"))) {
    const sessionId = asString(record.sessionId);
    if (!sessionId) continue;
    if (record.deleted === true) {
      deleted.add(sessionId);
      workDirs.delete(sessionId);
      continue;
    }
    deleted.delete(sessionId);
    const workDir = asString(record.workDir);
    if (workDir) workDirs.set(sessionId, workDir);
  }
  return { workDirs, deleted };
}

/** Kimi's own `titleFromState`. */
function kimiTitle(state: Record<string, unknown> | null): string | null {
  if (!state) return null;
  if (typeof state.isCustomTitle === "boolean" && typeof state.title === "string") return state.title;
  return asString(state.customTitle) ?? asString(state.title);
}

function recordTime(record: Record<string, unknown>): number | string | null {
  const time = record.time ?? record.created_at ?? record.timestamp;
  return typeof time === "number" || typeof time === "string" ? time : null;
}

/** User turns Kimi counts as typed by the person (mirrors `isUserVisibleTurnRecord`). */
export function isKimiUserOrigin(message: Record<string, unknown>): boolean {
  const origin = asRecord(message.origin);
  const kind = asString(origin?.kind);
  if (kind == null || kind === "user") return true;
  if (kind === "skill_activation" || kind === "plugin_command") return origin?.trigger === "user-slash";
  if (kind === "shell_command") return origin?.phase === "input";
  return false;
}

export function neutralKimiRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  if (record.type === "context.append_message") {
    const message = asRecord(record.message);
    const role = asString(message?.role);
    if (!message || (role !== "user" && role !== "assistant")) return null;
    if (role === "user" && !isKimiUserOrigin(message)) return null;
    return neutralRecord(role, extractText(message.content), recordTime(record));
  }
  if (record.type === "turn_begin") return neutralRecord("user", asString(record.userInput), recordTime(record));
  // Legacy `context.jsonl` rows are bare `{ role, content }` messages; the
  // `_system_prompt` / `_checkpoint` / `_usage` roles are bookkeeping.
  const role = asString(record.role);
  if (record.type == null && (role === "user" || role === "assistant")) {
    return neutralRecord(role, extractText(record.content), recordTime(record));
  }
  return null;
}

/** A prompt in the newer of the two forms that a wire log can carry it in. */
export function isAppendedKimiPrompt(record: Record<string, unknown>): boolean {
  return record.type === "context.append_message" && asString(asRecord(record.message)?.role) === "user";
}

/**
 * A wire log can carry both `turn_begin` and `context.append_message` for the
 * same prompt. Keep `turn_begin` only when the log has no user messages of the
 * newer form, so one prompt is never counted twice.
 */
function neutralKimiRecords(records: Record<string, unknown>[]): NeutralSessionRecord[] {
  const hasAppendUser = records.some(isAppendedKimiPrompt);
  return compact(records
    .filter((record) => !(hasAppendUser && record.type === "turn_begin"))
    .map(neutralKimiRecord));
}

type KimiCandidate = SessionHistoryFile & { sessionDir: string };

function kimiHistoryFile(id: string, sessionDir: string, fallbackCwd: string | null): KimiCandidate | null {
  return sessionFileCandidate(path.join(sessionDir, "agents", "main", "wire.jsonl"), { id, sessionDir, fallbackCwd })
    ?? sessionFileCandidate(path.join(sessionDir, "context.jsonl"), { id, sessionDir, fallbackCwd });
}

function kimiStateFile(sessionDir: string): string {
  return path.join(sessionDir, "state.json");
}

async function listKimiCandidates(
  args: ExternalSessionDiscoveryArgs,
  home: string,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<KimiCandidate[]> {
  const sessionsDir = path.join(home, "sessions");
  const workspaceRoots = readKimiWorkspaceRoots(home);
  const candidates: KimiCandidate[] = [];
  for (const workspaceEntry of safeReadDir(sessionsDir)) {
    if (!workspaceEntry.isDirectory()) continue;
    const workspaceRoot = workspaceRoots.get(workspaceEntry.name) ?? null;
    if (workspaceRoot && !cwdIsInScope(workspaceRoot, args.scopeRoots)) continue;
    const workspaceDir = path.join(sessionsDir, workspaceEntry.name);
    const ids = lookupId
      ? [lookupId]
      : safeReadDir(workspaceDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const id of ids) {
      const y = yielder.maybeYield();
      if (y) await y;
      const candidate = kimiHistoryFile(id, path.join(workspaceDir, id), workspaceRoot);
      if (candidate) candidates.push(candidate);
    }
  }
  return candidates;
}

/**
 * The model and thinking level in use last. Kimi writes both in the log when
 * it opens a session and with each model call; older logs name neither.
 */
function kimiLaunch(records: Record<string, unknown>[], fallbackModel: string | null): TerminalResumeLaunchConfig | null {
  const last = records.filter((record) => asString(record.modelAlias)).at(-1);
  const model = asString(last?.modelAlias) ?? fallbackModel;
  const effort = asString(last?.thinkingEffort);
  return model ? { model, ...(effort && effort !== "off" ? { reasoningEffort: effort } : {}) } : null;
}

const readKimiSession = createSessionReader<KimiCandidate>({
  provider: "kimi",
  turns: neutralKimiRecords,
  sidecars: (file) => [kimiStateFile(file.sessionDir)],
  describe: (file, { records, openingPrompt }) => {
    const state = readSmallJson(kimiStateFile(file.sessionDir));
    const custom = asRecord(state?.custom);
    if (state?.archived === true || asString(custom?.child_session_kind) === "child" || asString(custom?.parent_session_id)) {
      return null;
    }
    const times = compact(records.map((record) => asEpochMs(recordTime(record))));
    return {
      cwd: asString(state?.workDir) ?? asString(state?.cwd) ?? asString(custom?.cwd),
      title: cleanSessionTitle(kimiTitle(state)),
      createdAt: asEpochMs(state?.createdAt) ?? times[0],
      updatedAt: Math.max(asEpochMs(state?.updatedAt) ?? 0, times.at(-1) ?? 0),
      launch: kimiLaunch(records, asString(state?.model) ?? asString(custom?.model)),
      ownChat: isAdeChatOpeningPrompt(openingPrompt),
    };
  },
});

/** Lists Kimi sessions from the provider's own on-disk store. */
export async function discoverKimiSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const yielder = createBatchYielder(args.scanStats);
  const candidates: KimiCandidate[] = [];
  for (const { home, configHome } of kimiHomes(args)) {
    if (!safeStat(path.join(home, "sessions"))?.isDirectory()) continue;
    const found = await listKimiCandidates(args, home, lookupId, yielder);
    if (!found.length) continue;
    const index = readSessionIndex(home);
    for (const candidate of found) {
      if (index.deleted.has(candidate.id)) continue;
      candidates.push({ ...candidate, fallbackCwd: index.workDirs.get(candidate.id) ?? candidate.fallbackCwd, configHome });
    }
  }
  yielder.finish();
  return collectNewestSessions({
    candidates,
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => readKimiSession(candidate, args),
  });
}
