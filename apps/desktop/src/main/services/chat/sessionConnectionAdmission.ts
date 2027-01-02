import { decodeConnectionRoute, encodeConnectionRoute, isConnectionRoute, type DirectConnectionRoute } from "../../../shared/connectionRoute";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  apiConnectionPrefix, connectionPreferencesVaultKey, OPENCODE_API_CONNECTION_PROVIDER_PREFIX,
  isOpenCodeApiConnectionProviderId, openCodeConsoleModelSource,
} from "../../../shared/apiConnections";
import { needsCloudConsoleKey } from "../../../shared/cloudConnectionRoute";
import { isFreeModelId } from "../../../shared/freeModels";
import {
  emptyConnectionPreferences, isConnectionEnabled, isConnectionHarness, isConnectionId, parseConnectionPreferences,
  parseOpenCodeSelection, preferredConnection, type ConnectionHarness, type ConnectionId, type ConnectionSelection,
} from "../../../shared/connectionPreferences";
import { credentialStoreProviderForHarness } from "../../../shared/harnessCredentialProviders";
import { nativeKeyProvider } from "../../../shared/types/apiCredentials";
import { isProviderInstanceProvider, providerAccountCanTakeChats } from "../../../shared/types/providerInstances";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import { resolveMachineAdeDir } from "../../../shared/adeDirNames";
import { getOrCreateLocalAccountMachineIdentity } from "../account/localMachineIdentity";
import { providerPlanOn } from "../adeCloud/providerPlanSwitch";
import { isPlanProvider } from "../../../shared/providerPlans";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { antigravityMachineLaunchMethod } from "../ai/antigravityAuth";
import { currentProviderKeyAccount, getApiCredentialSummary } from "../ai/apiKeyStore";
import { apiConnectionModel, openCodeApiConnectionReadiness, openCodeInventoryRowAllowed, scopedApiConnectionForLaunch, syncOpenCodeApiConnections } from "../opencode/openCodeApiConnections";
import { assertOpenCodeLocalAccountReady } from "../opencode/openCodeLaunchBinding";
import { readPresetLaunchTarget } from "./chatLaunchRoute";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId, type ModelDescriptor } from "../../../shared/modelRegistry";
import { createCredentialModelDescriptorBase, decodeOpenCodeCustomCredentialId } from "./harnessPresetCredentialCatalog";
import { resolveHarnessAccount, type resolveLaunchBrain, type HarnessLaunchSelection, type HarnessPresetLaunchPlan } from "./harnessPresetLaunch";

export type SessionConnection = {
  provider: string;
  mode: "chat" | "cli";
  model?: string | null;
  modelId?: string | null;
  instanceId?: string | null;
  credentialId?: string | null;
  presetId?: string | null;
  /** Check original create/restore fields before reducing them to a launch. */
  presetSnapshot?: unknown;
  connectionKeyVersion?: string;
  cloudKeyVersion?: string;
  /** A host-selected account or legacy automatic key isn't a picker override. */
  implicit?: boolean;
  keyVersion?: string;
  openCodeSelection?: ConnectionSelection;
  machineKey?: string | null;
};

/** A direct connection owns its raw model name, even when another provider
 * happens to list the same name. Never reinterpret a bad ID as a preset. */
export function sessionConnectionRoute(input: SessionConnection): DirectConnectionRoute | null {
  const id = input.presetId;
  if (!isConnectionRoute(id)) return null;
  const route = decodeConnectionRoute(id);
  if (!route || input.provider !== route.harness || input.credentialId != null || input.instanceId != null
    || input.presetSnapshot != null || input.openCodeSelection !== undefined
    || input.keyVersion !== undefined || input.connectionKeyVersion !== undefined || input.cloudKeyVersion !== undefined
    || [input.model, input.modelId].some(model => model != null && model !== route.model)) {
    throw new AdeExpectedError("This API connection doesn’t match the selected harness or model. Choose the connection again.", "user");
  }
  if (route.harness === "copilot" && input.mode === "cli") {
    throw new AdeExpectedError("Copilot can use external API keys only in chat.", "user");
  }
  return route;
}

/** Prepare and materialize the same selection. A direct route already owns
 * its model and must never inherit a login from another session field. */
