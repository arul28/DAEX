import { connectionSourceId, directConnectionReason } from "../../shared/connectionCompatibility";
import { decodeConnectionRoute, encodeConnectionRoute, isConnectionRoute, savedOpenCodeConnection, validConnectionModel } from "../../shared/connectionRoute";
import { apiConnectionId, openCodeConsoleModelSource, type ApiConnection } from "../../shared/apiConnections";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "../../shared/modelRegistry";
import { isOpenCodeHouseProvider } from "../../shared/opencodeProviders";
import { ADE_FREE_OPENCODE_PROVIDER_ID } from "../../shared/adeFreeModels";
import {
  isConnectionHarness,
  parseConnectionChange, parseOpenCodeSelection,
  type ConnectionHarness,
  type ConnectionId,
  type ConnectionSelection,
} from "../../shared/connectionPreferences";
import type { AgentChatSession, AgentChatUpdateSessionArgs } from "../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID, nativeKeyProvider } from "../../shared/types/apiCredentials";
import { isProviderInstanceProvider } from "../../shared/types/providerInstances";
import { DAEX_CLOUD_WHERE_KEY } from "../../shared/whereScope";
import { BRAND } from "../../shared/brand";
import type { ModelPickerConnections, PickerConnection } from "../components/shared/ModelPicker/pickerConnections";
import { connectionHarnessLabel } from "../components/shared/ModelPicker/pickerConnections";

/**
 * The exact account or key one draft or chat pays with, from the model picker
 * to the launch. Pure: no IPC and no React.
 *
 * One rule covers this file: a choice that cannot run stops the send and says
 * why. It never turns into another account or key.
 */
export type LaunchConnection = ConnectionSelection & { harness: ConnectionHarness };

/** Native key harnesses, including Grok Build (which stays outside multi-account ConnectionPreferences). */
export type NativeKeyHarness = "claude" | "codex" | "antigravity" | "grok";

/** Explicit Grok Build payer binding: xAI API key (`key:xai:default` + pinned `keyVersion`) or Grok Build sign-in (`account:grok`). */
export type GrokNativeKeyConnection = {
  harness: "grok";
  source: "xai";
  id: "key:xai:default";
  keyVersion?: string;
};

export type GrokNativeAccountConnection = {
  harness: "grok";
  source: "grok";
  id: "account:grok";
  keyVersion?: undefined;
};

export type GrokNativeConnection = GrokNativeKeyConnection | GrokNativeAccountConnection;

export type SessionConnectionInfo = LaunchConnection | GrokNativeConnection;

export function grokAccountConnection(): GrokNativeAccountConnection {
  return { harness: "grok", source: "grok", id: "account:grok" };
}

export type ConnectionRef =
  | { kind: "account"; instanceId: string }
  | { kind: "key"; provider: string; credentialId: string }
  | { kind: "api"; connectionId: string };

export function readConnectionId(id: ConnectionId): ConnectionRef {
  const [kind, first = "", ...rest] = id.split(":");
  // An account id can hold a colon itself.
  if (kind === "account") return { kind, instanceId: [first, ...rest].join(":") };
  if (kind === "key") return { kind, provider: first, credentialId: rest.join(":") };
  return { kind: "api", connectionId: first };
}

/** The saved connection an OpenCode model id names, and its raw model. */
export function openCodeConnectionModel(modelId: string | null | undefined): { connectionId: string; model: string } | null {
  const row = decodeOpenCodeRegistryId(modelId ?? "");
  if (!row?.openCodeProviderId.startsWith("daex-")) return null;
  const connectionId = row.openCodeProviderId.slice(5);
  return apiConnectionId.test(connectionId) ? { connectionId, model: row.openCodeModelId } : null;
}

/** Console plans share keys, while a local sign-in belongs to one integration.
 * Generic registry models already name their key and need only the revision. */
