/**
 * The connections one coding tool can start new chats on, on one computer:
 * its accounts, its own API key and the account's saved API connections. Kept
 * away from React, so the rules have one place.
 *
 * Nothing here moves a default. A default that is off or gone stops new chats
 * until a person picks another one, so no chat starts on a payer nobody chose.
 */
import { openCodeConsoleModelSource, type ApiConnection } from "../../../../../shared/apiConnections";
import { connectionSourceId, connectionSourceLabel, directConnectionReason } from "../../../../../shared/connectionCompatibility";
import {
  preferredConnection, type ConnectionHarness, type ConnectionId, type ConnectionPreferences, type ConnectionSelection, type ConnectionTarget,
} from "../../../../../shared/connectionPreferences";
import { decodeConnectionRoute } from "../../../../../shared/connectionRoute";
import type { AgentChatSessionSummary } from "../../../../../shared/types";
import { nativeKeyEndpoint, nativeKeyStorageKey, type NativeKeySource } from "../../../../../shared/nativeKeyLink";
import { DEFAULT_API_CREDENTIAL_ID, nativeKeyProvider, type NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../../../../../shared/whereScope";
import { CONSOLE_PLAN_LABELS } from "../../../shared/ModelPicker/pickerConnections";
import type { MachineFirstSettingsProvider } from "../providerPageModel";

/** The source tab of a tool's own sign-ins. */
export const ACCOUNT_SOURCE: Record<MachineFirstSettingsProvider, { id: string; label: string }> = {
  claude: { id: "claude", label: "Claude subscriptions" },
  codex: { id: "chatgpt", label: "ChatGPT subscriptions" },
  antigravity: { id: "google", label: "Google" },
  copilot: { id: "github", label: "GitHub" },
};

/** The source tab of a tool's own API key. The id is the key's provider. */
export const KEY_SOURCE_LABEL: Record<NativeKeyProvider, string> = {
  anthropic: "Anthropic API",
  openai: "OpenAI API",
  "antigravity-gemini": "Gemini API",
  copilot: "Copilot token",
  xai: "xAI API",
};

export const GOOGLE_ACCOUNT_ID: ConnectionId = "account:google";
export const accountConnectionId = (instanceId: string): ConnectionId => `account:${instanceId}`;
export const keyConnectionId = (provider: NativeKeyProvider, credentialId: string = DEFAULT_API_CREDENTIAL_ID): ConnectionId => `key:${provider}:${credentialId}`;
export const apiConnectionChoiceId = (id: string): ConnectionId => `api:${id}`;

/** A connection saved before tools were chosen one by one belongs to OpenCode only. */
export function connectionAllowsHarness(row: Pick<ApiConnection, "harnesses">, harness: ConnectionHarness): boolean {
  return row.harnesses ? row.harnesses.includes(harness) : harness === "opencode";
}

/** The default for new chats, only when it is a saved API connection. A computer's own registry answers for its accounts and its key. */
export function apiDefaultSelection(preferences: ConnectionPreferences, target: ConnectionTarget): ConnectionSelection | null {
  const selection = preferredConnection(preferences, target);
  return selection?.id.startsWith("api:") ? selection : null;
}

/** A paid default is a yes to one exact key. With no version, or another one than the key has now, a person must say it again. */
export function defaultNeedsConfirm(saved: ConnectionSelection, version: string | null | undefined): boolean {
  return !saved.id.startsWith("account:") && (!saved.keyVersion || saved.keyVersion !== version);
}

export type HarnessConnection = {
  row: ApiConnection;
  id: ConnectionId;
  source: string;
  sourceLabel: string;
  /** The models this source has. A Console key has some for each of its plans. */
  models: number;
  /** Why it can't run in this place. Null: it can. */
  problem: string | null;
  /** The tool can use it in a chat, but not in its terminal command. */
  chatOnly: boolean;
};

/** A key another tool already keeps, that this one could use through a link. */
export type LinkableKey = { source: NativeKeySource; label: string };

/** The key a link points at was replaced or removed. The link stays only so a person can delete it. */
function isStaleLink(row: ApiConnection): boolean {
  return Boolean(row.nativeKeyRef) && row.where.mode === "only" && row.where.machines.length === 0;
}

export function harnessConnections(
  rows: readonly ApiConnection[],
  nativeKeys: readonly NativeKeySource[],
  target: ConnectionTarget | null,
  harness: ConnectionHarness,
  place: { name: string; keptSeparate: boolean },
): { used: HarnessConnection[]; addable: HarnessConnection[]; linkable: LinkableKey[] } {
  const used: HarnessConnection[] = [];
  const addable: HarnessConnection[] = [];
  const own = nativeKeyProvider(harness);
  const allowedHere = (where: ApiConnection["where"]) => target === null
    || whereAllowsMachine(where, target.machineKey, target.machineKey === DAEX_CLOUD_WHERE_KEY, place.keptSeparate);
  for (const row of rows) {
    // The tool's own key has its own card and its own billing consent.
    if (row.nativeKeyRef && row.nativeKeyRef.provider === own) continue;
    // A Console key pays for OpenCode's own plans, and no other tool can use it.
    if (row.openCodeConsole && harness !== "opencode") continue;
    const direct = isStaleLink(row) ? "The saved key changed or was removed. Remove this link under Manage, then add it again."
      : directConnectionReason(row, harness, "chat");
    const allowed = allowedHere(row.where);
    const entry: HarnessConnection = {
      row, id: apiConnectionChoiceId(row.id), source: connectionSourceId(row), sourceLabel: connectionSourceLabel(row), models: row.models.length,
      problem: direct ?? (allowed ? null : `This key isn't allowed on ${place.name}. Change that under Manage.`),
      chatOnly: direct === null && directConnectionReason(row, harness, "cli") !== null,
    };
    if (row.openCodeConsole) {
      // Each plan is billed on its own, so each can be the default on its own. The switch is the key's: it covers both.
      for (const plan of ["opencode", "opencode-go"] as const) {
        const models = row.models.filter((model) => openCodeConsoleModelSource(model) === plan).length;
        if (models) used.push({ ...entry, source: plan, sourceLabel: CONSOLE_PLAN_LABELS[plan], models });
      }
      continue;
    }
    if (connectionAllowsHarness(row, harness)) used.push(entry);
    // Only offer a key that would work: the reason another one can't is in its editor.
    else if (entry.problem === null) addable.push(entry);
  }
  const linked = new Set(rows.flatMap((row) => (row.nativeKeyRef ? [nativeKeyStorageKey(row.nativeKeyRef)] : [])));
  const linkable = nativeKeys.flatMap((source): LinkableKey[] => {
    const { nativeKeyRef, where } = source;
    if (nativeKeyRef.provider === own || linked.has(nativeKeyStorageKey(nativeKeyRef)) || !allowedHere(where)) return [];
    // The row a link would save, to ask the shared rules whether this tool can use it.
    const row: ApiConnection = { id: "", name: "", ...nativeKeyEndpoint(nativeKeyRef.provider), where, nativeKeyRef, models: [], keyTail: "••••", headerNames: [] };
    return directConnectionReason(row, harness, "chat") === null ? [{ source, label: connectionSourceLabel(row) }] : [];
  });
  return { used, addable, linkable };
}

/** Whether a saved choice names this connection. A Console key has one id for two plans, so its plan must match too. */
export function isSelectedConnection(selection: ConnectionSelection | null, entry: HarnessConnection): boolean {
  return selection?.id === entry.id && (!entry.row.openCodeConsole || selection.source === entry.source);
}

/** Whether a chat is known to run on a connection. A chat that doesn't say is never claimed. */
export function chatUsesConnection(
  chat: Pick<AgentChatSessionSummary, "provider" | "presetId" | "credentialId" | "instanceId" | "modelId" | "openCodeSelection">,
  harness: ConnectionHarness,
  id: ConnectionId,
): boolean {
  if (chat.provider !== harness) return false;
  if (id.startsWith("api:")) {
    const connection = id.slice("api:".length);
    return harness === "opencode"
      ? chat.openCodeSelection?.id === id || chat.modelId?.startsWith(`opencode/daex-${connection}/`) === true
      : decodeConnectionRoute(chat.presetId)?.id === connection;
  }
  if (chat.presetId) return false;
  if (id.startsWith("key:")) {
    const [, provider, credentialId] = id.split(":");
    return provider === nativeKeyProvider(harness) && Boolean(credentialId) && chat.credentialId === credentialId;
  }
  return !chat.credentialId && Boolean(chat.instanceId) && accountConnectionId(chat.instanceId!) === id;
}
