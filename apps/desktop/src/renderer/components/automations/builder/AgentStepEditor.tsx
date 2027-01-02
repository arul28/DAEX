import { useId, useMemo, useRef, useState } from "react";
import { CaretDown, Timer } from "@phosphor-icons/react";
import { defaultBackgroundModelId, nativeKeyedProviderOf } from "../../../../shared/backgroundModel";
import type { ModelConfig, OpenProjectBinding, ThinkingLevel } from "../../../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../shared/types/apiCredentials";
import { useAccountScope } from "../../../state/accountScopedStorage";
import { resolveAdeCloudDraftModelIds, useCloudModelCatalog } from "../../../state/cloudModelCatalog";
import { isCloudChatPin } from "../../../state/cloudSavedChats";
import { useAppStore } from "../../../state/appStore";
import { AutomationKeyLine, HomeKeySheet, type NativeKeyProvider } from "../../shared/HomeApiKey";
import { ModelPicker, type ModelPickerOpenTarget } from "../../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../../shared/ModelPicker/ReasoningEffortPicker";
import { labelCls } from "../designTokens";
import { permissionControlsForModel } from "../permissionControls";
import { RulePermissionPicker } from "../RulePermissionPicker";
import { cn } from "../../ui/cn";
import { AUTOMATION_AGENT_LIMIT_MAX_MIN } from "../../../../shared/automationLimits";
import type { WorkflowStep } from "./draftBridge";
import { MinutesInput } from "./MinutesInput";
import { VariableInput, VariableTextarea } from "./VariableMenu";

function PermissionPicker({
  step,
  modelId,
  onChange,
}: {
  step: WorkflowStep;
  modelId: string;
  onChange: (next: WorkflowStep) => void;
}) {
  if (!permissionControlsForModel(modelId)) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className={labelCls}>Permissions</span>
      <RulePermissionPicker
        modelId={modelId}
        permissionConfig={step.permissionConfig}
        onChange={(permissionConfig) => onChange({ ...step, permissionConfig })}
      />
    </div>
  );
}

function describeAgentLimits(step: Pick<WorkflowStep, "stopAfterMin" | "stopWhenIdleMin">): string {
  const parts: string[] = [];
  if (step.stopAfterMin) parts.push(`Stops after ${step.stopAfterMin} min`);
  if (step.stopWhenIdleMin) {
    parts.push(parts.length ? `or after ${step.stopWhenIdleMin} min idle` : `Stops after ${step.stopWhenIdleMin} min idle`);
  }
  return parts.length ? parts.join(" · ") : "No limits · runs until it finishes";
}

/**
 * An automation's agent runs like a chat you start yourself: no clock. Limits
 * are opt-in, and the collapsed row always says which ones apply.
 */
