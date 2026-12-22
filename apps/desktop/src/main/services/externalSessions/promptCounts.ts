import fs from "node:fs";
import { performance } from "node:perf_hooks";
import type { ExternalSessionProvider } from "../../../shared/types/externalSessions";
import { neutralCopilotRecord } from "./discoverCopilot";
import {
  asRecord,
  countExternalSessionUserMessages,
  createFileRecordCache,
  safeParseJson,
  safeStat,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";

const MAX_BYTES = 256 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const BUDGET_MS = 500;

/**
 * Providers with one JSON record per line that this counter can read. The others
 * count from their own index, or keep no count for a long session.
 */
const RECORD_READERS: Partial<Record<ExternalSessionProvider, (record: Record<string, unknown>) => unknown>> = {
  claude: (record) => record,
  cursor: (record) => record,
  droid: (record) => record,
  pi: (record) => record,
  copilot: neutralCopilotRecord,
};

const countCache = createFileRecordCache<number>();

/** Only a line that can be a user turn is decoded: the rest of a long session is tool output. */
async function countPromptsInFile(
  filePath: string,
  provider: ExternalSessionProvider,
  readRecord: (record: Record<string, unknown>) => unknown,
): Promise<number> {
  let count = 0;
  const takeLine = (line: Buffer): void => {
    if (!line.includes('"user') || line.includes('"type":"tool_result"')) return;
    const record = asRecord(safeParseJson(line.toString("utf8")));
    const prompt = record ? readRecord(record) : null;
    if (prompt) count += countExternalSessionUserMessages([prompt], provider);
  };
  const file = await fs.promises.open(filePath, "r");
  try {
    let carry: Buffer[] = [];
    for (;;) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const line = chunk.subarray(start, end);
        takeLine(carry.length ? Buffer.concat([...carry, line]) : line);
        carry = [];
        start = end + 1;
      }
      if (start < chunk.length) carry.push(chunk.subarray(start));
    }
    if (carry.length) takeLine(Buffer.concat(carry));
  } finally {
    await file.close();
  }
  return count;
}

/**
 * Fills the prompt counts that the bounded scan left out, newest session first.
 * A count stays cached until its file changes, so a scan that runs out of time
 * leaves less for the next one.
 */
export async function fillMissingPromptCounts(records: ExternalSessionDiscoveryRecord[]): Promise<void> {
  const deadline = performance.now() + BUDGET_MS;
  for (const record of records) {
    const filePath = record.sourcePath;
    const readRecord = RECORD_READERS[record.provider];
    if (record.messageCount != null || !readRecord || !filePath?.endsWith(".jsonl")) continue;
    const stat = safeStat(filePath);
    if (!stat?.isFile() || stat.size > MAX_BYTES) continue;
    let count = countCache.get(filePath, stat.size, stat.mtimeMs);
    if (count === undefined) {
      if (performance.now() > deadline) continue;
      try {
        count = await countPromptsInFile(filePath, record.provider, readRecord);
      } catch {
        continue;
      }
      countCache.set(filePath, stat.size, stat.mtimeMs, count);
    }
    // A session with a visible first prompt is never empty; 0 would hide it.
    if (count > 0 || !record.preview) record.messageCount = count;
  }
}
