/**
 * The CTO's settings: a rail of four topics, one pane at a time.
 *
 *   General       main model first (with Fast), reasoning, its account or API
 *                 key and (Copilot) the context window and Fusion profile;
 *                 then the name, the look and the personality; then Advanced:
 *                 the CTO chat's fallback chain (the shared chain editor),
 *                 Refresh context, the home machine and cross-machine reach.
 *   Instructions  standing instructions, and the whole prompt (folded).
 *   Memory        project notes, notes about the person, open work.
 *   Routines      everything the CTO has scheduled on its chat.
 *
 * Links from before General existed name `look` or `brain`; both open it
 * (`ctoSettingsSectionOf`).
 *
 * Props (`CtoSettingsPageProps`), all from `CtoPage`:
 *   pin                     the CTO home machine's binding. Every read and
 *                           write on this page goes there. Null = unreachable.
 *   identity                the CTO identity (null until the snapshot lands).
 *   sessionId               the CTO chat, for Routines and Refresh context.
 *   currentModelId / currentReasoningEffort / currentFastMode / currentContextTier
 *                           what the CTO thread runs on now.
 *   availableModelIds / loadingModels   from `useCtoModelOptions(pin)`.
 *   switchingModel          a model switch is in flight.
 *   onModelChange(modelId, effort)       switch the main model (the page
 *                           writes `modelPreferences` and moves the thread).
 *   fallbackChain / fallbackChainState   the CTO chat's chain, from its session.
 *   onFallbackChainSaved?(view)          the chain editor saved; the page
 *                           patches its copy of the session.
 *   onFallbackChainRead?(view)           a live read of the chain (not a
 *                           save); without it the save callback takes it.
 *   onFastModeChange?(on)   toggle Fast on the thread.
 *   currentAutoTier         the thread's Copilot Auto (Fusion) profile.
 *   onAutoTierChange?(tier) Copilot Auto's Fusion profile for the main model
 *                           (saved on the identity, applied to the thread).
 *   onContextTierChange?(tier)  Copilot's context window for the main model
 *                           (saved on the identity, applied to the thread).
 *   onOpenProviderSettings  jump to Settings › AI › Providers.
 *   onIdentityChange(patch) => Promise   `cto.updateIdentity({ patch }, pin)`
 *                           and adopt the returned identity. Must reject on
 *                           failure so this page can say "Couldn't save".
 *   crossMachineAvailable?  the home's runtime can reach other machines.
 *   home?                   `{ machineName, onChange }` when the account has
 *                           more than one machine; omitted otherwise.
 *   section, onSectionChange the open topic (e.g. "memory" for "See all");
 *                           the caller owns it.
 *   onBack                  close settings.
 *   active?                 the CTO tab is on screen (gates the sidebar portal).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowsClockwise,
  Notebook,
  Scroll,
  SlidersHorizontal,
} from "@phosphor-icons/react";
import {
  type AgentChatCopilotAutoTier,
  type AgentChatCopilotContextTier,
  type CtoIdentity,
  type OpenProjectBinding,
} from "../../../shared/types";
import type {
  AgentChatFallbackChain,
  AgentChatFallbackChainState,
  AgentChatFallbackChainView,
} from "../../../shared/chatFallbackChain";
import { getModelById, type ProviderFamily } from "../../../shared/modelRegistry";
import { FallbackChainEditor } from "../chat/fallbackChain/FallbackChainEditor";
import { fallbackChainMarkModel } from "../chat/fallbackChain/fallbackChainPresentation";
import { confirmDialog } from "../ui/dialog/confirm";
import {
  ModernPage,
  ModernRow,
  ModernRows,
  ModernSection,
  SettingsToggle,
  type SettingsTone,
} from "../settings/primitives";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import { keepBotApiKey } from "../../../shared/botRegistry";
import { unattendedSubscriptionNotice } from "../../../shared/unattendedModel";
import { UnattendedSignIn, type SignInHome } from "../shared/UnattendedSignIn";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { CtoAccountPicker } from "./CtoAccountPicker";
import { ProjectSidebarSlot, useCloseSidebarDrawer, useHasProjectSidebar } from "../app/projectSidebar/ProjectSidebarSlot";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import { ipcErrorMessage } from "../../lib/format";
import { resolveCtoAvatarLook } from "./avatar/ctoAvatarLook";
import { CtoMemoryPanel } from "./CtoMemoryPanel";
import { CtoPromptPreview } from "./CtoPromptPreview";
import { CtoRoutineRows } from "./CtoRoutineRows";
import { ScoutSettingsRail, type ScoutSettingsNavEntry } from "./ScoutSettingsRail";
import { LookSections } from "./CtoLookPane";
import type { BotHomeBadge } from "../bots/botSettingsSections";
import { AutosaveTextArea, CTO_SETTINGS_GROUP } from "./ctoSettingsUi";
import {
  CTO_ELIGIBLE_PROVIDERS_COPY,
  ctoModelSupportsLiveRedirect,
  ctoUnsupportedProviderReason,
} from "./useCtoModelOptions";
import { CtoContextWindowRow, CtoFusionProfileRow } from "./CtoCopilotRows";
import { BRAND } from "../../../shared/brand";
import type { BotSummary } from "../../../shared/types/bots";
import { botLookTintVar } from "../bots/botTheme";
import { ctoLookAccent, type CtoDrawnLook } from "./ctoLook";
import { useCtoHomeBridge } from "./ctoHomeBridge";
import "../settings/settingsSidebar.css";
import "../bots/avatar/botLookPicker.css";
import "./scoutSettings.css";

export type CtoSettingsSection = "general" | "memory" | "routines" | "instructions";

/** The section a link opens: `look` and `brain`, which older links and builds name, are General now. */
export function ctoSettingsSectionOf(section: string): string {
  return section === "look" || section === "brain" ? "general" : section;
}