export function openCodePayerFields(connection: LaunchConnection, modelId: string): {
  openCodeSelection?: ConnectionSelection; connectionKeyVersion?: string;
} | null {
  if (connection.harness !== "opencode") return null;
  const selection = parseOpenCodeSelection(connection);
  if (!selection) {
    const saved = savedOpenCodeConnection(modelId, connection.keyVersion);
    if (!saved || connection.source === "opencode" || connection.source === "opencode-go"
      || connection.id !== `api:${openCodeConnectionModel(modelId)?.connectionId}`) return null;
    return { connectionKeyVersion: saved.connectionKeyVersion };
  }
  if (selection.id.startsWith("api:")) {
    return openCodeConsoleModelSource(modelId) === selection.source
      ? { openCodeSelection: selection, connectionKeyVersion: selection.keyVersion } : null;
  }
  const model = decodeOpenCodeRegistryId(modelId);
  if (!model || model.openCodeProviderId !== selection.source || isOpenCodeHouseProvider(selection.source)
    || selection.source === ADE_FREE_OPENCODE_PROVIDER_ID || openCodeConnectionModel(modelId)
    || !validConnectionModel(model.openCodeModelId)
    || encodeOpenCodeRegistryId(selection.source, model.openCodeModelId) !== modelId) return null;
  return { openCodeSelection: selection };
}

/** A saved choice from storage or another view, or null when it is not one. */
export function parseLaunchConnection(input: unknown): LaunchConnection | null {
  const harness = input && typeof input === "object" ? (input as { harness?: unknown }).harness : undefined;
  // The account document's own parser owns the id and version rules.
  const change = parseConnectionChange({ machineKey: "draft", harness, kind: "default", forNewChats: false, selection: input });
  return change?.kind === "default" ? { ...change.selection, harness: change.harness } : null;
}

/** The account a choice names, for the providers that keep more than one. */
export function connectionInstanceId(connection: LaunchConnection | null | undefined): string | null {
  if (!connection || !isProviderInstanceProvider(connection.harness)) return null;
  const ref = readConnectionId(connection.id);
  return ref.kind === "account" ? ref.instanceId : null;
}

/** A draft's explicit choice, with the place it was made for. */
export type DraftConnection = {
  /** Null: the person left the last choice, so a default does not come back by itself. */
  connection: LaunchConnection | null;
  /** The API connection and model together (`connection.<...>`), for an agent other than OpenCode. */
  presetId?: string;
  /** Account machine key, or `DAEX_CLOUD_WHERE_KEY`. */
  machineKey: string | null;
  by: "person" | "default";
  /** Which default this is, so a changed default applies again. */
  defaultKey?: string;
};

/** A draft's choice from storage. Only a person's choice is kept; a default applies again. */
export function parseDraftConnection(input: unknown): DraftConnection | null {
  if (!input || typeof input !== "object") return null;
  const { connection: raw, presetId, machineKey, by } = input as Record<string, unknown>;
  const connection = parseLaunchConnection(raw);
  if (!connection || by !== "person") return null;
  const route = typeof presetId === "string" ? decodeConnectionRoute(presetId) : null;
  if (presetId !== undefined && (!route || route.harness !== connection.harness || `api:${route.id}` !== connection.id
    || route.revision !== connection.keyVersion)) return null;
  if (connection.id.startsWith("api:") && connection.harness !== "opencode" && !route) return null;
  return {
    connection, by,
    machineKey: typeof machineKey === "string" ? machineKey : null,
    ...(typeof presetId === "string" ? { presetId } : {}),
  };
}

/**
 * What one launch pays with, read once at Send. A pick made in the next draft
 * while this launch still starts must not change it.
 */
