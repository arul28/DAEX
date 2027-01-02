import { isConnectionHarness } from "../../../shared/connectionPreferences";
import { decodeMentionConnection, mentionLaunchFields } from "../../../shared/mentionConnection";
import { isFreeModelId } from "../../../shared/freeModels";
import { resolveModelDescriptor, resolveProviderGroupForModel } from "../../../shared/modelRegistry";
import { decodeConnectionRoute, isConnectionRoute } from "../../../shared/connectionRoute";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import {
  assertConnectionApplied, connectionProblem, connectionStartModel, grokAccountConnection, movedConnectionProblem, nativeKeyConnection, openCodeConnectionModel, openCodePayerFields, payerCreateFields,
  parseDraftConnection, parseLaunchConnection, readConnectionId, type DraftConnection, type DraftPayer, type GrokNativeAccountConnection, type GrokNativeKeyConnection, type LaunchConnection,
} from "../../lib/connectionLaunch";
import type { CloudKeyStatus } from "../../lib/readCloudKeys";
import type { HomePromptLaunch } from "../../lib/homePromptHandoff";
import type { ModelPickerConnections } from "../shared/ModelPicker/pickerConnections";
import type { ModelPickerSelection } from "../shared/ModelPicker/ModelPickerContent";

export type WorkDraftPayer = DraftPayer & {
  /** The model before applying a Settings default that supplies its own model. */
  baseModelId?: string;
  /** Keep a Home preview fixed through the handoff, even if Settings refreshes. */
  homeDefault?: true | "automaticKey";
  invalid?: true;
  /** Last-known normalized email for a person-picked machine-local account, for cross-machine rematching. */
  accountEmail?: string;
};

function normalizeAccountEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return trimmed.includes("@") && !/\s/.test(trimmed) ? trimmed : null;
}

/** True when `connection` is a machine-local `account:<id>` (not own sign-ins like `account:google` or `account:<harness>`). */
export function isMachineLocalAccountConnection(connection: LaunchConnection | null | undefined): boolean {
  if (!connection || !connection.id.startsWith("account:")) return false;
  return connection.id !== "account:google"
    && connection.id !== "account:github"
    && connection.id !== `account:${connection.harness}`;
}

/** Look up the normalized email for an account connection in a machine's picker view. */
export function findAccountEmailInPicker(
  picker: ModelPickerConnections | null | undefined,
  connection: LaunchConnection | null | undefined,
): string | null {
  if (!picker || !connection || !connection.id.startsWith("account:")) return null;
  for (const source of picker.harnesses[connection.harness]?.sources ?? []) {
    if (source.id !== connection.source) continue;
    const entry = source.connections.find((row) => row.id === connection.id);
    if (!entry) continue;
    return normalizeAccountEmail(entry.label) ?? normalizeAccountEmail(entry.detail);
  }
  return null;
}

/**
 * Active connection to feed into `useLaunchConnections` for `machineKey`.
 * Never feed Computer A's machine-local `account:<id>` into Computer B's picker
 * (which would synthesize a bogus "Removed account" row on Computer B).
 */
export function pickerActiveConnectionForMachine(
  payer: WorkDraftPayer,
  machineKey: string | null,
): LaunchConnection | null {
  const chosen = payer.chosen;
  const connection = chosen?.connection ?? null;
  if (!connection) return null;
  if (
    isMachineLocalAccountConnection(connection)
    && chosen?.machineKey
    && machineKey
    && chosen.machineKey !== machineKey
  ) {
    return null;
  }
  return connection;
}

/**
 * Reconcile a person-picked machine-local `account:<id>` after a draft switches
 * destination computers (`chosen.machineKey !== picker.machineKey`).
 *
 * - Never touches `key:*` or `api:*` (so moving a local API key to DAEX Cloud
 *   remains blocked until explicit Cloud billing consent).
 * - Never touches Home handoff previews (`payer.homeDefault`).
 * - Waits until the new computer's picker settles (`!loading && !error &&
 *   machineRead.status !== "pending"`).
 * - Rematches to a valid, signed-in, unblocked account with the same email on
 *   the new computer when available; otherwise clears to `EMPTY_PAYER` so the
 *   new computer's own default or sign-in applies cleanly instead of sticking
 *   on "Removed account".
 */
export type DraftAccountEmailEntry = {
  machineKey: string | null;
  connectionId: string;
  email: string;
};