/** A section a scout's settings add after the core sections (Computer, Project, Notifications, Delete). */
export type CtoSettingsExtraSection = {
  id: string;
  label: string;
  description?: string;
  icon: React.ReactNode;
  tone?: SettingsTone;
  group?: "workspace" | "danger";
  render: () => React.ReactNode;
  /** Drawn in the danger colour (Delete). */
  danger?: boolean;
};

/** The identity fields this page writes. */
export type CtoIdentityPatch = Partial<Pick<
  CtoIdentity,
  "name" | "systemPromptExtension" | "crossMachineEnabled" | "avatar" | "personality"
>>;

export type CtoSettingsPageProps = {
  active?: boolean;
  /**
   * The CTO carried over to a scout (from the account's scout registry). With
   * it, General picks an animal and its colour (skin); without it, the old shape kit.
   */
  bot?: BotSummary | null;
  /** Compact home badge rendered on the scout identity card in the settings rail. */
  botHomeBadge?: BotHomeBadge | null;
  pin: OpenProjectBinding | null;
  identity: CtoIdentity | null;
  sessionId: string | null;
  currentModelId: string;
  currentReasoningEffort: string | null;
  currentFastMode: boolean;
  /** The thread's Copilot context window; null when it is not on Copilot. */
  currentContextTier?: AgentChatCopilotContextTier | null;
  /** The thread's Copilot Auto (Fusion) profile; null when unset or not on Copilot. */
  currentAutoTier?: AgentChatCopilotAutoTier | null;
  availableModelIds: string[];
  /**
   * The machine the models run on, when it is not the one `pin` names (a
   * scout's home): its sign-ins and the catalog bucket its models were parsed
   * into. Its picker lists only those models and offers no sign-in here.
   */
  modelPickerScope?: { providerAuthStatus: Partial<Record<ProviderFamily, "ok">>; catalogScopeKey: string } | null;
  loadingModels: boolean;
  switchingModel: boolean;
  signInHome?: SignInHome | null;
  onModelChange: (modelId: string, reasoningEffort: string | null, useKey?: boolean) => void | Promise<void>;
  /** The CTO chat's fallback chain and where it stands (`shared/chatFallbackChain.ts`). */
  fallbackChain?: AgentChatFallbackChain | null;
  fallbackChainState?: AgentChatFallbackChainState | null;
  /** The chain editor saved or removed the chain; the host's answer. */
  onFallbackChainSaved?: (view: AgentChatFallbackChainView) => void;
  /** A live read of the chain, which is not a save: an older session read still counts. */
  onFallbackChainRead?: (view: AgentChatFallbackChainView) => void;
  /** Which signed-in account runs the main model; null is the provider's default. */
  onAccountChange?: (instanceId: string | null) => void | Promise<void>;
  onFastModeChange?: (enabled: boolean) => void | Promise<void>;
  /** Copilot's context window for the main model; absent hides the choice. */
  onContextTierChange?: (tier: AgentChatCopilotContextTier) => void | Promise<void>;
  /** Copilot Auto's Fusion profile for the main model; absent hides the choice. */
  onAutoTierChange?: (tier: AgentChatCopilotAutoTier) => void | Promise<void>;
  onOpenProviderSettings: () => void;
  onIdentityChange: (patch: CtoIdentityPatch) => Promise<void>;
  crossMachineAvailable?: boolean;
  home?: { machineName: string; onChange: () => void } | null;
  /** The open section; the caller owns it (CTO state, a scout's route). */
  section: CtoSettingsSection | string;
  /** Called when the person picks another section. */
  onSectionChange: (section: string) => void;
  onBack: () => void;
  /**
   * The name to show and edit (a scout's registry name). Absent: the
   * identity's. A rename still goes through `onIdentityChange({ name })`.
   */
  name?: string | null;
  /** Sections after the CTO's own, in order. */
  extraSections?: readonly CtoSettingsExtraSection[];
  /**
   * Replaces a built-in section's pane while it cannot be shown live (a
   * scout's resting DAEX Cloud home is waking). Undefined: the normal pane.
   * In General it replaces only the model and Advanced, which the home runs;
   * the name, look and personality are account data and always stay.
   */
  paneOverride?: (section: CtoSettingsSection) => React.ReactNode | undefined;
  /** No fallback chain editor (a scout's chat is not reached by a pin). */
  hideFallbackChain?: boolean;
};

