import { isBotId } from "./types/bots";

/** Where a computer's `chats.locate` says a chat lives. */
export type ChatLocationScope =
  | { kind: "project"; projectId: string; name: string | null; rootPath: string | null }
  | { kind: "personal" }
  /** A scout's chat (DAEX Scouts). `botId` is null when the brain that has it could not name the scout. */
  | { kind: "bots"; botId: string | null };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The answer itself, unwrapped from a `machines.call` envelope (`{ result }`) when it came through one. */
export function unwrapChatLocateAnswer(answer: unknown): unknown {
  const outer = record(answer);
  return outer && "result" in outer ? outer.result : answer;
}

/** The scope of a found chat; null when it was not found or the answer can't be read. */
export function readChatLocateScope(value: unknown): ChatLocationScope | null {
  const answer = record(value);
  const scope = record(answer?.scope);
  if (!answer || answer.found !== true || !scope) return null;
  if (scope.kind === "personal") return { kind: "personal" };
  if (scope.kind === "bots") {
    const botId = text(scope.botId);
    return { kind: "bots", botId: botId && isBotId(botId) ? botId : null };
  }
  const projectId = text(scope.projectId);
  if (scope.kind !== "project" || !projectId) return null;
  return { kind: "project", projectId, name: text(scope.name), rootPath: text(scope.rootPath) };
}

/**
 * The computer answered that it has no such chat and no deleted copy of it.
 * A chat in its Recently deleted is not this: its saved copy may still open.
 */
export function chatLocateSaysMissing(value: unknown): boolean {
  const answer = record(value);
  return answer?.found === false && !record(answer.deleted);
}
