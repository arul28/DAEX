import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import React, { useCallback, useEffect, useMemo } from "react";
import { ChatCircleDots, Terminal } from "@phosphor-icons/react";
import type { AgentChatPermissionMode, OpenProjectBinding } from "../../../shared/types";
import { isConnectionHarness, type ConnectionHarness } from "../../../shared/connectionPreferences";
import { isConnectionRoute } from "../../../shared/connectionRoute";
import { openCodeConsoleModelSource } from "../../../shared/apiConnections";
import { isFreeModelId } from "../../../shared/freeModels";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { useLaunchConnections } from "../../hooks/useLaunchConnections";
import { useAccountScope } from "../../state/accountScopedStorage";
import { useThisMachineKeyRead } from "../../state/accountProjectListStore";
import { isAdeCloudComputer, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useRemoteTargetMachineKey } from "../../state/projectMachines";
import { isWebClientMode } from "../../lib/webClientMode";
import { ACCOUNT_MACHINE_TARGET_PREFIX } from "../app/projectTabGrouping";
import { useCloudLaunchKeys } from "../../hooks/useCloudLaunchKeys";
import {
  EMPTY_PAYER,
  pickedPayer,
  pickerActiveConnectionForMachine,
  reconcileDraftPayerForMachine,
  workDraftDefault,
  workPayerProblem,
  type WorkDraftPayer,
} from "../chat/workDraftConnections";
import type { ModelPickerConnections } from "./ModelPicker/pickerConnections";
import { batchLaunchSupportsFastMode, issueConnectionProblem, type BatchLaunchSessionType } from "../../lib/linearBatchLaunch";
import type { NativeControlState } from "../../lib/draftLaunchJobs";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import {
  applyClaudePermissionSelection,
  applyCodexPresetToControls,
  codexPresetFromControls,
  openCodeModeForProvider,
  devinModeFromControls,
  openCodePermissionModeForDevin,
  openCodePermissionModeForPi,
  piPermissionModeFromControls,
  readUnifiedPermissionFromNativeControls,
  claudeSelectionMode,
} from "../../lib/nativeLaunchControls";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "./ModelPicker/ReasoningEffortPicker";
import { resolveModelDescriptorWithRuntimeCatalog } from "./ModelPicker/modelCatalog";
import { getModelById, resolveProviderGroupForModel } from "../../../shared/modelRegistry";
import { cn } from "../ui/cn";
import { PermissionModePicker, type PermissionModePickerOption } from "./PermissionModePicker";
import {
  CLAUDE_MODE_OPTIONS,
  CODEX_PERMISSION_OPTIONS,
  COPILOT_PERMISSION_OPTIONS,
  DEVIN_CHAT_PERMISSION_OPTIONS,
  DEVIN_CLI_PERMISSION_OPTIONS,
  DROID_PERMISSION_OPTIONS,
  MUSE_PERMISSION_OPTIONS,
  openCodePermissionOptionsFor,
  PI_CLI_PERMISSION_OPTIONS,
  PI_PERMISSION_OPTIONS,
  type CodexPermissionPreset,
} from "./permissionModePickerOptions";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import { useRootAppStore } from "../../state/appStore";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";

const COMPOSER_TOOLBAR_PICKER_TRIGGER = "max-w-[min(9.5rem,34vw)] shrink min-w-0";
const COMPOSER_MODEL_TRIGGER = "max-w-[min(9.5rem,34vw)] shrink min-w-[4.5rem]";

function SessionTypeToggle({
  value,
  onChange,
  disabled = false,
}: {
  value: BatchLaunchSessionType;
  onChange: (next: BatchLaunchSessionType) => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Session type"
      className="inline-flex h-6 shrink-0 items-center rounded-md border border-fg/[0.08] bg-fg/[0.02] p-0.5"
    >
      {([
        { key: "chat", label: "Chat", Icon: ChatCircleDots },
        { key: "cli", label: "CLI", Icon: Terminal },
      ] as const).map(({ key, label, Icon }) => {
        const active = value === key;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            title={key === "chat" ? "In-app chat agent" : "Terminal CLI agent"}
            onClick={() => onChange(key)}
            className={cn(
              "inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium leading-none transition-colors",
              active ? "bg-fg/[0.1] text-fg" : "text-muted-fg/60 hover:text-fg/85",
              disabled && "cursor-not-allowed opacity-45",
            )}
          >
            <Icon size={11} weight={active ? "fill" : "regular"} />
            {label}
          </button>
        );
      })}
    </div>
  );
}