export function sessionHarnessSelection(input: SessionConnection): HarnessLaunchSelection {
  const direct = sessionConnectionRoute(input);
  if (direct) {
    return { provider: direct.harness, mode: input.mode, presetId: input.presetId, model: direct.model };
  }
  return {
    provider: input.provider, mode: input.mode, model: input.model ?? input.modelId ?? null,
    ...(input.presetId ? { presetId: input.presetId } : {}),
    ...(input.credentialId ? { credentialId: input.credentialId } : {}),
    ...(input.instanceId ? { instanceId: input.instanceId } : {}),
  };
}

/** Unlike picker preferences, scope, ownership and the pinned revision still
 * apply to an open session, even if its process or launch plan is warm. */
export function assertConnectionCurrent(route: DirectConnectionRoute): void {
  if (!scopedApiConnectionForLaunch(route)) {
    throw new AdeExpectedError("This API connection changed or is unavailable on this computer. Choose it again before continuing.", "user");
  }
}

export function requireDirectConnectionPlan(
  route: DirectConnectionRoute,
  plan: ReturnType<typeof resolveLaunchBrain>,
): HarnessPresetLaunchPlan {
  if (plan?.status === "unsupported") throw new AdeExpectedError(plan.unsupported, "user");
  if (!plan || plan.presetId !== encodeConnectionRoute(route) || plan.provider !== route.harness
    || plan.model !== route.model || plan.instanceId || plan.route?.kind !== "direct") {
    throw new AdeExpectedError("This API connection can’t run the selected model directly on this computer.", "user");
  }
  return plan;
}

/** Use a per-session descriptor. A raw model can be absent from the registry,
 * or collide with a model on an unrelated subscription. Never register it. */
export function connectionDescriptor(presetId?: string | null, modelId?: string | null): ModelDescriptor | undefined {
  if (!isConnectionRoute(presetId)) return undefined;
  const route = decodeConnectionRoute(presetId);
  if (!route || (modelId != null && modelId !== route.model)) {
    throw new AdeExpectedError("Choose the model and its API connection together.", "user");
  }
  return { ...createCredentialModelDescriptorBase(route.model, route.harness), id: route.model };
}

const unavailable = () => new AdeExpectedError(
  "DAEX couldn’t check which connections are enabled here. Check your account connection and try again.", "network",
);

async function readConnectionRows(
  account: NonNullable<ReturnType<typeof currentProviderKeyAccount>>,
  endpointModel?: string | null,
  scopedKey = false,
) {
  if (scopedKey) {
    // Admission precedes harness preparation. Cold opens need the same
    // scoped store as a warm launch, including on the Cloud computer.
    const synced = await syncOpenCodeApiConnections({ pullVault: true });
    account.checkOwner();
    if (!synced.ok || !synced.pulled) throw unavailable();
  } else {
    const synced = await account.vault.sync();
    account.checkOwner();
    if (!synced.ok || synced.value !== "ready") throw unavailable();
  }
  // OpenCode loads its scoped inventory after the pull. Read the revision
  // last, so a change that landed during inventory loading is also seen.
  if (endpointModel) {
    const ready = await openCodeApiConnectionReadiness(endpointModel);
    account.checkOwner();
    if (ready !== "ready") throw new AdeExpectedError("The selected OpenCode API connection or model is unavailable here.", "user");
  }
  const listed = await account.vault.list("all");
  account.checkOwner();
  if (!listed.ok) throw unavailable();
  return (key: string) => listed.value.find(item =>
    item.scope === "all" && item.kind === "integration" && item.key === key && !item.deleted);
}

/** A delayed opener must not use a replacement key. This check is independent
 * of the new-session on/off controls and never picks a different payer. */
export async function assertOpeningKey(input: SessionConnection, version?: string): Promise<void> {
  const model = input.modelId || input.model;
  const choice = nativeOpenCodeChoice(input, version);
  if (choice) {
    if (choice.id.startsWith("api:")) {
      const account = currentProviderKeyAccount();
      if (!account) throw unavailable();
      const find = await readConnectionRows(account, undefined, true);
      account.checkOwner();
      const row = find(apiConnectionPrefix + choice.id.slice(4));
      if (!row || row.withheld || row.readable === false || row.revision !== version) {
        throw new AdeExpectedError("The saved OpenCode Console key changed. Choose the key again.", "user");
      }
    }
    return assertNativeOpenCodeBinding(choice, model);
  }
  if (!version) throw new AdeExpectedError("Choose the API key again before starting this session.", "user");
  const provider = nativeKeyProvider(input.provider);
  if (provider && !input.presetId && input.credentialId === "default") {
    nativeConnectionSwitch(input.provider, { id: `key:${provider}:default`, keyVersion: version });
    return;
  }
  const endpoint = input.provider === "opencode" && !input.presetId && !input.credentialId && apiConnectionModel(model);
  const account = currentProviderKeyAccount();
  if (endpoint && account) {
    const find = await readConnectionRows(account, model);
    account.checkOwner();
    const row = find(apiConnectionPrefix + endpoint.openCodeProviderId.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length));
    if (row && !row.withheld && row.readable !== false && row.revision === version) return;
  }
  throw new AdeExpectedError("The selected API key changed or is unavailable. Choose the key again.", "user");
}