/* ── General ── */

function modelName(modelId: string | undefined): string {
  if (!modelId) return "this model";
  return getModelById(modelId)?.displayName ?? modelId;
}

type SectionProps = CtoSettingsPageProps & { name: string };

/** The main model and the CTO chat's backups, as General's model and Advanced sections both read them. */
function mainModelOf({ identity, currentModelId, fallbackChain, fallbackChainState }: CtoSettingsPageProps) {
  // The main model is the person's pick (the identity preference), not the
  // thread's: after a limit the thread can be on a backup for now.
  const mainModelId = identity?.modelPreferences?.modelId ?? currentModelId;
  const chainSteps = fallbackChain?.steps.length ?? 0;
  return {
    mainModelId,
    runningOnBackup: Boolean(currentModelId && mainModelId && currentModelId !== mainModelId),
    chainSteps,
    chainModel: fallbackChain && chainSteps ? fallbackChainMarkModel(fallbackChain, fallbackChainState) : null,
  };
}

/**
 * General: the model first, then who it is, then Advanced. `away` stands in
 * for the parts the home runs while it can't be read live.
 */
function GeneralPane({ away, displayName, ...props }: CtoSettingsPageProps & {
  away: React.ReactNode | undefined;
  displayName: string;
}) {
  return (
    <ModernPage>
      {away === undefined ? <ModelSection {...props} name={displayName} /> : <div className="min-w-0">{away}</div>}
      <LookSections identity={props.identity} bot={props.bot} nameOverride={props.name} onIdentityChange={props.onIdentityChange} />
      {away === undefined ? <AdvancedSection {...props} name={displayName} /> : null}
    </ModernPage>
  );
}

