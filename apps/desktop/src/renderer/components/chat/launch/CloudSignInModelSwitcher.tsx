import { isPlanProvider, savedPlanRuns } from "../../../../shared/providerPlans";
import { useProviderPlans } from "../../../lib/providerPlanSwitch";
import { useMemo, useState } from "react";
import { ArrowsLeftRight } from "@phosphor-icons/react";
import { isAdeFreeModelId } from "../../../../shared/adeFreeModels";
import { getModelById } from "../../../../shared/modelRegistry";
import { extractError } from "../../../lib/format";
import { resolveChatRuntimeProvider } from "../../../lib/nativeLaunchControls";
import { useCloudKeyStatus } from "../useCloudChatRecovery";
import { accountReadStamp, isAccountReadCurrent } from "../../../state/accountScopedStorage";
import { confirmDialog } from "../../ui/dialog/confirm";
import { resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../../state/cloudModelCatalog";
import { askAdeFreeModelsConsentAnswer, toastFreeModelsAdsOff } from "../../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { ModelPicker } from "../../shared/ModelPicker/ModelPicker";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";

/** The model a switch asked for. `declined`: ads are off for the account, so the server started another free model. */
export type CloudSignInModelChoice = { modelId: string; label: string; declined: boolean };

/** Changing a waiting launch can immediately send its original prompt. */
export function CloudSignInModelSwitcher({
  launchId,
  currentModelId,
  cli = false,
  freeModelId = null,
  freeModelLabel = null,
  emphasize = false,
  disabled,
  onSwitched,
}: {
  launchId: string;
  currentModelId?: string | null;
  cli?: boolean;
  /** Server's default free model id, used to guard legacy `/free-model` fallback so we never launch a different model than picked. */
  freeModelId?: string | null;
  /** Label of the server's default free model, used only when falling back to legacy `/free-model`. */
  freeModelLabel?: string | null;
  emphasize?: boolean;
  disabled?: boolean;
  /** The server took the switch: the caller shows it in this step's place. */
  onSwitched: (choice: CloudSignInModelChoice) => void;
}) {
  const plans = useProviderPlans();
  const keys = useCloudKeyStatus(cli ? null : launchId);
  const codexAllowedInChat = plans.codex.enabled || keys.codex === "saved" || keys.codex === "manual";
  const claudeAllowedInChat = plans.claude.enabled || keys.claude === "saved" || keys.claude === "manual";
  const { catalog, error: catalogError, retry } = useCloudModelCatalog(true);
  const availableModelIds = useMemo(() => resolveAdeCloudDraftModelIds(catalog && {
    ...catalog,
    providers: catalog.providers.filter(
      (provider) => cli || ((provider.provider !== "claude" || claudeAllowedInChat) && (provider.provider !== "codex" || codexAllowedInChat)),
    ),
  }).filter((id) => !cli || !isAdeFreeModelId(id)), [catalog, cli, claudeAllowedInChat, codexAllowedInChat]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const labelForModel = (modelId: string): string => {
    for (const provider of catalog?.providers ?? []) {
      const match = provider.models.find((entry) => entry.id === modelId);
      if (match?.displayName) return match.displayName;
    }
    return getModelById(modelId)?.displayName ?? modelId;
  };

  const providerForModel = (modelId: string): string => {
    for (const provider of catalog?.providers ?? []) {
      if (provider.models.some((entry) => entry.id === modelId)) {
        return provider.provider;
      }
    }
    return resolveChatRuntimeProvider(modelId);
  };

  const handleSelectModel = async (nextModelId: string) => {
    const trimmed = nextModelId.trim();
    if (!trimmed || trimmed === currentModelId || busy || (cli && isAdeFreeModelId(trimmed))) return;
    setBusy(true);
    setError(null);
    // These routes run the model asked for, so after a no the sign-in stays as it is.
    const agreed = async (): Promise<boolean> => {
      const consent = await askAdeFreeModelsConsentAnswer();
      if (consent === "declined") toastFreeModelsAdsOff("Pick another model, or turn ads on.");
      return consent === "granted";
    };
    try {
      const switchCall = window.ade?.cloud?.launchSwitchModel;
      const freeCall = window.ade?.cloud?.launchFreeModel;
      const provider = providerForModel(trimmed);
      // With no plan connected, the saved key runs it now instead of asking for another sign-in.
      const useKey = !cli && isPlanProvider(provider) && (!plans[provider].enabled
        || (!savedPlanRuns(plans[provider]) && (keys[provider] === "saved" || keys[provider] === "manual")));
      const expectedCloudKeyVersion = useKey ? keys.versions?.[provider] : undefined;
      if (useKey) {
        if (!expectedCloudKeyVersion) {
          keys.refresh();
          setError("Check the API key again before switching.");
          return;
        }
        const stamp = accountReadStamp();
        const vendor = provider === "claude" ? "Anthropic" : "OpenAI";
        if (!await confirmDialog({
          title: `Use your ${vendor} API key?`,
          message: `This sends the waiting prompt to ${labelForModel(trimmed)}. ${vendor} bills API usage separately from your subscription.`,
          confirmLabel: "Switch and send",
        }) || !isAccountReadCurrent(stamp)) return;
      }
      let answer = switchCall
        ? await switchCall({ launchId, provider, modelId: trimmed, ...(useKey ? { credentialId: "default" as const, expectedCloudKeyVersion } : {}) })
        : null;

      // Older server fallback: only route to `/free-model` when the user picked
      // the exact server-default free model (never silently launch a different model).
      const matchesLegacyFreeDefault = Boolean(freeModelId && trimmed === freeModelId);
      if ((!answer || (!answer.ok && answer.code === "unsupported")) && matchesLegacyFreeDefault && freeCall) {
        let freeAnswer = await freeCall({ launchId, modelId: trimmed });
        if (!freeAnswer.ok && freeAnswer.code === "free_models_consent") {
          if (!(await agreed())) return;
          freeAnswer = await freeCall({ launchId, modelId: trimmed });
        }
        if (!freeAnswer.ok) {
          setError(freeAnswer.message);
          return;
        }
        onSwitched({
          modelId: trimmed,
          label: freeModelLabel?.trim() || labelForModel(trimmed),
          declined: false,
        });
        return;
      }

      if (!answer) {
        throw new Error("This app can't switch models mid-launch yet. Update it and try again.");
      }

      if (!answer.ok && answer.code === "free_models_consent" && isAdeFreeModelId(trimmed)) {
        if (!(await agreed())) return;
        answer = await switchCall!({ launchId, provider, modelId: trimmed });
      }

      if (!answer.ok) {
        if (useKey) keys.refresh();
        setError(answer.message);
        return;
      }

      onSwitched({ modelId: trimmed, label: labelForModel(trimmed), declined: false });
    } catch (cause) {
      setError(extractError(cause));
    } finally {
      setBusy(false);
    }
  };

  const catalogReady = catalog != null && availableModelIds.length > 0;
  if (catalogError && !catalogReady) {
    return (
      <Banner
        layout="inline"
        model={{
          id: "cloud-sign-in-model-catalog-error",
          tone: "error",
          title: "Couldn’t load models.",
          actions: [{ label: "Retry", onClick: () => void retry() }],
          report: { surface: "cloud_sign_in_model_switcher", code: "cloud_model_catalog_load_failed" },
        }}
      />
    );
  }
  const triggerDisabled = Boolean(disabled) || busy || !catalogReady;

  return (
    <div className="inline-flex flex-col items-start gap-1.5" data-testid="cloud-sign-in-model-switcher">
      <ModelPicker
        value={currentModelId ?? ""}
        emptyLabel="Switch model"
        modelsFromAccount={true}
        availableModelIds={availableModelIds}
        constrainToAvailableModelIds={true}
        skipRuntimeCatalogFilter={true}
        offersAdeFreeModels={!cli}
        allowCliOnlyModels={cli}
        compact={true}
        disabled={triggerDisabled}
        onChange={(nextModelId) => { void handleSelectModel(nextModelId); }}
        trigger={(
          <button
            type="button"
            className={cn(
              "kit-btn inline-flex items-center gap-1.5",
              emphasize && "kit-btn-primary",
            )}
            data-size="sm"
            data-testid="cloud-sign-in-switch-model-btn"
            disabled={triggerDisabled}
          >
            <ArrowsLeftRight size={13} aria-hidden />
            <span>{busy ? "Switching model…" : "Switch model"}</span>
          </button>
        )}
      />
      {error ? (
        <Banner
          layout="inline"
          model={{
            id: `cloud-sign-in-switch-model-error-${launchId}`,
            tone: "error",
            report: false,
            title: error,
          }}
        />
      ) : null}
    </div>
  );
}
