import { useMemo, useState, type ReactNode } from "react";
import { ArrowsLeftRight, Plus } from "@phosphor-icons/react";
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloud/binding";
import {
  ADE_FREE_DEFAULT_MODEL_IDS,
  ADE_FREE_MODELS,
  adeFreeModelById,
  adeFreeNextReset,
  adeFreeResetTime,
  adeFreeUsageNow,
  computerRunsAdeFreeModel,
  type AdeFreeModel,
} from "../../../shared/adeFreeModels";
import { daexFreeModelSkipsBar } from "../../../shared/freeModels";
import { BRAND } from "../../../shared/brand";
import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import type { ProviderFamily } from "../../../shared/modelRegistry";
import type { AgentChatEvent } from "../../../shared/types";
import { navigateToAppTarget } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { useRemoteTargetVersion } from "../../state/projectMachines";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import type { ModelPickerOpenTarget } from "../shared/ModelPicker/ModelPickerRail";
import { ProviderLogo } from "../shared/ProviderLogos";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { FREE_MODELS_ADS_OFF_TITLE } from "./adeFreeModelsRefusal";
import { classifyFreeModelFailure } from "./freeModelFailure";
import { freeModelFailureMark } from "./freeModelFailureMark";
import { TurnFailureCard, type TurnFailureAction } from "./TurnFailureCard";

const OWN_PROVIDERS: ReadonlyArray<{
  id: "claude" | "codex" | "antigravity" | "copilot";
  label: string;
  logoFamily: string;
  rail: ProviderFamily;
  desktopEntryId: string;
}> = [
  { id: "claude", label: "Claude", logoFamily: "claude", rail: "anthropic", desktopEntryId: "agents.provider.claude" },
  { id: "codex", label: "Codex", logoFamily: "codex", rail: "openai", desktopEntryId: "agents.provider.codex" },
  { id: "antigravity", label: "Antigravity", logoFamily: "antigravity", rail: "antigravity", desktopEntryId: "agents.providers" },
  { id: "copilot", label: "Copilot", logoFamily: "github-copilot", rail: "github-copilot", desktopEntryId: "agents.providers" },
];

function orderedNoBarModels(noBarModelIds: readonly string[] | undefined): AdeFreeModel[] {
  if (!noBarModelIds?.length) return [];
  const allowed = new Set(noBarModelIds);
  const picked: AdeFreeModel[] = [];
  const seen = new Set<string>();
  for (const id of ADE_FREE_DEFAULT_MODEL_IDS) {
    if (!allowed.has(id)) continue;
    const model = adeFreeModelById(id);
    if (model && !seen.has(model.id)) {
      seen.add(model.id);
      picked.push(model);
    }
  }
  for (const model of ADE_FREE_MODELS) {
    if (allowed.has(model.id) && !seen.has(model.id)) {
      seen.add(model.id);
      picked.push(model);
    }
  }
  return picked;
}

function pickAvailableFreePlanModel(offeredIds: readonly string[] | undefined): AdeFreeModel | null {
  if (!offeredIds?.length) return null;
  const offered = new Set(offeredIds);
  for (const id of ADE_FREE_DEFAULT_MODEL_IDS) {
    if (!offered.has(id)) continue;
    const model = adeFreeModelById(id);
    if (model && !model.paidOnly) return model;
  }
  for (const model of ADE_FREE_MODELS) {
    if (!model.paidOnly && offered.has(model.id)) return model;
  }
  return null;
}

/**
 * The card when a free model fails (especially on a person's first turn): what
 * happened in plain words, one click to another free model, and jumping to a
 * provider or the model picker in the strip under it.
 */
