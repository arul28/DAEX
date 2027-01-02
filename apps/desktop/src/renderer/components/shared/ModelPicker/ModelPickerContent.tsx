import { useStreamerMode } from "../../../lib/streamerMode";
import { useCloudModelCatalog } from "../../../state/cloudModelCatalog";
import { navigateToAppTarget } from "../../../lib/openExternal";
import type { CloudKeyStatus } from "../../../lib/readCloudKeys";
import type { GrokNativeAccountConnection, GrokNativeKeyConnection } from "../../../lib/connectionLaunch";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useHarnessPresets } from "../../settings/harnesses/useHarnessPresets";
import { harnessPresetMatchesQuery, type HarnessPresetBody } from "../../../../shared/harnessPresets";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowClockwise, ChatCircleDots, MagnifyingGlass, TerminalWindow } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import {
  MODEL_REGISTRY,
  getModelById,
  modelSupportsFastMode,
  type FastTier,
  resolveCliProviderForModel,
  type AuthType,
  type ModelDescriptor,
  type ProviderFamily,
} from "../../../../shared/modelRegistry";
import {
  MODEL_PICKER_PROVIDER_ORDER,
  type ProviderGroupKey,
} from "../../../../shared/modelCatalog";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../shared/types/apiCredentials";
import { cn } from "../../ui/cn";
import { nativeKeyedProviderOf } from "../../../../shared/backgroundModel";
import { AutomationKeyNotice, useAutomationKey, type AutomationKeyPolicy, type NativeKeyProvider } from "../HomeApiKey";
import { MenuSettingsFooter, openSettingsLink } from "../../ui/MenuSettingsFooter";
import { Banner } from "../../ui/notice/Banner";
import { POPOVER_SURFACE_CLASS } from "../../ui/paneMenuTokens";
import { resolveProviderGroupForModel } from "../../../../shared/modelRegistry";
import { CloudChatKeyNotice, useCloudKeyChoice } from "./CloudChatKeyNotice";
import { resolveStagedGrokModelPick, type StagedGrokBilling } from "../../chat/workDraftConnections";
import { ModelListRow } from "./ModelListRow";
import {
  formatTokenCount,
  isPiRoutedModel,
  providerLabel,
  subProviderKey,
  subProviderLabel,
} from "./modelFacts";
import { FreeModelUsageGauge, PlusPlanBadge } from "./FreeModelBadge";
import { openCloudPlanSettings } from "../../remoteTargets/openCloudPlanSettings";
import { ModelRowLogo, ProviderLogo } from "../ProviderLogos";
import {
  ModelPickerRail,
  railSelectionCatalogFamily,
  railSelectionFamily,
  railSelectionLabel,
  type AuthStatus,
  type ModelPickerOpenTarget,
  type RailEntry,
  type RailSelection,
} from "./ModelPickerRail";
import { ModelPickerEmptyState, ProviderRefreshError, type UnsupportedProviderNotice } from "./ModelPickerEmptyState";
import { useModelFavorites } from "./useModelFavorites";
import { useModelRecents } from "./useModelRecents";
import { useProviderAuthStatus } from "./useProviderAuthStatus";
import { scoreModelPickerSearch } from "./modelPickerSearch";
import { sortModelItems } from "./modelOrdering";
import { ProviderSetupBanner } from "./providerEmptyState";
import {
  filterFallbackModelsToRuntimeCatalog,
  type RuntimeCatalogModelDescriptor,
} from "./modelCatalog";
import type { AgentChatModelCatalogRefreshProvider, OpenProjectBinding } from "../../../../shared/types";
import { familyForRefreshProvider, refreshProviderForFamily } from "./runtimeCatalogCache";
import { CustomPickerPane } from "./CustomPickerPane";
import { FreeModelsEmptyState } from "./FreeModelsEmptyState";
import { PickerEmptyMessage } from "./PickerEmptyMessage";
import { familyToolProvider, ProviderToolGate } from "./ProviderToolGate";
import { useFreeModelsStatus } from "./useFreeModelsStatus";
import { directConnectionReason } from "../../../../shared/connectionCompatibility";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../shared/whereScope";
import { ConnectionBlockNotice, ConnectionSelector } from "./ConnectionSourceBar";
import { useConnectionSources } from "./useConnectionSources";
import {
  apiConnectionModelRows,
  cloudCliTarget,
  connectionHarnessFamily,
  connectionHarnessForFamily,
  connectionHarnessLabel,
  connectionSelectorModelTarget,
  connectionSettingsEntry,
  listedConsoleModels,
  mixedPageConnection,
  pickerConnectionOf,
  pickerConnectionSelection,
  pickerModelId,
  pickerRouteLabel,
  pickerRowBlock,
  pickerRowBlockLine,
  pickerRowIsActive,
  pickerRowKey,
  pickerSourceIsBlocked,
  withPickerConnection,
  type ModelPickerConnectionPick,
  type ModelPickerConnections,
  type PickerActiveConnection,
  type PickerBlock,
  type PickerBlockKind,
  type PickerConnection,
  type PickerSource,
  ADD_API_KEY_LABEL,
  apiKeyFixTarget,
  OPENCODE_DAEX_FREE_TAB,
  OPENCODE_ZEN_FREE_TAB,
  withConsoleInventory,
  openCodeServiceGroup,
  orderOpenCodeTabs,
} from "./pickerConnections";
import { freeModelEntry, freeModelSourceLabel, isFreeModel } from "../../../../shared/freeModels";
import type { ConnectionHarness, ConnectionId } from "../../../../shared/connectionPreferences";
import {
  isOpenCodeApiConnectionProviderId,
  OPENCODE_API_CONNECTION_PROVIDER_PREFIX,
  openCodeConsoleModelSource,
} from "../../../../shared/apiConnections";
import {
  ADE_FREE_MODEL_MAKER_LABELS,
  ADE_FREE_MODELS_SOURCE_ID,
  ADE_FREE_OPENCODE_PROVIDER_ID,
  adeFreeModelById,
  adeFreeResetTime,
  adeFreeUsageNow,
  isAdeFreeModelId,
} from "../../../../shared/adeFreeModels";
import type { CloudFreeModelsUsage } from "../../../../shared/adeCloud";
import { FreeModelsDayBar } from "../../usage/FreeModelsDayBar";
import { useSmartBalanceProviders } from "../../settings/providers/accounts/useProviderInstances";
import { isImeComposing } from "../../../lib/imeComposition";
import { useLatestCallback } from "../../../lib/stableIdentity";

/**
 * The picker family that maps onto a smart-balanced CLI provider.
 *
 * Only Claude Code supports Smart balance across local logins, so only its rail
 * can carry the smart-balance note. Named here rather than derived so an
 * unrelated family can never inherit a sentence about accounts it does not have.
 */
const SMART_BALANCE_FAMILIES: Partial<Record<ProviderFamily, { provider: "claude"; label: string }>> = {
  anthropic: { provider: "claude", label: "Claude Code" },
};

/** A row (48px, fixed in ModelListRow) plus its 2px gap. Exact, so rows are never measured. */
const MODEL_ROW_HEIGHT = 50;

// Order matters for rail layout — top-tier providers first, then routers,
// then local runtimes. Listed here (not derived from PROVIDER_LABELS) because
// PROVIDER_LABELS may include experimental entries we don't want surfaced.
// ACP CLI families (Qwen / Kimi / Grok / Copilot) are first-class rails so
// they stay reachable before catalog refresh, same as Droid.
const PICKER_FAMILY_BY_GROUP: Record<ProviderGroupKey, ProviderFamily> = {
  claude: "anthropic",
  codex: "openai",
  muse: "muse",
  opencode: "opencode",
  pi: "pi",
  copilot: "github-copilot",
  grok: "xai",
  droid: "factory",
  kimi: "moonshot",
  qwen: "qwen",
  devin: "devin",
  antigravity: "antigravity",
  ollama: "ollama",
  lmstudio: "lmstudio",
};

const ALL_PROVIDER_FAMILIES: readonly ProviderFamily[] = MODEL_PICKER_PROVIDER_ORDER.map(
  (groupKey) => PICKER_FAMILY_BY_GROUP[groupKey],
);

function refreshProviderLabel(provider: AgentChatModelCatalogRefreshProvider): string {
  // Refresh ids are not family keys (`kimi` is the `moonshot` family).
  return providerLabel(familyForRefreshProvider(provider) ?? provider);
}

function providerIsReady(status: AuthStatus | undefined): boolean {
  return status === "ok" || status === "limited";
}

/** Picker grouping follows the selected harness; model.family remains the
 * underlying provider family for capability and logo metadata. */
function pickerFamilyForModel(model: ModelDescriptor): ProviderFamily {
  return isPiRoutedModel(model) ? "pi" : model.family;
}

function providerAuthEstablishesModelAvailability(model: ModelDescriptor): boolean {
  if (isPiRoutedModel(model)) return true;
  const provider = resolveCliProviderForModel(model);
  return provider === "claude"
    || provider === "codex"
    || provider === "muse"
    || provider === "droid"
    || provider === "qwen"
    || provider === "kimi"
    || provider === "grok"
    || provider === "copilot"
    || provider === "devin"
    || provider === "antigravity";
}

// The runtime catalog flags a model as requiring configuration when it is
// listed but not usable yet (an unconfigured OpenCode sub-provider, a missing
// API key, etc.). This boolean is precomputed in modelCatalog.ts, so reading it
// here costs nothing on the hot render path — it just makes the annotation
// authoritative for the picker's dim + connect-routing decision.
function modelRequiresConfiguration(model: ModelDescriptor): boolean {
  return (model as RuntimeCatalogModelDescriptor).catalogRequiresConfiguration === true;
}

/**
 * What a picker row hands back.
 *
 * `presetId` is set only by the Custom tab, and it is the picker's own type
 * rather than a chat type: this module can describe "the user picked a saved
 * harness" without the chat contract growing a field before the launch path
 * that reads it exists.
 */
export type ModelPickerSelection = {
  fastMode: boolean;
  /** Set when the selection came from a saved harness preset. */
  presetId?: string;
  /**
   * Set when the selection came from a row a stored API key makes reachable.
   * Never set together with `presetId`: a preset already names its own brain.
   */
  credentialId?: string;
  /** Set when the selection came from a Copilot row's context chip. */
  copilotContextTier?: "default" | "long_context";
  /**
   * The exact payer of the row. Set whenever the picker has `connections` and
   * the row names one. The launch must refuse it when `keyVersion` is no longer
   * the connection's own, and must never replace it with another payer.
   */
  connection?: ModelPickerConnectionPick;
  /** When true (e.g. picking an account/key in ConnectionSelector), commit without closing the popover. */
  keepOpen?: boolean;
  /** Staged Grok Build billing choice applied when picking a Grok model from another provider tab. */
  grokConnection?: GrokNativeAccountConnection | GrokNativeKeyConnection;
};

export type GrokBillingControl = {
  /** Active (or preview default) payer for Grok Build on this chat or draft. */
  active: "account" | "key";
  /** Availability of the saved xAI API key on this computer or DAEX Cloud. */
  keyStatus: "available" | "rejected" | "unavailable";
  /** Revision of the saved xAI API key when `keyStatus === "available"`. */
  keyVersion?: string | null;
  keyTail?: string | null;
  /**
   * True when the current chat or draft already runs on Grok Build so toggling
   * updates it in place. False when browsing Grok Build from another provider:
   * clicks stage the choice locally until a Grok model row is actually picked.
   */
  appliesImmediately?: boolean;
  onSelectMode: (mode: "account" | "key") => void;
};

export type ModelPickerContentProps = {
  /** The selected model; empty when the caller has none. Only this row is checked. */
  value: string;
  /**
   * Where the list opens when `value` is empty: a recent or first model. It
   * moves the tab and the scroll only; it is never shown as selected.
   */
  openAtValue?: string;
  /** Optional explicit rail target when opened programmatically (e.g. from a recovery card). */
  openTarget?: ModelPickerOpenTarget | null;
  models: readonly ModelDescriptor[];
  isAvailable: (modelId: string) => boolean;
  providerAuthStatus?: Partial<Record<ProviderFamily, AuthStatus>>;
  /**
   * Families whose runtime is not installed, from the same status as
   * `providerAuthStatus` (`familiesWithoutRuntime`). Their rows stay dimmed;
   * without it, a family that is not ready reads as a missing sign-in.
   */
  providerRuntimeMissing?: Partial<Record<ProviderFamily, true>>;
  onSelect: (modelId: string, options?: ModelPickerSelection) => void;
  /** Optional callback to tag a model into the prompt without switching the active model. */
  onTagModel?: (modelId: string, options?: ModelPickerSelection) => void;
  /** When true (e.g. active turn locks model switch), only `Tag @` mode is allowed. */
  tagOnly?: boolean;
  onRequestClose: () => void;
  /** Opens Settings › Providers › Custom from the Custom empty state. */
  onOpenHarnessSettings?: () => void;
  /**
   * The runtime catalog bucket this picker reads. Forwarded to the preset rows
   * so a pinned picker names a runtime-only model instead of printing its slug.
   */
  catalogScopeKey?: string;
  /** `force` skips the freshness check (a runtime that just landed on the machine). */
  onProviderRailSelect?: (family: ProviderFamily, options?: { force?: boolean }) => void;
  /**
   * When true, hide any permission-related rail/picker rows so the user only
   * chooses model + fast-mode + reasoning, because the caller already pins the
   * permission tier.
   *
   * v1 ModelPickerContent does not render permission rows directly — the
   * permission picker lives in `AgentChatComposer.tsx` alongside the model
   * picker — so this flag is a forward-compat hook. It is propagated to
   * children that may render permission-aware affordances (e.g. sign-in
   * rails) so they can elide them when the permission tier is pinned.
   */
  hidePermissionRail?: boolean;
  refreshingProvider?: AgentChatModelCatalogRefreshProvider | null;
  refreshErrorProvider?: AgentChatModelCatalogRefreshProvider | null;
  onOpenSignIn?: (family?: ProviderFamily, authTypes?: readonly AuthType[]) => void;
  hideSignInFamilies?: readonly ProviderFamily[];
  cloudChatMode?: boolean;
  cloudKeyScope?: string;
  cloudClaudeKeyStatus?: CloudKeyStatus;
  cloudCodexKeyStatus?: CloudKeyStatus;
  cloudClaudeKeyDefault?: boolean;
  cloudCodexKeyDefault?: boolean;
  /** Single-provider Grok Build billing switch (Grok Build sign-in vs saved xAI API key). */
  grokBilling?: GrokBillingControl | null;
  allowCliOnlyModels?: boolean;
  /**
   * Whether this picker offers the Custom rail entry at all.
   *
   * False for a surface launching a tracked CLI. Four of the ten harnesses
   * take no key from the launch, so a preset chosen there would be silently
   * dropped — and offering a choice that is then ignored is worse than not
   * offering it. The launch path enforces the same rule
   * (`shared/harnessPresetCliGate.ts`); this is the half that keeps the user
   * from making the choice in the first place.
   */
  listsHarnessPresets?: boolean;
  /**
   * Whether this picker starts a chat or a tracked CLI. The Custom tab shows
   * in both; in CLI mode the CLIs that take no endpoint from the launch are
   * listed as unavailable with the reason.
   */
  harnessLaunchMode?: "chat" | "cli";
  /** The saved preset or ad-hoc route id the surface runs on, for the Custom tab's highlight. */
  activePresetId?: string | null;
  allowRegistryExpansion?: boolean;
  registryFilter?: (model: ModelDescriptor) => boolean;
  /** Explains why a provider family is excluded by this picker (e.g. scout eligibility). */
  unsupportedProviderReason?: (family: ProviderFamily) => UnsupportedProviderNotice | null;
  /**
   * Fast mode is a single bit on the surface, and it belongs to whichever model
   * is selected — so only the selected row ever draws an "on" chip. Without
   * `onFastModeChange` (or `onFastModeLocked` on a locked account) the surface
   * has not opted in and no row shows a fast affordance.
   */
  fastMode?: boolean;
  /** The selected model's Fast tier, when Fast is on. */
  fastTier?: FastTier | null;
  /** The surface can carry Fast's tier; only then do rows offer Ultrafast. */
  ultrafastEnabled?: boolean;
  /**
   * The tier the server last reported for this chat's Fast. Shown on the
   * selected row so a request the server declined or downgraded is visible.
   */
  effectiveFastTier?: string | null;
  onFastModeChange?: (next: boolean, tier?: FastTier) => void;
  /**
   * Set when the account does not allow Fast. The Fast chips still show, but a
   * press that would turn Fast on calls this instead, before anything is
   * selected or recorded as recent.
   */
  onFastModeLocked?: () => void;
  /** Why Fast cannot run with the selected model's other picks; shown on its chip. */
  fastModeUnavailableReason?: string | null;
  copilotContextTier?: "default" | "long_context";
  onCopilotContextTierChange?: (modelId: string, next: "default" | "long_context") => void;
  /** Prompt-box / chat machine for OpenCode-installed and auth probes. */
  runtimePin?: OpenProjectBinding | null;
  /**
   * The ADE Free Models this picker offers (`shared/adeFreeModels.ts`): the
   * ids the account lists as available here, already narrowed to chat. They
   * come from the account, not the machine's OpenCode list, so they show on
   * every machine; every other ADE Free Models row is left out.
   */
  adeFreeModelIds?: readonly string[];
  onSwitchToChat?: () => void;
  /** DAEX Free Models that do not draw from the daily bar under normal use. */
  adeFreeNoBarModelIds?: readonly string[];
  /** Paid-plan DAEX Free Models shown to Free accounts under "Included with Plus". */
  adeFreeUpgradeModelIds?: readonly string[];
  /**
   * The ADE Free Models rows are held: they stay listed with a lock and this
   * short line in place of their details, and a pick goes to `ModelPicker`,
   * which decides what it does. Under the GitHub rule (`dimmed: false`) the
   * rows look available and a pick opens the unlock sheet; in a chat that
   * reports to its parent (`dimmed: true`) they look unavailable and a pick
   * only says why.
   */
  adeFreeLock?: AdeFreeRowLock | null;
  /** The account's day of DAEX Free Models, for the bar on their list. Null: an older server, or none to show. */
  adeFreeUsage?: CloudFreeModelsUsage | null;
  /**
   * `ModelPicker`'s own: the models come from the account, so nothing here
   * asks the picker's machine (which may be asleep), and no page offers a
   * download or a refresh there. OpenCode is always there on DAEX Cloud.
   */
  modelsFromAccount?: boolean;
  accountModels?: AccountModelsSource | null;
  /** The picker of an automation on DAEX Cloud: Claude and Codex models wait for an API key there. */
  automationKeys?: AutomationKeyPolicy | null;
  /** The accounts and keys that each harness can use here (`buildPickerConnections`). Absent: no source tabs. */
  connections?: ModelPickerConnections | null;
};