export type DraftPayer = {
  /** A saved preset or a stored key, as the launch names them. */
  brain: { presetId?: string; credentialId?: string; connectionKeyVersion?: string };
  /** The key a person chose for DAEX Cloud, at the version they saw. */
  cloudKey?: { provider: string; version: string } | null;
  /** The Google sign-in of a Cloud draft. */
  google?: boolean;
  /** Explicit Grok Build sign-in choice (disables automatic xAI API key fallback). */
  grokAccount?: boolean;
  /** Automatic Cloud xAI key pinned at preview time (passes `cloudKeyVersion` without granting one-time `credentialId` consent). */
  automaticCloudKey?: { provider: "grok"; version: string };
  /** Machine key where an explicit Grok draft billing choice was made; prevents leaking across local/remote/Cloud switches. */
  grokMachineKey?: string | null;
  chosen?: DraftConnection | null;
};

/** The payer fields of `agentChat.create`. */
export function payerCreateFields(payer: DraftPayer, provider: string): {
  openCodeSelection?: ConnectionSelection;
  presetId?: string; credentialId?: string; cloudKeyVersion?: string; connectionKeyVersion?: string; instanceId?: string; disableAutomaticApiKey?: true;
} {
  const { brain, cloudKey, google, chosen } = payer;
  // The route is the whole choice. The host refuses it beside an account or another key.
  if (isConnectionRoute(brain.presetId)) return { presetId: brain.presetId };
  const connection = chosen?.connection?.harness === provider ? chosen.connection : null;
  if (cloudKey?.provider === provider) return { ...brain, credentialId: DEFAULT_API_CREDENTIAL_ID, cloudKeyVersion: cloudKey.version };
  if (connection?.id.startsWith("key:") && !brain.presetId) {
    return { credentialId: connection.id.split(":").slice(2).join(":"), connectionKeyVersion: connection.keyVersion };
  }
  if (connection && provider === "opencode") {
    const selection = parseOpenCodeSelection(connection);
    if (selection) return {
      openCodeSelection: selection,
      ...(selection.keyVersion ? { connectionKeyVersion: selection.keyVersion } : {}),
    };
    if (connection.source === "opencode" || connection.source === "opencode-go" || !connection.keyVersion) {
      throw new Error("Choose the OpenCode account or key again.");
    }
    return { connectionKeyVersion: connection.keyVersion };
  }
  if (brain.presetId || brain.credentialId) return { ...brain };
  const explicit = (provider === "antigravity" && google === true)
    || (provider === "grok" && payer.grokAccount === true)
    || connection?.id.startsWith("account:");
  const instanceId = connectionInstanceId(connection);
  return {
    ...(instanceId ? { instanceId } : {}),
    // A sign-in chosen by hand never starts on a saved key.
    ...(explicit ? { disableAutomaticApiKey: true as const } : {}),
  };
}

type SessionPayer = Pick<AgentChatSession, "provider" | "modelId" | "presetId" | "credentialId" | "instanceId"
  | "connectionKeyVersion" | "openCodeSelection">;