// Muse's plan mode is a chat interaction mode the launch does not carry, so the
// launch offers its approval modes only.
const MUSE_LAUNCH_OPTIONS = MUSE_PERMISSION_OPTIONS.filter(
  (option): option is PermissionModePickerOption<NativeControlState["musePermissionMode"]> => option.value !== "plan",
);

// A launched Devin terminal takes its mode from the generic word, which has
// no Ask (Ask reads as Plan), so the launch offers the terminal modes it can start.
const DEVIN_CLI_LAUNCH_OPTIONS = DEVIN_CLI_PERMISSION_OPTIONS.filter((option) => option.value !== "ask");

/**
 * The permission pill for a launch: the same `PermissionModePicker`, options and
 * look as the chat composer, writing into the launch's native controls.
 */
function LaunchNativePermissionControls({
  modelId,
  harness,
  cloudCliHandoff,
  nativeControls,
  onNativeControlsChange,
  sessionType = "chat",
  disabled = false,
}: {
  modelId: string;
  harness?: ConnectionHarness;
  cloudCliHandoff: boolean;
  nativeControls: NativeControlState;
  onNativeControlsChange: (next: NativeControlState) => void;
  sessionType?: BatchLaunchSessionType;
  disabled?: boolean;
}) {
  if (cloudCliHandoff && !modelId) return null;
  const descriptor = harness ? undefined : resolveModelDescriptorWithRuntimeCatalog(modelId) ?? getModelById(modelId);
  const provider = harness ?? (descriptor ? resolveProviderGroupForModel(descriptor) : "opencode");

  if (provider === "claude") {
    return (
      <PermissionModePicker
        ariaLabel="Claude permission mode"
        selectedValue={claudeSelectionMode(nativeControls)}
        options={CLAUDE_MODE_OPTIONS}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange(applyClaudePermissionSelection(mode, nativeControls))}
      />
    );
  }

  if (provider === "codex") {
    const preset = codexPresetFromControls(nativeControls);
    const options: Array<PermissionModePickerOption<CodexPermissionPreset>> = cloudCliHandoff
      ? CODEX_PERMISSION_OPTIONS.filter(option => option.value === "plan" || option.value === "full-auto")
      : preset === "custom"
        ? [
          ...CODEX_PERMISSION_OPTIONS,
          { value: "custom", label: "Custom", detail: "Custom Codex approval/sandbox combination.", tone: "slate", icon: "config" },
        ]
        : CODEX_PERMISSION_OPTIONS;
    return (
      <PermissionModePicker
        ariaLabel="Codex permission mode"
        selectedValue={preset}
        options={options}
        disabled={disabled}
        onSelect={(next) => {
          if (next === "custom") return;
          onNativeControlsChange(applyCodexPresetToControls(next, nativeControls));
        }}
      />
    );
  }

  if (provider === "droid") {
    return (
      <PermissionModePicker
        ariaLabel="Droid autonomy mode"
        selectedValue={nativeControls.droidPermissionMode}
        options={DROID_PERMISSION_OPTIONS}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange({ ...nativeControls, droidPermissionMode: mode })}
      />
    );
  }

  if (provider === "muse") {
    return (
      <PermissionModePicker
        ariaLabel="Muse approval mode"
        selectedValue={nativeControls.musePermissionMode}
        options={MUSE_LAUNCH_OPTIONS}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange({ ...nativeControls, musePermissionMode: mode })}
      />
    );
  }

  if (provider === "copilot") {
    return (
      <PermissionModePicker
        ariaLabel="Copilot permission mode"
        selectedValue={nativeControls.copilotPermissionMode ?? "ask"}
        options={COPILOT_PERMISSION_OPTIONS}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange({ ...nativeControls, copilotPermissionMode: mode })}
      />
    );
  }

  if (provider === "devin") {
    const surface = sessionType === "cli" ? "cli" : "chat";
    const options = surface === "cli" ? DEVIN_CLI_LAUNCH_OPTIONS : DEVIN_CHAT_PERMISSION_OPTIONS;
    const current = devinModeFromControls(nativeControls, surface);
    return (
      <PermissionModePicker
        ariaLabel="Devin mode"
        selectedValue={options.some((option) => option.value === current) ? current : options[0]!.value}
        options={options}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange({
          ...nativeControls,
          devinPermissionMode: mode,
          opencodePermissionMode: openCodePermissionModeForDevin(mode),
        })}
      />
    );
  }

  // Pi's tier rides in the OpenCode field (`piPermissionModeFromControls`).
  // A CLI's "default" tier runs read-only, so it shows as Read-only there.
  if (provider === "pi") {
    const options = sessionType === "cli" ? PI_CLI_PERMISSION_OPTIONS : PI_PERMISSION_OPTIONS;
    const current = piPermissionModeFromControls(nativeControls);
    return (
      <PermissionModePicker
        ariaLabel="Pi permission mode"
        selectedValue={options.some((option) => option.value === current) ? current : "plan"}
        options={options}
        disabled={disabled}
        onSelect={(mode) => onNativeControlsChange({ ...nativeControls, opencodePermissionMode: openCodePermissionModeForPi(mode) })}
      />
    );
  }

  // OpenCode, and the ACP providers, whose launch mode is carried in the
  // OpenCode field (see `applyUnifiedPermissionToNativeControls`).
  return (
    <PermissionModePicker
      ariaLabel={`${providerDisplayLabel(provider, "OpenCode")} permission mode`}
      selectedValue={openCodeModeForProvider(provider, nativeControls.opencodePermissionMode)}
      options={openCodePermissionOptionsFor(provider)}
      disabled={disabled}
      onSelect={(mode) => onNativeControlsChange({ ...nativeControls, opencodePermissionMode: mode })}
    />
  );
}

