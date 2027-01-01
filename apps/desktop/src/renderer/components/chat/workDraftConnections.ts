import { isConnectionHarness } from "../../../shared/connectionPreferences";
import { decodeMentionConnection, mentionLaunchFields } from "../../../shared/mentionConnection";
import { isFreeModelId } from "../../../shared/freeModels";
import { decodeConnectionRoute, isConnectionRoute } from "../../../shared/connectionRoute";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import {
  assertConnectionApplied, connectionProblem, connectionStartModel, movedConnectionProblem, nativeKeyConnection, openCodeConnectionModel, openCodePayerFields, payerCreateFields,
  parseDraftConnection, parseLaunchConnection, readConnectionId, type DraftConnection, type DraftPayer, type LaunchConnection,
} from "../../lib/connectionLaunch";
import type { HomePromptLaunch } from "../../lib/homePromptHandoff";
import type { ModelPickerConnections } from "../shared/ModelPicker/pickerConnections";
import type { ModelPickerSelection } from "../shared/ModelPicker/ModelPickerContent";

export type WorkDraftPayer = DraftPayer & {
  /** The model before applying a Settings default that supplies its own model. */
  baseModelId?: string;
  /** Keep a Home preview fixed through the handoff, even if Settings refreshes. */
  homeDefault?: true | "automaticKey";
  invalid?: true;
};

export const EMPTY_PAYER: WorkDraftPayer = { brain: {} };
const INVALID_PAYER: WorkDraftPayer = { brain: {}, invalid: true };
const CHOOSE_AGAIN = "Choose the account or key and model again in the model picker.";

/** A transcript chip is a snapshot, not a request to use today's default. */
export function workDraftMentionPick(token: string, machineKey: string | null) {
  const pick = decodeMentionConnection(token);
  if (!pick || pick.machineKey !== machineKey) return null;
  const fields = mentionLaunchFields(pick);
  if (!fields) return null;
  const { harness, source, id, keyVersion } = pick;
  const options: ModelPickerSelection = {
    fastMode: false,
    connection: { harness, source, id, ...(keyVersion ? { keyVersion } : {}) },
    ...("presetId" in fields ? { presetId: fields.presetId } : {}),
    ...("credentialId" in fields ? { credentialId: fields.credentialId } : {}),
  };
  return { modelId: pick.modelId, harness, options };
}

export function payerForChoice(chosen: DraftConnection): WorkDraftPayer {
  const { connection, presetId } = chosen;
  const ref = connection && readConnectionId(connection.id);
  const cloudKey = connection && ref?.kind === "key" && chosen.machineKey === DAEX_CLOUD_WHERE_KEY;
  return {
    chosen,
    brain: presetId ? { presetId } : ref?.kind === "key" && !cloudKey ? { credentialId: ref.credentialId } : {},
    ...(cloudKey && connection.keyVersion && chosen.by === "person"
      ? { cloudKey: { provider: connection.harness, version: connection.keyVersion } } : {}),
  };
}

/** A malformed saved override is a stopped draft, never permission to use a default. */
export function restoredPayer(value: unknown): WorkDraftPayer {
  const choice = parseDraftConnection(value);
  return choice ? payerForChoice(choice) : INVALID_PAYER;
}

export function pickedPayer(options: Pick<ModelPickerSelection, "connection" | "credentialId" | "presetId"> | undefined, machineKey: string | null): WorkDraftPayer {
  const { connection, credentialId, presetId } = options ?? {};
  if (connection) {
    const payer = restoredPayer({ connection, by: "person", machineKey, ...(presetId ? { presetId } : {}) });
    if (credentialId && credentialId !== (payer.cloudKey ? "default" : payer.brain.credentialId)) return INVALID_PAYER;
    return payer;
  }
  if (isConnectionRoute(presetId) || (credentialId && presetId)) return INVALID_PAYER;
  if (presetId) return { brain: { presetId } };
  return credentialId ? { brain: { credentialId } } : EMPTY_PAYER;
}

/**
 * Only a new-chat default can seed a draft. A preferred tab entry is not a
 * default. A newer row cannot supply a replacement revision for an old pin.
 */
