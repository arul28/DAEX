import fs from "node:fs";
import { performance } from "node:perf_hooks";
import type { ExternalSessionProvider } from "../../../shared/types/externalSessions";
import { neutralCopilotRecord } from "./discoverCopilot";
import { neutralGrokRecord } from "./discoverGrok";
import { neutralKimiRecord } from "./discoverKimi";
import { museMessagesFromLogLines } from "./discoverMuse";
import { neutralQwenRecord } from "./discoverQwen";
import {
  asRecord,
  countExternalSessionUserMessages,
  createFileRecordCache,
  isCanonicalCodexUserRecord,
  safeParseJson,
  safeStat,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";

const MAX_BYTES = 256 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const BUDGET_MS = 500;

type PromptReader = {
  /** Text that every line with a prompt has, so the other lines are never decoded. */
  marker: string;
  /** The record in the form the shared counter reads (a list when one line holds several), or null when it is no turn. */
  read: (record: Record<string, unknown>) => unknown;
  /**
   * For a provider that writes one prompt as two records: true on the record to
   * count. The others count only in a history that never has that form.
   */
  isPreferred?: (record: Record<string, unknown>) => boolean;
};

const asStored = { marker: '"user', read: (record: Record<string, unknown>) => record };

/** Providers with a JSONL history. The others count from their own index. */
const PROMPT_READERS: Partial<Record<ExternalSessionProvider, PromptReader>> = {
  claude: asStored,
  cursor: asStored,
  droid: asStored,
  pi: asStored,
  codex: { ...asStored, isPreferred: isCanonicalCodexUserRecord },
  copilot: { marker: '"user', read: neutralCopilotRecord },
  grok: { marker: '"user', read: neutralGrokRecord },
  kimi: { marker: '"user', read: neutralKimiRecord, isPreferred: (record) => record.type === "context.append_message" },
  qwen: { marker: '"user', read: neutralQwenRecord },
  muse: {
    marker: "runtime.user_intent.accepted",
    read: (record) => museMessagesFromLogLines([record]).filter((message) => message.role === "user"),
  },
};

/** `null` is a cached answer: this file takes longer to count than a scan may wait. */
const countCache = createFileRecordCache<number | null>();

async function countPromptsInFile(
  filePath: string,
  provider: ExternalSessionProvider,
  reader: PromptReader,
): Promise<number | null> {
  const deadline = performance.now() + BUDGET_MS;
  let preferred = 0;
  let other = 0;
  let hasPreferred = false;
  const takeLine = (line: Buffer): void => {
    // Tool output is most of a long session. It is a user record too, but without text of the person's own.
    if (!line.includes(reader.marker) || (line.includes('"type":"tool_result"') && !line.includes('"type":"text"'))) return;
    const record = asRecord(safeParseJson(line.toString("utf8")));
    const turn = record ? reader.read(record) : null;
    if (!record || !turn) return;
    const prompts = countExternalSessionUserMessages([turn].flat(), provider);
    if (reader.isPreferred?.(record)) {
      hasPreferred = true;
      preferred += prompts;
    } else {
      other += prompts;
    }
  };
  const file = await fs.promises.open(filePath, "r");
  try {
    let carry: Buffer[] = [];
    for (;;) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, null);
      if (!bytesRead) break;
      if (performance.now() > deadline) return null;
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
  return hasPreferred ? preferred : other;
}

/**
 * Fills the prompt counts that the bounded scan left out, newest session first.
 * A count stays cached until its file changes, so a scan that runs out of time
 * leaves less for the next one. The last file can start just before the scan's
 * time ends, so the wait is at most twice the budget.
 */
export async function fillMissingPromptCounts(records: ExternalSessionDiscoveryRecord[]): Promise<void> {
  const deadline = performance.now() + BUDGET_MS;
  for (const record of records) {
    const filePath = record.sourcePath;
    const reader = PROMPT_READERS[record.provider];
    if (record.messageCount != null || !reader || !filePath?.endsWith(".jsonl")) continue;
    const stat = safeStat(filePath);
    if (!stat?.isFile() || stat.size > MAX_BYTES) continue;
    let count = countCache.get(filePath, stat.size, stat.mtimeMs);
    if (count === undefined) {
      if (performance.now() > deadline) continue;
      try {
        count = await countPromptsInFile(filePath, record.provider, reader);
      } catch {
        continue;
      }
      countCache.set(filePath, stat.size, stat.mtimeMs, count);
    }
    // A session with a visible first prompt is never empty; 0 would hide it.
    if (count !== null && (count > 0 || !record.preview)) record.messageCount = count;
  }
}
