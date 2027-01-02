import React, { useMemo } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { resolveChatProviderForDescriptor, type ModelDescriptor, type ProviderFamily } from "../../../shared/modelRegistry";
import { nativeKeyedProviderOf } from "../../../shared/backgroundModel";
import { ScoutKeyChoice, type SignInHome } from "../shared/HomeApiKey";
import { keepBotApiKey } from "../../../shared/botRegistry";
import { botMayRunOnProvider } from "../../../shared/botBrain";
import { ModernRow, ModernRows } from "../settings/primitives";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { resolveScopedModelDescriptor } from "../shared/ModelPicker/modelCatalog";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { DEFAULT_RUNTIME_CATALOG_SCOPE } from "../shared/ModelPicker/runtimeCatalogCache";
import { resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { ctoUnsupportedProviderReason, useCtoModelOptions } from "../cto/useCtoModelOptions";

/** Whether a scout can run on this model (a new message joins the running turn). */
export function botRunsOnModel(descriptor: ModelDescriptor): boolean {
  return botMayRunOnProvider(resolveChatProviderForDescriptor(descriptor).provider);
}

/** The families with a model in the list: the home's sign-ins, as the picker reads them. */
function authStatusOf(
  ids: readonly string[],
  catalogScopeKey: string = DEFAULT_RUNTIME_CATALOG_SCOPE,
  preferAccount = false,
): Partial<Record<ProviderFamily, "ok">> {
  const status: Partial<Record<ProviderFamily, "ok">> = {};
  for (const id of ids) {
    const descriptor = resolveScopedModelDescriptor(id, catalogScopeKey, preferAccount);
    if (descriptor) status[isPiRoutedModel(descriptor) ? "pi" : descriptor.family] = "ok";
  }
  return status;
}

/**
 * The models a scout could run on where it is about to live, before it (or
 * its computer) exists: one of the person's computers by its machine pin
 * (`machineScopePin`: that computer's sign-ins, never this window's tab), or
 * DAEX Cloud from the account server's list (`GET /cloud/models`, the same on
 * every client), which needs no computer.
 */
export function useBotHomeModelOptions(where: { kind: "cloud" } | { kind: "machine"; pin: OpenProjectBinding } | null): {
  availableModelIds: string[];
  loadingModels: boolean;
  /** The computer didn't answer (an older DAEX there): the list is DAEX Cloud's, not its own sign-ins. */
  machineUnread: boolean;
} {
  const machine = useCtoModelOptions(where?.kind === "machine" ? where.pin : null);
  // A computer that can't answer the machine read gets the account's list instead of none.
  const machineUnread = where?.kind === "machine" && machine.readFailed;
  const cloud = where?.kind === "cloud" || machineUnread;
  const cloudCatalog = useCloudModelCatalog(cloud);
  const cloudIds = useMemo(() => {
    const ids = resolveAdeCloudDraftModelIds(cloudCatalog.catalog);
    return ids.filter((id) => {
      const descriptor = resolveScopedModelDescriptor(id, DEFAULT_RUNTIME_CATALOG_SCOPE, true);
      return descriptor ? botRunsOnModel(descriptor) : false;
    });
  }, [cloudCatalog.catalog]);
  if (!where) return { availableModelIds: [], loadingModels: false, machineUnread: false };
  return cloud
    ? { availableModelIds: cloudIds, loadingModels: cloudCatalog.loading || (!cloudCatalog.catalog && !cloudCatalog.error), machineUnread }
    : { availableModelIds: machine.availableModelIds, loadingModels: machine.loadingModels, machineUnread: false };
}

type BotModelChoiceProps = {
  modelId: string;
  reasoningEffort: string | null;
  signInHome: SignInHome | null;
  useApiKey?: boolean;
  availableModelIds: string[];
  /** Its home is on DAEX Cloud: the list is the account's, and no computer is asked. */
  modelsFromAccount?: boolean;
  catalogScopeKey?: string;
  disabled?: boolean;
  /** The saved model's own choices (level, key), which need no model list: a resting Scout can change them before the catalog loads. */
  savedDisabled?: boolean;
  emptyLabel?: string;
  onChange: (modelId: string, reasoningEffort: string | null, useApiKey: boolean) => void;
};

function BotModelPicker({
  modelId,
  reasoningEffort,
  useApiKey = false,
  availableModelIds,
  modelsFromAccount = false,
  catalogScopeKey,
  disabled = false,
  emptyLabel = "Its home picks",
  onChange,
}: BotModelChoiceProps) {
  const providerAuthStatus = useMemo(
    () => authStatusOf(availableModelIds, catalogScopeKey, modelsFromAccount),
    [availableModelIds, catalogScopeKey, modelsFromAccount],
  );
  return (
    <ModelPicker
      value={modelId}
      emptyLabel={emptyLabel}
      availableModelIds={availableModelIds}
      filter={botRunsOnModel}
      unsupportedProviderReason={ctoUnsupportedProviderReason}
      disabled={disabled}
      // The list is the home's, never this window's tab machine.
      runtimePin={null}
      providerAuthStatus={providerAuthStatus}
      providerRuntimeMissing={{}}
      {...(catalogScopeKey ? { catalogScopeKey } : {})}
      constrainToAvailableModelIds
      skipRuntimeCatalogFilter
      modelsFromAccount={modelsFromAccount}
      onChange={(next) => onChange(next, reasoningEffort, keepBotApiKey({ modelId, useApiKey: useApiKey ? true : undefined }, next))}
    />
  );
}

function BotEffortPicker({ modelId, useApiKey = false, reasoningEffort, modelsFromAccount = false, catalogScopeKey, disabled = false, onChange }: BotModelChoiceProps) {
  return (
    <ReasoningEffortPicker
      modelId={modelId}
      reasoningEffort={reasoningEffort}
      {...(catalogScopeKey ? { catalogScopeKey } : {})}
      preferAccount={modelsFromAccount}
      disabled={disabled}
      onChange={(effort) => onChange(modelId, effort, useApiKey)}
    />
  );
}

/**
 * A new scout's main model, reasoning and API key on one line, from the
 * models its home can run (the new-scout sheets). The pick is the registry's
 * `brain` row, which the home reads when it next starts the scout's chat.
 */
export function BotBrainPicker(props: BotModelChoiceProps) {
  const { modelId, reasoningEffort, signInHome, useApiKey = false, disabled = false, savedDisabled = disabled, onChange } = props;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <BotModelPicker {...props} />
      {modelId ? <BotEffortPicker {...props} /> : null}
      {signInHome === "cloud" || useApiKey ? (
        <ScoutKeyChoice
          modelId={modelId}
          home={signInHome}
          selected={useApiKey}
          disabled={savedDisabled}
          onChange={(useKey) => onChange(modelId, reasoningEffort, useKey)}
        />
      ) : null}
    </span>
  );
}