export function workDraftDefault(
  picker: ModelPickerConnections | undefined, provider: string, modelId: string, payer: WorkDraftPayer,
): { payer: WorkDraftPayer; modelId: string } | null {
  const baseModelId = payer.baseModelId ?? modelId;
  if (!picker || picker.loading || picker.error || !modelId || !baseModelId || isFreeModelId(baseModelId) || !isConnectionHarness(provider)
    || payer.invalid || payer.homeDefault || payer.chosen?.by === "person" || (!payer.chosen && (payer.brain.presetId || payer.brain.credentialId))) return null;
  const view = picker.harnesses[provider];
  const pin = view?.defaultSelection;
  if (!pin) return payer.chosen ? { payer: EMPTY_PAYER, modelId: baseModelId } : null;
  const defaultKey = JSON.stringify([picker.machineKey, provider, pin.id, pin.source, pin.keyVersion]);
  if (payer.chosen?.defaultKey === defaultKey) return null;
  const connection: LaunchConnection = { ...pin, harness: provider };
  const api = view?.sources.flatMap(source => source.connections).find(row => row.id === pin.id && row.source === pin.source)?.api;
  const target = api && api.revision === pin.keyVersion ? connectionStartModel(api, provider, baseModelId, pin.source) : null;
  const next = payerForChoice({
    connection, machineKey: picker.machineKey, by: "default", defaultKey,
    ...(target?.presetId ? { presetId: target.presetId } : {}),
  });
  return { payer: { ...next, baseModelId }, modelId: target?.modelId ?? baseModelId };
}

/** Validate the frozen launch itself, including after lane setup has awaited
 * another machine. The picker and host separately check current availability. */
function matchesPayer(payer: WorkDraftPayer, modelId: string, provider: string): boolean {
  const { chosen, brain, automaticCloudKey } = payer;
  const connection = chosen?.connection;
  if (payer.invalid) return false;
  if (automaticCloudKey) {
    return !chosen && !payer.cloudKey && !brain.presetId && !brain.credentialId && !payer.grokAccount
      && automaticCloudKey.provider === provider && Boolean(automaticCloudKey.version) && Boolean(modelId);
  }
  if (!connection) return !isConnectionRoute(brain.presetId) && Boolean(brain.presetId || !openCodeConnectionModel(modelId));
  if (!chosen?.machineKey || connection.harness !== provider || !modelId) return false;
  const ref = readConnectionId(connection.id);
  if (ref.kind === "account" ? connection.keyVersion !== undefined : !connection.keyVersion) return false;
  if (connection.harness === "opencode") {
    return !brain.presetId && !brain.credentialId && !payer.cloudKey && Boolean(openCodePayerFields(connection, modelId));
  }
  if (ref.kind === "key") {
    if (chosen.machineKey !== DAEX_CLOUD_WHERE_KEY) return brain.credentialId === ref.credentialId && !payer.cloudKey;
    return chosen.by === "default" ? !payer.cloudKey
      : payer.cloudKey?.provider === provider && payer.cloudKey.version === connection.keyVersion;
  }
  if (ref.kind === "account") return !brain.presetId;
  const route = decodeConnectionRoute(brain.presetId);
  return route?.harness === provider && route.id === ref.connectionId
    && route.model === modelId && route.revision === connection.keyVersion;
}

const HOME_DEFAULT_CHANGED = "The default account, key or model changed after you sent this from Home. Choose again here.";

function matchingHomeDefault(
  picker: ModelPickerConnections, connection: LaunchConnection, baseModelId: string, modelId: string, brain: DraftPayer["brain"],
): WorkDraftPayer | null {
  const start = workDraftDefault(picker, connection.harness, baseModelId, EMPTY_PAYER);
  if (!start || start.modelId !== modelId || !sameConnection(connection, start.payer.chosen?.connection)
    || start.payer.brain.presetId !== brain.presetId || start.payer.brain.credentialId !== brain.credentialId) return null;
  return start.payer;
}

