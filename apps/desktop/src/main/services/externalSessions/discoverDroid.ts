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
  recordWithFile,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  sortDiscoveryRecords,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";

const DROID_HEADER_BYTES = 4 * 1024;
const DROID_HEAD_BYTES = 64 * 1024;
const DROID_TAIL_BYTES = 64 * 1024;
const DROID_ASYNC_BATCH_SIZE = 256;
const DROID_ASYNC_CONCURRENCY = 24;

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

type DroidParsedFile =
  | { kind: "skip" }
  | { kind: "empty" }
  | {
      kind: "session";
      id: string;
      cwd: string | null;
      title: string | null;
      preview: string | null;
      createdAt: number | null;
      messageCount: number | null;
    };

const droidFileCache = createFileRecordCache<DroidParsedFile>(8_000);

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

async function readDroidFileCached(
  candidate: DroidCandidate,
  lookupId: string | null,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<DroidParsedFile> {
  const hit = droidFileCache.get(candidate.filePath, candidate.size, candidate.mtimeMs);
  if (hit && !(lookupId && hit.kind === "empty")) return hit;

  if (scanStats) scanStats.filesRead += 1;
  let result: DroidParsedFile = { kind: "skip" };
  let handle: fs.promises.FileHandle | null = null;
  try {
    if (candidate.size <= 0) {
      droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, result);
      return result;
    }

    let headText: string;
    let coveredWholeFile = false;

    if (candidate.size <= DROID_HEADER_BYTES) {
      const rawBuf = await fs.promises.readFile(candidate.filePath);
      // Fast path for browse lists: a single-line file has only `session_start`
      // and zero messages, so skip UTF-8 decode and JSON.parse completely.
      if (!lookupId) {
        const nl = rawBuf.indexOf(0x0a);
        if (nl < 0 || nl >= rawBuf.length - 2) {
          const empty: DroidParsedFile = { kind: "empty" };
          droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, empty);
          return empty;
        }
      }
      headText = rawBuf.toString("utf8");
      coveredWholeFile = true;
    } else {
      handle = await fs.promises.open(candidate.filePath, "r");
      const headerBuf = Buffer.allocUnsafe(DROID_HEADER_BYTES);
      const { bytesRead } = await handle.read(headerBuf, 0, DROID_HEADER_BYTES, 0);
      headText = bytesRead > 0 ? headerBuf.subarray(0, bytesRead).toString("utf8") : "";
    }

    const y = yielder.maybeYield();
    if (y) await y;

    const firstNewline = headText.indexOf("\n");
    const firstLine = (firstNewline >= 0 ? headText.slice(0, firstNewline) : headText).trim();
    const first = asRecord(safeParseJson(firstLine));
    if (!first || asString(first.type) !== "session_start") {
      droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, result);
      return result;
    }
    // Reject subagents and mission workers before reading past line 1.
    if (asString(first.callingSessionId) || asString(first.decompSessionType) === "worker") {
      droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, result);
      return result;
    }

    const id = asString(first.id) ?? path.basename(candidate.filePath, ".jsonl");
    if (!id) {
      droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, result);
      return result;
    }
    const cwd = normalizeProviderCwd(asString(first.cwd));

    // Read bounded head (whole file when <= 128 KiB, else 64 KiB head).
    const wholeThreshold = DROID_HEAD_BYTES + DROID_TAIL_BYTES;
    if (!coveredWholeFile && handle) {
      const targetLen = candidate.size <= wholeThreshold
        ? candidate.size
        : Math.min(candidate.size, DROID_HEAD_BYTES);
      const extraLen = targetLen - Buffer.byteLength(headText);
      if (extraLen > 0) {
        const extraBuf = Buffer.allocUnsafe(extraLen);
        const { bytesRead } = await handle.read(extraBuf, 0, extraLen, Buffer.byteLength(headText));
        if (bytesRead > 0) headText += extraBuf.subarray(0, bytesRead).toString("utf8");
      }
      coveredWholeFile = candidate.size <= wholeThreshold;
    }

    const jsonl = parseJsonlTextRecords(headText);
    const firstUserText = firstUserTextFromRecords(jsonl);
    const firstMessageTimestamp = jsonl
      .map((row) => asRecord(row))
      .find((row) => asString(row?.type) === "message" && (
        asEpochMs(row?.timestamp) != null
        || asEpochMs(asRecord(row?.message)?.timestamp) != null
      ));
    result = {
      kind: "session",
      id,
      cwd,
      title: cleanSessionTitle(asString(first.sessionTitle))
        ?? cleanSessionTitle(clipExternalSessionText(asString(first.title))),
      preview: firstUserText,
      createdAt: asEpochMs(first.timestamp)
        ?? asEpochMs(firstMessageTimestamp?.timestamp)
        ?? asEpochMs(asRecord(firstMessageTimestamp?.message)?.timestamp),
      messageCount: coveredWholeFile ? countExternalSessionUserMessages(jsonl, "droid") : null,
    };
    droidFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, result);
    return result;
  } catch {
    return result;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function discoverDroidSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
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

    // Sessions already placed in the project are read first; filter before capping
    // so empty/subagent/out-of-scope files never crowd out real sessions.
    const ordered = Array.from(candidatesById.values())
      .sort((left, right) => {
        if (left.inRequestedScope !== right.inRequestedScope) return left.inRequestedScope ? -1 : 1;
        if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
        return left.filePath.localeCompare(right.filePath);
      });

    const recordsById = new Map<string, ExternalSessionDiscoveryRecord>();
    for (let batchStart = 0; batchStart < ordered.length; batchStart += DROID_ASYNC_BATCH_SIZE) {
      if (!lookupId && recordsById.size >= limit) break;
      const batch = ordered.slice(batchStart, batchStart + DROID_ASYNC_BATCH_SIZE);
      const parsedBatch: DroidParsedFile[] = new Array(batch.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(DROID_ASYNC_CONCURRENCY, batch.length) }, async () => {
        while (cursor < batch.length) {
          const idx = cursor++;
          parsedBatch[idx] = await readDroidFileCached(batch[idx]!, lookupId, args.scanStats, yielder);
        }
      });
      await Promise.all(workers);

      for (let idx = 0; idx < batch.length; idx += 1) {
        const candidate = batch[idx]!;
        const parsed = parsedBatch[idx]!;
        if (parsed.kind !== "session") continue;
        if (lookupId && parsed.id !== lookupId) continue;
        if (recordsById.has(parsed.id)) continue;
        if (!cwdIsInScope(parsed.cwd, args.scopeRoots)) continue;
        // Empty sessions must not consume the `limit` cap on browse lists.
        if (!lookupId && parsed.messageCount === 0) continue;
        const record = recordWithFile({
          provider: "droid",
          id: parsed.id,
          cwd: parsed.cwd,
          title: parsed.title,
          preview: parsed.preview,
          createdAt: parsed.createdAt,
          messageCount: parsed.messageCount,
          filePath: candidate.filePath,
          sourceMtimeMs: candidate.mtimeMs,
        });
        record.sizeBytes = candidate.size;
        if (candidate.configHome) record.configHome = candidate.configHome;
        recordsById.set(parsed.id, record);
        if (!lookupId && recordsById.size >= limit) break;
      }
      const y = yielder.maybeYield();
      if (y) await y;
    }

    return sortDiscoveryRecords(Array.from(recordsById.values()), limit);
  } finally {
    yielder.finish();
  }
}
