import { encodeOpenCodeRegistryId } from "../../../shared/modelRegistry";
import { apiConnectionId } from "../../../shared/apiConnections";
import { sameOpenCodeConnection } from "../../../shared/crossMachineHandoff";
import { KNOWN_SOURCE_ENDPOINTS, modelOnlyRunsInOpenCode, modelProtocols } from "../../../shared/harnessRoutes";
import { isOpenCodeHouseProvider, type OpenCodeHouseProviderId } from "../../../shared/opencodeProviders";
import type { ModelRegistryStore } from "../router/modelRegistryStore";
import { assertOpenCodeAccountStable } from "./openCodeAccountGuard";
import { isHiddenGoogleAddonOAuth } from "./openCodeAuthMethods";
import { openCodeCloudReadiness } from "./openCodeCloudReadiness";
import { readOpenCodeCredentials } from "./openCodeCredentials";
import type { OpenCodeProviderMap } from "./openCodeConfig";
import type { OpenCodeModelRef } from "./openCodeSession";

type Selection = import("../../../shared/connectionPreferences").ConnectionSelection;
export type OpenCodeLaunchPin = {
  openCodeSelection?: Selection;
  connectionKeyVersion?: string;
  /** A damaged persisted choice leaves the transcript readable but cannot authorize a fallback. */
  openCodePinInvalid?: true;
  /** Per-chat holds are never copied by a new launch or a fork. */
  openCodeRecoveryHold?: "reconnect" | "fork";
  openCodeResumeRequired?: true;
  openCodeReconnectedAt?: string;
};

const registries = new Set<ModelRegistryStore>();
const lastListingRetry = new WeakMap<ModelRegistryStore, number>();
export function attachOpenCodePlanRegistry(store: ModelRegistryStore): () => void {
  registries.add(store);
  return () => { registries.delete(store); };
}

/** Only current listings count. Historical prices and synthesized registry ids
 * do not establish that a model can still be bought on this plan. */
export async function assertOpenCodePlanModel(source: OpenCodeHouseProviderId, modelId: string): Promise<void> {
  const store = registries.values().next().value;
  const isListed = () => Object.hasOwn(store?.getSnapshot()?.listings?.[source] ?? {}, modelId);
  // Decide up front so a due refresh or recovery never triggers a second
  // pull for the same missing listing.
  const lastRetry = store && lastListingRetry.get(store);
  const force = (lastRetry === undefined || Date.now() - lastRetry >= 30 * 60_000) && !isListed();
  // The router keeps a last-good snapshot for browsing offline. A failed
  // refresh (including retry backoff) cannot confirm a paid model.
  if (!store || (await store.refresh({ force, retryAfterFailureMs: 10_000 })).lastError !== null) {
    throw new Error("DAEX couldn’t check the OpenCode plan. Check your connection and try again.");
  }
  const listed = isListed();
  if (force && !listed) lastListingRetry.set(store, Date.now());
  if (!listed || modelOnlyRunsInOpenCode(source, modelId)) {
    throw new Error("This model is unavailable on the selected OpenCode plan. Refresh models and choose again.");
  }
}

export function assertOpenCodeLocalAccountReady(args: { providerID: string; openCodeSelection: Selection }): void {
  const { providerID, openCodeSelection: choice } = args;
  assertOpenCodeAccountStable(providerID);
  const active = readOpenCodeCredentials().find((row) => row.integrationId === providerID);
  if (isOpenCodeHouseProvider(providerID.trim().toLowerCase()) || choice.source !== providerID || choice.keyVersion !== undefined
    || !active || active.methodId === "daex-removed"
    || (active.type === "oauth" && isHiddenGoogleAddonOAuth(providerID, { type: active.type, id: active.methodId }))
    || (active.type === "external" && active.methodId && openCodeCloudReadiness(active.methodId, active.externalDetails).state === "needs_login")
    || (active.type !== "oauth" && active.type !== "external") || choice.id !== "account:" + active.id) {
    throw new Error("This OpenCode account is no longer active on this computer. Switch back to it in Settings to continue.");
  }
}

/** Whitelist the non-secret identity persisted in DAEX chats and OpenCode
 * session metadata. Never spread the original launch payload into either. */
export function openCodeLaunchPin(input: unknown): OpenCodeLaunchPin {
  const raw = input as OpenCodeLaunchPin | null;
  const choice = raw?.openCodeSelection;
  const invalid = new Error("Choose an available OpenCode account or key again.");
  if (raw?.openCodePinInvalid) throw invalid;
  if (choice === undefined) return {};
  if (!choice || typeof choice.source !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(choice.source)
    || typeof choice.id !== "string") throw invalid;
  const { source, id, keyVersion } = choice;
  if (isOpenCodeHouseProvider(source.toLowerCase()) && source !== source.toLowerCase()) throw invalid;
  if (isOpenCodeHouseProvider(source)) {
    if (!id.startsWith("api:") || !apiConnectionId.test(id.slice(4)) || typeof keyVersion !== "string"
      || !/^[a-zA-Z0-9._:+/=~-]{1,256}$/.test(keyVersion) || raw?.connectionKeyVersion !== keyVersion) throw invalid;
    return { openCodeSelection: { source, id, keyVersion }, connectionKeyVersion: keyVersion };
  }
  if (!/^account:[a-zA-Z0-9._:-]{1,256}$/.test(id) || keyVersion !== undefined || raw?.connectionKeyVersion != null) throw invalid;
  return { openCodeSelection: { source, id } };
}

