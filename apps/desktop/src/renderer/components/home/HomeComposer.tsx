import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { CaretDown, Check, DownloadSimple, GitBranch, GitFork, Terminal } from "@phosphor-icons/react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { isConnectionRoute } from "../../../shared/connectionRoute";
import { isConnectionHarness } from "../../../shared/connectionPreferences";
import {
  EMPTY_PAYER,
  applyHomeGrokModelPick,
  buildHomeGrokSubmitLaunch,
  resolveHomeGrokBilling,
  workDraftDefault,
  workPayerProblem,
  type HomeGrokChoice,
} from "../chat/workDraftConnections";
import { useLaunchConnections } from "../../hooks/useLaunchConnections";
import { pickerConnectionRetryKeptSeparate } from "../shared/ModelPicker/pickerConnections";
import { useCloudLaunchKeys } from "../../hooks/useCloudLaunchKeys";
import { connectionProblem, readConnectionId } from "../../lib/connectionLaunch";
import { useLocalMachineKey } from "../../lib/remoteWorkPins";
import { useAccountScope } from "../../state/accountScopedStorage";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { CLOUD_LAUNCH_MAX_FILE_BYTES } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { laneDisplayName, PRIMARY_LANE_DISPLAY_NAME } from "../../../shared/laneDisplayName";
import { ADE_FREE_DEFAULT_MODEL_IDS, computerRunsAdeFreeModel, isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { harnessEffortTiers } from "../../../shared/harnessPresets";
import {
  cloudChatFreeDefaultModelId,
  type CloudFreeModelsFacts,
  FREE_MODEL_FALLBACK_DEFAULT_ID,
  isFreeModelId,
  daexFreeModelsRunNow,
  pickFreeDefaultModelId,
  pickOpenCodeZenFallbackModelId,
  zenFreeDefaultModelId,
} from "../../../shared/freeModels";
import { decodeOpenCodeRegistryId, getAppDefaultModelDescriptor, resolveProviderGroupForModel, type FastTier } from "../../../shared/modelRegistry";
import { isOpenCodeApiConnectionProviderId } from "../../../shared/apiConnections";
import type { AgentChatFileRef, AgentChatLaunchDefaults, AiSettingsStatus, LaneSummary } from "../../../shared/types";
import { captureError } from "../../../shared/sentry/capture";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { runActionChunkImport } from "../../lib/actionChunkImport";
import { arePathsEqual } from "../../lib/pathUtils";
import { listLanesCoalesced } from "../../lib/laneReadCache";
import type { NativeControlState } from "../../lib/draftLaunchJobs";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import {
  beginPendingHomeOperation,
  clearPendingHomeOperation,
  type HomePromptHandoffAction,
  type HomePromptLaunch,
} from "../../lib/homePromptHandoff";
import { accountProjectListUserId } from "../../state/accountProjectListClient";
import {
  defaultNativeControls,
  openCodePermissionModeForDevin,
  readUnifiedPermissionFromNativeControls,
} from "../../lib/nativeLaunchControls";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { remoteTargetMachineKeyNow, useRemoteTargetVersion } from "../../state/projectMachines";
import { useAdeCloudAccess } from "../../state/cloudAccess";
import { useCloudAccount, useCloudAccountReadFailed } from "../../state/cloudAccountStore";
import { confirmFreeModelSend } from "../chat/freeModelSendConsent";
import { toastFreeModelsAdsOff } from "../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { defaultCloudModel, resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { ACCOUNT_MACHINE_TARGET_PREFIX, localBindingFromRecent } from "../app/projectTabGrouping";
import { AgentChatComposer, LiveDraftComposer } from "../chat/AgentChatComposer";
import type { ComposerDraftStore } from "../chat/chatLiveEvents";
import { adeCloudAccountBlock, runAdeCloudTrayAction, type AdeCloudTrayAction, type AdeCloudTrayNotice } from "../chat/useAdeCloudDraft";
import type { CloudGitPreflight } from "../../../shared/cloudGitCredential";
import { askToPublishToGitHub } from "../projects/accountProjectCopies";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { extractError } from "../../lib/format";
import { readAccountLaunchDefaults } from "../chat/accountLaunchDefaults";
import { buildChatAppearanceRootStyle, ChatChromeTintContext } from "../chat/chatAppearance";
import { chatAccentForRenderedChat, chatSurfaceVars } from "../chat/chatSurfaceTheme";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { DraftMachinePicker, type DraftMachineOption } from "../chat/DraftMachinePicker";
import { useHomeFreePick } from "./homeFreePick";
import { useCloudNothingSignedIn } from "./useCloudNothingSignedIn";
import { useSitePromptSend } from "./useSitePrompt";
import { noteSitePromptSent, sendSitePromptOnceReady, sitePromptInBox, stopSitePromptSend } from "../../lib/sitePromptBox";
import { captureWebSitePrompt } from "../../webclient/preConnectAnalytics";
import { CloudSizeButton } from "../chat/AdeCloudComposerParts";
import { cloudCatalogOf, cloudHoursLeftMilli } from "../../../shared/adeCloud";
import { cloudOfferedSize, cloudTiers, type CloudSizeId } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf } from "../../../shared/cloudAdPriceWords";
import { cloudMacOfferOf, type CloudComputerOs } from "../../../shared/cloudMac";
import { localComputerNoun } from "../../lib/projectActions";
import { SceneFrost } from "../../scene/SceneFrost";
import { settingsRouteFor } from "../settings/settingsManifest";
import { useOpenSettingsRoute } from "../settings/useOpenSettingsRoute";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import type { GrokBillingControl, ModelPickerSelection } from "../shared/ModelPicker/ModelPickerContent";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { resolveDisplayedReasoningEffort } from "../shared/ModelPicker/ReasoningEffortPicker";
import { useReasoningByFamily } from "../shared/ModelPicker/useReasoningByFamily";
import { familiesFromStatus, familiesWithoutRuntime } from "../shared/ModelPicker/useProviderAuthStatus";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { MENU_ITEM_CLASS, MENU_LABEL_CLASS, MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";
import { HomeProjectPicker, type HomeProjectAction } from "./HomeProjectPicker";
import { HOME_SEND_ON_ENTER } from "./homeSendKey";
import { HOME_CLOUD_OPTION_ID, HOME_NEW_LOCAL_OPTION_ID, HomeCloudSlot, homeCloudGate, useHomeCloudRepoAccess, useHomeCloudTarget, type HomeMachineChoice } from "./homeCloudTarget";
import {
  captureHomePromptFunnel,
  captureHomePromptSent,
  coarseHomeModelFamily,
  homeLaunchRejectionReason,
} from "./homeAnalytics";
import { useHomeComposerDraftStore } from "./homeLayout";
import type { HomePromptDestination } from "../../../shared/types/productAnalytics";
import { HOME_SHELF_TRIGGER_CLASS } from "./homeShelfStyles";
import { showToast } from "../app/toast/toastStore";
import {
  HOME_PROJECTLESS_CHAT_LABEL,
  homePickerPlaceholder,
  homePickKey,
  homePickLabel,
  type HomeExecutionPick,
  type HomePickerSelection,
  type HomePickerProjectItem,
} from "./homeProjectPickerModel";

export type HomeComposerSubmitPayload = {
  text: string;
  modelId: string | null;
  attachments: readonly AgentChatFileRef[];
  target: HomePickerSelection;
  launch: HomePromptLaunch;
  /** An existing lane to send into; null starts a new lane or uses the Main checkout (`launch.laneMode`). */
  laneId: string | null;
  /** Opens Shell or Import in the destination Work pane instead of submitting a prompt. */
  action?: HomePromptHandoffAction;
  /** Fired once Work actually accepts and submits the launch (for telemetry and draft clear). */
  onLaunchAccepted?: () => void;
  /** Fired if Work cancels or blocks automatic launch submission. */
  onLaunchRejected?: (reason: string | null) => void;
};

const NO_ATTACHMENTS: AgentChatFileRef[] = [];
/** Deferred clear so leaving Home drops an unused Settings › Providers model ask without tripping StrictMode's dev remount. */
let clearRequestedModelTimer: number | null = null;
/** A failed model status read is tried this many times, this far apart (times the try). */
const AI_STATUS_READ_ATTEMPTS = 3;
const AI_STATUS_RETRY_MS = 1_500;
/** Run on's one row for a projectless chat: it runs on the person's own computer. */
const HOME_PERSONAL_OPTION_ID = "home-personal";
const NO_LANES: LaneSummary[] = [];
const NOOP_DRAFT_SUBSCRIBE = () => () => {};
const noop = () => {};
const searchNothing = async () => [];

/** "new-lane", "primary", or an existing lane's id. */
type HomeLaneChoice = "new-lane" | "primary" | { laneId: string };

function laneChoiceKey(choice: HomeLaneChoice): string {
  return typeof choice === "string" ? choice : `lane:${choice.laneId}`;
}

function LanePicker({ value, cloud, allowPrimaryOnCloud = false, lanes, lanesLoading, lanesFailed, onRetryLanes, disabled, onChange }: {
  value: HomeLaneChoice;
  cloud: boolean;
  /** True when Cloud supports Main checkout (e.g. brand-new project). */
  allowPrimaryOnCloud?: boolean;
  /** The project's other lanes on the chosen computer, newest first. */
  lanes: readonly LaneSummary[];
  /** The lanes are being read (a first read or a retry). */
  lanesLoading: boolean;
  /** The lanes could not be read: the menu says so, with Try again. */
  lanesFailed: boolean;
  onRetryLanes: () => void;
  disabled: boolean;
  onChange: (value: HomeLaneChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const showPrimary = !cloud || allowPrimaryOnCloud;
  const baseOptions: Array<{ value: HomeLaneChoice; label: string; detail: string | null; icon: typeof GitFork; color?: string | null }> = [
    ...(showPrimary
      ? [{
          value: "primary" as HomeLaneChoice,
          label: PRIMARY_LANE_DISPLAY_NAME,
          detail: "The project's main checkout",
          icon: GitBranch,
        }]
      : []),
    { value: "new-lane", label: "New lane", detail: "New branch and worktree", icon: GitFork },
  ];
  const laneOptions: typeof baseOptions = lanes.map((lane) => {
    const branch = lane.branchRef.replace(/^refs\/heads\//, "");
    const name = laneDisplayName(lane);
    const value: HomeLaneChoice = { laneId: lane.id };
    return {
      value,
      label: name,
      // The branch, when the lane's name does not already say it.
      detail: branch && branch !== name ? branch : null,
      icon: GitBranch,
      color: lane.color,
    };
  });
  const options = [...baseOptions, ...laneOptions];
  const selectedKey = laneChoiceKey(value);
  const current = options.find((option) => laneChoiceKey(option.value) === selectedKey) ?? options[0];
  const Icon = current.icon;
  // Progressive disclosure: on Cloud with no existing lanes and primary disallowed,
  // show a calm chip instead of a single-option dropdown.
  if (cloud && !allowPrimaryOnCloud && lanes.length === 0 && !lanesLoading && !lanesFailed) {
    return (
      <span
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 font-sans text-[11.5px] font-medium text-muted-fg"
        title="Each lane gets its own git branch and workspace"
      >
        <GitFork size={13} aria-hidden className="shrink-0 opacity-75" />
        <span className="truncate">New lane - own branch</span>
      </span>
    );
  }
  const row = (option: (typeof options)[number]) => (
    <DropdownMenu.Item
      key={laneChoiceKey(option.value)}
      className={cn(MENU_ITEM_CLASS, "text-[12px] outline-none")}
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
        <button type="button" disabled={disabled} data-open={open ? "true" : "false"} aria-label={`Lane: ${current.label}`} className={HOME_SHELF_TRIGGER_CLASS}>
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
          {baseOptions.map(row)}
          {lanesLoading ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px shrink-0 bg-fg/[0.07]" />
              <div className={cn(MENU_LABEL_CLASS, "normal-case tracking-normal")}>Loading lanes…</div>
            </>
          ) : lanesFailed ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px shrink-0 bg-fg/[0.07]" />
              <DropdownMenu.Item
                className={cn(MENU_ITEM_CLASS, "text-[12px] outline-none")}
                onSelect={(event) => {
                  event.preventDefault();
                  onRetryLanes();
                }}
              >
                <span className="min-w-0 flex-1 truncate text-muted-fg">Couldn't load this computer's lanes</span>
                <span className="shrink-0 text-[11px] text-fg/80">Try again</span>
              </DropdownMenu.Item>
            </>
          ) : laneOptions.length > 0 ? (
            <>
              <DropdownMenu.Separator className="my-1 h-px shrink-0 bg-fg/[0.07]" />
              <DropdownMenu.Label className={MENU_LABEL_CLASS}>Lanes</DropdownMenu.Label>
              <div className={cn(MENU_SCROLL_CLASS, "min-h-0 flex-1 overflow-y-auto")}>
                {laneOptions.map(row)}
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
  freeModels: CloudFreeModelsFacts | null | undefined;
  webMode: boolean;
  isCloudTarget: boolean;
  preferFreeDefault?: boolean;
  /** The account's own sign-ins and keys for DAEX Cloud, for a draft bound there. */
  cloudSignIns: { nothingSignedIn: boolean | null; reading: boolean };
  /** DAEX Cloud's own model list, for a draft bound there; empty for any other. */
  cloudModelIds: readonly string[];
  /** The chosen computer's DAEX, when it is another one: an older one lacks the newest free model. */
  computerVersion: string | null;
}): string {
  const { seedModelId, recents, aiStatus, freeModels, webMode, isCloudTarget, preferFreeDefault = false, cloudSignIns, cloudModelIds, computerVersion } = args;
  // Until this computer's model status is read, there is no default: a
  // made-up one (the app's default) would show a model nobody signed in to,
  // and send it. The box says "Loading models..." meanwhile.
  if (!aiStatus && !isCloudTarget) return "";
  const availableIds = aiStatus?.availableModelIds ?? [];
  const availableSet = availableIds.length > 0 ? new Set(availableIds) : null;
  const nothingSignedIn = aiStatus?.freeModels?.nothingSignedIn === true;

  // As a Work draft does: with no plan or key of its own, every DAEX Cloud
  // project starts on a free model, a new one and one the account already has.
  const nothingOnCloud = isCloudTarget && cloudSignIns.nothingSignedIn === true;
  const cloudStartsFree = preferFreeDefault || nothingOnCloud || (webMode && isCloudTarget && availableIds.length === 0);
  // Not known yet: no default, so a model nobody can run is never shown or sent meanwhile.
  if (isCloudTarget && !cloudStartsFree && cloudSignIns.reading) return "";
  if (cloudStartsFree || nothingSignedIn) {
    // Once DAEX Cloud's list is read, only a model on it counts, as in Work.
    const daexFreeIds = ADE_FREE_DEFAULT_MODEL_IDS.filter((id) => computerRunsAdeFreeModel(id, computerVersion)
      && (cloudModelIds.length === 0 || cloudModelIds.includes(id)));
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
    const zenFallback = pickOpenCodeZenFallbackModelId(listedIds);
    if (zenFallback) return zenFallback;
    if (listedIds.includes(FREE_MODEL_FALLBACK_DEFAULT_ID)) return FREE_MODEL_FALLBACK_DEFAULT_ID;
    if (!cloudStartsFree) return "";
  }

  // The account's last launch: the model a new Work chat opens on, when the
  // destination has it (DAEX Cloud can't run a model only a computer has).
  const runnableSet = isCloudTarget && cloudModelIds.length > 0 ? new Set(cloudModelIds) : availableSet;
  for (const candidate of [seedModelId, ...recents]) {
    if (candidate && nothingOnCloud && !isFreeModelId(candidate)) continue;
    if (candidate && (!runnableSet || runnableSet.has(candidate))) return candidate;
  }
  // No DAEX Free Model reaches this account (its country, its day's limit, or
  // the account is not read yet): OpenCode Zen's free model, as Work picks.
  // The app's default would stop a new person at a sign-in.
  if (cloudStartsFree) {
    const zenFree = zenFreeDefaultModelId(cloudModelIds);
    if (zenFree) return zenFree;
    if (nothingOnCloud) return "";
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

const FREE_MODELS_TARGET = { kind: "free" } as const;

/**
 * Home's prompt box: the Work New Chat composer itself (`AgentChatComposer`),
 * with the Work launch shelf under it. Home adds only the project choice; the
 * chat opens in Work with the same model, permission, effort, files and lane.
 */
export default function HomeComposer({
  projectItems,
  selected,
  onSelectTarget,
  onOpenTarget,
  onShelfAction,
  webMode,
  hasOwnComputer,
  showChatWithoutProject,
  onProjectAction,
  onSubmit,
  draft: controlledDraft,
  draftStore,
  onDraftChange,
  attachments: controlledAttachments,
  onAttachmentsChange,
  submitting = false,
  destinationsLoading = false,
  destinationsError = null,
  onRetryDestinations,
  sendRequested = false,
  onSendRequestTaken,
  autoFocus = false,
  firstPrompt = false,
  className,
}: {
  projectItems: readonly HomePickerProjectItem[];
  selected: HomePickerSelection | null;
  onSelectTarget: (selection: HomePickerSelection) => void;
  onOpenTarget?: (selection: HomePickerSelection) => void;
  onShelfAction?: (payload: {
    action: HomePromptHandoffAction;
    target: HomePickerSelection;
    pick: HomeExecutionPick;
    laneMode: "new-lane" | "primary" | null;
    laneId: string | null;
  }) => Promise<boolean>;
  webMode: boolean;
  hasOwnComputer: boolean;
  showChatWithoutProject: boolean;
  onProjectAction: (intent: HomeProjectAction) => void;
  onSubmit: (payload: HomeComposerSubmitPayload) => Promise<boolean> | boolean;
  draft?: string;
  draftStore?: Pick<ComposerDraftStore, "get" | "subscribe">;
  onDraftChange?: (next: string) => void;
  attachments?: AgentChatFileRef[];
  onAttachmentsChange?: (updater: AgentChatFileRef[] | ((current: AgentChatFileRef[]) => AgentChatFileRef[])) => void;
  submitting?: boolean;
  destinationsLoading?: boolean;
  destinationsError?: string | null;
  onRetryDestinations?: () => void;
  /** Home asks this box to send what it holds: Enter pressed before it loaded, or "Continue locally". */
  sendRequested?: boolean;
  onSendRequestTaken?: () => void;
  autoFocus?: boolean;
  firstPrompt?: boolean;
  className?: string;
}) {
  const navigate = useOpenSettingsRoute();
  const chatFontSizePx = useAppStore((s) => s.chatFontSizePx);
  const chatTranscriptDensity = useAppStore((s) => s.chatTranscriptDensity);
  const chatChromeTint = useAppStore((s) => s.chatChromeTint);
  // A project config can turn this off in Work; Home has no project yet, so it uses the default.
  const appearanceStyle = useMemo(
    () => buildChatAppearanceRootStyle({ chatFontSizePx, transcriptDensity: chatTranscriptDensity }),
    [chatFontSizePx, chatTranscriptDensity],
  );

  const [uncontrolledDraft, setUncontrolledDraft] = useState("");
  const [uncontrolledAttachments, setUncontrolledAttachments] = useState<AgentChatFileRef[]>(NO_ATTACHMENTS);
  const useLiveDraftStore = controlledDraft === undefined && draftStore != null;
  const draft = controlledDraft ?? uncontrolledDraft;
  const getLiveDraft = useCallback(
    () => (useLiveDraftStore ? draftStore.get() : draft),
    [draft, draftStore, useLiveDraftStore],
  );
  const storeDraftHasText = useSyncExternalStore(
    useLiveDraftStore ? draftStore.subscribe : NOOP_DRAFT_SUBSCRIBE,
    () => (useLiveDraftStore ? draftStore.get().trim().length > 0 : false),
    () => false,
  );
  const draftHasText = useLiveDraftStore ? storeDraftHasText : draft.trim().length > 0;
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
  // Send pressed with nowhere to send: one line above the box, gone once a destination is picked.
  const [sendHint, setSendHint] = useState<string | null>(null);
  const [queuedSendWhileHydrating, setQueuedSendWhileHydrating] = useState(false);

  const [focusRequest, setFocusRequest] = useState(() => (autoFocus ? 1 : 0));
  const [aiStatusEntry, setAiStatusEntry] = useState<{ scopeKey: string; status: AiSettingsStatus } | null>(null);
  // The destination whose model status could not be read after every try.
  const [aiStatusFailedScope, setAiStatusFailedScope] = useState<string | null>(null);
  const [machine, setMachine] = useState<HomeMachineChoice | null>(null);
  const [laneChoice, setLaneChoice] = useState<HomeLaneChoice>(() => (selected?.kind === "new" ? "primary" : "new-lane"));
  const [pickedCloudTierId, setCloudTierId] = useState<CloudSizeId>("small");
  const [cloudOs, setCloudOs] = useState<CloudComputerOs>("linux");
  const [localChoice, setModelChoice] = useState<{
    id: string;
    options: ModelPickerSelection;
    fastTier?: FastTier | null;
    /** Only the speed of the default was changed: another destination has its own default. */
    speedOnly?: boolean;
    /** Picked for another destination, on DAEX Cloud or a computer: it goes if this one turns out not to run it. */
    carried?: "cloud" | "computer" | null;
  } | null>(null);
  const [grokChoice, setGrokChoice] = useState<HomeGrokChoice | null>(null);
  const [effortChoice, setEffortChoice] = useState<{ modelId: string; effort: string | null } | null>(null);
  const [launchDefaults, setLaunchDefaults] = useState<AgentChatLaunchDefaults | null>(null);
  const [controls, setControls] = useState<NativeControlState>(defaultNativeControls);
  const controlsTouchedRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // The box and the destination stay locked while the send opens its chat.
  const locked = submitting;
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
    if (!selected || selected.kind === "personal" || selected.kind === "new") return [];
    if (selected.kind === "project") return selected.picks;
    return [{ kind: "local", rootPath: selected.rootPath, binding: localBindingFromRecent(selected) }];
  }, [selected]);
  const isNewProject = selected?.kind === "new";
  // When switching into a fresh New project intent, default to Main checkout and Small Linux.
  const prevSelectedKindRef = useRef<HomePickerSelection["kind"] | null>(selected?.kind ?? null);
  useEffect(() => {
    const prev = prevSelectedKindRef.current;
    prevSelectedKindRef.current = selected?.kind ?? null;
    if (selected?.kind === "new" && prev !== "new") {
      setLaneChoice("primary");
      setCloudTierId("small");
      setCloudOs("linux");
    }
  }, [selected?.kind]);
  const {
    cloudPickOfProject,
    projectOrigin,
    projectOnGithub,
    projectOnDaex,
    syntheticCloudChosen,
    pick,
    isCloudTarget,
    accountAddError,
    retryAccountAdd,
  } = useHomeCloudTarget({ webMode, selected, picks, machine, setMachine });
  const personal = selected?.kind === "personal";
  // A connection has an explicit destination. Never redirect an unavailable
  // project copy to Cloud or silently substitute the destination's default.
  const requestedModelId = useHomeComposerDraftStore((state) => state.requestedModelId);
  const requestedMachine = useHomeComposerDraftStore((state) => state.requestedMachine);
  const requestedPayer = useHomeComposerDraftStore(state => state.requestedPayer);
  const payer = requestedPayer === "invalid" ? null : requestedPayer;
  // The store is authoritative for a paid selection. A local picker option
  // cannot bring it back after the draft owner changes or the draft is cleared.
  const modelChoice = localChoice?.options.connection && localChoice.options.connection !== payer?.connection
    ? null : localChoice;
  const requestedConnection = !!requestedModelId && (!!requestedPayer || isOpenCodeApiConnectionProviderId(
    decodeOpenCodeRegistryId(requestedModelId)?.openCodeProviderId));
  const requestedPick = requestedMachine && picks.find(candidate =>
    candidate.kind === "local" ? requestedMachine === "local" :
      candidate.kind === "remote" && (candidate.targetId === ACCOUNT_MACHINE_TARGET_PREFIX + requestedMachine
        || remoteTargetMachineKeyNow(candidate.targetId) === requestedMachine));
  const requestedKey = !requestedMachine ? (cloudPickOfProject ? homePickKey(cloudPickOfProject) : HOME_CLOUD_OPTION_ID)
    : requestedPick ? homePickKey(requestedPick)
      : isNewProject && !webMode && requestedMachine === "local" ? HOME_NEW_LOCAL_OPTION_ID : null;
  useEffect(() => {
    if (clearRequestedModelTimer != null) {
      window.clearTimeout(clearRequestedModelTimer);
      clearRequestedModelTimer = null;
    }
    return () => {
      clearRequestedModelTimer = window.setTimeout(() => {
        clearRequestedModelTimer = null;
        const store = useHomeComposerDraftStore.getState();
        if (!store.requestedPayer) store.requestModel(null);
      }, 0);
    };
  }, []);
  useEffect(() => {
    if (!requestedModelId || !selected || personal || !requestedKey) return;
    setMachine(prev => prev?.project === selected.id && prev.key === requestedKey
      ? prev : { project: selected.id, key: requestedKey });
    setModelChoice(prev => prev?.id === requestedModelId && prev.options.connection === payer?.connection ? prev : null);
  }, [payer, personal, requestedKey, requestedModelId, selected?.id]);
  // A press on the "Free for you" card: that computer, or the free models, in this box.
  const freePick = useHomeFreePick((state) => state.asked);
  const [freeModelsRequest, setFreeModelsRequest] = useState<number | undefined>(undefined);
  const clearFreeModelsRequest = useCallback(() => setFreeModelsRequest(undefined), []);
  useEffect(() => {
    if (!freePick || !selected || personal || submitting) return;
    useHomeFreePick.setState({ asked: null });
    if (freePick === "models") {
      setFreeModelsRequest(1);
      return;
    }
    // "Keep only on this computer" would hold a new project here, and the press would do nothing.
    if (selected.kind === "new" && selected.keepLocalOnly) onSelectTarget({ ...selected, keepLocalOnly: false });
    setMachine({ project: selected.id, key: cloudPickOfProject ? homePickKey(cloudPickOfProject) : HOME_CLOUD_OPTION_ID });
    setCloudTierId("small");
    setCloudOs(freePick);
  }, [cloudPickOfProject, freePick, onSelectTarget, personal, selected, submitting]);
  const shownCloudComputer = isCloudTarget ? cloudOs : null;
  useEffect(() => {
    useHomeFreePick.setState({ computer: shownCloudComputer });
  }, [shownCloudComputer]);
  const executionDestination: "local" | "cloud" = isCloudTarget ? "cloud" : "local";
  const pickKey = pick ? homePickKey(pick) : null;
  // A draft kept for a reload keeps where it was going. Its computer comes back
  // as a choice, so one that left the project is picked again, never replaced.
  const restoredMachine = useHomeComposerDraftStore((state) => state.restoredDestination?.machine ?? null);
  useEffect(() => {
    if (restoredMachine) setMachine(restoredMachine);
  }, [restoredMachine]);
  useEffect(() => {
    if (!selected) return;
    const chosen = machine?.project === selected.id ? machine : null;
    useHomeComposerDraftStore.getState().noteDestination({
      target: selected.kind === "project" ? { kind: "project", id: selected.id } : selected,
      machine: chosen ?? (pickKey ? { project: selected.id, key: pickKey } : null),
    });
  }, [machine, pickKey, selected]);
  useEffect(() => {
    if (selected) setSendHint(null);
  }, [selected, pickKey]);
  const github = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const cloudModelRead = useCloudModelCatalog(isCloudTarget);
  const cloudCatalog = cloudModelRead.catalog;
  const cloudModels = useMemo(() => (isCloudTarget ? resolveAdeCloudDraftModelIds(cloudCatalog) : []), [cloudCatalog, isCloudTarget]);
  const destinationBinding = pick?.binding ?? null;
  const destinationScopeKey = destinationBinding?.key ?? DEFAULT_RUNTIME_CATALOG_SCOPE;
  const computerVersion = useRemoteTargetVersion(!isCloudTarget && destinationBinding?.kind === "remote" ? destinationBinding.targetId : null);
  // Ignore status belonging to a previous destination while the new machine loads.
  const aiStatus = aiStatusEntry?.scopeKey === destinationScopeKey ? aiStatusEntry.status : null;
  const cloudAccount = useCloudAccount(!webMode || isCloudTarget);
  const cloudAccess = useAdeCloudAccess(isCloudTarget);
  const cloudBlock = isCloudTarget && cloudAccess.state === "blocked" ? cloudAccess.reason : null;
  const cloudAccountReadFailed = useCloudAccountReadFailed(isCloudTarget);
  const availableCloudTiers = useMemo(() => cloudTiers(cloudCatalogOf(cloudAccount)), [cloudAccount]);
  // A size this account isn't offered (any more) never starts: the nearest one does, as everywhere else.
  const cloudTierId = cloudOfferedSize(cloudCatalogOf(cloudAccount), pickedCloudTierId)?.id ?? availableCloudTiers[0]?.id ?? pickedCloudTierId;
  const cloudWords = useMemo(() => cloudUnitWords(cloudAccount), [cloudAccount]);
  const cloudHoursLeft = useMemo(() => (cloudAccount ? cloudHoursLeftMilli(cloudAccount) : null), [cloudAccount]);
  const cloudPriced = useMemo(() => (cloudAccount && cloudPricingOf(cloudAccount) ? { view: cloudAdsViewOf(cloudAccount) } : null), [cloudAccount]);
  const cloudMacOffer = useMemo(() => (cloudAccount ? cloudMacOfferOf(cloudAccount) : null), [cloudAccount]);
  // DAEX Cloud picked while the account can't start a lane (most often a free
  // plan whose credits wait for GitHub): Work's own tray above the box, with
  // its one-click way out. The typed draft and files stay; Send unlocks once
  // the account reads again.
  const cloudNotice = useMemo(
    () => (isCloudTarget ? adeCloudAccountBlock(cloudAccount, { newLane: true, sizeId: cloudTierId, personMessage: true, os: cloudOs }) : null),
    [cloudAccount, cloudOs, cloudTierId, isCloudTarget],
  );

  // The project's lanes on the chosen computer, for the lane menu. DAEX Cloud
  // starts a lane for each chat, and a computer still to connect has none to read.
  const [lanesEntry, setLanesEntry] = useState<{ scopeKey: string; lanes: LaneSummary[]; failed: boolean } | null>(null);
  const [laneReadAttempt, setLaneReadAttempt] = useState(0);
  const laneReadBinding = destinationBinding && !isCloudTarget && !(pick?.kind === "remote" && pick.needsConnection)
    ? destinationBinding
    : null;
  const laneReadBindingRef = useRef(laneReadBinding);
  laneReadBindingRef.current = laneReadBinding;
  const laneReadKey = laneReadBinding?.key ?? null;
  useEffect(() => {
    const binding = laneReadBindingRef.current;
    if (!binding) return undefined;
    let cancelled = false;
    const scopeKey = binding.key;
    // Names and branches only: no status, which costs a read per lane.
    listLanesCoalesced({ includeArchived: false, includeStatus: false }, { projectRoot: binding.rootPath ?? null, pin: binding }).then(
      (rows) => {
        if (cancelled) return;
        const others = rows
          .filter((lane) => lane.laneType !== "primary" && !lane.archivedAt)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        setLanesEntry({ scopeKey, lanes: others, failed: false });
      },
      (error: unknown) => {
        captureError(error, { fingerprint: ["home-composer", "list-lanes"], level: "warning", handled: true });
        if (!cancelled) setLanesEntry({ scopeKey, lanes: [], failed: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [laneReadKey, laneReadAttempt]);
  const lanesForDestination = lanesEntry && laneReadKey && lanesEntry.scopeKey === laneReadKey ? lanesEntry : null;
  const destinationLanes = lanesForDestination?.lanes ?? NO_LANES;
  const destinationLanesFailed = lanesForDestination?.failed === true;
  const destinationLanesLoading = laneReadKey != null && lanesForDestination == null;

  useEffect(() => {
    if (isCloudTarget || (webMode && (!pick || pick.needsConnection))) {
      setAiStatusEntry(null);
      return undefined;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const requestedScopeKey = destinationScopeKey;
    // A failed read is asked again a few times (not a poller: it stops once
    // answered or after the last try), so the box never sits on "Loading".
    const read = (attempt: number) => {
      void getAiStatusCached({ projectRoot: destinationBinding?.rootPath ?? null, pin: destinationBinding })
        .then((status) => {
          if (!cancelled) setAiStatusEntry({ scopeKey: requestedScopeKey, status });
        })
        .catch(() => {
          if (cancelled) return;
          setAiStatusEntry((current) => (current?.scopeKey === requestedScopeKey ? null : current));
          if (attempt < AI_STATUS_READ_ATTEMPTS) {
            retryTimer = setTimeout(() => read(attempt + 1), AI_STATUS_RETRY_MS * attempt);
          } else {
            setAiStatusFailedScope(requestedScopeKey);
          }
        });
    };
    setAiStatusFailedScope(null);
    read(1);
    return () => {
      cancelled = true;
      if (retryTimer != null) clearTimeout(retryTimer);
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

  const account = useAccountScope();
  const cloudSignIns = useCloudNothingSignedIn(Boolean(account) && isCloudTarget);
  const defaultModelId = useMemo(() => resolveHomeDefaultModel({
    seedModelId: launchDefaults?.modelId ?? null,
    recents,
    aiStatus,
    freeModels: cloudAccount?.freeModels ?? null,
    webMode,
    isCloudTarget: isCloudTarget,
    // On this computer the person's own signed-in model stands; a new cloud project starts on a free one.
    preferFreeDefault: isNewProject && isCloudTarget,
    cloudSignIns,
    cloudModelIds: cloudModels,
    computerVersion,
  }), [aiStatus, cloudAccount?.freeModels, cloudModels, cloudSignIns.nothingSignedIn, cloudSignIns.reading, computerVersion, isCloudTarget, isNewProject, launchDefaults?.modelId, recents, webMode]);
  const localKey = useLocalMachineKey(!webMode && !personal && !isCloudTarget && pick?.kind !== "remote");
  const machineKey = personal ? null : isCloudTarget ? DAEX_CLOUD_WHERE_KEY
    : pick?.kind === "remote" ? (pick.targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)
      ? pick.targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length) : remoteTargetMachineKeyNow(pick.targetId))
    : webMode || (!pick && !isNewProject) ? null : localKey;
  // Another destination has another catalog. A model the person picked stays
  // while that one has it; an account or key belongs to its computer, so a pick
  // with one goes, and the destination's own default applies again.
  const choiceRef = useRef({ choice: localChoice, hasRoute: false });
  const choiceMadeOnCloudRef = useRef(isCloudTarget);
  choiceRef.current = {
    choice: localChoice,
    hasRoute: Boolean(grokChoice || localChoice?.options.connection || localChoice?.options.presetId || localChoice?.options.credentialId),
  };
  useEffect(() => {
    const { choice, hasRoute } = choiceRef.current;
    const from = choiceMadeOnCloudRef.current ? "cloud" as const : "computer" as const;
    choiceMadeOnCloudRef.current = isCloudTarget;
    if (choice && !choice.speedOnly && !hasRoute) {
      setModelChoice((current) => (current ? { ...current, carried: current.carried ?? from } : current));
      return;
    }
    setModelChoice(null);
    setEffortChoice(null);
  }, [destinationScopeKey, isCloudTarget]);
  const carriedFrom = localChoice?.carried ?? null;
  const carriedId = carriedFrom && localChoice ? localChoice.id : null;
  // A model that ran on a computer's own sign-in has none on DAEX Cloud when the account has nothing there.
  const carriedWithoutSignIn = carriedId && carriedFrom === "computer" && !isFreeModelId(carriedId)
    ? (cloudSignIns.reading ? null : cloudSignIns.nothingSignedIn === true)
    : false;
  const carriedRuns = !carriedId ? null
    : isCloudTarget ? (cloudModels.length === 0 || carriedWithoutSignIn == null ? null : !carriedWithoutSignIn && cloudModels.includes(carriedId))
      : aiStatus ? (aiStatus.availableModelIds ?? []).includes(carriedId)
        || (isAdeFreeModelId(carriedId) && computerRunsAdeFreeModel(carriedId, computerVersion))
        : null;
  useEffect(() => {
    if (carriedRuns == null) return;
    if (carriedRuns) {
      setModelChoice((current) => (current?.carried ? { ...current, carried: null } : current));
      return;
    }
    setModelChoice(null);
    setEffortChoice(null);
  }, [carriedId, carriedRuns]);
  const { keys: cloudKeys, automaticKey } = useCloudLaunchKeys(account && isCloudTarget ? "home" : null);
  const launch = useLaunchConnections({
    enabled: Boolean(account && selected && !personal),
    machineKey: machineKey || null,
    pin: destinationBinding,
    mode: "chat",
    active: payer?.connection ?? null,
    readsMachine: !isCloudTarget && (pick?.kind !== "remote" || Boolean(destinationBinding && !pick.needsConnection)),
    cloudKeys: isCloudTarget ? cloudKeys : undefined,
  });
  const wrongDestination = requestedConnection && selected && (personal || !requestedKey ||
    (requestedMachine ? isCloudTarget || (!isNewProject && pick !== requestedPick) : !isCloudTarget));
  let connectionBlock: string | null = null;
  let retryConnection: (() => void) | undefined;
  if (requestedPayer === "invalid" || (payer && (!payer.machineKey || !requestedModelId))) {
    connectionBlock = "Choose the account or key again in the model picker.";
  } else if (wrongDestination || (payer && machineKey && payer.machineKey !== machineKey)) {
    connectionBlock = "Choose a project available on the computer you selected for this connection.";
  } else if (payer?.connection) {
    connectionBlock = !launch.picker ? "Choose a computer to check this account or key."
      : connectionProblem({ connection: payer.connection, picker: launch.picker,
        presetId: payer.presetId, modelId: requestedModelId, reading: launch.reading });
    if (connectionBlock && launch.picker) {
      retryConnection = connectionBlock === launch.picker.error
        ? launch.refresh
        : pickerConnectionRetryKeptSeparate(launch.picker, payer.connection, connectionBlock);
    }
  } else if (requestedConnection && selected && isCloudTarget) {
    if (cloudModelRead.loading || (!cloudCatalog && cloudModelRead.error == null)) {
      connectionBlock = "Checking DAEX Cloud models…";
    } else if (cloudModelRead.error != null || !cloudModels.includes(requestedModelId)) {
      connectionBlock = cloudModelRead.error != null
        ? "Couldn’t check DAEX Cloud models."
        : "This model is unavailable on DAEX Cloud. Check the connection’s access or select another model.";
      retryConnection = cloudModelRead.retry;
    }
  }
  const homeGrokScopeKey = JSON.stringify([selected?.id ?? null, destinationScopeKey, isCloudTarget, machineKey || null]);
  useEffect(() => {
    setGrokChoice(null);
  }, [homeGrokScopeKey]);
  const askedModelId = requestedConnection || (isCloudTarget && requestedModelId && cloudModels.includes(requestedModelId)) ? requestedModelId : null;
  const pickedKey = payer?.connection ? readConnectionId(payer.connection.id) : null;
  const baseOptions: ModelPickerSelection = payer?.connection ? {
    ...(modelChoice?.id === requestedModelId ? modelChoice.options : { fastMode: false }),
    connection: payer.connection,
    presetId: payer.presetId,
    credentialId: pickedKey?.kind === "key" ? pickedKey.credentialId : undefined,
  } : modelChoice?.options ?? { fastMode: false };
  // No default yet on DAEX Cloud: the account's sign-ins or the model list are still being read.
  const cloudDefaultPending = isCloudTarget && !defaultModelId && (cloudSignIns.reading || (!cloudCatalog && cloudModelRead.error == null));
  const baseModelId = (requestedPayer ? askedModelId : modelChoice?.id) ?? askedModelId ?? (isCloudTarget && !cloudDefaultPending && !cloudModels.includes(defaultModelId)
    // With nothing of its own the account can run none of the list's paid models: it picks, or adds a plan.
    && cloudSignIns.nothingSignedIn !== true
    ? defaultCloudModel(cloudCatalog)?.modelId ?? defaultModelId
    : defaultModelId);
  // Preview the same default Work will recheck. A preferred tab alone cannot
  // authorize a key, and an explicit choice always stays on its own route.
  const baseDescriptor = resolveScopedModelDescriptor(baseModelId, destinationScopeKey, isCloudTarget);
  const baseProvider = baseDescriptor && resolveProviderGroupForModel(baseDescriptor);
  const hasScopedGrokChoice = Boolean(
    grokChoice
    && grokChoice.scopeKey === homeGrokScopeKey
    && grokChoice.machineKey === (machineKey || null)
    && baseProvider === "grok"
    && !requestedConnection && !requestedPayer
    && !baseOptions.presetId && !baseOptions.credentialId && !baseOptions.connection
    && !isFreeModelId(baseModelId),
  );
  const useSettings = !requestedConnection && !requestedPayer && !baseOptions.presetId && !baseOptions.credentialId
    && !baseOptions.connection && !hasScopedGrokChoice && !isFreeModelId(baseModelId)
    && (isConnectionHarness(baseProvider) || baseProvider === "grok");
  const settings = useSettings && baseProvider
    ? workDraftDefault(launch.picker, baseProvider, baseModelId, EMPTY_PAYER) : null;
  const automatic = useSettings && !settings && isCloudTarget && selected && !personal && baseProvider
    ? automaticKey(launch.picker, baseProvider, baseModelId) : null;
  const start = settings ?? automatic?.start;
  const defaultChoice = start?.payer.chosen;
  const effectiveModelId = start?.modelId ?? baseModelId;
  const chosenOptions: ModelPickerSelection = defaultChoice?.connection && start
    ? { ...baseOptions, ...start.payer.brain, connection: defaultChoice.connection }
    : baseOptions;
  const descriptor = effectiveModelId === baseModelId ? baseDescriptor
    : resolveScopedModelDescriptor(effectiveModelId, destinationScopeKey, isCloudTarget);
  const preset = useMemo(
    () => resolveHarnessLaunchTarget(chosenOptions.presetId, harnessPresets, destinationScopeKey),
    [chosenOptions.presetId, harnessPresets, destinationScopeKey],
  );
  const provider = chosenOptions.connection?.harness ?? preset?.harness ?? (descriptor ? resolveProviderGroupForModel(descriptor) : "opencode");
  const homeGrokBilling = resolveHomeGrokBilling({
    enabled: Boolean(account && selected && !personal),
    personal,
    isCloudTarget,
    machineKey: machineKey || null,
    scopeKey: homeGrokScopeKey,
    provider,
    modelId: effectiveModelId,
    hasExplicitOtherRoute: Boolean(chosenOptions.connection || chosenOptions.presetId || chosenOptions.credentialId),
    choice: grokChoice,
    grokKey: launch.grokKey,
    cloudKeyStatus: isCloudTarget ? cloudKeys.grok : undefined,
    reading: launch.reading,
  });
  const activeGrokChoice = homeGrokBilling.activeChoice;
  if (isCloudTarget && !baseOptions.connection && baseOptions.credentialId === "default" && !connectionBlock) {
    connectionBlock = "Choose the API key again in the model picker to verify its version.";
  }
  if (homeGrokBilling.problem && !connectionBlock) {
    connectionBlock = homeGrokBilling.problem;
    retryConnection = () => {
      launch.refresh();
      if (isCloudTarget) cloudKeys.refresh();
    };
  }
  if (useSettings && (launch.picker || automatic) && !connectionBlock) {
    if (launch.picker?.loading || launch.reading) connectionBlock = "Checking accounts and keys…";
    else if (launch.picker?.error) connectionBlock = launch.picker.error;
    else if (automatic?.problem) connectionBlock = automatic.problem;
    else if (start && baseProvider) {
      connectionBlock = workPayerProblem(start.payer, effectiveModelId, baseProvider, launch.picker, launch.reading);
    }
    if (connectionBlock) retryConnection = () => {
      launch.refresh();
      if (isCloudTarget) cloudKeys.refresh();
    };
  }
  // The level the effort control shows, resolved as Work resolves it, so the
  // launch Work checks before sending is the same one Home sent.
  const reasoningDescriptor = resolveScopedModelDescriptor(
    preset ? reasoningModelIdForLaunchTarget(preset) : effectiveModelId,
    destinationScopeKey,
    isCloudTarget,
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
  const fastMode = fastAllowed && Boolean(chosenOptions.fastMode);
  const chosenLane = typeof laneChoice === "object" && !isCloudTarget
    ? destinationLanes.find((lane) => lane.id === laneChoice.laneId) ?? null
    : null;
  const allowPrimaryOnCloud = isNewProject;
  const laneMode = !selected || personal
    ? null
    : chosenLane
      ? null
      : laneChoice === "primary" && (!isCloudTarget || allowPrimaryOnCloud)
        ? "primary"
        : "new-lane";
  const laneControlValue: HomeLaneChoice = chosenLane ? { laneId: chosenLane.id } : laneMode ?? (isNewProject ? "primary" : "new-lane");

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
      const model = resolveScopedModelDescriptor(id, destinationScopeKey, isCloudTarget);
      if (model) auth[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
    }
    return auth;
  }, [aiStatus, cloudModels, destinationScopeKey, isCloudTarget]);
  const providerRuntimeMissing = useMemo(() => (aiStatus ? familiesWithoutRuntime(aiStatus) : undefined), [aiStatus]);
  /** A model the destination lists as ready (signed in, or free): the only kind kept as a recent. */
  const modelRunnable = (id: string): boolean => (
    isCloudTarget
      ? cloudModels.includes(id)
      : aiStatus != null && aiStatus.freeModels?.nothingSignedIn !== true && (aiStatus.availableModelIds ?? []).includes(id)
  );
  // No default while the status read is out: the picker says so instead of "Select model".
  const statusReadRuns = !isCloudTarget && !(webMode && (!pick || pick.needsConnection));
  const statusUnsettled = !effectiveModelId && (cloudDefaultPending || (statusReadRuns && aiStatus == null));
  const modelEmptyLabel = statusUnsettled
    ? !isCloudTarget && aiStatusFailedScope === destinationScopeKey ? "Select model" : "Loading models…"
    : undefined;

  // Files save where the chat will run, as they do in a Work draft. When no
  // project binding is active yet (no project picked, personal chat, or a
  // remote computer still to connect), hold them on this device until Send so
  // switching to a remote machine or DAEX Cloud always copies them cleanly.
  const attachmentBinding = destinationBinding && !(pick?.kind === "remote" && pick.needsConnection) ? destinationBinding : null;
  // Files stay on this device until Send for destinations this window can't
  // write to directly: DAEX Cloud (its computer is created on Send, and main
  // uploads held bytes straight to DAEX Cloud), any draft with no destination
  // binding yet, and a local project with no open tab.
  const openTabRoots = useAppStore((state) => state.openProjectTabRoots);
  const holdFilesOnDevice = isCloudTarget
    || !attachmentBinding
    || (destinationBinding?.kind === "local"
      && !openTabRoots.some((root) => arePathsEqual(root, destinationBinding.rootPath)));
  const attachmentUnavailable = webMode && !selected ? "Pick a project to add files." : null;

  // What each prompt event says about this send: where it goes, its checkout and its model.
  const promptDestination: HomePromptDestination = personal
    ? "personal"
    : isNewProject
      ? (isCloudTarget ? "new_hosted" : "new_local")
      : projectOnGithub
        ? "existing_github"
        : projectOnDaex
          ? "existing_daex"
          : "existing_local";
  const promptCheckoutMode = laneMode === "primary" ? "primary" : "new_lane";
  const promptModelFamily = coarseHomeModelFamily(effectiveModelId, descriptor?.family ?? null);

  const noDefaultModel = isCloudTarget && !effectiveModelId && cloudSignIns.nothingSignedIn === true;
  useEffect(() => {
    if (!noDefaultModel) setSendHint(null);
  }, [noDefaultModel]);

  const triggerSend = async () => {
    if (sendInFlightRef.current || locked) return;
    const text = getLiveDraft();
    if (!text.trim() && attachments.length === 0) return;
    // A prompt from daex.dev, sent before the model and computer picked with it are in the box.
    if (isNewProject && (isCloudTarget || !machine) && sendSitePromptOnceReady(text)) return;
    if (connectionBlock) return;
    // Account projects still hydrating: queue one pending submission instead of blocking with "Pick a project first."
    if (!selected && destinationsLoading) {
      setQueuedSendWhileHydrating(true);
      setSendHint("Getting your projects ready...");
      return;
    }
    // One send says one thing in every event, whatever changes while it runs.
    const about = { destination: promptDestination, checkoutMode: promptCheckoutMode, modelFamily: promptModelFamily } as const;
    captureHomePromptFunnel({
      stage: "attempted",
      ...about,
    });
    // No destination yet: say what to pick, and keep the draft.
    if (!selected || (!personal && !isNewProject && !pick)) {
      captureHomePromptFunnel({
        stage: "blocked",
        ...about,
        reason: "no_destination",
      });
      if (!selected) {
        if (destinationsError) {
          setSendHint(destinationsError);
        } else {
          setSendHint(showChatWithoutProject ? `Pick a project or ${HOME_PROJECTLESS_CHAT_LABEL} first.` : "Pick a project first.");
        }
      }
      // DAEX Cloud says why above the box while it adds the project; a Run-on
      // choice that went away (its computer left) says nothing on its own.
      else if (!syntheticCloudChosen) setSendHint("Pick where it runs first.");
      return;
    }
    // No free model reaches this account and it has nothing of its own: Work would stop it at a sign-in.
    if (noDefaultModel) {
      captureHomePromptFunnel({ stage: "blocked", ...about, reason: "send_blocked" });
      setSendHint("Choose a model first.");
      return;
    }
    sendInFlightRef.current = true;
    // A press, or the prompt's own send: either way it does not send itself again.
    stopSitePromptSend();
    const fromSite = sitePromptInBox();
    try {
      // Files saved on another computer (picked before the destination
      // changed) go as they are: Work's launch copies them to its computer once
      // that is connected, as it saves files Home kept on this device.
      // A destination whose catalog Home has not read (this computer too)
      // picks its own default in Work: nothing unread is sent as a choice.
      const baseSubmittedModelId = (defaultChoice ? effectiveModelId : requestedPayer ? requestedModelId : modelChoice?.id)
        ?? (requestedConnection ? requestedModelId : null)
        ?? (activeGrokChoice && effectiveModelId ? effectiveModelId : null)
        ?? (aiStatus != null || cloudModels.includes(effectiveModelId) ? (effectiveModelId || null) : null);
      const grokSubmit = buildHomeGrokSubmitLaunch({
        submittedModelId: baseSubmittedModelId,
        effectiveModelId,
        baseModelId,
        provider,
        personal,
        isCloudTarget,
        machineKey: machineKey || null,
        hasExplicitOtherRoute: Boolean(chosenOptions.presetId || chosenOptions.connection || chosenOptions.credentialId),
        homeGrokBilling,
        grokKeyStatus: launch.grokKey.status,
        automaticCloudKey: automatic?.start?.payer.automaticCloudKey ?? null,
      });
      const submittedModelId = grokSubmit.modelId;
      // Asked before its project is made: no answer, or a no, leaves the words and the picks here.
      if (fromSite && isAdeFreeModelId(submittedModelId ?? effectiveModelId) && !isConnectionRoute(chosenOptions.presetId)) {
        const answer = await confirmFreeModelSend(() => mountedRef.current && sitePromptInBox() && getLiveDraft() === text);
        if (answer !== "granted") {
          captureHomePromptFunnel({ stage: "blocked", ...about, reason: "send_blocked" });
          const free = cloudAccount?.freeModels;
          captureWebSitePrompt({ outcome: "blocked", reason: free && !daexFreeModelsRunNow(free) ? "model_unavailable" : "terms" });
          if (answer === "declined") toastFreeModelsAdsOff(`${BRAND.NAME} Free Models need ads. Turn them on and try again, or pick another model.`);
          return;
        }
      }
      const accountUserId = accountProjectListUserId();
      const prompt = text.trim();
      const typedName = selected.kind === "new" ? selected.name.trim() : "";
      const { requestId: operationId } = beginPendingHomeOperation(accountUserId, {
        // A project with no name yet takes it from the prompt: other words ask for another project.
        projectKey: JSON.stringify([
          selected.id,
          executionDestination,
          typedName,
          selected.kind === "new" && selected.keepLocalOnly === true,
          typedName ? null : prompt,
        ]),
        launchKey: JSON.stringify([prompt, attachments.map((item) => item.path)]),
      });
      let settled = false;
      const onLaunchAccepted = () => {
        if (settled) return;
        settled = true;
        // The operation itself ends once the chat exists (`useHomePromptHandoff`).
        captureHomePromptSent(personal ? "personal" : isCloudTarget ? "cloud" : pick ? pick.kind : "local");
        captureHomePromptFunnel({
          stage: "sent",
          ...about,
        });
        if (fromSite) {
          noteSitePromptSent();
          // On DAEX Cloud it counts once the server took the start (`federated.ts`).
          if (!isCloudTarget) captureWebSitePrompt({ outcome: "sent" });
        }
        // Only a model that can run becomes a recent: an unauthenticated
        // default must never follow the account to the next device.
        if (submittedModelId && !defaultChoice && !requestedPayer && !modelChoice && modelRunnable(submittedModelId)) recordRecent(submittedModelId);
        setDraft("");
        setAttachments([]);
      };
      // Until `onSubmit` answers, a refusal is about making the project; after it, about the chat.
      let making = isNewProject;
      const onLaunchRejected = (reason: string | null) => {
        if (settled) return;
        settled = true;
        captureHomePromptFunnel({
          stage: "blocked",
          ...about,
          reason: homeLaunchRejectionReason(reason, making),
        });
        if (fromSite) captureWebSitePrompt({ outcome: "blocked", reason: "send_refused" });
      };
      const ok = await onSubmit({
        text,
        modelId: submittedModelId,
        attachments,
        target: selected,
        launch: {
          ...chosenOptions,
          ...(defaultChoice?.machineKey ? { connectionMachineKey: defaultChoice.machineKey, connectionDefaultModelId: baseModelId } : {}),
          ...(!activeGrokChoice && automatic?.start && !automatic.start.payer.automaticCloudKey
            && submittedModelId === effectiveModelId ? {
            connectionAutomaticKey: true as const,
          } : {}),
          ...grokSubmit.fields,
          ...(payer?.machineKey ? { connectionMachineKey: payer.machineKey } : {}),
          pick: pick ?? null,
          laneMode,
          operationId,
          executionDestination,
          ...(isCloudTarget ? { cloudSizeId: cloudTierId, cloudOs } : {}),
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
        },
        laneId: chosenLane?.id ?? null,
        onLaunchAccepted,
        onLaunchRejected,
      });
      making = false;
      if (ok) {
        if (useHomeComposerDraftStore.getState().requestedModelId) {
          useHomeComposerDraftStore.getState().requestModel(null);
          setMachine(null);
        }
      } else if (!settled) {
        settled = true;
        captureHomePromptFunnel({
          stage: "blocked",
          ...about,
          reason: isNewProject ? "project_create_failed" : "other",
        });
        if (fromSite) captureWebSitePrompt({ outcome: "blocked", reason: "send_refused" });
      }
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const triggerSendRef = useRef(triggerSend);
  triggerSendRef.current = triggerSend;
  useEffect(() => {
    if (!sendRequested) return;
    onSendRequestTaken?.();
    void triggerSendRef.current();
  }, [onSendRequestTaken, sendRequested]);
  useEffect(() => {
    if (!queuedSendWhileHydrating || destinationsLoading) return;
    setQueuedSendWhileHydrating(false);
    if (selected) {
      setSendHint(null);
      void triggerSendRef.current();
    } else if (destinationsError) {
      setSendHint(destinationsError);
    }
  }, [destinationsError, destinationsLoading, queuedSendWhileHydrating, selected]);

  const placeholder = firstPrompt && (!selected || (selected.kind === "new" && !selected.name.trim()))
    ? "Describe your idea..."
    : selected == null
      ? `${homePickerPlaceholder({ webMode, hasOwnComputer })}, then ask anything`
      : selected.kind === "personal"
        ? "Ask anything"
        : selected.kind === "new"
          ? (selected.name.trim() ? `Ask anything about ${selected.name.trim()}` : "What do you want to build?")
          : `Ask anything about ${selected.displayName}`;

  // Run on: the project's computers, then DAEX Cloud, always listed (as in
  // Work). A projectless chat runs on the person's own computer, so DAEX
  // Cloud shows there too, off, with why.
  const machineOptions = useMemo<DraftMachineOption[]>(() => {
    if (isNewProject) {
      const options: DraftMachineOption[] = [];
      if (!webMode) {
        options.push({
          id: HOME_NEW_LOCAL_OPTION_ID,
          name: `This ${localComputerNoun()}`,
          kind: "machine",
          detail: "Create and run locally on this computer",
        });
      }
      options.push({
        id: HOME_CLOUD_OPTION_ID,
        name: BRAND.CLOUD_NAME,
        kind: "cloud",
        cloudProvider: "cloud",
        detail: "Start right away on a cloud computer",
        unavailableReason: selected?.kind === "new" && selected.keepLocalOnly
          ? `Turn off "Keep only on this computer" to use ${BRAND.CLOUD_NAME}`
          : null,
        separatorBefore: options.length > 0,
      });
      return options;
    }
    const computers: DraftMachineOption[] = personal
      ? [{
        id: HOME_PERSONAL_OPTION_ID,
        name: webMode ? "Your computer" : "This computer",
        kind: "machine",
        detail: "Projectless chats run on your own computer",
      }]
      : picks.filter((candidate) => candidate.kind !== "cloud").map((candidate) => ({
        id: homePickKey(candidate),
        name: homePickLabel(candidate),
        kind: "machine" as const,
        detail: candidate.binding.rootPath,
      }));
    const cloudRow: DraftMachineOption = cloudPickOfProject
      ? {
        id: homePickKey(cloudPickOfProject),
        name: BRAND.CLOUD_NAME,
        kind: "cloud",
        cloudProvider: "cloud",
        detail: "A cloud computer for each lane",
      }
      : {
        id: HOME_CLOUD_OPTION_ID,
        name: BRAND.CLOUD_NAME,
        kind: "cloud",
        cloudProvider: "cloud",
        detail: personal
          ? null
          : projectOnGithub || projectOnDaex
            ? "A cloud computer for each lane"
            : "Publish to GitHub to run on Cloud",
        unavailableReason: personal ? `Pick a project for ${BRAND.CLOUD_NAME}` : null,
      };
    return [...computers, { ...cloudRow, separatorBefore: computers.length > 0 }];
  }, [cloudPickOfProject, isNewProject, personal, picks, projectOnDaex, projectOnGithub, selected, webMode]);
  const selectedMachineOptionId = personal
    ? HOME_PERSONAL_OPTION_ID
    : isNewProject
      ? (isCloudTarget ? HOME_CLOUD_OPTION_ID : HOME_NEW_LOCAL_OPTION_ID)
      : syntheticCloudChosen
        ? HOME_CLOUD_OPTION_ID
        : pick
          ? homePickKey(pick)
          : null;

  // Picked DAEX Cloud, and something stands before Send (`homeCloudGate`).
  // Check whether the account already carries a synced `gh` CLI or PAT
  // credential (or the repo is public) before asking paid Cloud users to
  // connect the GitHub App.
  const [cloudGitPreflight, setCloudGitPreflight] = useState<{ originUrl: string; result: CloudGitPreflight | null } | null>(null);
  const [cloudGitPreflightRead, setCloudGitPreflightRead] = useState(0);
  const needCloudGitPreflight = isCloudTarget && projectOnGithub && !github.connected && Boolean(projectOrigin);
  useEffect(() => {
    if (!needCloudGitPreflight || !projectOrigin) return undefined;
    const preflight = window.ade?.cloud?.gitPreflight;
    if (typeof preflight !== "function") return undefined;
    let cancelled = false;
    void preflight({ originUrl: projectOrigin }).then(
      (result) => {
        if (!cancelled) setCloudGitPreflight({ originUrl: projectOrigin, result });
      },
      (error: unknown) => {
        console.warn("[home] DAEX Cloud git preflight failed", error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cloudGitPreflightRead, needCloudGitPreflight, projectOrigin]);
  useEffect(() => {
    if (!needCloudGitPreflight) return undefined;
    return window.ade?.github?.onStatusChanged?.(() => setCloudGitPreflightRead((count) => count + 1)) ?? undefined;
  }, [needCloudGitPreflight]);
  const hasGitPreflightBridge = typeof window.ade?.cloud?.gitPreflight === "function";
  const cloudGitPreflightResult = cloudGitPreflight?.originUrl === projectOrigin ? cloudGitPreflight.result : null;
  const accountMissingCloudGit = hasGitPreflightBridge
    ? cloudGitPreflightResult != null && !cloudGitPreflightResult.ok
    : true;
  useEffect(() => {
    if (!needCloudGitPreflight || !accountMissingCloudGit || typeof window === "undefined") return undefined;
    const onFocus = () => setCloudGitPreflightRead((count) => count + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [accountMissingCloudGit, needCloudGitPreflight]);
  const cloudRepoAccess = useHomeCloudRepoAccess(projectOrigin, isCloudTarget && projectOnGithub && github.connected && !githubCliOnly);
  const openProjectAndPublish = useCallback(async () => {
    const local = picks.find((candidate) => candidate.kind === "local");
    if (!local || local.kind !== "local") {
      askToPublishToGitHub();
      return;
    }
    try {
      await useAppStore.getState().switchProjectToPath(local.rootPath);
      navigate("/work");
      askToPublishToGitHub();
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open the project", message: extractError(error) });
    }
  }, [navigate, picks]);
  const cloudGate = homeCloudGate({
    isCloudTarget: isCloudTarget,
    isNewProject,
    syntheticCloudChosen,
    projectOnGithub,
    projectOnDaex,
    hasPick: pick != null || isNewProject,
    githubHold: !githubCliOnly && cloudNotice?.hold?.reason === "no_github",
    githubNeedsConnect: !githubCliOnly
      && !isNewProject
      && !projectOnDaex
      && github.loaded
      && github.supported
      && !github.connected
      && !cloudPickOfProject
      && syntheticCloudChosen
      && accountMissingCloudGit,
    access: cloudRepoAccess,
    accountAddError,
  });
  const effectiveCloudNotice: AdeCloudTrayNotice | null = cloudNotice ?? (cloudBlock ? {
    // The account can't use DAEX Cloud at all: nothing is made for a send that can't run.
    tone: "blocked",
    message: cloudBlock,
    short: cloudBlock,
    actions: [],
  } : null) ?? (
    githubCliOnly && isCloudTarget && cloudGitPreflightResult && !cloudGitPreflightResult.ok
      ? {
          tone: "blocked" as const,
          message: cloudGitPreflightResult.message,
          short: "Connect GitHub in Settings to clone this repository.",
          actions: ["github" as const],
        }
      : null
  );
  const onCloudTrayAction = (action: AdeCloudTrayAction) => {
    if (action === "publish") void openProjectAndPublish();
    else if (action === "retry") {
      if (destinationsError && onRetryDestinations) onRetryDestinations();
      else retryAccountAdd();
    }
    else if (action === "github" && githubCliOnly) navigate(settingsRouteFor("integrations.github"));
    else runAdeCloudTrayAction(action, navigate, "home_composer");
  };

  const blockedReasonKind = cloudGate?.blocked
    ? "cloud_gate"
    : effectiveCloudNotice?.tone === "blocked"
      ? "account_notice"
      : null;
  const blockedReportedRef = useRef<string | null>(null);
  useEffect(() => {
    const hasDraft = draftHasText || attachments.length > 0;
    if (!hasDraft || !blockedReasonKind) {
      blockedReportedRef.current = null;
      return;
    }
    const key = `${promptDestination}:${promptCheckoutMode}:${blockedReasonKind}`;
    if (blockedReportedRef.current === key) return;
    blockedReportedRef.current = key;
    captureHomePromptFunnel({
      stage: "blocked",
      destination: promptDestination,
      checkoutMode: promptCheckoutMode,
      modelFamily: promptModelFamily,
      reason: blockedReasonKind,
    });
  }, [attachments.length, blockedReasonKind, draftHasText, promptCheckoutMode, promptDestination, promptModelFamily]);

  const sitePrompt = useSitePromptSend({
    draft: getLiveDraft,
    newCloudProject: isNewProject && isCloudTarget,
    submitting,
    account: cloudAccount,
    cloudBlock,
    accountReadFailed: cloudAccountReadFailed,
    projectsError: destinationsError,
    modelsFailed: cloudModelRead.error != null,
    readModelsAgain: cloudModelRead.retry,
    noDefaultModel: noDefaultModel && !cloudDefaultPending,
    cloudModelIds: cloudModels,
    modelId: effectiveModelId,
    pickedModelId: modelChoice?.id ?? null,
    os: cloudOs,
    macOffered: cloudMacOffer != null,
    setOs: setCloudOs,
    blocked: blockedReasonKind,
    connectionBlock,
    connectionReading: launch.picker?.loading === true || launch.reading,
    send: () => void triggerSendRef.current(),
  });
  const shownSendHint = sitePrompt.waiting ? sitePrompt.hint : connectionBlock ?? sendHint ?? sitePrompt.hint;

  const grokBillingControl: GrokBillingControl | null = homeGrokBilling.showControl ? {
    active: homeGrokBilling.effectiveMode,
    keyStatus: launch.grokKey.status,
    keyVersion: launch.grokKey.version,
    keyTail: launch.grokKey.tail,
    appliesImmediately: provider === "grok",
    onSelectMode: (mode) => {
      if (provider !== "grok" || !machineKey || !selected || personal) return;
      if (mode === "key") {
        if (launch.grokKey.status !== "available" || !launch.grokKey.version) return;
        setGrokChoice({
          scopeKey: homeGrokScopeKey,
          machineKey,
          projectId: selected.id,
          isCloud: isCloudTarget,
          mode: "key",
          keyVersion: launch.grokKey.version,
        });
      } else {
        setGrokChoice({
          scopeKey: homeGrokScopeKey,
          machineKey,
          projectId: selected.id,
          isCloud: isCloudTarget,
          mode: "account",
        });
      }
      setSendHint(null);
    },
  } : null;

  const sharedComposerProps = {
    focusRequest,
    shouldAutofocus: autoFocus,
    modelId: effectiveModelId,
    modelEmptyLabel,
    availableModelIds: isCloudTarget ? cloudModels : aiStatus?.availableModelIds,
    constrainModelSelection: isCloudTarget && cloudModels.length > 0,
    skipRuntimeCatalogFilter: isCloudTarget,
    modelsFromAccount: isCloudTarget,
    offersAdeFreeModels: true,
    providerAuthStatus,
    providerRuntimeMissing,
    modelRuntimePin: destinationBinding,
    catalogScopeKey: destinationScopeKey,
    ...(launch.picker ? { connections: defaultChoice?.connection
      ? { ...launch.picker, active: defaultChoice.connection } : launch.picker } : {}),
    grokBilling: grokBillingControl,
    activeHarnessPresetId: preset?.presetId ?? null,
    onOpenHarnessSettings: () => navigate(settingsRouteFor("agents.harnesses")),
    onOpenAiSettings: (family: Parameters<NonNullable<ComponentProps<typeof AgentChatComposer>["onOpenAiSettings"]>>[0]) => {
      if (!family) {
        navigate(settingsRouteFor("agents.harnesses"));
        return;
      }
      void runActionChunkImport(
        () => import("../chat/ProviderSignInCard"),
        ({ providerSettingsEntryId }) => navigateToAppTarget({
          kind: "settings",
          entryId: providerSettingsEntryId(family),
          machineId: machineIdForBinding(destinationBinding),
        }),
      );
    },
    reasoningEffort,
    fastMode,
    fastTier: fastMode ? modelChoice?.fastTier ?? null : null,
    fastModeAllowed: fastAllowed,
    onFastModeLocked: () => navigate(settingsRouteFor("chat.fast-mode")),
    attachments,
    composerMachineBinding: attachmentBinding,
    holdFilesOnDevice,
    holdFilesMaxBytes: isCloudTarget ? CLOUD_LAUNCH_MAX_FILE_BYTES : undefined,
    attachmentPersistenceUnavailableReason: attachmentUnavailable,
    allowAttachmentOnlySubmit: true,
    pendingInput: null,
    turnActive: false,
    sendOnEnter: HOME_SEND_ON_ENTER,
    busy: false,
    inputLockMessage: submitting
      ? "Opening your chat..."
      : queuedSendWhileHydrating
        ? "Getting your projects ready..."
        : null,
    modelSelectionLocked: locked,
    modelPickerOpenRequestKey: freeModelsRequest,
    modelPickerOpenRequestTarget: FREE_MODELS_TARGET,
    onModelPickerOpenRequestHandled: clearFreeModelsRequest,
    effortSelectionLocked: locked,
    permissionModeLocked: locked,
    sendBlockedReason: connectionBlock ?? cloudGate?.blocked ?? (effectiveCloudNotice?.tone === "blocked" ? effectiveCloudNotice.message : null),
    aboveComposerSlot: (
      <HomeCloudSlot
        gate={cloudGate}
        accountNotice={effectiveCloudNotice}
        sendHint={shownSendHint}
        onRetryHint={sitePrompt.waiting ? undefined : connectionBlock ? retryConnection :
          shownSendHint != null && shownSendHint === destinationsError ? onRetryDestinations : undefined}
        onAction={onCloudTrayAction}
      />
    ),
    sessionProvider: provider,
    interactionMode: controls.interactionMode,
    claudePermissionMode: controls.claudePermissionMode,
    codexApprovalPolicy: controls.codexApprovalPolicy,
    codexSandbox: controls.codexSandbox,
    codexConfigSource: controls.codexConfigSource,
    opencodePermissionMode: controls.opencodePermissionMode,
    droidPermissionMode: controls.droidPermissionMode,
    copilotPermissionMode: controls.copilotPermissionMode,
    musePermissionMode: controls.musePermissionMode,
    devinPermissionMode: controls.devinPermissionMode,
    messagePlaceholder: placeholder,
    onModelChange: (id: string, options?: ModelPickerSelection) => {
      const store = useHomeComposerDraftStore.getState();
      const nextDescriptor = resolveScopedModelDescriptor(id, destinationScopeKey, isCloudTarget);
      const nextProvider = nextDescriptor ? resolveProviderGroupForModel(nextDescriptor) : null;
      if (options?.grokConnection) {
        const applied = applyHomeGrokModelPick({
          connection: options.grokConnection,
          nextProvider,
          machineKey: machineKey || null,
          selectedId: selected?.id ?? null,
          personal,
          isCloudTarget,
          scopeKey: homeGrokScopeKey,
          grokKey: launch.grokKey,
        });
        if (!applied.ok) {
          setSendHint(applied.reason);
          return false;
        }
        store.requestModel(null);
        recordRecent(id);
        setGrokChoice(applied.choice);
        setSendHint(null);
        const { grokConnection: _staged, ...cleanOptions } = options;
        setModelChoice({ id, options: { ...cleanOptions, fastMode: cleanOptions.fastMode ?? false }, fastTier: modelChoice?.fastTier ?? null });
        return true;
      }
      if (options?.connection) {
        if (!machineKey || !launch.picker) return false;
        const problem = connectionProblem({ connection: options.connection, picker: launch.picker,
          presetId: options.presetId, modelId: id, reading: launch.reading });
        if (problem) { setSendHint(problem); return false; }
        setGrokChoice(null);
        store.requestModel(id, isCloudTarget ? null : pick?.kind === "remote" ? machineKey : "local", {
          by: "person", machineKey, connection: options.connection,
          ...(options.presetId ? { presetId: options.presetId } : {}),
        });
      } else {
        if (isConnectionRoute(options?.presetId)) return false;
        if (nextProvider !== "grok" || provider !== "grok" || options?.presetId || isFreeModelId(id)) {
          setGrokChoice(null);
        }
        store.requestModel(null);
        recordRecent(id);
      }
      const choice = useHomeComposerDraftStore.getState().requestedPayer;
      if (choice === "invalid") return false;
      setModelChoice({ id, options: choice?.connection
        ? { fastMode: false, ...options, connection: choice.connection }
        : options ?? { fastMode: false }, fastTier: modelChoice?.fastTier ?? null });
      return true;
    },
    onReasoningEffortChange: (effort: string | null) => setEffortChoice({ modelId: effectiveModelId, effort }),
    onFastModeChange: (enabled: boolean, tier?: FastTier | null) => setModelChoice({
      // Keep Settings in charge of the payer. Changing speed is not a model pick.
      id: baseModelId,
      options: { ...baseOptions, fastMode: enabled },
      fastTier: tier ?? null,
      speedOnly: modelChoice ? modelChoice.speedOnly : true,
    }),
    onDraftChange: (value: string) => setDraft(value),
    onClearDraft: () => {
      // Clearing the box gives up the send it was for.
      clearPendingHomeOperation(accountProjectListUserId());
      useHomeComposerDraftStore.getState().requestModel(null);
      setModelChoice(null);
      setGrokChoice(null);
      setDraft("");
    },
    onSubmit: () => void triggerSend(),
    onInterrupt: noop,
    onApproval: noop,
    onAddAttachment: (attachment: AgentChatFileRef) => setAttachments((current) => (
      current.some((entry) => entry.path === attachment.path) ? current : [...current, attachment]
    )),
    onRemoveAttachment: (path: string) => setAttachments((current) => current.filter((entry) => entry.path !== path)),
    onSearchAttachments: searchNothing,
    onInteractionModeChange: (interactionMode: NativeControlState["interactionMode"]) => updateControls({ interactionMode }),
    onClaudeModeChange: (mode: NativeControlState["claudePermissionMode"]) => updateControls({
      interactionMode: mode === "plan" ? "plan" : "default",
      claudePermissionMode: mode,
    }),
    onCodexPresetChange: (next: Partial<NativeControlState>) => updateControls(next),
    onOpenCodePermissionModeChange: (opencodePermissionMode: NativeControlState["opencodePermissionMode"]) => updateControls({ opencodePermissionMode }),
    onDroidPermissionModeChange: (droidPermissionMode: NativeControlState["droidPermissionMode"]) => updateControls({ droidPermissionMode }),
    onCopilotPermissionModeChange: (copilotPermissionMode: NonNullable<NativeControlState["copilotPermissionMode"]>) => updateControls({ copilotPermissionMode }),
    onMusePermissionModeChange: (musePermissionMode: NativeControlState["musePermissionMode"], interactionMode: NativeControlState["interactionMode"]) => updateControls({ musePermissionMode, interactionMode }),
    onDevinPermissionModeChange: (devinPermissionMode: NonNullable<NativeControlState["devinPermissionMode"]>) => updateControls({
      devinPermissionMode,
      opencodePermissionMode: openCodePermissionModeForDevin(devinPermissionMode),
    }),
  };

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
          {useLiveDraftStore ? (
            <LiveDraftComposer {...sharedComposerProps} draftStore={draftStore} />
          ) : (
            <AgentChatComposer {...sharedComposerProps} draft={draft} />
          )}
        </div>
      </ChatRuntimeScopeProvider>

      {/* Work's launch shelf: where the chat runs, tucked under the prompt box. */}
      <div className="ade-chat-launch-shelf w-[calc(100%-6rem)] shrink-0" role="group" aria-label="Chat destination">
        <SceneFrost />
        <div className="flex min-w-0 items-center gap-1">
          <HomeProjectPicker
            open={projectMenuOpen}
            onOpenChange={setProjectMenuOpen}
            items={projectItems}
            selected={selected}
            disabled={locked}
            onSelect={(target) => {
              if (target.kind === "personal") useHomeComposerDraftStore.getState().requestModel(null);
              if (target.id !== selected?.id && localChoice?.options.credentialId && !requestedPayer) {
                setModelChoice(null);
              }
              if (target.kind !== "new" || selected?.kind !== "new") {
                setMachine(null);
                setLaneChoice(target.kind === "new" ? "primary" : "new-lane");
              }
              onSelectTarget(target);
            }}
            onOpenTarget={onOpenTarget}
            webMode={webMode}
            hasOwnComputer={hasOwnComputer}
            showChatWithoutProject={showChatWithoutProject}
            onProjectAction={onProjectAction}
            onClosed={() => setFocusRequest((current) => current + 1)}
          />
          {selected && !personal && (pick || syntheticCloudChosen || isNewProject) ? (
            <LanePicker
              value={laneControlValue}
              cloud={isCloudTarget}
              allowPrimaryOnCloud={allowPrimaryOnCloud}
              lanes={destinationLanes}
              lanesLoading={destinationLanesLoading}
              lanesFailed={destinationLanesFailed}
              onRetryLanes={() => {
                setLanesEntry(null);
                setLaneReadAttempt((attempt) => attempt + 1);
              }}
              disabled={locked}
              onChange={setLaneChoice}
            />
          ) : null}
          {selected && (personal || pick || syntheticCloudChosen || isNewProject || picks.length > 0) ? (
            <DraftMachinePicker
              machines={machineOptions}
              selectedMachineId={selectedMachineOptionId}
              onChange={(key) => {
                if (personal || key === HOME_PERSONAL_OPTION_ID) return;
                if (!requestedPayer) useHomeComposerDraftStore.getState().requestModel(null);
                useHomeComposerDraftStore.getState().dropRestoredDestination();
                setMachine({ project: selected.id, key });
                // Lanes belong to one computer's copy.
                if (typeof laneChoice === "object") setLaneChoice(isNewProject ? "primary" : "new-lane");
              }}
              disabled={locked}
              side="bottom"
              menuLabel="Run on"
              // No pick: the computer a kept draft named is gone, and this is where another is chosen.
              showWhenSingle={isNewProject || isCloudTarget || (!personal && !pick)}
            />
          ) : null}
          {selected && isCloudTarget && availableCloudTiers.length > 0 ? (
            <CloudSizeButton
              tiers={availableCloudTiers}
              tierId={cloudTierId}
              onChoose={setCloudTierId}
              disabled={locked}
              hoursLeftMilli={cloudHoursLeft}
              words={cloudWords}
              priced={cloudPriced}
              macOffer={cloudMacOffer}
              os={cloudOs}
              onChooseOs={setCloudOs}
            />
          ) : null}
          {selected && !personal && !isCloudTarget && pick && onShelfAction ? (
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <SmartTooltip
                content={{
                  label: "Open shell",
                  description: laneControlValue === "new-lane"
                    ? "Select a lane first — a shell needs a lane folder."
                    : "Launch a new shell in the selected lane.",
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 font-sans text-[11px] font-medium text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg/85 disabled:cursor-not-allowed disabled:opacity-35"
                  disabled={locked || laneControlValue === "new-lane"}
                  data-testid="home-open-shell-btn"
                  aria-label="Open shell in selected lane"
                  onClick={() => {
                    if (laneControlValue === "new-lane") return;
                    void onShelfAction({
                      action: "shell",
                      target: selected,
                      pick,
                      laneMode: chosenLane ? null : "primary",
                      laneId: chosenLane?.id ?? null,
                    });
                  }}
                >
                  <Terminal size={13} weight="regular" aria-hidden />
                  Shell
                </button>
              </SmartTooltip>
              <SmartTooltip
                content={{
                  label: "Import session",
                  description: laneControlValue === "new-lane"
                    ? "Choose the destination lane after opening the importer."
                    : "Continue a Claude, Codex, Droid, OpenCode, or Pi chat here.",
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 font-sans text-[11px] font-medium text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg/85 disabled:cursor-not-allowed disabled:opacity-35"
                  disabled={locked}
                  data-testid="home-import-session-btn"
                  aria-label="Import an external CLI session"
                  onClick={() => {
                    void onShelfAction({
                      action: "import",
                      target: selected,
                      pick,
                      laneMode: chosenLane ? null : laneControlValue === "primary" ? "primary" : "new-lane",
                      laneId: chosenLane?.id ?? null,
                    });
                  }}
                >
                  <DownloadSimple size={13} weight="regular" aria-hidden />
                  Import
                </button>
              </SmartTooltip>
            </div>
          ) : null}
        </div>
      </div>
    </div>
    </ChatChromeTintContext.Provider>
  );
}