/** What a resting DAEX Cloud computer's picker needs beside its model ids. */
export type AccountModelsSource = {
  /** Reads the computer's saved list from the account. The picker calls it when it opens. Answers whether that list is whole. */
  read: () => Promise<boolean>;
  /** The first read is on its way, for a moment only: the rows below are not the computer's yet. */
  loading: boolean;
  /** The account got an OpenRouter key after the computer saved its list. */
  openRouterAfterStart: boolean;
};

/** How the ADE Free Models rows are held in the list (`ModelPickerContentProps.adeFreeLock`). */
export type AdeFreeRowLock = { line: string; dimmed: boolean };

const HARNESS_PICKER_FAMILY: Record<HarnessPresetBody, ProviderFamily> = {
  claude: "anthropic",
  codex: "openai",
  opencode: "opencode",
  droid: "factory",
  pi: "pi",
  qwen: "qwen",
  kimi: "moonshot",
  grok: "xai",
  copilot: "github-copilot",
};

/** The provider pages an automation's key line stays on, with or without models. */
const KEY_PROVIDER_BY_FAMILY: Partial<Record<ProviderFamily, NativeKeyProvider>> = { anthropic: "claude", openai: "codex" };

/**
 * The provider whose key a row would need in an automation on DAEX Cloud. A row with
 * its own credential and every Custom setup is its own route.
 */
function nativeKeyRowProvider(model: ModelDescriptor): NativeKeyProvider | null {
  return model.credentialId ? null : nativeKeyedProviderOf(model.id);
}

/** One tab above the list. `source` is set when the tab is an account or key source. */
type ProviderTab = {
  key: string;
  label: string;
  models: ModelDescriptor[];
  hasAvailable: boolean;
  source?: PickerSource;
  connection?: PickerConnection | null;
  blocked?: boolean;
};

function sourceTabKey(harness: string, source: string, kind: PickerConnection["kind"]): string {
  return harness === "opencode" && kind === "account" ? `login:${source}` : `source:${harness}:${source}`;
}

/** OpenCode's own services each get a tab; every other model keeps its sub-provider's. */
function providerTabOf(model: ModelDescriptor, family: ProviderFamily): { key: string; label: string } {
  return (family === "opencode" ? openCodeServiceGroup(model) : null)
    ?? { key: subProviderKey(model), label: subProviderLabel(model) || providerLabel(family) };
}

const ADE_FREE_TAB_KEY = `free:${ADE_FREE_MODELS_SOURCE_ID}`;
const NO_ADE_FREE_MODELS: readonly string[] = [];

