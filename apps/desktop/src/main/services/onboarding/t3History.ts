import fs from "node:fs/promises";
import path from "node:path";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import { isT3History } from "../../../shared/t3Import";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { isT3Model, matchT3Model } from "../../../shared/t3Model";
import { createFileExclusive } from "../state/durableFile";
import type { createSessionService } from "../sessions/sessionService";
import type { T3History } from "./t3Source";

type Destination = {
  sessions: Pick<ReturnType<typeof createSessionService>, "get" | "create">;
  laneId: string;
  chatTranscriptsDir: string;
  transcriptsDir: string;
};

function validTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validate(history: T3History) {
  if (!isT3History(history?.id) || typeof history.title !== "string" || !history.title || history.title.length > 360 ||
      !validTime(history.startedAt) || !validTime(history.lastActivityAt) || history.startedAt > history.lastActivityAt ||
      typeof history.pinned !== "boolean" || (history.snoozedUntil !== null && !validTime(history.snoozedUntil)) ||
      (history.settledAt !== null && !validTime(history.settledAt)) ||
      (history.model !== undefined && !isT3Model(history.model)) ||
      !Array.isArray(history.messages) || !history.messages.length || history.messages.length > 10000) return false;
  let bytes = 0;
  for (const row of history.messages) {
    if (!validTime(row?.at) || (row.role !== "user" && row.role !== "assistant") || typeof row.text !== "string") return false;
    bytes += Buffer.byteLength(row.text);
  }
  return bytes <= 4 * 1024 * 1024;
}

const writing = new Set<string>();

/** Only a catalog-matched model and effort; no agent, provider state, draft, replay, executable event or tool arguments. */
export async function writeT3History(dest: Destination, histories: T3History[]) {
  if (!Array.isArray(histories) || histories.length > 64 || !histories.every(validate)) throw new Error("Invalid chat batch");
  let copied = 0;
  let existing = 0;
  for (const history of histories) {
    const sessionId = history.id;
    const target = path.join(dest.chatTranscriptsDir, sessionId + ".jsonl");
    if (dest.sessions.get(sessionId)) { existing++; continue; }
    if (writing.has(target)) throw new Error("Already importing this chat");
    writing.add(target);
    try {
      const t3Model = history.model && matchT3Model(history.model, MODEL_REGISTRY)?.t3Model;
      const jsonl = history.messages.map(({ at, role, text }, index) => {
        const key = String(index + 1);
        const envelope: AgentChatEventEnvelope = {
          sessionId, timestamp: at, sequence: index + 1,
          event: role === "user" ? { type: "user_message", text, messageId: key } : { type: "text", text, itemId: key },
          provenance: {
            targetKind: "external_import", role: role === "assistant" ? "agent" : "user", laneId: dest.laneId, sourceSessionId: sessionId,
            ...(index === 0 && t3Model ? { t3Model } : {}),
          },
        };
        return JSON.stringify(envelope) + "\n";
      }).join("");
      // Publish complete content before the row. A crash in between leaves an
      // unlisted file. A retry can adopt it only if its bytes match exactly.
      try {
        createFileExclusive(target, jsonl, { mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Never overwrite an unrelated file. A changed orphan is a skip for
        // this one chat, not a reason to block every later project on retry.
        const stat = await fs.lstat(target);
        if (!stat.isFile() || stat.size !== Buffer.byteLength(jsonl) || (await fs.readFile(target, "utf8")) !== jsonl) continue;
      }
      if (dest.sessions.get(sessionId)) { existing++; continue; }
      dest.sessions.create({
        sessionId, laneId: dest.laneId, ptyId: null, tracked: true, title: history.title,
        startedAt: history.startedAt, lastActivityAt: history.lastActivityAt,
        transcriptPath: path.join(dest.transcriptsDir, sessionId + ".chat.jsonl"),
        toolType: "t3-chat", chatSessionId: sessionId,
        importedHistory: {
          preview: history.messages.at(-1)!.text.slice(0, 240).replace(/\s+/g, " "),
          pinned: history.pinned, settledAt: history.settledAt, snoozedUntil: history.snoozedUntil,
        },
      });
      copied++;
    } finally {
      writing.delete(target);
      // One brain serves every chat: let it answer between copies.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return { copied, existing };
}
