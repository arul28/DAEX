import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Check, GitBranch, GitFork } from "@phosphor-icons/react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useNavigate } from "react-router-dom";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { BRAND } from "../../../shared/brand";
import { ADE_FREE_MODELS } from "../../../shared/adeFreeModels";
import { harnessEffortTiers } from "../../../shared/harnessPresets";
import {
  cloudChatFreeDefaultModelId,
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  isFreeModelId,
  pickFreeDefaultModelId,
} from "../../../shared/freeModels";
import { getAppDefaultModelDescriptor, resolveProviderGroupForModel, type FastTier } from "../../../shared/modelRegistry";
import type { AgentChatFileRef, AgentChatLaunchDefaults, AgentChatLocalFileRef, AiSettingsStatus, LaneSummary } from "../../../shared/types";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { arePathsEqual } from "../../lib/pathUtils";
import { listLanesCoalesced } from "../../lib/laneReadCache";
import type { NativeControlState } from "../../lib/draftLaunchJobs";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import type { HomePromptLaunch } from "../../lib/homePromptHandoff";
import {
  defaultNativeControls,
  openCodePermissionModeForDevin,
  readUnifiedPermissionFromNativeControls,
} from "../../lib/nativeLaunchControls";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { defaultCloudModel, resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { localBindingFromRecent } from "../app/projectTabGrouping";
import { AgentChatComposer } from "../chat/AgentChatComposer";
import { AdeCloudTray } from "../chat/AdeCloudComposerParts";
import { adeCloudAccountBlock, runAdeCloudTrayAction } from "../chat/useAdeCloudDraft";
import { readAccountLaunchDefaults } from "../chat/accountLaunchDefaults";
import { buildChatAppearanceRootStyle, ChatChromeTintContext } from "../chat/chatAppearance";
import { chatAccentForRenderedChat, chatSurfaceVars } from "../chat/chatSurfaceTheme";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { DraftMachinePicker, type DraftMachineOption } from "../chat/DraftMachinePicker";
import { attachmentMachine } from "../chat/draftAttachmentSources";
import { copyDraftAttachmentsToMachine, isPortableDraftAttachment } from "../chat/draftAttachmentTransfer";
import { SceneFrost } from "../../scene/SceneFrost";
import { settingsRouteFor } from "../settings/settingsManifest";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import type { ModelPickerSelection } from "../shared/ModelPicker/ModelPickerContent";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { resolveDisplayedReasoningEffort } from "../shared/ModelPicker/ReasoningEffortPicker";
import { useReasoningByFamily } from "../shared/ModelPicker/useReasoningByFamily";
import { familiesFromStatus, familiesWithoutRuntime } from "../shared/ModelPicker/useProviderAuthStatus";
import { cn } from "../ui/cn";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { HomeProjectPicker, type HomeProjectAction } from "./HomeProjectPicker";
import {
  homePickKey,
  homePickLabel,
  type HomeExecutionPick,
  type HomePickerSelection,
  type HomeProjectPickerGroups,
} from "./homeProjectPickerModel";

export type HomeComposerSubmitPayload = {
  text: string;
  modelId: string | null;
  attachments: readonly AgentChatFileRef[];
  target: HomePickerSelection;
  launch: HomePromptLaunch;
  /** An existing lane to send into; null starts a new lane or uses Primary (`launch.laneMode`). */
  laneId: string | null;
};

const NO_ATTACHMENTS: AgentChatFileRef[] = [];
const NO_LANES: LaneSummary[] = [];
const noop = () => {};
const searchNothing = async () => [];

/** The Work shelf's lane trigger, without its own lane list: Home only chooses new or Primary. */
const SHELF_TRIGGER_CLASS = cn(
  "ade-lane-trigger inline-flex h-7 min-w-0 shrink items-center gap-1.5 rounded-md border-0 bg-transparent px-2",
  "font-sans text-[11px] font-medium text-muted-fg/75 transition-colors duration-100",
  "hover:bg-fg/[0.06] hover:text-fg/85 data-[open=true]:bg-fg/[0.06] data-[open=true]:text-fg/85 disabled:opacity-40",
);

/** "new-lane", "primary", or an existing lane's id. */
type HomeLaneChoice = "new-lane" | "primary" | { laneId: string };

function laneChoiceKey(choice: HomeLaneChoice): string {
  return typeof choice === "string" ? choice : `lane:${choice.laneId}`;
}

function LanePicker({ value, cloud, lanes, disabled, onChange }: {
  value: HomeLaneChoice;
  cloud: boolean;
  /** The project's other lanes on the chosen computer, newest first. */
  lanes: readonly LaneSummary[];
  disabled: boolean;
  onChange: (value: HomeLaneChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const options: Array<{ value: HomeLaneChoice; label: string; detail: string | null; icon: typeof GitFork; color?: string | null; disabled?: boolean }> = [
    { value: "new-lane", label: "New lane", detail: "New branch and worktree", icon: GitFork },
    {
      value: "primary",
      label: "Primary",
      detail: cloud ? `Each ${BRAND.CLOUD_NAME} chat starts its own lane` : "The project's current checkout",
      icon: GitBranch,
      disabled: cloud,
    },
    ...lanes.map((lane) => {
      const branch = lane.branchRef.replace(/^refs\/heads\//, "");
      return {
        value: { laneId: lane.id } as HomeLaneChoice,
        label: lane.name,
        // The branch, when the lane's name does not already say it.
        detail: branch && branch !== lane.name ? branch : null,
        icon: GitBranch,
        color: lane.color,
      };
    }),
  ];
  const selectedKey = laneChoiceKey(value);
  const current = options.find((option) => laneChoiceKey(option.value) === selectedKey) ?? options[0];
  const Icon = current.icon;
  const row = (option: (typeof options)[number]) => (
    <DropdownMenu.Item
      key={laneChoiceKey(option.value)}
      disabled={option.disabled}
      className={cn(MENU_ITEM_CLASS, "text-[12px] outline-none data-[disabled]:opacity-45")}
      onSelect={() => onChange(option.value)}
    >
      {option.color ? (
        <span aria-hidden className="mx-[3px] h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: option.color }} />
      ) : (
        <option.icon size={13} aria-hidden className="shrink-0 text-muted-fg" />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-fg/90">{option.label}</span>
        {option.detail ? <span className="truncate text-[11px] text-muted-fg">{option.detail}</span> : null}
      </span>
      <Check size={12} weight="bold" aria-hidden className={cn("shrink-0 text-fg/80", laneChoiceKey(option.value) === selectedKey ? "visible" : "invisible")} />
    </DropdownMenu.Item>
  );
  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen} modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" disabled={disabled} data-open={open ? "true" : "false"} aria-label={`Lane: ${current.label}`} className={SHELF_TRIGGER_CLASS}>
          <Icon size={13} aria-hidden className="shrink-0" />
          <span className="min-w-0 max-w-[160px] truncate">{current.label}</span>
          <CaretDown size={9} weight="bold" aria-hidden className="shrink-0 opacity-60" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          side="bottom"
          sideOffset={6}
          avoidCollisions={false}
          collisionPadding={12}
          className={cn(POPOVER_SURFACE_CLASS, "flex w-[260px] flex-col overflow-hidden p-1 font-sans")}
          style={{ zIndex: Z_LAYERS.popover, maxHeight: "min(380px, var(--radix-dropdown-menu-content-available-height))" }}
        >
          {options.slice(0, 2).map(row)}
          {lanes.length > 0 ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px shrink-0 bg-fg/[0.07]" />
              <DropdownMenu.Label className={MENU_LABEL_CLASS}>Lanes</DropdownMenu.Label>
              <div className={cn(MENU_SCROLL_CLASS, "min-h-0 flex-1 overflow-y-auto")}>
                {options.slice(2).map(row)}
              </div>
            </>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function resolveHomeDefaultModel(args: {
  seedModelId: string | null;
  recents: readonly string[];
  aiStatus: AiSettingsStatus | null;
  freeModels: ReturnType<typeof useCloudAccount> extends infer T
    ? T extends { freeModels?: infer F } ? F : null
    : null;
  webMode: boolean;
  isCloudTarget: boolean;
}): string {
  const { seedModelId, recents, aiStatus, freeModels, webMode, isCloudTarget } = args;
  const availableIds = aiStatus?.availableModelIds ?? [];
  const availableSet = availableIds.length > 0 ? new Set(availableIds) : null;
  const nothingSignedIn = aiStatus?.freeModels?.nothingSignedIn === true;

  if (nothingSignedIn || (webMode && isCloudTarget && availableIds.length === 0)) {
    const daexFreeIds = ADE_FREE_MODELS.map((model) => model.id);
    const listedIds = [...new Set([...availableIds, ...daexFreeIds])];
    const cloudPick = cloudChatFreeDefaultModelId({ freeModels: freeModels ?? null, listedModelIds: listedIds });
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

  // The account's last launch: the model a new Work chat opens on.
  for (const candidate of [seedModelId, ...recents]) {
    if (candidate && (!availableSet || availableSet.has(candidate))) return candidate;
  }
  const appDefault = getAppDefaultModelDescriptor()?.id ?? "";
  if (appDefault && (!availableSet || availableSet.has(appDefault))) return appDefault;
  return availableIds[0] ?? appDefault;
}

/** The account's last launch as native controls: what a new Work chat starts on. */
function controlsFromLaunchDefaults(defaults: AgentChatLaunchDefaults | null): NativeControlState {
  const base = defaultNativeControls();
  if (!defaults) return base;
  const pick = <K extends keyof NativeControlState>(key: K, value: NativeControlState[K] | null | undefined) => {
    if (value != null) base[key] = value;
  };
  pick("interactionMode", defaults.interactionMode);
  pick("claudePermissionMode", defaults.claudePermissionMode);
  pick("codexApprovalPolicy", defaults.codexApprovalPolicy);
  pick("codexSandbox", defaults.codexSandbox);
  pick("codexConfigSource", defaults.codexConfigSource);
  pick("opencodePermissionMode", defaults.opencodePermissionMode);
  pick("droidPermissionMode", defaults.droidPermissionMode);
  pick("copilotPermissionMode", defaults.copilotPermissionMode);
  pick("musePermissionMode", defaults.musePermissionMode);
  pick("devinPermissionMode", defaults.devinPermissionMode);
  pick("cursorModeId", defaults.cursorModeId);
  return base;
}

/**
 * The controls a provider's chat reads. Work checks each sent field before it
 * sends, so Home sends only these, never the whole set (Cursor's config
 * values are an object and would never compare equal).
 */
function providerControls(provider: string, controls: NativeControlState): Partial<NativeControlState> {
  switch (provider) {
    case "claude":
      return { interactionMode: controls.interactionMode, claudePermissionMode: controls.claudePermissionMode };
    case "codex":
      return {
        codexApprovalPolicy: controls.codexApprovalPolicy,
        codexSandbox: controls.codexSandbox,
        codexConfigSource: controls.codexConfigSource,
      };
    case "cursor":
      return { cursorModeId: controls.cursorModeId };
    case "droid":
      return { droidPermissionMode: controls.droidPermissionMode };
    case "copilot":
      return controls.copilotPermissionMode ? { copilotPermissionMode: controls.copilotPermissionMode } : {};
    case "muse":
      return { interactionMode: controls.interactionMode, musePermissionMode: controls.musePermissionMode };
    case "devin":
      return {
        opencodePermissionMode: controls.opencodePermissionMode,
        ...(controls.devinPermissionMode ? { devinPermissionMode: controls.devinPermissionMode } : {}),
      };
    default:
      return { opencodePermissionMode: controls.opencodePermissionMode };
  }
}

/**
 * Home's prompt box: the Work New Chat composer itself (`AgentChatComposer`),
 * with the Work launch shelf under it. Home adds only the project choice; the
 * chat opens in Work with the same model, permission, effort, files and lane.
 */
export default function HomeComposer({
  groups,
  selected,
  onSelectTarget,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onProjectAction,
  onSubmit,
  draft: controlledDraft,
  onDraftChange,
  attachments: controlledAttachments,
  onAttachmentsChange,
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
  onProjectAction: (intent: HomeProjectAction) => void;
  onSubmit: (payload: HomeComposerSubmitPayload) => Promise<boolean> | boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  attachments?: AgentChatFileRef[];
  onAttachmentsChange?: (updater: AgentChatFileRef[] | ((current: AgentChatFileRef[]) => AgentChatFileRef[])) => void;
  submitting?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const navigate = useNavigate();
  const chatFontSizePx = useAppStore((s) => s.chatFontSizePx);
  const chatTranscriptDensity = useAppStore((s) => s.chatTranscriptDensity);
  const chatChromeTint = useAppStore((s) => s.chatChromeTint);
  // A project config can turn this off in Work; Home has no project yet, so it uses the default.
  const sendOnEnter = true;
  const appearanceStyle = useMemo(
    () => buildChatAppearanceRootStyle({ chatFontSizePx, transcriptDensity: chatTranscriptDensity }),
    [chatFontSizePx, chatTranscriptDensity],
  );

  const [uncontrolledDraft, setUncontrolledDraft] = useState("");
  const [uncontrolledAttachments, setUncontrolledAttachments] = useState<AgentChatFileRef[]>(NO_ATTACHMENTS);
  const draft = controlledDraft ?? uncontrolledDraft;
  const attachments = controlledAttachments ?? uncontrolledAttachments;
  const setDraft = useCallback((next: string) => {
    if (onDraftChange) onDraftChange(next);
    else setUncontrolledDraft(next);
  }, [onDraftChange]);
  const setAttachments = useCallback((updater: AgentChatFileRef[] | ((current: AgentChatFileRef[]) => AgentChatFileRef[])) => {
    if (onAttachmentsChange) onAttachmentsChange(updater);
    else setUncontrolledAttachments(updater);
  }, [onAttachmentsChange]);

  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(() => (autoFocus ? 1 : 0));
  const [aiStatusEntry, setAiStatusEntry] = useState<{ scopeKey: string; status: AiSettingsStatus } | null>(null);
  const [machine, setMachine] = useState<{ project: string; key: string } | null>(null);
  const [laneChoice, setLaneChoice] = useState<HomeLaneChoice>("new-lane");
  const [modelChoice, setModelChoice] = useState<{
    id: string;
    options: ModelPickerSelection;
    fastTier?: FastTier | null;
  } | null>(null);
  const [effortChoice, setEffortChoice] = useState<{ modelId: string; effort: string | null } | null>(null);
  const [launchDefaults, setLaunchDefaults] = useState<AgentChatLaunchDefaults | null>(null);
  const [controls, setControls] = useState<NativeControlState>(defaultNativeControls);
  const controlsTouchedRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  // Copying files to the destination is part of the send: the box and the
  // destination stay locked until it ends, so the send matches what is shown.
  const [copyingFiles, setCopyingFiles] = useState(false);
  const locked = submitting || copyingFiles;
  const fastAllowed = useFastModeEnabled();
  const harnessPresets = useRootAppStore((state) => state.harnessPresets);
  const { recents, recordRecent } = useModelRecents();

  // A new Work chat opens on the account's last launch; Home opens on the same.
  useEffect(() => {
    let cancelled = false;
    void readAccountLaunchDefaults().then((defaults) => {
      if (cancelled || !defaults) return;
      setLaunchDefaults(defaults);
      if (!controlsTouchedRef.current) setControls(controlsFromLaunchDefaults(defaults));
    }, () => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  const updateControls = useCallback((patch: Partial<NativeControlState>) => {
    controlsTouchedRef.current = true;
    setControls((current) => ({ ...current, ...patch }));
  }, []);

  const picks = useMemo<HomeExecutionPick[]>(() => {
    if (!selected || selected.kind === "personal") return [];
    if (selected.kind === "project") return selected.picks;
    return [{ kind: "local", rootPath: selected.rootPath, binding: localBindingFromRecent(selected) }];
  }, [selected]);
  const pick = machine && machine.project === selected?.id
    ? picks.find((candidate) => homePickKey(candidate) === machine.key)
    : picks[0];
  const isCloudTarget = pick?.kind === "cloud";
  const personal = selected?.kind === "personal";
  const cloudCatalog = useCloudModelCatalog(isCloudTarget).catalog;
  const cloudModels = useMemo(() => (isCloudTarget ? resolveAdeCloudDraftModelIds(cloudCatalog) : []), [cloudCatalog, isCloudTarget]);
  const destinationBinding = pick?.binding ?? null;
  const destinationScopeKey = destinationBinding?.key ?? DEFAULT_RUNTIME_CATALOG_SCOPE;
  // Ignore status belonging to a previous destination while the new machine loads.
  const aiStatus = aiStatusEntry?.scopeKey === destinationScopeKey ? aiStatusEntry.status : null;
  const cloudAccount = useCloudAccount(!webMode || isCloudTarget);
  // DAEX Cloud picked while the account can't start a lane (most often a free
  // plan whose credits wait for GitHub): Work's own tray above the box, with
  // its one-click way out. The typed draft and files stay; Send unlocks once
  // the account reads again.
  const cloudNotice = useMemo(
    () => (isCloudTarget ? adeCloudAccountBlock(cloudAccount, { newLane: true, personMessage: true }) : null),
    [cloudAccount, isCloudTarget],
  );

  // The project's lanes on the chosen computer, for the lane menu. DAEX Cloud
  // starts a lane for each chat, and a computer still to connect has none to read.
  const [lanesEntry, setLanesEntry] = useState<{ scopeKey: string; lanes: LaneSummary[] } | null>(null);
  const laneReadBinding = destinationBinding && !isCloudTarget && !(pick?.kind === "remote" && pick.needsConnection)
    ? destinationBinding
    : null;
  useEffect(() => {
    if (!laneReadBinding) return undefined;
    let cancelled = false;
    const scopeKey = laneReadBinding.key;
    listLanesCoalesced({}, { projectRoot: laneReadBinding.rootPath ?? null, pin: laneReadBinding }).then(
      (rows) => {
        if (cancelled) return;
        const others = rows
          .filter((lane) => lane.laneType !== "primary" && !lane.archivedAt)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        setLanesEntry({ scopeKey, lanes: others });
      },
      () => {
        if (!cancelled) setLanesEntry({ scopeKey, lanes: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [laneReadBinding]);
  const destinationLanes = lanesEntry && laneReadBinding && lanesEntry.scopeKey === laneReadBinding.key
    ? lanesEntry.lanes
    : NO_LANES;

  // Another destination has another catalog: its own default applies again.
  useEffect(() => {
    setModelChoice(null);
    setEffortChoice(null);
    setCopyError(null);
  }, [destinationScopeKey]);

  useEffect(() => {
    if (isCloudTarget || (webMode && (!pick || pick.needsConnection))) {
      setAiStatusEntry(null);
      return undefined;
    }
    let cancelled = false;
    const requestedScopeKey = destinationScopeKey;
    void getAiStatusCached({ projectRoot: destinationBinding?.rootPath ?? null, pin: destinationBinding })
      .then((status) => {
        if (!cancelled) setAiStatusEntry({ scopeKey: requestedScopeKey, status });
      })
      .catch(() => {
        if (!cancelled) setAiStatusEntry((current) => (current?.scopeKey === requestedScopeKey ? null : current));
      });
    return () => {
      cancelled = true;
    };
  }, [destinationBinding, destinationScopeKey, isCloudTarget, pick, webMode]);

  // Nothing signed in on desktop: list OpenCode Zen / DAEX Free Models once.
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

  const defaultModelId = useMemo(() => resolveHomeDefaultModel({
    seedModelId: launchDefaults?.modelId ?? null,
    recents,
    aiStatus,
    freeModels: cloudAccount?.freeModels ?? null,
    webMode,
    isCloudTarget,
  }), [aiStatus, cloudAccount?.freeModels, isCloudTarget, launchDefaults?.modelId, recents, webMode]);
  const effectiveModelId = modelChoice?.id ?? (isCloudTarget && !cloudModels.includes(defaultModelId)
    ? defaultCloudModel(cloudCatalog)?.modelId ?? defaultModelId
    : defaultModelId);
  const descriptor = resolveScopedModelDescriptor(effectiveModelId, destinationScopeKey);
  const preset = useMemo(
    () => resolveHarnessLaunchTarget(modelChoice?.options.presetId, harnessPresets, destinationScopeKey),
    [modelChoice?.options.presetId, harnessPresets, destinationScopeKey],
  );
  const provider = preset?.harness ?? (descriptor ? resolveProviderGroupForModel(descriptor) : "opencode");
  // The level the effort control shows, resolved as Work resolves it, so the
  // launch Work checks before sending is the same one Home sent.
  const reasoningDescriptor = resolveScopedModelDescriptor(
    preset ? reasoningModelIdForLaunchTarget(preset) : effectiveModelId,
    destinationScopeKey,
  );
  const reasoningTiers = useMemo(
    () => harnessEffortTiers(preset?.harness, preset?.reasoningTiers?.length
      ? preset.reasoningTiers
      : reasoningDescriptor?.reasoningTiers ?? []) ?? [],
    [preset?.harness, preset?.reasoningTiers, reasoningDescriptor?.reasoningTiers],
  );
  const { getReasoningForFamily } = useReasoningByFamily();
  const seededEffort = launchDefaults && launchDefaults.modelId === effectiveModelId ? launchDefaults.reasoningEffort : null;
  const reasoningEffort = resolveDisplayedReasoningEffort({
    tiers: reasoningTiers,
    explicitEffort: effortChoice?.modelId === effectiveModelId ? effortChoice.effort : seededEffort,
    rememberedForFamily: reasoningDescriptor ? getReasoningForFamily(reasoningDescriptor.family) ?? null : null,
    modelDefault: reasoningDescriptor?.defaultReasoningEffort ?? null,
  });
  const fastMode = fastAllowed && Boolean(modelChoice?.options.fastMode);
  const chosenLane = typeof laneChoice === "object" && !isCloudTarget
    ? destinationLanes.find((lane) => lane.id === laneChoice.laneId) ?? null
    : null;
  const laneMode = !selected || personal
    ? null
    : chosenLane ? null : laneChoice === "primary" && !isCloudTarget ? "primary" : "new-lane";
  const laneControlValue: HomeLaneChoice = chosenLane ? { laneId: chosenLane.id } : laneMode ?? "new-lane";

  // Work's chat colors and the model's accent, as the Work new-chat surface sets them.
  const surfaceStyle = useMemo(() => chatSurfaceVars("standard", chatAccentForRenderedChat({
    modelFamily: descriptor?.family ?? null,
    modelColor: descriptor?.color ?? null,
  }), { chromeTint: chatChromeTint }), [chatChromeTint, descriptor?.color, descriptor?.family]);

  const providerAuthStatus = useMemo(() => {
    if (aiStatus) return familiesFromStatus(aiStatus);
    if (!isCloudTarget) return undefined;
    const auth: ReturnType<typeof familiesFromStatus> = {};
    for (const id of cloudModels) {
      const model = resolveScopedModelDescriptor(id, destinationScopeKey);
      if (model) auth[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
    }
    return auth;
  }, [aiStatus, cloudModels, destinationScopeKey, isCloudTarget]);
  const providerRuntimeMissing = useMemo(() => (aiStatus ? familiesWithoutRuntime(aiStatus) : undefined), [aiStatus]);

  // Files save where the chat will run, as they do in a Work draft. With no
  // destination yet, desktop keeps them on this computer.
  const attachmentBinding = destinationBinding && !(pick?.kind === "remote" && pick.needsConnection) ? destinationBinding : null;
  // Files stay on this device, and Work saves them when it sends, for a
  // destination this window can't write to yet: a local project with no open
  // tab, or DAEX Cloud (a lane's own computer, made by the send).
  const openTabRoots = useAppStore((state) => state.openProjectTabRoots);
  const holdFilesOnDevice = isCloudTarget || (destinationBinding?.kind === "local"
    && !openTabRoots.some((root) => arePathsEqual(root, destinationBinding.rootPath)));
  const attachmentUnavailable = webMode && !attachmentBinding
    ? (selected ? "Files can be added once this computer is connected." : "Pick a project to add files.")
    : null;

  const triggerSend = async () => {
    if (sendInFlightRef.current || locked) return;
    const text = draft;
    if (!text.trim() && attachments.length === 0) return;
    // No destination yet: open the picker and keep the draft.
    if (!selected || (!personal && !pick)) {
      setProjectMenuOpen(true);
      return;
    }
    sendInFlightRef.current = true;
    try {
      // A file saved on another computer (picked before the destination
      // changed) is copied to the destination first, as a Work draft does on
      // a machine switch. Work then finds every path on its own computer.
      let sentAttachments: readonly AgentChatFileRef[] = attachments;
      if (destinationBinding) {
        const destinationMachine = machineIdForBinding(destinationBinding);
        const elsewhere = attachments.filter((attachment): attachment is AgentChatLocalFileRef => (
          attachment.type !== "image-url"
          && !isPortableDraftAttachment(attachment)
          && machineIdForBinding(attachmentMachine(attachment.path)) !== destinationMachine
        ));
        if (elsewhere.length > 0) {
          setCopyingFiles(true);
          try {
            const copies = await Promise.all(elsewhere.map(async (attachment) => {
              const [copy] = await copyDraftAttachmentsToMachine({
                attachments: [attachment],
                sourceBinding: attachmentMachine(attachment.path),
                targetBinding: destinationBinding,
              });
              return [attachment.path, copy] as const;
            }));
            const moved = new Map(copies);
            sentAttachments = attachments.map((attachment) => moved.get(attachment.path) ?? attachment);
            setAttachments([...sentAttachments]);
          } catch (error) {
            setCopyError(`Couldn't copy the files to ${homePickLabel(pick!)}: ${error instanceof Error ? error.message : String(error)}. Attach them again.`);
            return;
          } finally {
            setCopyingFiles(false);
          }
        }
      }
      setCopyError(null);
      const remoteOrCloud = destinationBinding?.kind === "remote";
      // A computer or Cloud whose catalog Home has not read picks its own default.
      const submittedModelId = modelChoice?.id
        ?? (!remoteOrCloud || aiStatus != null || cloudModels.includes(effectiveModelId) ? (effectiveModelId || null) : null);
      const ok = await onSubmit({
        text,
        modelId: submittedModelId,
        attachments: sentAttachments,
        target: selected,
        launch: {
          ...(modelChoice?.options ?? { fastMode: false }),
          pick: pick ?? null,
          laneMode,
          permissionMode: submittedModelId
            ? {
              provider,
              value: readUnifiedPermissionFromNativeControls(submittedModelId, controls),
              controls: providerControls(provider, controls),
            }
            : null,
          reasoningEffort,
          fastMode,
          fastTier: fastMode ? modelChoice?.fastTier ?? null : null,
          serviceTier: fastAllowed ? modelChoice?.options.serviceTier ?? (fastMode ? "fast" : null) : null,
        },
        laneId: chosenLane?.id ?? null,
      });
      if (ok) {
        if (submittedModelId) recordRecent(submittedModelId);
        setDraft("");
        setAttachments([]);
      }
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const placeholder = selected == null
    ? (webMode && !hasOwnComputer ? "Pick a GitHub repo, then ask anything" : "Pick a project, then ask anything")
    : selected.kind === "personal"
      ? "Ask anything"
      : `Ask anything about ${selected.displayName}`;

  const machineOptions = useMemo<DraftMachineOption[]>(() => picks.map((candidate) => ({
    id: homePickKey(candidate),
    name: homePickLabel(candidate),
    kind: candidate.kind === "cloud" ? "cloud" : "machine",
    cloudProvider: candidate.kind === "cloud" ? "cloud" : undefined,
    detail: candidate.kind === "cloud" ? "A cloud computer for each lane" : candidate.binding.rootPath,
    separatorBefore: candidate.kind === "cloud" && picks.some((other) => other.kind !== "cloud"),
  })), [picks]);

  return (
    <ChatChromeTintContext.Provider value={chatChromeTint}>
    <div
      className={cn("ade-home-composer flex w-full min-w-0 flex-col items-center gap-3", className)}
      data-testid="home-composer"
      data-chat-empty-state=""
      data-chat-chrome-tint={chatChromeTint}
      style={surfaceStyle}
    >
      <ChatRuntimeScopeProvider pin={attachmentBinding} binding={attachmentBinding} laneId={null} sessionId={null}>
        <div data-chat-composer-wrapper data-chat-appearance-root style={appearanceStyle} className="relative z-10 w-full shrink-0">
          <AgentChatComposer
            focusRequest={focusRequest}
            shouldAutofocus={autoFocus}
            modelId={effectiveModelId}
            availableModelIds={isCloudTarget ? cloudModels : aiStatus?.availableModelIds}
            skipRuntimeCatalogFilter={isCloudTarget}
            openCodeAssumed={isCloudTarget}
            offersAdeFreeModels
            providerAuthStatus={providerAuthStatus}
            providerRuntimeMissing={providerRuntimeMissing}
            modelRuntimePin={destinationBinding}
            catalogScopeKey={destinationScopeKey}
            activeHarnessPresetId={preset?.presetId ?? null}
            onOpenHarnessSettings={() => navigate(settingsRouteFor("agents.harnesses"))}
            onOpenAiSettings={(family) => {
              if (!family) {
                navigate(settingsRouteFor("agents.harnesses"));
                return;
              }
              void import("../chat/ProviderSignInCard").then(({ providerSettingsEntryId }) => navigateToAppTarget({
                kind: "settings",
                entryId: providerSettingsEntryId(family),
                machineId: machineIdForBinding(destinationBinding),
              }));
            }}
            reasoningEffort={reasoningEffort}
            fastMode={fastMode}
            fastTier={fastMode ? modelChoice?.fastTier ?? null : null}
            fastModeAllowed={fastAllowed}
            onFastModeLocked={() => navigate(settingsRouteFor("chat.fast-mode"))}
            draft={draft}
            attachments={attachments}
            composerMachineBinding={attachmentBinding}
            holdFilesOnDevice={holdFilesOnDevice}
            attachmentPersistenceUnavailableReason={attachmentUnavailable}
            allowAttachmentOnlySubmit
            pendingInput={null}
            turnActive={false}
            sendOnEnter={sendOnEnter}
            busy={false}
            inputLockMessage={copyingFiles ? "Copying files…" : submitting ? "Opening your chat…" : null}
            modelSelectionLocked={locked}
            effortSelectionLocked={locked}
            permissionModeLocked={locked}
            sendBlockedReason={cloudNotice?.tone === "blocked" ? cloudNotice.message : null}
            aboveComposerSlot={copyError ? (
              <p role="alert" className="px-1 pb-1 text-left text-[12px] text-red-300">{copyError}</p>
            ) : cloudNotice ? (
              <AdeCloudTray notice={cloudNotice} onAction={(action) => runAdeCloudTrayAction(action, navigate, "home_composer")} />
            ) : null}
            sessionProvider={provider}
            interactionMode={controls.interactionMode}
            claudePermissionMode={controls.claudePermissionMode}
            codexApprovalPolicy={controls.codexApprovalPolicy}
            codexSandbox={controls.codexSandbox}
            codexConfigSource={controls.codexConfigSource}
            opencodePermissionMode={controls.opencodePermissionMode}
            droidPermissionMode={controls.droidPermissionMode}
            copilotPermissionMode={controls.copilotPermissionMode}
            musePermissionMode={controls.musePermissionMode}
            devinPermissionMode={controls.devinPermissionMode}
            messagePlaceholder={placeholder}
            onModelChange={(id, options) => {
              setModelChoice({ id, options: options ?? { fastMode: false }, fastTier: modelChoice?.fastTier ?? null });
              recordRecent(id);
              return true;
            }}
            onReasoningEffortChange={(effort) => setEffortChoice({ modelId: effectiveModelId, effort })}
            onFastModeChange={(enabled, tier) => setModelChoice({
              id: effectiveModelId,
              options: { ...(modelChoice?.options ?? { fastMode: false }), fastMode: enabled },
              fastTier: tier ?? null,
            })}
            onDraftChange={(value) => setDraft(value)}
            onClearDraft={() => setDraft("")}
            onSubmit={() => void triggerSend()}
            onInterrupt={noop}
            onApproval={noop}
            onAddAttachment={(attachment) => setAttachments((current) => (
              current.some((entry) => entry.path === attachment.path) ? current : [...current, attachment]
            ))}
            onRemoveAttachment={(path) => setAttachments((current) => current.filter((entry) => entry.path !== path))}
            onSearchAttachments={searchNothing}
            onInteractionModeChange={(interactionMode) => updateControls({ interactionMode })}
            onClaudeModeChange={(mode) => updateControls({
              interactionMode: mode === "plan" ? "plan" : "default",
              claudePermissionMode: mode,
            })}
            onCodexPresetChange={(next) => updateControls(next)}
            onOpenCodePermissionModeChange={(opencodePermissionMode) => updateControls({ opencodePermissionMode })}
            onDroidPermissionModeChange={(droidPermissionMode) => updateControls({ droidPermissionMode })}
            onCopilotPermissionModeChange={(copilotPermissionMode) => updateControls({ copilotPermissionMode })}
            onMusePermissionModeChange={(musePermissionMode, interactionMode) => updateControls({ musePermissionMode, interactionMode })}
            onDevinPermissionModeChange={(devinPermissionMode) => updateControls({
              devinPermissionMode,
              opencodePermissionMode: openCodePermissionModeForDevin(devinPermissionMode),
            })}
            onCursorModeChange={(cursorModeId) => updateControls({ cursorModeId })}
          />
        </div>
      </ChatRuntimeScopeProvider>

      {/* Work's launch shelf: where the chat runs, tucked under the prompt box. */}
      <div className="ade-chat-launch-shelf w-[calc(100%-6rem)] shrink-0" role="group" aria-label="Chat destination">
        <SceneFrost />
        <div className="flex min-w-0 items-center gap-1">
          <HomeProjectPicker
            open={projectMenuOpen}
            onOpenChange={setProjectMenuOpen}
            groups={groups}
            selected={selected}
            disabled={locked}
            onSelect={(target) => {
              setMachine(null);
              setLaneChoice("new-lane");
              onSelectTarget(target);
            }}
            webMode={webMode}
            hasOwnComputer={hasOwnComputer}
            showChatWithoutProject={showChatWithoutProject}
            onProjectAction={onProjectAction}
            onClosed={() => setFocusRequest((current) => current + 1)}
          />
          {selected && !personal && pick ? (
            <>
              <DraftMachinePicker
                machines={machineOptions}
                selectedMachineId={homePickKey(pick)}
                onChange={(key) => {
                  setMachine({ project: selected.id, key });
                  // Lanes belong to one computer's copy.
                  if (typeof laneChoice === "object") setLaneChoice("new-lane");
                }}
                disabled={locked}
                side="bottom"
                menuLabel="Run on"
                showWhenSingle
              />
              <LanePicker
                value={laneControlValue}
                cloud={isCloudTarget}
                lanes={destinationLanes}
                disabled={locked}
                onChange={setLaneChoice}
              />
            </>
          ) : null}
        </div>
      </div>
    </div>
    </ChatChromeTintContext.Provider>
  );
}
