import type { WhereMachineOption } from "../../../../../shared/whereScope";
import type { ApiConnection, ConnectionDraft, ModelsByHarness } from "../../../../../shared/apiConnections";
export { getModelNickname } from "../../../../lib/connectionModelLabel";
export { API_FORMATS, type ApiConnection, type ApiFormat, type ConnectionDraft } from "../../../../../shared/apiConnections";

export type ConnectionComputer = WhereMachineOption & {
  /** Only an online computer explicitly available for a non-waking check. */
  canCheck?: boolean;
};

export class ConnectionError extends Error {}

/** Display only a usable last four. A mask alone can still represent a saved key. */
export function maskedKeyTail(value?: string): string | null {
  const suffix = value?.trim().replace(/^[•….*\s]+/u, "");
  return suffix && /^[\x21-\x7e]{1,4}$/.test(suffix) && /[a-z0-9]/i.test(suffix) ? `••••${suffix}` : null;
}

export const connectionSelectStyle = { width: "100%", minWidth: 0, height: 34, fontSize: 13, fontWeight: 400 };

export const MODEL_NICKNAME_MAX = 80;

const FORBIDDEN_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

/** `modelsByHarness`: what the provider lists for one agent. `[]` is an answer (none), a missing agent is not. */
export type ConnectionModelList = { models: string[]; modelsByHarness?: ModelsByHarness };

export type ConnectionActions = {
  remove?: (connection: ApiConnection) => Promise<void>;
  list: (draft: ConnectionDraft, computer: string, signal: AbortSignal) => Promise<ConnectionModelList>;
  test: (draft: ConnectionDraft, computer: string, model: string, signal: AbortSignal) => Promise<void>;
  save: (
    draft: ConnectionDraft,
    models: string[],
    modelNicknames: Record<string, string>,
    testedModel?: string,
    revision?: string,
    /** Left out: nothing to say about it. `{}` drops what was saved before. */
    modelsByHarness?: ModelsByHarness,
  ) => Promise<ApiConnection>;
};
