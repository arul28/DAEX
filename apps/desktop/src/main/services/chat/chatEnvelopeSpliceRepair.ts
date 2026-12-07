import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";

const MAX_ENVELOPE_REPAIR_BYTES = 64 * 1024 * 1024;
const SPLICE_SCAN_YIELD_LINE_INTERVAL = 1_024;
const SPLICE_SCAN_YIELD_BUDGET_MS = 8;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function lineMayContainTextEnvelope(line: string): boolean {
  return line.includes('"type":"text"') || line.includes('"type": "text"');
}

export type ChatEnvelopeSpliceRepairResult = {
  changed: boolean;
  repairedTurns: number;
};

const NO_REPAIR: ChatEnvelopeSpliceRepairResult = { changed: false, repairedTurns: 0 };

type ParsedTextEnvelope = {
  envelope: AgentChatEventEnvelope;
  messageId: string;
  text: string;
  turnId: string;
};

type SdkAssistantMessage = {
  id: string;
  text: string;
  normalizedText: string;
};

function parseTextEnvelope(line: string): ParsedTextEnvelope | null {
  if (!line || !lineMayContainTextEnvelope(line)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const envelope = parsed as AgentChatEventEnvelope;
  if (!envelope.event || envelope.event.type !== "text") return null;
  const turnId = envelope.event.turnId?.trim() ?? "";
  const messageId = envelope.event.messageId?.trim() ?? "";
  if (!turnId || !messageId || typeof envelope.event.text !== "string") return null;
  return { envelope, messageId, text: envelope.event.text, turnId };
}

function normalizeText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "");
}

function extractSdkMessageId(message: SessionMessage): string | null {
  const payload = message.message;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const id = (payload as { id?: unknown }).id;
  return typeof id === "string" && id.trim().length ? id.trim() : null;
}

function extractSdkAssistantText(message: SessionMessage): string {
  const payload = message.message;
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
  const content = (payload as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    const record = block as { type?: unknown; text?: unknown };
    return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
  }).join("");
}

function sdkAssistantMessages(messages: SessionMessage[]): SdkAssistantMessage[] {
  return messages.flatMap((message) => {
    if (message.type !== "assistant") return [];
    const id = extractSdkMessageId(message);
    const text = extractSdkAssistantText(message);
    const normalizedText = normalizeText(text);
    return id && normalizedText ? [{ id, text, normalizedText }] : [];
  });
}

function findSdkMatch(
  runText: string,
  messages: SdkAssistantMessage[],
  startAt: number,
): { messages: SdkAssistantMessage[]; nextIndex: number } | null {
  const normalizedRun = normalizeText(runText);
  if (!normalizedRun) return null;

  for (let start = startAt; start < messages.length; start += 1) {
    let combined = "";
    for (let end = start; end < messages.length; end += 1) {
      combined = normalizeText(`${combined}${messages[end]!.normalizedText}`);
      // Only an EXACT match may rebuild. A superset match (SDK text merely
      // starting with the run) could splice content the ADE transcript never
      // showed into history; a partial match (SDK covering only a prefix of
      // the run) would drop the run's uncovered tail. Both fall back to the
      // caller's lossless local merge instead.
      if (combined === normalizedRun) {
        return { messages: messages.slice(start, end + 1), nextIndex: end + 1 };
      }
      if (normalizedRun.startsWith(combined)) continue;
      break;
    }
  }
  return null;
}

function rebuiltLine(
  first: AgentChatEventEnvelope,
  messageId: string,
  text: string,
  sequenceOffset = 0,
): string {
  const event = first.event.type === "text"
    ? { ...first.event, text, messageId }
    : first.event;
  const envelope: AgentChatEventEnvelope = {
    ...first,
    event,
    ...(typeof first.sequence === "number" ? { sequence: first.sequence + sequenceOffset } : {}),
  };
  return JSON.stringify(envelope);
}

/**
 * Repair the historical Claude stream-fragment splice signature in ADE JSONL.
 * Unknown/non-envelope lines and every non-text envelope are retained verbatim.
 */
