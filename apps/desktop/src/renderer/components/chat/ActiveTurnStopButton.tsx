import { Square } from "@phosphor-icons/react";
import { SmartTooltip } from "../ui/SmartTooltip";

/** Single action for a turn when no additional stop modes are offered. */
export function ActiveTurnStopButton({ onStop, disabled, shortcut }: {
  onStop: () => void;
  disabled?: boolean;
  shortcut?: string;
}) {
  return (
    <SmartTooltip forceEnabled content={{ label: "Stop active turn", description: "Interrupt only the current turn.", shortcut }}>
      <button
        type="button"
        data-stop-shell=""
        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-red-500/25 bg-red-500/[0.08] text-red-400/80 transition-all hover:border-red-500/40 hover:bg-red-500/[0.14] hover:text-red-400"
        aria-label="Stop active turn"
        onClick={onStop}
        disabled={disabled}
      >
        <Square size={9} weight="fill" />
      </button>
    </SmartTooltip>
  );
}
