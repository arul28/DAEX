import path from "node:path";
import {
  asEpochMs,
  asString,
  asRecord,
  cleanSessionTitle,
  countExternalSessionUserMessages,
  createFileRecordCache,
  cwdIsInScope,
  extractText,
  firstUserTextFromRecords,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  parseJsonlTextRecords,
  readBoundedJsonlFile,
  readFilePrefix,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  safeReadDir,
  sessionFileCandidate,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";
import { commandArrayToLine } from "../../../shared/shell";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { piSessionRootForEnvironment } from "../chat/piSessionStore";
import { readPiSessionOwner } from "../chat/piSessionOwnership";
import { collectNewestSessions, startsWithAdeGuidance } from "./discoverAcpShared";

const PI_HEADER_BYTES = 4 * 1024;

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

/** The model a record names: a switch, or the one that wrote a reply. */
function modelOf(record: Record<string, unknown>): string | null {
  const message = asRecord(record.message);
  const [provider, model] = record.type === "model_change"
    ? [asString(record.provider), asString(record.modelId)]
    : message?.role === "assistant" ? [asString(message.provider), asString(message.model)] : [null, null];
  return model && provider ? `${provider}/${model}` : model;
}

function launchFor(records: Record<string, unknown>[]): TerminalResumeLaunchConfig {
  const model = records.map(modelOf).filter((value) => value !== null).at(-1);
  const thinking = records
    .map((record) => record.type === "thinking_level_change" ? asString(record.thinkingLevel) : null)
    .filter((value) => value !== null)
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

type PiCandidate = ExternalSessionFileCandidate<{ configHome: ExternalSessionConfigHome | null }>;

/** `null` is a cached answer: line 1 is not a Pi session. */
const piHeaderCache = createFileRecordCache<{ id: string; cwd: string | null; createdAt: number | null } | null>();
const piSessionCache = createFileRecordCache<{ record: ExternalSessionDiscoveryRecord; ownChat: boolean }>();

/** Line 1 alone decides whether a session is in scope, so most files are never read further. */
function readPiHeader(file: PiCandidate, scanStats: ExternalSessionDiscoveryArgs["scanStats"]) {
  const hit = piHeaderCache.get(file.filePath, file.size, file.mtimeMs);
  if (hit !== undefined) return hit;
  if (scanStats) scanStats.filesRead += 1;
  const text = file.size > 0 ? readFilePrefix(file.filePath, PI_HEADER_BYTES) : "";
  if (text === null) throw new Error("The session file could not be read.");
  const [first] = parseJsonlTextRecords(text.split("\n", 1)[0] ?? "");
  const header = first?.type === "session"
    ? {
        id: asString(first.id) ?? path.basename(file.filePath, ".jsonl"),
        cwd: normalizeProviderCwd(asString(first.cwd)),
        createdAt: asEpochMs(first.timestamp),
      }
    : null;
  piHeaderCache.set(file.filePath, file.size, file.mtimeMs, header);
  return header;
}

function readPiSession(
  file: PiCandidate,
  header: NonNullable<ReturnType<typeof readPiHeader>>,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
) {
  const hit = piSessionCache.get(file.filePath, file.size, file.mtimeMs);
  if (hit) return hit;
  if (scanStats) scanStats.filesRead += 1;
  const window = readBoundedJsonlFile(file.filePath, file.size, (rows) => firstUserTextFromRecords(rows) != null);
  if (!window) throw new Error("The session file could not be read.");
  const records = window.all ?? [...window.head, ...window.tail];
  const firstPrompt = window.head.map((row) => asRecord(row.message)).find((message) => message?.role === "user");
  const session = {
    ownChat: startsWithAdeGuidance(extractText(firstPrompt?.content)),
    record: recordWithFile({
      provider: "pi",
      id: header.id,
      cwd: header.cwd,
      title: sessionTitle(records),
      preview: firstUserTextFromRecords(window.head),
      messages: recentExternalSessionMessagesFromRecords(window.tail),
      createdAt: header.createdAt,
      messageCount: window.all ? countExternalSessionUserMessages(window.all, "pi") : null,
      launch: launchFor(records),
      filePath: file.filePath,
      sourceMtimeMs: file.mtimeMs,
      sizeBytes: file.size,
      configHome: file.configHome,
    }),
  };
  piSessionCache.set(file.filePath, file.size, file.mtimeMs, session);
  return session;
}

/** Discover Pi's native JSONL sessions without importing the user's Pi package. */
export async function discoverPiSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = args.sessionId?.trim() || null;
  return collectNewestSessions({
    candidates: piSessionStores(args)
      .flatMap(({ root, configHome }) => collectSessionFiles(root)
        .map((filePath) => sessionFileCandidate(filePath, { configHome })))
      .filter((candidate) => candidate !== null),
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (file) => {
      const header = readPiHeader(file, args.scanStats);
      if (!header || (lookupId && header.id !== lookupId)) return null;
      if (!cwdIsInScope(header.cwd, args.scopeRoots)) return null;
      if (!args.includeAdeOwned && readPiSessionOwner(file.filePath)?.owner === "sdk") return null;
      const { record, ownChat } = readPiSession(file, header, args.scanStats);
      return ownChat && !args.includeAdeOwned ? null : { ...record };
    },
  });
}

/** Build a direct Pi CLI resume line for callers that need a native session file. */
export function piResumeCommandForSession(sessionFileOrId: string): string {
  const value = sessionFileOrId.trim();
  return commandArrayToLine(["pi", "--session", value], { platform: "linux" });
}
