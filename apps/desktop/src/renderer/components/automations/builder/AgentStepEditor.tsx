import { useId, useState } from "react";
import { CaretDown, Timer } from "@phosphor-icons/react";
import { defaultUnattendedModelId as defaultModelId } from "../../../../shared/unattendedModel";
import type { ModelConfig, ThinkingLevel } from "../../../../shared/types";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../shared/types/apiCredentials";
import { useAppStore } from "../../../state/appStore";
import { UnattendedSignIn } from "../../shared/UnattendedSignIn";
import { ModelPicker } from "../../shared/ModelPicker/ModelPicker";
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
  onChange,
}: {
  step: WorkflowStep;
  onChange: (next: WorkflowStep) => void;
}) {
  const modelId = step.modelConfig?.modelId ?? defaultModelId();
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
  onChange,
}: {
  step: WorkflowStep;
  triggerType: string;
  onChange: (next: WorkflowStep) => void;
}) {
  const modelId = step.modelConfig?.modelId ?? defaultModelId();
  const fieldId = useId();

  const pin = useAppStore(state => state.projectBinding);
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
            triggerClassName="w-full justify-between"
          />
        </div>
        <PermissionPicker step={step} onChange={onChange} />
      </div>

      {!step.modelConfig?.presetId && (!step.modelConfig?.credentialId || step.modelConfig.credentialId === DEFAULT_API_CREDENTIAL_ID) && (
        <UnattendedSignIn
          modelId={modelId}
          home={pin}
          selected={Boolean(step.modelConfig?.credentialId)}
          onChange={(useKey) => setModel(modelId, useKey ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : undefined)}
        />
      )}
      <AgentLimits step={step} onChange={onChange} />
    </div>
  );
}
