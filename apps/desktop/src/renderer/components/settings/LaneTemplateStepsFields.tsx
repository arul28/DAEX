import { LANE_SETUP_PLATFORM_FIELDS } from "../../../shared/laneSetupPlatform";
import { laneSetupStepHasWork, type LaneSetupStep } from "../../../shared/types";
import { COLORS } from "../lanes/laneDesignTokens";
import { SettingsDisclosure, SettingsTextField, SettingsToggle } from "./primitives";
import { codeStyle, commandLines, compact, generateId, hintStyle, parseLines, removeAt, removeBtn, textareaStyle, updateAt } from "./laneTemplateEditorParts";

/**
 * One structured step in the editor. Only the any-OS commands are edited here;
 * a step's per-OS lists (written by an agent or in local.yaml) are kept as
 * they are, so a Windows-only step saved on a Mac still reaches Windows.
 */
export type SetupStepForm = {
  key: string;
  original: LaneSetupStep;
  label: string;
  commands: string;
  background: boolean;
  group: string;
};

export function setupStepFormFrom(step: LaneSetupStep): SetupStepForm {
  return {
    key: generateId(),
    original: step,
    label: step.label ?? "",
    commands: commandLines(step.commands),
    background: step.phase === "background",
    group: step.group ?? "",
  };
}

export function setupStepFromForm(form: SetupStepForm): LaneSetupStep | null {
  const commands = parseLines(form.commands);
  const step: LaneSetupStep = compact({
    ...form.original,
    label: form.label.trim() || undefined,
    commands: commands.length > 0 ? commands : undefined,
    phase: form.background ? "background" as const : undefined,
    group: form.group.trim() || undefined,
  });
  return laneSetupStepHasWork(step) ? step : null;
}

/**
 * Structured setup steps: each its own commands, run in the background (the
 * agent starts without waiting) or not, and an optional parallel group.
 */
export function SetupStepsFields({ steps, onChange }: { steps: SetupStepForm[]; onChange: (steps: SetupStepForm[]) => void }) {
  const patch = (index: number, next: Partial<SetupStepForm>) => onChange(updateAt(steps, index, next));
  const otherPlatforms = (step: LaneSetupStep): string[] => LANE_SETUP_PLATFORM_FIELDS
    .filter((field) => field.key !== "shared" && Array.isArray(step[field.commandsKey]))
    .map((field) => field.label ?? field.key);
  return (
    <SettingsDisclosure summary={steps.length > 0 ? `Steps (${steps.length})` : "Steps"} defaultOpen={steps.length > 0}>
      <div style={{ ...hintStyle, marginTop: 0 }}>
        Split setup into steps. Steps replace the commands above (a script file still runs last). Blocking
        steps run first; background steps run after them while the agent already reads and edits code, and
        builds or tests wait with <code style={codeStyle}>daex lanes setup wait</code>. Steps next to each
        other with the same group run at the same time: good for separate package installs, not for copying
        big folders on one disk.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {steps.map((step, index) => {
          const platforms = otherPlatforms(step.original);
          return (
            <div
              key={step.key}
              data-testid="lane-template-step"
              style={{ border: `1px solid ${COLORS.borderMuted}`, borderRadius: 8, padding: "8px 10px", background: COLORS.recessedBg }}
            >
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <SettingsTextField
                  value={step.label}
                  onChange={(next) => patch(index, { label: next })}
                  placeholder={`Step ${index + 1} name (optional)`}
                  style={{ flex: 1 }}
                />
                <SettingsTextField
                  value={step.group}
                  onChange={(next) => patch(index, { group: next })}
                  placeholder="Parallel group"
                  mono
                  style={{ width: 130 }}
                />
                <button type="button" style={removeBtn} aria-label={`Remove step ${index + 1}`} onClick={() => onChange(removeAt(steps, index))}>{"×"}</button>
              </div>
              <textarea
                style={{ ...textareaStyle, minHeight: 44, marginTop: 6 }}
                value={step.commands}
                onChange={(e) => patch(index, { commands: e.target.value })}
                placeholder={"npm ci --prefer-offline"}
                rows={2}
              />
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 6 }}>
                <span style={{ ...hintStyle, marginTop: 0 }}>
                  Run in background (let agent start)
                  {platforms.length > 0 ? ` · also has ${platforms.join(", ")} commands, kept as they are` : ""}
                </span>
                <SettingsToggle
                  checked={step.background}
                  onChange={(next) => patch(index, { background: next })}
                  label={`Run step ${index + 1} in the background`}
                />
              </div>
            </div>
          );
        })}
        <button
          type="button" className="ade-modern-btn" data-size="sm"
          style={{ alignSelf: "flex-start" }}
          onClick={() => onChange([...steps, setupStepFormFrom({})])}
        >
          + Add step
        </button>
      </div>
    </SettingsDisclosure>
  );
}

