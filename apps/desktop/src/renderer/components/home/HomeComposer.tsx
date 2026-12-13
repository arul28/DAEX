import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ArrowUp, CaretDown, Check, CircleNotch, CloudArrowUp, DesktopTower,
  File as FileIcon, GitBranch, GitFork, Image as ImageIcon, MicrophoneSlash, Paperclip, X,
} from "@phosphor-icons/react";
import type { AccountProjectView } from "../../../shared/accountProject";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useNavigate } from "react-router-dom";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { BRAND } from "../../../shared/brand";
import { harnessEffortTiers } from "../../../shared/harnessPresets";
import { ADE_FREE_MODELS } from "../../../shared/adeFreeModels";
import {
  cloudChatFreeDefaultModelId,
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  isFreeModelId,
  pickFreeDefaultModelId,
} from "../../../shared/freeModels";
import { getAppDefaultModelDescriptor, resolveProviderGroupForModel } from "../../../shared/modelRegistry";
import type { AiSettingsStatus } from "../../../shared/types";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { noteComposerTypingActivity } from "../../lib/composerTypingActivity";
import { isImeComposing } from "../../lib/imeComposition";
import { useVoiceModelInstalled } from "../../hooks/useVoiceModelInstalled";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import type { HomePromptLaunch } from "../../lib/homePromptHandoff";
import {
  askFirstNativeControls, codexPolicyForPreset, cursorModeChoices, cursorModeLabel,
  openCodePermissionModeForDevin, openCodePermissionModeForPi,
} from "../../lib/nativeLaunchControls";
import { rootAppStoreApi, useAppStore, useRootAppStore } from "../../state/appStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { defaultCloudModel, resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { localBindingFromRecent } from "../app/projectTabGrouping";
import { ChatComposerShell } from "../chat/ChatComposerShell";
import { VoiceDictationButton } from "../chat/VoiceDictationButton";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { settingsRouteFor } from "../settings/settingsManifest";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import { PermissionModePicker, type PermissionModePickerOption } from "../shared/PermissionModePicker";
import {
  CLAUDE_MODE_OPTIONS, CODEX_PERMISSION_OPTIONS, COPILOT_PERMISSION_OPTIONS, DEVIN_CHAT_PERMISSION_OPTIONS,
  DROID_PERMISSION_OPTIONS, MUSE_PERMISSION_OPTIONS, PI_PERMISSION_OPTIONS,
  cursorPermissionPickerOption, openCodePermissionOptionsFor,
} from "../shared/permissionModePickerOptions";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import type { ModelPickerSelection } from "../shared/ModelPicker/ModelPickerContent";
import { ReasoningEffortPicker, resolveDisplayedReasoningEffort } from "../shared/ModelPicker/ReasoningEffortPicker";
import { useReasoningByFamily } from "../shared/ModelPicker/useReasoningByFamily";
import { useRuntimeCatalogVersion } from "../shared/ModelPicker/useRuntimeCatalogVersion";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { familiesFromStatus, familiesWithoutRuntime } from "../shared/ModelPicker/useProviderAuthStatus";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { HomeProjectPicker, type HomeProjectAction } from "./HomeProjectPicker";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { homePickKey, homePickLabel, type HomeExecutionPick, type HomePickerSelection, type HomeProjectPickerGroups } from "./homeProjectPickerModel";

export type HomeComposerSubmitPayload = {
  text: string;
  modelId: string | null;
  files: readonly File[];
  target: HomePickerSelection;
  launch: HomePromptLaunch;
};

const MAX_HOME_ATTACHMENTS = 8;

type HomePermission = NonNullable<HomePromptLaunch["permissionMode"]>;