/** The connection an open chat runs on. Never fill in a missing revision from today's catalog. */
export function chatConnection(
  session: SessionPayer,
  rows: readonly ApiConnection[],
): SessionConnectionInfo | null {
  const api = (harness: ConnectionHarness, connectionId: string, keyVersion?: string): LaunchConnection => {
    const row = rows.find((entry) => entry.id === connectionId);
    return {
      harness, id: `api:${connectionId}`, source: row ? connectionSourceId(row) : `custom:${connectionId}`,
      ...(keyVersion ? { keyVersion } : {}),
    };
  };
  if (isConnectionRoute(session.presetId)) {
    const route = decodeConnectionRoute(session.presetId);
    return route && route.harness === session.provider && route.model === session.modelId
      ? api(route.harness, route.id, route.revision) : null;
  }
  if (session.presetId?.trim()) return null;
  const { provider } = session;
  if (provider === "grok") {
    const credentialId = session.credentialId?.trim();
    if (!credentialId) return grokAccountConnection();
    if (credentialId !== DEFAULT_API_CREDENTIAL_ID) return null;
    return {
      harness: "grok",
      source: "xai",
      id: `key:xai:${DEFAULT_API_CREDENTIAL_ID}`,
      ...(session.connectionKeyVersion ? { keyVersion: session.connectionKeyVersion } : {}),
    };
  }
  if (!isConnectionHarness(provider)) return null;
  if (provider === "opencode") {
    const model = openCodeConnectionModel(session.modelId);
    if (session.openCodeSelection !== undefined) {
      const selection = parseOpenCodeSelection(session.openCodeSelection);
      if (!selection || session.instanceId || session.credentialId || selection.keyVersion !== session.connectionKeyVersion) return null;
      const connection = { harness: provider, ...selection } as const;
      return openCodePayerFields(connection, session.modelId ?? "") ? connection : null;
    }
    return model ? api(provider, model.connectionId, session.connectionKeyVersion) : null;
  }
  if (provider === "copilot") return session.credentialId ? null : { harness: provider, source: "github", id: "account:github" };
  if (provider !== "claude" && provider !== "codex" && provider !== "antigravity") return null;
  const credentialId = session.credentialId?.trim();
  const keyProvider = nativeKeyProvider(provider);
  if (credentialId && keyProvider) {
    return { harness: provider, source: keyProvider, id: `key:${keyProvider}:${credentialId}`,
      ...(session.connectionKeyVersion ? { keyVersion: session.connectionKeyVersion } : {}) };
  }
  if (provider === "antigravity") return { harness: provider, source: "google", id: "account:google" };
  const instanceId = session.instanceId?.trim();
  return instanceId
    ? { harness: provider, source: provider === "claude" ? "claude" : "chatgpt", id: `account:${instanceId}` }
    : null;
}

/** The host's answer runs on this choice. A host that ignores the field does not pass. */
export function sessionRunsOnConnection(
  session: SessionPayer | null | undefined,
  id: ConnectionId,
  keyVersion?: string,
): boolean {
  if (!session) return false;
  const current = chatConnection(session, []);
  if (current) return current.id === id && (keyVersion === undefined || keyVersion === current.keyVersion);
  // The computer's own login has the provider's name as its id, and an older chat leaves it out.
  return !session.presetId?.trim() && isProviderInstanceProvider(session.provider) && id === `account:${session.provider}`;
}

function connectionAppliedMatches(
  update: Pick<AgentChatUpdateSessionArgs, "connection" | "presetId" | "modelId" | "openCodeSelection" | "connectionKeyVersion" | "cloudApiKey" | "cloudKeyVersion">,
  applied: (SessionPayer & Pick<AgentChatSession, "antigravityGoogle">) | null | undefined,
  target?: string,
): boolean {
  const route = decodeConnectionRoute(update.presetId);
  const choice = update.connection;
  const openCode = openCodeConnectionModel(update.modelId);
  const model = route?.model ?? update.modelId;
  const provider = route?.harness ?? update.cloudApiKey ?? target;
  if (update.openCodeSelection !== undefined) {
    const expected = parseOpenCodeSelection(update.openCodeSelection);
    const current = applied && chatConnection(applied, []);
    return Boolean(expected && update.modelId && !choice && update.presetId == null && update.cloudApiKey === undefined
      && update.cloudKeyVersion === undefined && (!target || target === "opencode")
      && update.connectionKeyVersion === expected.keyVersion && applied?.openCodeSelection
      && applied.provider === "opencode" && applied.modelId === update.modelId && !applied.presetId && !applied.antigravityGoogle
      && current && current.source === expected.source && current.id === expected.id && current.keyVersion === expected.keyVersion);
  }
  if (!choice && !isConnectionRoute(update.presetId) && !update.cloudApiKey && !openCode
    && update.connectionKeyVersion === undefined) return true;
  if (!applied || applied.openCodeSelection !== undefined || (provider && applied.provider !== provider) || (model && applied.modelId !== model)) return false;
  // Never infer a successful switch from the machine's default login. Older
  // hosts can echo the new model while ignoring a connection they don't know.
  if (choice) {
    const current = chatConnection(applied, []);
    return Boolean(current && current.id === choice.id && current.keyVersion === choice.keyVersion
      && !(choice.id.startsWith("key:") && (!choice.keyVersion || applied.instanceId))
      && !(choice.id === "account:google" && applied.antigravityGoogle !== true)
      && !(choice.id !== "account:google" && applied.antigravityGoogle)
      && !((choice.id === "account:google" || choice.id === "account:github" || choice.id === "account:grok") && applied.instanceId)
      && !(choice.id.startsWith("account:") && (applied.credentialId || applied.connectionKeyVersion)));
  }
  if (isConnectionRoute(update.presetId)) {
    return Boolean(route && applied.presetId === update.presetId && !applied.credentialId && !applied.instanceId
      && !applied.connectionKeyVersion && !applied.openCodeSelection && !applied.antigravityGoogle);
  }
  if (update.cloudApiKey) {
    return Boolean(update.cloudKeyVersion && applied.credentialId === "default" && !applied.presetId && !applied.instanceId
      && applied.connectionKeyVersion === update.cloudKeyVersion);
  }
  const current = chatConnection(applied, []);
  return Boolean(openCode && applied.provider === "opencode" && current && current.id === `api:${openCode.connectionId}`
    && !applied.credentialId && !applied.instanceId && !applied.antigravityGoogle && !applied.presetId && current.keyVersion
    && (update.connectionKeyVersion === undefined || current.keyVersion === update.connectionKeyVersion));
}

