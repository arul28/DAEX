import fs from "node:fs";
import path from "node:path";
import { isCloudKeyVersion } from "../../../../../account-directory/src/cloud/contract";
import { openCodeConsoleModelSource } from "../../../shared/apiConnections";
import { parseOpenCodeSelection, type ConnectionSelection } from "../../../shared/connectionPreferences";
import { trackedCliResumeCredentialId, trackedCliResumeInstanceId, trackedCliResumePresetId } from "../../../shared/cliLaunch";
import type { TerminalResumeMetadata } from "../../../shared/types/sessions";
import { isConnectionRoute } from "../../../shared/connectionRoute";
import { AdeExpectedError } from "../../../shared/expectedError";
import { decodeOpenCodeRegistryId, isOpenCodeHouseProvider, isOpenCodeZenFreeModel } from "../../../shared/opencodeProviders";
import { nativeKeyProvider } from "../../../shared/types/apiCredentials";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { antigravityMachineLaunchMethod } from "../ai/antigravityAuth";
import { apiConnectionModel } from "../opencode/openCodeApiConnections";
import { prepareHarnessLaunch } from "./harnessLaunchPrepare";
import { CLI_CONNECTION_MARKER } from "./harnessPresetConfigHomes";
import { resolveTrackedCliPreset } from "./harnessPresetLaunch";
import { assertNewSessionConnection, nativeConnectionSwitch, parseOpenCodeModelSelection, sessionHarnessSelection, type SessionConnection } from "./sessionConnectionAdmission";

type CliSelection = Pick<SessionConnection, "provider" | "model" | "modelId" | "credentialId" | "presetId" | "instanceId">
  & { disableAutomaticApiKey?: boolean; cloudKeyVersion?: string; connectionKeyVersion?: string; openCodeSelection?: ConnectionSelection | null };

// Route directories are named only by a hash. If the launch record is
// deleted, distinguish a direct CLI home from a legacy sign-in-only import.
// No credential or billing authority is read from the directory.
export function assertLegacyRouteHome(home: string): void {
  if (fs.lstatSync(path.join(home, CLI_CONNECTION_MARKER), { throwIfNoEntry: false })) {
    throw new AdeExpectedError("This CLI session’s API key could not be identified. Choose a connection again.", "user");
  }
}

/** Never turn a broken picker revision into an unpinned launch. */
export function cliConnectionKeyVersion(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9._:+/=~-]{1,256}$/.test(value)) {
    throw new AdeExpectedError("Choose the API key again before starting this CLI session.", "user");
  }
  return value;
}

/** Only the native default key can carry the server's opening revision. */
export function cliCloudKeyVersion(input: Record<string, unknown>): string | undefined {
  const version = input.cloudKeyVersion;
  if (version === undefined) return undefined;
  if (!isCloudKeyVersion(version) || (input.provider !== "claude" && input.provider !== "codex")
    || input.credentialId !== "default" || conflictsWithNativeKey(input) || input.connectionKeyVersion !== undefined) {
    throw new AdeExpectedError("Choose the Cloud API key again before starting this CLI session.", "user");
  }
  return version;
}

// Apply to the original IPC payload and both saved copies, before reducing
// them to the fields that a CLI understands. A direct ID owns its revision.
function hasOtherCliIdentity(input: Record<string, unknown>): boolean {
  return input.instanceId != null || input.credentialId != null || input.presetSnapshot != null
    || input.keyVersion !== undefined || input.cloudKeyVersion !== undefined
    || input.connectionKeyVersion !== undefined || input.openCodeSelection !== undefined;
}

function conflictsWithNativeKey(input: Record<string, unknown>): boolean {
  return (input.credentialId != null && input.credentialId !== "default")
    || input.instanceId != null || input.presetId != null || input.presetSnapshot != null || input.routeHomeId != null
    || input.keyVersion !== undefined || input.openCodeSelection !== undefined;
}

/** Only the checked revision survives a Cloud opening. The resulting pin
 * identifies the payer on resume and cannot authorize another launch. */