export function reconcileDraftPayerForMachine(
  payer: WorkDraftPayer,
  picker: ModelPickerConnections | null | undefined,
  options?: { previousEmail?: string | null; previousEmailEntry?: DraftAccountEmailEntry | null },
): WorkDraftPayer | null {
  const chosen = payer.chosen;
  const connection = chosen?.connection;
  if (!chosen || chosen.by !== "person" || payer.homeDefault || !connection) return null;
  if (!isMachineLocalAccountConnection(connection)) return null;
  if (!picker || !picker.machineKey || !chosen.machineKey || chosen.machineKey === picker.machineKey) return null;
  if (picker.loading || picker.error || picker.machineRead?.status === "pending") return null;

  const view = picker.harnesses[connection.harness];
  const source = view?.sources.find((entry) => entry.id === connection.source);
  const validAccounts = source?.connections.filter((entry) =>
    entry.kind === "account"
    && !entry.blocked
    && !entry.needsSignIn
    && !entry.disabledForNewChats,
  ) ?? [];

  const entryEmail = options?.previousEmailEntry
    && options.previousEmailEntry.connectionId === connection.id
    && (options.previousEmailEntry.machineKey ?? null) === (chosen.machineKey ?? null)
    ? options.previousEmailEntry.email
    : null;
  const targetEmail = normalizeAccountEmail(payer.accountEmail)
    ?? normalizeAccountEmail(entryEmail)
    ?? normalizeAccountEmail(options?.previousEmail);
  if (targetEmail) {
    const emailMatch = validAccounts.find((entry) =>
      normalizeAccountEmail(entry.label) === targetEmail
      || normalizeAccountEmail(entry.detail) === targetEmail,
    );
    if (emailMatch) {
      return {
        ...payerForChoice({
          connection: { harness: connection.harness, source: emailMatch.source, id: emailMatch.id },
          machineKey: picker.machineKey,
          by: "person",
        }),
        accountEmail: targetEmail,
      };
    }
  }

  const preferredAccount = (() => {
    const preferredId = view?.preferred?.[connection.source]?.id;
    return (preferredId ? validAccounts.find((entry) => entry.id === preferredId) : undefined)
      ?? validAccounts.find((entry) => entry.isDefaultAccount)
      ?? validAccounts[0]
      ?? null;
  })();

  // Never silently downgrade a user's chosen subscription account onto an
  // automatic or default-pinned paid API key (especially on DAEX Cloud).
  const isCloud = picker.machineKey === DAEX_CLOUD_WHERE_KEY;
  const defaultId = view?.defaultSelection?.id;
  const defaultIsPaidKey = Boolean(defaultId && !defaultId.startsWith("account:"));
  if (isCloud || defaultIsPaidKey) {
    if (!preferredAccount) return null;
    const matchedEmail = normalizeAccountEmail(preferredAccount.label)
      ?? normalizeAccountEmail(preferredAccount.detail);
    return {
      ...payerForChoice({
        connection: { harness: connection.harness, source: preferredAccount.source, id: preferredAccount.id },
        machineKey: picker.machineKey,
        by: "person",
      }),
      ...(matchedEmail ? { accountEmail: matchedEmail } : {}),
    };
  }

  return EMPTY_PAYER;
}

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

export function pickedPayer(
  options: Pick<ModelPickerSelection, "connection" | "grokConnection" | "credentialId" | "presetId"> | undefined,
  machineKey: string | null,
  picker?: ModelPickerConnections | null,
): WorkDraftPayer {
  const { connection, grokConnection, credentialId, presetId } = options ?? {};
  if (grokConnection) {
    if (connection || presetId) return INVALID_PAYER;
    if (grokConnection.id === "account:grok") {
      if (credentialId) return INVALID_PAYER;
      return { brain: {}, grokAccount: true, grokMachineKey: machineKey };
    }
    if (grokConnection.id === "key:xai:default") {
      if (!grokConnection.keyVersion) return INVALID_PAYER;
      if (credentialId && credentialId !== "default") return INVALID_PAYER;
      if (machineKey === DAEX_CLOUD_WHERE_KEY) {
        return {
          brain: { credentialId: "default" },
          cloudKey: { provider: "grok", version: grokConnection.keyVersion },
          grokMachineKey: DAEX_CLOUD_WHERE_KEY,
        };
      }
      return {
        brain: { credentialId: "default", connectionKeyVersion: grokConnection.keyVersion },
        grokMachineKey: machineKey,
      };
    }
    return INVALID_PAYER;
  }
  if (connection) {
    const payer = restoredPayer({ connection, by: "person", machineKey, ...(presetId ? { presetId } : {}) });
    if (credentialId && credentialId !== (payer.cloudKey ? "default" : payer.brain.credentialId)) return INVALID_PAYER;
    const accountEmail = findAccountEmailInPicker(picker, connection);
    return accountEmail ? { ...payer, accountEmail } : payer;
  }
  if (isConnectionRoute(presetId) || (credentialId && presetId)) return INVALID_PAYER;
  if (presetId) return { brain: { presetId } };
  return credentialId ? { brain: { credentialId } } : EMPTY_PAYER;
}