/** Stops a send when the host did not move the chat to the exact choice. */
export function assertConnectionApplied(
  update: Pick<AgentChatUpdateSessionArgs, "connection" | "presetId" | "modelId" | "openCodeSelection" | "connectionKeyVersion" | "cloudApiKey" | "cloudKeyVersion">,
  applied: (SessionPayer & Pick<AgentChatSession, "antigravityGoogle">) | null | undefined,
  target?: string,
): void {
  if (!connectionAppliedMatches(update, applied, target)) {
    throw new Error(`This computer couldn’t confirm the account or key you chose. Your message is not sent. Update ${BRAND.NAME} there, or choose another one.`);
  }
}

/**
 * Whether an open chat is already running on the exact model, preset and
 * connection a user just picked back in the model picker — so returning to
 * the chat's current route clears any pending switch instead of sending a
 * redundant payer-change `updateSession`.
 */
export function sessionMatchesConnectionPick(
  session: (SessionPayer & Pick<AgentChatSession, "antigravityGoogle" | "githubUserId" | "openCodeRecovery">) | null | undefined,
  pick: {
    modelId: string;
    presetId?: string | null;
    connection?: SessionConnectionInfo;
    cloudApiKey?: "claude" | "codex";
    cloudKeyVersion?: string;
  },
): boolean {
  if (!session || !pick.modelId) return false;
  if (session.openCodeRecovery?.state === "reconnect" || session.openCodeRecovery?.state === "fork") return false;
  const presetId = pick.presetId ?? null;
  if ((session.presetId ?? null) !== presetId) return false;
  if (session.modelId !== pick.modelId) return false;
  const { connection } = pick;
  if (!connection && !pick.cloudApiKey && !isConnectionRoute(presetId) && !openCodeConnectionModel(pick.modelId)) {
    return !session.credentialId && session.openCodeSelection === undefined;
  }
  if (connection?.id === "account:github" && session.githubUserId == null) return false;
  const openCode = connection?.harness === "opencode" ? openCodePayerFields(connection, pick.modelId) : null;
  if (connection?.harness === "opencode" && !openCode) return false;
  const nativeSwitch = connection && !openCode && !connection.id.startsWith("api:")
    ? { id: connection.id, ...(connection.keyVersion ? { keyVersion: connection.keyVersion } : {}) }
    : undefined;
  return connectionAppliedMatches(
    {
      modelId: pick.modelId,
      ...(presetId != null ? { presetId } : {}),
      ...(nativeSwitch ? { connection: nativeSwitch } : {}),
      ...openCode,
      ...(!nativeSwitch && pick.cloudApiKey
        ? { cloudApiKey: pick.cloudApiKey, cloudKeyVersion: pick.cloudKeyVersion }
        : {}),
    },
    session,
    connection?.harness,
  );
}