export function nativeCliKey(input: Record<string, unknown>) {
  const { provider } = input;
  if (provider !== "claude" && provider !== "codex" && provider !== "antigravity") return;
  const connectionKeyVersion = cliCloudKeyVersion(input) ?? cliConnectionKeyVersion(input.connectionKeyVersion);
  if (provider === "antigravity" && input.credentialId != null
    && (input.disableAutomaticApiKey === true || !connectionKeyVersion || isAdeCloudComputer())) {
    throw new AdeExpectedError("Choose Google sign-in or a saved local Gemini API key for Antigravity.", "user");
  }
  if (provider !== "antigravity" && typeof input.credentialId === "string" && input.credentialId.trim() === "default"
    && !input.presetId && isAdeCloudComputer() && !isCloudKeyVersion(connectionKeyVersion)) {
    throw new AdeExpectedError("Choose the Cloud API key again before starting this CLI session.", "user");
  }
  if (connectionKeyVersion === undefined) return;
  if (input.credentialId !== "default" || conflictsWithNativeKey(input)) {
    throw new AdeExpectedError("The selected API key doesn’t match this CLI session. Choose the key again.", "user");
  }
  return { provider, credentialId: "default", connectionKeyVersion } as const;
}

/** Synchronous so no other turn can replace the key between this and spawn. */
export function assertNativeCliKeyCurrent(input: CliSelection): void {
  const key = nativeCliKey(input);
  if (!key) return;
  if (key.provider === "antigravity" && antigravityMachineLaunchMethod(process.env, "gemini-api-key") !== "gemini-api-key") {
    throw new AdeExpectedError("Select the saved Gemini API key in Antigravity on this computer to start this CLI session.", "user");
  }
  nativeConnectionSwitch(key.provider, {
    id: `key:${nativeKeyProvider(key.provider)}:default`, keyVersion: key.connectionKeyVersion,
  });
}

/** Check wire fields before legacy RPC and sync parsers trim or drop them. */
export function assertDirectCliPayload(input: Record<string, unknown>): ConnectionSelection | undefined {
  if (input.cloudKeyVersion !== undefined) {
    cliCloudKeyVersion(input);
    return;
  }
  if (nativeCliKey(input)) return;
  if (input.connectionKeyVersion !== undefined && (input.provider === "shell"
    || (input.provider === "opencode" && input.model != null && input.modelId != null && input.model !== input.modelId))) {
    throw new AdeExpectedError("Choose the API key and model together.", "user");
  }
  if (input.openCodeSelection !== undefined) {
    if (input.provider !== "opencode" || input.presetId || input.presetSnapshot || input.instanceId || input.credentialId
      || [input.model, input.modelId].some(value => value != null && typeof value !== "string")) {
      throw new AdeExpectedError("Choose the OpenCode sign-in or Console plan and its model together.", "user");
    }
    return trackedCliSelection({
      provider: input.provider, openCodeSelection: parseOpenCodeSelection(input.openCodeSelection),
      connectionKeyVersion: cliConnectionKeyVersion(input.connectionKeyVersion),
      model: typeof input.model === "string" ? input.model : null,
      modelId: typeof input.modelId === "string" ? input.modelId : null,
    }).openCodeSelection;
  }
  const id = input.presetId;
  if (typeof id !== "string" || !isConnectionRoute(id)) return;
  if (id !== id.trim() || hasOtherCliIdentity(input)
    || [input.provider, input.model, input.modelId].some(value =>
      value != null && (typeof value !== "string" || !value || value !== value.trim()))) {
    throw new AdeExpectedError("Choose the API key, harness and model together.", "user");
  }
  sessionHarnessSelection({
    mode: "cli", provider: String(input.provider), presetId: id,
    model: typeof input.model === "string" ? input.model : null,
    modelId: typeof input.modelId === "string" ? input.modelId : null,
  });
}

/** Pass the same identity to the async vault check and the synchronous materializer.
 * A route can supply a missing model, but cannot replace one the caller named. */