export function FreeModelFailureRecovery({
  onRunRoutine,
  event,
  presentation,
  modelLabel,
  mark,
  daexDayUsed = false,
  planRequired = false,
  stillOnAdeFreeModel,
  onTurnAdsOn,
  docked = false,
  resetAtMs,
  repeatCount = 1,
  disabled,
  onTryAnotherFreeModel,
  onSelectFreeModel,
  onOpenModelPicker,
  onRetry,
}: {
  onRunRoutine?: (scheduleId: string) => Promise<string | null>;
  /** The failed turn; none for a send that stopped before one (`FreeModelsAdsOffCard`). */
  event?: Extract<AgentChatEvent, { type: "error" }>;
  presentation: ChatErrorPresentation;
  modelLabel?: string | null;
  /** The model's own mark, or DAEX Free Models' when their day is used. */
  mark: ReactNode;
  /** The account's day of DAEX Free Models is used: `presentation` says so, with the time they reset. */
  daexDayUsed?: boolean;
  /** A Free account attempted to run a paid-plan DAEX Free Model (`free_models_plan_required`). */
  planRequired?: boolean;
  /** True while the composer is still on a DAEX Free Model (for restoring Retry once the person switches away). */
  stillOnAdeFreeModel?: boolean;
  /**
   * Set when ads are off for the account, which is why nothing ran
   * (`presentation` says so): the first step turns them on and sends the
   * message. Resolves to an error message when it could not.
   */
  onTurnAdsOn?: () => Promise<string | null>;
  /** Above the prompt box, right beside its model picker: no strip of providers. */
  docked?: boolean;
  /** Optional reset timestamp for `daexDayUsed` copy when `freeModels.usage` isn't loaded yet. */
  resetAtMs?: number;
  repeatCount?: number;
  disabled: boolean;
  onTryAnotherFreeModel?: () => void;
  onSelectFreeModel?: (modelId: string) => void;
  onOpenModelPicker?: (target: ModelPickerOpenTarget) => void;
  onRetry?: () => Promise<string | null>;
}) {
  const [modelSwitched, setModelSwitched] = useState(false);
  const adsOff = onTurnAdsOn != null;
  const routineId = !adsOff && typeof event?.errorInfo === "object" ? event.errorInfo?.scheduledRoutineId : undefined;
  const scope = useChatRuntimeScope();
  const freeModels = useCloudAccount(daexDayUsed || planRequired)?.freeModels ?? null;
  const pickBinding = scope?.binding ?? scope?.homeBinding ?? null;
  const remoteTargetId = (daexDayUsed || planRequired) && pickBinding?.kind === "remote" ? pickBinding.targetId : null;
  const remoteComputerVersion = useRemoteTargetVersion(remoteTargetId);
  const eligibleModelIds = useMemo(() => {
    if (!freeModels?.available || freeModels.consent !== "granted") return [];
    return freeModels.modelIds.filter((id) => computerRunsAdeFreeModel(id, remoteComputerVersion));
  }, [freeModels?.available, freeModels?.consent, freeModels?.modelIds, remoteComputerVersion]);
  const noBarModels = useMemo(() => {
    if (!daexDayUsed || !eligibleModelIds.length || !freeModels?.noBarModelIds?.length) return [];
    const allowed = new Set(eligibleModelIds);
    return orderedNoBarModels(freeModels.noBarModelIds.filter((id) => allowed.has(id)));
  }, [daexDayUsed, eligibleModelIds, freeModels?.noBarModelIds]);
  const freePlanFallback = useMemo(() => {
    if (!planRequired || !freeModels) return null;
    const barEmpty = Boolean(freeModels.usage && adeFreeUsageNow(freeModels.usage, Date.now()).leftPercent === 0);
    const candidates = barEmpty
      ? eligibleModelIds.filter((id) => daexFreeModelSkipsBar(id, freeModels))
      : eligibleModelIds;
    return pickAvailableFreePlanModel(candidates);
  }, [planRequired, freeModels, eligibleModelIds]);

  const info = useMemo(() => {
    if (planRequired) {
      return {
        headline: `Included with ${BRAND.NAME} Plus`,
        summary: `This free model is included with ${BRAND.NAME} Plus (with 2× the daily allowance). Upgrade to unlock it, or switch to an available ${BRAND.NAME} Free Model right now.`,
      };
    }
    if (daexDayUsed && noBarModels.length > 0) {
      const resetTime = adeFreeResetTime(freeModels?.usage?.resetsAt ?? adeFreeNextReset(resetAtMs ?? Date.now()));
      return {
        headline: "Daily free limit reached",
        summary: `Resets at ${resetTime}. Keep coding right now with DeepSeek or GLM:`,
      };
    }
    if (daexDayUsed || adsOff || !event) {
      return { headline: presentation.title, summary: presentation.body };
    }
    return classifyFreeModelFailure(event, modelLabel);
  }, [planRequired, adsOff, daexDayUsed, noBarModels.length, freeModels?.usage?.resetsAt, resetAtMs, presentation.title, presentation.body, event, modelLabel]);

  const actions = useMemo<TurnFailureAction[]>(() => {
    // The automatic free-model shortcut may pick a model that cannot run unattended.
    if (routineId) {
      return onOpenModelPicker ? [{
        label: "Change model",
        testId: "free-model-change-model",
        disabled,
        onClick: () => onOpenModelPicker({ kind: "smart" }),
      }] : [];
    }
    if (onTurnAdsOn) {
      return [
        { label: "Turn ads on", testId: "free-model-turn-ads-on", disabled, run: onTurnAdsOn },
        ...(onTryAnotherFreeModel ? [{
          label: "Use OpenCode Zen",
          icon: <ProviderLogo family="opencode" size={14} />,
          testId: "free-model-use-zen",
          disabled,
          onClick: onTryAnotherFreeModel,
        }] : []),
        ...(docked && onOpenModelPicker ? [{
          label: "Other models",
          testId: "free-model-change-model",
          disabled,
          onClick: () => onOpenModelPicker({ kind: "smart" as const }),
        }] : []),
      ];
    }
    if (planRequired) {
      const list: TurnFailureAction[] = [{
        label: "Upgrade to Plus",
        testId: "free-model-upgrade-plus",
        disabled,
        onClick: openCloudPlanSettings,
      }];
      if (freePlanFallback && onSelectFreeModel) {
        list.push({
          label: `Switch to ${freePlanFallback.displayName}`,
          icon: <ProviderLogo family={freePlanFallback.maker} size={14} />,
          testId: `free-model-switch-${freePlanFallback.alias}`,
          disabled,
          onClick: () => onSelectFreeModel(freePlanFallback.id),
        });
      } else if (onTryAnotherFreeModel) {
        list.push({
          label: `Switch to a ${BRAND.NAME} Free Model`,
          testId: "free-model-try-another",
          disabled,
          onClick: onTryAnotherFreeModel,
        });
      }
      return list;
    }
    if (daexDayUsed && noBarModels.length > 0 && onSelectFreeModel) {
      return noBarModels.map((model) => ({
        label: model.displayName,
        icon: <ProviderLogo family={model.maker} size={14} />,
        testId: `free-model-switch-${model.alias}`,
        disabled,
        onClick: () => onSelectFreeModel(model.id),
      }));
    }
    if ("kind" in info && info.kind === "request_too_large") {
      return onOpenModelPicker ? [{
        label: "Switch model",
        testId: "free-model-change-model",
        disabled,
        onClick: () => {
          setModelSwitched(true);
          onOpenModelPicker({ kind: "smart" });
        },
      }] : [];
    }
    return onTryAnotherFreeModel ? [{
      label: "Try another free model",
      testId: "free-model-try-another",
      disabled,
      onClick: () => {
        setModelSwitched(true);
        onTryAnotherFreeModel();
      },
    }] : [];
  }, [routineId, onOpenModelPicker, onTurnAdsOn, docked, planRequired, daexDayUsed, noBarModels, freePlanFallback, disabled, info, onSelectFreeModel, onTryAnotherFreeModel]);

  const openProvidersSettings = (desktopEntryId = "agents.providers") => {
    const binding = scope?.homeBinding ?? scope?.binding ?? null;
    const machineId = machineIdForBinding(binding);
    if (isWebClientMode()) {
      // Desktop provider pages (`agents.providers` / `agents.provider.*`) are `web: "hidden"`.
      // On Web, route connected computers to `agents.accounts`, and cloud-only sessions to `integrations.ade-cloud-sign-ins`.
      const hasOwnMachine = Boolean(machineId && machineId !== ADE_CLOUD_MACHINE_ID);
      const entryId = hasOwnMachine ? "agents.accounts" : "integrations.ade-cloud-sign-ins";
      navigateToAppTarget({
        kind: "settings",
        entryId,
        ...(entryId === "agents.accounts" ? { machineId } : {}),
      });
      return;
    }
    navigateToAppTarget({
      kind: "settings",
      entryId: desktopEntryId,
      machineId,
    });
  };

  const handleProviderClick = (provider: (typeof OWN_PROVIDERS)[number]) => {
    setModelSwitched(true);
    if (onOpenModelPicker) {
      onOpenModelPicker({ kind: "provider", rail: provider.rail });
      return;
    }
    openProvidersSettings(provider.desktopEntryId);
  };

  const hideRetry = "kind" in info && (
    (info.kind === "request_too_large" && stillOnAdeFreeModel !== false && !modelSwitched)
    || (info.kind === "context_too_long" && !modelSwitched)
  );

  return (
    <TurnFailureCard
      testId="free-model-failure-recovery"
      presentation={presentation}
      title={info.headline}
      body={routineId
        ? "To try sooner, change the model and choose Run now. Otherwise, the routine retries automatically."
        : info.summary}
      detailsIncludeTitle={!daexDayUsed && !planRequired && !adsOff}
      mark={mark}
      repeatCount={repeatCount}
      disabled={disabled}
      actions={actions}
      retryLabel={routineId ? "Run now" : undefined}
      onRetry={hideRetry ? undefined : routineId ? (onRunRoutine ? () => onRunRoutine(routineId) : undefined) : onRetry}
      retryTestId="free-model-retry"
      footer={docked ? undefined : (
        <>
          <span className="ade-tfc-foot-label">Or use your own</span>
          {OWN_PROVIDERS.map((provider) => (
            <button
              key={provider.id}
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              data-testid={`free-model-signin-${provider.id}`}
              disabled={Boolean(onOpenModelPicker && disabled)}
              title={`Choose a ${provider.label} model`}
              aria-label={`Choose a ${provider.label} model`}
              onClick={() => handleProviderClick(provider)}
            >
              <ProviderLogo family={provider.logoFamily} size={14} />
              {provider.label}
            </button>
          ))}
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
            data-size="sm"
            data-testid="free-model-signin-more"
            title="More providers in Settings"
            aria-label="More providers in Settings"
            onClick={() => openProvidersSettings("agents.providers")}
          >
            <Plus size={12} weight="bold" aria-hidden />
            More
          </button>
          {!routineId && onOpenModelPicker ? (
            <button
              type="button"
              className="kit-btn ml-auto"
              data-size="sm"
              data-testid="free-model-change-model"
              disabled={disabled}
              title="Open model picker"
              onClick={() => onOpenModelPicker({ kind: "smart" })}
            >
              <ArrowsLeftRight size={12} weight="bold" aria-hidden />
              Change model
            </button>
          ) : null}
        </>
      )}
    />
  );
}

/**
 * The same card above the prompt box, for a send that stopped because ads are
 * off (no turn ran, so the thread has no row for it). The message stays in the
 * box. The pane drops it once ads are on, whichever screen turned them on.
 */
export function FreeModelsAdsOffCard({
  modelId,
  disabled,
  onTurnAdsOn,
  onUseZen,
  onOpenModelPicker,
}: {
  modelId: string;
  disabled: boolean;
  onTurnAdsOn: () => Promise<string | null>;
  onUseZen: () => void;
  onOpenModelPicker: (target: ModelPickerOpenTarget) => void;
}) {
  return (
    <FreeModelFailureRecovery
      docked
      presentation={{
        title: FREE_MODELS_ADS_OFF_TITLE,
        body: `Your message wasn't sent. ${BRAND.NAME} Free Models need ads.`,
      }}
      mark={freeModelFailureMark("consent", modelId)}
      disabled={disabled}
      onTurnAdsOn={onTurnAdsOn}
      onTryAnotherFreeModel={onUseZen}
      onOpenModelPicker={onOpenModelPicker}
    />
  );
}
