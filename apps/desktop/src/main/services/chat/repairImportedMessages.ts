import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { PRODUCT_NAME_PATTERN } from "../../../shared/brandNames";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import { isAdeContinuityPrompt } from "../externalSessions/discoveryUtils";
import { COMPACT_REPLAY_HEADER, CROSS_PROVIDER_REPLAY_HEADER, MISSED_TURNS_REPLAY_HEADER, REVIEWED_RECAP_REPLAY_HEADER } from "./crossProviderReplayFork";
import { importedUserText } from "../externalSessions/events/common";
import { readOriginalAntigravityMessage } from "./acpHost/acpDialects/antigravitySessionLog";

export type ImportedMessageRepair = {
  chatSessionId: string;
  laneId: string;
  sourceSessionId: string;
  sourcePath: string;
  digest?: string;
};

function refuse(reason: string): never {
  throw new AdeExpectedError(reason, "user");
}

function parseEnvelope(line: string): AgentChatEventEnvelope {
  try {
    return JSON.parse(line) as AgentChatEventEnvelope;
  } catch {
    // JSON.parse errors can contain private transcript excerpts.
    return refuse("Unreadable transcript. No repair performed.");
  }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// A replay or continuity prompt can start with the entire prior conversation.
// Cleaning across its launch directive would discard that conversation. Only
// extend a visible replay, and clean its two parts independently.
function restoredUserText(raw: string, imported: string): string {
  if (isAdeContinuityPrompt(raw) || [COMPACT_REPLAY_HEADER, CROSS_PROVIDER_REPLAY_HEADER, MISSED_TURNS_REPLAY_HEADER, REVIEWED_RECAP_REPLAY_HEADER]
    .some((header) => raw.startsWith(header))) {
    const boundary = raw.search(new RegExp(`\\n\\n\\[${PRODUCT_NAME_PATTERN} launch directive\\]`, "iu"));
    if (boundary > 0) {
      const replay = importedUserText(raw.slice(0, boundary));
      if (replay.startsWith(imported)) {
        return [replay, importedUserText(raw.slice(boundary))].filter(Boolean).join("\n\n");
      }
    }
  }
  return importedUserText(raw);
}

/**
 * Caller holds the transcript write lock. Preview and apply both derive the
 * replacements from the provider. A digest binds only the verified pairs so
 * messages appended between preview and apply stay in the latest file.
 */
export async function repairImportedMessages(
  file: string,
  request: ImportedMessageRepair,
  assertIdle: () => void,
  beforeReplace?: () => void,
): Promise<{ count: number; digest: string; applied: boolean }> {
  const { chatSessionId, sourceSessionId, laneId, sourcePath } = request;
  const stat = await fs.promises.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 32n * 1024n * 1024n) {
    refuse("Repair needs one regular chat transcript under 32 MiB.");
  }
  const raw = await fs.promises.readFile(file);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  if (!text.endsWith("\n")) refuse("The transcript has an unfinished write.");
  const lines = text.split("\n");
  const pairs: [number, string, string][] = [];
  const seen = new Set<number>();
  const belongs = (row: AgentChatEventEnvelope) =>
    row.sessionId === chatSessionId && row.provenance?.targetKind === "external_import"
    && row.provenance.sourceSessionId === sourceSessionId && row.provenance.laneId === laneId;
  // A reply can emit reasoning, text and several tool calls before its notice.
  // Index only supported messages, scoped to this import, and flag duplicate steps.
  const messages = new Map<number, number | null>();
  const notices: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.includes('"agy:')) continue;
    const row = parseEnvelope(line);
    if (!belongs(row)) continue;
    const key = row.provenance?.messageId ?? "";
    if (key.endsWith(":clipped")) notices.push(i);
    const match = /^agy:(\d+)(:text)?$/.exec(key);
    if (!match || row.event.type !== (match[2] ? "text" : "user_message")) continue;
    const idx = Number(match[1]);
    messages.set(idx, messages.has(idx) ? null : i);
  }
  let added = 0;
  for (const i of notices) {
    const notice = parseEnvelope(lines[i]!);
    const match = /^agy:(\d+):clipped$/.exec(notice.provenance?.messageId ?? "");
    if (!match || !belongs(notice) || notice.event.type !== "system_notice"
      || !notice.event.message.endsWith("the copy shows its start.")) continue;
    const idx = Number(match[1]);
    const index = messages.get(idx);
    // Reasoning-only steps, tool calls and subagent reports have no prompt or answer.
    if (index === undefined) continue;
    if (index === null || index >= i || !Number.isSafeInteger(idx) || seen.has(idx) || seen.size >= 64) {
      refuse("A clipped message could not be matched uniquely to its original.");
    }
    const row = parseEnvelope(lines[index]!);
    const event = row.event;
    if (typeof row.sequence !== "number" || typeof notice.sequence !== "number" || notice.sequence <= row.sequence
      || (event.type !== "user_message" && event.type !== "text")) {
      refuse("The clipped message has an unexpected role or sequence.");
    }
    seen.add(idx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const source = readOriginalAntigravityMessage(sourcePath, idx, event.type);
    if (source === "oversize") continue;
    if (!source) refuse("The complete original message could not be verified.");
    // Clean both versions independently. The cut may be inside a wrapper or whitespace.
    const expected = event.type === "user_message" ? importedUserText(source.imported) : source.imported;
    const original = event.type === "user_message" ? restoredUserText(source.full, expected) : source.full;
    if (original === event.text) continue;
    if (!expected.trim() || expected !== event.text) {
      refuse("The original does not match the imported message.");
    }
    if (source.full === source.imported || !original.startsWith(expected) || original.length <= expected.length) continue;
    added += Buffer.byteLength(original);
    if (added > 4 * 1024 * 1024) refuse("Too much message text for one repair.");
    pairs.push([idx, sha(event.text), sha(original)]);
    event.text = original;
    // Preserve every sequence number and all unrelated lines, including later turns.
    notice.event.message = "Full message restored from the original Antigravity log.";
    lines[index] = JSON.stringify(row);
    lines[i] = JSON.stringify(notice);
  }

  const digest = sha(JSON.stringify([chatSessionId, sourceSessionId, laneId, pairs]));
  const preview = { count: pairs.length, digest, applied: false };
  if (request.digest === undefined || !pairs.length) return preview;
  if (digest !== request.digest) refuse("The messages changed. Preview the repair again.");

  const backup = `${file}.${randomUUID()}.repair.bak`;
  const temp = `${backup}.tmp`;
  assertIdle();
  await fs.promises.writeFile(backup, raw, { flag: "wx", mode: 0o600, flush: true });
  const pending = await fs.promises.open(temp, "wx", 0o600);
  try {
    try {
      await pending.writeFile(lines.join("\n"));
      await pending.sync();
    } finally {
      await pending.close();
    }
    const current = await fs.promises.lstat(file, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs
      || current.size !== stat.size) refuse("The transcript changed during repair.");
    assertIdle();
    beforeReplace?.();
    fs.renameSync(temp, file);
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => {});
    throw error;
  }
  return { ...preview, applied: true };
}