export type CloudGrokDraftResolution =
  | { kind: "ready"; payer: WorkDraftPayer }
  | { kind: "blocked"; reason: string };

/**
 * Resolve the effective payer for a DAEX Cloud Grok Build Chat draft or
 * parallel slot without forcing `grokAccount: true` while Cloud key lookup is
 * unsettled or silently overriding an automatic Cloud xAI key.
 */
export function resolveCloudGrokDraftPayer(args: {
  payer: WorkDraftPayer;
  modelId: string;
  keyStatus: CloudKeyStatus;
  keyVersion?: string;
  seenAutoKeyVersion?: string | null;
  parallel?: boolean;
}): CloudGrokDraftResolution {
  const { payer, modelId, keyStatus, keyVersion, seenAutoKeyVersion, parallel = false } = args;
  if (payer.invalid) {
    return { kind: "blocked", reason: CHOOSE_AGAIN };
  }
  // Explicit Grok Build subscription is always preserved, even when Cloud key lookup fails.
  if (payer.grokAccount === true) {
    if (payer.grokMachineKey !== undefined && payer.grokMachineKey !== DAEX_CLOUD_WHERE_KEY) {
      return { kind: "blocked", reason: "The destination changed. Choose Grok Build or your xAI API key again in the model picker." };
    }
    if (payer.cloudKey || payer.automaticCloudKey || payer.brain.presetId || payer.brain.credentialId || payer.chosen) {
      return { kind: "blocked", reason: CHOOSE_AGAIN };
    }
    return { kind: "ready", payer: { brain: {}, grokAccount: true, grokMachineKey: DAEX_CLOUD_WHERE_KEY } };
  }
  if (payer.chosen || payer.brain.presetId || isFreeModelId(modelId)) {
    return { kind: "ready", payer };
  }
  if (payer.cloudKey) {
    if (payer.cloudKey.provider !== "grok" || (payer.grokMachineKey !== undefined && payer.grokMachineKey !== DAEX_CLOUD_WHERE_KEY)) {
      return { kind: "blocked", reason: "The destination changed. Choose Grok Build or your xAI API key again in the model picker." };
    }
    if (keyStatus === "loading") return { kind: "blocked", reason: "Checking the xAI API key…" };
    if (keyStatus === "rejected") {
      return { kind: "blocked", reason: "xAI rejected the saved API key. Test or replace it in Settings, or switch to Grok Build sign-in." };
    }
    if ((keyStatus !== "saved" && keyStatus !== "manual") || !keyVersion) {
      return { kind: "blocked", reason: "The xAI API key is no longer available on DAEX Cloud. Check it in Settings or switch to Grok Build sign-in." };
    }
    if (payer.cloudKey.version !== keyVersion) {
      return { kind: "blocked", reason: "The xAI API key changed after you chose it. Choose it again in the model picker." };
    }
    return { kind: "ready", payer };
  }
  if (payer.automaticCloudKey) {
    if (payer.automaticCloudKey.provider !== "grok" || (payer.grokMachineKey !== undefined && payer.grokMachineKey !== DAEX_CLOUD_WHERE_KEY)) {
      return { kind: "blocked", reason: "The destination changed. Choose Grok Build or your xAI API key again in the model picker." };
    }
    if (parallel) {
      return { kind: "blocked", reason: "Choose Grok Build or your xAI API key in the model picker to confirm Cloud billing." };
    }
    if (keyStatus === "loading") return { kind: "blocked", reason: "Checking the xAI API key…" };
    if (keyStatus !== "saved" || keyVersion !== payer.automaticCloudKey.version) {
      return { kind: "blocked", reason: "The Cloud xAI API key changed. Choose Grok Build or your xAI API key again in the model picker." };
    }
    return { kind: "ready", payer };
  }
  if (payer.brain.credentialId) {
    return { kind: "blocked", reason: "The destination changed. Choose Grok Build or your xAI API key again in the model picker." };
  }
  // Unbound Cloud Grok draft or parallel slot: block while key status is unsettled.
  if (keyStatus === "loading") {
    return { kind: "blocked", reason: "Checking the xAI API key…" };
  }
  if (keyStatus === "unknown") {
    return { kind: "blocked", reason: "Couldn’t check your Cloud xAI API key. Retry or choose Grok Build sign-in in the model picker." };
  }
  if (keyStatus === "saved") {
    if (parallel) {
      return { kind: "blocked", reason: "Choose Grok Build or your xAI API key in the model picker to confirm Cloud billing." };
    }
    if (!keyVersion) {
      return { kind: "blocked", reason: "Checking the xAI API key…" };
    }
    if (seenAutoKeyVersion && keyVersion !== seenAutoKeyVersion) {
      return { kind: "blocked", reason: "The Cloud xAI API key changed. Choose Grok Build or your xAI API key again in the model picker." };
    }
    return {
      kind: "ready",
      payer: {
        brain: {},
        automaticCloudKey: { provider: "grok", version: keyVersion },
        grokMachineKey: DAEX_CLOUD_WHERE_KEY,
      },
    };
  }
  if (seenAutoKeyVersion) {
    return { kind: "blocked", reason: "The Cloud xAI API key changed. Choose Grok Build or your xAI API key again in the model picker." };
  }
  return {
    kind: "ready",
    payer: { brain: {}, grokAccount: true, grokMachineKey: DAEX_CLOUD_WHERE_KEY },
  };
}

