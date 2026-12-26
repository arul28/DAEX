import path from "node:path";
import { grokConfigHome } from "../shared/providerConfigHomes";
import { isGrokContextBlock } from "./events/grok";
import {
  asEpochMs,
  asRecord,
  asString,
  cleanSessionTitle,
  createBatchYielder,
  cwdIsInScope,
  normalizeExternalSessionLimit,
  readSmallJson,
  resolveHomeDir,
  safeReadDir,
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

function grokSessionsDir(args: ExternalSessionDiscoveryArgs): string {
  return path.join(grokConfigHome({ env: args.env ?? process.env, homeDir: resolveHomeDir(args) }), "sessions");
}

function grokSessionStores(
  args: ExternalSessionDiscoveryArgs,
): Array<{ sessionsDir: string; configHome: ExternalSessionConfigHome | null }> {
  const stores: Array<{ sessionsDir: string; configHome: ExternalSessionConfigHome | null }> = [
    { sessionsDir: grokSessionsDir(args), configHome: null },
    ...adeHarnessConfigHomes("grok", args).map((configHome) => ({
      sessionsDir: path.join(configHome.dir, "sessions"),
      configHome,
    })),
  ];
  return uniqueByPath(stores, (store) => store.sessionsDir);
}

function decodeGrokProjectDir(name: string): string | null {
  try {
    const decoded = decodeURIComponent(name);
    return path.isAbsolute(decoded) || path.win32.isAbsolute(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function grokContentText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content
    .map(asRecord)
    .map((part) => (part && (part.type == null || part.type === "text") && typeof part.text === "string" ? part.text : ""))
    .filter((value) => value.trim().length > 0)
    .join("\n");
  return text || null;
}

export function neutralGrokRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  if (record.type === "user") {
    if (asString(record.synthetic_reason)) return null;
    const text = grokContentText(record.content);
    if (!text || isGrokContextBlock(text)) return null;
    return neutralRecord("user", text, null);
  }
  if (record.type === "assistant") return neutralRecord("assistant", grokContentText(record.content), null);
  return null;
}

function grokSidecar(historyPath: string, name: "summary.json" | "signals.json"): string {
  return path.join(path.dirname(historyPath), name);
}

const readGrokSession = createSessionReader({
  provider: "grok",
  turns: (records) => compact(records.map(neutralGrokRecord)),
  sidecars: (file) => [grokSidecar(file.filePath, "summary.json"), grokSidecar(file.filePath, "signals.json")],
  describe: (file, { complete, openingPrompt }) => {
    const summary = readSmallJson(grokSidecar(file.filePath, "summary.json"));
    const kind = asString(summary?.session_kind);
    if (kind === "subagent" || kind === "headless") return null;
    const info = asRecord(summary?.info);
    const model = asString(summary?.current_model_id);
    const reasoningEffort = asString(summary?.reasoning_effort);
    const counted = complete ? null : readSmallJson(grokSidecar(file.filePath, "signals.json"))?.userMessageCount;
    return {
      id: asString(info?.id),
      cwd: asString(info?.cwd),
      title: cleanSessionTitle(asString(summary?.generated_title)) ?? cleanSessionTitle(asString(summary?.session_summary)),
      createdAt: asEpochMs(summary?.created_at),
      updatedAt: asEpochMs(summary?.last_active_at) ?? asEpochMs(summary?.updated_at),
      messageCount: typeof counted === "number" && counted > 0 ? counted : null,
      launch: model ? { model, ...(reasoningEffort ? { reasoningEffort } : {}) } : null,
      ownChat: isAdeChatOpeningPrompt(openingPrompt),
    };
  },
});

async function listGrokCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<SessionHistoryFile[]> {
  const candidates: SessionHistoryFile[] = [];
  for (const { sessionsDir, configHome } of grokSessionStores(args)) {
    for (const projectEntry of safeReadDir(sessionsDir)) {
      if (!projectEntry.isDirectory()) continue;
      const folderCwd = decodeGrokProjectDir(projectEntry.name);
      if (folderCwd && !cwdIsInScope(folderCwd, args.scopeRoots)) continue;
      const projectDir = path.join(sessionsDir, projectEntry.name);
      const ids = lookupId
        ? [lookupId]
        : safeReadDir(projectDir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      for (const id of ids) {
        const y = yielder.maybeYield();
        if (y) await y;
        const candidate = sessionFileCandidate(path.join(projectDir, id, "chat_history.jsonl"), {
          id,
          fallbackCwd: folderCwd,
          configHome,
        });
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return candidates;
}

/** Lists Grok sessions from the provider's own on-disk store. */
export async function discoverGrokSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const lookupId = safeLookupId(args.sessionId);
  if (lookupId === false) return [];
  const yielder = createBatchYielder(args.scanStats);
  const candidates = await listGrokCandidates(args, lookupId, yielder);
  yielder.finish();
  return collectNewestSessions({
    candidates,
    limit: normalizeExternalSessionLimit(args.limit),
    lookupId,
    scanStats: args.scanStats,
    read: (candidate) => readGrokSession(candidate, args),
  });
}
