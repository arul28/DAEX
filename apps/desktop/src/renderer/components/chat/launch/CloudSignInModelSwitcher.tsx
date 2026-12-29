import { useEffect, useMemo, useState } from "react";
import { ArrowsLeftRight } from "@phosphor-icons/react";
import { isAdeFreeModelId } from "../../../../shared/adeFreeModels";
import { getModelById } from "../../../../shared/modelRegistry";
import { extractError } from "../../../lib/format";
import { resolveChatRuntimeProvider } from "../../../lib/nativeLaunchControls";
import { isWebClientMode } from "../../../lib/webClientMode";
import { resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../../state/cloudModelCatalog";
import { askAdeFreeModelsConsentAnswer, toastFreeModelsAdsOff } from "../../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { ModelPicker } from "../../shared/ModelPicker/ModelPicker";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";

/** The model a switch asked for. `declined`: ads are off for the account, so the server started another free model. */
export type CloudSignInModelChoice = { modelId: string; label: string; declined: boolean };

/**
 * A model switch starts a chat on the waiting computer. Claude subscriptions
 * need their own CLI session, so they cannot be a destination here.
 */
export function CloudSignInModelSwitcher({
  launchId,
  currentModelId,
  cli = false,
  codexKeySaved,
  freeModelId = null,
  freeModelLabel = null,
  emphasize = false,
  disabled,
  onSwitched,
}: {
  launchId: string;
  currentModelId?: string | null;
  cli?: boolean;
  /** Whether the account has a saved DAEX Cloud OpenAI API key (enables Codex in Chat mode). */
  codexKeySaved?: boolean;
  /** Server's default free model id, used to guard legacy `/free-model` fallback so we never launch a different model than picked. */
  freeModelId?: string | null;
  /** Label of the server's default free model, used only when falling back to legacy `/free-model`. */
  freeModelLabel?: string | null;
  emphasize?: boolean;
  disabled?: boolean;
  /** The server took the switch: the caller shows it in this step's place. */
  onSwitched: (choice: CloudSignInModelChoice) => void;
}) {
  const [detectedCodexKeySaved, setDetectedCodexKeySaved] = useState(false);
  useEffect(() => {
    if (cli || codexKeySaved !== undefined) return undefined;
    let cancelled = false;
    let seq = 0;
    const read = async () => {
      const mySeq = ++seq;
      try {
        if (isWebClientMode() && window.ade?.cloudLaunches?.signIns) {
          const status = await window.ade.cloudLaunches.signIns();
          if (!cancelled && mySeq === seq) {
            setDetectedCodexKeySaved(status.signIns?.some((entry) => entry.id === "codex" && entry.saved) === true);
          }
          return;
        }
        const status = await window.ade?.cloud?.cloudSignInStatus?.();
        if (!cancelled && mySeq === seq) {
          setDetectedCodexKeySaved(status?.saved?.some((entry) => entry.id === "codex" && entry.saved) === true);
        }
      } catch {
        // Unknown stays false so we never offer an unready Chat switch to Codex.
      }
    };
    void read();
    const off = window.ade?.cloud?.onCloudSignInChanged?.(() => { void read(); });
    const onFocus = () => { void read(); };
    const onVisibility = () => {
      if (!document.hidden) void read();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      off?.();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cli, codexKeySaved]);
  const codexAllowedInChat = codexKeySaved ?? detectedCodexKeySaved;
  const { catalog, error: catalogError, retry } = useCloudModelCatalog(true);
  const availableModelIds = useMemo(() => resolveAdeCloudDraftModelIds(catalog && {
    ...catalog,
    providers: catalog.providers.filter(
      (provider) => cli || (provider.provider !== "claude" && (provider.provider !== "codex" || codexAllowedInChat)),
    ),
  }).filter((id) => !cli || !isAdeFreeModelId(id)), [catalog, cli, codexAllowedInChat]);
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
      let answer = switchCall
        ? await switchCall({ launchId, provider, modelId: trimmed })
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
    return <span role="alert" className="text-xs text-muted-fg">
      Couldn’t load models. <button type="button" className="underline" onClick={() => void retry()}>Retry</button>
    </span>;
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
        cloudCodexKeySaved={codexAllowedInChat}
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