function permissionChoices(provider: string, personal: boolean) {
  function choices<Value extends string>(
    options: PermissionModePickerOption<Value>[],
    initial: Value,
    patch: (value: Value) => HomePermission["controls"],
  ) {
    return {
      initial,
      options: options
        .filter(({ value }) => !personal || provider === "pi" || value !== "plan")
        .map((option) => ({
          ...option,
          controls: { interactionMode: "default" as const, ...patch(option.value) },
        })),
    };
  }
  switch (provider) {
    case "claude":
      return choices(CLAUDE_MODE_OPTIONS, "default", (mode) => ({
        interactionMode: mode === "plan" ? "plan" : "default", claudePermissionMode: mode,
      }));
    case "codex":
      return choices(CODEX_PERMISSION_OPTIONS, "default", (mode) => codexPolicyForPreset(mode, askFirstNativeControls()));
    case "cursor":
      return choices(cursorModeChoices().map((mode) => cursorPermissionPickerOption(mode, cursorModeLabel(mode))),
        "agent", (cursorModeId) => ({ cursorModeId }));
    case "copilot":
      return choices(COPILOT_PERMISSION_OPTIONS, "ask", (copilotPermissionMode) => ({ copilotPermissionMode }));
    case "droid":
      return choices(DROID_PERMISSION_OPTIONS, "auto-low", (droidPermissionMode) => ({ droidPermissionMode }));
    case "muse":
      return choices(MUSE_PERMISSION_OPTIONS, "promptUnmatched", (mode) => ({
        interactionMode: mode === "plan" ? "plan" : "default", musePermissionMode: mode === "plan" ? "denyUnmatched" : mode,
      }));
    case "devin":
      return choices(DEVIN_CHAT_PERMISSION_OPTIONS, "normal", (mode) => ({
        devinPermissionMode: mode, opencodePermissionMode: openCodePermissionModeForDevin(mode),
      }));
    case "pi":
      return choices(PI_PERMISSION_OPTIONS, "default", (mode) => ({ opencodePermissionMode: openCodePermissionModeForPi(mode) }));
    default:
      return choices(openCodePermissionOptionsFor(provider), "edit", (opencodePermissionMode) => ({ opencodePermissionMode }));
  }
}

type DockOption = { value: string; label: string; detail: string; disabled?: boolean; cloud?: boolean };