export type StagedGrokBilling = {
  mode: "account" | "key";
  keyVersion?: string | null;
};

export type StagedGrokPickResolution =
  | { kind: "none" }
  | { kind: "select"; connection: GrokNativeAccountConnection | GrokNativeKeyConnection }
  | { kind: "refuse"; reason: string };

/**
 * Resolve a Grok billing mode staged in the Model Picker while browsing the
 * Grok Build tab from another provider, refusing stale/changed/rejected keys
 * with a visible message and always preserving explicit Grok Build sign-in.
 */
export function resolveStagedGrokModelPick(args: {
  staged: StagedGrokBilling | null;
  keyStatus: "available" | "rejected" | "unavailable";
  keyVersion?: string | null;
}): StagedGrokPickResolution {
  const { staged, keyStatus, keyVersion } = args;
  if (!staged) return { kind: "none" };
  if (staged.mode === "account") {
    return { kind: "select", connection: grokAccountConnection() };
  }
  if (keyStatus === "rejected") {
    return { kind: "refuse", reason: "xAI rejected the saved API key. Test or replace it in Settings, or choose Grok Build." };
  }
  if (keyStatus !== "available" || !keyVersion) {
    return { kind: "refuse", reason: "The xAI API key is no longer available here. Choose Grok Build or check Settings." };
  }
  if (staged.keyVersion && staged.keyVersion !== keyVersion) {
    return { kind: "refuse", reason: "The xAI API key changed after you selected it. Choose xAI API key again or switch to Grok Build." };
  }
  return { kind: "select", connection: nativeKeyConnection("grok", keyVersion) };
}

export type HomeGrokChoice = {
  /** Destination + project + machine scope key; never transfers across changes. */
  scopeKey: string;
  machineKey: string;
  projectId: string;
  isCloud: boolean;
  mode: "account" | "key";
  /** Reviewed xAI API key revision when `mode === "key"`. */
  keyVersion?: string;
};

export type HomeGrokKeyInfo = {
  status: "available" | "rejected" | "unavailable";
  version: string | null;
  tail: string | null;
};

export type HomeGrokBillingResolution = {
  /** Scoped explicit choice that still matches the active destination and provider. */
  activeChoice: HomeGrokChoice | null;
  /** Effective billing mode shown pre-send (on the trigger and in the picker). */
  effectiveMode: "account" | "key";
  /** Blocking error shown above Home composer when an explicit key choice is stale/rejected/unavailable. */
  problem: string | null;
  /** Whether the Grok Build billing switcher should be rendered in Home's model picker. */
  showControl: boolean;
};

/**
 * Visible payer suffix shown on the ModelPicker trigger for Grok Build.
 * Shared by ModelPicker and Home submit so any target displaying "Grok Build"
 * pins that payer through handoff instead of falling back to an xAI API key.
 */