/**
 * The model and route that start `row` in `harness`, for a default that names
 * no model. The person's own model first, then the one they tested, then the
 * only one. Null when nothing says which: the person picks.
 */
export function connectionStartModel(
  row: ApiConnection,
  harness: ConnectionHarness,
  currentModel: string | null | undefined,
  source?: string,
): { modelId: string; presetId?: string } | null {
  if (!row.revision || !(row.harnesses ?? ["opencode"]).includes(harness)) return null;
  if (row.openCodeConsole) {
    if (harness !== "opencode") return null;
    const plan = source ?? (currentModel && openCodeConsoleModelSource(currentModel));
    if (plan !== "opencode" && plan !== "opencode-go") return null;
    const models = row.models.filter(id => openCodeConsoleModelSource(id) === plan);
    if (currentModel && models.includes(currentModel)) return { modelId: currentModel };
    return models.length === 1 ? { modelId: models[0]! } : null;
  }
  const available = row.models.filter(id => !directConnectionReason(row, harness, "chat", id));
  const model = [currentModel, openCodeConnectionModel(currentModel)?.model, row.testedModel, available.length === 1 ? available[0] : undefined]
    .find((id): id is string => Boolean(id) && available.includes(id!));
  if (!model) return null;
  if (harness === "opencode") return { modelId: encodeOpenCodeRegistryId("daex-" + row.id, model) };
  try {
    return { modelId: model, presetId: encodeConnectionRoute({ harness, id: row.id, revision: row.revision, model }) };
  } catch {
    return null;
  }
}

/** The computer's own sign-in, which every computer names the same way. */
function isOwnSignIn(connection: LaunchConnection): boolean {
  return connection.id === "account:google" || connection.id === "account:github" || connection.id === `account:${connection.harness}`;
}

/**
 * Why a choice made for one place can't be used in another, or null. An
 * account id names a login on one computer, and a key chosen for a computer
 * never agrees to Cloud billing.
 */
export function movedConnectionProblem(chosen: DraftConnection, machineKey: string | null): string | null {
  const { connection } = chosen;
  if (!connection || !machineKey || !chosen.machineKey || chosen.machineKey === machineKey || chosen.by === "default") return null;
  const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
  if (connection.id.startsWith("account:")) {
    return isOwnSignIn(connection) ? null : "You chose this account on another computer. Choose an account for this one in the model picker.";
  }
  if (cloud) return `You chose this key for your own computer. To bill it on ${BRAND.CLOUD_NAME}, choose it again in the model picker.`;
  // A saved connection is the same everywhere. A computer's own key is the same one only at the same version.
  return connection.id.startsWith("api:") || connection.keyVersion ? null : "Choose this computer’s key again in the model picker.";
}

function findPickerConnection(picker: ModelPickerConnections, choice: LaunchConnection): PickerConnection | null {
  for (const source of picker.harnesses[choice.harness]?.sources ?? []) {
    if (source.id !== choice.source) continue;
    const found = source.connections.find((entry) => entry.id === choice.id);
    if (found) return found;
  }
  return null;
}

