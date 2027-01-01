import type { CloudServerLaunchRequest } from "../../../account-directory/src/cloud/contract";
import { apiConnectionId, openCodeConsoleModelSource } from "./apiConnections";
import { parseOpenCodeSelection, type ConnectionSelection } from "./connectionPreferences";
import { decodeConnectionRoute, isConnectionRoute, type DirectConnectionRoute } from "./connectionRoute";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId, isOpenCodeHouseProvider } from "./opencodeProviders";
import { isFreeModelId } from "./freeModels";
import { cloudLaunchIsUnattended } from "./cloudSignIns";

export const CLOUD_CONNECTION_MISMATCH = "This API key doesn't match the selected harness or model. Choose the connection again.";

/** A resume can carry OpenCode's provider/model spelling. Preserve the exact
 * provider for local account lookup. This is never used to validate a key. */
export function cloudOpenCodeSource(model: string): string | undefined {
  return decodeOpenCodeRegistryId(model)?.openCodeProviderId ?? model.trim().match(/^([^/]+)\//)?.[1];
}

/** An unbound paid model cannot use a previous login or the shared OpenRouter key.
 * Reads both the registry ID and the short provider/model form that the TUI accepts. */
export function needsCloudConsoleKey(provider: string, model?: string | null): boolean {
  if (provider !== "opencode" || !model || isFreeModelId(model)) return false;
  const source = cloudOpenCodeSource(model);
  return !!source && isOpenCodeHouseProvider(source.trim().toLowerCase());
}

type Controls = Record<string, unknown>;
type RequestControls = Pick<CloudServerLaunchRequest, "launch" | "continueChat">;
export type CloudConnectionRoute = DirectConnectionRoute | {
  harness: "opencode";
  id: string;
  revision: string;
  model: string;
  /** Console models are full native registry ids. Generic connections use the raw model on the saved row. */
  source?: string;
};

function controlsOf(request: RequestControls) {
  return {
    create: (request.launch?.chat as { create?: Controls } | undefined)?.create,
    cli: request.launch?.cli as Controls | undefined,
    saved: request.continueChat,
  };
}

/** A Settings key is eligible only for the person's own new native chat.
 * The server and the computer check the same controls before using the pin. */
export function allowsAutomaticCloudKey(request: CloudServerLaunchRequest): boolean {
  const { chat, launch } = request;
  const { create, cli, saved } = controlsOf(request);
  const creator = launch?.createdBy as { kind?: unknown } | undefined;
  return request.kind === "chat" && !!chat && ["claude", "codex", "antigravity", "grok"].includes(chat.provider)
    && !request.cli && !cli && !saved && !chat.switchedFrom && !request.disableAutomaticApiKey
    && (!request.madeBy || request.madeBy.kind === "person") && !cloudLaunchIsUnattended(request)
    && (!creator || creator.kind === "person") && !launch?.parentGrant && (!launch?.kind || launch.kind === "chat")
    && !create?.disableAutomaticApiKey && !create?.credentialId && !create?.preferApiKey
    && !create?.instanceId && !create?.presetId && !create?.presetSnapshot && !hasCloudConnection(request)
    && !create?.identityKey && !create?.botId && !create?.recoveredFromSessionId && !create?.agentLaunched
    && !create?.orchestrationParentSessionId && !create?.launchedBySessionId
    && (create?.provider == null || create.provider === chat.provider)
    && [create?.model, create?.modelId].every(model => model == null || model === chat.modelId);
}

/** Include malformed and conflicting controls. Never turn them into a default login. */
export function cloudConnectionPreset(request: RequestControls): string | undefined {
  const { create, cli, saved } = controlsOf(request);
  return [create?.presetId, cli?.presetId, saved?.connectionPresetId, saved?.settings?.presetId]
    .find((id): id is string => typeof id === "string" && isConnectionRoute(id.trim()));
}

export function hasCloudConnection(request: RequestControls): boolean {
  const { create, cli, saved } = controlsOf(request);
  return saved?.connectionPresetId !== undefined || !!cloudConnectionPreset(request)
    || [create, cli, saved].some(control => control?.openCodeSelection !== undefined
    || control?.connectionKeyVersion !== undefined);
}

export function cloudConsoleSelection(value: unknown, version: unknown, model: string): ConnectionSelection {
  const choice = parseOpenCodeSelection(value);
  if (!choice?.id.startsWith("api:") || !choice.keyVersion || choice.keyVersion !== version
    || openCodeConsoleModelSource(model) !== choice.source
    || Object.keys(value as object).some(key => !["id", "source", "keyVersion"].includes(key))) {
    throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
  return choice;
}

export function sameConsoleSelection(a?: ConnectionSelection, b?: ConnectionSelection): boolean {
  return a?.id === b?.id && a?.source === b?.source && a?.keyVersion === b?.keyVersion;
}

/** Validate the mirrored launch facts before allocation, on retry and on the computer. */
export function cloudLaunchConnection(request: CloudServerLaunchRequest): {
  route: CloudConnectionRoute;
  mode: "chat" | "cli";
  presetId?: string;
  openCodeSelection?: ConnectionSelection;
} | null {
  if (!hasCloudConnection(request)) return null;
  const presetId = cloudConnectionPreset(request);
  const { chat, cli } = request;
  const { create, cli: terminal, saved } = controlsOf(request);
  const target = chat ?? cli;
  const mode = cli || saved?.kind === "cli" ? "cli" : "chat";
  const controls = cli ? terminal : create;
  if (!target || (chat && cli) || target.switchedFrom || target.cloudKeyVersion !== undefined || chat?.credentialId
    || chat?.expectedCloudKeyVersion !== undefined || (mode === "cli" && target.provider === "copilot")
    || (saved ? saved.connectionPresetId !== presetId || create || terminal
      || (saved.settings?.presetId !== undefined && (saved.settings.presetId ?? undefined) !== presetId)
      : !controls || controls.presetId !== presetId || (cli ? create : terminal))
    || controls?.credentialId || controls?.instanceId || controls?.cloudKeyVersion !== undefined
    || controls?.expectedCloudKeyVersion !== undefined || controls?.presetSnapshot || controls?.preferApiKey || controls?.routeHomeId
    || (controls?.provider != null && controls.provider !== target.provider)
    || [controls?.model, controls?.modelId].some(model => model != null && model !== target.modelId)) {
    throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
  const payer = saved ?? controls;
  const version = payer?.connectionKeyVersion;
  if (presetId) {
    const route = decodeConnectionRoute(presetId);
    if (!route || route.harness !== target.provider || route.model !== target.modelId
      || version !== undefined || payer?.openCodeSelection !== undefined) throw new Error(CLOUD_CONNECTION_MISMATCH);
    return { presetId, route, mode };
  }
  if (target.provider !== "opencode" || typeof version !== "string" || !version) throw new Error(CLOUD_CONNECTION_MISMATCH);
  if (payer?.openCodeSelection !== undefined) {
    const choice = cloudConsoleSelection(payer.openCodeSelection, version, target.modelId);
    return { mode, openCodeSelection: choice, route: {
      harness: "opencode", id: choice.id.slice(4), revision: version, source: choice.source, model: target.modelId,
    } };
  }
  // Only a versioned generic OpenCode picker choice reaches here. Unversioned legacy models are unchanged.
  const decoded = decodeOpenCodeRegistryId(target.modelId);
  const id = decoded?.openCodeProviderId.slice(5);
  if (!decoded || !id || !apiConnectionId.test(id)
    || encodeOpenCodeRegistryId("daex-" + id, decoded.openCodeModelId) !== target.modelId) throw new Error(CLOUD_CONNECTION_MISMATCH);
  return { mode, route: { harness: "opencode", id, revision: version, model: decoded.openCodeModelId } };
}
