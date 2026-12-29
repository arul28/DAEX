import type { CloudKeyStatus } from "../../../lib/readCloudKeys";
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
import { ArrowClockwise, ChatCircleDots, MagnifyingGlass } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import {
  MODEL_REGISTRY,
  getModelById,
  modelSupportsFastMode,
  type FastTier,
  modelSupportsServiceTier,
  resolveCliProviderForModel,
  type AuthType,
  type ModelDescriptor,
  type ProviderFamily,
} from "../../../../shared/modelRegistry";
import type { CursorCloudServiceTier } from "../../../../shared/types/config";
import {
  MODEL_PICKER_PROVIDER_ORDER,
  type ProviderGroupKey,
} from "../../../../shared/modelCatalog";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../shared/types/apiCredentials";
import { cn } from "../../ui/cn";
import { AutomationKeyNotice, unattendedProviderOf, useAutomationKey, type UnattendedKeyPolicy, type UnattendedProvider } from "../UnattendedSignIn";
import { MenuSettingsFooter } from "../../ui/MenuSettingsFooter";
import { POPOVER_SURFACE_CLASS } from "../../ui/paneMenuTokens";
import { cursorProviderAvailable } from "../../../lib/platform";
import { resolveProviderGroupForModel } from "../../../../shared/modelRegistry";
import { CloudChatKeyNotice, useCloudKeyChoice } from "./CloudChatKeyNotice";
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
import { useAuthOnlyFilter } from "./useAuthOnlyFilter";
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
import { familyToolProvider, ProviderToolGate } from "./ProviderToolGate";
import { useFreeModelsStatus } from "./useFreeModelsStatus";
import { freeModelEntry, freeModelSourceLabel, isFreeModel } from "../../../../shared/freeModels";
import { isOpenCodeApiConnectionProviderId } from "../../../../shared/apiConnections";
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
// they stay reachable before catalog refresh, same as Cursor and Droid.
const PICKER_FAMILY_BY_GROUP: Record<ProviderGroupKey, ProviderFamily> = {
  claude: "anthropic",
  codex: "openai",
  muse: "muse",
  cursor: "cursor",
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
  serviceTier?: CursorCloudServiceTier | null;
  /** Set when the selection came from a saved harness preset. */
  presetId?: string;
  /**
   * Set when the selection came from a row a stored API key makes reachable.
   * Never set together with `presetId`: a preset already names its own brain.
   */
  credentialId?: string;
  /** Set when the selection came from a Copilot row's context chip. */
  copilotContextTier?: "default" | "long_context";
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
  cursorAvailabilityMode?: "chat" | "cli" | "all";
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
  serviceTierMode?: boolean;
  serviceTier?: CursorCloudServiceTier | null;
  onServiceTierChange?: (modelId: string, next: CursorCloudServiceTier | null) => void;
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
  /** An automation's picker: Claude and Codex models that would run on a subscription wait for an API key. */
  unattendedKeys?: UnattendedKeyPolicy | null;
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
  cursor: "cursor",
};

/** The provider pages an automation's key line stays on, with or without models. */
const KEY_PROVIDER_BY_FAMILY: Partial<Record<ProviderFamily, UnattendedProvider>> = { anthropic: "claude", openai: "codex" };

/**
 * The provider whose subscription a row would use in an automation. A row with
 * its own credential and every Custom setup is its own route.
 */
