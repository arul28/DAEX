import fs from "node:fs";
import path from "node:path";
import { factoryConfigHome } from "../shared/providerConfigHomes";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  clipExternalSessionText,
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  firstUserTextFromRecords,
  moreCompleteFileCandidate,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  parseJsonlTextRecords,
  readBoundedJsonlFile,
  readFilePrefix,
  recordWithFile,
  resolveHomeDir,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";
import { collectNewestSessions } from "./discoverAcpShared";

const DROID_HEADER_BYTES = 4 * 1024;

/**
 * Name of the per-project directory Droid creates under `~/.factory/sessions`.
 *
 * This mirrors `sanitizePathToDirectoryName` in @factory/droid-sdk (and the
 * `droid` CLI that writes the files), which is *not* a plain separator swap:
 *
 *   posix  /Users/dev/ADE   -> "-Users-dev-ADE"
 *   win32  C:\Users\dev\ADE -> "-C-Users-dev-ADE"   (drive colon dropped)
 */
export function droidProjectSlugForCwd(cwd: string): string {
  const absolutePath = path.resolve(cwd);
  let canonicalPath = absolutePath;
  try {
    canonicalPath = fs.realpathSync(absolutePath);
  } catch {
    canonicalPath = absolutePath;
  }
  const normalized = canonicalPath.replace(/[\\/]+$/u, "");
  const slug = process.platform === "win32"
    ? `-${normalized.replace(/^([A-Za-z]):/u, "$1").replace(/[\\/]+/gu, "-")}`
    : `-${normalized.replace(/^\/+/u, "").replace(/\/+/gu, "-")}`;
  return process.platform === "win32" ? slug.toLowerCase() : slug;
}

type DroidCandidate = ExternalSessionFileCandidate<{
  inRequestedScope: boolean;
  configHome: ExternalSessionConfigHome | null;
}>;

/** `null` is a cached answer: this file holds no session the person started. */
const droidFileCache = createFileRecordCache<ExternalSessionDiscoveryRecord | null>(8_000);

function droidDirectoryNamesAPath(directoryName: string): boolean {
  return directoryName.startsWith("-");
}

function moreCompleteDroidCandidate(current: DroidCandidate, next: DroidCandidate): DroidCandidate {
  if (next.inRequestedScope !== current.inRequestedScope) {
    return next.inRequestedScope ? next : current;
  }
  return moreCompleteFileCandidate(current, next);
}

function droidSlugForComparison(slug: string): string {
  return process.platform === "win32" ? slug.toLowerCase() : slug;
}

function droidSessionStores(
  args: ExternalSessionDiscoveryArgs,
): Array<{ sessionsDir: string; configHome: ExternalSessionConfigHome | null }> {
  const stores: Array<{ sessionsDir: string; configHome: ExternalSessionConfigHome | null }> = [{
    sessionsDir: path.join(factoryConfigHome({ homeDir: resolveHomeDir(args) }), "sessions"),
    configHome: null,
  }];
  for (const configHome of adeHarnessConfigHomes("droid", args)) {
    stores.push({ sessionsDir: path.join(configHome.dir, ".factory", "sessions"), configHome });
  }
  return uniqueByPath(stores, (store) => store.sessionsDir);
}

/** One Droid session, or null when the file holds none. Throws when the file cannot be read. */
function readDroidSession(
  candidate: DroidCandidate,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): ExternalSessionDiscoveryRecord | null {
  const hit = droidFileCache.get(candidate.filePath, candidate.size, candidate.mtimeMs);
  if (hit !== undefined) return hit;
  if (scanStats) scanStats.filesRead += 1;
  const record = candidate.size > 0 ? parseDroidSession(candidate) : null;
  droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, record);
  return record;
}

function parseDroidSession(candidate: DroidCandidate): ExternalSessionDiscoveryRecord | null {
  // Most files stop here: a subagent, a mission worker, or a session that has
  // no message yet. A line 1 longer than the header waits for the full read.
  const header = readFilePrefix(candidate.filePath, DROID_HEADER_BYTES);
  if (header === null) throw new Error("The session file could not be read.");
  const [start] = parseJsonlTextRecords(header.split("\n", 1)[0] ?? "");
  if (start && !isImportableDroidStart(start)) return null;

  const window = readBoundedJsonlFile(candidate.filePath, candidate.size, (rows) => firstUserTextFromRecords(rows) != null);
  if (!window) throw new Error("The session file could not be read.");
  const first = window.head[0];
  if (!first || !isImportableDroidStart(first)) return null;
  const firstMessageAt = window.head
    .filter((row) => asString(row.type) === "message")
    .map((row) => asEpochMs(row.timestamp) ?? asEpochMs(asRecord(row.message)?.timestamp))
    .find((at) => at != null);
  return recordWithFile({
    provider: "droid",
    id: asString(first.id) ?? path.basename(candidate.filePath, ".jsonl"),
    cwd: normalizeProviderCwd(asString(first.cwd)),
    title: cleanSessionTitle(asString(first.sessionTitle))
      ?? cleanSessionTitle(clipExternalSessionText(asString(first.title))),
    preview: firstUserTextFromRecords(window.head),
    createdAt: asEpochMs(first.timestamp) ?? firstMessageAt,
    messageCount: window.all ? countExternalSessionUserMessages(window.all, "droid") : null,
    filePath: candidate.filePath,
    sourceMtimeMs: candidate.mtimeMs,
    sizeBytes: candidate.size,
    configHome: candidate.configHome,
  });
}