function DockPicker({ label, value, options, onChange, disabled }: {
  label: "Run on" | "Lane";
  value: string;
  options: DockOption[];
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const current = options.find((option) => option.value === value);
  const machine = label === "Run on";
  const glyph = (option?: DockOption) => machine
    ? option?.cloud ? <CloudMark size={15} brand bold /> : (
      <span className="ade-home-machine-icon">
        <DesktopTower size={15} weight="duotone" />
        {option && <span className="ade-home-online" />}
      </span>
    )
    : option?.value === "new-lane" ? <GitFork size={15} /> : <GitBranch size={15} />;
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="ade-home-dock-trigger"
          disabled={disabled}
          aria-label={`${label}: ${current?.label ?? "Unavailable"}`}
          title={current ? `${label}: ${current.label} · ${current.detail}` : "Choose an available destination"}
        >
          {glyph(current)}
          <span className="truncate">{current?.label ?? "Unavailable"}</span>
          <CaretDown size={10} weight="bold" className="opacity-60" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start" sideOffset={7} collisionPadding={12}
          className={cn(POPOVER_SURFACE_CLASS, "ade-home-picker ade-home-dock-menu")}
          style={{ zIndex: Z_LAYERS.popover }}
        >
          <DropdownMenu.Label className={MENU_LABEL_CLASS}>{label}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={value} onValueChange={onChange}>
            {options.map((option) => (
              <DropdownMenu.RadioItem key={option.value} value={option.value} disabled={option.disabled}
                className={cn(MENU_ITEM_CLASS, "items-center text-[12px]")}>
                {glyph(option)}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">{option.label}</span>
                  <span className="truncate text-[11px] text-muted-fg" title={option.detail}>{option.detail}</span>
                </span>
                <DropdownMenu.ItemIndicator><Check size={14} weight="bold" /></DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          {!options.length && <div className="px-2 py-1.5 text-xs">No computer with this project is online.</div>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function resolveHomeDefaultModel(args: {
  recents: readonly string[];
  aiStatus: AiSettingsStatus | null;
  freeModels: ReturnType<typeof useCloudAccount> extends infer T
    ? T extends { freeModels?: infer F } ? F : null
    : null;
  webMode: boolean;
  isCloudTarget: boolean;
}): string {
  const { recents, aiStatus, freeModels, webMode, isCloudTarget } = args;
  const availableIds = aiStatus?.availableModelIds ?? [];
  const availableSet = availableIds.length > 0 ? new Set(availableIds) : null;
  const nothingSignedIn = aiStatus?.freeModels?.nothingSignedIn === true;

  if (nothingSignedIn || (webMode && isCloudTarget && availableIds.length === 0)) {
    const daexFreeIds = ADE_FREE_MODELS.map((model) => model.id);
    const listedIds = [...new Set([...availableIds, ...daexFreeIds])];
    const cloudPick = cloudChatFreeDefaultModelId({
      freeModels: freeModels ?? null,
      listedModelIds: listedIds,
    });
    if (cloudPick) return cloudPick;
    if (aiStatus?.freeModels) {
      const localFree = pickFreeDefaultModelId(
        availableIds.filter((id) => isFreeModelId(id)),
        aiStatus.freeModels.preferredDefaultModelIds,
      );
      if (localFree) return localFree;
    }
    return FREE_MODEL_FALLBACK_DEFAULT_ID;
  }

  for (const recentId of recents) {
    if (!availableSet || availableSet.has(recentId)) return recentId;
  }

  const appDefault = getAppDefaultModelDescriptor()?.id ?? "";
  if (appDefault && (!availableSet || availableSet.has(appDefault))) return appDefault;
  return availableIds[0] ?? appDefault;
}

export default function HomeComposer({
  groups,
  selected,
  onSelectTarget,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onAddedAccountProject,
  onProjectAction,
  onSubmit,
  draft: controlledDraft,
  onDraftChange,
  files: controlledFiles,
  onFilesChange,
  submitting = false,
  autoFocus = false,
  className,
}: {
  groups: HomeProjectPickerGroups;
  selected: HomePickerSelection | null;
  onSelectTarget: (selection: HomePickerSelection) => void;
  webMode: boolean;
  hasOwnComputer: boolean;
  showChatWithoutProject: boolean;
  onAddedAccountProject: (project: AccountProjectView) => void;
  onProjectAction: (intent: HomeProjectAction) => void;
  onSubmit: (payload: HomeComposerSubmitPayload) => Promise<boolean> | boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  files?: File[];
  onFilesChange?: (updater: File[] | ((current: File[]) => File[])) => void;
  submitting?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const chatFontSizePx = useAppStore((s) => s.chatFontSizePx);
  const [uncontrolledDraft, setUncontrolledDraft] = useState("");
  const [uncontrolledFiles, setUncontrolledFiles] = useState<File[]>([]);
  const draft = controlledDraft ?? uncontrolledDraft;
  const files = controlledFiles ?? uncontrolledFiles;
  const setDraft = useCallback((next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setUncontrolledDraft(next);
  }, [onDraftChange]);
  const setFiles = useCallback((updater: File[] | ((current: File[]) => File[])) => {
    if (onFilesChange) onFilesChange(updater);
    else setUncontrolledFiles(updater);
  }, [onFilesChange]);
  const [fileLimitNotice, setFileLimitNotice] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [aiStatusEntry, setAiStatusEntry] = useState<{ scopeKey: string; status: AiSettingsStatus } | null>(null);
  const [machine, setMachine] = useState<{ project: string; key: string } | null>(null);
  const [primary, setPrimary] = useState(false);
  const [modelChoice, setModelChoice] = useState<{
    id: string;
    options: ModelPickerSelection;
    fastTier?: HomePromptLaunch["fastTier"];
    effort?: string | null;
    permission?: { provider: string; value: string };
  } | null>(null);
  const navigate = useNavigate();
  const fastAllowed = useFastModeEnabled();
  const harnessPresets = useRootAppStore((state) => state.harnessPresets);
  const voiceEnabled = useAppStore((state) => state.voiceInputEnabled) && !webMode;
  const voiceInstalled = useVoiceModelInstalled(voiceEnabled);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const dictationId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const sendInFlightRef = useRef(false);

  const registerDictation = useCallback(() => {
    if (!voiceInstalled || submitting) return;
    setVoiceError(null);
    rootAppStoreApi.getState().registerDictationTarget({
      id: dictationId,
      insertText: (text) => {
        const input = textareaRef.current;
        if (!input || input.disabled || !text.trim()) return;
        const prefix = input.value;
        setDraft(prefix + (prefix && !/\s$/.test(prefix) ? " " : "") + text.trim());
      },
      focus: () => textareaRef.current?.focus(),
    });
  }, [dictationId, setDraft, submitting, voiceInstalled]);
  useEffect(() => {
    if (document.activeElement === textareaRef.current) registerDictation();
    return () => rootAppStoreApi.getState().unregisterDictationTarget(dictationId);
  }, [dictationId, registerDictation]);

  const picks = useMemo<HomeExecutionPick[]>(() => {
    if (!selected || selected.kind === "personal") return [];
    if (selected.kind === "project") return selected.picks;
    return [{ kind: "local", rootPath: selected.rootPath, binding: localBindingFromRecent(selected) }];
  }, [selected]);
  const pick = machine && machine.project === selected?.id
    ? picks.find((candidate) => homePickKey(candidate) === machine.key)
    : picks[0];
  const isCloudTarget = pick?.kind === "cloud";
  const cloudCatalog = useCloudModelCatalog(isCloudTarget).catalog;
  const cloudModels = useMemo(() => isCloudTarget ? resolveAdeCloudDraftModelIds(cloudCatalog) : [], [cloudCatalog, isCloudTarget]);
  const destinationBinding = pick?.binding ?? null;
  const destinationScopeKey = destinationBinding?.key ?? DEFAULT_RUNTIME_CATALOG_SCOPE;
  const isRemoteOrCloudDestination = destinationBinding?.kind === "remote";
  // Ignore status belonging to a previous destination while the new machine loads.
  const aiStatus = aiStatusEntry?.scopeKey === destinationScopeKey ? aiStatusEntry.status : null;
  const cloudAccount = useCloudAccount(!webMode || isCloudTarget);
  const { recents, recordRecent } = useModelRecents();

  // Reset manual model choice when switching to a destination with a different catalog scope.
  useEffect(() => {
    setModelChoice(null);
  }, [destinationScopeKey]);

  useEffect(() => {
    if (isCloudTarget || (webMode && (!pick || pick.needsConnection))) {
      setAiStatusEntry(null);
      return undefined;
    }
    let cancelled = false;
    const requestedScopeKey = destinationScopeKey;
    void getAiStatusCached({
      projectRoot: destinationBinding?.rootPath ?? null,
      pin: destinationBinding,
    })
      .then((status) => {
        if (!cancelled) setAiStatusEntry({ scopeKey: requestedScopeKey, status });
      })
      .catch(() => {
        if (!cancelled) {
          setAiStatusEntry((current) => (current?.scopeKey === requestedScopeKey ? null : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [destinationBinding, destinationScopeKey, isCloudTarget, pick, webMode]);

  // If no CLI provider is signed in on desktop and OpenCode is installed, warm
  // the free models catalog once so OpenCode Zen / DAEX Free Models are listed.
  const catalogWarmedScopesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (webMode || isCloudTarget || catalogWarmedScopesRef.current.has(destinationScopeKey)) return;
    if (aiStatus?.freeModels?.nothingSignedIn && aiStatus.opencodeBinaryInstalled) {
      catalogWarmedScopesRef.current.add(destinationScopeKey);
      void fetchSharedRuntimeCatalog({
        scopeKey: destinationScopeKey,
        pin: destinationBinding,
        mode: "refresh-stale",
        refreshProvider: "opencode",
      }).catch(() => undefined);
    }
  }, [aiStatus, destinationBinding, destinationScopeKey, isCloudTarget, webMode]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus]);

  const defaultModelId = useMemo(
    () =>
      resolveHomeDefaultModel({
        recents,
        aiStatus,
        freeModels: cloudAccount?.freeModels ?? null,
        webMode,
        isCloudTarget,
      }),
    [aiStatus, cloudAccount?.freeModels, isCloudTarget, recents, webMode],
  );

  const effectiveModelId = modelChoice?.id ?? (isCloudTarget && !cloudModels.includes(defaultModelId)
    ? defaultCloudModel(cloudCatalog)?.modelId ?? defaultModelId : defaultModelId);
  const catalogRevision = useRuntimeCatalogVersion(destinationScopeKey);
  const descriptor = resolveScopedModelDescriptor(effectiveModelId, destinationScopeKey);
  const preset = useMemo(
    () => resolveHarnessLaunchTarget(modelChoice?.options.presetId, harnessPresets, destinationScopeKey),
    [modelChoice?.options.presetId, harnessPresets, destinationScopeKey],
  );
  const provider = preset?.harness ?? (descriptor ? resolveProviderGroupForModel(descriptor) : "opencode");
  const personal = selected?.kind === "personal";
  const permissions = useMemo(() => permissionChoices(provider, personal), [provider, personal]);
  const permissionValue = modelChoice?.permission?.provider === provider ? modelChoice.permission.value : permissions.initial;
  const permission = permissions.options.find((option) => option.value === permissionValue) ?? permissions.options[0];
  const reasoningId = preset ? reasoningModelIdForLaunchTarget(preset) : effectiveModelId;
  const reasoningDescriptor = resolveScopedModelDescriptor(reasoningId, destinationScopeKey);
  const { getReasoningForFamily } = useReasoningByFamily();
  const tiers = useMemo(
    () => harnessEffortTiers(preset?.harness, preset?.reasoningTiers?.length
      ? preset.reasoningTiers : reasoningDescriptor?.reasoningTiers ?? []) ?? [],
    [preset?.harness, preset?.reasoningTiers, reasoningDescriptor?.reasoningTiers],
  );
  const reasoningEffort = resolveDisplayedReasoningEffort({
    tiers,
    explicitEffort: modelChoice?.effort === undefined ? preset?.reasoningEffort ?? null : modelChoice.effort,
    rememberedForFamily: reasoningDescriptor ? getReasoningForFamily(reasoningDescriptor.family) : null,
    modelDefault: reasoningDescriptor?.defaultReasoningEffort ?? null,
  });
  const choice = modelChoice ?? { id: effectiveModelId, options: { fastMode: false } };
  const fastMode = fastAllowed && choice.options.fastMode;
  const laneMode = !selected || personal ? null : primary && !isCloudTarget ? "primary" : "new-lane";
  const providerAuthStatus = useMemo(
    () => {
      if (aiStatus) return familiesFromStatus(aiStatus);
      if (!isCloudTarget) return undefined;
      const auth: ReturnType<typeof familiesFromStatus> = {};
      for (const id of cloudModels) {
        const model = resolveScopedModelDescriptor(id, destinationScopeKey);
        if (model) auth[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
      }
      return auth;
    },
    [aiStatus, cloudModels, destinationScopeKey, isCloudTarget],
  );
  const providerRuntimeMissing = useMemo(
    () => (aiStatus ? familiesWithoutRuntime(aiStatus) : undefined),
    [aiStatus],
  );

  const addFiles = useCallback((incoming: readonly File[]) => {
    if (incoming.length === 0) return;
    const next = [...filesRef.current];
    let droppedCount = 0;
    for (const file of incoming) {
      const dup = next.some(
        (existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified,
      );
      if (dup) continue;
      if (next.length >= MAX_HOME_ATTACHMENTS) {
        droppedCount += 1;
        continue;
      }
      next.push(file);
    }
    filesRef.current = next;
    setFiles(next);
    setFileLimitNotice(
      droppedCount > 0
        ? `You can attach up to ${MAX_HOME_ATTACHMENTS} files at once (${droppedCount} not added).`
        : null,
    );
  }, [setFiles]);

  const removeFileAt = useCallback((index: number) => {
    setFileLimitNotice(null);
    setFiles((current) => current.filter((_, i) => i !== index));
  }, [setFiles]);

  const hasContent = draft.trim().length > 0 || files.length > 0;

  const triggerSend = async () => {
    if (sendInFlightRef.current || submitting || !hasContent) return;
    // 0 projects selected when user hits Enter: open the Project Picker popover cleanly, keeping draft intact.
    if (!selected || (!personal && !pick)) {
      setProjectMenuOpen(true);
      return;
    }
    sendInFlightRef.current = true;
    try {
      const text = draft;
      const attachedFiles = files;
      // For remote/cloud destinations where the user did not explicitly pick a
      // model on Home, let the destination choose its own catalog default.
      const submittedModelId = modelChoice?.id
        ?? (!isRemoteOrCloudDestination || aiStatus != null || cloudModels.includes(effectiveModelId) ? (effectiveModelId || null) : null);
      const ok = await onSubmit({
        text,
        modelId: submittedModelId,
        files: attachedFiles,
        target: selected,
        launch: {
          ...choice.options,
          pick: pick ?? null,
          laneMode,
          permissionMode: submittedModelId && permission
            ? { provider, value: permission.value, controls: permission.controls }
            : null,
          reasoningEffort,
          fastMode,
          fastTier: fastMode ? modelChoice?.fastTier ?? null : null,
          serviceTier: fastAllowed ? choice.options.serviceTier ?? (fastMode ? "fast" : null) : null,
        },
      });
      if (ok) {
        if (submittedModelId) recordRecent(submittedModelId);
        setFileLimitNotice(null);
        setDraft("");
        setFiles([]);
      }
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const placeholder = selected == null
    ? (webMode && !hasOwnComputer ? "Pick a GitHub repo to start chatting…" : "Pick a project to start chatting…")
    : selected.kind === "personal"
      ? "Ask anything…"
      : `Ask anything about ${selected.displayName}…`;

  const trays = files.length > 0 || fileLimitNotice || voiceError ? (
    <div className="flex flex-col gap-1 px-3 py-2">
      {files.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {files.map((file, index) => {
            const isImage = file.type.startsWith("image/");
            return (
              <span
                key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-md border border-fg/[0.1] bg-fg/[0.05] py-0.5 pl-2 pr-1 text-[11px] text-fg/85"
              >
                {isImage ? <ImageIcon size={12} className="shrink-0 text-muted-fg" aria-hidden /> : <FileIcon size={12} className="shrink-0 text-muted-fg" aria-hidden />}
                <span className="min-w-0 truncate">{file.name}</span>
                <button
                  type="button"
                  disabled={submitting}
                  aria-label={`Remove ${file.name}`}
                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-fg transition-colors hover:bg-fg/[0.08] hover:text-fg"
                  onClick={() => removeFileAt(index)}
                >
                  <X size={10} weight="bold" />
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      {voiceError && <p role="alert" className="text-xs text-muted-fg">{voiceError}</p>}
      {fileLimitNotice ? (
        <p className="text-[11px] text-muted-fg" role="status">
          {fileLimitNotice}
        </p>
      ) : null}
    </div>
  ) : undefined;

  return (
    <div
      className={cn("w-full min-w-0", className)}
      data-chat-empty-state=""
      data-chat-composer-wrapper=""
      data-testid="home-composer"
      style={{ "--chat-font-size": `${chatFontSizePx}px` } as CSSProperties}
      onPaste={(event) => {
        const pastedFiles = Array.from(event.clipboardData?.files ?? []);
        if (!submitting && pastedFiles.length > 0) addFiles(pastedFiles);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files ?? []);
          if (picked.length > 0) addFiles(picked);
          event.currentTarget.value = "";
        }}
      />
      <ChatComposerShell
        mode="standard"
        className="ade-home-prompt"
        trays={trays}
        footer={(
          <>
            <div className="ade-home-toolbar">
              <SmartTooltip forceEnabled content={{ label: "Attach files", description: "Attach images or files to send with your prompt." }}>
                <button
                  type="button"
                  aria-label="Attach files"
                  disabled={submitting || files.length >= MAX_HOME_ATTACHMENTS}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fg/65 transition-colors hover:bg-fg/[0.06] hover:text-fg disabled:opacity-40"
                >
                  <Paperclip size={15} aria-hidden />
                </button>
              </SmartTooltip>
              {permission && (
                <PermissionModePicker
                  ariaLabel="Permission mode"
                  selectedValue={permission.value}
                  options={permissions.options}
                  disabled={submitting}
                  onSelect={(value) => setModelChoice({ ...choice, permission: { provider, value } })}
                />
              )}
              <ModelPicker
                value={effectiveModelId}
                onChange={(id, options) => {
                  setModelChoice({ id, options: options ?? { fastMode: false }, permission: modelChoice?.permission });
                  recordRecent(id);
                }}
                activePreset={preset}
                activePresetId={preset?.presetId}
                compact
                hidePermissionRail
                disabled={submitting}
                className="min-w-0"
                triggerClassName="max-w-[min(210px,50vw)]"
                constrainToAvailableModelIds={false}
                availableModelIds={isCloudTarget ? cloudModels : aiStatus?.availableModelIds}
                skipRuntimeCatalogFilter={isCloudTarget}
                openCodeAssumed={isCloudTarget}
                offersAdeFreeModels
                providerAuthStatus={providerAuthStatus}
                providerRuntimeMissing={providerRuntimeMissing}
                runtimePin={destinationBinding}
                catalogScopeKey={destinationScopeKey}
                fastMode={fastMode}
                fastTier={fastMode ? modelChoice?.fastTier ?? null : null}
                fastModeAllowed={fastAllowed}
                onOpenHarnessSettings={() => navigate(settingsRouteFor("agents.harnesses"))}
                onOpenSignIn={(family) => {
                  void import("../chat/ProviderSignInCard").then(({ providerSettingsEntryId }) => navigateToAppTarget({
                    kind: "settings",
                    entryId: providerSettingsEntryId(family),
                    machineId: machineIdForBinding(destinationBinding),
                  }));
                }}
                onFastModeLocked={() => navigate(settingsRouteFor("chat.fast-mode"))}
                onFastModeChange={(enabled, fastTier) => setModelChoice({
                  ...choice, options: { ...choice.options, fastMode: enabled }, fastTier,
                })}
              />
              {tiers.length > 0 && (
                <ReasoningEffortPicker
                  compact
                  modelId={reasoningId}
                  reasoningTiers={tiers}
                  reasoningEffort={reasoningEffort}
                  onChange={(effort) => setModelChoice({ ...choice, effort })}
                  disabled={submitting}
                  catalogScopeKey={destinationScopeKey}
                  catalogRevision={catalogRevision}
                />
              )}
              <div className="ade-home-submit">
                {voiceInstalled ? (
                  <VoiceDictationButton
                    className="text-fg/70"
                    disabled={submitting}
                    onOptimisticStart={registerDictation}
                    onError={setVoiceError}
                  />
                ) : voiceEnabled && voiceInstalled === false ? (
                  <button type="button" aria-label="Set up voice input" title="Set up voice input"
                    className="inline-flex w-7 items-center justify-center text-muted-fg hover:bg-fg/[0.06]"
                    onClick={() => navigate(settingsRouteFor("agents.dictation"))}>
                    <MicrophoneSlash size={15} />
                  </button>
                ) : null}
                <SmartTooltip
                  forceEnabled
                  content={selected == null && hasContent
                    ? { label: "Pick a project to send", description: "Choose where this chat should run — your draft stays intact." }
                    : isCloudTarget
                      ? { label: `Send to ${BRAND.CLOUD_NAME}`, description: `Start a chat on ${BRAND.CLOUD_NAME} with this prompt.` }
                      : { label: "Send", description: "Start a new chat with this prompt." }}
                >
                  <button
                    type="button"
                    data-testid="home-composer-send"
                    disabled={submitting || !hasContent}
                    onClick={() => void triggerSend()}
                    aria-label={isCloudTarget ? `Send to ${BRAND.CLOUD_NAME}` : "Send"}
                    className={cn(
                      "ade-home-send inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md",
                      hasContent && !submitting
                        ? "bg-fg text-bg hover:bg-fg/90"
                        : "cursor-not-allowed bg-fg/[0.06] text-fg/40",
                    )}
                  >
                    {submitting ? (
                      <CircleNotch size={14} weight="bold" className="animate-spin" aria-hidden />
                    ) : isCloudTarget ? (
                      <CloudArrowUp size={14} weight="bold" aria-hidden />
                    ) : (
                      <ArrowUp size={14} weight="bold" aria-hidden />
                    )}
                  </button>
                </SmartTooltip>
              </div>
            </div>
            <div className="ade-home-dock" role="group" aria-label="Chat destination">
              <HomeProjectPicker
                open={projectMenuOpen}
                onOpenChange={setProjectMenuOpen}
                groups={groups}
                selected={selected}
                disabled={submitting}
                onSelect={(target) => {
                  setMachine(null);
                  setPrimary(false);
                  onSelectTarget(target);
                }}
                webMode={webMode}
                hasOwnComputer={hasOwnComputer}
                showChatWithoutProject={showChatWithoutProject}
                onAddedAccountProject={onAddedAccountProject}
                onProjectAction={onProjectAction}
                onClosed={() => textareaRef.current?.focus()}
              />
              {selected && laneMode && (
                <>
                  <DockPicker
                    label="Run on"
                    value={pick ? homePickKey(pick) : ""}
                    options={picks.map((candidate) => ({
                      value: homePickKey(candidate),
                      label: homePickLabel(candidate),
                      cloud: candidate.kind === "cloud",
                      detail: candidate.kind === "cloud" ? "A cloud computer for each lane" : candidate.binding.rootPath,
                    }))}
                    disabled={submitting}
                    onChange={(key) => setMachine({ project: selected.id, key })}
                  />
                  <DockPicker
                    label="Lane"
                    value={laneMode}
                    options={[
                      { value: "new-lane", label: "New lane", detail: "Isolated branch and worktree" },
                      { value: "primary", label: "Primary", disabled: isCloudTarget,
                        detail: isCloudTarget ? "Cloud lanes are always isolated" : "Work in the current checkout" },
                    ]}
                    disabled={submitting || !pick}
                    onChange={(next) => setPrimary(next === "primary")}
                  />
                </>
              )}
            </div>
          </>
        )}
      >
        <textarea
          ref={textareaRef}
          onFocus={registerDictation}
          value={draft}
          rows={1}
          disabled={submitting}
          data-chat-composer-text=""
          data-testid="home-composer-textarea"
          placeholder={placeholder}
          aria-label="Prompt"
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            noteComposerTypingActivity();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
            if (isImeComposing(event)) return;
            event.preventDefault();
            void triggerSend();
          }}
          className="block max-h-[200px] min-h-[64px] w-full resize-none overflow-y-auto bg-transparent px-4 pb-1.5 pt-3 [field-sizing:content] text-start [unicode-bidi:plaintext] font-sans text-[length:calc(var(--chat-font-size,14px)*13/14)] leading-[1.6] text-fg/88 outline-none transition-colors placeholder:text-fg/65"
        />
      </ChatComposerShell>
    </div>
  );
}
