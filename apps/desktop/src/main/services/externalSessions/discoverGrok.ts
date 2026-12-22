import fs from "node:fs";
import path from "node:path";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import { grokConfigHome } from "../shared/providerConfigHomes";
import { isGrokContextBlock } from "./events/grok";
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
  parseJsonlTextRecords,
  resolveHomeDir,
  safeParseJson,
  safeReadDir,
  safeStat,
  sortDiscoveryRecords,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import { adeHarnessConfigHomes, uniqueByPath } from "./adeConfigHomes";
import {
  acpDiscoveryRecord,
  compact,
  neutralRecord,
  safeLookupId,
  startsWithAdeGuidance,
  summarizeNeutralRecords,
  type AcpRecordSummary,
  type NeutralSessionRecord,
} from "./discoverAcpShared";

const GROK_HEAD_BYTES = 64 * 1024;
const GROK_HEAD_GROW_BYTES = 256 * 1024;
const GROK_TAIL_BYTES = 64 * 1024;
const GROK_ASYNC_BATCH_SIZE = 32;
const GROK_ASYNC_CONCURRENCY = 16;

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

function neutralGrokRecord(record: Record<string, unknown>): NeutralSessionRecord | null {
  if (record.type === "user") {
    if (asString(record.synthetic_reason)) return null;
    const text = grokContentText(record.content);
    if (!text || isGrokContextBlock(text)) return null;
    return neutralRecord("user", text, null);
  }
  if (record.type === "assistant") return neutralRecord("assistant", grokContentText(record.content), null);
  return null;
}

type GrokCandidate = {
  id: string;
  sessionDir: string;
  folderCwd: string | null;
  historyPath: string;
  mtimeMs: number;
  size: number;
  configHome: ExternalSessionConfigHome | null;
};

type GrokParsedSession =
  | { kind: "empty" }
  | {
      kind: "prompted";
      id: string;
      sessionKind: string | null;
      cwd: string | null;
      title: string | null;
      createdAt: number | null;
      updatedAt: number | null;
      launch: TerminalResumeLaunchConfig | null;
      isAdeGuided: boolean;
      summary: AcpRecordSummary;
      signalsCount: number | null;
    };

const grokSessionCache = createFileRecordCache<GrokParsedSession>(4_000);