async function readLaunchPreferences(harness: ConnectionHarness, id: ConnectionId | null, input: SessionConnection) {
  const account = currentProviderKeyAccount();
  if (!account) {
    if (id?.startsWith("api:")) throw unavailable();
    return null;
  }
  const target = {
    machineKey: isAdeCloudComputer() ? DAEX_CLOUD_WHERE_KEY
      : input.machineKey?.trim() || getOrCreateLocalAccountMachineIdentity().machineKey,
    harness,
  };
  if (!target.machineKey) throw unavailable();
  const endpoint = harness === "opencode" && !input.openCodeSelection && id?.startsWith("api:") ? input.modelId || input.model : undefined;
  const find = await readConnectionRows(account, endpoint, !!id?.startsWith("api:") && !endpoint);
  account.checkOwner();
  // A null get can mean withheld or unreadable. Only a confirmed absence
  // (including a tombstone) authorizes use of the empty preferences.
  const row = find(connectionPreferencesVaultKey);
  const api = id?.startsWith("api:") ? find(apiConnectionPrefix + id.slice(4)) : null;
  let preferences = emptyConnectionPreferences();
  if (row) {
    if (row.withheld || row.readable === false) throw unavailable();
    const read = await account.vault.get("all", "integration", connectionPreferencesVaultKey);
    account.checkOwner();
    if (!read.ok || !read.value) throw unavailable();
    try {
      const parsed = parseConnectionPreferences(JSON.parse(read.value));
      if (!parsed) throw unavailable();
      preferences = parsed;
    } catch {
      throw unavailable();
    }
  }
  return {
    preferences, target, checkOwner: account.checkOwner,
    apiRevision: api?.withheld || api?.readable === false ? undefined : api?.revision,
  };
}

function launchConnectionId(input: SessionConnection, harness: ConnectionHarness): ConnectionId | null {
  const presetId = input.presetId?.trim();
  if (presetId) {
    const direct = sessionConnectionRoute(input);
    if (direct) return `api:${direct.id}`;
    // Keep the existing preset's launch semantics. If it names an account
    // or key, its own source is the one that needs permission.
    const source = readPresetLaunchTarget(presetId, resolveMachineAdeDir())?.source;
    if (source?.kind === "account") return `account:${source.instanceId}`;
    if (source?.kind === "key") return `key:${source.provider}:${source.credentialId}`;
    return null;
  }
  const credential = input.credentialId?.trim();
  const instance = input.instanceId?.trim();
  const endpoint = harness === "opencode" ? apiConnectionModel(input.modelId || input.model) : null;
  if ((credential && instance) || (endpoint && (credential || instance))) {
    throw new AdeExpectedError("Choose one account or API key for this session.", "user");
  }
  if (endpoint) return `api:${endpoint.openCodeProviderId.slice(OPENCODE_API_CONNECTION_PROVIDER_PREFIX.length)}`;
  if (credential) {
    const custom = harness === "opencode" && decodeOpenCodeCustomCredentialId(credential);
    if (custom) return `key:${custom.providerId}:${custom.credentialId}`;
    return `key:${nativeKeyProvider(harness) ?? credentialStoreProviderForHarness(harness)}:${credential}`;
  }
  if (isProviderInstanceProvider(harness)) {
    const account = resolveHarnessAccount(harness, instance);
    if (account.fellBack || account.instance.ownLoginRemoved) throw new AdeExpectedError("The selected account is no longer available here. Choose another account.", "user");
    return `account:${account.instance.id}`;
  }
  if (harness === "antigravity") return "account:google";
  if (harness === "copilot") return "account:github";
  return null;
}

/** A local sign-in must name the model's integration. Neither Console plans
 * nor generic saved providers can be supplied as a local login. */