export type SessionLaunchModelConfig = {
  modelId: string;
  reasoningEffort: string | null;
  fastMode: boolean;
  sessionType: BatchLaunchSessionType;
  nativeControls: NativeControlState;
  /** A Custom pick (saved preset or ad-hoc route id); null for a plain model. */
  presetId?: string | null;
  payer?: WorkDraftPayer;
  /** Only for resolving runtime descriptors in the renderer. */
  catalogScopeKey?: string;
};

/** One destination read for the whole form, including mixed chat/CLI batches.
 * The form keeps explicit picks. Settings defaults are derived from the base
 * model and frozen with the launch, never written back as a person's pick. */
export function useSessionLaunchConnections({
  pin, cloud: newCloud = false, enabled = true, includeCli = false,
}: {
  pin: OpenProjectBinding | null;
  cloud?: boolean;
  enabled?: boolean;
  includeCli?: boolean;
}) {
  const account = useAccountScope();
  const accountOnly = !newCloud && isAccountAnsweredPin(pin);
  const active = enabled && Boolean(account) && !accountOnly;
  const local = active && !newCloud && pin?.kind === "local" && !isWebClientMode();
  const targetId = active && !newCloud && pin?.kind === "remote" ? pin.targetId : null;
  const localKey = useThisMachineKeyRead(local);
  const remoteKey = useRemoteTargetMachineKey(targetId);
  const targetKey = targetId?.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX) ? targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length) : remoteKey;
  const cloudIndex = useAdeCloudLaneComputers();
  // An already connected Cloud computer keeps its project pin and runtime
  // catalog. Its billing choices still belong to the account's Cloud scope.
  const cloud = newCloud || (active && pin?.kind === "remote" && isAdeCloudComputer({
    targetId, hostname: pin.hostname, machineKey: targetKey,
  }, cloudIndex));
  const machineKey = cloud ? DAEX_CLOUD_WHERE_KEY : local ? localKey.machineKey : targetKey;
  const { keys: cloudKeys, automaticKey } = useCloudLaunchKeys(active && cloud ? "session-launch" : null);
  const input = { machineKey, pin: newCloud ? null : pin, active: null, readsMachine: !newCloud, cloudKeys };
  const chat = useLaunchConnections({ ...input, enabled: active, mode: "chat" });
  const cli = useLaunchConnections({ ...input, enabled: active && includeCli, mode: "cli" });
  const catalogScopeKey = newCloud ? DAEX_CLOUD_WHERE_KEY : pin?.key;
  const pickers = useMemo(() => {
    const result = { chat: chat.picker, cli: cli.picker };
    for (const mode of ["chat", "cli"] as const) {
      const picker = result[mode];
      if (!picker) continue;
      const harnesses = { ...picker.harnesses };
      for (const harness of ["opencode", "antigravity"] as const) {
        const view = harnesses[harness];
        if (!view) continue;
        harnesses[harness] = { ...view, sources: view.sources.map(source => ({
          ...source,
          connections: source.connections.map(row => {
            const reason = issueConnectionProblem(row, mode, cloud);
            return !row.blocked && reason ? { ...row, blocked: { kind: "unsupported" as const, reason } } : row;
          }),
        })) };
      }
      result[mode] = { ...picker, harnesses };
    }
    return result;
  }, [chat.picker, cli.picker, cloud]);

  return (base: SessionLaunchModelConfig) => {
    const terminal = base.sessionType === "cli";
    const launch = terminal ? cli : chat;
    const picker = pickers[base.sessionType];
    const rawPrevious = base.payer ?? EMPTY_PAYER;
    const reconciled = reconcileDraftPayerForMachine(rawPrevious, picker);
    const previous = reconciled ?? rawPrevious;
    const descriptor = base.presetId || previous.chosen?.connection?.id.startsWith("api:")
      ? undefined : resolveModelDescriptorWithRuntimeCatalog(base.modelId, catalogScopeKey, newCloud) ?? getModelById(base.modelId);
    const provider = descriptor ? resolveProviderGroupForModel(descriptor) : "opencode";
    // A config passed back for validation already has a frozen payer. Deriving
    // defaults again would drop an automatic key when there is no Settings pin.
    const settings = !base.presetId && !previous.chosen && !previous.google
      ? workDraftDefault(picker, provider, base.modelId, previous) : null;
    const automatic = enabled && cloud && !terminal && !settings && !base.presetId && !previous.chosen
      && !previous.google && !previous.grokAccount && !previous.automaticCloudKey
      && !previous.invalid && !previous.brain.credentialId && !previous.brain.presetId
      ? automaticKey(picker, provider, base.modelId) : null;
    const grokCloudAccountStart: { payer: WorkDraftPayer; modelId: string } | null = enabled && cloud && !terminal && !settings && !automatic?.start && !automatic?.problem
      && provider === "grok" && !isFreeModelId(base.modelId) && !base.presetId && !previous.chosen
      && !previous.google && !previous.grokAccount && !previous.automaticCloudKey
      && !previous.invalid && !previous.brain.credentialId && !previous.brain.presetId
      && cloudKeys.grok !== "loading" && cloudKeys.grok !== "unknown" && cloudKeys.grok !== "saved"
      ? { payer: { brain: {}, grokAccount: true, grokMachineKey: DAEX_CLOUD_WHERE_KEY }, modelId: base.modelId }
      : null;
    const start = settings ?? automatic?.start ?? grokCloudAccountStart ?? (reconciled ? { payer: reconciled, modelId: base.modelId } : null);
    const config = { ...base, catalogScopeKey, ...(start ? { ...start, presetId: start.payer.brain.presetId ?? null } : {}) };
    const payer = config.payer ?? EMPTY_PAYER;
    const choice = payer.chosen?.connection;
    const connections = picker && { ...picker, active: pickerActiveConnectionForMachine(payer, picker.machineKey) };
    const needsCheck = choice || Boolean(payer.automaticCloudKey) || (!config.presetId && isConnectionHarness(provider) && !isFreeModelId(config.modelId));
    let problem = automatic?.problem ?? workPayerProblem(payer, config.modelId, choice?.harness ?? provider, connections, launch.reading);
    if (!problem && payer.automaticCloudKey) {
      if (!cloud || terminal) {
        problem = "The destination changed. Choose the account or key again in the model picker.";
      } else if (cloudKeys.grok === "loading") {
        problem = "Checking accounts and keys…";
      } else if (cloudKeys.grok !== "saved" || cloudKeys.versions?.grok !== payer.automaticCloudKey.version) {
        problem = "The Cloud API key changed. Choose the account or key again in the model picker.";
      }
    }
    if (!problem && payer.grokMachineKey !== undefined && picker && payer.grokMachineKey !== picker.machineKey) {
      problem = "The destination changed. Choose the account or key again on this computer.";
    }
    if (!config.presetId && !choice && openCodeConsoleModelSource(config.modelId)) {
      problem = "This launch can’t bind an OpenCode Console plan. Choose another connection.";
    }
    if (choice && ((choice.harness !== provider && !choice.id.startsWith("api:"))
      || (config.presetId ?? null) !== (payer.brain.presetId ?? null))) {
      problem = "Choose a model for the selected account or key.";
    }
    if (needsCheck && enabled && account !== null) {
      if (launch.reading || picker?.loading || account === undefined) problem = "Checking accounts and keys…";
      else if (!picker) problem = "Choose a computer to check its accounts and keys.";
      else if (picker.error) problem = picker.error;
    }
    if (choice && picker && payer.chosen?.machineKey !== picker.machineKey) {
      problem = "The destination changed. Choose the account or key again on this computer.";
    }
    if (!choice && (payer.brain.credentialId === "default" || (cloud && payer.brain.credentialId) || isConnectionRoute(config.presetId))) {
      problem = "Choose the account or key again in the model picker to verify its version.";
    }
    if (terminal && cloud && choice?.id.startsWith("key:") && payer.chosen?.by === "default" && !problem) {
      // Cloud CLI keys always need an explicit pick. Chat can pin a Settings
      // revision without granting one-time billing consent.
      problem = "Choose the API key in the model picker to confirm Cloud billing.";
    }
    if (accountOnly) problem = "Choose an online computer with this project before launching.";
    return { config, connections, problem, refresh: () => {
      launch.refresh();
      if (cloud) cloudKeys.refresh();
    } };
  };
}

