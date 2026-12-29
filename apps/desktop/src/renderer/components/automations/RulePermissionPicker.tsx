import { PermissionModePicker, type PermissionModePickerOption } from "../shared/PermissionModePicker";
import { toPermissionPickerOption } from "../shared/permissionModePickerOptions";
import { cn } from "../ui/cn";
import { patchPermissionConfig, permissionControlsForModel, selectedPermissionMode } from "./permissionControls";

type AutomationPermissionConfig = Parameters<typeof patchPermissionConfig>[0];

/** The empty value: the step keeps whatever its automation rule says. */
const RULE_DEFAULT_OPTION: PermissionModePickerOption = {
  value: "",
  label: "Rule default",
  detail: "Use the automation rule's setting. Full-auto if it has none.",
  tone: "slate",
  icon: "config",
};

/**
 * The shared pill is a toolbar's size. Here it is a form field beside Model and
 * Reasoning, so it takes their height, text and full width, chevron at the end.
 */
const FIELD_CLASS = cn(
  "min-w-0 [&>div>button]:h-8 [&>div>button]:w-full [&>div>button]:gap-2 [&>div>button]:px-2",
  "[&>div>button]:text-[11px] sm:[&>div>button]:text-[12px] [&>div>button>svg:last-child]:ml-auto [&>div>button>svg:last-child]:text-muted-fg/60",
);

/**
 * Permission choice for an automation step or agent rule: the app's shared
 * permission pill, with "Rule default" ahead of the model's modes.
 */
export function RulePermissionPicker({
  modelId,
  permissionConfig,
  onChange,
  disabled = false,
}: {
  modelId: string;
  permissionConfig: AutomationPermissionConfig | undefined;
  onChange: (next: AutomationPermissionConfig | undefined) => void;
  disabled?: boolean;
}) {
  const meta = permissionControlsForModel(modelId);
  const options: PermissionModePickerOption[] = [
    RULE_DEFAULT_OPTION,
    ...(meta?.options ?? []).map(toPermissionPickerOption),
  ];
  return (
    <div className={FIELD_CLASS}>
      <PermissionModePicker
        ariaLabel="Permissions"
        selectedValue={meta ? selectedPermissionMode(permissionConfig, modelId) : ""}
        options={options}
        disabled={disabled || !meta}
        onSelect={(value) => onChange(patchPermissionConfig(permissionConfig, modelId, value))}
      />
    </div>
  );
}
