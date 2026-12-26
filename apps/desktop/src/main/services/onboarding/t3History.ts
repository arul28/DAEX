import fs from "node:fs/promises";
import path from "node:path";
import type { AgentChatCreateArgs, AgentChatEventEnvelope, AgentChatSession } from "../../../shared/types";
import { isT3History, type T3Fork, type T3ForkResult } from "../../../shared/t3Import";
import { MODEL_REGISTRY } from "../../../shared/modelRegistry";
import { captureError } from "../../../shared/sentry/capture";
import { continuesT3Chat, isT3Model, matchT3Model, t3EffortTiers } from "../../../shared/t3Model";
import {
  buildTranscriptReplayDocument,
  fitTranscriptReplayToBudget,
  replayBudgetChars,
  replayMaxCharsForProvider,
} from "../chat/crossProviderReplayFork";
import { createFileExclusive, writeFileAtomic } from "../state/durableFile";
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

/**
 * DAEX runs a `scene` fence as a live page, and T3 Code has no such thing: there
 * it is a code block. Relabel it, so a copy stays plain text on every screen
 * that draws it, an older phone app included.
 */
function inert(text: string): string {
  // Looks back for the fence: matching it would re-read a long run of
  // backticks from each one.
  return text.replace(/(?<=`{3}|~{3})([ \t]*)scene\b/gi, "$1text");
}

const writing = new Set<string>();

/**
 * True for a file this import wrote for `sessionId`: each line starts with that
 * chat's own id. Where a disk has no links, a stop can leave only part of that
 * start, or an empty file.
 */
async function isOwnCopy(target: string, sessionId: string): Promise<boolean> {
  if (!(await fs.lstat(target)).isFile()) return false;
  const start = Buffer.from(JSON.stringify({ sessionId }).slice(0, -1) + ",");
  const file = await fs.open(target, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(start.length), 0, start.length, 0);
    return buffer.subarray(0, bytesRead).equals(start.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

/**
 * Only a catalog-matched model and effort; no agent, provider state, draft, replay, executable event or tool arguments.
 */
async function writeCopy(dest: Destination, history: T3History): Promise<"copied" | "existing" | "skipped"> {
  const sessionId = history.id;
  if (dest.sessions.get(sessionId)) return "existing";
  const target = path.join(dest.chatTranscriptsDir, sessionId + ".jsonl");
  if (writing.has(target)) throw new Error("Already importing this chat");
  writing.add(target);
  try {
    const t3Model = history.model && matchT3Model(history.model, MODEL_REGISTRY)?.t3Model;
    const jsonl = history.messages.map(({ at, role, text }, index) => {
      const key = String(index + 1);
      const envelope: AgentChatEventEnvelope = {
        sessionId, timestamp: at, sequence: index + 1,
        event: role === "user"
          ? { type: "user_message", text: inert(text), messageId: key }
          : { type: "text", text: inert(text), itemId: key },
        provenance: {
          targetKind: "external_import", role: role === "assistant" ? "agent" : "user", laneId: dest.laneId, sourceSessionId: sessionId,
          ...(index === 0 && t3Model ? { t3Model } : {}),
        },
      };
      return JSON.stringify(envelope) + "\n";
    }).join("");
    // Publish complete content before the row. A stop in between leaves a
    // file no chat lists, and T3 may have added messages since: write that
    // one again. A file that is not ours is never touched, and costs only
    // this one chat, not every later project.
    try {
      createFileExclusive(target, jsonl, { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await isOwnCopy(target, sessionId))) return "skipped";
      writeFileAtomic(target, jsonl, { mode: 0o600, renameOnly: true });
      // Sync may have brought the chat in while the file was read.
      if (dest.sessions.get(sessionId)) return "existing";
    }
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
    return "copied";
  } finally {
    writing.delete(target);
  }
}

/** What a batch did. `failed` says why it stopped part way: the counts before it are still right. */
export type T3Saved = { copied: number; existing: number; skipped: number; failed?: string };

export async function writeT3History(dest: Destination, histories: T3History[]): Promise<T3Saved> {
  if (!Array.isArray(histories) || histories.length > 64 || !histories.every(validate)) throw new Error("Invalid chat batch");
  const saved: T3Saved = { copied: 0, existing: 0, skipped: 0 };
  for (const history of histories) {
    try {
      saved[await writeCopy(dest, history)]++;
    } catch (error) {
      saved.failed = error instanceof Error ? error.message : String(error);
      break;
    }
    // One brain serves every chat: let it answer between copies.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return saved;
}

type ForkServices = {
  source(id: string): { id: string; laneId: string; title: string; toolType: string | null; archivedAt?: string | null } | null;
  exists(id: string): boolean;
  /** Every saved row. Throws when the file is there but can't be read. */
  readTranscript(id: string): Promise<AgentChatEventEnvelope[]>;
  sessionIdFor(idempotencyKey: string): string;
  create(args: AgentChatCreateArgs & { idempotencyKey: string; deferProviderWarmup: true; rememberLaunchDefaults: false }): Promise<AgentChatSession>;
  /** Keeps `replay` for the new chat's first message, then writes the copied turns into it. */
  seed(id: string, rows: AgentChatEventEnvelope[], replay: string): Promise<void>;
  remove(id: string): Promise<unknown>;
};

/**
 * Makes a regular Work chat that continues a copy, only after a person submits
 * their first prompt. No source credentials, provider resume ids, permission
 * flags or commands can enter this path. The ordinary pinned send consumes the
 * replay once.
 */
export function createT3Fork(services: ForkServices) {
  const running = new Set<string>();
  return async (args: T3Fork): Promise<T3ForkResult> => {
    if (!isT3History(args?.sourceId) || typeof args.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(args.requestId)) {
      throw new Error("Invalid T3 Code request.");
    }
    const source = services.source(args.sourceId);
    if (!source || source.archivedAt || source.toolType !== "t3-chat") throw new Error("This copy is unavailable.");
    const model = MODEL_REGISTRY.find((row) => row.id === args.modelId && continuesT3Chat(row));
    if (!model || (args.effort !== undefined && !t3EffortTiers(model).includes(args.effort))) {
      throw new Error("Choose an available model and reasoning effort.");
    }
    const provider = model.providerRoute === "codex-cli" ? "codex" : "claude";
    const idempotencyKey = "t3:" + args.sourceId + ":" + args.requestId;
    const id = services.sessionIdFor(idempotencyKey);
    if (running.has(id)) throw new Error("This chat is still being prepared.");
    running.add(id);
    let createdId: string | undefined;
    try {
      // Reconstruct plain text even on reopened/synced copies. A source row
      // must never supply attachments, executable cards or provider metadata.
      let size = 0;
      const rows = (await services.readTranscript(source.id)).map(({ event, timestamp, sequence }, index): AgentChatEventEnvelope => {
        if ((event.type !== "user_message" && event.type !== "text") || typeof event.text !== "string" ||
            sequence !== index + 1 || index >= 10_000 || (size += Buffer.byteLength(event.text)) > 4 * 1024 * 1024) {
          throw new Error("Incomplete T3 Code transcript.");
        }
        const messageId = "t3-history:" + index;
        return {
          sessionId: id, timestamp,
          event: event.type === "user_message" ? { type: "user_message", text: event.text, messageId }
            : { type: "text", text: event.text, messageId, itemId: messageId },
          provenance: { providerOrigin: "handoff_fork", sourceSessionId: source.id, targetKind: "external_import" },
        };
      });
      if (!rows.length) throw new Error("Incomplete T3 Code transcript.");
      // The answer to an earlier try can get lost. The turns are written last,
      // so a chat that holds them all is complete, and one a person already
      // wrote in is theirs. Anything else stopped part way: finish it.
      let kept = 0;
      const started = services.exists(id);
      if (started) {
        const turns = (await services.readTranscript(id)).filter(({ event }) => event.type === "user_message" || event.type === "text");
        kept = turns.filter(({ provenance }) => provenance?.sourceSessionId === source.id).length;
        if (kept < turns.length) kept = rows.length;
      }
      const transcript = buildTranscriptReplayDocument(rows, { detail: "compact" });
      // Consent for a shorter replay covers only the newest complete turns.
      // Ordinary handoffs may pin a much older opening question as well.
      const fit = fitTranscriptReplayToBudget(
        { ...transcript, firstUserEntry: null },
        Math.min(replayBudgetChars(model.contextWindow), replayMaxCharsForProvider(provider) ?? Infinity),
      );
      if (kept < rows.length && (!fit.keptTurnCount || (fit.truncated && args.acceptedTurnCount !== fit.keptTurnCount))) {
        return { kind: "shortened", kept: fit.keptTurnCount, total: fit.turnCount };
      }
      const created = await services.create({
        deferProviderWarmup: true, rememberLaunchDefaults: false,
        idempotencyKey, laneId: source.laneId, provider, model: model.providerModelId, modelId: model.id,
        reasoningEffort: args.effort, permissionMode: "default", fastMode: false,
        surface: "work", title: source.title || "T3 Code conversation",
      });
      if (!started) createdId = created.id;
      if (created.id !== id || created.modelId !== model.id || created.provider !== provider) throw new Error("Model unavailable.");
      if (kept < rows.length) await services.seed(id, rows.slice(kept), fit.text);
      return { kind: "ready", session: created };
    } catch (error) {
      // What stays behind is finished by the next try, so the first error matters more.
      if (createdId) await services.remove(createdId).catch((cleanup) => captureError(cleanup, {
        fingerprint: ["t3_import", "continue_cleanup"], tags: { area: "t3_import" },
      }));
      throw error;
    } finally {
      running.delete(id);
    }
  };
}