export function workPayerProblem(
  payer: WorkDraftPayer, modelId: string, provider: string, picker: ModelPickerConnections | undefined, reading: boolean,
): string | null {
  const { chosen, brain } = payer;
  const connection = chosen?.connection;
  if (!matchesPayer(payer, modelId, provider)) return CHOOSE_AGAIN;
  if (!chosen || !connection) return null;
  if (!picker) return "Couldn’t check this computer’s accounts and keys. Choose the connection again.";
  if (picker.error) return picker.error;
  if (picker.loading) return "Checking accounts and keys…";
  // A retry must check the original preview too, including the plan and model.
  if (payer.homeDefault === "automaticKey") {
    // Automatic use was previewed only because there was no Settings pin.
    if (modelId !== payer.baseModelId || picker.harnesses[connection.harness]?.defaultSelection) return HOME_DEFAULT_CHANGED;
  } else if (payer.homeDefault && !matchingHomeDefault(picker, connection, payer.baseModelId ?? "", modelId, brain)) {
    return HOME_DEFAULT_CHANGED;
  }
  if (chosen.machineKey !== picker.machineKey && (chosen.by === "default" || payer.cloudKey)) return CHOOSE_AGAIN;
  return movedConnectionProblem(chosen, picker.machineKey)
    ?? connectionProblem({ connection, picker, presetId: brain.presetId, modelId, reading, fromDefault: chosen.by === "default" });
}

/** The older "use for Cloud chats" preference can apply without a pinned
 * connection. Check the same disabled and replacement rules as a Settings
 * pin, without turning automatic use into explicit one-time consent. */
export function implicitCloudKeyProblem(
  picker: ModelPickerConnections, provider: "claude" | "codex" | "antigravity" | "grok",
  version: string | undefined, modelId: string,
): string | null {
  if (picker.machineKey !== DAEX_CLOUD_WHERE_KEY || !version) return CHOOSE_AGAIN;
  if (provider === "grok") return null;
  return connectionProblem({
    picker, connection: nativeKeyConnection(provider, version), modelId, reading: false, fromDefault: true,
  });
}

/** Home can carry a preview of a Settings default, or a one-time choice.
 * Rebuild the former on the destination. Never promote it to one-time consent. */
export function homeLaunchPayer(
  launch: Pick<HomePromptLaunch, "connection" | "connectionMachineKey" | "connectionDefaultModelId" | "connectionAutomaticKey" | "grokAutomaticCloudKeyVersion" | "presetId" | "credentialId">,
  modelId: string | null | undefined, picker: ModelPickerConnections | undefined, reading: boolean,
): { payer: WorkDraftPayer; problem: string | null } {
  const { connection, connectionMachineKey, connectionDefaultModelId, grokAutomaticCloudKeyVersion } = launch;
  const stop = (problem: string) => ({ payer: INVALID_PAYER, problem });
  if (!modelId || !connectionMachineKey) return stop(CHOOSE_AGAIN);
  if (!picker?.machineKey) return stop("Work couldn’t verify this computer. Check the destination before sending.");
  if (connectionMachineKey !== picker.machineKey) {
    return stop("The destination changed. Choose the account or key and model again here.");
  }
  if (!connection) {
    if (launch.connectionAutomaticKey !== true || !grokAutomaticCloudKeyVersion
      || connectionMachineKey !== DAEX_CLOUD_WHERE_KEY || connectionDefaultModelId !== modelId
      || isFreeModelId(modelId) || launch.credentialId || launch.presetId) {
      return stop(CHOOSE_AGAIN);
    }
    const payer: WorkDraftPayer = {
      brain: {},
      automaticCloudKey: { provider: "grok", version: grokAutomaticCloudKeyVersion },
      baseModelId: modelId,
      homeDefault: "automaticKey",
    };
    const problem = picker.error ? picker.error : picker.loading || reading ? "Checking accounts and keys…" : null;
    return { payer, problem };
  }
  let payer: WorkDraftPayer;
  if (launch.connectionAutomaticKey !== undefined) {
    const { harness, keyVersion } = connection;
    if (launch.connectionAutomaticKey !== true || connectionMachineKey !== DAEX_CLOUD_WHERE_KEY
      || connectionDefaultModelId !== modelId || isFreeModelId(modelId) || launch.credentialId || launch.presetId
      || grokAutomaticCloudKeyVersion !== undefined
      || (harness !== "claude" && harness !== "codex" && harness !== "antigravity")
      || !keyVersion || !sameConnection(connection, nativeKeyConnection(harness, keyVersion))) return stop(CHOOSE_AGAIN);
    payer = {
      ...payerForChoice({ connection, machineKey: connectionMachineKey, by: "default" }),
      baseModelId: modelId, homeDefault: "automaticKey",
    };
  } else if (connectionDefaultModelId !== undefined) {
    if (typeof connectionDefaultModelId !== "string" || !connectionDefaultModelId || isFreeModelId(connectionDefaultModelId)) return stop(CHOOSE_AGAIN);
    if (picker.error) {
      // Keep the unverified preview blocked until a retry can compare it to Settings.
      const parsed = parseLaunchConnection(connection);
      if (!parsed) return stop(CHOOSE_AGAIN);
      payer = {
        ...payerForChoice({ connection: parsed, machineKey: connectionMachineKey, presetId: launch.presetId, by: "default" }),
        baseModelId: connectionDefaultModelId,
      };
      if (payer.brain.credentialId !== launch.credentialId) return stop(CHOOSE_AGAIN);
    } else {
      const recomputed = matchingHomeDefault(picker, connection, connectionDefaultModelId, modelId, launch);
      if (!recomputed) return stop(HOME_DEFAULT_CHANGED);
      payer = recomputed;
    }
  } else {
    payer = pickedPayer(launch, connectionMachineKey);
  }
  const problem = workPayerProblem(payer, modelId, connection.harness, picker, reading);
  return { payer: connectionDefaultModelId === undefined || payer.homeDefault ? payer : { ...payer, homeDefault: true }, problem };
}

