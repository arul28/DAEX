import type { WhereMachineOption } from "../../../../../shared/whereScope";
import type { ApiConnection, ConnectionDraft } from "../../../../../shared/apiConnections";
export { API_FORMATS, type ApiConnection, type ApiFormat, type ConnectionDraft } from "../../../../../shared/apiConnections";

export type ConnectionComputer = WhereMachineOption & {
  /** Only an online computer explicitly available for a non-waking check. */
  canCheck?: boolean;
};

export class ConnectionError extends Error {}

export type ConnectionActions = {
  remove?: (connection: ApiConnection) => Promise<void>;
  list: (draft: ConnectionDraft, computer: string, signal: AbortSignal) => Promise<string[]>;
  test: (draft: ConnectionDraft, computer: string, model: string, signal: AbortSignal) => Promise<void>;
  save: (draft: ConnectionDraft, models: string[], testedModel?: string, revision?: string) => Promise<void>;
};