export function parseOpenCodeModelSelection(value: unknown, model?: string | null): ConnectionSelection | null {
  const choice = parseOpenCodeSelection(value);
  if (!choice || !model || isFreeModelId(model)) return null;
  if (choice.id.startsWith("api:")) return openCodeConsoleModelSource(model) === choice.source ? choice : null;
  const decoded = decodeOpenCodeRegistryId(model);
  if (!decoded || decoded.openCodeProviderId !== choice.source || isOpenCodeHouseProvider(choice.source)
    || isOpenCodeApiConnectionProviderId(choice.source)
    || encodeOpenCodeRegistryId(choice.source, decoded.openCodeModelId) !== model) return null;
  return choice;
}

function nativeOpenCodeChoice(input: SessionConnection, version: string | undefined): ConnectionSelection | null {
  if (input.openCodeSelection === undefined) return null;
  const model = input.modelId || input.model;
  const choice = parseOpenCodeModelSelection(input.openCodeSelection, model);
  if (!choice || input.provider !== "opencode" || input.instanceId || input.credentialId || input.presetId
    || (input.model && input.model !== model) || (input.keyVersion !== undefined && input.keyVersion !== version)
    || version !== choice.keyVersion) {
    throw new AdeExpectedError("Choose the OpenCode sign-in or Console plan and its model together.", "user");
  }
  return choice;
}

/** The scoped store checks the Console marker, exact plan/model and revision.
 * An account instead has to be active in this computer's OpenCode store. */
export function assertNativeOpenCodeBinding(choice: ConnectionSelection, model?: string | null): void {
  if (choice.id.startsWith("api:")) {
    if (!model || !choice.keyVersion || !scopedApiConnectionForLaunch({
      harness: "opencode", openCodeSelection: choice, connectionKeyVersion: choice.keyVersion, model,
    })) {
      throw new AdeExpectedError("This OpenCode Console key or model isn’t available on this computer.", "user");
    }
  } else {
    assertOpenCodeLocalAccountReady({ providerID: choice.source, openCodeSelection: choice });
  }
}

export type NewClaudeAccountPolicy = {
  pinnedInstanceId?: string;
  disabledInstanceIds: ReadonlySet<string>;
};

/** Admission is intentionally separate from per-turn route resolution. A
 * machine switch can stop a new chat, never move an open chat to another key. */