/** A Settings pin alone never grants one-time Cloud billing consent. The
 * host rechecks automatic use and its pinned revision at creation. */
export function workPayerFields(
  payer: WorkDraftPayer, provider: string, modelId: string, mode: "chat" | "cli",
): ReturnType<typeof payerCreateFields> {
  if (!matchesPayer(payer, modelId, provider)) throw new Error(CHOOSE_AGAIN);
  if (payer.automaticCloudKey?.provider === provider) {
    if (mode === "cli") throw new Error("Choose the API key in the model picker to confirm Cloud billing.");
    return { cloudKeyVersion: payer.automaticCloudKey.version };
  }
  if (payer.chosen?.by === "default" && payer.chosen.machineKey === DAEX_CLOUD_WHERE_KEY
    && payer.chosen.connection?.id.startsWith("key:")) {
    if (mode === "cli") throw new Error("Choose the API key in the model picker to confirm Cloud billing.");
    // Pin the displayed revision without credentialId, which would authorize
    // one-time use even if automatic Cloud billing has since been turned off.
    const cloudKeyVersion = payer.chosen.connection.keyVersion;
    if (!cloudKeyVersion) throw new Error(CHOOSE_AGAIN);
    return { cloudKeyVersion };
  }
  const fields = payerCreateFields(payer, provider);
  if (mode === "cli" && provider !== "antigravity" && provider !== "copilot" && provider !== "grok") {
    const { disableAutomaticApiKey: _chatOnly, ...cli } = fields;
    return cli;
  }
  return fields;
}

export function assertWorkChatPayer(payer: DraftPayer, modelId: string, created: Parameters<typeof assertConnectionApplied>[1]) {
  const connection = payer.chosen?.connection;
  if (!connection) return;
  if (connection.harness === "opencode") {
    const fields = openCodePayerFields(connection, modelId);
    if (!fields) throw new Error(CHOOSE_AGAIN);
    assertConnectionApplied({ modelId, ...fields }, created, "opencode");
    return;
  }
  assertConnectionApplied({ connection }, created);
  assertConnectionApplied(payer.brain, created);
  if (created?.provider !== connection.harness || (connection.id.startsWith("api:") && created.modelId !== modelId)) {
    throw new Error("This computer couldn’t confirm the selected agent and model. Your message is not sent.");
  }
}

export function sameConnection(left: LaunchConnection | null | undefined, right: LaunchConnection | null | undefined) {
  return left?.harness === right?.harness && left?.id === right?.id && left?.source === right?.source && left?.keyVersion === right?.keyVersion;
}