function ModelSection(props: SectionProps) {
  const {
    pin,
    identity,
    sessionId,
    currentModelId,
    currentReasoningEffort,
    currentFastMode,
    currentContextTier = null,
    currentAutoTier = null,
    availableModelIds,
    modelPickerScope = null,
    loadingModels,
    switchingModel,
    onModelChange,
    onAccountChange,
    onFastModeChange,
    onContextTierChange,
    onAutoTierChange,
    onOpenProviderSettings,
    name,
    onFallbackChainSaved,
    onFallbackChainRead,
  } = props;
  const fastModeAllowed = useFastModeEnabled();
  const [saveError, setSaveError] = useState<string | null>(null);
  const { mainModelId, runningOnBackup, chainSteps, chainModel } = mainModelOf(props);
  const mainReasoningEffort = identity?.modelPreferences
    ? identity.modelPreferences.reasoningEffort ?? null
    : currentReasoningEffort;
  // Multi-account switching only applies to native signed-in provider logins;
  // custom provider presets and stored API-key credentials own their own route.
  const hasCustomRoute = Boolean(
    identity?.modelPreferences?.presetId?.trim() || identity?.modelPreferences?.credentialId?.trim(),
  );
  const usesStoredKey = identity?.modelPreferences?.credentialId === DEFAULT_API_CREDENTIAL_ID;
  const unattended = (props.signInHome === "cloud" || usesStoredKey) && Boolean(unattendedSubscriptionNotice(mainModelId));

  // Copilot's context window for the main model (the row hides itself elsewhere).
  const mainContextTier: AgentChatCopilotContextTier = identity?.modelPreferences?.copilotContextTier
    ?? (runningOnBackup ? null : currentContextTier)
    ?? "default";
  // Copilot Auto's Fusion profile: the live thread's while it is on the main
  // model (a refused tier is not kept there, and unset is Copilot's default),
  // else the saved one.
  const mainAutoTier: AgentChatCopilotAutoTier | null = sessionId && !runningOnBackup
    ? currentAutoTier
    : identity?.modelPreferences?.copilotAutoTier ?? null;

  const applyModel = async (modelId: string, reasoningEffort: string | null, useKey?: boolean) => {
    setSaveError(null);
    try {
      await onModelChange(modelId, reasoningEffort, useKey);
    } catch (error) {
      setSaveError(ipcErrorMessage(error) || "Couldn't save.");
    }
  };

  /**
   * A new main model changes the CTO chat's model, which removes its fallback
   * chain (as on any chat); ask first. A thinking-level change keeps it.
   */
  const changeMainModel = async (modelId: string, reasoningEffort: string | null) => {
    if (modelId === mainModelId) {
      await applyModel(modelId, reasoningEffort);
      return;
    }
    // Asked on the chain as the CTO's machine holds it now: this page's copy
    // can be older (a save from the composer, a move down the chain).
    let steps: number | null = chainSteps;
    let liveModelId: string | null = currentModelId;
    if (pin && sessionId && window.ade?.agentChat?.getFallbackChain) {
      try {
        const view = await window.ade.agentChat.getFallbackChain({ sessionId }, pin);
        steps = view.fallbackChain?.steps.length ?? 0;
        liveModelId = view.modelId ?? currentModelId;
        (onFallbackChainRead ?? onFallbackChainSaved)?.(view);
      } catch {
        // Not readable now: ask anyway rather than drop a chain unasked,
        // whatever this page's (maybe stale) copy says the thread runs.
        steps = null;
        liveModelId = null;
      }
    }
    if (steps !== 0 && modelId !== liveModelId) {
      const ok = await confirmDialog({
        title: "Change the main model?",
        message: steps == null
          ? `Changing the main model removes ${name}'s fallback chain, if it has one. Changing only the thinking level keeps it.`
          : `Changing the main model removes ${name}'s fallback chain (${steps} backup${steps === 1 ? "" : "s"}). Changing only the thinking level keeps it.`,
        confirmLabel: "Continue",
        cancelLabel: "Cancel",
        tone: "warning",
      });
      if (!ok) return;
    }
    const keepKey = keepBotApiKey({ modelId: mainModelId, useApiKey: usesStoredKey ? true : undefined }, modelId);
    await applyModel(modelId, reasoningEffort, keepKey ? true : undefined);
  };

  return (
    <ModernSection
      group={CTO_SETTINGS_GROUP}
      anchor="cto.brain.model"
      title="Model"
    >
      <ModernRows>
        <ModernRow
          title="Main model"
          hint={
            saveError
              ? <span role="alert" style={{ color: "var(--kit-crit)" }}>{saveError}</span>
              : loadingModels
                ? "Checking sign-ins…"
                : availableModelIds.length === 0
                  ? (
                    <button type="button" className="kit-btn" data-size="xs" onClick={onOpenProviderSettings}>
                      Sign in to a provider
                    </button>
                  )
                  : switchingModel
                    ? "Switching…"
                    : runningOnBackup
                      ? (
                        <span className="block truncate" title={chainModel?.tooltip ?? `On ${modelName(currentModelId)} after a limit`}>
                          On {modelName(currentModelId)} for now
                        </span>
                      )
                      : null
          }
          control={
            // Only models that take a message mid-turn are listed; the
            // tooltip says which, for the person whose favourite is missing.
            <span className="flex min-w-0 items-center" title={`${name} runs on ${CTO_ELIGIBLE_PROVIDERS_COPY}`}>
              <ModelPicker
                value={mainModelId}
                availableModelIds={availableModelIds}
                filter={ctoModelSupportsLiveRedirect}
                unsupportedProviderReason={ctoUnsupportedProviderReason}
                disabled={switchingModel}
                runtimePin={pin}
                fastMode={fastModeAllowed ? currentFastMode : false}
                onFastModeChange={fastModeAllowed && onFastModeChange ? (next) => void onFastModeChange(next) : undefined}
                fastModeAllowed={fastModeAllowed}
                onChange={(modelId) => void changeMainModel(modelId, mainReasoningEffort)}
                {...(modelPickerScope
                  ? {
                      providerAuthStatus: modelPickerScope.providerAuthStatus,
                      providerRuntimeMissing: {},
                      catalogScopeKey: modelPickerScope.catalogScopeKey,
                      constrainToAvailableModelIds: true,
                    }
                  : { onOpenSignIn: onOpenProviderSettings })}
              />
            </span>
          }
        />
        {/* A row whose picker has nothing to offer (no levels, one account) hides itself: scoutSettings.css. */}
        {mainModelId ? (
          <ModernRow
            title="Reasoning"
            control={(
              <ReasoningEffortPicker
                modelId={mainModelId}
                reasoningEffort={mainReasoningEffort}
                disabled={switchingModel}
                onChange={(effort) => void applyModel(mainModelId, effort)}
              />
            )}
          />
        ) : null}
        {onAccountChange && !hasCustomRoute && !unattended ? (
          <ModernRow
            title="Account"
            control={(
              <CtoAccountPicker
                modelId={mainModelId}
                value={identity?.modelPreferences?.instanceId ?? null}
                pin={pin}
                disabled={switchingModel}
                onChange={(instanceId) => void onAccountChange(instanceId)}
              />
            )}
          />
        ) : null}
        {unattended && (!hasCustomRoute || usesStoredKey) ? (
          <ModernRow
            title="Sign-in"
            control={(
              <UnattendedSignIn
                compact
                modelId={mainModelId}
                home={props.signInHome === undefined ? pin : props.signInHome}
                selected={usesStoredKey}
                disabled={switchingModel}
                onChange={(useKey) => void applyModel(mainModelId, mainReasoningEffort, useKey)}
              />
            )}
          />
        ) : null}
        {onContextTierChange ? (
          <CtoContextWindowRow
            pin={pin}
            modelId={mainModelId}
            value={mainContextTier}
            hint={runningOnBackup
              ? `Applies when ${name} is back on ${modelName(mainModelId)}`
              : "The long window holds far more and costs more per request"}
            disabled={switchingModel}
            onChange={(tier) => void onContextTierChange(tier)}
          />
        ) : null}
        {onAutoTierChange ? (
          <CtoFusionProfileRow
            pin={pin}
            modelId={mainModelId}
            value={mainAutoTier}
            hint={runningOnBackup
              ? `Applies when ${name} is back on ${modelName(mainModelId)}`
              : "How hard Copilot Auto works on each message"}
            disabled={switchingModel}
            onChange={(tier) => void onAutoTierChange(tier)}
          />
        ) : null}
      </ModernRows>
    </ModernSection>
  );
}

