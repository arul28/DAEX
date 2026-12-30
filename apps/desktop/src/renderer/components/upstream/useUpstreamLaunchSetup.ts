import { useCallback, useEffect, useMemo, useState } from "react";
import { isFreeModel, isFreeModelId } from "../../../shared/freeModels";
import { harnessEffortTiers } from "../../../shared/harnessPresets";
import { decodeOpenCodeRegistryId } from "../../../shared/modelRegistry";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import type { AgentChatLaunchDefaults } from "../../../shared/types";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import { defaultNativeControls } from "../../lib/nativeLaunchControls";
import { useRootAppStore } from "../../state/appStore";
import { defaultCloudModel, resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { readAccountLaunchDefaults } from "../chat/accountLaunchDefaults";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { descriptorsFromAgentChatModelCatalog, resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import { resolveDisplayedReasoningEffort } from "../shared/ModelPicker/ReasoningEffortPicker";
import { DEFAULT_RUNTIME_CATALOG_SCOPE, getSharedRuntimeCatalog } from "../shared/ModelPicker/runtimeCatalogCache";
import { useRuntimeCatalogVersion } from "../shared/ModelPicker/useRuntimeCatalogVersion";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import type { familiesFromStatus } from "../shared/ModelPicker/useProviderAuthStatus";
import { useReasoningByFamily } from "../shared/ModelPicker/useReasoningByFamily";
import { useSessionLaunchConnections, type SessionLaunchModelConfig } from "../shared/SessionLaunchModelControls";

/**
 * The model, the thinking level and the permissions an Upstream chat starts
 * on. The model is the account's last one, when DAEX Cloud can run it; the
 * permissions start at full access, because the computer holds only this work.
 * DAEX Free Models are left out: the page gives a person's own plan.
 */
export function useUpstreamLaunchSetup() {
  const { catalog, error: catalogError, retry: retryCatalog } = useCloudModelCatalog(true);
  const runtimeCatalogVersion = useRuntimeCatalogVersion(DEFAULT_RUNTIME_CATALOG_SCOPE);
  const models = useMemo(() => {
    const cloudIds = resolveAdeCloudDraftModelIds(catalog).filter((id) => !isFreeModelId(id));
    // Include non-free OpenCode models from the desktop runtime catalog ONLY for
    // OpenCode providers whose sign-ins actually carry to DAEX Cloud (OpenCode Go,
    // paid OpenCode Zen via opencode.ai, and OpenRouter via account sign-in).
    // Desktop-only providers (Ollama, LM Studio, local endpoints, or Anthropic/OpenAI
    // inside OpenCode) never leak into DAEX Cloud launches.
    const runtimeCatalog = getSharedRuntimeCatalog(DEFAULT_RUNTIME_CATALOG_SCOPE);
    const localOpenCodeIds = runtimeCatalog
      ? descriptorsFromAgentChatModelCatalog(runtimeCatalog, undefined, DEFAULT_RUNTIME_CATALOG_SCOPE).models
          .filter((model) => {
            if (model.providerRoute !== "opencode" || model.deprecated || isFreeModel(model)) return false;
            const decoded = decodeOpenCodeRegistryId(model.id);
            const providerId = decoded?.openCodeProviderId.toLowerCase();
            return Boolean(providerId && (isOpenCodeHouseProvider(providerId) || providerId === "openrouter"));
          })
          .map((model) => model.id)
      : [];
    return [...new Set([...cloudIds, ...localOpenCodeIds])];
    // `runtimeCatalogVersion` invalidates `getSharedRuntimeCatalog` reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, runtimeCatalogVersion]);
  const { recents, recordRecent } = useModelRecents();
  const { getReasoningForFamily } = useReasoningByFamily();
  const harnessPresets = useRootAppStore((state) => state.harnessPresets);
  const fastAllowed = useFastModeEnabled();
  const [defaults, setDefaults] = useState<AgentChatLaunchDefaults | null>(null);
  const [picked, setPicked] = useState<Partial<SessionLaunchModelConfig>>({});
  // The effort belongs to the model it was picked for.
  const [effort, setEffort] = useState<{ modelId: string; value: string | null } | null>(null);
  const [nativeControls, setNativeControls] = useState(defaultNativeControls);

  useEffect(() => {
    let cancelled = false;
    void readAccountLaunchDefaults().then((value) => {
      if (!cancelled && value) setDefaults(value);
    }, () => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const fallback = defaultCloudModel(catalog)?.modelId;
  const baseModelId = picked.modelId
    ?? [defaults?.modelId, ...recents].find((id): id is string => Boolean(id && models.includes(id)))
    ?? (fallback && models.includes(fallback) ? fallback : models[0] ?? "");
  const selection = useSessionLaunchConnections({ pin: null, cloud: true });
  const launch = selection({
    modelId: baseModelId, presetId: picked.presetId ?? null, payer: picked.payer, nativeControls,
    fastMode: fastAllowed && Boolean(picked.fastMode), reasoningEffort: null, sessionType: "chat",
  });
  const { modelId, presetId } = launch.config;
  const preset = useMemo(
    () => resolveHarnessLaunchTarget(presetId, harnessPresets, DEFAULT_RUNTIME_CATALOG_SCOPE),
    [harnessPresets, presetId],
  );
  const reasoningDescriptor = resolveScopedModelDescriptor(preset ? reasoningModelIdForLaunchTarget(preset) : modelId, DEFAULT_RUNTIME_CATALOG_SCOPE);
  const reasoningEffort = resolveDisplayedReasoningEffort({
    tiers: harnessEffortTiers(preset?.harness, preset?.reasoningTiers?.length ? preset.reasoningTiers : reasoningDescriptor?.reasoningTiers ?? []) ?? [],
    explicitEffort: effort?.modelId === modelId ? effort.value : defaults?.modelId === modelId ? defaults.reasoningEffort : null,
    rememberedForFamily: reasoningDescriptor ? getReasoningForFamily(reasoningDescriptor.family) ?? null : null,
    modelDefault: reasoningDescriptor?.defaultReasoningEffort ?? null,
  });

  const onChange = useCallback((patch: Partial<SessionLaunchModelConfig>) => {
    if (patch.nativeControls) setNativeControls(patch.nativeControls);
    if ("reasoningEffort" in patch) setEffort({ modelId, value: patch.reasoningEffort ?? null });
    if ("modelId" in patch || "fastMode" in patch) setPicked((current) => ({ ...current, ...patch }));
  }, [modelId]);

  const providerAuthStatus = useMemo(() => {
    const auth: ReturnType<typeof familiesFromStatus> = {};
    for (const id of models) {
      const model = resolveScopedModelDescriptor(id, DEFAULT_RUNTIME_CATALOG_SCOPE);
      if (!model) continue;
      const family = model.providerRoute === "opencode"
        ? "opencode"
        : isPiRoutedModel(model)
          ? "pi"
          : model.family;
      auth[family] = "ok";
    }
    return auth;
  }, [models]);
  const pickerProps = useMemo(() => ({
    availableModelIds: models,
    constrainToAvailableModelIds: true,
    skipRuntimeCatalogFilter: true,
    modelsFromAccount: true,
    providerAuthStatus,
    emptyLabel: catalog ? "Select model" : catalogError ? "No models" : "Loading models…",
  }), [catalog, catalogError, models, providerAuthStatus]);

  const config: SessionLaunchModelConfig = { ...launch.config, reasoningEffort };
  return { ...launch, config, onChange, pickerProps, recordRecent, modelsFailed: !catalog && catalogError ? retryCatalog : null };
}