/**
 * The same choice as Settings rows (Settings › General while the scout's home
 * is not live: a DAEX Cloud computer that rests or is not made yet). Every
 * pick is the registry's `brain` row; no computer is asked or woken.
 */
export function BotModelRows({ hint, ...props }: BotModelChoiceProps & { hint: React.ReactNode }) {
  const { modelId, reasoningEffort, signInHome, useApiKey = false, disabled = false, savedDisabled = disabled, onChange } = props;
  return (
    <ModernRows>
      <ModernRow title="Main model" hint={hint} control={<BotModelPicker {...props} />} />
      {/* A model with no levels draws no picker, and the row hides itself: scoutSettings.css. */}
      {modelId ? <ModernRow title="Reasoning" control={<BotEffortPicker {...props} disabled={savedDisabled} />} /> : null}
      {nativeKeyedProviderOf(modelId) && (signInHome === "cloud" || useApiKey) ? (
        <ModernRow
          title="Sign-in"
          control={(
            <ScoutKeyChoice
              compact
              modelId={modelId}
              home={signInHome}
              selected={useApiKey}
              disabled={savedDisabled}
              onChange={(useKey) => onChange(modelId, reasoningEffort, useKey)}
            />
          )}
        />
      ) : null}
    </ModernRows>
  );
}
