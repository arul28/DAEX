import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import { ANTIGRAVITY_TEXT_LIMIT, readOriginalAntigravityMessage } from "./acpHost/acpDialects/antigravitySessionLog";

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
  let added = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]!.includes(":clipped")) continue;
    const notice = parseEnvelope(lines[i]!);
    const match = /^agy:(\d+):clipped$/.exec(notice.provenance?.messageId ?? "");
    if (!match || !belongs(notice) || notice.event.type !== "system_notice"
      || !notice.event.message.endsWith("the copy shows its start.")) continue;
    const idx = Number(match[1]);
    const row = parseEnvelope(lines[i - 1]!);
    const event = row.event;
    if (!Number.isSafeInteger(idx) || seen.has(idx) || seen.size >= 64 || !belongs(row)
      || typeof row.sequence !== "number" || notice.sequence !== row.sequence + 1
      || (event.type !== "user_message" && event.type !== "text")
      || row.provenance?.messageId !== `agy:${idx}${event.type === "text" ? ":text" : ""}`) {
      refuse("A clipped message could not be matched uniquely to its original.");
    }
    seen.add(idx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const original = readOriginalAntigravityMessage(sourcePath, idx, event.type);
    // A large step can trigger a warning even when the visible text is whole.
    if (original === event.text) continue;
    if (!original || !original.startsWith(event.text)
      || event.text.length < ANTIGRAVITY_TEXT_LIMIT - 32 || event.text.length > ANTIGRAVITY_TEXT_LIMIT) {
      refuse("The original does not match the imported message at the text limit.");
    }
    added += Buffer.byteLength(original);
    if (added > 4 * 1024 * 1024) refuse("Too much message text for one repair.");
    pairs.push([idx, sha(event.text), sha(original)]);
    event.text = original;
    // Preserve every sequence number and all unrelated lines, including later turns.
    notice.event.message = "Full message restored from the original Antigravity log.";
    lines[i - 1] = JSON.stringify(row);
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