/** Why this choice can't take a message now, or null. */
export function connectionProblem(args: {
  connection: LaunchConnection;
  fromDefault?: boolean;
  picker: ModelPickerConnections;
  presetId?: string | null;
  modelId?: string | null;
  /** The accounts and keys of this place are still being read. */
  reading: boolean;
}): string | null {
  const { connection, picker, presetId, reading } = args;
  const harness = connectionHarnessLabel(connection.harness);
  if (connection.harness === "opencode") {
    if (picker.supportsConnectionRoutes === false) return `Update ${BRAND.NAME} on this computer to use this account or key.`;
    if (picker.supportsConnectionRoutes === null) return "Checking which connections this computer supports…";
    if (connection.id.startsWith("account:") && picker.machineKey === DAEX_CLOUD_WHERE_KEY) {
      return "OpenCode sign-ins stay on your own computers. Choose an API key for Cloud.";
    }
  }
  const found = findPickerConnection(picker, connection);
  if (!found) {
    if (reading || picker.loading) return "Checking the account or key you chose…";
    if (picker.error) return picker.error;
    return `The account or key you chose is no longer available for ${harness} here. Choose another one in the model picker.`;
  }
  // A read in progress keeps the last answer, so a refresh never stops a send.
  if (found.blocked) return found.blocked.reason;
  if (args.fromDefault && found.manualOnly) return "Choose the key in the model picker to confirm Cloud billing.";
  if (found.needsSignIn) return `${found.label} is signed out here. Sign in again or choose another account.`;
  const route = decodeConnectionRoute(presetId);
  if (found.kind !== "account" && (!connection.keyVersion || connection.keyVersion !== found.keyVersion
    || (route && route.revision !== connection.keyVersion))) {
    return `${found.label} changed after you chose it. Choose it again to use it.`;
  }
  if (found.kind === "api") {
    if (found.api?.openCodeConsole) {
      return connection.harness === "opencode" && !presetId && args.modelId
        && openCodeConsoleModelSource(args.modelId) === connection.source && found.api.models.includes(args.modelId)
        ? null : "Choose a model for the selected OpenCode plan.";
    }
    const openCode = connection.harness === "opencode" ? openCodeConnectionModel(args.modelId) : null;
    const model = openCode?.model ?? route?.model;
    if (!model || !found.api || (openCode ? `api:${openCode.connectionId}` !== connection.id || presetId
      : !route || `api:${route.id}` !== connection.id || route.harness !== connection.harness || (args.modelId && route.model !== args.modelId))) {
      return `Choose a model for ${found.label}.`;
    }
    if (!found.api.models.includes(model)) return "This key no longer lists that model. Choose another model.";
    return directConnectionReason(found.api, connection.harness, "chat", model);
  }
  return null;
}

/** One sentence on who pays after a switch, for the notice on an open chat. */
export function connectionBillingLine(connection: SessionConnectionInfo, picker: ModelPickerConnections | null, hideNames: boolean): string {
  if (connection.harness === "grok") {
    return connection.id === "account:grok"
      ? "Your next message uses your Grok Build sign-in."
      : "Your next message uses your xAI API key. xAI bills it separately from your Grok Build plan.";
  }
  const found = picker ? findPickerConnection(picker, connection) : null;
  const account = connection.id.startsWith("account:");
  const name = found && !(hideNames && account) ? found.label : account ? "the account you chose" : "the key you chose";
  if (connection.harness === "opencode" && connection.source === "opencode-go") return `Your next message uses the Go plan on ${name}.`;
  return account
    ? `Your next message uses ${name}.`
    : `Your next message uses ${name}. The key’s provider bills it, separately from your plan.`;
}

export function nativeKeyConnection(harness: "claude" | "codex" | "antigravity", keyVersion?: string): LaunchConnection;
export function nativeKeyConnection(harness: "grok", keyVersion?: string): GrokNativeKeyConnection;
export function nativeKeyConnection(harness: NativeKeyHarness, keyVersion?: string): SessionConnectionInfo;
export function nativeKeyConnection(harness: NativeKeyHarness, keyVersion?: string): SessionConnectionInfo {
  const source = nativeKeyProvider(harness)!;
  if (harness === "grok") {
    return { harness: "grok", source: "xai", id: `key:xai:${DEFAULT_API_CREDENTIAL_ID}`, ...(keyVersion ? { keyVersion } : {}) };
  }
  return { harness, source, id: `key:${source}:${DEFAULT_API_CREDENTIAL_ID}`, ...(keyVersion ? { keyVersion } : {}) };
}