export function repairSplicedEnvelopeLines(
  lines: string[],
  sdkMessages: SessionMessage[],
): { lines: string[]; changed: boolean; repairedTurns: number } {
  const assistants = sdkAssistantMessages(sdkMessages);
  const output: string[] = [];
  let sdkCursor = 0;
  const repairedTurnIds = new Set<string>();

  for (let index = 0; index < lines.length;) {
    const first = parseTextEnvelope(lines[index] ?? "");
    if (!first) {
      output.push(lines[index] ?? "");
      index += 1;
      continue;
    }

    const run: ParsedTextEnvelope[] = [first];
    let nextIndex = index + 1;
    while (nextIndex < lines.length) {
      const next = parseTextEnvelope(lines[nextIndex] ?? "");
      if (!next || next.turnId !== first.turnId) break;
      run.push(next);
      nextIndex += 1;
    }

    const distinctIds = new Set(run.map((entry) => entry.messageId));
    const detected = run.length >= 3 && distinctIds.size === run.length;
    if (!detected) {
      output.push(...lines.slice(index, nextIndex));
      index = nextIndex;
      continue;
    }

    const runText = run.map((entry) => entry.text).join("");
    const sdkMatch = findSdkMatch(runText, assistants, sdkCursor);
    if (sdkMatch) {
      output.push(...sdkMatch.messages.map((message, offset) =>
        rebuiltLine(first.envelope, message.id, message.text, offset)));
      sdkCursor = sdkMatch.nextIndex;
    } else {
      output.push(rebuiltLine(first.envelope, first.messageId, runText));
    }
    repairedTurnIds.add(first.turnId);
    index = nextIndex;
  }

  const changed = output.length !== lines.length
    || output.some((line, index) => line !== lines[index]);

  return {
    lines: changed ? output : lines.slice(),
    changed,
    repairedTurns: changed ? repairedTurnIds.size : 0,
  };
}