export function grokBillingTriggerLabel(
  grokBilling: {
    active: "account" | "key";
    keyStatus: "available" | "rejected" | "unavailable";
    appliesImmediately?: boolean;
  } | null | undefined,
): string | null {
  if (!grokBilling || grokBilling.appliesImmediately === false) return null;
  if (grokBilling.active === "key") {
    return grokBilling.keyStatus === "rejected" ? "xAI API key · Rejected" : "xAI API key";
  }
  if (grokBilling.keyStatus === "rejected") return "Grok Build · Key rejected";
  if (grokBilling.keyStatus === "available") return "Grok Build";
  return null;
}

/**
 * Assemble the submitted model id and Grok billing launch fields for a Home
 * handoff into Work. Pins explicit Grok choices, displayed "Grok Build"
 * sign-in payers on any machine target, and automatic Cloud xAI keys without
 * emitting mismatched fields when the model changed or another route overrides.
 * Leaves signed-out local/remote fallback untouched when no payer was shown.
 */
export function buildHomeGrokSubmitLaunch(args: {
  submittedModelId: string | null;
  effectiveModelId: string;
  baseModelId: string;
  provider: string;
  personal: boolean;
  isCloudTarget: boolean;
  machineKey: string | null;
  hasExplicitOtherRoute: boolean;
  homeGrokBilling: HomeGrokBillingResolution;
  grokKeyStatus: HomeGrokKeyInfo["status"];
  automaticCloudKey?: { provider: "grok"; version: string } | null;
}): {
  modelId: string | null;
  fields: Partial<Pick<
    HomePromptLaunch,
    "connectionMachineKey" | "connectionDefaultModelId" | "connectionAutomaticKey"
    | "grokAutomaticCloudKeyVersion" | "grokKeyVersion" | "grokAccount" | "credentialId"
  >>;
} {
  const {
    submittedModelId, effectiveModelId, baseModelId, provider, personal,
    isCloudTarget, machineKey, hasExplicitOtherRoute, homeGrokBilling,
    grokKeyStatus, automaticCloudKey,
  } = args;
  const unchanged = { modelId: submittedModelId, fields: {} };
  if (personal || provider !== "grok" || hasExplicitOtherRoute || !effectiveModelId || isFreeModelId(effectiveModelId)) {
    return unchanged;
  }
  // Never attach Grok billing fields when submit already resolved a different model.
  const modelChanged = submittedModelId != null && submittedModelId !== effectiveModelId;
  if (modelChanged) return unchanged;

  const activeChoice = homeGrokBilling.activeChoice;
  if (activeChoice) {
    const modelId = submittedModelId ?? effectiveModelId;
    if (activeChoice.mode === "key" && activeChoice.keyVersion) {
      return {
        modelId,
        fields: {
          connectionMachineKey: activeChoice.machineKey,
          credentialId: "default",
          grokKeyVersion: activeChoice.keyVersion,
        },
      };
    }
    return {
      modelId,
      fields: {
        connectionMachineKey: activeChoice.machineKey,
        grokAccount: true,
      },
    };
  }

  if (automaticCloudKey?.provider === "grok" && automaticCloudKey.version) {
    if (!isCloudTarget || baseModelId !== effectiveModelId) return unchanged;
    return {
      modelId: submittedModelId ?? effectiveModelId,
      fields: {
        connectionAutomaticKey: true,
        connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
        connectionDefaultModelId: baseModelId,
        grokAutomaticCloudKeyVersion: automaticCloudKey.version,
      },
    };
  }

  const displayedPayer = homeGrokBilling.showControl
    ? grokBillingTriggerLabel({
      active: homeGrokBilling.effectiveMode,
      keyStatus: grokKeyStatus,
      appliesImmediately: true,
    })
    : null;
  if (displayedPayer && homeGrokBilling.effectiveMode === "account" && machineKey) {
    return {
      modelId: submittedModelId ?? effectiveModelId,
      fields: {
        connectionMachineKey: machineKey,
        grokAccount: true,
      },
    };
  }

  if (isCloudTarget && submittedModelId === effectiveModelId) {
    return {
      modelId: submittedModelId,
      fields: {
        connectionMachineKey: DAEX_CLOUD_WHERE_KEY,
        grokAccount: true,
      },
    };
  }

  return unchanged;
}

/**
 * Resolve Home's Grok Build billing state across DAEX Cloud and personal
 * computers. Keeps explicit choices strictly scoped to project + destination +
 * machine + Grok provider, and refuses stale/rotated/rejected keys without
 * silently rerouting to sign-in or a newer key revision.
 */