async function readSmallJsonAsync(filePath: string, maxBytes = 256 * 1024): Promise<Record<string, unknown> | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;
    return asRecord(safeParseJson(buf.subarray(0, bytesRead).toString("utf8")));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readGrokSessionCached(
  candidate: GrokCandidate,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<GrokParsedSession> {
  const hit = grokSessionCache.get(candidate.historyPath, candidate.size, candidate.mtimeMs);
  if (hit) return hit;

  if (scanStats) scanStats.filesRead += 1;
  let handle: fs.promises.FileHandle | null = null;
  try {
    const wholeThreshold = GROK_HEAD_BYTES + GROK_TAIL_BYTES;
    let headRecords: Record<string, unknown>[];
    let tailRecords: Record<string, unknown>[];
    let allRecords: Record<string, unknown>[] | null = null;

    const toRecords = (rows: unknown[]) => rows
      .map(asRecord)
      .filter((record): record is Record<string, unknown> => record != null);

    if (candidate.size <= 0) {
      grokSessionCache.set(candidate.historyPath, candidate.size, candidate.mtimeMs, { kind: "empty" });
      return { kind: "empty" };
    }

    if (candidate.size <= wholeThreshold) {
      const text = await fs.promises.readFile(candidate.historyPath, "utf8");
      const y = yielder.maybeYield();
      if (y) await y;
      allRecords = toRecords(parseJsonlTextRecords(text));
      headRecords = allRecords;
      tailRecords = allRecords;
    } else {
      handle = await fs.promises.open(candidate.historyPath, "r");
      const hBuf = Buffer.allocUnsafe(GROK_HEAD_BYTES);
      const { bytesRead: hRead } = await handle.read(hBuf, 0, GROK_HEAD_BYTES, 0);
      const y1 = yielder.maybeYield();
      if (y1) await y1;
      let headText = hRead > 0 ? hBuf.subarray(0, hRead).toString("utf8") : "";
      headRecords = toRecords(parseJsonlTextRecords(headText));

      if (!headRecords.some((row) => neutralGrokRecord(row)?.type === "user")) {
        const extraLen = Math.min(GROK_HEAD_GROW_BYTES, candidate.size) - hRead;
        if (extraLen > 0) {
          const extraBuf = Buffer.allocUnsafe(extraLen);
          const { bytesRead: eRead } = await handle.read(extraBuf, 0, extraLen, hRead);
          if (eRead > 0) headText += extraBuf.subarray(0, eRead).toString("utf8");
          const y2 = yielder.maybeYield();
          if (y2) await y2;
          headRecords = toRecords(parseJsonlTextRecords(headText));
        }
      }

      const tBuf = Buffer.allocUnsafe(GROK_TAIL_BYTES);
      const { bytesRead: tRead } = await handle.read(tBuf, 0, GROK_TAIL_BYTES, Math.max(0, candidate.size - GROK_TAIL_BYTES));
      const y3 = yielder.maybeYield();
      if (y3) await y3;
      const tailText = tRead > 0 ? tBuf.subarray(0, tRead).toString("utf8") : "";
      tailRecords = toRecords(parseJsonlTextRecords(tailText, true));
    }

    const head = compact(headRecords.map(neutralGrokRecord));
    const tail = allRecords ? head : compact(tailRecords.map(neutralGrokRecord));
    const summary = summarizeNeutralRecords("grok", {
      head,
      tail,
      all: allRecords ? head : null,
    });
    // Drop promptless context-only histories before opening summary.json.
    if (!summary.hasPrompt) {
      grokSessionCache.set(candidate.historyPath, candidate.size, candidate.mtimeMs, { kind: "empty" });
      return { kind: "empty" };
    }

    const firstUser = head.find((record) => record.type === "user");
    const isAdeGuided = startsWithAdeGuidance(firstUser?.message.content);
    const summaryJson = await readSmallJsonAsync(path.join(candidate.sessionDir, "summary.json"));
    const signalsCountRaw = summary.messageCount == null
      ? (await readSmallJsonAsync(path.join(candidate.sessionDir, "signals.json")))?.userMessageCount
      : null;
    const info = asRecord(summaryJson?.info);
    const model = asString(summaryJson?.current_model_id);
    const reasoningEffort = asString(summaryJson?.reasoning_effort);
    const parsed: GrokParsedSession = {
      kind: "prompted",
      id: asString(info?.id) ?? candidate.id,
      sessionKind: asString(summaryJson?.session_kind),
      cwd: normalizeProviderCwd(asString(info?.cwd) ?? candidate.folderCwd),
      title: cleanSessionTitle(asString(summaryJson?.generated_title))
        ?? cleanSessionTitle(asString(summaryJson?.session_summary)),
      createdAt: asEpochMs(summaryJson?.created_at),
      updatedAt: asEpochMs(summaryJson?.last_active_at) ?? asEpochMs(summaryJson?.updated_at),
      launch: model ? { model, ...(reasoningEffort ? { reasoningEffort } : {}) } : null,
      isAdeGuided,
      summary,
      signalsCount: typeof signalsCountRaw === "number" ? signalsCountRaw : null,
    };
    grokSessionCache.set(candidate.historyPath, candidate.size, candidate.mtimeMs, parsed);
    return parsed;
  } catch {
    return { kind: "empty" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function listGrokCandidates(
  args: ExternalSessionDiscoveryArgs,
  lookupId: string | null,
  yielder: ReturnType<typeof createBatchYielder>,
): Promise<GrokCandidate[]> {
  const candidates: GrokCandidate[] = [];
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
        const sessionDir = path.join(projectDir, id);
        const historyPath = path.join(sessionDir, "chat_history.jsonl");
        const stat = safeStat(historyPath);
        if (!stat?.isFile()) continue;
        candidates.push({
          id,
          sessionDir,
          folderCwd,
          historyPath,
          mtimeMs: Math.floor(stat.mtimeMs),
          size: stat.size,
          configHome,
        });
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
  const limit = normalizeExternalSessionLimit(args.limit);
  const includeAdeOwned = args.includeAdeOwned === true;
  const yielder = createBatchYielder(args.scanStats);
  try {
    const ordered = (await listGrokCandidates(args, lookupId, yielder))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    const recordsById = new Map<string, ExternalSessionDiscoveryRecord>();

    for (let batchStart = 0; batchStart < ordered.length; batchStart += GROK_ASYNC_BATCH_SIZE) {
      if (!lookupId && recordsById.size >= limit) break;
      const batch = ordered.slice(batchStart, batchStart + GROK_ASYNC_BATCH_SIZE);
      const parsedBatch: GrokParsedSession[] = new Array(batch.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(GROK_ASYNC_CONCURRENCY, batch.length) }, async () => {
        while (cursor < batch.length) {
          const idx = cursor++;
          parsedBatch[idx] = await readGrokSessionCached(batch[idx]!, args.scanStats, yielder);
        }
      });
      await Promise.all(workers);

      for (let idx = 0; idx < batch.length; idx += 1) {
        const candidate = batch[idx]!;
        const parsed = parsedBatch[idx]!;
        if (parsed.kind !== "prompted") continue;
        if (parsed.sessionKind === "subagent" || parsed.sessionKind === "headless") continue;
        if (!includeAdeOwned && parsed.isAdeGuided) continue;
        if (!cwdIsInScope(parsed.cwd, args.scopeRoots)) continue;
        if (lookupId && parsed.id !== lookupId) continue;
        if (recordsById.has(parsed.id)) continue;

        const record = acpDiscoveryRecord({
          provider: "grok",
          id: parsed.id,
          cwd: parsed.cwd,
          title: parsed.title,
          preview: parsed.summary.preview,
          messages: parsed.summary.messages,
          createdAt: parsed.createdAt,
          updatedAt: Math.max(parsed.updatedAt ?? 0, candidate.mtimeMs) || null,
          messageCount: parsed.summary.messageCount ?? parsed.signalsCount,
          launch: parsed.launch,
          filePath: candidate.historyPath,
          sourceMtimeMs: candidate.mtimeMs,
          sizeBytes: candidate.size,
        });
        if (candidate.configHome) record.configHome = candidate.configHome;
        recordsById.set(record.id, record);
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
