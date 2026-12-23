import { useCallback, useEffect, useMemo, useState } from "react";
import { isFreeModelId } from "../../../shared/freeModels";
import { harnessEffortTiers } from "../../../shared/harnessPresets";
import type { AgentChatLaunchDefaults } from "../../../shared/types";
import { useFastModeEnabled } from "../../lib/fastModePolicy";
import { defaultNativeControls } from "../../lib/nativeLaunchControls";
import { useRootAppStore } from "../../state/appStore";
import { defaultCloudModel, resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { readAccountLaunchDefaults } from "../chat/accountLaunchDefaults";
import { reasoningModelIdForLaunchTarget, resolveHarnessLaunchTarget } from "../settings/harnesses/harnessLaunchTarget";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import { resolveDisplayedReasoningEffort } from "../shared/ModelPicker/ReasoningEffortPicker";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import type { familiesFromStatus } from "../shared/ModelPicker/useProviderAuthStatus";
import { useReasoningByFamily } from "../shared/ModelPicker/useReasoningByFamily";
import type { SessionLaunchModelConfig } from "../shared/SessionLaunchModelControls";

/**
 * The model, the thinking level and the permissions an Upstream chat starts
 * on. The model is the account's last one, when DAEX Cloud can run it; the
 * permissions start at full access, because the computer holds only this work.
 * DAEX Free Models are left out: the page gives a person's own plan.
 */
export function useUpstreamLaunchSetup() {
  const { catalog, error: catalogError, retry: retryCatalog } = useCloudModelCatalog(true);
  const models = useMemo(() => resolveAdeCloudDraftModelIds(catalog).filter((id) => !isFreeModelId(id)), [catalog]);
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
  const modelId = picked.modelId
    ?? [defaults?.modelId, ...recents].find((id): id is string => Boolean(id && models.includes(id)))
    ?? (fallback && models.includes(fallback) ? fallback : models[0] ?? "");
  const presetId = picked.presetId ?? null;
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
  const fastMode = fastAllowed && Boolean(picked.fastMode);

  const onChange = useCallback((patch: Partial<SessionLaunchModelConfig>) => {
    if (patch.nativeControls) setNativeControls(patch.nativeControls);
    if ("reasoningEffort" in patch) setEffort({ modelId, value: patch.reasoningEffort ?? null });
    if ("modelId" in patch || "fastMode" in patch) setPicked((current) => ({ ...current, ...patch }));
  }, [modelId]);

  const providerAuthStatus = useMemo(() => {
    const auth: ReturnType<typeof familiesFromStatus> = {};
    for (const id of models) {
      const model = resolveScopedModelDescriptor(id, DEFAULT_RUNTIME_CATALOG_SCOPE);
      if (model) auth[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
    }
    return auth;
  }, [models]);
  const pickerProps = useMemo(() => ({
    availableModelIds: models,
    constrainToAvailableModelIds: true,
    skipRuntimeCatalogFilter: true,
    openCodeAssumed: true,
    providerAuthStatus,
    emptyLabel: catalog ? "Select model" : catalogError ? "No models" : "Loading models…",
  }), [catalog, catalogError, models, providerAuthStatus]);

  const config: SessionLaunchModelConfig = { modelId, presetId, reasoningEffort, fastMode, nativeControls, sessionType: "chat" };
  return { config, onChange, pickerProps, recordRecent, modelsFailed: !catalog && catalogError ? retryCatalog : null };
}