export function trackedCliSelection(input: CliSelection) {
  const { provider, presetId, credentialId, instanceId, model, modelId } = input;
  const cloudKeyVersion = cliCloudKeyVersion(input);
  const connectionKeyVersion = cliConnectionKeyVersion(input.connectionKeyVersion);
  const nativeKey = nativeCliKey(input);
  const mode = "cli" as const;
  const google = provider === "antigravity" && input.disableAutomaticApiKey === true;
  const github = provider === "copilot" && input.disableAutomaticApiKey === true;
  if (github && (credentialId || presetId || instanceId || cloudKeyVersion || connectionKeyVersion)) {
    throw new AdeExpectedError("Choose GitHub sign-in or a token for Copilot.", "user");
  }
  if (google && (credentialId || presetId || instanceId)) {
    throw new AdeExpectedError("Choose Google sign-in or a key for Antigravity.", "user");
  }
  const selectedModel = modelId ?? model;
  const openCodeSelection = parseOpenCodeModelSelection(input.openCodeSelection, selectedModel) ?? undefined;
  if (input.openCodeSelection !== undefined) {
    if (!openCodeSelection || provider !== "opencode" || presetId || credentialId || instanceId || cloudKeyVersion !== undefined
      || (model != null && model !== selectedModel) || connectionKeyVersion !== openCodeSelection.keyVersion) {
      throw new AdeExpectedError("Choose the OpenCode sign-in or Console plan and its model together.", "user");
    }
  } else if (connectionKeyVersion !== undefined && (presetId || instanceId || cloudKeyVersion !== undefined
    || !(nativeKey
      || provider === "opencode" && !credentialId && apiConnectionModel(selectedModel) && (model == null || model === selectedModel)))) {
    throw new AdeExpectedError("The selected API key doesn’t match this CLI session. Choose the key again.", "user");
  }
  const direct = isConnectionRoute(presetId);
  if (direct && hasOtherCliIdentity(input)) {
    throw new AdeExpectedError("Choose the API key, harness and model together.", "user");
  }
  const harness = sessionHarnessSelection({ provider, presetId, credentialId, instanceId, model, modelId, mode });
  return {
    provider, mode,
    ...(google || github ? { disableAutomaticApiKey: true } : {}),
    presetId: harness.presetId ?? null,
    ...(direct ? {} : { credentialId: credentialId ?? null, instanceId: instanceId ?? null,
      openCodeSelection, cloudKeyVersion, connectionKeyVersion }),
    model: (direct ? harness.model : selectedModel) ?? null,
  };
}

/** A route pins both the model and payer. Validate overrides before
 * writing them back to the session or stopping an existing process. */
export function trackedCliResumeSelection(
  provider: string,
  metadata: TerminalResumeMetadata | null | undefined,
  model?: string,
  instanceId?: string,
) {
  const launch = metadata?.launch;
  // Check the original copies before the legacy reader trims them or
  // prefers launch over its mirror. A direct route must be canonical as saved.
  const launchPreset = launch?.presetId;
  const savedPreset = metadata?.presetId;
  const original = launchPreset ?? savedPreset;
  const direct = isConnectionRoute(original);
  if ((metadata && "cloudKeyVersion" in metadata) || (launch && "cloudKeyVersion" in launch)
    || (launchPreset != null && savedPreset != null && launchPreset !== savedPreset)
    || (direct && (metadata?.provider !== provider || launch?.routeHomeId || instanceId != null
      || hasOtherCliIdentity(metadata) || (launch && hasOtherCliIdentity(launch))))) {
    throw new AdeExpectedError("The saved CLI connection is inconsistent. Choose it again.", "user");
  }
  const presetId = direct ? original : trackedCliResumePresetId(metadata);
  const openCodeSelection = launch?.openCodeSelection !== undefined ? launch.openCodeSelection : metadata?.openCodeSelection;
  const connectionKeyVersion = cliConnectionKeyVersion(launch?.connectionKeyVersion !== undefined
    ? launch.connectionKeyVersion : metadata?.connectionKeyVersion);
  if (provider === "opencode" && !presetId && !trackedCliResumeCredentialId(metadata)
    && !openCodeSelection && openCodeConsoleModelSource(model ?? launch?.model ?? "")) {
    throw new AdeExpectedError("Choose the OpenCode Console plan and key for this model.", "user");
  }
  if (connectionKeyVersion !== undefined && nativeKeyProvider(provider)) {
    // Inspect both originals. The legacy readers trim IDs and prefer the
    // launch copy, which would otherwise hide a conflicting mirror.
    if (metadata?.provider !== provider || instanceId != null
      || conflictsWithNativeKey(metadata) || (launch && conflictsWithNativeKey(launch))
      || (provider === "antigravity" && "disableAutomaticApiKey" in metadata && metadata.disableAutomaticApiKey === true)
      || (metadata.connectionKeyVersion !== undefined && metadata.connectionKeyVersion !== connectionKeyVersion)) {
      throw new AdeExpectedError("The saved CLI key is inconsistent. Choose the key again.", "user");
    }
  } else if ((openCodeSelection !== undefined || connectionKeyVersion !== undefined) && (
    provider !== "opencode" || metadata?.provider !== provider || launch?.routeHomeId || !launch?.model
    || (model !== undefined && model !== launch.model)
    || (metadata?.connectionKeyVersion !== undefined && metadata.connectionKeyVersion !== connectionKeyVersion)
    || (metadata?.openCodeSelection !== undefined && (!metadata.openCodeSelection
      || metadata.openCodeSelection.id !== openCodeSelection?.id
      || metadata.openCodeSelection.source !== openCodeSelection?.source
      || metadata.openCodeSelection.keyVersion !== openCodeSelection?.keyVersion))
  )) {
    throw new AdeExpectedError("The saved OpenCode connection and model disagree. Choose the connection again.", "user");
  }
  return trackedCliSelection({
    provider, presetId, openCodeSelection, connectionKeyVersion,
    disableAutomaticApiKey: launch?.disableAutomaticApiKey,
    credentialId: trackedCliResumeCredentialId(metadata),
    instanceId: instanceId || trackedCliResumeInstanceId(metadata),
    model: metadata?.launch?.model,
    modelId: model,
  });
}

