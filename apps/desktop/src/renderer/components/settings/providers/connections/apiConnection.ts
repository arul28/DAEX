import type { WhereMachineOption } from "../../../../../shared/whereScope";
import type { ApiConnection, ConnectionDraft } from "../../../../../shared/apiConnections";
export { API_FORMATS, type ApiConnection, type ApiFormat, type ConnectionDraft } from "../../../../../shared/apiConnections";

export type ConnectionComputer = WhereMachineOption & {
  /** Only an online computer explicitly available for a non-waking check. */
  canCheck?: boolean;
};

export class ConnectionError extends Error {}

export const MODEL_NICKNAME_MAX = 80;

const FORBIDDEN_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function getModelNickname(
  nicknames: Readonly<Record<string, string>> | undefined,
  modelId: string,
): string | undefined {
  if (!nicknames || !Object.hasOwn(nicknames, modelId)) return undefined;
  const value = nicknames[modelId];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function sanitizeModelNickname(value: string): string {
  const normalized = value.replace(/[\p{Cc}]+/gu, " ").trim();
  if (normalized.length <= MODEL_NICKNAME_MAX) return normalized;
  const cut = normalized.slice(0, MODEL_NICKNAME_MAX);
  const lastCode = cut.charCodeAt(cut.length - 1);
  const safeCut = lastCode >= 0xd800 && lastCode <= 0xdbff ? cut.slice(0, -1) : cut;
  return safeCut.trim();
}

export function buildModelNicknames(
  models: readonly string[],
  nicknames: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!nicknames) return result;
  for (const id of models) {
    if (FORBIDDEN_MODEL_KEYS.has(id) || !Object.hasOwn(nicknames, id)) continue;
    const raw = nicknames[id];
    if (typeof raw !== "string") continue;
    const cleaned = sanitizeModelNickname(raw);
    if (cleaned) result[id] = cleaned;
  }
  return result;
}

export function formatModelWithNickname(modelId: string, nickname: string | undefined): string {
  return nickname && nickname !== modelId ? `${nickname} (${modelId})` : modelId;
}

export type ConnectionActions = {
  remove?: (connection: ApiConnection) => Promise<void>;
  list: (draft: ConnectionDraft, computer: string, signal: AbortSignal) => Promise<string[]>;
  test: (draft: ConnectionDraft, computer: string, model: string, signal: AbortSignal) => Promise<void>;
  save: (
    draft: ConnectionDraft,
    models: string[],
    modelNicknames: Record<string, string>,
    testedModel?: string,
    revision?: string,
  ) => Promise<void>;
};
