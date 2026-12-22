import path from "node:path";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  externalSessionMessageFromRecord,
  firstUserTextFromRecords,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  readBoundedJsonlFile,
  readFilePrefix,
  recordWithFile,
  safeParseJson,
  safeReadDir,
  sessionFileCandidate,
  sortDiscoveryRecords,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";
import { commandArrayToLine } from "../../../shared/shell";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { piSessionRootForEnvironment } from "../chat/piSessionStore";
import { readPiSessionOwner } from "../chat/piSessionOwnership";
import { startsWithAdeGuidance } from "./discoverAcpShared";

const PI_HEADER_BYTES = 4 * 1024;
const PI_HEAD_BYTES = 64 * 1024;
const PI_TAIL_BYTES = 64 * 1024;

function piSessionStores(args: ExternalSessionDiscoveryArgs): Array<{ root: string; configHome: ExternalSessionConfigHome | null }> {
  const env = args.env ?? process.env;
  return uniqueByPath([
    { root: piSessionRootForEnvironment(env), configHome: null },
    ...adeHarnessConfigHomes("pi", args).map((configHome) => ({
      root: piSessionRootForEnvironment({ ...env, PI_CODING_AGENT_DIR: configHome.dir }),
      configHome,
    })),
  ], (store) => store.root);
}

function sessionTitle(records: Record<string, unknown>[]): string | null {
  const info = records
    .filter((record) => record.type === "session_info")
    .at(-1);
  return cleanSessionTitle(asString(info?.name));
}

function launchFor(records: Record<string, unknown>[]): TerminalResumeLaunchConfig {
  const model = records
    .map((record) => record.type === "model_change" ? `${asString(record.provider) ?? ""}/${asString(record.modelId) ?? ""}` : "")
    .filter((value) => value !== "/")
    .at(-1);
  const thinking = records
    .map((record) => record.type === "thinking_level_change" ? asString(record.thinkingLevel) : null)
    .filter((value): value is string => Boolean(value))
    .at(-1);
  return {
    ...(model ? { model } : {}),
    ...(thinking ? { reasoningEffort: thinking } : {}),
  };
}

function collectSessionFiles(root: string): string[] {
  const files: string[] = [];
  const pendingDirectories = [path.resolve(root)];
  while (pendingDirectories.length > 0) {
    const dir = pendingDirectories.pop();
    if (!dir) continue;
    for (const entry of safeReadDir(dir)) {
      if (entry.isSymbolicLink()) continue;
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pendingDirectories.push(filePath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(filePath);
      }
    }
  }
  return files;
}

type PiParsedHeader =
  | { kind: "skip" }
  | {
      kind: "session";
      id: string;
      cwd: string | null;
      timestamp: number | null;
      details?: {
        title: string | null;
        preview: string | null;
        messages: ReturnType<typeof externalSessionMessageFromRecord>[];
        messageCount: number | null;
        launch: TerminalResumeLaunchConfig;
      };
    };

const piFileCache = createFileRecordCache<PiParsedHeader>(4_000);

function readPiHeaderCached(
  filePath: string,
  size: number,
  mtimeMs: number,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): PiParsedHeader {
  const hit = piFileCache.get(filePath, size, mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  const raw = readFilePrefix(filePath, Math.min(size, PI_HEADER_BYTES)) ?? "";
  const firstLine = raw.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  const header = asRecord(safeParseJson(firstLine));
  if (!header || header.type !== "session") {
    const skipped: PiParsedHeader = { kind: "skip" };
    piFileCache.set(filePath, size, mtimeMs, skipped);
    return skipped;
  }
  const id = asString(header.id) ?? path.basename(filePath, ".jsonl");
  if (!id) {
    const skipped: PiParsedHeader = { kind: "skip" };
    piFileCache.set(filePath, size, mtimeMs, skipped);
    return skipped;
  }
  const entry: PiParsedHeader = {
    kind: "session",
    id,
    cwd: normalizeProviderCwd(asString(header.cwd)),
    timestamp: asEpochMs(header.timestamp),
  };
  piFileCache.set(filePath, size, mtimeMs, entry);
  return entry;
}

function populatePiDetails(
  filePath: string,
  size: number,
  mtimeMs: number,
  entry: Extract<PiParsedHeader, { kind: "session" }>,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): NonNullable<Extract<PiParsedHeader, { kind: "session" }>["details"]> {
  if (entry.details) return entry.details;
  if (scanStats) scanStats.filesRead += 1;
  const bounded = readBoundedJsonlFile(filePath, size, PI_HEAD_BYTES, PI_TAIL_BYTES);
  const toRecords = (rows: unknown[]) => rows.map(asRecord).filter((record): record is Record<string, unknown> => record !== null);
  const head = toRecords(bounded?.head ?? []);
  const tail = bounded?.all ? head : toRecords(bounded?.tail ?? []);
  const combined = bounded?.all ? head : [...head, ...tail];
  const details = {
    title: sessionTitle(combined),
    preview: firstUserTextFromRecords(head),
    messages: tail
      .map(externalSessionMessageFromRecord)
      .filter((message): message is NonNullable<typeof message> => message !== null)
      .slice(-8),
    messageCount: bounded?.all ? countExternalSessionUserMessages(bounded.all, "pi") : null,
    launch: launchFor(combined),
  };
  entry.details = details;
  piFileCache.set(filePath, size, mtimeMs, entry);
  return details;
}

/** Discover Pi's native JSONL sessions without importing the user's Pi package. */
export async function discoverPiSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
  const lookupId = args.sessionId?.trim() || null;
  const yielder = createBatchYielder(args.scanStats);
  try {
    const candidates = piSessionStores(args)
      .flatMap(({ root, configHome }) => collectSessionFiles(root)
        .map((filePath) => sessionFileCandidate(filePath, { configHome })))
      .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
      .sort((left, right) => right.mtimeMs - left.mtimeMs);

    const records: ExternalSessionDiscoveryRecord[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!lookupId && records.length >= limit) break;
      const y = yielder.maybeYield();
      if (y) await y;
      const header = readPiHeaderCached(candidate.filePath, candidate.size, candidate.mtimeMs, args.scanStats);
      if (header.kind !== "session") continue;
      if ((lookupId && header.id !== lookupId) || seen.has(header.id)) continue;
      if (!cwdIsInScope(header.cwd, args.scopeRoots)) continue;
      if (!args.includeAdeOwned && readPiSessionOwner(candidate.filePath)?.owner === "sdk") continue;

      const details = populatePiDetails(candidate.filePath, candidate.size, candidate.mtimeMs, header, args.scanStats);
      if (!args.includeAdeOwned && startsWithAdeGuidance(details.preview)) continue;

      const record = recordWithFile({
        provider: "pi",
        id: header.id,
        cwd: header.cwd,
        title: details.title,
        preview: details.preview,
        messages: details.messages.filter((message): message is NonNullable<typeof message> => message !== null),
        createdAt: header.timestamp,
        updatedAt: candidate.mtimeMs,
        messageCount: details.messageCount,
        launch: details.launch,
        filePath: candidate.filePath,
        sourceMtimeMs: candidate.mtimeMs,
      });
      record.sizeBytes = candidate.size;
      if (candidate.configHome) record.configHome = candidate.configHome;
      records.push(record);
      seen.add(header.id);
    }
    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}

/** Build a direct Pi CLI resume line for callers that need a native session file. */
export function piResumeCommandForSession(sessionFileOrId: string): string {
  const value = sessionFileOrId.trim();
  return commandArrayToLine(["pi", "--session", value], { platform: "linux" });
}