function AdvancedSection(props: SectionProps) {
  const {
    pin,
    identity,
    sessionId,
    onIdentityChange,
    crossMachineAvailable = false,
    home,
    name,
    onFallbackChainSaved,
  } = props;
  const [refresh, setRefresh] = useState<{ kind: "idle" | "busy" | "done" | "error"; message?: string }>({ kind: "idle" });
  const [chainEditorOpen, setChainEditorOpen] = useState(false);
  const [crossMachineError, setCrossMachineError] = useState<string | null>(null);

  // The backups are the CTO chat's fallback chain, edited in the same editor
  // as any chat's, on the CTO's own machine.
  const { chainSteps, chainModel } = mainModelOf(props);
  const chainSummary = !chainModel
    ? `None. At a usage limit ${name} waits for the reset.`
    : chainModel.onBackup
      ? `${chainSteps} backup${chainSteps === 1 ? "" : "s"} · on ${chainModel.label}`
      : `${chainSteps} backup${chainSteps === 1 ? "" : "s"}`;
  const chainEditable = Boolean(pin && sessionId && window.ade?.agentChat);
  const homeBridge = useCtoHomeBridge(pin);

  const runRefresh = async () => {
    if (!homeBridge) return;
    setRefresh({ kind: "busy" });
    try {
      const result = await homeBridge.refreshContext();
      if (result && result.refreshed === false) {
        setRefresh({ kind: "error", message: result.reason || "Not refreshed" });
        return;
      }
      setRefresh({ kind: "done" });
    } catch (err) {
      setRefresh({ kind: "error", message: ipcErrorMessage(err) || "Couldn't refresh" });
    }
  };

  const crossMachineEnabled = identity?.crossMachineEnabled !== false;

  return (
    <>
      <ModernSection group={CTO_SETTINGS_GROUP} anchor="cto.advanced" title="Advanced">
        <ModernRows>
          {props.hideFallbackChain ? null : (
            <ModernRow
              anchor="cto.brain.fallbacks"
              title="Backup models"
              hint={
                <span className="block truncate" title={chainModel?.tooltip ?? `Used in order when a usage limit or a failure you pick hits. Only ${CTO_ELIGIBLE_PROVIDERS_COPY} models can be backups`}>
                  {chainEditable ? chainSummary : `Available once ${name} is awake`}
                </span>
              }
              control={
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  data-testid="cto-fallback-chain-edit"
                  disabled={!chainEditable}
                  onClick={() => setChainEditorOpen(true)}
                >
                  {chainSteps ? "Edit" : "Add a backup"}
                </button>
              }
            />
          )}
          <ModernRow
            anchor="cto.brain.context"
            title="Refresh context"
            hint={
              refresh.kind === "error"
                ? <span className="block truncate" style={{ color: "var(--kit-crit)" }} title={refresh.message}>{refresh.message}</span>
                : <span title="Notes, open work and the last 40 messages carry over">Keeps notes and recent messages</span>
            }
            control={
              <>
                {refresh.kind === "done" ? <span role="status" className="text-[11px] text-[var(--kit-ok)]">Refreshed</span> : null}
                <button
                  type="button"
                  className="kit-btn"
                  data-size="sm"
                  disabled={!homeBridge || !sessionId || refresh.kind === "busy"}
                  onClick={() => void runRefresh()}
                >
                  <ArrowsClockwise size={12} />
                  {refresh.kind === "busy" ? "Refreshing…" : "Refresh"}
                </button>
              </>
            }
          />
          {home ? (
            <ModernRow
              title="Home machine"
              hint={<span className="block truncate" title={home.machineName}>{home.machineName}</span>}
              control={
                <button type="button" className="kit-btn" data-size="sm" onClick={home.onChange}>
                  Change
                </button>
              }
            />
          ) : null}
          {crossMachineAvailable ? (
            <ModernRow
              title="Reach my other machines"
              hint={crossMachineError
                ? <span className="block truncate" style={{ color: "var(--kit-crit)" }} title={crossMachineError}>{crossMachineError}</span>
                : <span title={`${name} can list, inspect and start work on your other signed-in machines`}>Their permissions still apply</span>}
              control={
                <SettingsToggle
                  label={`Let ${name} reach my other machines`}
                  checked={crossMachineEnabled}
                  onChange={(next) => {
                    setCrossMachineError(null);
                    void onIdentityChange({ crossMachineEnabled: next })
                      .catch((error) => setCrossMachineError(ipcErrorMessage(error) || "Couldn't save."));
                  }}
                />
              }
            />
          ) : null}
        </ModernRows>
      </ModernSection>
      {chainEditorOpen && pin && sessionId && window.ade?.agentChat ? (
        <FallbackChainEditor
          key={`${pin.key}:${sessionId}`}
          sessionId={sessionId}
          pin={pin}
          api={window.ade.agentChat}
          chatTitle={name}
          onClose={() => setChainEditorOpen(false)}
          onSaved={(view) => onFallbackChainSaved?.(view)}
        />
      ) : null}
    </>
  );
}