export async function assertNewSessionConnection(
  input: SessionConnection,
  chooseClaudeAccount?: (policy: NewClaudeAccountPolicy) => string | undefined,
): Promise<() => void> {
  const direct = sessionConnectionRoute(input);
  const harness = input.provider;
  const model = input.modelId || input.model;
  const choice = nativeOpenCodeChoice(input, input.keyVersion);
  // Grok Build has one provider row and no multi-account picker. Its
  // signed-out fallback and Cloud key still need revision and eligibility checks.
  if (harness === "grok" && !input.presetId && input.credentialId === "default") {
    const keyBefore = getApiCredentialSummary("xai", "default");
    const recheck = () => {
      const key = getApiCredentialSummary("xai", "default");
      if (input.cloudKeyVersion !== undefined && (!isAdeCloudComputer() || input.keyVersion !== input.cloudKeyVersion)) {
        throw new AdeExpectedError("The default Cloud key changed. Choose a connection again.", "user");
      }
      if (input.implicit && !input.keyVersion) {
        throw new AdeExpectedError("The selected xAI API key changed or is unavailable. Choose it again.", "user");
      }
      if (input.keyVersion) {
        nativeConnectionSwitch(harness, { id: "key:xai:default", keyVersion: input.keyVersion });
      } else if (key?.source !== "store" || key.rejectedAt || key.baseUrl || keyBefore?.keyVersion !== key.keyVersion) {
        throw new AdeExpectedError("The selected xAI API key is unavailable. Test or replace it first.", "user");
      }
      if (input.implicit) {
        if (isAdeCloudComputer() ? key?.useForCloudChats !== true : key?.useWhenSignedOut === false) {
          throw new AdeExpectedError("Automatic use of the xAI key was turned off. Start the chat again.", "user");
        }
      }
    };
    recheck();
    return recheck;
  }
  if (harness === "grok" && (input.keyVersion !== undefined || input.cloudKeyVersion !== undefined)) {
    throw new AdeExpectedError("Choose the xAI API key and model together.", "user");
  }
  if (!isConnectionHarness(harness)) return () => {};
  // A free model has no payer. A paid default must neither replace it nor
  // prevent a person from using it while that default is unavailable.
  if (harness === "opencode" && !input.presetId && isFreeModelId(model)) {
    if (input.credentialId || input.instanceId || input.keyVersion !== undefined) {
      throw new AdeExpectedError("Choose a free model without an account or API key.", "user");
    }
    return () => {};
  }
  if (harness === "opencode" && !choice && !input.presetId && !input.credentialId
    && needsCloudConsoleKey(harness, model)) {
    throw new AdeExpectedError("Choose the OpenCode Console plan and key for this model.", "user");
  }
  // A bare Claude chat must see this computer's preferences before Smart
  // Balance reserves a login. Explicit selections and resumes never enter it.
  const pick = harness === "claude" && input.mode === "chat" && !input.presetId
    && !input.credentialId && !input.instanceId && input.implicit !== false ? chooseClaudeAccount : undefined;
  let id = pick ? null : choice?.id ?? launchConnectionId(input, harness);
  const implicit = input.implicit ?? !(choice || input.presetId || input.credentialId || input.instanceId || id?.startsWith("api:"));
  // Only the native default key has an automatic billing policy. Neither
  // a named key nor an API connection can inherit that permission.
  const vendor = !input.presetId && input.credentialId?.trim() === "default" ? nativeKeyProvider(harness) : null;
  if (implicit && (id?.startsWith("api:") || (id?.startsWith("key:") && !vendor))) {
    throw new AdeExpectedError("Choose the API connection and its model before starting a new session.", "user");
  }
  const keyBefore = vendor ? getApiCredentialSummary(vendor, "default") : null;
  const endpoint = harness === "opencode" && !choice && id?.startsWith("api:") ? apiConnectionModel(model) : null;
  if (input.keyVersion !== undefined && (!input.keyVersion || (!vendor && !endpoint && !choice))) {
    throw new AdeExpectedError("Choose the API key and model together.", "user");
  }
  const snapshot = await readLaunchPreferences(harness, id, input);
  // A preferred key on a tab never authorizes it as the new-chat default.
  const selection = implicit && snapshot ? preferredConnection(snapshot.preferences, snapshot.target) : undefined;
  // A Cloud Settings pick was made against this exact target default. If
  // the person cleared or replaced it, the launch is no longer current.
  // With no default, the key's own "use for Cloud chats" setting can apply.
  // The recheck below reads that setting, the revision and the endpoint.
  // A cleared default stays in the preferred list, so it can't pass as unset.
  if (implicit && input.mode === "chat" && input.cloudKeyVersion !== undefined
    && (!isAdeCloudComputer() || !vendor || !snapshot || input.keyVersion !== input.cloudKeyVersion
      || (selection ? selection.id !== id || selection.keyVersion !== input.cloudKeyVersion
        : preferredConnection(snapshot.preferences, snapshot.target, vendor)))) {
    throw new AdeExpectedError("The default Cloud key changed. Choose a connection again.", "user");
  }
  if (pick) {
    const row = snapshot?.preferences.targets.find(entry =>
      entry.harness === harness && entry.machineKey === snapshot.target.machineKey);
    const disabledInstanceIds = new Set((row?.disabled ?? [])
      .filter(connection => connection.startsWith("account:")).map(connection => connection.slice("account:".length)));
    // A key default needs the pre-existing native billing authorization.
    // Reaching account selection means no such key was chosen.
    if (selection && !selection.id.startsWith("account:")) {
      throw new AdeExpectedError("Choose the default connection and its model explicitly, or select another account or key.", "user");
    }
    const pinnedInstanceId = selection?.id.slice("account:".length);
    if (pinnedInstanceId && disabledInstanceIds.has(pinnedInstanceId)) {
      throw new AdeExpectedError("The default account is off for new chats here. Choose another account.", "user");
    }
    const instanceId = pick({ pinnedInstanceId, disabledInstanceIds });
    input = { ...input, instanceId };
    id = launchConnectionId(input, harness);
  }
  if (snapshot) {
    const { preferences, target } = snapshot;
    if ((selection && !isConnectionEnabled(preferences, target, selection.id))
      || (id && !isConnectionEnabled(preferences, target, id))) {
      throw new AdeExpectedError("This connection is off for new sessions here. Turn it on in Providers or choose another connection.", "user");
    }
    if (selection && (selection.id !== id || (choice && selection.source !== choice.source))) {
      throw new AdeExpectedError("Choose the default connection and its model explicitly, or select another account or key.", "user");
    }
    if (implicit && harness === "opencode" && !id
      && preferences.targets.some(row => row.harness === harness && row.machineKey === target.machineKey
        && row.disabled.some(connection => connection.startsWith("account:")))) {
      // An unbound server's active sign-in is not proof of the account it will use.
      throw new AdeExpectedError("Choose an enabled OpenCode sign-in for this computer.", "user");
    }
    if (id?.startsWith("api:")) {
      const version = direct?.revision ?? input.keyVersion;
      if (!version || (selection && version !== selection.keyVersion) || snapshot.apiRevision !== version) {
        throw new AdeExpectedError("The saved API connection changed. Choose the key again.", "user");
      }
    }
  }
  // Called again at the synchronous insert / spawn boundary after any waits.
  const recheck = () => {
    snapshot?.checkOwner();
    if (harness === "antigravity" && id === "account:google" && !input.presetId) {
      antigravityMachineLaunchMethod(process.env, !implicit || selection ? "google" : "machine");
    }
    if (choice) assertNativeOpenCodeBinding(choice, model);
    if (direct) assertConnectionCurrent(direct);
    if (endpoint && !openCodeInventoryRowAllowed(endpoint.openCodeProviderId, endpoint.openCodeModelId)) {
      throw new AdeExpectedError("The selected OpenCode API connection or model is unavailable here.", "user");
    }
    if (vendor) {
      const key = getApiCredentialSummary(vendor, "default");
      if (key?.source !== "store" || key.rejectedAt || keyBefore?.keyVersion !== key.keyVersion
        || (implicit && !input.keyVersion)
        || (input.keyVersion !== undefined && (key.baseUrl || key.keyVersion !== input.keyVersion))
        || (selection && selection.keyVersion !== input.keyVersion)
        || (implicit && isAdeCloudComputer() && !key.useForCloudChats)) {
        throw new AdeExpectedError("The selected API key changed or is unavailable. Choose it again.", "user");
      }
    }
    if (id?.startsWith("account:") && isProviderInstanceProvider(harness) && !input.presetId) {
      const { instance, fellBack } = resolveHarnessAccount(harness, input.instanceId);
      if (fellBack || instance.ownLoginRemoved || `account:${instance.id}` !== id
        || (input.mode === "chat" && instance.loginBroken)
        || (selection && !providerAccountCanTakeChats(instance) && !(isPlanProvider(harness) && providerPlanOn(harness)))) {
        throw new AdeExpectedError("The selected account is no longer available here. Choose an account before starting this session.", "user");
      }
    }
  };
  recheck();
  return recheck;
}