function subscriptionProviderOf(model: ModelDescriptor): UnattendedProvider | null {
  return model.credentialId ? null : unattendedProviderOf(model.id);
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
  allowCliOnlyModels = false,
  listsHarnessPresets = true,
  harnessLaunchMode = allowCliOnlyModels ? "cli" : "chat",
  activePresetId = null,
  cursorAvailabilityMode = allowCliOnlyModels ? "cli" : "chat",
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
  serviceTierMode = false,
  serviceTier = null,
  onServiceTierChange,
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
  unattendedKeys = null,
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
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { favorites, isFavorite, toggleFavorite } = useModelFavorites();
  const { recents, recordUsage } = useModelRecents();
  const { authOnly, toggleAuthOnly } = useAuthOnlyFilter();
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

  const matchesCursorAvailabilityMode = useCallback(
    (m: ModelDescriptor): boolean => {
      if (m.family !== "cursor" || cursorAvailabilityMode === "all") return true;
      const availability = m.cursorAvailability;
      if (!availability) return false;
      if (cursorAvailabilityMode === "cli") return availability.cli === true;
      return availability.sdk === true;
    },
    [cursorAvailabilityMode],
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

  // In an automation the key line above the list speaks for these models, so
  // "Only models I can use" keeps them: hidden, there would be no way to the key.
  const forAutomation = unattendedKeys !== null;
  const expandedModels = useMemo<readonly ModelDescriptor[]>(() => {
    if (!allowRegistryExpansion) return withAdeFreeModels(models);
    const merged = new Map<string, ModelDescriptor>();
    for (const m of models) merged.set(m.id, m);
    for (const m of MODEL_REGISTRY) {
      if (m.deprecated) continue;
      if (registryFilter && !registryFilter(m)) continue;
      if (
        authOnly
        && !(forAutomation && subscriptionProviderOf(m))
        && !(providerAuthEstablishesModelAvailability(m) && familyIsReady(pickerFamilyForModel(m)))
      ) {
        continue;
      }
      if (!merged.has(m.id)) merged.set(m.id, m);
    }
    const runtimeCatalogModels = models.filter(
      (model): model is RuntimeCatalogModelDescriptor =>
        (model as RuntimeCatalogModelDescriptor).catalogAvailable === true,
    );
    return withAdeFreeModels(filterFallbackModelsToRuntimeCatalog([...merged.values()], runtimeCatalogModels));
  }, [allowRegistryExpansion, authOnly, familyIsReady, forAutomation, models, registryFilter, withAdeFreeModels]);

  const providersPresent = useMemo<ProviderFamily[]>(() => {
    // Cursor drops out of the rail on Windows on ARM, where @cursor/sdk has no
    // build — otherwise the rail would offer a provider that can never load.
    // See shared/providerPlatformSupport.ts.
    const families = cursorProviderAvailable()
      ? ALL_PROVIDER_FAMILIES
      : ALL_PROVIDER_FAMILIES.filter((family) => family !== "cursor");
    const set = new Set<ProviderFamily>();
    for (const m of expandedModels) {
      const pickerFamily = pickerFamilyForModel(m);
      if (pickerFamily === "cursor" && !cursorProviderAvailable()) continue;
      set.add(pickerFamily);
    }
    // Always include first-class provider families (Cursor, Droid, ACP CLIs,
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
      if (activeModel && apiKeyModels.includes(activeModel)) {
        initialSelectionRef.current = "apiKeys";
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
    const frame = requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  // With the AI status not read yet at open, the picker opens on another
  // page. When the first status says nothing is signed in, move to the Free
  // page, unless the person already picked a page (or opened to an explicit target).
  const railPickedRef = useRef(openTarget != null);
  const lastOpenTargetRef = useRef<ModelPickerOpenTarget | null>(openTarget);
  useEffect(() => {
    if (!openTarget || openTarget === lastOpenTargetRef.current) return;
    lastOpenTargetRef.current = openTarget;
    railPickedRef.current = true;
    const resolved = resolveOpenTargetRail(openTarget);
    smartTargetAwaitingAuthRef.current = resolved.awaitingAuth;
    setSelection(resolved.rail);
    const catalogFamily = railSelectionCatalogFamily(resolved.rail);
    const railFamily = railSelectionFamily(resolved.rail);
    if (catalogFamily && !(railFamily != null && unsupportedProviderReason?.(railFamily) != null)) {
      onProviderRailSelect?.(catalogFamily);
    }
  }, [onProviderRailSelect, openTarget, resolveOpenTargetRail, unsupportedProviderReason]);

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
    searchRef.current?.focus({ preventScroll: true });
  }, [onProviderRailSelect, unsupportedProviderReason]);

  // authOnly ("Only models I can use") hides models whose family isn't ready;
  // when off, all models are shown (a signed-out one is tagged "Not signed in").
  const filterAvailable = useCallback(
    (m: ModelDescriptor): boolean => {
      // Models for opencode/ollama/lmstudio require the OpenCode CLI runtime.
      // When the cheap binary check has completed AND OpenCode isn't installed,
      // hide them so the panes surface the "OpenCode needed" empty state.
      // While the probe is still in-flight (binaryKnown === false) we don't
      // hide anything — the alternative would flash "OpenCode needed" briefly
      // for users who do have it.
      if (opencodeMissing && isOpencodeRequiredFamily(pickerFamilyForModel(m))) {
        return false;
      }
      if (!matchesCursorAvailabilityMode(m)) return false;
      // A free model needs no sign-in, so "Only models I can use" keeps it.
      if (!authOnly || isFreeModel(m)) return true;
      if (m.apiKeyTested) return isAvailable(m.id);
      if (modelRequiresConfiguration(m)) return false;
      if (forAutomation && subscriptionProviderOf(m)) return true;
      // Prefer auth-derived gate; fall back to caller-provided `isAvailable` if no auth signal exists.
      if (Object.keys(effectiveAuth).length > 0) {
        return familyIsReady(pickerFamilyForModel(m));
      }
      return isAvailable(m.id);
    },
    [authOnly, effectiveAuth, familyIsReady, forAutomation, isAvailable, isOpencodeRequiredFamily, matchesCursorAvailabilityMode, opencodeMissing],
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
    (m: ModelDescriptor) => ({
      name: m.displayName,
      shortName: m.apiConnectionName ? m.openCodeModelId ?? m.shortId : m.shortId,
      // "free" finds every free model from any page.
      aliases: isFreeModel(m) ? [...(m.aliases ?? []), "free"] : m.aliases,
      subProvider: subProviderLabel(m) ?? undefined,
      family: pickerFamilyForModel(m),
      providerDisplayName: providerLabel(pickerFamilyForModel(m)),
      isFavorite: favoriteSet.has(m.id),
    }),
    [favoriteSet],
  );

  const candidateModels = useMemo<ModelDescriptor[]>(() => {
    let pool: ModelDescriptor[] = [];
    if (harnessesActive) return pool;
    if (searchActive) {
      pool = expandedModels.filter(filterAvailable);
    } else if (selection === "favorites") {
      pool = expandedModels.filter((m) => favoriteSet.has(m.id)).filter(filterAvailable);
    } else if (selection === "recents") {
      const order = new Map(recents.map((id, i) => [id, i] as const));
      pool = expandedModels
        .filter((m) => recentSet.has(m.id))
        .filter(filterAvailable)
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
      return pool;
    } else if (selection === "apiKeys") {
      pool = apiKeyModels;
    } else if (selection === "free") {
      // Free models need no sign-in, so "Only models I can use" never hides
      // them; only a missing OpenCode does.
      pool = opencodeMissing ? [] : expandedModels.filter(isFreeModel);
    } else {
      const family = railSelectionFamily(selection);
      // DAEX Free Models run in OpenCode, but they are not OpenCode's own: their page is Free.
      pool = expandedModels
        .filter((m) => pickerFamilyForModel(m) === family && !isAdeFreeModelId(m.id))
        .filter(filterAvailable);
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
    if (selection === "free") return [...pool.filter((m) => isAdeFreeModelId(m.id)), ...sorted.filter((m) => !isAdeFreeModelId(m.id))];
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

  const providerTabs = useMemo(() => {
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
      const key = subProviderKey(model);
      const label = subProviderLabel(model) || providerLabel(tabFamily);
      const existing = byKey.get(key);
      if (existing) {
        existing.models.push(model);
        existing.hasAvailable = existing.hasAvailable || isAvailable(model.id);
      } else {
        byKey.set(key, { key, label, models: [model], hasAvailable: isAvailable(model.id) });
      }
    }
    return [...byKey.values()];
  }, [tabFamily, candidateModels, freeActive, isAvailable]);

  const [activeProviderTabKey, setActiveProviderTabKey] = useState<string | null>(null);
  useEffect(() => {
    if (providerTabs.length <= 1) {
      setActiveProviderTabKey(null);
      return;
    }
    setActiveProviderTabKey((current) => {
      if (current && providerTabs.some((tab) => tab.key === current)) return current;
      const activeModel = expandedModels.find((model) => model.id === (value || openAtValue));
      const activeKey = activeModel && tabFamily === pickerFamilyForModel(activeModel)
        ? subProviderKey(activeModel)
        : null;
      if (activeKey && providerTabs.some((tab) => tab.key === activeKey)) return activeKey;
      return providerTabs.find((tab) => tab.hasAvailable)?.key ?? providerTabs[0]?.key ?? null;
    });
  }, [tabFamily, expandedModels, openAtValue, providerTabs, value]);

  const visibleModels = useMemo<ModelDescriptor[]>(() => {
    if (providerTabs.length <= 1 || !activeProviderTabKey) return candidateModels;
    return providerTabs.find((tab) => tab.key === activeProviderTabKey)?.models ?? candidateModels;
  }, [activeProviderTabKey, candidateModels, providerTabs]);

  // The Free page on DAEX Free Models: their tab, or the whole page when they are its only source.
  const showAdeFreeBar = freeActive
    && (providerTabs.length > 1 ? activeProviderTabKey : providerTabs[0]?.key) === ADE_FREE_TAB_KEY;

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
    () => visibleModels.map((m) => m.id),
    [visibleModels],
  );

  const getVirtualModelKey = useCallback(
    (index: number) => visibleModels[index]?.id ?? index,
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
      `[id="model-picker-row-${encodeURIComponent(model.id)}"]`,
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
      if (Object.keys(effectiveAuth).length === 0) return false;
      const family = pickerFamilyForModel(m);
      return !familyIsReady(family) && !familyRuntimeMissing(family);
    },
    [effectiveAuth, familyIsReady, familyRuntimeMissing],
  );

  // Selectable. False only for reasons other than a missing sign-in: the model
  // needs configuration, the Cursor mode excludes it, its runtime is not
  // installed, or the caller's own list does not offer it on a signed-in
  // provider. Those rows stay dimmed.
  const isAvailableForUse = useCallback(
    (m: ModelDescriptor): boolean => {
      // A free model needs only OpenCode on the machine, no sign-in.
      if (isFreeModel(m)) return !opencodeMissing;
      if (m.apiKeyTested) return !opencodeMissing && isAvailable(m.id);
      if (!matchesCursorAvailabilityMode(m)) return false;
      // A configuration-gated model is never directly selectable — the row
      // dims and its click routes to the connect affordance instead. This
      // overrides the family-ready shortcut below, which would otherwise mark
      // a gated Claude/Codex/Droid model available just because its provider
      // family is authed.
      if (modelRequiresConfiguration(m)) return false;
      if (cursorAvailabilityMode === "cli" && pickerFamilyForModel(m) === "cursor" && m.cursorAvailability?.cli === true) {
        return Object.keys(effectiveAuth).length > 0 ? familySelectable("cursor") : true;
      }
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
    [cursorAvailabilityMode, effectiveAuth, familyIsReady, familySelectable, isAvailable, matchesCursorAvailabilityMode, opencodeMissing],
  );

  // A Cloud chat's native Claude or Codex model. The key line above the list
  // speaks for it: signing in to a plan would not let Chat run it.
  const cloudKeyProviderOf = useCallback((m: ModelDescriptor): UnattendedProvider | null => {
    if (!cloudChatMode || m.credentialId) return null;
    const provider = resolveProviderGroupForModel(m);
    return provider === "claude" || provider === "codex" ? provider : null;
  }, [cloudChatMode]);

  // One row with a Sign in button makes every row keep its column, so the
  // capability and speed columns line up down the list.
  const listReservesSignIn = useMemo(
    () => Boolean(onOpenSignIn) && visibleModels.some((m) =>
      (!isAvailableForUse(m) || (modelNeedsSignIn(m) && !cloudKeyProviderOf(m)))
      && !hideSignInFamilies?.includes(pickerFamilyForModel(m))),
    [cloudKeyProviderOf, hideSignInFamilies, isAvailableForUse, modelNeedsSignIn, onOpenSignIn, visibleModels],
  );

  // Only reserve the speed/mode column when at least one visible row renders
  // a fast, service-tier, or long-context chip — tabs with no speed controls
  // (such as Free) give that width back to long model names.
  const listReservesSpeed = useMemo(() => {
    const fastEnabled = !serviceTierMode && Boolean(onFastModeChange || onFastModeLocked);
    const serviceEnabled = serviceTierMode && Boolean(onServiceTierChange);
    const copilotContextEnabled = Boolean(onCopilotContextTierChange);
    if (!fastEnabled && !serviceEnabled && !copilotContextEnabled) return false;
    return visibleModels.some((m) =>
      (fastEnabled && modelSupportsFastMode(m))
      || (serviceEnabled && (modelSupportsServiceTier(m, "fast") || modelSupportsServiceTier(m, "standard")))
      || (copilotContextEnabled && m.family === "github-copilot" && m.supportedContextTiers?.includes("long_context") === true));
  }, [onCopilotContextTierChange, onFastModeChange, onFastModeLocked, onServiceTierChange, serviceTierMode, visibleModels]);

  // An automation's keys. The picker holds back what its computer said it can't
  // run; a computer that could not answer holds back nothing.
  const automationKeyOptions = (provider: UnattendedProvider) => ({
    using: unattendedKeys?.keysInUse.includes(provider) ?? false,
    laneId: unattendedKeys?.laneId ?? null,
    enabled: forAutomation,
  });
  const claudeKey = useAutomationKey("claude", unattendedKeys?.home ?? null, automationKeyOptions("claude"));
  const codexKey = useAutomationKey("codex", unattendedKeys?.home ?? null, automationKeyOptions("codex"));
  const automationKeyFor = useCallback((m: ModelDescriptor) => {
    const provider = forAutomation ? subscriptionProviderOf(m) : null;
    return provider === "claude" ? claudeKey : provider === "codex" ? codexKey : null;
  }, [claudeKey, codexKey, forAutomation]);
  const listedKeyProviders = useMemo(() => {
    const listed = new Set<UnattendedProvider>();
    if (!forAutomation || harnessesActive) return listed;
    const page = activeProviderFamily ? KEY_PROVIDER_BY_FAMILY[activeProviderFamily] : undefined;
    if (page) listed.add(page);
    for (const model of visibleModels) {
      const provider = subscriptionProviderOf(model);
      if (provider) listed.add(provider);
    }
    return listed;
  }, [activeProviderFamily, forAutomation, harnessesActive, visibleModels]);
  const listedKeys = [claudeKey, codexKey].filter((state) => listedKeyProviders.has(state.provider));
  const [nudgedKey, setNudgedKey] = useState<UnattendedProvider | null>(null);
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

  const handleRowSelect = useCallback(
    (modelId: string) => {
      const target = expandedModels.find((entry) => entry.id === modelId);
      const key = target ? automationKeyFor(target) : null;
      if (key?.blocked) {
        // Nothing is picked: the press leads to the one control that unlocks it.
        const control = contentRef.current?.querySelector<HTMLElement>(`[data-automation-key-action="${key.provider}"] button`);
        control?.focus();
        if (control) setNudgedKey(key.provider);
        return;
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
    [automationKeyFor, expandedModels, onSelect, recordUsage, usesChosenCloudKey],
  );
  const chooseAutomationKey = (provider: UnattendedProvider) => {
    unattendedKeys?.onUseKey(provider);
    // The control turns into "Manage" under the finger: move on to the models it unlocked.
    searchRef.current?.focus({ preventScroll: true });
  };
  const openAutomationKey = (provider: UnattendedProvider) => {
    onRequestClose();
    unattendedKeys?.onOpenKey(provider);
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
        if (isAdeFreeModelId(target.id) && adeFreeDayAtZero && !adeFreeNoBarSet.has(target.id) && !adeFreeLock) {
          return;
        }
        if (!isAvailableForUse(target)) {
          const family = pickerFamilyForModel(target);
          if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, target.authTypes);
          return;
        }
        handleRowSelect(target.id);
      }
    },
    [
      flatVisibleIds,
      focusedIndex,
      handleRowSelect,
      isAvailableForUse,
      modelListVirtualizer,
      onOpenSignIn,
      hideSignInFamilies,
      onRequestClose,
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
    (modelId: string, next: boolean, tier?: FastTier) => {
      const model = expandedModels.find((m) => m.id === modelId);
      if (!model || !modelSupportsFastMode(model)) return;
      if (modelId === value && !onFastModeLocked) {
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
      recordUsage(modelId);
      // Model + service tier are one selection. Emitting a single change keeps
      // controlled consumers from rebuilding two patches from the same render.
      onSelect(modelId, { fastMode: true, ...(usesChosenCloudKey(model) ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}) });
    },
    [expandedModels, hideSignInFamilies, isAvailableForUse, onFastModeChange, onFastModeLocked, onOpenSignIn, onSelect, recordUsage, usesChosenCloudKey, value],
  );

  /**
   * Same rule as the fast chip: on the selected row the context chip toggles
   * the tier; on any other row it picks that model with the tier it shows next.
   */
  const handleCopilotContextTierChange = useCallback(
    (modelId: string, next: "default" | "long_context") => {
      const model = expandedModels.find((m) => m.id === modelId);
      if (!model) return;
      if (modelId === value) {
        onCopilotContextTierChange?.(modelId, next);
        return;
      }
      if (!isAvailableForUse(model)) {
        const family = pickerFamilyForModel(model);
        if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, model.authTypes);
        return;
      }
      recordUsage(modelId);
      onSelect(modelId, { fastMode: false, copilotContextTier: next });
    },
    [expandedModels, hideSignInFamilies, isAvailableForUse, onCopilotContextTierChange, onOpenSignIn, onSelect, recordUsage, value],
  );

  const handleServiceTierChange = useCallback(
    (modelId: string, next: CursorCloudServiceTier | null) => {
      const model = expandedModels.find((entry) => entry.id === modelId);
      if (!model) return;
      if (next === "fast" && !modelSupportsServiceTier(model, "fast")) return;
      if (next === "standard" && !modelSupportsServiceTier(model, "standard")) return;
      if (!isAvailableForUse(model)) {
        const family = pickerFamilyForModel(model);
        if (!hideSignInFamilies?.includes(family)) onOpenSignIn?.(family, model.authTypes);
        return;
      }
      if (next === "fast" && onFastModeLocked) {
        onFastModeLocked();
        return;
      }
      recordUsage(modelId);
      if (modelId === value) {
        onServiceTierChange?.(modelId, next);
      } else {
        onSelect(modelId, { fastMode: next === "fast", serviceTier: next });
      }
    },
    [expandedModels, hideSignInFamilies, isAvailableForUse, onFastModeLocked, onOpenSignIn, onSelect, onServiceTierChange, recordUsage, value],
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
  const rowServiceTierChange = useLatestCallback(handleServiceTierChange);
  const rowCopilotContextTierChange = useLatestCallback(handleCopilotContextTierChange);
  const rowFocus = useCallback((index: number) => setFocusedIndex(index), []);
  const openSignIn = useLatestCallback(onOpenSignIn);
  const rowSignIn = useCallback(
    (model: ModelDescriptor) => openSignIn?.(pickerFamilyForModel(model), model.authTypes),
    [openSignIn],
  );

  // The row the list scrolls to: the selection, else where the list opens.
  const activeModel = useMemo(
    () => expandedModels.find((m) => m.id === (value || openAtValue)) ?? null,
    [expandedModels, openAtValue, value],
  );

  const isEmpty = visibleModels.length === 0;

  // Inside a provider's rail its own name is the panel title, so a row whose
  // family is that provider drops it. A row from another maker routed through
  // the rail (an OpenAI model in Pi) keeps its maker. Search, Favorites and
  // Recents mix providers and keep it everywhere.
  const providerScopedList = !searchActive && selection.startsWith("provider:");

  // The raised list panel names what it shows, so the rail's icon-only tabs
  // never leave you guessing which provider you are looking at.
  const panelLabel = searchActive && !harnessesActive
    ? `${visibleModels.length} ${visibleModels.length === 1 ? "result" : "results"}`
    : railSelectionLabel(selection);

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
    smartBalanceFamily && smartBalanceProviders.has(smartBalanceFamily.provider)
      ? `Smart balance is on for ${smartBalanceFamily.label}`
      : null;
  const panelNote = accountModels?.openRouterAfterStart && activeProviderFamily === "opencode"
    ? "OpenRouter models appear after the computer starts"
    : smartBalanceNote;

  // Sticky "Currently using" detection — show when active row is not in the visible window.
  const activeRowVisibleRef = useRef(true);
  const [activeOutOfView, setActiveOutOfView] = useState(false);
  useEffect(() => {
    if (!activeModel) return;
    if (!flatVisibleIds.includes(activeModel.id)) {
      setActiveOutOfView(false);
      return;
    }
    const container = listRef.current;
    if (!container) return;
    const targetEl = container.querySelector<HTMLElement>(
      `[data-model-id="${cssEscape(activeModel.id)}"]`,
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
        // The width cap divides out DAEX Web's zoom, which `vw` ignores.
        "flex max-h-[var(--radix-popover-content-available-height,100vh)] w-[460px] max-w-[calc(100vw_/_var(--ade-web-zoom-factor,1)_-_32px)] flex-col overflow-hidden",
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
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 pl-2 pr-2.5">
            <MagnifyingGlass size={14} className="shrink-0 text-muted-fg/60" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={harnessesActive ? "Search custom..." : "Search models..."}
              aria-label={harnessesActive ? "Search custom setups" : "Search models"}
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
            {/* The harnesses tab lists saved presets, not the model catalog, so
                the catalog's auth filter has nothing to act on there. Leaving a
                live switch that changes nothing is the kind of dead control
                that makes a user doubt the rest of the panel. */}
            {harnessesActive ? null : (
            <button
              type="button"
              role="switch"
              aria-checked={authOnly}
              data-model-picker-auth-toggle="true"
              title={
                authOnly
                  ? "Showing only models you are signed in to. Click to show every model."
                  : "Showing every model, including ones you are not signed in to. Click to hide those."
              }
              onClick={toggleAuthOnly}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[10px] font-medium leading-none transition-colors",
                authOnly
                  ? "border-violet-400/30 bg-violet-500/[0.10] text-violet-100"
                  : "border-fg/[0.08] bg-fg/[0.02] text-muted-fg/70 hover:border-fg/[0.12] hover:text-fg/85",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "relative inline-block h-3 w-5 rounded-full transition-colors",
                  authOnly ? "bg-violet-400/70" : "bg-fg/[0.10]",
                )}
              >
                <span
                  className={cn(
                    "absolute top-[1px] inline-block h-2.5 w-2.5 rounded-full bg-fg shadow-sm transition-all duration-150",
                    authOnly ? "left-[9px]" : "left-[2px]",
                  )}
                />
              </span>
              <span>Only models I can use</span>
            </button>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-tl-xl bg-(color:--work-popover-bg) shadow-[inset_1px_1px_0_rgba(255,255,255,0.05)]">
          <div
            className="flex shrink-0 items-center px-3.5 pb-1 pt-2.5 font-mono text-[10.5px] leading-none text-muted-fg/60"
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
            {showProviderRefresh && activeCatalogFamily && activeRefreshProvider && onProviderRailSelect ? (
              <button
                type="button"
                data-model-picker-refresh="true"
                disabled={activeProviderRefreshing}
                onClick={() => onProviderRailSelect(activeCatalogFamily, { force: true })}
                title={`Ask ${refreshProviderLabel(activeRefreshProvider)} for its models again`}
                className="ml-auto inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-muted-fg/60 hover:bg-fg/[0.06] hover:text-fg/85 disabled:cursor-default disabled:hover:bg-transparent"
              >
                <ArrowClockwise size={10} weight="bold" className={activeProviderRefreshing ? "animate-spin" : undefined} />
                <span>{activeProviderRefreshing ? "Refreshing" : "Refresh"}</span>
              </button>
            ) : null}
          </div>

	          {providerTabs.length > 1 ? (
	            <div
              role="group"
              aria-label={freeActive ? "Free model sources" : activeProviderFamily === "pi" ? "Pi providers" : "Provider sources"}
	              className="flex shrink-0 gap-1 overflow-x-auto px-3 pb-1.5 pt-1 [scrollbar-width:none]"
	            >
	              {providerTabs.map((tab) => {
	                const active = tab.key === activeProviderTabKey;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    data-model-picker-provider-tab="true"
                    aria-pressed={active}
                    tabIndex={active ? 0 : -1}
                    className={cn(
                      "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border pl-2 pr-2.5 text-[10px] font-medium leading-none transition-colors",
                      active
                        ? "border-violet-400/30 bg-violet-500/[0.10] text-violet-100"
                        : "border-fg/[0.07] bg-fg/[0.02] text-muted-fg/65 hover:border-fg/[0.12] hover:text-fg/85",
                    )}
                    onClick={() => setActiveProviderTabKey(tab.key)}
                    onKeyDown={handleProviderTabKeyDown}
                  >
                    <ProviderTabLogo tabKey={tab.key} model={tab.models[0]} />
                    {tab.label}
                  </button>
                );
              })}
            </div>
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
                    searchRef.current?.focus({ preventScroll: true });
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

	          <div
	            ref={listRef}
	            id="model-picker-model-list"
            role="listbox"
	            aria-label={harnessesActive ? "Custom" : "Models"}
	            aria-busy={activeProviderRefreshing || undefined}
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

            {accountModels?.loading && !searchActive ? (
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
                  const isActive = m.id === value;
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
                        isFavorite={isFavorite(m.id)}
                        isActive={isActive}
                        isFocused={isFocused}
                        isAvailable={isAvailableForUse(m)}
                        needsSignIn={!cloudKeyProviderOf(m)
                          && !(automationKey && (automationKey.blocked || automationKey.usesKey || automationKey.ownRoute))
                          && modelNeedsSignIn(m)}
                        needsKey={automationKey?.blocked === true}
                        reservesSignInSlot={listReservesSignIn}
                        reservesSpeedSlot={listReservesSpeed}
                        onSelect={rowSelect}
                        onToggleFavorite={toggleFavorite}
                        index={virtualRow.index}
                        onFocus={rowFocus}
                        onCopyId={handleCopyId}
                        fastModeOn={!serviceTierMode && fastMode && isActive}
                        fastTier={isActive ? fastTier : null}
                        ultrafastEnabled={ultrafastEnabled}
                        effectiveFastTier={effectiveFastTier}
                        {...(!serviceTierMode && (onFastModeChange || onFastModeLocked) ? { onFastModeChange: rowFastChipChange } : {})}
                        {...(isActive && fastModeUnavailableReason ? { fastUnavailableReason: fastModeUnavailableReason } : {})}
                        {...(serviceTierMode ? {
                          serviceTierMode: true,
                          serviceTier: isActive ? serviceTier : null,
                          onServiceTierChange: rowServiceTierChange,
                        } : {})}
                        {...(onCopilotContextTierChange ? {
                          copilotContextTier: isActive ? copilotContextTier : "default",
                          onCopilotContextTierChange: rowCopilotContextTierChange,
                        } : {})}
                        omitProviderInDetail={providerScopedList && m.family === activeProviderFamily}
                        freeBadge={freeModelEntry(m)?.badge ?? null}
                        {...(isNoBar ? { adeFreeNoBar: true } : {})}
                        {...(isMeteredAtZero && adeFreeResetLabel ? { adeFreeExhaustedLine: adeFreeResetLabel } : {})}
                        {...(adeFreeLock && isAdeFreeModelId(m.id) ? { lockedLine: adeFreeLock.line, lockedDimmed: adeFreeLock.dimmed } : {})}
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
              label="Connect API provider…"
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
 * The maker's mark on a sub-provider tab ("Anthropic (via Cursor)" gets the
 * Claude mark, "Cursor Composer" the Cursor one). Taken from the tab's first
 * model, which shares the tab's maker by construction; a catch-all group mixes
 * makers, so it gets no mark rather than a misleading one.
 */
const ProviderTabLogo = memo(function ProviderTabLogo({
  tabKey,
  model,
}: {
  tabKey: string;
  model: ModelDescriptor | undefined;
}) {
  // A free-model source mixes makers too, so it wears its host's mark.
  if (tabKey === ADE_FREE_TAB_KEY) return <ProviderLogo family={ADE_FREE_OPENCODE_PROVIDER_ID} size={12} className="shrink-0" />;
  if (tabKey === "free:opencode-zen") return <ProviderLogo family="opencode" size={12} className="shrink-0" />;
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