export function resolveHomeGrokBilling(args: {
  enabled: boolean;
  personal: boolean;
  isCloudTarget: boolean;
  machineKey: string | null;
  scopeKey: string;
  provider: string;
  modelId: string;
  hasExplicitOtherRoute: boolean;
  choice: HomeGrokChoice | null;
  grokKey: HomeGrokKeyInfo;
  cloudKeyStatus?: CloudKeyStatus;
  reading: boolean;
}): HomeGrokBillingResolution {
  const {
    enabled, personal, isCloudTarget, machineKey, scopeKey, provider, modelId,
    hasExplicitOtherRoute, choice, grokKey, cloudKeyStatus, reading,
  } = args;
  const eligibleGrok = enabled && !personal && Boolean(machineKey)
    && provider === "grok" && !hasExplicitOtherRoute && !isFreeModelId(modelId);
  const activeChoice = eligibleGrok && choice && choice.scopeKey === scopeKey && choice.machineKey === machineKey
    ? choice
    : null;
  const cloudKeyUnsettledOrRejected = isCloudTarget
    && (cloudKeyStatus === "rejected" || cloudKeyStatus === "unknown");
  const showControl = Boolean(enabled && !personal && machineKey)
    && (grokKey.status !== "unavailable" || cloudKeyUnsettledOrRejected || activeChoice !== null);

  const effectiveMode: "account" | "key" = provider !== "grok"
    ? (isCloudTarget && cloudKeyStatus === "saved" ? "key" : "account")
    : activeChoice?.mode === "key"
      ? "key"
      : activeChoice?.mode === "account"
        ? "account"
        : (isCloudTarget && cloudKeyStatus === "saved" ? "key" : "account");

  if (!activeChoice || activeChoice.mode === "account") {
    return { activeChoice, effectiveMode, problem: null, showControl };
  }

  // Explicit xAI API key choice: validate reviewed revision without silent fallback.
  if (activeChoice.isCloud !== isCloudTarget || activeChoice.machineKey !== machineKey) {
    return {
      activeChoice,
      effectiveMode,
      problem: "The destination changed. Choose Grok Build or your xAI API key again in the model picker.",
      showControl,
    };
  }
  if ((isCloudTarget && cloudKeyStatus === "loading") || reading) {
    return { activeChoice, effectiveMode, problem: "Checking the xAI API key…", showControl };
  }
  if (grokKey.status === "rejected" || (isCloudTarget && cloudKeyStatus === "rejected")) {
    return {
      activeChoice,
      effectiveMode,
      problem: "xAI rejected the saved API key. Test or replace it in Settings, or switch to Grok Build sign-in.",
      showControl,
    };
  }
  if (grokKey.status !== "available" || !grokKey.version) {
    return {
      activeChoice,
      effectiveMode,
      problem: isCloudTarget
        ? "The xAI API key is no longer available on DAEX Cloud. Check it in Settings or switch to Grok Build sign-in."
        : "The xAI API key is no longer available on this computer. Check it in Settings or switch to Grok Build sign-in.",
      showControl,
    };
  }
  if (!activeChoice.keyVersion || activeChoice.keyVersion !== grokKey.version) {
    return {
      activeChoice,
      effectiveMode,
      problem: "The xAI API key changed after you chose it. Choose it again in the model picker.",
      showControl,
    };
  }
  return { activeChoice, effectiveMode, problem: null, showControl };
}

/**
 * Validate a staged Grok Build billing connection picked from Home's model
 * picker (e.g. when browsing Grok Build from another provider tab).
 */
export function applyHomeGrokModelPick(args: {
  connection: GrokNativeAccountConnection | GrokNativeKeyConnection;
  nextProvider: string | null;
  machineKey: string | null;
  selectedId: string | null;
  personal: boolean;
  isCloudTarget: boolean;
  scopeKey: string;
  grokKey: HomeGrokKeyInfo;
}): { ok: true; choice: HomeGrokChoice } | { ok: false; reason: string } {
  const { connection, nextProvider, machineKey, selectedId, personal, isCloudTarget, scopeKey, grokKey } = args;
  if (nextProvider !== "grok" || personal || !machineKey || !selectedId) {
    return { ok: false, reason: "Choose a destination computer before selecting Grok Build billing." };
  }
  if (connection.id === "account:grok") {
    return {
      ok: true,
      choice: { scopeKey, machineKey, projectId: selectedId, isCloud: isCloudTarget, mode: "account" },
    };
  }
  const check = resolveStagedGrokModelPick({
    staged: { mode: "key", keyVersion: connection.keyVersion },
    keyStatus: grokKey.status,
    keyVersion: grokKey.version,
  });
  if (check.kind === "refuse") {
    return { ok: false, reason: check.reason };
  }
  if (check.kind !== "select" || check.connection.id !== "key:xai:default" || !check.connection.keyVersion) {
    return { ok: false, reason: "Choose Grok Build or your xAI API key again in the model picker." };
  }
  return {
    ok: true,
    choice: {
      scopeKey,
      machineKey,
      projectId: selectedId,
      isCloud: isCloudTarget,
      mode: "key",
      keyVersion: check.connection.keyVersion,
    },
  };
}