/** Legacy named presets can use the original home on a personal machine.
 * An explicit default key must never turn into a subscription. */
export function requiresCliKey({ provider, presetId, credentialId }: CliSelection): boolean {
  return isConnectionRoute(presetId)
    || (!presetId && credentialId === "default" && !!nativeKeyProvider(provider));
}

export function materializeCliPreset(selection: ReturnType<typeof trackedCliSelection>) {
  assertNativeCliKeyCurrent(selection);
  // agy takes the selected Gemini key through its own machine auth method.
  // Return a resolution so prebuilt RPC commands keep the credential ID.
  if (selection.provider === "antigravity" && selection.credentialId === "default") {
    return { preset: null, model: null, gateReason: null };
  }
  const result = resolveTrackedCliPreset(selection.provider, selection);
  if ((requiresCliKey(selection) && !result?.preset?.env)
    || (isConnectionRoute(selection.presetId) && (result?.model !== selection.model || !result?.preset?.passthroughModelId))) {
    throw new AdeExpectedError("The selected API key is unavailable. Choose the key again.", "user");
  }
  return result;
}

export type CliConnectionAdmission = {
  /** Prebuilt commands can carry a credential ID without its picker revision. */
  nativeKey?: ReturnType<typeof nativeCliKey>;
  /** Host-only evidence that this new CLI supplied the opening grant. */
  cloudKeyOpening?: boolean;
  recheck: () => void;
  beforeSpawn: () => Promise<void>;
};

/** Only new sessions consult the switches. A smart-balance pick remains an
 * implicit choice even after it resolves to a specific account. */
export async function admitNewCliConnection(input: CliSelection, pickedInstanceId?: string | null): Promise<CliConnectionAdmission> {
  const selection = trackedCliSelection(input);
  if (selection.provider === "opencode" && !selection.openCodeSelection && !selection.presetId && !selection.credentialId && selection.model) {
    // A bare provider/model is also accepted by the TUI. Neither spelling
    // authorizes the active Console plan, even if it is the current default.
    const decoded = decodeOpenCodeRegistryId(selection.model) ?? decodeOpenCodeRegistryId("opencode/" + selection.model);
    if (decoded && isOpenCodeHouseProvider(decoded.openCodeProviderId)
      && (decoded.openCodeProviderId !== "opencode" || !isOpenCodeZenFreeModel(decoded.openCodeModelId))) {
      throw new AdeExpectedError("Choose the OpenCode Console plan and key for this model.", "user");
    }
  }
  const version = selection.connectionKeyVersion;
  const request = {
    ...selection,
    instanceId: selection.instanceId || pickedInstanceId,
    implicit: selection.disableAutomaticApiKey ? false : !selection.instanceId && pickedInstanceId ? true : undefined,
    keyVersion: version ?? selection.cloudKeyVersion,
  };
  const recheck = await assertNewSessionConnection(request);
  // A CLI download or an OpenCode server start can outlive a payer change.
  // Re-read the switches and revision, then verify the original account too.
  return {
    nativeKey: nativeCliKey(selection),
    cloudKeyOpening: selection.cloudKeyVersion !== undefined,
    recheck,
    beforeSpawn: async () => {
      const current = await assertNewSessionConnection(request);
      current();
      recheck();
    },
  };
}

export async function prepareTrackedCliPreset(input: CliSelection) {
  const selection = trackedCliSelection(input);
  await prepareHarnessLaunch(selection);
  return materializeCliPreset(selection);
}