/** Line 1 of a session the person started: not a subagent, and not a mission worker. */
function isImportableDroidStart(first: Record<string, unknown>): boolean {
  return asString(first.type) === "session_start"
    && !asString(first.callingSessionId)
    && asString(first.decompSessionType) !== "worker";
}

/**
 * The Droid session a terminal that opened `sessionId` ended in. `/clear`
 * archives the session and goes on in an empty fork, which Droid 1.42.0's own
 * schema describes as `parent: previousSessionId` with `forkedAtMessageId:
 * null`; line 1 of a session file holds both fields (seen in a file that
 * `droid exec --fork` wrote, where `forkedAtMessageId` names a message, so a
 * fork the person made is never followed). The walk goes from fork to fork
 * and returns the newest that has a message. It stops wherever it is not sure:
 * no such fork or more than one, one another terminal holds, or one first
 * used after this terminal ended.
 */
export function droidSessionAfterClears(args: {
  sessionId: string;
  /** When the terminal ended, epoch ms; null when unknown. */
  endedAtMs: number | null;
  excludedIds: ReadonlySet<string>;
}): string {
  // By id, not by the terminal's folder: it may have started in a subfolder of its lane.
  const folders = droidSessionStores({}).flatMap(({ sessionsDir, configHome }) => safeReadDir(sessionsDir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ dir: path.join(sessionsDir, entry.name), configHome }))
    .filter(({ dir }) => fs.existsSync(path.join(dir, `${args.sessionId}.jsonl`))));
  if (folders.length !== 1) return args.sessionId;
  const { dir, configHome } = folders[0]!;

  const clearedInto = new Map<string, string[]>();
  for (const entry of safeReadDir(dir)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const header = readFilePrefix(path.join(dir, entry.name), DROID_HEADER_BYTES);
    const [start] = parseJsonlTextRecords(header?.split("\n", 1)[0] ?? "");
    const parent = start && isImportableDroidStart(start) && start.forkedAtMessageId === null ? asString(start.parent) : null;
    if (parent) clearedInto.set(parent, [...(clearedInto.get(parent) ?? []), path.basename(entry.name, ".jsonl")]);
  }

  let newest = args.sessionId;
  const seen = new Set([args.sessionId]);
  for (let current = args.sessionId; ;) {
    const [next, ...others] = clearedInto.get(current) ?? [];
    if (!next || others.length || seen.has(next) || args.excludedIds.has(next)) return newest;
    seen.add(next);
    current = next;
    const candidate = sessionFileCandidate(path.join(dir, `${next}.jsonl`), { inRequestedScope: true, configHome });
    const record = candidate ? readDroidSession(candidate, undefined) : null;
    // Not `preview`: that drops a prompt as short as "ok". No count: too long a file to be empty.
    if (!record || record.messageCount === 0) continue;
    if (args.endedAtMs != null && record.createdAt != null && record.createdAt > args.endedAtMs) return newest;
    newest = next;
  }
}

export async function discoverDroidSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = args.sessionId?.trim() || null;
  const yielder = createBatchYielder(args.scanStats);
  try {
    const candidatesById = new Map<string, DroidCandidate>();

    for (const { sessionsDir, configHome } of droidSessionStores(args)) {
      for (const projectEntry of safeReadDir(sessionsDir)) {
        if (!projectEntry.isDirectory()) continue;
        const namesAPath = droidDirectoryNamesAPath(projectEntry.name);
        const inRequestedScope = slugMatchesScopeRoots(
          droidSlugForComparison(projectEntry.name),
          args.scopeRoots,
          droidProjectSlugForCwd,
        );
        if (namesAPath && !inRequestedScope) continue;
        const projectDir = path.join(sessionsDir, projectEntry.name);
        const fileNames = lookupId
          ? [`${lookupId}.jsonl`]
          : safeReadDir(projectDir)
            .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
            .map((entry) => entry.name);
        for (const fileName of fileNames) {
          const id = path.basename(fileName, ".jsonl");
          if (!id) continue;
          const candidate = sessionFileCandidate(path.join(projectDir, fileName), {
            inRequestedScope: namesAPath && inRequestedScope,
            configHome,
          });
          if (!candidate) continue;
          const existing = candidatesById.get(id);
          candidatesById.set(id, existing ? moreCompleteDroidCandidate(existing, candidate) : candidate);
          const y = yielder.maybeYield();
          if (y) await y;
        }
      }
    }

    return await collectNewestSessions({
      candidates: Array.from(candidatesById.values()),
      limit: normalizeExternalSessionLimit(args.limit),
      lookupId,
      scanStats: args.scanStats,
      // Sessions already placed in the project are read first.
      compare: (left, right) => {
        if (left.inRequestedScope !== right.inRequestedScope) return left.inRequestedScope ? -1 : 1;
        return right.mtimeMs - left.mtimeMs || left.filePath.localeCompare(right.filePath);
      },
      read: (candidate) => {
        const record = readDroidSession(candidate, args.scanStats);
        if (!record || !cwdIsInScope(record.cwd, args.scopeRoots)) return null;
        // An empty session takes no place in a list, but an exact lookup finds it.
        return record.messageCount === 0 && !lookupId ? null : { ...record };
      },
    });
  } finally {
    yielder.finish();
  }
}