/**
 * Keep an explicit Grok Build draft billing choice only when switching between
 * Grok models on the same destination. Never carry a Claude/Codex/Antigravity
 * native payer (whose `brain.credentialId` can also be `"default"`) into Grok,
 * and never carry a Grok payer into another provider.
 */
export function preserveGrokDraftPayer(
  current: WorkDraftPayer,
  currentProvider: string,
  nextProvider: string,
  machineKey: string | null,
): WorkDraftPayer | null {
  if (nextProvider !== "grok") return null;
  if (current.chosen || current.google || current.invalid || current.brain.presetId) return null;
  if (current.grokMachineKey !== undefined && current.grokMachineKey !== machineKey) return null;
  if (current.grokAccount === true || current.cloudKey?.provider === "grok") return current;
  if (currentProvider === "grok" && current.brain.credentialId === "default") return current;
  return null;
}

/**
 * Drop draft billing state that belongs to another destination or provider
 * (for example after switching Cloud/local targets or switching between Grok
 * Build and Claude/Codex/Antigravity outside the model picker).
 */
export function clearIncompatibleDraftPayer(
  current: WorkDraftPayer,
  provider: string,
  cloudTarget: boolean,
  machineKey: string | null,
): WorkDraftPayer {
  if (current.cloudKey?.provider === "grok" && !cloudTarget) return EMPTY_PAYER;
  if (current.automaticCloudKey?.provider === "grok" && !cloudTarget) return EMPTY_PAYER;
  if (current.grokMachineKey !== undefined && current.grokMachineKey !== machineKey) return EMPTY_PAYER;
  if (provider !== "grok" && (
    current.grokAccount
    || current.grokMachineKey !== undefined
    || current.cloudKey?.provider === "grok"
    || current.automaticCloudKey?.provider === "grok"
  )) {
    return EMPTY_PAYER;
  }
  if (provider === "grok" && (
    current.chosen
    || current.google
    || (current.cloudKey && current.cloudKey.provider !== "grok")
    || (current.automaticCloudKey && current.automaticCloudKey.provider !== "grok")
  )) {
    return EMPTY_PAYER;
  }
  return current;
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
  if (!connection) {
    if (payer.grokAccount) {
      return provider === "grok" && !payer.cloudKey && !brain.presetId && !brain.credentialId;
    }
    if (payer.cloudKey) {
      return payer.cloudKey.provider === provider && Boolean(payer.cloudKey.version) && !brain.presetId
        && (!brain.credentialId || brain.credentialId === "default");
    }
    return !isConnectionRoute(brain.presetId) && Boolean(brain.presetId || !openCodeConnectionModel(modelId));
  }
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
  if (!chosen || !connection) {
    if (payer.grokMachineKey !== undefined && picker?.machineKey && payer.grokMachineKey !== picker.machineKey) {
      return "The destination changed. Choose Grok Build or your xAI API key again in the model picker.";
    }
    if ((payer.automaticCloudKey || payer.cloudKey) && picker?.machineKey && picker.machineKey !== DAEX_CLOUD_WHERE_KEY) {
      return "The destination changed. Choose the account or key again in the model picker.";
    }
    return null;
  }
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
  launch: Pick<HomePromptLaunch, "connection" | "connectionMachineKey" | "connectionDefaultModelId" | "connectionAutomaticKey" | "grokAutomaticCloudKeyVersion" | "grokKeyVersion" | "grokAccount" | "presetId" | "credentialId">,
  modelId: string | null | undefined, picker: ModelPickerConnections | undefined, reading: boolean,
): { payer: WorkDraftPayer; problem: string | null } {
  const { connection, connectionMachineKey, connectionDefaultModelId, grokAutomaticCloudKeyVersion, grokKeyVersion, grokAccount } = launch;
  const stop = (problem: string) => ({ payer: INVALID_PAYER, problem });
  if (!modelId || !connectionMachineKey) return stop(CHOOSE_AGAIN);
  if (!picker?.machineKey) return stop("Work couldn’t verify this computer. Check the destination before sending.");
  if (connectionMachineKey !== picker.machineKey) {
    return stop("The destination changed. Choose the account or key and model again here.");
  }
  if (!connection) {
    const modelDescriptor = resolveModelDescriptor(modelId);
    const isGrokModel = modelDescriptor ? resolveProviderGroupForModel(modelDescriptor) === "grok" : /^xai\//i.test(modelId);
    if (grokAccount === true) {
      if (!isGrokModel || isFreeModelId(modelId)
        || launch.credentialId || launch.presetId || grokAutomaticCloudKeyVersion !== undefined
        || grokKeyVersion !== undefined || launch.connectionAutomaticKey !== undefined || connectionDefaultModelId !== undefined) {
        return stop(CHOOSE_AGAIN);
      }
      const payer: WorkDraftPayer = {
        brain: {},
        grokAccount: true,
        grokMachineKey: connectionMachineKey,
      };
      const problem = picker.error ? picker.error : picker.loading || reading ? "Checking accounts and keys…" : null;
      return { payer, problem };
    }
    if (grokKeyVersion !== undefined) {
      if (!isGrokModel || isFreeModelId(modelId) || typeof grokKeyVersion !== "string" || !grokKeyVersion
        || launch.credentialId !== "default" || launch.presetId
        || grokAutomaticCloudKeyVersion !== undefined || launch.connectionAutomaticKey !== undefined
        || connectionDefaultModelId !== undefined) {
        return stop(CHOOSE_AGAIN);
      }
      const payer: WorkDraftPayer = connectionMachineKey === DAEX_CLOUD_WHERE_KEY
        ? {
          brain: { credentialId: "default" },
          cloudKey: { provider: "grok", version: grokKeyVersion },
          grokMachineKey: DAEX_CLOUD_WHERE_KEY,
        }
        : {
          brain: { credentialId: "default", connectionKeyVersion: grokKeyVersion },
          grokMachineKey: connectionMachineKey,
        };
      const problem = picker.error ? picker.error : picker.loading || reading ? "Checking accounts and keys…" : null;
      return { payer, problem };
    }
    if (!isGrokModel || launch.connectionAutomaticKey !== true || !grokAutomaticCloudKeyVersion
      || connectionMachineKey !== DAEX_CLOUD_WHERE_KEY || connectionDefaultModelId !== modelId
      || isFreeModelId(modelId) || launch.credentialId || launch.presetId) {
      return stop(CHOOSE_AGAIN);
    }
    const payer: WorkDraftPayer = {
      brain: {},
      automaticCloudKey: { provider: "grok", version: grokAutomaticCloudKeyVersion },
      grokMachineKey: DAEX_CLOUD_WHERE_KEY,
      baseModelId: modelId,
      homeDefault: "automaticKey",
    };
    const problem = picker.error ? picker.error : picker.loading || reading ? "Checking accounts and keys…" : null;
    return { payer, problem };
  }
  if (grokAccount !== undefined || grokKeyVersion !== undefined) return stop(CHOOSE_AGAIN);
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

export function assertWorkChatPayer(
  payer: DraftPayer,
  modelId: string,
  created: Parameters<typeof assertConnectionApplied>[1],
  expectedProvider?: string,
) {
  const connection = payer.chosen?.connection;
  if (!connection) {
    const isGrok = expectedProvider === "grok"
      || payer.grokAccount === true
      || payer.cloudKey?.provider === "grok"
      || payer.automaticCloudKey?.provider === "grok"
      || payer.grokMachineKey !== undefined
      || created?.provider === "grok";
    if (!isGrok) return;
    if (payer.grokAccount === true) {
      assertConnectionApplied({ connection: grokAccountConnection() }, created, "grok");
      return;
    }
    if (payer.cloudKey?.provider === "grok") {
      assertConnectionApplied({ connection: nativeKeyConnection("grok", payer.cloudKey.version) }, created, "grok");
      return;
    }
    if (payer.automaticCloudKey?.provider === "grok") {
      assertConnectionApplied({ connection: nativeKeyConnection("grok", payer.automaticCloudKey.version) }, created, "grok");
      return;
    }
    if (!payer.brain.presetId && payer.brain.credentialId === "default") {
      assertConnectionApplied({ connection: nativeKeyConnection("grok", payer.brain.connectionKeyVersion) }, created, "grok");
    }
    return;
  }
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