/** A person changing the payer on an existing chat has to identify an exact
 * login or key for this harness. The new-chat switches do not apply here. */
export function nativeConnectionSwitch(provider: string, choice: { id: ConnectionId; keyVersion?: string }) {
  const { id, keyVersion } = choice;
  const invalid = () => new AdeExpectedError("Choose an available account or key for this agent and model.", "user");
  if ((!isConnectionHarness(provider) && provider !== "grok") || !isConnectionId(id)) throw invalid();
  const vendor = nativeKeyProvider(provider);
  if (provider !== "copilot" && vendor && id === `key:${vendor}:default`) {
    const key = getApiCredentialSummary(vendor, "default");
    if (key?.source !== "store" || key.rejectedAt || key.baseUrl || !keyVersion || key.keyVersion !== keyVersion) {
      throw new AdeExpectedError("This API key changed or is unavailable. Choose the key again.", "user");
    }
    return { credentialId: "default" };
  }
  if (!id.startsWith("account:") || keyVersion !== undefined) throw invalid();
  if (provider === "copilot" && id === "account:github") return { clearCredential: true };
  if (provider === "grok" && id === "account:grok") return { clearCredential: true };
  if (provider === "antigravity" && id === "account:google") {
    antigravityMachineLaunchMethod(process.env, "google");
    return { clearCredential: true };
  }
  if (isAdeCloudComputer() && !(isPlanProvider(provider) && providerPlanOn(provider))) throw invalid();
  if (!isProviderInstanceProvider(provider)) throw invalid();
  const instanceId = id.slice("account:".length);
  const { instance, fellBack } = resolveHarnessAccount(provider, instanceId);
  if (fellBack || instance.id !== instanceId || !providerAccountCanTakeChats(instance) || instance.ownLoginRemoved) throw invalid();
  return { instanceId, clearCredential: true };
}