export function SessionLaunchModelControls({
  config,
  connections,
  onChange,
  disabled = false,
  showSessionType = true,
  cloudCliHandoff = false,
  pickerProps,
  onOpenHarnessSettings,
}: {
  config: SessionLaunchModelConfig;
  connections?: ModelPickerConnections;
  onChange: (patch: Partial<SessionLaunchModelConfig>) => void;
  disabled?: boolean;
  showSessionType?: boolean;
  /** The Cloud CLI handoff accepts a single permission mode. Codex runs only Plan or Full there. */
  cloudCliHandoff?: boolean;
  /** Which models the picker lists, for a launch that does not run on this window's machine (DAEX Cloud). */
  pickerProps?: Pick<
    ModelPickerProps,
    "availableModelIds" | "constrainToAvailableModelIds" | "skipRuntimeCatalogFilter" | "providerAuthStatus" | "offersAdeFreeModels" | "modelsFromAccount" | "emptyLabel" | "runtimePin" | "listsHarnessPresets"
  >;
  /** Opens Settings › Providers › Custom from the Custom empty state. */
  onOpenHarnessSettings?: () => void;
}) {
  const allowFreeChat = pickerProps?.offersAdeFreeModels ?? showSessionType;
  const patchNative = useCallback((nativeControls: NativeControlState) => {
    onChange({ nativeControls });
  }, [onChange]);
  const fastModeAllowed = useFastModeEnabled();
  // A launch form restored from a time Fast was allowed starts Standard, so
  // the create never carries a choice the account would refuse.
  useEffect(() => {
    if (!fastModeAllowed && config.fastMode) onChange({ fastMode: false });
  }, [fastModeAllowed, config.fastMode, onChange]);
  const harnessPresets = useRootAppStore((state) => state.harnessPresets);
  const activePresetTarget = useMemo(
    () => resolveHarnessLaunchTarget(config.presetId, harnessPresets, config.catalogScopeKey),
    [config.presetId, harnessPresets, config.catalogScopeKey],
  );
  const activePreset = useMemo(
    () => (activePresetTarget ? { name: activePresetTarget.name, logo: activePresetTarget.logo } : null),
    [activePresetTarget],
  );
  // A Custom pick runs the source model, so its effort menu belongs to that
  // model’s ladder, not to the harness’s own rows.
  const reasoningModelId = activePresetTarget
    ? reasoningModelIdForLaunchTarget(activePresetTarget)
    : config.modelId;
  const reasoningTiers = activePresetTarget?.reasoningTiers;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {showSessionType ? (
        <SessionTypeToggle
          value={config.sessionType}
          onChange={(sessionType) => onChange({
            sessionType,
            ...(sessionType === "cli" && !config.presetId && isAdeFreeModelId(config.modelId)
              ? { modelId: "", presetId: null, payer: EMPTY_PAYER, reasoningEffort: null, fastMode: false } : {}),
          })}
          disabled={disabled}
        />
      ) : null}
      <ModelPicker
        {...pickerProps}
        connections={connections}
        catalogScopeKey={config.catalogScopeKey}
        offersAdeFreeModels={config.sessionType === "chat" && allowFreeChat}
        allowCliOnlyModels={config.sessionType === "cli"}
        {...(showSessionType && allowFreeChat && config.sessionType === "cli"
          ? { onSwitchToChat: () => onChange({ sessionType: "chat" }) }
          : {})}
        value={config.modelId}
        onChange={(modelId, options) => onChange({
          modelId,
          payer: pickedPayer(options, connections?.machineKey ?? null, connections),
          ...(options ? { fastMode: options.fastMode } : {}),
          // Every pick says whether it is a Custom one, so a plain model row
          // clears a preset chosen earlier instead of launching under it.
          presetId: options?.presetId ?? null,
        })}
        {...(activePreset ? { activePreset } : {})}
        activePresetId={config.presetId ?? null}
        compact
        triggerClassName={COMPOSER_MODEL_TRIGGER}
        // Custom shows in both modes; in CLI mode the CLIs that take no
        // endpoint from a launch are listed as unavailable, with the reason.
        harnessLaunchMode={config.sessionType === "cli" ? "cli" : "chat"}
        {...(onOpenHarnessSettings ? { onOpenHarnessSettings } : {})}
        fastMode={fastModeAllowed ? config.fastMode : false}
        onFastModeChange={(fastMode) => onChange({ fastMode })}
        fastModeSupported={!isConnectionRoute(config.presetId) && batchLaunchSupportsFastMode(config.modelId, config.catalogScopeKey)}
        fastModeAllowed={fastModeAllowed}
        disabled={disabled}
      />
      <ReasoningEffortPicker
        modelId={reasoningModelId}
        catalogScopeKey={config.catalogScopeKey}
        preferAccount={pickerProps?.modelsFromAccount}
        reasoningTiers={reasoningTiers}
        harness={activePresetTarget?.harness}
        reasoningEffort={config.reasoningEffort}
        onChange={(reasoningEffort) => onChange({ reasoningEffort })}
        compact
        triggerClassName={COMPOSER_TOOLBAR_PICKER_TRIGGER}
        disabled={disabled}
      />
      <LaunchNativePermissionControls
        modelId={config.modelId}
        cloudCliHandoff={cloudCliHandoff}
        harness={config.payer?.chosen?.connection?.harness}
        nativeControls={config.nativeControls}
        onNativeControlsChange={patchNative}
        sessionType={config.sessionType}
        disabled={disabled}
      />
    </div>
  );
}

export function resolveDisplayedPermissionMode(
  modelId: string,
  nativeControls: NativeControlState,
): AgentChatPermissionMode {
  return readUnifiedPermissionFromNativeControls(modelId, nativeControls);
}