function AgentLimits({
  step,
  onChange,
}: {
  step: WorkflowStep;
  onChange: (next: WorkflowStep) => void;
}) {
  const [open, setOpen] = useState(false);
  const hasLimits = Boolean(step.stopAfterMin || step.stopWhenIdleMin);

  return (
    <div className="rounded-md border border-fg/[0.06] bg-fg/[0.02]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Timer size={12} weight="regular" className={hasLimits ? "text-accent" : "text-muted-fg/60"} />
          <span className={cn("truncate text-[11.5px]", hasLimits ? "text-fg/90" : "text-muted-fg/75")}>
            {describeAgentLimits(step)}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1 text-[10.5px] text-muted-fg/60">
          {open ? "Done" : hasLimits ? "Edit" : "Add a limit"}
          <CaretDown size={9} weight="bold" className={cn("transition-transform", open && "rotate-180")} />
        </span>
      </button>
      {open ? (
        <div className="space-y-2.5 border-t border-fg/[0.06] px-3 pb-3 pt-2.5">
          <div className="grid items-center gap-x-3 gap-y-2 sm:grid-cols-[8rem_1fr]">
            <span className="text-[11.5px] text-fg/85">Stop after</span>
            <MinutesInput
              value={step.stopAfterMin}
              onChange={(v) => onChange({ ...step, stopAfterMin: v })}
              placeholder="No limit"
              ariaLabel="Stop the agent after this many minutes"
              max={AUTOMATION_AGENT_LIMIT_MAX_MIN}
            />
            <span className="text-[11.5px] text-fg/85">Stop when idle for</span>
            <MinutesInput
              value={step.stopWhenIdleMin}
              onChange={(v) => onChange({ ...step, stopWhenIdleMin: v })}
              placeholder="No limit"
              ariaLabel="Stop the agent after this many idle minutes"
              max={AUTOMATION_AGENT_LIMIT_MAX_MIN}
            />
          </div>
          <p className="text-[10.5px] leading-relaxed text-muted-fg/60">
            Either limit interrupts the agent and keeps the chat open. Waiting on a command, tool, subagent, or
            approval doesn't count as idle; long silent thinking can, so leave some room.
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function AgentStepEditor({
  step,
  triggerType,
  runtimePin,
  onCloud = false,
  onChange,
}: {
  step: WorkflowStep;
  triggerType: string;
  /** The computer the automation runs on. Without it, the window's own. */
  runtimePin?: OpenProjectBinding | null;
  onCloud?: boolean;
  onChange: (next: WorkflowStep) => void;
}) {
  const modelId = step.modelConfig?.modelId ?? defaultBackgroundModelId(onCloud);
  const fieldId = useId();

  const tabPin = useAppStore(state => state.projectBinding);
  const home = onCloud ? "cloud" : runtimePin ?? tabPin;
  const { catalog } = useCloudModelCatalog(onCloud);
  const cloudModelIds = useMemo(() => onCloud ? resolveAdeCloudDraftModelIds(catalog) : [], [catalog, onCloud]);
  const credentialId = step.modelConfig?.credentialId;
  const usesDefaultKey = credentialId === DEFAULT_API_CREDENTIAL_ID;
  // A custom setup or a named key is its own route and needs nothing here.
  const keyProvider = step.modelConfig?.presetId || (credentialId && !usesDefaultKey) ? null : nativeKeyedProviderOf(modelId);
  const [keySheet, setKeySheet] = useState<{ provider: NativeKeyProvider; scope: string; fromPicker: boolean } | null>(null);
  // An open sheet and a chosen key belong to one account and computer: neither follows the step to another.
  const keyScope = JSON.stringify([useAccountScope(), home === "cloud" ? home : home?.key ?? null]);
  const [chosenKeys, setChosenKeys] = useState<{ scope: string; providers: readonly NativeKeyProvider[] }>({ scope: keyScope, providers: [] });
  const keysInUse = [...new Set([
    ...(chosenKeys.scope === keyScope ? chosenKeys.providers : []),
    ...(usesDefaultKey && keyProvider ? [keyProvider] : []),
  ])];
  const [pickerRequest, setPickerRequest] = useState<{ key: number; target: ModelPickerOpenTarget } | null>(null);
  const pickerRequestCount = useRef(0);
  const setModel = (nextId: string, selection?: Pick<ModelConfig, "credentialId" | "presetId">) => {
    // A new selection replaces the previous route, even for the same model.
    const next: ModelConfig = {
      modelId: nextId,
      thinkingLevel: step.modelConfig?.thinkingLevel,
      ...(selection?.presetId ? { presetId: selection.presetId } : {}),
      ...(selection?.credentialId ? { credentialId: selection.credentialId } : {}),
    };
    onChange({ ...step, modelConfig: next });
  };
  // Only this puts the job on a key: saving one does not. It covers the model
  // the step already has, and the provider's others until the computer changes.
  const chooseKey = (provider: NativeKeyProvider) => {
    setChosenKeys({ scope: keyScope, providers: [...new Set([...keysInUse, provider])] });
    if (provider === keyProvider && !usesDefaultKey) setModel(modelId, { credentialId: DEFAULT_API_CREDENTIAL_ID });
  };
  const stopKey = (provider: NativeKeyProvider) => {
    setChosenKeys({ scope: keyScope, providers: keysInUse.filter((entry) => entry !== provider) });
    setModel(modelId);
  };
  const setEffort = (effort: string | null) => {
    const next: ModelConfig = {
      ...(step.modelConfig ?? { modelId }),
      modelId,
      thinkingLevel: (effort ?? undefined) as ThinkingLevel | undefined,
    };
    onChange({ ...step, modelConfig: next });
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <label htmlFor={`${fieldId}-title`} className={labelCls}>Chat title (optional)</label>
        <VariableInput
          id={`${fieldId}-title`}
          value={step.sessionTitle ?? ""}
          onChange={(v) => onChange({ ...step, sessionTitle: v })}
          triggerType={triggerType}
          showVariables={false}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${fieldId}-prompt`} className={labelCls}>Prompt</label>
        <VariableTextarea
          id={`${fieldId}-prompt`}
          value={step.prompt ?? ""}
          onChange={(v) => onChange({ ...step, prompt: v })}
          triggerType={triggerType}
          placeholder="What should the agent do? Reference issue and PR fields with variables."
          rows={5}
        />
      </div>

      {/* Columns follow the card's own width: the builder is narrow in a wide window too. */}
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr))]">
        <div className="flex min-w-0 flex-col gap-1">
          <span className={labelCls}>Model</span>
          <ModelPicker
            value={modelId}
            onChange={setModel}
            hidePermissionRail
            {...(onCloud ? {
              modelsFromAccount: true, skipRuntimeCatalogFilter: true,
              availableModelIds: cloudModelIds, constrainToAvailableModelIds: cloudModelIds.length > 0,
            } : runtimePin ? { runtimePin } : {})}
            // On a computer its own sign-in works, so the key notes show only for a job on a key.
            automationKeys={home !== "cloud" && !isCloudChatPin(home) && keysInUse.length === 0 ? null : {
              home,
              keysInUse,
              onUseKey: chooseKey,
              onOpenKey: (provider) => setKeySheet({ provider, scope: keyScope, fromPicker: true }),
            }}
            {...(pickerRequest ? { openRequestKey: pickerRequest.key, openRequestTarget: pickerRequest.target } : {})}
            onOpenRequestHandled={() => setPickerRequest(null)}
            className="flex min-w-0"
            triggerClassName="w-full [&>svg:last-child]:ml-auto"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className={labelCls}>Reasoning</span>
          <ReasoningEffortPicker
            modelId={modelId}
            reasoningEffort={step.modelConfig?.thinkingLevel ?? null}
            onChange={setEffort}
            triggerClassName="w-full [&>svg:last-child]:ml-auto"
          />
        </div>
        <PermissionPicker step={step} modelId={modelId} onChange={onChange} />
      </div>

      {keyProvider ? (
        <AutomationKeyLine
          key={`${keyProvider}:${keyScope}`}
          provider={keyProvider}
          home={home}
          selected={usesDefaultKey}
          onUse={() => chooseKey(keyProvider)}
          onStop={() => stopKey(keyProvider)}
          onOpenKey={() => setKeySheet({ provider: keyProvider, scope: keyScope, fromPicker: false })}
        />
      ) : null}
      {keySheet && home && keySheet.scope === keyScope ? (
        <HomeKeySheet
          provider={keySheet.provider}
          home={home}
          // Back to the list the key was added from, which now offers it.
          onSaved={() => {
            if (!keySheet.fromPicker) return;
            pickerRequestCount.current += 1;
            setPickerRequest({ key: pickerRequestCount.current, target: { kind: "provider", rail: keySheet.provider === "claude" ? "anthropic" : "openai" } });
          }}
          onClose={() => setKeySheet(null)}
        />
      ) : null}
      <AgentLimits step={step} onChange={onChange} />
    </div>
  );
}
