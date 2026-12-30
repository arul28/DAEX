import type { OpenCodeRecovery, OpenCodeReconnect } from "../../../shared/types/chat";
import { modelOnlyRunsInOpenCode } from "../../../shared/harnessRoutes";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId, FREE_MODEL_FALLBACK_DEFAULT_ID, getDefaultModelDescriptor, getModelById, resolveOpenCodeFastEffortSelection } from "../../../shared/modelRegistry";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import { openCodeLaunchPin, persistedOpenCodePin, type OpenCodeLaunchPin } from "./openCodeLaunchBinding";

type SavedRoute = OpenCodeLaunchPin & {
  presetId?: string | null;
  credentialId?: string | null;
  fastMode?: boolean;
  reasoningEffort?: string | null;
};

/** Derive this from the actual route, never from the computer's current
 * sign-in. An absent pin on an old paid chat is not a choice of default key. */
export function openCodeChatRecovery(
  provider: string, modelId: string | undefined, saved: SavedRoute | null | undefined,
): OpenCodeRecovery | undefined {
  if (provider !== "opencode" || !modelId || saved?.presetId || saved?.credentialId) return;
  const model = decodeOpenCodeRegistryId(modelId);
  if (!model) return;
  const { openCodeProviderId: source, openCodeModelId: name } = model;
  if (!isOpenCodeHouseProvider(source) || modelOnlyRunsInOpenCode(source, name)) return;
  // A Fast variant can be a separate, individually scoped model in the key editor.
  const descriptor = saved?.fastMode ? getModelById(modelId) : undefined;
  const effective = descriptor && saved ? resolveOpenCodeFastEffortSelection(descriptor, saved).modelId : null;
  const pin = persistedOpenCodePin(saved);
  const choice = pin.openCodeSelection;
  const connected = choice?.source === source && choice.keyVersion;
  return {
    modelId: encodeOpenCodeRegistryId(source, effective ?? name),
    source,
    state: pin.openCodeRecoveryHold ?? (connected ? "connected" : "reconnect"),
    ...(connected ? { selectionId: choice.id, keyVersion: choice.keyVersion } : {}),
    ...(connected && pin.openCodeReconnectedAt ? { reconnectedAt: pin.openCodeReconnectedAt } : {}),
  };
}

/** The model of a saved chat that the current model list does not resolve. The
 * list can still be empty after a restart, so a saved name stays the same
 * model. Only a chat with no saved model gets a default, and it has no payer. */
export function restoredOpenCodeModelId(
  saved: { model?: string | null; presetId?: string | null; credentialId?: string | null } | null | undefined,
): string | undefined {
  // A preset or key supplies its own model at launch. This row is a placeholder.
  if (saved?.presetId || saved?.credentialId) return getDefaultModelDescriptor("opencode")?.id;
  const model = saved?.model?.trim();
  if (!model) return FREE_MODEL_FALLBACK_DEFAULT_ID;
  if (decodeOpenCodeRegistryId(model)) return model;
  const slash = model.indexOf("/");
  return slash > 0 && slash < model.length - 1
    ? encodeOpenCodeRegistryId(model.slice(0, slash), model.slice(slash + 1)) : undefined;
}

/** Local IPC and remote clients must both confirm the same chat, model and
 * prior revision. A reconnect can never edit the model or send a prompt. */
export function confirmedOpenCodeReconnect(
  recovery: OpenCodeRecovery | undefined,
  request: { openCodeReconnect?: OpenCodeReconnect; modelId?: string; targetModelId?: string; mode?: string },
  fork: boolean,
): OpenCodeLaunchPin {
  const allowed = fork
    ? ["sourceSessionId", "targetModelId", "mode", "openCodeReconnect"]
    : ["sessionId", "modelId", "openCodeReconnect"];
  const input = request.openCodeReconnect;
  if (!recovery || !input || Object.keys(request).some(field => !allowed.includes(field))
    || Object.keys(input).length !== 3 || !input.openCodeSelection || Object.keys(input.openCodeSelection).length !== 3
    || (fork && request.mode !== "fork")
    || (fork ? request.targetModelId : request.modelId) !== recovery.modelId
    || input.previousKeyVersion !== (recovery.keyVersion ?? null)
    || input.openCodeSelection.source !== recovery.source || fork !== (recovery.state === "fork")) {
    throw new Error("This chat or its OpenCode connection changed. Refresh the chat and choose a Console key again.");
  }
  return openCodeLaunchPin(input);
}