/* ── Instructions ── */

function InstructionsPane({
  pin,
  identity,
  onIdentityChange,
}: {
  pin: OpenProjectBinding | null;
  identity: CtoIdentity | null;
  onIdentityChange: CtoSettingsPageProps["onIdentityChange"];
}) {
  const [promptOpen, setPromptOpen] = useState(false);
  const saveInstructions = useCallback(
    (text: string) => onIdentityChange({ systemPromptExtension: text }),
    [onIdentityChange],
  );
  return (
    <ModernPage>
      <ModernSection
        group={CTO_SETTINGS_GROUP}
        anchor="cto.instructions"
        title="Standing instructions"
        hint="Read on every turn"
      >
        <AutosaveTextArea
          ariaLabel="Standing instructions"
          value={identity?.systemPromptExtension ?? ""}
          rows={9}
          mono={false}
          placeholder="We ship on Fridays. Never touch the billing service without asking me first."
          onSave={saveInstructions}
        />
      </ModernSection>
      <ModernSection
        group={CTO_SETTINGS_GROUP}
        anchor="cto.instructions.prompt"
        title="Full prompt"
      >
        <details
          className="rounded-[var(--radius-lg)] border border-[var(--kit-panel-edge)] bg-[var(--kit-panel-bg)]"
          onToggle={(event) => setPromptOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary
            className="cursor-pointer rounded-[var(--radius-lg)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--kit-text-2)] outline-none hover:text-fg focus-visible:ring-1 focus-visible:ring-[var(--cto-accent-line)]"
            title={`${BRAND.NAME}'s rules, these instructions, the notes and the live state`}
          >
            {promptOpen ? "Hide" : "Show"}
          </summary>
          {promptOpen ? (
            <div className="border-t border-[var(--kit-rule)] p-3.5">
              <CtoPromptPreview pin={pin} />
            </div>
          ) : null}
        </details>
      </ModernSection>
    </ModernPage>
  );
}

/* ── Page ── */

export function CtoSettingsPage(props: CtoSettingsPageProps) {
  const { active = true, pin, identity, sessionId, section, onBack, onIdentityChange, extraSections, paneOverride, onSectionChange } = props;
  const closeSidebarDrawer = useCloseSidebarDrawer();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const openSection = ctoSettingsSectionOf(section);
  const setSection = useCallback((next: string) => {
    onSectionChange(next);
    closeSidebarDrawer?.();
  }, [closeSidebarDrawer, onSectionChange]);
  const hasProjectSidebar = useHasProjectSidebar();
  const legacyLook = useMemo(() => resolveCtoAvatarLook(identity?.avatar), [identity?.avatar]);
  const look: CtoDrawnLook = props.bot?.look ?? legacyLook;
  const accent = props.bot ? botLookTintVar(props.bot.look) : ctoLookAccent(look);
  const name = props.name?.trim() || identity?.name?.trim() || "CTO";

  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [openSection]);

  const entries: ReadonlyArray<ScoutSettingsNavEntry> = [
    {
      id: "general",
      label: "General",
      description: "Model, look and how it talks.",
      icon: <SlidersHorizontal size={14} weight="bold" />,
      tone: "blue",
      group: "scout",
    },
    {
      id: "instructions",
      label: "Instructions",
      description: "Standing guidance read on every turn.",
      icon: <Scroll size={14} weight="bold" />,
      tone: "violet",
      group: "scout",
    },
    {
      id: "memory",
      label: "Memory",
      description: "Rules, skills, notes, open work and archive.",
      icon: <Notebook size={14} weight="bold" />,
      tone: "amber",
      group: "scout",
    },
    {
      id: "routines",
      label: "Routines",
      description: "Scheduled check-ins and recurring work.",
      icon: <ArrowsClockwise size={14} weight="bold" />,
      tone: "green",
      group: "scout",
    },
    ...(extraSections ?? []).map((extra): ScoutSettingsNavEntry => ({
      id: extra.id,
      label: extra.label,
      description: extra.description ?? "",
      icon: extra.icon,
      tone: extra.tone ?? (extra.danger ? "red" : "slate"),
      group: extra.group ?? (extra.danger ? "danger" : "workspace"),
      danger: extra.danger,
    })),
  ];

  const activeEntry = entries.find((entry) => entry.id === openSection) ?? entries[0]!;

  const rail = (
    <ScoutSettingsRail
      entries={entries}
      activeId={activeEntry.id}
      onSelect={setSection}
      onBack={() => {
        closeSidebarDrawer?.();
        onBack();
      }}
      name={name}
      bot={props.bot ?? null}
      look={look}
      accent={accent}
      homeBadge={props.botHomeBadge ?? null}
    />
  );

  const pane = (() => {
    const extra = extraSections?.find((entry) => entry.id === activeEntry.id);
    if (extra) return <ModernPage>{extra.render()}</ModernPage>;
    const override = paneOverride?.(activeEntry.id as CtoSettingsSection);
    if (activeEntry.id === "general") return <GeneralPane {...props} away={override} displayName={name} />;
    if (override !== undefined) return <ModernPage>{override}</ModernPage>;
    switch (activeEntry.id) {
      case "memory":
        return <ModernPage><CtoMemoryPanel pin={pin} sessionId={sessionId} /></ModernPage>;
      case "routines":
        return (
          <ModernPage>
            <ModernSection
              group={CTO_SETTINGS_GROUP}
              anchor="cto.routines"
              title="Scheduled routines"
              hint="Ask in chat to add one"
            >
              <CtoRoutineRows sessionId={sessionId} pin={pin} variant="settings" />
            </ModernSection>
          </ModernPage>
        );
      case "instructions":
        return <InstructionsPane pin={pin} identity={identity} onIdentityChange={onIdentityChange} />;
      default:
        return null;
    }
  })();

  return (
    <div
      className="ade-scout-settings-shell"
      data-testid="cto-settings-page"
      style={{
        ["--cto-accent" as string]: accent,
        ["--scout-tint" as string]: accent,
        ["--cto-accent-line" as string]: `color-mix(in srgb, ${accent} 40%, transparent)`,
      }}
    >
      {hasProjectSidebar ? (
        <ProjectSidebarSlot active={active} overlay>{rail}</ProjectSidebarSlot>
      ) : (
        <div className="ade-scout-settings-fallback-rail">{rail}</div>
      )}
      <div ref={scrollRef} className="ade-scout-settings-scroll">
        <div className="ade-scout-settings-column">
          <header className="ade-scout-settings-header" data-ph-unmask="">
            <h1 className="ade-settings-page-title">{activeEntry.label}</h1>
            {activeEntry.description ? <p>{activeEntry.description}</p> : null}
          </header>
          {pane}
        </div>
      </div>
    </div>
  );
}