/** Invalid billing metadata must not discard the rest of a saved session. */
export function persistedOpenCodePin(input: unknown): OpenCodeLaunchPin {
  let pin: OpenCodeLaunchPin;
  try {
    pin = openCodeLaunchPin(input);
  } catch {
    pin = { openCodePinInvalid: true };
  }
  const saved = input as OpenCodeLaunchPin | null;
  const hold = saved?.openCodeRecoveryHold;
  if (hold === "fork" || hold === "reconnect") pin.openCodeRecoveryHold = hold;
  if (saved?.openCodeResumeRequired === true) pin.openCodeResumeRequired = true;
  const at = saved?.openCodeReconnectedAt;
  if (typeof at === "string" && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at) {
    pin.openCodeReconnectedAt = at;
  }
  return pin;
}

/** A fork can keep its payer only within the same source and billing tier. */
export function matchingOpenCodePin(input: OpenCodeLaunchPin, model: OpenCodeModelRef): OpenCodeLaunchPin {
  if (modelOnlyRunsInOpenCode(model.providerID, model.id)) return {};
  if (input.openCodePinInvalid) return { openCodePinInvalid: true };
  return input.openCodeSelection?.source === model.providerID ? openCodeLaunchPin(input) : {};
}

/** The payer that a new chat takes from `source`. A saved API connection has no
 * `openCodeSelection`: its model names the connection and the version names the
 * key. Another connection gets no version, so admission asks for a choice. */
export function inheritedOpenCodePin(
  source: OpenCodeLaunchPin & { model?: string | null; modelId?: string | null; presetId?: string | null; credentialId?: string | null },
  targetModelId: string,
  target: OpenCodeModelRef,
): OpenCodeLaunchPin {
  const pin = matchingOpenCodePin(source, target);
  const { connectionKeyVersion } = source;
  if (source.openCodeSelection !== undefined || source.presetId || source.credentialId
    || !sameOpenCodeConnection(source.modelId || source.model, targetModelId, connectionKeyVersion)) return pin;
  return { ...pin, connectionKeyVersion };
}

export class OpenCodeConsoleKeyUnavailableError extends Error {
  constructor() {
    super("This OpenCode Console key changed or is no longer available here. Choose a key again.");
  }
}

export async function resolveOpenCodeLaunchBinding(args: {
  model: OpenCodeModelRef | null;
  pin: OpenCodeLaunchPin;
  sessionId: string;
  forNewSession: boolean;
}): Promise<OpenCodeProviderMap | undefined> {
  const choice = openCodeLaunchPin(args.pin).openCodeSelection;
  const source = args.model?.providerID;
  if (choice && choice.source !== source) throw new Error("The OpenCode connection does not match this model.");
  if (!source || !args.model) return;
  if (source !== source.trim() || (isOpenCodeHouseProvider(source.toLowerCase()) && source !== source.toLowerCase())) {
    throw new Error("Choose a model from the OpenCode catalog.");
  }
  if (!isOpenCodeHouseProvider(source)) {
    if (choice) assertOpenCodeLocalAccountReady({ providerID: source, openCodeSelection: choice });
    else assertOpenCodeAccountStable(source);
    return;
  }
  const modelId = args.model.id;
  if (modelOnlyRunsInOpenCode(source, modelId)) {
    if (choice) throw new Error("Free Zen models run without a paid connection. Choose Zen Free.");
    return { opencode: { settings: { apiKey: "public" } } };
  }
  if (!choice?.keyVersion) throw new Error("Choose an OpenCode Console API key for Zen or Go in Settings.");
  await assertOpenCodePlanModel(source, modelId);
  const vault = await import("./openCodeApiConnections");
  const sync = await vault.syncOpenCodeApiConnections({ pullVault: true });
  if (!sync.ok || !sync.pulled) throw new Error("DAEX couldn’t check the OpenCode Console key. Check your connection and try again.");
  const connection = vault.scopedApiConnectionForLaunch({
    harness: "opencode", openCodeSelection: choice,
    connectionKeyVersion: choice.keyVersion, model: encodeOpenCodeRegistryId(source, modelId),
  });
  if (!connection?.openCodeConsole || !connection.key?.trim()) throw new OpenCodeConsoleKeyUnavailableError();
  const apiKey = connection.key;
  const endpoints = KNOWN_SOURCE_ENDPOINTS[source];
  const protocols = modelProtocols({ sourceProvider: source, modelId, endpoints });
  const protocol = protocols.includes("openai-chat") ? "openai-chat" : protocols[0];
  const baseURL = endpoints[protocol];
  if (!baseURL) throw new Error("This OpenCode model has no direct endpoint.");
  return {
    [source]: {
      package: protocol === "anthropic" ? "@opencode/ai/providers/anthropic-compatible"
        : protocol === "openai-responses" ? "@opencode/ai/providers/openai-compatible/responses"
        : "@opencode/ai/providers/openai-compatible",
      settings: { apiKey, baseURL: protocol === "anthropic" ? baseURL + "/v1" : baseURL },
      headers: { "x-opencode-session": args.sessionId },
      models: { [modelId]: { name: modelId } },
    },
  };
}