export const ModelPickerContent = memo(function ModelPickerContent({
  value,
  openAtValue,
  openTarget = null,
  models,
  isAvailable,
  providerAuthStatus,
  providerRuntimeMissing,
  onSelect,
  onTagModel,
  tagOnly = false,
  onRequestClose,
  onOpenHarnessSettings,
  catalogScopeKey,
  onProviderRailSelect,
  refreshingProvider,
  refreshErrorProvider,
  onOpenSignIn,
  hideSignInFamilies: hiddenSignInFamilies,
  hidePermissionRail = false,
  cloudChatMode = false,
  cloudKeyScope,
  cloudClaudeKeyStatus = "unknown",
  cloudCodexKeyStatus = "unknown",
  cloudClaudeKeyDefault = false,
  cloudCodexKeyDefault = false,
  grokBilling = null,
  allowCliOnlyModels = false,
  listsHarnessPresets = true,
  harnessLaunchMode = allowCliOnlyModels ? "cli" : "chat",
  activePresetId = null,
  allowRegistryExpansion = true,
  registryFilter,
  unsupportedProviderReason,
  fastMode = false,
  onFastModeChange,
  onFastModeLocked,
  fastTier = null,
  ultrafastEnabled = false,
  effectiveFastTier = null,
  fastModeUnavailableReason = null,
  copilotContextTier = "default",
  onCopilotContextTierChange,
  runtimePin = null,
  adeFreeModelIds = NO_ADE_FREE_MODELS,
  onSwitchToChat,
  adeFreeNoBarModelIds = NO_ADE_FREE_MODELS,
  adeFreeUpgradeModelIds = NO_ADE_FREE_MODELS,
  adeFreeLock = null,
  adeFreeUsage = null,
  modelsFromAccount = false,
  accountModels = null,
  automationKeys = null,
  connections = null,
}: ModelPickerContentProps) {
  // A plan sign-in cannot make these two families available in Cloud Chat.
  // This includes the setup banner and keyboard paths as well as each row.
  const hideSignInFamilies = useMemo<readonly ProviderFamily[] | undefined>(() =>
    cloudChatMode ? [...(hiddenSignInFamilies ?? []), "anthropic", "openai"] : hiddenSignInFamilies,
  [cloudChatMode, hiddenSignInFamilies]);
  // hidePermissionRail is currently a forward-compat hook (see prop docs).
  // Reference it so unused-var lint stays quiet, and so future code paths
  // that branch on the flag can drop in here without touching the signature.
  void hidePermissionRail;
  const [query, setQuery] = useState(() => (openTarget?.kind === "tag" ? openTarget.query ?? "" : ""));
  const isTagMode = Boolean(onTagModel) && (tagOnly || openTarget?.kind === "tag");
  const [stagedGrokBilling, setStagedGrokBilling] = useState<StagedGrokBilling | null>(null);
  const [grokBillingRefusal, setGrokBillingRefusal] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!grokBilling || grokBilling.appliesImmediately !== false) {
      setStagedGrokBilling(null);
      setGrokBillingRefusal(null);
      return;
    }
    if (stagedGrokBilling?.mode === "key") {
      const check = resolveStagedGrokModelPick({
        staged: stagedGrokBilling,
        keyStatus: grokBilling.keyStatus,
        keyVersion: grokBilling.keyVersion,
      });
      if (check.kind === "refuse") {
        setStagedGrokBilling(null);
        setGrokBillingRefusal(check.reason);
      }
    }
  }, [grokBilling, stagedGrokBilling]);

  const effectiveGrokBillingActive: "account" | "key" = grokBilling?.appliesImmediately === false
    ? (stagedGrokBilling?.mode ?? grokBilling.active)
    : (grokBilling?.active ?? "account");

  const handleSelectGrokBillingMode = useCallback((mode: "account" | "key") => {
    if (!grokBilling) return;
    setGrokBillingRefusal(null);
    if (grokBilling.appliesImmediately === false) {
      if (mode === "key") {
        const check = resolveStagedGrokModelPick({
          staged: { mode: "key", keyVersion: grokBilling.keyVersion },
          keyStatus: grokBilling.keyStatus,
          keyVersion: grokBilling.keyVersion,
        });
        if (check.kind === "refuse") {
          setStagedGrokBilling(null);
          setGrokBillingRefusal(check.reason);
          return;
        }
        setStagedGrokBilling({ mode: "key", keyVersion: grokBilling.keyVersion });
      } else {
        setStagedGrokBilling({ mode: "account" });
      }
      return;
    }
    grokBilling.onSelectMode(mode);
  }, [grokBilling]);
  // On touch screens the keyboard would cover the newly opened model list.
  const focusSearch = useCallback(() => {
    if (!window.matchMedia?.("(pointer: coarse)").matches) searchRef.current?.focus({ preventScroll: true });
  }, []);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { favorites, isFavorite, toggleFavorite } = useModelFavorites();
  const { recents, recordUsage } = useModelRecents();
  const hasExternalAuthStatus = Boolean(providerAuthStatus && Object.keys(providerAuthStatus).length > 0);
  const internalAuth = useProviderAuthStatus({
    enabled: !modelsFromAccount,
    loadStatus: !hasExternalAuthStatus,
    ...(allowCliOnlyModels ? { allowCliOnlyModels: true } : {}),
    ...(runtimePin ? { runtimePin } : {}),
  });

  const { status: freeModels, refresh: refreshFreeModelsMachine } = useFreeModelsStatus(runtimePin, !modelsFromAccount);
  const recentSet = useMemo(() => new Set(recents), [recents]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const effectiveAuth = useMemo<Partial<Record<ProviderFamily, AuthStatus>>>(() => {
    if (hasExternalAuthStatus) {
      return providerAuthStatus ?? internalAuth.status;
    }
    return internalAuth.status;
  }, [hasExternalAuthStatus, providerAuthStatus, internalAuth.status]);

  const connectionSources = useConnectionSources(connections, value);
  const activeConnection = connectionSources.active;
  // Also list plans without a saved key so the picker can explain what is missing.
  const consoleCatalog = useCloudModelCatalog(Boolean(connections?.harnesses.opencode));

  // The cheap binary probe answers "is OpenCode installed?" in ms (separate
  // from the slow full getStatus probe). Until that lands we don't render
  // the OpenCode-required empty state — we just show an empty list so we
  // don't make a false "OpenCode needed" claim during the brief unknown
  // window.
  const opencodeBinaryInstalled = internalAuth.opencodeBinaryInstalled;
  const opencodeBinaryKnown = internalAuth.binaryProbed;
  /** The probe answered and OpenCode is not on the machine. */
  const opencodeMissing = !modelsFromAccount && opencodeBinaryKnown && !opencodeBinaryInstalled;
  const isOpencodeRequiredFamily = useCallback(
    (family: ProviderFamily): family is "opencode" | "ollama" | "lmstudio" =>
      family === "opencode" || family === "ollama" || family === "lmstudio",
    [],
  );

  const familyIsReady = useCallback(
    (family: ProviderFamily): boolean => {
      const status = effectiveAuth[family];
      if (status == null) return true;
      return status === "ok" || status === "limited";
    },
    [effectiveAuth],
  );

  // The family's runtime is not installed on the picker's machine, so a
  // sign-in alone cannot make it usable: its rows stay dimmed, as before.
  // A host that passes its own `providerAuthStatus` passes this from the same
  // status, or nothing: then its families read as a missing sign-in.
  const runtimeMissing = hasExternalAuthStatus ? providerRuntimeMissing : internalAuth.runtimeMissing;
  const familyRuntimeMissing = useCallback(
    (family: ProviderFamily): boolean => runtimeMissing?.[family] === true,
    [runtimeMissing],
  );
  // Ready, or only its sign-in is missing: a click selects the model.
  const familySelectable = useCallback(
    (family: ProviderFamily): boolean => familyIsReady(family) || !familyRuntimeMissing(family),
    [familyIsReady, familyRuntimeMissing],
  );

  // ADE Free Models are the account's to offer: only the ids it lists here,
  // added when the machine's list lacks them, and none in CLI mode.
  const adeFreeModelIdsKey = adeFreeModelIds.join("\n");
  const withAdeFreeModels = useCallback(
    (list: readonly ModelDescriptor[]): readonly ModelDescriptor[] => {
      const allowed = new Set(adeFreeModelIds);
      const out = list.filter((m) => !isAdeFreeModelId(m.id));
      if (allowed.size === 0) return out.length === list.length ? list : out;
      // In the account's order, cheapest first, whatever order the machine listed them in.
      const listed = new Map(list.filter((m) => allowed.has(m.id)).map((m) => [m.id, m]));
      for (const id of adeFreeModelIds) {
        const descriptor = listed.get(id) ?? getModelById(id);
        if (descriptor) out.push(descriptor);
      }
      return out;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the ids, not the array's identity.
    [adeFreeModelIdsKey],
  );

  const forAutomation = automationKeys !== null;
  const ambientModels = useMemo<readonly ModelDescriptor[]>(() => {
    if (!allowRegistryExpansion) return withAdeFreeModels(models);
    const merged = new Map<string, ModelDescriptor>();
    for (const m of models) merged.set(m.id, m);
    for (const m of MODEL_REGISTRY) {
      if (m.deprecated) continue;
      if (registryFilter && !registryFilter(m)) continue;
      if (!merged.has(m.id)) merged.set(m.id, m);
    }
    const runtimeCatalogModels = models.filter(
      (model): model is RuntimeCatalogModelDescriptor =>
        (model as RuntimeCatalogModelDescriptor).catalogAvailable === true,
    );
    return withAdeFreeModels(filterFallbackModelsToRuntimeCatalog([...merged.values()], runtimeCatalogModels));
  }, [allowRegistryExpansion, models, registryFilter, withAdeFreeModels]);

  // Apply this after registry expansion, before search, favorites, recents and provider tabs.
  const listedConsole = useMemo(
    () => connections?.consoleModels ?? listedConsoleModels(consoleCatalog.loading || consoleCatalog.error ? null : consoleCatalog.catalog),
    [connections?.consoleModels, consoleCatalog.catalog, consoleCatalog.error, consoleCatalog.loading],
  );
  const expandedModels = useMemo(() => withConsoleInventory(ambientModels, listedConsole),
    [ambientModels, listedConsole]);

  const providersPresent = useMemo<ProviderFamily[]>(() => {
    const families = ALL_PROVIDER_FAMILIES;
    const set = new Set<ProviderFamily>();
    for (const m of expandedModels) {
      const pickerFamily = pickerFamilyForModel(m);
      set.add(pickerFamily);
    }
    // Always include first-class provider families (Droid, ACP CLIs,
    // OpenCode, local runtimes). Their models may not exist until a catalog
    // refresh runs, but the rail entry must still be reachable with
    // "Only models I can use" on.
    for (const family of families) set.add(family);
    // Stabilize rail order so it doesn't flicker as catalog discovery streams in.
    return families.filter((family) => set.has(family))
      .concat([...set].filter((family) => !families.includes(family)));
  }, [expandedModels]);

  // A CLI draft can still offer the switch when its machine has no free CLI models.
  const showsFreeEntry = useMemo(
    () => allowRegistryExpansion || Boolean(onSwitchToChat) || expandedModels.some(isFreeModel),
    [allowRegistryExpansion, expandedModels, onSwitchToChat],
  );
  // Only the current target's catalog can offer a tested key. A favorite or
  // a previously selected model can remain in the list after access is lost.
  const apiKeyModels = useMemo(() => {
    if (opencodeMissing || familyRuntimeMissing("opencode") || unsupportedProviderReason?.("opencode")) return [];
    return expandedModels.filter(m => m.apiKeyTested && isOpenCodeApiConnectionProviderId(m.openCodeProviderId)
      && isAvailable(m.id) && !modelRequiresConfiguration(m));
  }, [expandedModels, familyRuntimeMissing, isAvailable, opencodeMissing, unsupportedProviderReason]);
  const showsApiKeys = apiKeyModels.length > 0;
  const railEntries = useMemo<RailEntry[]>(() => {
    // Free models come first, so they are the first thing a person sees.
    const out: RailEntry[] = [
      ...(showsFreeEntry ? [{ kind: "free" } as RailEntry] : []),
      ...(listsHarnessPresets ? [{ kind: "harnesses" } as RailEntry] : []),
      { kind: "favorites" },
      { kind: "recents" },
    ];
    for (const family of providersPresent) {
      out.push({ kind: "provider", family, label: providerLabel(family) });
      if (family === "github-copilot" && showsApiKeys) out.push({ kind: "apiKeys" });
    }
    return out;
  }, [listsHarnessPresets, providersPresent, showsApiKeys, showsFreeEntry]);

  // A recent model may be hidden now (DAEX Free Models with ads off): Recents would open empty.
  const hasListedRecent = useMemo(() => expandedModels.some((m) => recentSet.has(m.id)), [expandedModels, recentSet]);
  const resolveOpenTargetRail = useCallback((target: ModelPickerOpenTarget): { rail: RailSelection; awaitingAuth: boolean } => {
    if (target.kind === "provider") {
      if (providersPresent.includes(target.rail)) {
        return { rail: `provider:${target.rail}`, awaitingAuth: false };
      }
      return {
        rail: showsFreeEntry ? "free" : providersPresent[0] ? `provider:${providersPresent[0]}` : "favorites",
        awaitingAuth: false,
      };
    }
    if (target.kind === "free" && showsFreeEntry) return { rail: "free", awaitingAuth: false };
    // Smart target: favorites -> recents -> first signed-in provider -> free / first provider.
    if (favorites.length > 0) return { rail: "favorites", awaitingAuth: false };
    if (hasListedRecent) return { rail: "recents", awaitingAuth: false };
    const authKeys = Object.keys(effectiveAuth);
    const firstAuthed = providersPresent.find((family) => providerIsReady(effectiveAuth[family]));
    if (firstAuthed) return { rail: `provider:${firstAuthed}`, awaitingAuth: false };
    return {
      rail: showsFreeEntry ? "free" : providersPresent[0] ? `provider:${providersPresent[0]}` : "favorites",
      awaitingAuth: authKeys.length === 0,
    };
  }, [effectiveAuth, favorites.length, hasListedRecent, providersPresent, showsFreeEntry]);

  const initialSelectionRef = useRef<RailSelection | null>(null);
  const smartTargetAwaitingAuthRef = useRef(false);
  if (initialSelectionRef.current == null) {
    if (openTarget) {
      const resolved = resolveOpenTargetRail(openTarget);
      initialSelectionRef.current = resolved.rail;
      smartTargetAwaitingAuthRef.current = resolved.awaitingAuth;
    } else {
      const activeModel = expandedModels.find((m) => m.id === (value || openAtValue));
      // With nothing signed in, the free models are the ones that work, so
      // the picker opens on them.
      const activeKeyFamily = activeConnection && !activeConnection.id.startsWith("account:")
        ? connectionHarnessFamily(activeConnection.harness) : null;
      if (activeModel && apiKeyModels.includes(activeModel)) {
        initialSelectionRef.current = "apiKeys";
      } else if (activeKeyFamily && providersPresent.includes(activeKeyFamily)) {
        // The page that shows the key this chat uses.
        initialSelectionRef.current = `provider:${activeKeyFamily}`;
      } else if (freeModels?.nothingSignedIn && showsFreeEntry) {
        initialSelectionRef.current = "free";
      } else if (hasListedRecent) {
        initialSelectionRef.current = "recents";
      } else if (activeModel && isFreeModel(activeModel)) {
        initialSelectionRef.current = "free";
      } else {
        initialSelectionRef.current = activeModel
          ? `provider:${pickerFamilyForModel(activeModel)}`
          : providersPresent[0]
            ? `provider:${providersPresent[0]}`
            : "favorites";
      }
    }
  }
  const [selection, setSelection] = useState<RailSelection>(initialSelectionRef.current);
  useEffect(() => {
    if (selection === "apiKeys" && !showsApiKeys) setSelection("provider:opencode");
  }, [selection, showsApiKeys]);

  // Focus after the first paint, not in a layout effect: focusing forces a
  // style and layout pass, and on mount the popover has not been placed yet,
  // so it ran a second, wasted pass before the panel could appear.
  useEffect(() => {
    const frame = requestAnimationFrame(focusSearch);
    return () => cancelAnimationFrame(frame);
  }, [focusSearch]);

  // With the AI status not read yet at open, the picker opens on another
  // page. When the first status says nothing is signed in, move to the Free
  // page, unless the person already picked a page (or opened to an explicit target).
  const railPickedRef = useRef(openTarget != null);
  const lastOpenTargetRef = useRef<ModelPickerOpenTarget | null>(openTarget);
  useEffect(() => {
    if (!openTarget || openTarget === lastOpenTargetRef.current) return;
    lastOpenTargetRef.current = openTarget;
    if (openTarget.kind === "tag" && onTagModel) {
      if (typeof openTarget.query === "string") setQuery(openTarget.query);
    }
    railPickedRef.current = true;
    const resolved = resolveOpenTargetRail(openTarget);
    smartTargetAwaitingAuthRef.current = resolved.awaitingAuth;
    setSelection(resolved.rail);
    const catalogFamily = railSelectionCatalogFamily(resolved.rail);
    const railFamily = railSelectionFamily(resolved.rail);
    if (catalogFamily && !(railFamily != null && unsupportedProviderReason?.(railFamily) != null)) {
      onProviderRailSelect?.(catalogFamily);
    }
  }, [onProviderRailSelect, onTagModel, openTarget, resolveOpenTargetRail, unsupportedProviderReason]);

  useEffect(() => {
    if (!smartTargetAwaitingAuthRef.current) return;
    if (Object.keys(effectiveAuth).length === 0) return;
    smartTargetAwaitingAuthRef.current = false;
    const firstAuthed = providersPresent.find((family) => providerIsReady(effectiveAuth[family]));
    if (!firstAuthed) return;
    const nextRail: RailSelection = `provider:${firstAuthed}`;
    setSelection(nextRail);
    if (unsupportedProviderReason?.(firstAuthed) == null) {
      onProviderRailSelect?.(firstAuthed);
    }
  }, [effectiveAuth, onProviderRailSelect, providersPresent, unsupportedProviderReason]);

  const freeStatusSeenRef = useRef(freeModels != null);
  useEffect(() => {
    if (freeStatusSeenRef.current || freeModels == null) return;
    freeStatusSeenRef.current = true;
    if (railPickedRef.current || !freeModels.nothingSignedIn || !showsFreeEntry) return;
    onProviderRailSelect?.("opencode");
    setSelection("free");
  }, [freeModels, onProviderRailSelect, showsFreeEntry]);

  const handleSelectRail = useCallback((next: RailSelection) => {
    railPickedRef.current = true;
    smartTargetAwaitingAuthRef.current = false;
    // Free models come from OpenCode's catalog, so the Free page refreshes it.
    // Skip catalog refresh for provider rails that are unsupported on this picker.
    const family = railSelectionCatalogFamily(next);
    const railFamily = railSelectionFamily(next);
    const isUnsupportedRail = railFamily != null && unsupportedProviderReason?.(railFamily) != null;
    if (family && !isUnsupportedRail) onProviderRailSelect?.(family);
    setSelection(next);
    focusSearch();
  }, [focusSearch, onProviderRailSelect, unsupportedProviderReason]);

  // Show every model (signed-out ones stay selectable and tagged clearly);
  // only gate out OpenCode-hosted runtimes when the OpenCode binary is known missing.
  const filterAvailable = useCallback(
    (m: ModelDescriptor): boolean => {
      if (opencodeMissing && isOpencodeRequiredFamily(pickerFamilyForModel(m))) {
        return false;
      }
      return true;
    },
    [isOpencodeRequiredFamily, opencodeMissing],
  );

  const searchActive = query.trim().length > 0;
  const harnessesActive = listsHarnessPresets && selection === "harnesses";
  const isHarnessEligible = useCallback(
    (harness: HarnessPresetBody): boolean =>
      !unsupportedProviderReason?.(HARNESS_PICKER_FAMILY[harness]),
    [unsupportedProviderReason],
  );
  // Search covers the model catalog only. Saved custom providers that match
  // are named beside the count, one click from their own tab.
  const { presets: harnessPresets } = useHarnessPresets();
  const matchingCustomCount = useMemo(
    () => (listsHarnessPresets && searchActive && !harnessesActive
      ? harnessPresets.filter((preset) => isHarnessEligible(preset.harness) && harnessPresetMatchesQuery(preset, query)).length
      : 0),
    [harnessPresets, harnessesActive, isHarnessEligible, listsHarnessPresets, query, searchActive],
  );

  // The Custom tab searches its own lists (saved providers and what the Run-in
  // harness can reach): the box in front of you filters the list you are
  // looking at, which is the only behaviour that does not require explaining.
  const handleCustomSelect = useCallback(
    (modelId: string, presetId: string | undefined) => {
      onSelect(modelId, presetId ? { fastMode: false, presetId } : { fastMode: false });
    },
    [onSelect],
  );

  const toSearchItem = useCallback(
    (m: ModelDescriptor) => {
      const connection = pickerConnectionOf(m);
      return {
        name: m.displayName,
        shortName: m.apiConnectionName ? m.openCodeModelId ?? m.shortId : m.shortId,
        // "free" finds every free model from any page. A source or key name finds its rows.
        aliases: [
          ...(m.aliases ?? []),
          ...(isFreeModel(m) ? ["free"] : []),
          ...(connection ? [connection.sourceLabel, connection.label] : []),
        ],
        subProvider: subProviderLabel(m) ?? undefined,
        family: pickerFamilyForModel(m),
        providerDisplayName: providerLabel(pickerFamilyForModel(m)),
        isFavorite: connection?.kind !== "api" && favoriteSet.has(m.id),
      };
    },
    [favoriteSet],
  );

  /**
   * One row for each payer that can run the model, for search. A payer that
   * cannot run still shows when no other one can, so the model is never missing
   * without a reason.
   */
  const { rowsFor, extraRows, attachOpenCode } = connectionSources;
  const mixedRows = useCallback((pool: readonly ModelDescriptor[], every: boolean): ModelDescriptor[] => {
    if (!connections) return [...pool];
    const rows = pool.flatMap((m): ModelDescriptor[] => {
      if (m.credentialId) return [m];
      const family = pickerFamilyForModel(m);
      if (family === "opencode") return [attachOpenCode(m)];
      const harness = connectionHarnessForFamily(family);
      const view = harness ? connections.harnesses[harness] : undefined;
      if (!view) return [m];
      if (!every) return rowsFor([m], mixedPageConnection(view, activeConnection), view.sources.find((entry) => entry.kind === "account"));
      const all = view.sources.flatMap((source) => {
        const chosen = connectionSources.chosen(view, source);
        // A saved API connection lists its own models (`extraRows`).
        const native = chosen?.kind === "api" ? source.connections.find((entry) => entry.kind !== "api") ?? null : chosen;
        return native || source.kind === "account" ? rowsFor([m], native, source) : [];
      });
      const usable = all.filter((row) => !pickerRowBlock(row, harnessLaunchMode));
      return usable.length > 0 ? usable : all.slice(0, 1);
    });
    if (!every) return rows;
    // A Console key's model can be in the catalog too. The row that can start a chat is the one to show.
    const byKey = new Map(rows.map((row) => [pickerRowKey(row), row]));
    for (const row of extraRows()) {
      const listed = byKey.get(pickerRowKey(row));
      if (!listed || pickerRowBlock(listed, harnessLaunchMode)) byKey.set(pickerRowKey(row), row);
    }
    return [...byKey.values()];
  }, [activeConnection, attachOpenCode, connectionSources, connections, extraRows, harnessLaunchMode, rowsFor]);

  const candidateModels = useMemo<ModelDescriptor[]>(() => {
    let pool: ModelDescriptor[] = [];
    if (harnessesActive) return pool;
    if (searchActive) {
      pool = mixedRows(expandedModels, true).filter(filterAvailable);
    } else if (selection === "favorites") {
      pool = mixedRows(expandedModels.filter((m) => favoriteSet.has(m.id)), false).filter(filterAvailable);
    } else if (selection === "recents") {
      const order = new Map(recents.map((id, i) => [id, i] as const));
      pool = mixedRows(expandedModels.filter((m) => recentSet.has(m.id)), false)
        .filter(filterAvailable)
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      return pool;
    } else if (selection === "apiKeys") {
      pool = apiKeyModels.map(attachOpenCode);
    } else if (selection === "free") {
      // Free models need no sign-in, so "Only models I can use" never hides
      // them; only a missing OpenCode does.
      pool = opencodeMissing ? [] : expandedModels.filter(isFreeModel);
    } else {
      const family = railSelectionFamily(selection);
      pool = expandedModels
        .filter((m) => pickerFamilyForModel(m) === family)
        .filter(filterAvailable);
      // The source tabs below replace this list for a harness with connections.
    }

    if (searchActive) {
      const scored: Array<{ model: ModelDescriptor; score: number }> = [];
      for (const m of pool) {
        const score = scoreModelPickerSearch(toSearchItem(m), query);
        if (score === null) continue;
        scored.push({ model: m, score });
      }
      scored.sort((a, b) => a.score - b.score);
      return scored.map((entry) => entry.model);
    }

    const sorted = sortModelItems(
      pool.map((m) => ({ modelId: m.id, _model: m })),
      { favoriteModelIds: favoriteSet, groupFavorites: true },
    ).map((entry) => entry._model);
    // DAEX Free Models stay cheapest first: a favorite doesn't move up there.
    if (selection === "free" || selection === "provider:opencode") return [...pool.filter((m) => isAdeFreeModelId(m.id)), ...sorted.filter((m) => !isAdeFreeModelId(m.id))];
    return sorted;
  }, [
    harnessesActive,
    apiKeyModels,
    searchActive,
    selection,
    expandedModels,
    filterAvailable,
    favoriteSet,
    recentSet,
    recents,
    query,
    toSearchItem,
    opencodeMissing,
    attachOpenCode,
    mixedRows,
  ]);

  const activeProviderFamily = searchActive ? null : railSelectionFamily(selection);
  const tabFamily = !searchActive && selection === "apiKeys" ? "opencode" : activeProviderFamily;
  const freeActive = !searchActive && selection === "free";
  const showChatSwitch = freeActive && onSwitchToChat != null;
  // The family whose catalog the open page shows: the provider page's own,
  // or OpenCode's for the Free page.
  const activeCatalogFamily = searchActive ? null : railSelectionCatalogFamily(selection);

  const activeUnsupportedReason = !searchActive && activeProviderFamily
    ? unsupportedProviderReason?.(activeProviderFamily) ?? null
    : null;
  // A fresh picker can open directly on a provider selected by the persisted
  // draft model. Refresh that provider once on mount so the first list is based
  // on the current ACP verdict, not yesterday's curated fallback rows.
  const initialProviderRefreshRequestedRef = useRef(false);
  useEffect(() => {
    if (initialProviderRefreshRequestedRef.current) return;
    initialProviderRefreshRequestedRef.current = true;
    if (activeCatalogFamily && !activeUnsupportedReason) onProviderRailSelect?.(activeCatalogFamily);
  }, [activeCatalogFamily, activeUnsupportedReason, onProviderRailSelect]);
  const activeRefreshProvider = activeCatalogFamily ? refreshProviderForFamily(activeCatalogFamily) : null;
  const activeProviderRefreshing = activeRefreshProvider != null && refreshingProvider === activeRefreshProvider;
  const activeProviderRefreshFailed = activeRefreshProvider != null && refreshErrorProvider === activeRefreshProvider;
  // A provider page whose list the host reads at run time offers Refresh: the
  // person can ask for it again (after a sign-in, a new plan) instead of
  // waiting for the cache to age out.
  const showProviderRefresh = !harnessesActive && !freeActive && !activeUnsupportedReason && activeRefreshProvider != null;

  // However the picker learns OpenCode arrived (its own download, a status
  // re-read, the chat pane's), the catalog it read without OpenCode is stale:
  // reload OpenCode's models once, past the freshness check.
  // A Free or OpenCode page that read its catalog before the probe answered
  // counts as "read without OpenCode" too.
  const opencodeWasMissingRef = useRef(opencodeMissing || (!opencodeBinaryKnown && activeCatalogFamily === "opencode"));
  useEffect(() => {
    if (opencodeMissing) {
      opencodeWasMissingRef.current = true;
      return;
    }
    if (!opencodeBinaryInstalled || !opencodeWasMissingRef.current) return;
    opencodeWasMissingRef.current = false;
    onProviderRailSelect?.("opencode", { force: true });
  }, [onProviderRailSelect, opencodeBinaryInstalled, opencodeMissing]);

  // The accounts and keys of the open provider page, one tab for each source.
  const pageHarness = connectionHarnessForFamily(activeProviderFamily);
  const pageView = pageHarness && !activeUnsupportedReason ? connections?.harnesses[pageHarness] ?? null : null;
  const sourceTabs = useMemo<ProviderTab[] | null>(() => {
    if (!pageView || !activeProviderFamily) return null;
    const { harness, sources } = pageView;
    // Without OpenCode on the computer no tab can run. The page then offers the download.
    if (harness === "opencode" && opencodeMissing) return null;
    const pool = expandedModels.filter((m) => pickerFamilyForModel(m) === activeProviderFamily);
    const favoritesFirst = (rows: ModelDescriptor[]) => sortModelItems(
      rows.map((m) => ({ modelId: m.id, _model: m })),
      { favoriteModelIds: favoriteSet, groupFavorites: true },
    ).map((entry) => entry._model);
    // A blocked source keeps its rows, dimmed, under the reason.
    const keep = (m: ModelDescriptor) => pickerRowBlock(m, harnessLaunchMode) !== null || filterAvailable(m);
    const groups = new Map<string, ProviderTab>();
    const group = (m: ModelDescriptor) => {
      const { key, label } = providerTabOf(m, activeProviderFamily);
      const available = isFreeModel(m) || isAvailable(m.id);
      const tab = groups.get(key);
      if (tab) {
        tab.models.push(m);
        tab.hasAvailable = tab.hasAvailable || available;
      } else {
        groups.set(key, { key, label, models: [m], hasAvailable: available });
      }
    };
    const native: ModelDescriptor[] = [];
    for (const m of pool) {
      if (harness === "opencode") {
        // A model with a payer, or held for one, belongs to that plan's or key's own tab.
        const row = attachOpenCode(m);
        if (!pickerConnectionOf(row) && !pickerRowBlock(row, harnessLaunchMode) && filterAvailable(m)) group(m);
      } else if (!m.credentialId) {
        native.push(m);
      } else if (filterAvailable(m)) {
        // A row that an older saved key makes reachable keeps the tab it always had.
        group(m);
      }
    }
    const shown = harness === "opencode" ? [...sources, ...connectionSources.missingPlans] : sources;
    const tabs = shown.map((source): ProviderTab => {
      const connection = connectionSources.chosen(pageView, source);
      const rows = connection?.api?.openCodeConsole
        ? rowsFor([], connection, source)
        : harness === "opencode" && !connection
        ? pool.filter((m) => openCodeConsoleModelSource(m.id) === source.id).map(attachOpenCode)
        : harness === "opencode"
        ? pool.map(attachOpenCode).filter((m) => pickerConnectionOf(m)?.id === connection?.id && pickerConnectionOf(m)?.source === source.id)
        : connection?.kind === "api" ? rowsFor([], connection, source) : rowsFor(native, connection, source);
      return {
        key: sourceTabKey(harness, source.id, source.kind),
        label: source.kind === "api" && ([...groups.values()].some((tab) => tab.label.toLowerCase() === source.label.toLowerCase())
          || sources.some(item => item.kind === "account" && item.label === source.label)) ? `${source.label} (saved key)` : source.label,
        models: favoritesFirst(rows.filter(keep)),
        hasAvailable: !pickerSourceIsBlocked(source) && !connection?.blocked,
        source,
        connection,
        blocked: pickerSourceIsBlocked(source),
      };
    });
    // DAEX Free Models stay cheapest first, as on their own page.
    const others = [...groups.values()].map((tab) => (tab.key === OPENCODE_DAEX_FREE_TAB ? tab : { ...tab, models: favoritesFirst(tab.models) }));
    return harness === "opencode" ? orderOpenCodeTabs([...others, ...tabs]) : [...tabs, ...others];
  }, [activeProviderFamily, attachOpenCode, connectionSources, expandedModels, favoriteSet, filterAvailable, harnessLaunchMode, isAvailable, opencodeMissing, pageView, rowsFor]);

  const providerTabs = useMemo<ProviderTab[]>(() => {
    if (sourceTabs) return sourceTabs;
    if (freeActive) {
      // One tab per source of free models; one source draws no tabs.
      const bySource = new Map<string, { key: string; label: string; models: ModelDescriptor[]; hasAvailable: boolean }>();
      for (const model of candidateModels) {
        const source = freeModelEntry(model)?.source;
        if (!source) continue;
        const key = `free:${source}`;
        const existing = bySource.get(key);
        if (existing) existing.models.push(model);
        else bySource.set(key, { key, label: freeModelSourceLabel(source), models: [model], hasAvailable: true });
      }
      // DAEX Free Models lead (and so open selected) whenever the account
      // offers them; otherwise their tab is absent and the order is unchanged.
      return [...bySource.values()].sort((a, b) => Number(b.key === ADE_FREE_TAB_KEY) - Number(a.key === ADE_FREE_TAB_KEY));
    }
    if (!tabFamily) return [];
    const byKey = new Map<string, { key: string; label: string; models: ModelDescriptor[]; hasAvailable: boolean }>();
    for (const model of candidateModels) {
      const { key, label } = providerTabOf(model, tabFamily);
      const available = isFreeModel(model) || isAvailable(model.id);
      const existing = byKey.get(key);
      if (existing) {
        existing.models.push(model);
        existing.hasAvailable = existing.hasAvailable || available;
      } else {
        byKey.set(key, { key, label, models: [model], hasAvailable: available });
      }
    }
    return tabFamily === "opencode" ? orderOpenCodeTabs([...byKey.values()]) : [...byKey.values()];
  }, [tabFamily, candidateModels, freeActive, isAvailable, sourceTabs]);

  const [activeProviderTabKey, setActiveProviderTabKey] = useState<string | null>(null);
  useEffect(() => {
    if (providerTabs.length <= 1) {
      setActiveProviderTabKey(null);
      return;
    }
    setActiveProviderTabKey((current) => {
      if (current && providerTabs.some((tab) => tab.key === current)) return current;
      if (sourceTabs && pageView) {
        const tab = initialSourceTab(providerTabs, pageView, activeConnection);
        // OpenCode's own catalog tabs are chosen by the rules below.
        if (tab) return tab.key;
      }
      const activeModel = expandedModels.find((model) => model.id === (value || openAtValue));
      const activeSource = sourceTabs && activeModel ? pickerConnectionOf(attachOpenCode(activeModel)) : undefined;
      const activeKey = activeSource
        ? sourceTabKey(activeSource.harness, activeSource.source, activeSource.kind)
        : activeModel && tabFamily === pickerFamilyForModel(activeModel)
        ? providerTabOf(activeModel, tabFamily).key
        : null;
      if (activeKey && providerTabs.some((tab) => tab.key === activeKey)) return activeKey;
      return providerTabs.find((tab) => tab.hasAvailable)?.key ?? providerTabs[0]?.key ?? null;
    });
  }, [activeConnection, attachOpenCode, tabFamily, expandedModels, openAtValue, pageView, providerTabs, sourceTabs, value]);

  // Set in an effect above, so the first render of a page falls back to the same answer.
  const shownSourceTab = sourceTabs
    ? providerTabs.find((tab) => tab.key === activeProviderTabKey)
      ?? (pageView ? initialSourceTab(providerTabs, pageView, activeConnection) : null)
      ?? providerTabs[0]
      ?? null
    : null;
  const shownSource = shownSourceTab?.source ?? null;
  const shownConnection = shownSourceTab?.connection ?? null;
  const consolePage = pageHarness === "opencode" && (shownSource?.id === "opencode" || shownSource?.id === "opencode-go");
  const consoleCatalogError = connections?.consoleCatalog?.status === "error"
    ? connections.consoleCatalog.reason
    : consoleCatalog.error;
  const consoleCatalogLoading = connections?.consoleCatalog?.status === "loading"
    || consoleCatalog.loading
    || (consolePage && !consoleCatalogError && !consoleCatalog.catalog && !listedConsole.length);
  const retryConsoleCatalog = connections?.consoleCatalog?.status === "error"
    ? connections.consoleCatalog.retry
    : consoleCatalog.retry;
  const listRefreshing = consolePage ? consoleCatalogLoading : activeProviderRefreshing;
  // A single native key is already named by its tab. Only its display
  // detail can supply a masked suffix. Cloud may omit it entirely.
  const singleNativeKey = shownSource?.connections.length === 1 && shownConnection?.kind === "key"
    && !shownConnection.blocked ? shownConnection : null;
  const privateMode = useStreamerMode();
  const maskedTail = !privateMode && singleNativeKey?.detail && /^••••\S{4}$/u.test(singleNativeKey.detail)
    ? singleNativeKey.detail : undefined;

  const visibleModels = useMemo<ModelDescriptor[]>(() => {
    if (shownSourceTab) return shownSourceTab.models;
    if (providerTabs.length <= 1 || !activeProviderTabKey) return candidateModels;
    return providerTabs.find((tab) => tab.key === activeProviderTabKey)?.models ?? candidateModels;
  }, [activeProviderTabKey, candidateModels, providerTabs, shownSourceTab]);

  // DAEX Free Models, on the Free page or OpenCode's: their tab, or the whole page when they are its only source.
  const openTabKey = shownSourceTab?.key ?? (providerTabs.length > 1 ? activeProviderTabKey : providerTabs[0]?.key);
  const sourceStrip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = sourceStrip.current;
    const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!strip || !active) return;
    // Keep the chosen key visible when a notice or a shortcut changes tabs.
    const row = strip.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.left < row.left) strip.scrollLeft -= row.left - item.left + 10;
    else if (item.right > row.right) strip.scrollLeft += item.right - row.right + 10;
  }, [openTabKey, providerTabs.length]);
  const showAdeFreeBar = freeActive
    ? openTabKey === ADE_FREE_TAB_KEY
    : activeProviderFamily === "opencode" && openTabKey === OPENCODE_DAEX_FREE_TAB;

  const adeFreeNoBarSet = useMemo(() => new Set(adeFreeNoBarModelIds), [adeFreeNoBarModelIds]);
  const adeFreeUsageNowState = adeFreeUsage ? adeFreeUsageNow(adeFreeUsage, Date.now()) : null;
  const adeFreeDayAtZero = adeFreeUsageNowState?.leftPercent === 0;
  const adeFreeResetLabel = adeFreeDayAtZero && adeFreeUsageNowState
    ? `Resets ${adeFreeResetTime(adeFreeUsageNowState.resetsAt)}`
    : null;
  const adeFreeUpgradeModels = useMemo(
    () => adeFreeUpgradeModelIds
      .map((id) => getModelById(id))
      .filter((descriptor): descriptor is ModelDescriptor => descriptor != null),
    [adeFreeUpgradeModelIds],
  );
  const handleUpgradeForPlusModel = useCallback(() => {
    onRequestClose();
    openCloudPlanSettings();
  }, [onRequestClose]);

  const [focusedIndex, setFocusedIndex] = useState(0);
  const focusRowOnNextRenderRef = useRef(false);
  useEffect(() => {
    setFocusedIndex(0);
  }, [activeProviderTabKey, selection, query]);

  const flatVisibleIds = useMemo(
    () => visibleModels.map(pickerRowKey),
    [visibleModels],
  );

  const getVirtualModelKey = useCallback(
    (index: number) => {
      const model = visibleModels[index];
      return model ? pickerRowKey(model) : index;
    },
    [visibleModels],
  );
  const modelListVirtualizer = useVirtualizer({
    count: visibleModels.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => MODEL_ROW_HEIGHT,
    getItemKey: getVirtualModelKey,
    // The list shows about seven rows. Every rendered row is restyled each
    // time the popover is positioned as it opens, so keep the margin small.
    overscan: 4,
  });
  const virtualRows = modelListVirtualizer.getVirtualItems();
  const renderedVirtualRows = virtualRows.length > 0 || visibleModels.length === 0
    ? virtualRows
    // Before the scroller has a height: one screen of rows, not a long list
    // that is thrown away a frame later.
    : visibleModels.slice(0, 10).map((_, index) => ({
        key: getVirtualModelKey(index),
        index,
        start: index * MODEL_ROW_HEIGHT,
      }));
  const virtualListHeight = Math.max(
    modelListVirtualizer.getTotalSize(),
    visibleModels.length * MODEL_ROW_HEIGHT,
  );
  useEffect(() => {
    modelListVirtualizer.scrollToIndex(0, { align: "start" });
  }, [activeProviderTabKey, modelListVirtualizer, selection, query]);

  useLayoutEffect(() => {
    if (!focusRowOnNextRenderRef.current) return;
    const model = visibleModels[focusedIndex];
    if (!model) {
      focusRowOnNextRenderRef.current = false;
      return;
    }
    const row = listRef.current?.querySelector<HTMLElement>(
      // An attribute selector: an encoded id ("%2F") is not a valid `#id`.
      `[id="model-picker-row-${encodeURIComponent(pickerRowKey(model))}"]`,
    );
    if (!row) {
      focusRowOnNextRenderRef.current = false;
      return;
    }
    row.focus();
    focusRowOnNextRenderRef.current = false;
  }, [focusedIndex, renderedVirtualRows, visibleModels]);

  // The provider family is signed out on this picker's machine, and its
  // runtime is there. Only this reason leaves a model selectable: the row says
  // "Not signed in" and a run with it fails with the usual sign-in message
  // until the person signs in.
  const modelNeedsSignIn = useCallback(
    (m: ModelDescriptor): boolean => {
      // A free model needs no account (`shared/freeModels.ts`).
      if (isFreeModel(m) || m.apiKeyTested) return false;
      const connection = pickerConnectionOf(m);
      if (pickerRowBlock(m, harnessLaunchMode)) return false;
      if (connection?.api?.openCodeConsole) return false;
      if (connection && connection.harness !== "opencode") {
        if (connection.kind !== "account") return false;
        if (connection.needsSignIn !== undefined) return connection.needsSignIn;
      }
      if (Object.keys(effectiveAuth).length === 0) return false;
      const family = pickerFamilyForModel(m);
      return !familyIsReady(family) && !familyRuntimeMissing(family);
    },
    [effectiveAuth, familyIsReady, familyRuntimeMissing, harnessLaunchMode],
  );

  // Selectable. False only for reasons other than a missing sign-in: the model
  // needs configuration, the Cursor mode excludes it, its runtime is not
  // installed, or the caller's own list does not offer it on a signed-in
  // provider. Those rows stay dimmed.
  const isAvailableForUse = useCallback(
    (m: ModelDescriptor): boolean => {
      // A free model needs only OpenCode on the machine, no sign-in.
      if (isFreeModel(m)) return !opencodeMissing;
      // A blocked payer is not a missing sign-in: the press goes to `handleRowSelect`, which says why.
      if (pickerRowBlock(m, harnessLaunchMode)) return true;
      const connection = pickerConnectionOf(m);
      if (connection?.api?.openCodeConsole) return !opencodeMissing && !familyRuntimeMissing("opencode");
      if (connection && connection.kind !== "account" && connection.harness !== "opencode") {
        return !familyRuntimeMissing(pickerFamilyForModel(m));
      }
      if (m.apiKeyTested) return !opencodeMissing && isAvailable(m.id);
      // A configuration-gated model is never directly selectable — the row
      // dims and its click routes to the connect affordance instead. This
      // overrides the family-ready shortcut below, which would otherwise mark
      // a gated Claude/Codex/Droid model available just because its provider
      // family is authed.
      if (modelRequiresConfiguration(m)) return false;
      if (Object.keys(effectiveAuth).length > 0) {
        const family = pickerFamilyForModel(m);
        if (providerAuthEstablishesModelAvailability(m)) return familySelectable(family);
        // A signed-out family lists none of its models, so the caller's list
        // saying no is the sign-in, not another reason.
        if (!familyIsReady(family)) return familySelectable(family);
        return isAvailable(m.id);
      }
      return isAvailable(m.id);
    },
    [ effectiveAuth, familyIsReady, familyRuntimeMissing, familySelectable, harnessLaunchMode, isAvailable, opencodeMissing],
  );

  // A Cloud chat's native Claude or Codex model. The key line above the list
  // speaks for it: signing in to a plan would not let Chat run it.
  const cloudKeyProviderOf = useCallback((m: ModelDescriptor): NativeKeyProvider | null => {
    if (!cloudChatMode || m.credentialId) return null;
    // The source tabs replace this line: the key has its own tab there.
    const harness = connectionHarnessForFamily(pickerFamilyForModel(m));
    if (harness && connections?.harnesses[harness]) return null;
    const provider = resolveProviderGroupForModel(m);
    return provider === "claude" || provider === "codex" ? provider : null;
  }, [cloudChatMode, connections]);

  // One row with a Sign in button makes every row keep its column, so the
  // capability and speed columns line up down the list.
  const listReservesSignIn = useMemo(
    () => Boolean(onOpenSignIn) && visibleModels.some((m) =>
      (!isAvailableForUse(m) || (modelNeedsSignIn(m) && !cloudKeyProviderOf(m)))
      && !hideSignInFamilies?.includes(pickerFamilyForModel(m))),
    [cloudKeyProviderOf, hideSignInFamilies, isAvailableForUse, modelNeedsSignIn, onOpenSignIn, visibleModels],
  );

  // Only reserve the speed/mode column when at least one visible row renders
  // a fast or long-context chip — tabs with no speed controls
  // (such as Free) give that width back to long model names.
  const listReservesSpeed = useMemo(() => {
    const fastEnabled = Boolean(onFastModeChange || onFastModeLocked);
    const copilotContextEnabled = Boolean(onCopilotContextTierChange);
    if (!fastEnabled && !copilotContextEnabled) return false;
    return visibleModels.some((m) =>
      (fastEnabled && modelSupportsFastMode(m))
      || (copilotContextEnabled && m.family === "github-copilot" && m.supportedContextTiers?.includes("long_context") === true));
  }, [onCopilotContextTierChange, onFastModeChange, onFastModeLocked, visibleModels]);

  // The keys of an automation on DAEX Cloud. While a subscription is off there, its models need one.
  const automationKeyOptions = (provider: NativeKeyProvider) => ({
    using: automationKeys?.keysInUse.includes(provider) ?? false,
    enabled: forAutomation,
  });
  const claudeKey = useAutomationKey("claude", automationKeys?.home ?? null, automationKeyOptions("claude"));
  const codexKey = useAutomationKey("codex", automationKeys?.home ?? null, automationKeyOptions("codex"));
  const automationKeyFor = useCallback((m: ModelDescriptor) => {
    const provider = forAutomation && !pickerConnectionOf(m) ? nativeKeyRowProvider(m) : null;
    return provider === "claude" ? claudeKey : provider === "codex" ? codexKey : null;
  }, [claudeKey, codexKey, forAutomation]);
  const listedKeyProviders = useMemo(() => {
    const listed = new Set<NativeKeyProvider>();
    if (!forAutomation || harnessesActive) return listed;
    const page = activeProviderFamily ? KEY_PROVIDER_BY_FAMILY[activeProviderFamily] : undefined;
    if (page) listed.add(page);
    for (const model of visibleModels) {
      const provider = nativeKeyRowProvider(model);
      if (provider) listed.add(provider);
    }
    return listed;
  }, [activeProviderFamily, forAutomation, harnessesActive, visibleModels]);
  const listedKeys = [claudeKey, codexKey].filter((state) => listedKeyProviders.has(state.provider));
  const [nudgedKey, setNudgedKey] = useState<NativeKeyProvider | null>(null);
  const endKeyNudge = useCallback(() => setNudgedKey(null), []);
  const contentRef = useRef<HTMLDivElement | null>(null);

  // A Cloud chat's keys. "Use key" adds the key to the next pick from that
  // provider; every other pick goes through without one, and the chat then asks.
  const { chosen: chosenCloudKeys, setChosen: setCloudKeyChosen } = useCloudKeyChoice(JSON.stringify([
    catalogScopeKey, runtimePin?.key, cloudChatMode, cloudKeyScope,
    cloudClaudeKeyStatus, cloudCodexKeyStatus, cloudClaudeKeyDefault, cloudCodexKeyDefault,
  ]));
  const cloudKeyStates = useMemo(() => {
    if (harnessesActive) return [];
    const listed = new Set(visibleModels.map(cloudKeyProviderOf));
    return [
      { provider: "claude" as const, isDefault: cloudClaudeKeyDefault, status: cloudClaudeKeyStatus },
      { provider: "codex" as const, isDefault: cloudCodexKeyDefault, status: cloudCodexKeyStatus },
    ].filter((key) => listed.has(key.provider))
      .map((key) => ({
        ...key,
        canUse: key.status === "saved" || key.status === "manual",
        chosen: chosenCloudKeys.includes(key.provider),
      }));
  }, [chosenCloudKeys, cloudClaudeKeyDefault, cloudClaudeKeyStatus, cloudCodexKeyDefault, cloudCodexKeyStatus, cloudKeyProviderOf, harnessesActive, visibleModels]);
  const usesChosenCloudKey = useCallback((m: ModelDescriptor) => {
    const provider = cloudKeyProviderOf(m);
    return provider !== null && chosenCloudKeys.includes(provider);
  }, [chosenCloudKeys, cloudKeyProviderOf]);

  // A press on a held row changes nothing and shows its full reason above the
  // list. The reason belongs to the page it was asked on.
  const blockPage = JSON.stringify([connections?.machineKey, harnessLaunchMode, selection, activeProviderTabKey, query]);
  // The CLI action changes only how the next press on this account's tab
  // is handled. Never switch the running chat or carry a choice to another tab.
  const openCloudCli = connections?.onOpenCloudCli;
  const cliAccount = openCloudCli && connections && pageView && shownSource && !searchActive && visibleModels.length
    ? cloudCliTarget(connections, pageView.harness, shownSource.id, shownConnection?.id) : null;
  const cliPage = cliAccount ? JSON.stringify([blockPage, cliAccount.harness, cliAccount.source, cliAccount.id]) : null;
  const [cliPageRequested, setCliPageRequested] = useState<string | null>(null);
  const choosingCli = cliPage !== null && cliPageRequested === cliPage;
  useEffect(() => {
    if (cliPageRequested !== cliPage) setCliPageRequested(null);
  }, [cliPage, cliPageRequested]);
  const [askedBlock, setAskedBlock] = useState<{ page: string; rowKey: string; block: PickerBlock; connection?: PickerConnection; plan: string | null; synthetic?: true } | null>(null);
  const pressedBlock = useMemo(() => {
    if (askedBlock?.page !== blockPage) return null;
    const liveRow = visibleModels.find((entry) => pickerRowKey(entry) === askedBlock.rowKey);
    if (!liveRow) return null;
    const liveBlock = pickerRowBlock(liveRow, harnessLaunchMode);
    if (liveBlock) {
      const liveConnection = pickerConnectionOf(liveRow);
      return {
        ...askedBlock,
        block: liveBlock,
        ...(liveConnection ? { connection: liveConnection } : { connection: undefined }),
      };
    }
    return askedBlock.synthetic ? askedBlock : null;
  }, [askedBlock, blockPage, harnessLaunchMode, visibleModels]);

  const rowByKey = useCallback(
    (key: string): ModelDescriptor | undefined => visibleModels.find((entry) => pickerRowKey(entry) === key)
      ?? (openCodeConsoleModelSource(key) ? undefined : expandedModels.find((entry) => entry.id === key)),
    [expandedModels, visibleModels],
  );
  const rowIsActive = useCallback(
    (m: ModelDescriptor) => pickerRowIsActive(m, value, activeConnection),
    [activeConnection, value],
  );

  /**
   * Hand a row to the host with its payer. The answer is false when the row's
   * payer cannot run: nothing is picked then, and the reason shows.
   */
  const pickRow = useCallback((target: ModelDescriptor, options?: ModelPickerSelection): boolean => {
    const connection = pickerConnectionOf(target);
    const refuse = (block: PickerBlock, synthetic?: true) => {
      setAskedBlock({
        page: blockPage, rowKey: pickerRowKey(target), block, plan: openCodeConsoleModelSource(target.id),
        ...(connection ? { connection } : {}),
        ...(synthetic ? { synthetic } : {}),
      });
      return false;
    };
    const block = pickerRowBlock(target, harnessLaunchMode);
    if (block?.kind === "mode" && openCloudCli && choosingCli && cliAccount
      && (connection
        ? connection.harness === cliAccount.harness && connection.id === cliAccount.id && connection.source === cliAccount.source
        : !cliAccount.id && resolveCliProviderForModel(target) === cliAccount.harness && !target.credentialId)) {
      onRequestClose();
      openCloudCli(target, cliAccount);
      return true;
    }
    if (block) return refuse(block);
    let route: ReturnType<typeof pickerConnectionSelection>;
    try {
      route = pickerConnectionSelection(target);
    } catch {
      return refuse({ kind: "unsupported", reason: `${target.displayName} can’t be used from here. Choose another model.` }, true);
    }
    // Recents and favorites are shared with pages that know only model IDs.
    if (connection?.kind !== "api" || connection.harness === "opencode") recordUsage(target.id);
    if (!route) {
      onSelect(pickerModelId(target), options);
      return true;
    }
    // With options the host sets Fast from them, so a sign-in keeps the Fast it has. A key never inherits it.
    const keepsFast = connection?.kind === "account" && fastMode && modelSupportsFastMode(target);
    onSelect(pickerModelId(target), { fastMode: keepsFast, ...options, ...route });
    return true;
  }, [blockPage, choosingCli, cliAccount, fastMode, harnessLaunchMode, onRequestClose, onSelect, openCloudCli, recordUsage]);

  const tagRow = useCallback((target: ModelDescriptor) => {
    if (!onTagModel) return;
    const connection = pickerConnectionOf(target);
    if (connection) {
      // Never pass a disabled, unauthed, or blocked connection as a bound pick,
      // except Cloud Claude/Codex accounts blocked only by Cloud chat mode and Copilot chat keys.
      if (connection.disabledForNewChats || connection.needsSignIn) {
        onTagModel(pickerModelId(target), undefined);
        return;
      }
      const isCloud = connections?.machineKey === DAEX_CLOUD_WHERE_KEY;
      const block = pickerRowBlock(target, harnessLaunchMode);
      const isEligibleCloudAccount = Boolean(
        isCloud
        && connection.kind === "account"
        && block?.kind === "mode"
        && (connection.harness === "claude" || connection.harness === "codex"),
      );
      const isEligibleCopilotChatKey = Boolean(
        block?.kind === "unsupported"
        && connection.harness === "copilot"
        && connection.api
        && !directConnectionReason(connection.api, "copilot", "chat"),
      );
      if (block && !isEligibleCloudAccount && !isEligibleCopilotChatKey) {
        onTagModel(pickerModelId(target), undefined);
        return;
      }
      let route: ReturnType<typeof pickerConnectionSelection> = null;
      try {
        route = pickerConnectionSelection(target);
      } catch {
        route = null;
      }
      if (route) {
        onTagModel(pickerModelId(target), { fastMode: false, ...route });
        return;
      }
      if (isEligibleCloudAccount) {
        onTagModel(pickerModelId(target), {
          fastMode: false,
          connection: {
            harness: connection.harness,
            source: connection.source,
            id: connection.id,
          },
        });
        return;
      }
      onTagModel(pickerModelId(target), undefined);
      return;
    }
    const credentialId = target.credentialId?.trim();
    onTagModel(pickerModelId(target), credentialId ? { fastMode: false, credentialId } : undefined);
  }, [connections?.machineKey, harnessLaunchMode, onTagModel]);

  const handleRowTag = useCallback(
    (rowKey: string) => {
      const target = rowByKey(rowKey);
      if (target) {
        tagRow(target);
        return;
      }
      onTagModel?.(rowKey);
    },
    [onTagModel, rowByKey, tagRow],
  );

  const handleRowSelect = useCallback(
    (rowKey: string) => {
      const target = rowByKey(rowKey);
      if (!target && openCodeConsoleModelSource(rowKey)) return;
      if (target && (pickerConnectionOf(target) || pickerRowBlock(target, harnessLaunchMode))) {
        pickRow(target);
        return;
      }
      const modelId = target?.id ?? rowKey;
      const key = target ? automationKeyFor(target) : null;
      if (key?.blocked) {
        // Nothing is picked: the press leads to the one control that unlocks it.
        const control = contentRef.current?.querySelector<HTMLElement>(`[data-automation-key-action="${key.provider}"] button`);
        control?.focus();
        if (control) setNudgedKey(key.provider);
        return;
      }
      const isGrokTarget = (target != null && (pickerFamilyForModel(target) === "xai" || resolveProviderGroupForModel(target) === "grok"))
        || /^xai\//i.test(modelId);
      if (isGrokTarget && grokBilling && grokBilling.appliesImmediately === false && stagedGrokBilling) {
        const stagedResolution = resolveStagedGrokModelPick({
          staged: stagedGrokBilling,
          keyStatus: grokBilling.keyStatus,
          keyVersion: grokBilling.keyVersion,
        });
        if (stagedResolution.kind === "refuse") {
          setStagedGrokBilling(null);
          setGrokBillingRefusal(stagedResolution.reason);
          return;
        }
        if (stagedResolution.kind === "select") {
          recordUsage(modelId);
          setStagedGrokBilling(null);
          setGrokBillingRefusal(null);
          onSelect(modelId, { fastMode: false, grokConnection: stagedResolution.connection });
          return;
        }
      }
      recordUsage(modelId);
      if (key?.usesKey || (target && usesChosenCloudKey(target))) {
        onSelect(modelId, { fastMode: false, credentialId: DEFAULT_API_CREDENTIAL_ID });
        return;
      }
      // A row a stored key makes reachable hands its credential back with the
      // model id. Without it the launch would find the model but not the
      // endpoint it is served from.
      const credentialId = target?.credentialId?.trim();
      onSelect(modelId, credentialId ? { fastMode: false, credentialId } : undefined);
    },
    [automationKeyFor, grokBilling, harnessLaunchMode, onSelect, pickRow, recordUsage, rowByKey, stagedGrokBilling, usesChosenCloudKey],
  );
  const chooseAutomationKey = (provider: NativeKeyProvider) => {
    automationKeys?.onUseKey(provider);
    // The control turns into "Manage" under the finger: move on to the models it unlocked.
    focusSearch();
  };
  const openAutomationKey = (provider: NativeKeyProvider) => {
    onRequestClose();
    automationKeys?.onOpenKey(provider);
  };

  /**
   * Arrow keys on the harnesses tab.
   *
   * The model list's arrow handling walks `visibleModels`, which is empty here
   * — so before this the tab answered nothing at all to ArrowUp/ArrowDown and
   * a preset could only be reached by tabbing past every control above it.
   * Roving focus over the rendered rows keeps the keyboard contract the same
   * on both tabs; Enter is then the button's own activation, and
   * ArrowRight/ArrowLeft open and close the details the row hides.
   */
  const handleHarnessListKeyDown = useCallback(
    (event: React.KeyboardEvent): boolean => {
      const container = listRef.current;
      if (!container) return false;
      const rows = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          "[data-harness-preset-select]:not([aria-disabled='true']), [data-reachable-select]:not(:disabled)",
        ),
      );
      if (rows.length === 0) return false;
      const active = document.activeElement as HTMLElement | null;
      const current = rows.findIndex((row) => row === active || row.contains(active));
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = event.key === "ArrowDown"
          ? Math.min(current + 1, rows.length - 1)
          : current <= 0 ? 0 : current - 1;
        rows[next]?.focus();
        return true;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        (event.key === "Home" ? rows[0] : rows[rows.length - 1])?.focus();
        return true;
      }
      if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && current >= 0) {
        const presetId = rows[current]?.getAttribute("data-harness-preset-select");
        const toggle = presetId
          ? container.querySelector<HTMLButtonElement>(`[data-harness-preset-expand="${presetId}"]`)
          : null;
        if (!toggle) return false;
        const expanded = toggle.getAttribute("aria-expanded") === "true";
        if (expanded === (event.key === "ArrowRight")) return true;
        event.preventDefault();
        toggle.click();
        return true;
      }
      return false;
    },
    [],
  );

  const handleListKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onRequestClose();
        return;
      }
      if (accountModels?.loading && !searchActive) return;
      if (harnessesActive) {
        if (handleHarnessListKeyDown(event)) return;
        // Enter on a focused Custom row is that button's own activation; the
        // model list's Enter handling below would swallow it.
        if (event.key === "Enter") return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusRowOnNextRenderRef.current = true;
        setFocusedIndex((i) => {
          const next = Math.min(i + 1, Math.max(0, flatVisibleIds.length - 1));
          modelListVirtualizer.scrollToIndex(next, { align: "auto" });
          return next;
        });
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        focusRowOnNextRenderRef.current = true;
        setFocusedIndex((i) => {
          const next = Math.max(0, i - 1);
          modelListVirtualizer.scrollToIndex(next, { align: "auto" });
          return next;
        });
        return;
      }
      // Enter on a button (an empty page's "Get free models", a row's star)
      // is that button's own activation.
      if (event.key === "Enter" && event.target instanceof HTMLElement && event.target.closest("button, a[href]")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        const target = visibleModels[focusedIndex];
        if (!target) return;
        if ((event.shiftKey || isTagMode) && onTagModel) {
          tagRow(target);
          return;
        }
        if (isAdeFreeModelId(target.id) && adeFreeDayAtZero && !adeFreeNoBarSet.has(target.id) && !adeFreeLock) {
          return;
        }
        if (!isAvailableForUse(target)) {
          const family = pickerFamilyForModel(target);
          if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, target.authTypes);
          return;
        }
        handleRowSelect(pickerRowKey(target));
      }
    },
    [
      flatVisibleIds,
      focusedIndex,
      handleRowSelect,
      isAvailableForUse,
      isTagMode,
      modelListVirtualizer,
      onOpenSignIn,
      onTagModel,
      hideSignInFamilies,
      onRequestClose,
      tagRow,
      visibleModels,
      adeFreeDayAtZero,
      adeFreeNoBarSet,
      adeFreeLock,
      harnessesActive,
      handleHarnessListKeyDown,
      accountModels?.loading,
      searchActive,
    ],
  );

  const handleProviderTabKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (!(event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End")) return;
    event.preventDefault();
    event.stopPropagation();
    const tabs = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[data-model-picker-provider-tab]") ?? [],
    );
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex < 0 || tabs.length === 0) return;
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : Math.min(
            Math.max(0, currentIndex + (event.key === "ArrowRight" ? 1 : -1)),
            tabs.length - 1,
          );
    const next = providerTabs[nextIndex];
    if (!next) return;
    setActiveProviderTabKey(next.key);
    tabs[nextIndex]?.focus();
  }, [providerTabs]);

  /**
   * One press on a non-selected row's chip means "use this model, fast" — it
   * commits the selection and turns fast on. On the selected row it is a plain
   * toggle that leaves both the selection and the open popover alone. On a
   * locked account a press that would turn Fast on calls `onFastModeLocked`
   * instead, after the sign-in check and before anything is selected.
   */
  const handleFastChipChange = useCallback(
    (rowKey: string, next: boolean, tier?: FastTier) => {
      const model = rowByKey(rowKey);
      if (!model || !modelSupportsFastMode(model)) return;
      if (rowIsActive(model) && !onFastModeLocked) {
        // Fast-only callers keep the one-argument call they always got.
        if (next && tier === "ultrafast") onFastModeChange?.(true, "ultrafast");
        else onFastModeChange?.(next);
        return;
      }
      if (!isAvailableForUse(model)) {
        const family = pickerFamilyForModel(model);
        if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, model.authTypes);
        return;
      }
      if (onFastModeLocked) {
        if (next) onFastModeLocked();
        return;
      }
      // Model + service tier are one selection. Emitting a single change keeps
      // controlled consumers from rebuilding two patches from the same render.
      pickRow(model, { fastMode: true, ...(usesChosenCloudKey(model) ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}) });
    },
    [hideSignInFamilies, isAvailableForUse, onFastModeChange, onFastModeLocked, onOpenSignIn, pickRow, rowByKey, rowIsActive, usesChosenCloudKey],
  );

  /**
   * Same rule as the fast chip: on the selected row the context chip toggles
   * the tier; on any other row it picks that model with the tier it shows next.
   */
  const handleCopilotContextTierChange = useCallback(
    (rowKey: string, next: "default" | "long_context") => {
      const model = rowByKey(rowKey);
      if (!model) return;
      if (rowIsActive(model)) {
        onCopilotContextTierChange?.(model.id, next);
        return;
      }
      if (!isAvailableForUse(model)) {
        const family = pickerFamilyForModel(model);
        if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, model.authTypes);
        return;
      }
      pickRow(model, { fastMode: false, copilotContextTier: next });
    },
    [hideSignInFamilies, isAvailableForUse, onCopilotContextTierChange, onOpenSignIn, pickRow, rowByKey, rowIsActive],
  );

  const handleCopyId = useCallback((modelId: string) => {
    try {
      void navigator.clipboard.writeText(modelId).catch(() => {
        // ignore clipboard failures
      });
    } catch {
      // ignore clipboard failures
    }
  }, []);

  // Row handlers that keep their identity across renders, so a focus move or
  // a parent render does not hand every visible ModelListRow a new closure and
  // defeat its memo: an arrow key re-renders only the old and new focused rows.
  const rowSelect = useLatestCallback(handleRowSelect);
  const rowFastChipChange = useLatestCallback(handleFastChipChange);
  const rowCopilotContextTierChange = useLatestCallback(handleCopilotContextTierChange);
  const rowFocus = useCallback((index: number) => setFocusedIndex(index), []);
  const openSignIn = useLatestCallback(onOpenSignIn);
  const rowSignIn = useCallback(
    (model: ModelDescriptor) => openSignIn?.(pickerFamilyForModel(model), model.authTypes),
    [openSignIn],
  );

  // The row the list scrolls to: the selection, else where the list opens. The
  // same model under another payer is not the selection.
  const activeModel = useMemo(
    () => visibleModels.find((m) => (value ? rowIsActive(m) : m.id === openAtValue)) ?? null,
    [openAtValue, rowIsActive, value, visibleModels],
  );

  const isEmpty = visibleModels.length === 0;
  // The key works, but this agent can run none of its models. An agent that is
  // not installed also empties the list, and has its own page.
  const keyListsNoModels = shownConnection?.kind === "api"
    && (shownConnection.harness === "opencode" || apiConnectionModelRows(shownConnection).length === 0);

  // Inside a provider's rail its own name is the panel title, so a row whose
  // family is that provider drops it. A row from another maker routed through
  // the rail (an OpenAI model in Pi) keeps its maker. Search, Favorites and
  // Recents mix providers and keep it everywhere.
  const providerScopedList = !searchActive && selection.startsWith("provider:");

  // Keep a slim header row ONLY during search ("N results" + matching custom
  // providers) or on non-provider utility pages (Favorites, Recents, Free,
  // Custom, API keys). On provider pages, the rail + underline source tabs
  // already identify the provider without repeating its name above the tabs.
  const showPanelHeader = searchActive || !selection.startsWith("provider:");
  const panelLabel = searchActive && !harnessesActive
    ? `${visibleModels.length} ${visibleModels.length === 1 ? "result" : "results"}`
    : pageHarness === "codex" ? connectionHarnessLabel(pageHarness) : railSelectionLabel(selection);

  // Show the setup banner only when the active provider rail is unauthed AND
  // the caller has wired a sign-in handler. Auth status of `undefined` (no
  // signal yet) is treated as "not unauthed" so the banner doesn't flash
  // before status loads.
  //
  // Suppress the per-provider banner for opencode/ollama/lmstudio when the
  // OpenCode binary itself is missing — those families render a unified
  // "OpenCode needed" empty state instead.
  const activeFamilyNeedsOpencode =
    activeProviderFamily != null
    && isOpencodeRequiredFamily(activeProviderFamily)
    && opencodeMissing;
  const showSetupBanner =
    activeProviderFamily != null
    && !activeUnsupportedReason
    && onOpenSignIn != null
    && effectiveAuth[activeProviderFamily] === "unauthed"
    && !hideSignInFamilies?.includes(activeProviderFamily)
    && !activeFamilyNeedsOpencode
    // A key needs no sign-in, and a held account has its own notice.
    && (!shownSource || (shownSource.kind === "account" && !shownSource.blocked && !shownConnection?.blocked))
    && !activeProviderRefreshFailed
    && !activeProviderRefreshing;
  const setupBanner = showSetupBanner && activeProviderFamily
    ? <ProviderSetupBanner family={activeProviderFamily} onOpenSignIn={onOpenSignIn} />
    : null;

  // A provider that is not ready may only lack its downloaded agent on the
  // picker's machine (a sign-in made after launch): the banner says so, with
  // the download, before any sign-in prompt. Not mounted for a ready provider.
  const showToolGateBanner =
    activeProviderFamily != null
    && !modelsFromAccount
    && !activeUnsupportedReason
    && !isEmpty
    && !familyIsReady(activeProviderFamily)
    && familyToolProvider(activeProviderFamily, { cli: allowCliOnlyModels }) != null
    && !activeProviderRefreshFailed
    && !activeProviderRefreshing;
  // The agent landed on the machine: read its status and this page's models again.
  const handleProviderToolReady = useCallback(() => {
    void refreshFreeModelsMachine();
    if (activeCatalogFamily && onProviderRailSelect) onProviderRailSelect(activeCatalogFamily, { force: true });
  }, [activeCatalogFamily, onProviderRailSelect, refreshFreeModelsMachine]);

  // Which providers are spreading new chats across their accounts. Read once
  // per mount; the setting only changes from Settings, which is not open at the
  // same time as the picker.
  const smartBalanceProviders = useSmartBalanceProviders(!modelsFromAccount);
  const smartBalanceFamily = activeProviderFamily ? SMART_BALANCE_FAMILIES[activeProviderFamily] : undefined;
  const smartBalanceNote =
    smartBalanceFamily && (!shownSource || shownSource.kind === "account") && smartBalanceProviders.has(smartBalanceFamily.provider)
      ? `Smart balance is on for ${smartBalanceFamily.label}`
      : null;
  // What the open source tab says about itself, or why the last pressed row did nothing.
  const connectionNotice = ((): { block: PickerBlock; harness: PickerConnection["harness"] | null; source: string | null; connection?: PickerConnection | null } | null => {
    if (harnessesActive) return null;
    if (pressedBlock) {
      const { block, connection, plan } = pressedBlock;
      // A plan with no key names no connection, also in search and Recents. Its button still opens OpenCode's page.
      return {
        block, connection,
        harness: connection?.harness ?? (plan ? "opencode" : pageView?.harness ?? null),
        source: connection?.source ?? plan ?? shownSource?.id ?? null,
      };
    }
    if (!pageView || !shownSource) return null;
    const block = shownConnection ? shownConnection.blocked : shownSource.blocked;
    return block ? { block, harness: pageView.harness, source: shownSource.id, connection: shownConnection } : null;
  })();
  const keyReplaced = (key: PickerConnection) => Boolean(activeConnection
    && activeConnection.harness === key.harness && activeConnection.id === key.id
    && activeConnection.keyVersion && key.keyVersion && activeConnection.keyVersion !== key.keyVersion);
  // The picker closes first. A key opens its own sheet on the API keys page;
  // anything else opens the provider's Settings card. That sheet reads the key
  // on this computer, so an agent's key on another computer opens the card there.
  const openFix = (harness: ConnectionHarness, source: string, kind: PickerBlockKind, id?: ConnectionId) => {
    onRequestClose();
    if (connections?.onFix) {
      connections.onFix({ harness, source, kind, ...(id ? { id } : {}) });
      return;
    }
    const connect = apiKeyFixTarget(harness, source, kind, id);
    const forCloud = connections?.machineKey === DAEX_CLOUD_WHERE_KEY;
    if (connect && (connect === "opencode" || forCloud || runtimePin?.kind !== "remote")) {
      navigateToAppTarget({
        kind: "settings", entryId: "agents.api-connections", connect,
        ...(forCloud ? { connectFor: "cloud" as const } : {}),
      });
    } else openSettingsLink(connectionSettingsEntry(harness), { pin: runtimePin });
  };
  // Inspect the selected key on each tab. A different working key in
  // the same tab's menu cannot make its blocked selection usable.
  const noticeAlternative = (() => {
    if (!pageView || shownSource?.kind !== "account" || !connectionNotice
      || connectionNotice.block.kind === "off" || choosingCli) return null;
    const keys = providerTabs.filter(tab => tab.source?.kind === "key" || tab.source?.kind === "api");
    const ready = connections?.loading || connections?.error ? null : keys.find(tab => {
      const key = tab.connection;
      if (!tab.hasAvailable || tab.blocked || !key?.keyVersion || key.blocked || key.kind === "account" || keyReplaced(key)) return false;
      return tab.models.some(model => !pickerRowBlock(model, harnessLaunchMode) && isAvailableForUse(model));
    });
    if (!ready) return null;
    return {
      label: ready.label,
      onShow: () => {
        setActiveProviderTabKey(ready.key);
        focusSearch();
      },
    };
  })();
  // A plan that can't chat here, and the agent's own key can't step in yet:
  // the one thing that key needs (add it, check it, allow it here, turn it on).
  const keyAction = (() => {
    if (!pageView || shownSource?.kind !== "account" || connectionNotice?.block.kind !== "mode"
      || noticeAlternative || choosingCli || connections?.loading || connections?.error) return null;
    const { harness } = pageView;
    const native = providerTabs.find(tab => tab.source?.kind === "key");
    // The agent's own key, not another key that shares its tab.
    const own = native?.source?.connections.find(entry => entry.kind === "key"
      && entry.id === `key:${native.source!.id}:${DEFAULT_API_CREDENTIAL_ID}`) ?? null;
    const block = own?.blocked ?? native?.source?.blocked ?? null;
    if (native?.source && own && block?.actionLabel && block.kind !== "checking") {
      const source = native.source.id;
      return { label: block.actionLabel, onClick: () => openFix(harness, source, block.kind, own.id) };
    }
    if (pageView.addKey && !own) {
      const { provider } = pageView.addKey;
      return { label: ADD_API_KEY_LABEL, onClick: () => openFix(harness, provider, "missing") };
    }
    return null;
  })();
  // Search and Recents mix accounts. Re-read the exact row after a refresh
  // instead of offering the account selected on the underlying provider tab.
  const cliResult = (() => {
    const asked = pressedBlock?.connection;
    if (!openCloudCli || !pressedBlock || !asked || asked.kind !== "account"
      || pressedBlock.block.kind !== "mode" || (!searchActive && pageView)) return null;
    const row = visibleModels.find(model => pickerRowKey(model) === pressedBlock.rowKey);
    if (!row || pickerRowBlock(row, harnessLaunchMode)?.kind !== "mode") return null;
    const current = pickerConnectionOf(row);
    if (!current || current.disabledForNewChats || current.blocked?.kind !== "mode"
      || current.harness !== asked.harness || current.id !== asked.id || current.source !== asked.source) return null;
    const target = connections && cloudCliTarget(connections, current.harness, current.source, current.id);
    if (!target) return null;
    return () => {
      onRequestClose();
      openCloudCli(row, target);
    };
  })();
  const cliNotice = (cliResult || cliAccount) && connectionNotice?.block.kind === "mode" ? {
    ...connectionNotice.block,
    reason: choosingCli ? "Choose a CLI model below." : connectionNotice.block.reason,
    actionLabel: cliResult ? "Continue in CLI" : choosingCli ? "Cancel" : "Choose CLI model",
  } : null;
  const fixConnection = cliNotice
    ? cliResult ?? (() => {
        setCliPageRequested(choosingCli ? null : cliPage);
        focusSearch();
      })
    : connectionNotice?.block.retryMachineMetadata && connections?.retryKeptSeparate
    ? () => {
        setAskedBlock(null);
        connections.retryKeptSeparate?.();
      }
    : connectionNotice?.harness && connectionNotice.source
    ? () => {
        const { block, harness, source, connection } = connectionNotice;
        if (!harness || !source) return;
        if (connection?.needsSignIn && onOpenSignIn && !connections?.onFix) {
          onRequestClose();
          onOpenSignIn(connectionHarnessFamily(harness));
        } else openFix(harness, source, block.kind, connection?.id);
      }
    : undefined;
  // The key this chat uses (or the one selected in this open picker) was replaced.
  // No row is checked, and a pick is needed to use the new one.
  const activeKeyReplaced = Boolean(
    (shownConnection && keyReplaced(shownConnection))
    || (pageView && shownSource && connectionSources.choiceReplaced(pageView, shownSource)),
  );
  const panelNote = connections?.error && !searchActive && pageView
    ? connections.error
    : activeKeyReplaced
    ? "This key changed after you chose it. Pick a model to use the new key."
    : accountModels?.openRouterAfterStart && activeProviderFamily === "opencode"
    ? "OpenRouter models appear after the computer starts"
    : smartBalanceNote;

  // Sticky "Currently using" detection — show when active row is not in the visible window.
  const activeRowVisibleRef = useRef(true);
  const [activeOutOfView, setActiveOutOfView] = useState(false);
  useEffect(() => {
    if (!activeModel) return;
    if (!flatVisibleIds.includes(pickerRowKey(activeModel))) {
      setActiveOutOfView(false);
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const targetEl = container.querySelector<HTMLElement>(
      `[data-model-row="${cssEscape(pickerRowKey(activeModel))}"]`,
    );
    if (!targetEl) {
      setActiveOutOfView(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          activeRowVisibleRef.current = entry.isIntersecting;
          setActiveOutOfView(!entry.isIntersecting);
        }
      },
      { root: container, threshold: 0.1 },
    );
    observer.observe(targetEl);
    return () => observer.disconnect();
  }, [activeModel, flatVisibleIds]);

  return (
    <div
      ref={contentRef}
      data-model-picker-content="true"
      className={cn(
        // Capped to the room Radix measured beside the trigger, so a short
        // window (a laptop browser tab) shrinks the body instead of running it
        // off the bottom of the viewport. Outside a popover the variable is
        // unset and the viewport is the cap.
        // Both caps divide out DAEX Web's zoom, which `vw` and Radix's number ignore.
        "flex max-h-[calc(var(--radix-popover-content-available-height,100vh)_/_var(--ade-web-zoom-factor,1))] w-[460px] max-w-[calc(100vw_/_var(--ade-web-zoom-factor,1)_-_32px)] flex-col overflow-hidden",
        POPOVER_SURFACE_CLASS,
      )}
      onKeyDown={handleListKeyDown}
    >
      {/* The rail and the search bar share one recessed L; the list sits on a
          raised panel cut into it, so the eye lands on the models first. */}
      <div className="flex h-[400px] min-h-[160px] shrink bg-black/[0.2]">
        <ModelPickerRail
          entries={railEntries}
          selected={selection}
          onSelect={handleSelectRail}
          providerAuthStatus={effectiveAuth}
        />
        <div className="@container/picker flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 pl-2 pr-2.5">
            <MagnifyingGlass size={14} className="shrink-0 text-muted-fg/60" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                isTagMode
                  ? "Search models to tag…"
                  : harnessesActive
                    ? "Search custom"
                    : "Search models"
              }
              aria-label={
                isTagMode
                  ? "Search models to tag"
                  : harnessesActive
                    ? "Search custom setups"
                    : "Search models"
              }
              className={cn(
                "min-w-0 flex-1 bg-transparent text-[13px] leading-tight tracking-tight",
                // The field is auto-focused on open, which is right — you opened
                // it to search. The focus *ring* is the part that reads as an
                // error box around the whole row, so suppress the shadow-based
                // ring too; `outline-none` alone does not cover it.
                "text-fg placeholder:text-muted-fg/45 outline-none focus:outline-none focus-visible:outline-none",
                "shadow-none focus:shadow-none focus-visible:shadow-none focus:ring-0 focus-visible:ring-0",
                // The global `input:focus` rule paints an accent border and ring
                // and out-specifies utilities; this field sits in a bar that is
                // already the focus affordance.
                "border-0 focus:border-transparent! focus:shadow-none! transition-none!",
              )}
            />
            {showProviderRefresh && activeCatalogFamily && activeRefreshProvider && (onProviderRailSelect || consolePage) ? (
              <button
                type="button"
                data-model-picker-refresh="true"
                disabled={listRefreshing}
                onClick={() => consolePage ? retryConsoleCatalog() : onProviderRailSelect?.(activeCatalogFamily, { force: true })}
                aria-label={`Refresh ${refreshProviderLabel(activeRefreshProvider)} models`}
                title={listRefreshing
                  ? `Refreshing ${refreshProviderLabel(activeRefreshProvider)} models…`
                  : `Refresh ${refreshProviderLabel(activeRefreshProvider)} models`}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg/85 disabled:cursor-default disabled:opacity-70 disabled:hover:bg-transparent"
              >
                <ArrowClockwise size={13} weight="bold" className={listRefreshing ? "animate-spin" : undefined} aria-hidden />
              </button>
            ) : null}
          </div>

          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col overflow-hidden rounded-tl-xl bg-(color:--work-popover-bg) shadow-[inset_1px_1px_0_rgba(255,255,255,0.05)]",
              !showPanelHeader && providerTabs.length <= 1 && "pt-1.5",
            )}
          >
          {showPanelHeader ? (
            <div
              className="flex shrink-0 items-center px-3.5 pb-1 pt-2.5 font-mono text-[10.5px] leading-snug text-muted-fg/60"
              data-model-picker-panel-label="true"
            >
              <span className="truncate">{panelLabel}</span>
              {matchingCustomCount > 0 ? (
                <button
                  type="button"
                  data-model-picker-custom-matches="true"
                  onClick={() => handleSelectRail("harnesses")}
                  className="ml-2 shrink-0 rounded px-1 text-violet-300/85 hover:bg-violet-500/[0.10] hover:text-violet-200"
                >
                  {matchingCustomCount === 1 ? "1 custom provider matches" : `${matchingCustomCount} custom providers match`}
                </button>
              ) : null}
            </div>
          ) : null}

	          {providerTabs.length > 1 ? (
	            <div
              role="group"
              ref={sourceStrip}
              aria-label={freeActive ? "Free model sources" : activeProviderFamily === "pi" ? "Pi providers" : "Provider sources"}
              className="ade-picker-tabs-scroll mb-1.5 flex shrink-0 items-end gap-0.5 overflow-x-auto border-b border-fg/[0.08] px-2 pt-1 @min-[335px]/picker:px-3"
	            >
	              {providerTabs.map((tab) => {
	                const active = tab.key === (shownSourceTab?.key ?? activeProviderTabKey);
                const blocked = tab.blocked && !(active && choosingCli);
                return (
                  <button
                    key={tab.key}
                    type="button"
                    data-model-picker-provider-tab="true"
                    data-blocked={blocked ? "true" : undefined}
                    aria-pressed={active}
                    // Dimmed, but still a working button: it opens the reason.
                    {...(blocked ? {
                      "aria-label": `${tab.label}, ${(tab.connection?.blocked ?? tab.source?.blocked)?.kind === "mode" ? "CLI only" : "not available here"}`,
                      title: (tab.connection?.blocked ?? tab.source?.blocked)?.reason,
                    } : {})}
                    tabIndex={active ? 0 : -1}
                    className={cn(
                      "relative inline-flex h-8 min-w-0 max-w-[85%] shrink-0 items-center gap-1.5 px-2 pb-1.5 pt-1 text-[11px] font-medium leading-none transition-colors",
                      blocked && !active && "opacity-55 grayscale hover:opacity-80",
                      active
                        ? "text-fg after:pointer-events-none after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-violet-400"
                        : "text-muted-fg/70 hover:text-fg/85",
                    )}
                    onClick={() => setActiveProviderTabKey(tab.key)}
                    onKeyDown={handleProviderTabKeyDown}
                  >
                    {tab.source
                      ? <ConnectionSourceLogo source={tab.source} />
                      : <ProviderTabLogo tabKey={tab.key} model={tab.models[0]} />}
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {singleNativeKey ? (
            <div data-model-picker-connection="true" className="shrink-0 truncate px-3 pb-1.5 text-[11px] font-medium leading-tight text-fg/85">
              {maskedTail ? `Billed to key ${maskedTail}` : "Billed to this key"}
            </div>
          ) : shownSource ? (
            <ConnectionSelector
              source={shownSource}
              chosen={shownConnection}
              onChoose={(next) => {
                connectionSources.choose(next);
                setFocusedIndex(0);
                if (isTagMode || !value || !pageView || !shownSource || !activeProviderFamily) return;
                if (next.kind !== "api" && (Boolean(activePresetId) || activeConnection?.id.startsWith("api:"))) return;
                const activeDescriptor = expandedModels.find((m) => m.id === value) ?? getModelById(value);
                const activeModelFamily = activeDescriptor ? pickerFamilyForModel(activeDescriptor) : null;
                const familyModels = expandedModels.filter((m) => pickerFamilyForModel(m) === activeProviderFamily);
                const rowsForConnection = next.api?.openCodeConsole
                  ? rowsFor([], next, shownSource)
                  : pageView.harness === "opencode"
                    ? familyModels
                        .filter((m) => {
                          const provider = /^opencode\/([^/]+)\//.exec(m.id)?.[1];
                          if (next.api) return provider === OPENCODE_API_CONNECTION_PROVIDER_PREFIX + next.api.id;
                          return provider === shownSource.id;
                        })
                        .map((m) => withPickerConnection(m, next))
                    : next.kind === "api"
                      ? rowsFor([], next, shownSource)
                      : rowsFor(familyModels.filter((m) => !m.credentialId), next, shownSource);
                const matched = connectionSelectorModelTarget({
                  connection: next,
                  value,
                  harnessLaunchMode,
                  rowsForConnection,
                  activePresetId,
                  activeConnectionId: activeConnection?.id ?? null,
                  activeModelFamily,
                  targetFamily: activeProviderFamily,
                });
                if (!matched || isAdeFreeModelId(pickerModelId(matched.target))) return;
                const keepsFast = next.kind === "account" && fastMode && modelSupportsFastMode(matched.target);
                onSelect(pickerModelId(matched.target), {
                  fastMode: keepsFast,
                  ...(pageView.harness === "copilot" && onCopilotContextTierChange ? { copilotContextTier } : {}),
                  ...matched.route,
                  keepOpen: true,
                });
              }}
            />
          ) : null}
          {/* A ready key says “Use …”. A key that is missing or needs
              attention gets its own action alongside the CLI. */}
          {keyAction && cliNotice && fixConnection ? (
            <div role="status" data-model-picker-block="mode" className="mx-2.5 mb-2 shrink-0">
              <Banner
                layout="inline"
                model={{
                  id: "model-picker-block-mode",
                  tone: "neutral",
                  report: false,
                  icon: <TerminalWindow size={14} aria-hidden />,
                  title: cliNotice.reason,
                  actions: [keyAction, { label: cliNotice.actionLabel, onClick: fixConnection }],
                }}
              />
            </div>
          ) : connectionNotice ? (
            <ConnectionBlockNotice
              block={keyAction
                ? { ...connectionNotice.block, actionLabel: keyAction.label }
                : cliNotice ?? connectionNotice.block}
              {...(keyAction ? { onFix: keyAction.onClick } : fixConnection ? { onFix: fixConnection } : {})}
              alternative={keyAction ? null : noticeAlternative}
            />
          ) : null}

          {showChatSwitch ? (
            <div className={cn("flex shrink-0 flex-col gap-2.5 px-3.5 py-2.5", !isEmpty && "border-b border-fg/[0.06]")}>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-fg">{BRAND.NAME} Free Models</div>
                  <div className="truncate text-[11px] leading-4 text-muted-fg">Available in Chats only, not CLI</div>
                </div>
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-fg/[0.07] px-2.5 py-1.5 text-[11px] font-medium text-fg transition-colors hover:bg-fg/[0.12] focus-visible:ring-1 focus-visible:ring-fg/40"
                  onClick={() => {
                    setActiveProviderTabKey(ADE_FREE_TAB_KEY);
                    onSwitchToChat();
                    focusSearch();
                  }}
                >
                  <ChatCircleDots size={14} aria-hidden />
                  Switch to Chat
                </button>
              </div>
              {adeFreeUsage ? <FreeModelsDayBar usage={adeFreeUsage} hasNoBarModels={adeFreeNoBarSet.size > 0} /> : null}
            </div>
          ) : null}

          {showAdeFreeBar && adeFreeUsage ? (
            <div className="flex shrink-0 flex-col gap-1 px-3.5 pb-1.5 pt-1">
              <FreeModelsDayBar usage={adeFreeUsage} hasNoBarModels={adeFreeNoBarSet.size > 0} />
              {!adeFreeDayAtZero ? (
                <span className="text-[10px] leading-tight text-muted-fg/60">Lowest daily usage first</span>
              ) : null}
            </div>
          ) : null}

          {/* One muted line, and nothing else: the picker still lists every
              model and still honours an explicit pick. This only says which
              account a new chat would start on. */}
          {panelNote ? (
            <div className="shrink-0 px-3.5 pb-1 text-[10px] leading-tight text-muted-fg/60">
              {panelNote}
            </div>
          ) : null}

          {listedKeys.length > 0 && !(accountModels?.loading && !searchActive) ? (
            <AutomationKeyNotice
              states={listedKeys}
              nudged={nudgedKey}
              onNudgeEnd={endKeyNudge}
              onUseKey={chooseAutomationKey}
              onOpenKey={openAutomationKey}
            />
          ) : null}

          {accountModels?.loading && !searchActive ? null : (
            <CloudChatKeyNotice states={cloudKeyStates} onChoose={setCloudKeyChosen} />
          )}

          {activeProviderFamily === "xai" && !searchActive && grokBilling ? (
            <div className="mx-2.5 mb-1.5 flex shrink-0 flex-col gap-1">
              <div
                data-testid="grok-billing-switcher"
                className="flex items-center justify-between gap-2 rounded-lg border border-fg/[0.08] bg-fg/[0.03] px-2.5 py-1.5 text-[11px]"
              >
                <span className="text-muted-fg">Billing</span>
                <div role="radiogroup" aria-label="Grok Build billing" className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={effectiveGrokBillingActive === "account"}
                    onClick={() => handleSelectGrokBillingMode("account")}
                    className={cn(
                      "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                      effectiveGrokBillingActive === "account"
                        ? "bg-fg text-bg"
                        : "text-muted-fg hover:bg-fg/[0.06] hover:text-fg",
                    )}
                  >
                    Grok Build
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={effectiveGrokBillingActive === "key"}
                    disabled={grokBilling.keyStatus !== "available"}
                    title={grokBilling.keyStatus === "rejected"
                      ? "xAI API key rejected. Test or replace it in Settings."
                      : grokBilling.keyStatus !== "available"
                        ? "No xAI API key available here."
                        : "Use your saved xAI API key (bills xAI API credit)"}
                    onClick={() => handleSelectGrokBillingMode("key")}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                      effectiveGrokBillingActive === "key"
                        ? "bg-fg text-bg"
                        : grokBilling.keyStatus === "available"
                          ? "text-muted-fg hover:bg-fg/[0.06] hover:text-fg"
                          : "cursor-not-allowed text-muted-fg/45",
                    )}
                  >
                    <span>xAI API key</span>
                    {grokBilling.keyStatus === "rejected" ? (
                      <span className="text-[10px] text-amber-500">Rejected</span>
                    ) : grokBilling.keyTail ? (
                      <code className="text-[10px] opacity-75" data-ph-mask="" data-streamer-private="">{grokBilling.keyTail}</code>
                    ) : null}
                  </button>
                </div>
              </div>
              {grokBillingRefusal ? (
                <div
                  role="alert"
                  data-testid="grok-billing-refusal"
                  className="rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200"
                >
                  {grokBillingRefusal}
                </div>
              ) : null}
            </div>
          ) : null}

	          <div
	            ref={listRef}
	            id="model-picker-model-list"
            role="listbox"
	            aria-label={harnessesActive ? "Custom" : "Models"}
	            aria-busy={listRefreshing || undefined}
	            className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-1.5 [scrollbar-width:thin]"
	          >

	            {harnessesActive ? (
              <CustomPickerPane
                query={query}
                value={value}
                activePresetId={activePresetId}
                mode={harnessLaunchMode}
                {...(catalogScopeKey ? { catalogScopeKey } : {})}
                {...(unsupportedProviderReason ? { isHarnessEligible } : {})}
                onSelect={handleCustomSelect}
                {...(onOpenHarnessSettings ? { onOpenHarnessSettings } : {})}
              />
            ) : (
              <>
	            {activeOutOfView && activeModel ? (
              <div
                className={cn(
                  "sticky top-0 z-[5] mx-0.5 mb-1 rounded-lg border border-fg/[0.08] bg-(color:--work-popover-bg) px-2.5 py-1 shadow-[0_4px_12px_rgba(0,0,0,0.25)]",
                  "text-[10px] font-medium text-fg/85 backdrop-blur",
                )}
              >
                <span className="text-muted-fg/55">Currently using: </span>
                <span className="font-semibold">{activeModel.displayName}</span>
              </div>
            ) : null}

            {showToolGateBanner && activeProviderFamily ? (
              <ProviderToolGate
                // One instance per provider and machine: its read belongs to them.
                key={`${activeProviderFamily}:${runtimePin?.key ?? "tab"}`}
                family={activeProviderFamily}
                cli={allowCliOnlyModels}
                runtimePin={runtimePin}
                variant="banner"
                onReady={handleProviderToolReady}
              >
                {setupBanner}
              </ProviderToolGate>
            ) : setupBanner}

            {activeProviderRefreshFailed && activeRefreshProvider && !isEmpty ? (
              <ProviderRefreshError
                provider={activeRefreshProvider}
                onRetry={activeCatalogFamily && onProviderRailSelect
                  ? () => onProviderRailSelect(activeCatalogFamily, { force: true })
                  : undefined}
                getProviderLabel={refreshProviderLabel}
              />
            ) : null}

            {(accountModels?.loading && !searchActive) || (consolePage && consoleCatalogLoading) ? (
              <div role="status" className="flex h-full min-h-[120px] items-center justify-center text-[11px] text-muted-fg/60">
                Loading models…
              </div>
            ) : isEmpty && showChatSwitch ? null : isEmpty && freeActive ? (
              <FreeModelsEmptyState
                // One instance per machine: its re-read belongs to one machine.
                key={runtimePin?.key ?? "tab"}
                runtimePin={runtimePin}
                // With the account's models, no download and no reload of this machine's list.
                opencodeInstalled={modelsFromAccount ? true : opencodeBinaryKnown ? opencodeBinaryInstalled : null}
                catalogRefreshing={activeProviderRefreshing}
                catalogRefreshFailed={activeProviderRefreshFailed}
                onReady={refreshFreeModelsMachine}
                {...(onProviderRailSelect ? { onRefresh: () => onProviderRailSelect("opencode", { force: true }) } : {})}
              />
            ) : isEmpty && shownSource && (connectionNotice || keyListsNoModels) ? (
              connectionNotice ? (
                consolePage && consoleCatalogError ? (
                  <div
                    data-empty-state-mode="console-catalog-error"
                    role="alert"
                    aria-live="assertive"
                    className="mx-0.5 mb-1 flex items-center justify-between gap-2 rounded-md border border-amber-400/20 bg-amber-400/[0.06] px-2 py-1.5 text-[10px]"
                  >
                    <span className="min-w-0 truncate text-amber-100/80">Couldn’t load Zen and Go models.</span>
                    <button
                      type="button"
                      onClick={retryConsoleCatalog}
                      className="shrink-0 rounded border border-amber-300/25 px-1.5 py-0.5 font-semibold text-amber-100/90 hover:bg-amber-300/[0.10]"
                    >
                      Try again
                    </button>
                  </div>
                ) : null
              ) : consolePage && consoleCatalogError ? (
                <PickerEmptyMessage
                  dataAttributes={{ "data-empty-state-mode": "console-catalog-error" }}
                  title="Couldn’t load models"
                  body="Couldn’t load the Zen and Go models. Try again."
                  primary={{ label: "Try again", onClick: retryConsoleCatalog }}
                />
              ) : (
                <PickerEmptyMessage
                  title={pageView && pageView.harness !== "opencode" ? `No models for ${connectionHarnessLabel(pageView.harness)}` : "No models here"}
                  body={consolePage
                    ? "None of the models saved on this key are currently listed for this plan."
                    : pageView && pageView.harness !== "opencode"
                    ? `None of the models saved on ${shownConnection?.label ?? "this key"} work in ${connectionHarnessLabel(pageView.harness)}. Refresh its model list, or choose another key.`
                    : "OpenCode has not listed this key’s models yet. Press Refresh above."}
                  {...(pageView && pageView.harness !== "opencode" ? {
                    primary: {
                      label: "Open settings",
                      onClick: () => {
                        onRequestClose();
                        openSettingsLink("agents.api-connections", { pin: runtimePin });
                      },
                    },
                  } : {})}
                />
              )
            ) : isEmpty ? (
              <ModelPickerEmptyState
                selection={selection}
                searchActive={searchActive}
                opencodeBinaryInstalled={opencodeBinaryInstalled}
                opencodeBinaryKnown={opencodeBinaryKnown}
                modelsFromAccount={modelsFromAccount}
                refreshingProvider={activeProviderRefreshing ? activeRefreshProvider : null}
                refreshErrorProvider={activeProviderRefreshFailed ? activeRefreshProvider : null}
                onRetryRefresh={activeProviderFamily && onProviderRailSelect
                  ? () => onProviderRailSelect(activeProviderFamily, { force: true })
                  : undefined}
                providerAuthStatus={effectiveAuth}
                getProviderLabel={refreshProviderLabel}
                isProviderReady={providerIsReady}
                runtimePin={runtimePin}
                cli={allowCliOnlyModels}
                onProviderToolReady={handleProviderToolReady}
                unsupportedReason={activeUnsupportedReason}
                {...(onOpenSignIn
                  && (!activeProviderFamily || !hideSignInFamilies?.includes(activeProviderFamily))
                  ? { onOpenSignIn }
                  : {})}
              />
            ) : (
              <div
                data-model-picker-virtual-list="true"
                style={{
                  height: virtualListHeight,
                  position: "relative",
                }}
              >
                {renderedVirtualRows.map((virtualRow) => {
                  const m = visibleModels[virtualRow.index];
                  if (!m) return null;
                  const isFocused = virtualRow.index === focusedIndex;
                  const isActive = rowIsActive(m);
                  const connection = pickerConnectionOf(m);
                  const block = pickerRowBlock(m, harnessLaunchMode);
                  const isApiRow = connection?.kind === "api" && connection.harness !== "opencode";
                  // A source tab already names the payer; every other page mixes them.
                  // OpenCode rows say their connection's name on their own, but not a plan's key.
                  const routeLabel = connection && (connection.harness !== "opencode" || connection.api?.openCodeConsole) && !shownSource
                    ? pickerRouteLabel(connections?.harnesses[connection.harness], connection)
                    : null;
                  const automationKey = automationKeyFor(m);
                  const isNoBar = isAdeFreeModelId(m.id) && adeFreeNoBarSet.has(m.id);
                  const isMeteredAtZero = isAdeFreeModelId(m.id) && adeFreeDayAtZero && !isNoBar && !adeFreeLock;
                  return (
                    <div
                      key={virtualRow.key}
                        data-index={virtualRow.index}
                        data-focused={isFocused ? "true" : undefined}
                      className={cn(
                        "absolute left-0 top-0 w-full",
                        "pb-0.5",
                        isFocused && "outline-none [&>[role=option]:not([data-active])]:bg-fg/[0.04]",
                      )}
                      style={{
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      <ModelListRow
                        model={m}
                        rowKey={pickerRowKey(m)}
                        routeLabel={routeLabel}
                        apiConnectionId={isApiRow ? connection.api?.id : null}
                        isFavorite={!isApiRow && isFavorite(m.id)}
                        isActive={isActive}
                        isFocused={isFocused}
                        isAvailable={isAvailableForUse(m)}
                        needsSignIn={!cloudKeyProviderOf(m)
                          && !(automationKey && (automationKey.blocked || automationKey.usesKey))
                          && modelNeedsSignIn(m)}
                        needsKey={automationKey?.blocked === true}
                        reservesSignInSlot={listReservesSignIn}
                        reservesSpeedSlot={listReservesSpeed}
                        onSelect={rowSelect}
                        {...(onTagModel ? { onTagModel: handleRowTag, tagMode: isTagMode } : {})}
                        {...(isApiRow ? {} : { onToggleFavorite: toggleFavorite })}
                        index={virtualRow.index}
                        onFocus={rowFocus}
                        onCopyId={handleCopyId}
                        fastModeOn={fastMode && isActive}
                        fastTier={isActive ? fastTier : null}
                        ultrafastEnabled={ultrafastEnabled}
                        effectiveFastTier={effectiveFastTier}
                        {...(!block && (onFastModeChange || onFastModeLocked) ? { onFastModeChange: rowFastChipChange } : {})}
                        {...(isActive && fastModeUnavailableReason ? { fastUnavailableReason: fastModeUnavailableReason } : {})}
                        {...(onCopilotContextTierChange ? {
                          copilotContextTier: isActive ? copilotContextTier : "default",
                          onCopilotContextTierChange: rowCopilotContextTierChange,
                        } : {})}
                        omitProviderInDetail={providerScopedList && m.family === activeProviderFamily}
                        freeBadge={freeModelEntry(m)?.badge ?? null}
                        {...(isNoBar ? { adeFreeNoBar: true } : {})}
                        {...(isMeteredAtZero && adeFreeResetLabel ? { adeFreeExhaustedLine: adeFreeResetLabel } : {})}
                        {...(adeFreeLock && isAdeFreeModelId(m.id) ? { lockedLine: adeFreeLock.line, lockedDimmed: adeFreeLock.dimmed } : {})}
                        {...(block && !(choosingCli && block.kind === "mode")
                          ? { lockedLine: pickerRowBlockLine(block, routeLabel, connection?.needsSignIn), lockedDimmed: true,
                              lockExplained: !!shownSource && connectionNotice?.block.reason === block.reason } : {})}
                        {...(onOpenSignIn && !hideSignInFamilies?.includes(pickerFamilyForModel(m))
                          ? { onSignIn: rowSignIn }
                          : {})}
                      />
                    </div>
                  );
                })}
              </div>
            )}
            {showAdeFreeBar && !searchActive && !adeFreeLock && adeFreeUpgradeModels.length > 0 ? (
              <div
                data-model-picker-plus-section="true"
                className="mt-1.5 border-t border-fg/[0.08] px-1 pt-2.5 pb-1"
              >
                <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
                  <span className="text-[11px] font-semibold tracking-tight text-fg/85">
                    Included with Plus
                  </span>
                  <span className="inline-flex shrink-0 items-center rounded-full bg-violet-500/[0.12] px-2 py-0.5 text-[9.5px] font-medium leading-none text-violet-300 [[data-theme=light]_&]:bg-violet-500/[0.10] [[data-theme=light]_&]:text-violet-700">
                    2× daily allowance
                  </span>
                </div>
                <div className="flex flex-col gap-0.5">
                  {adeFreeUpgradeModels.map((model) => {
                    const adeFree = adeFreeModelById(model.id);
                    const context = formatTokenCount(model.contextWindow);
                    return (
                      <button
                        key={model.id}
                        type="button"
                        data-model-picker-plus-model={model.id}
                        onClick={handleUpgradeForPlusModel}
                        className="group flex h-11 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-fg/85 transition-colors duration-150 hover:bg-fg/[0.04] hover:text-fg focus-visible:bg-fg/[0.05] focus-visible:outline-none"
                      >
                        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
                          <ModelRowLogo
                            modelFamily={model.family}
                            cliCommand={model.cliCommand}
                            modelId={model.id}
                            providerModelId={model.providerModelId}
                            {...(model.openCodeProviderId ? { openCodeProviderId: model.openCodeProviderId } : {})}
                            size={15}
                            className="shrink-0"
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium leading-snug tracking-tight">
                            {model.displayName}
                          </span>
                          {adeFree ? (
                            <span className="flex min-w-0 items-center gap-1 text-[11px] font-normal leading-snug text-muted-fg/65">
                              <span className="shrink-0">{ADE_FREE_MODEL_MAKER_LABELS[adeFree.maker]}</span>
                              <span aria-hidden className="shrink-0">·</span>
                              <FreeModelUsageGauge cost={adeFree.cost} className="shrink-0" />
                              {context ? (
                                <>
                                  <span aria-hidden className="shrink-0">·</span>
                                  <span className="truncate">{context} context</span>
                                </>
                              ) : null}
                            </span>
                          ) : null}
                        </span>
                        <PlusPlanBadge />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
              </>
            )}
          </div>
          <div className="shrink-0 px-1.5 pb-1.5">
            <MenuSettingsFooter
              entryId="agents.api-connections"
              label="Manage API keys…"
              onBeforeNavigate={onRequestClose}
            />
            <MenuSettingsFooter
              entryId="agents.providers"
              label="Providers & accounts…"
              pin={runtimePin}
              onBeforeNavigate={onRequestClose}
            />
          </div>
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * Where a provider page opens: this chat's own source, else the default for new
 * chats, else the sign-in, even when that one is held. It never opens on a key
 * that nobody chose. OpenCode without either keeps its catalog tabs.
 */
function initialSourceTab(
  tabs: readonly ProviderTab[],
  view: { harness: string; defaultSelection?: { source: string; id: string } },
  active: PickerActiveConnection | null,
): ProviderTab | null {
  const bySource = (choice: { source: string; id: string } | undefined) => tabs.find(tab => choice && tab.source?.id === choice.source
    && (tab.source.kind === "account") === choice.id.startsWith("account:"));
  // Zen and Go share a key id, so prefer the explicitly selected billing source.
  const own = active?.harness === view.harness ? active : null;
  return (own ? bySource(own) ?? tabs.find((tab) => tab.source?.connections.some((entry) => entry.id === own.id)) : undefined)
    ?? bySource(view.defaultSelection)
    ?? (view.harness !== "opencode" ? tabs.find((tab) => tab.source?.kind === "account") : undefined)
    ?? null;
}

/** The marks of the sources that have one. An unknown endpoint gets no mark, not a wrong one. */
const SOURCE_LOGO_FAMILIES: Record<string, string> = {
  chatgpt: "openai", openai: "openai",
  claude: "anthropic", anthropic: "anthropic",
  google: "google", "antigravity-gemini": "google",
  github: "github-copilot",
  moonshotai: "moonshot",
};

const ConnectionSourceLogo = memo(function ConnectionSourceLogo({ source }: { source: PickerSource }) {
  if (source.id.startsWith("custom:")) return null;
  return <ProviderLogo family={SOURCE_LOGO_FAMILIES[source.id] ?? source.id} size={12} className="shrink-0" />;
});

/**
 * Use the first model's maker for a single-maker tab. Catch-all tabs have no mark.
 */
const ProviderTabLogo = memo(function ProviderTabLogo({
  tabKey,
  model,
}: {
  tabKey: string;
  model: ModelDescriptor | undefined;
}) {
  // A free-model source mixes makers too, so it wears its host's mark.
  if (tabKey === ADE_FREE_TAB_KEY || tabKey === OPENCODE_DAEX_FREE_TAB) return <ProviderLogo family={ADE_FREE_OPENCODE_PROVIDER_ID} size={12} className="shrink-0" />;
  if (tabKey === "free:opencode-zen" || tabKey === OPENCODE_ZEN_FREE_TAB || tabKey.startsWith("opencode-plan:")) return <ProviderLogo family="opencode" size={12} className="shrink-0" />;
  if (!model || /(^|[:/])other$/i.test(tabKey) || tabKey.startsWith("free:")) return null;
  if (isPiRoutedModel(model) && model.piProviderId) {
    return <ProviderLogo family={model.piProviderId} size={12} className="shrink-0" />;
  }
  return (
    <ModelRowLogo
      modelFamily={model.family}
      cliCommand={model.cliCommand}
      modelId={model.id}
      providerModelId={model.providerModelId}
      {...(model.openCodeProviderId ? { openCodeProviderId: model.openCodeProviderId } : {})}
      size={12}
      className="shrink-0"
    />
  );
});

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}