/** Bounded, best-effort, atomic file wrapper. Never throws. */
export function repairSplicedEnvelopeFileSync(
  filePath: string,
  sdkMessages: SessionMessage[],
  options?: { onSkip?: (reason: "oversize" | "read_failed" | "write_failed", detail?: unknown) => void },
): ChatEnvelopeSpliceRepairResult {
  try {
    if (!filePath || !fs.existsSync(filePath)) return NO_REPAIR;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return NO_REPAIR;
    if (stat.size > MAX_ENVELOPE_REPAIR_BYTES) {
      options?.onSkip?.("oversize", stat.size);
      return NO_REPAIR;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const repaired = repairSplicedEnvelopeLines(raw.split("\n"), sdkMessages);
    if (!repaired.changed) return NO_REPAIR;

    const backupPath = `${filePath}.splice.bak`;
    if (!fs.existsSync(backupPath)) {
      try {
        fs.copyFileSync(filePath, backupPath);
      } catch {
        // Backup is best-effort; the atomic replacement remains safe.
      }
    }

    const tempPath = `${filePath}.splice-${process.pid}-${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempPath, repaired.lines.join("\n"), "utf8");
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      options?.onSkip?.("write_failed", error);
      return NO_REPAIR;
    }
    return { changed: true, repairedTurns: repaired.repairedTurns };
  } catch (error) {
    options?.onSkip?.("read_failed", error);
    return NO_REPAIR;
  }
}

export type SplicedEnvelopeScanResult = {
  detected: boolean;
  skipped: boolean;
};

/**
 * Async streaming pre-scan of a DAEX JSONL transcript to check whether any
 * maximal consecutive same-turn text run matches the splice signature
 * (`run.length >= 3 && distinctIds.size === run.length`).
 *
 * Pre-filters lines before `JSON.parse`, yields periodically to keep the brain
 * event loop responsive, and lets callers skip `claudeSdk.getSessionMessages()`
 * completely for healthy transcripts. Never throws.
 */
export async function hasSplicedEnvelopeRunAsync(
  filePath: string,
  options?: { onSkip?: (reason: "oversize" | "read_failed", detail?: unknown) => void },
): Promise<SplicedEnvelopeScanResult> {
  try {
    if (!filePath) return { detected: false, skipped: false };
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return { detected: false, skipped: false };
      options?.onSkip?.("read_failed", error);
      return { detected: false, skipped: true };
    }
    if (!stat.isFile()) return { detected: false, skipped: false };
    if (stat.size > MAX_ENVELOPE_REPAIR_BYTES) {
      options?.onSkip?.("oversize", stat.size);
      return { detected: false, skipped: true };
    }
    if (stat.size === 0) return { detected: false, skipped: false };

    let activeTurnId: string | null = null;
    let runLength = 0;
    const distinctIds = new Set<string>();
    const flushRunIsSpliced = (): boolean => {
      const detected = runLength >= 3 && distinctIds.size === runLength;
      activeTurnId = null;
      runLength = 0;
      distinctIds.clear();
      return detected;
    };

    const processLine = (line: string): boolean => {
      const parsed = parseTextEnvelope(line);
      if (!parsed) {
        return runLength > 0 && flushRunIsSpliced();
      }
      if (activeTurnId === null) {
        activeTurnId = parsed.turnId;
        runLength = 1;
        distinctIds.add(parsed.messageId);
      } else if (parsed.turnId === activeTurnId) {
        runLength += 1;
        distinctIds.add(parsed.messageId);
      } else {
        if (flushRunIsSpliced()) return true;
        activeTurnId = parsed.turnId;
        runLength = 1;
        distinctIds.add(parsed.messageId);
      }
      return false;
    };

    let linesSinceYield = 0;
    let lastYieldAt = Date.now();
    const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
    let carry = "";
    try {
      for await (const chunk of stream) {
        const data = carry + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        let start = 0;
        let newlineIndex = data.indexOf("\n", start);
        while (newlineIndex !== -1) {
          const lineEnd = newlineIndex > start && data.charCodeAt(newlineIndex - 1) === 13
            ? newlineIndex - 1
            : newlineIndex;
          if (processLine(data.slice(start, lineEnd))) return { detected: true, skipped: false };
          start = newlineIndex + 1;
          linesSinceYield += 1;
          if (linesSinceYield >= SPLICE_SCAN_YIELD_LINE_INTERVAL) {
            linesSinceYield = 0;
            const now = Date.now();
            if (now - lastYieldAt >= SPLICE_SCAN_YIELD_BUDGET_MS) {
              await yieldToEventLoop();
              lastYieldAt = Date.now();
            }
          }
          newlineIndex = data.indexOf("\n", start);
        }
        carry = data.slice(start);
      }
      if (carry.length > 0) {
        const finalLine = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
        if (processLine(finalLine)) return { detected: true, skipped: false };
      }
      if (runLength > 0 && flushRunIsSpliced()) return { detected: true, skipped: false };
      return { detected: false, skipped: false };
    } finally {
      stream.destroy();
    }
  } catch (error) {
    options?.onSkip?.("read_failed", error);
    return { detected: false, skipped: true };
  }
}

/** Bounded, best-effort, async atomic file repair wrapper. Never throws. */
export async function repairSplicedEnvelopeFileAsync(
  filePath: string,
  sdkMessages: SessionMessage[],
  options?: { onSkip?: (reason: "oversize" | "read_failed" | "write_failed", detail?: unknown) => void },
): Promise<ChatEnvelopeSpliceRepairResult> {
  try {
    if (!filePath) return NO_REPAIR;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return NO_REPAIR;
      options?.onSkip?.("read_failed", error);
      return NO_REPAIR;
    }
    if (!stat.isFile()) return NO_REPAIR;
    if (stat.size > MAX_ENVELOPE_REPAIR_BYTES) {
      options?.onSkip?.("oversize", stat.size);
      return NO_REPAIR;
    }
    const raw = await fs.promises.readFile(filePath, "utf8");
    const repaired = repairSplicedEnvelopeLines(raw.split("\n"), sdkMessages);
    if (!repaired.changed) return NO_REPAIR;

    const backupPath = `${filePath}.splice.bak`;
    try {
      await fs.promises.copyFile(filePath, backupPath, fs.constants.COPYFILE_EXCL);
    } catch {
      // Backup already exists or is best-effort; atomic replacement remains safe.
    }

    const tempPath = `${filePath}.splice-${process.pid}-${randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tempPath, repaired.lines.join("\n"), "utf8");
      await fs.promises.rename(tempPath, filePath);
    } catch (error) {
      try {
        await fs.promises.unlink(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      options?.onSkip?.("write_failed", error);
      return NO_REPAIR;
    }
    return { changed: true, repairedTurns: repaired.repairedTurns };
  } catch (error) {
    options?.onSkip?.("read_failed", error);
    return NO_REPAIR;
  }
}
