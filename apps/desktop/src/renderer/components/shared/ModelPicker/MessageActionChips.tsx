import { useState } from "react";
import { Brain, FlowArrow, Handshake, MagnifyingGlass, RocketLaunch, Stack, Target, UsersThree, type Icon } from "@phosphor-icons/react";
import type { ComposerMessageActionId } from "../../../../shared/composerMessageActions";
import { cn } from "../../ui/cn";
import { toneText } from "../../lanes/laneDesignTokens";

/** An action chip: one of the agent's actions, or Claude's Ultrathink. */
export type MessageActionChipId = ComposerMessageActionId | "ultrathink";

/** One chip of the effort box's "For this message" block. */
export type PickerMessageAction = {
  id: MessageActionChipId;
  label: string;
  description: string;
  active: boolean;
  /** Shown but not usable here: the reason, in place of the description. */
  unavailableReason: string | null;
  /** On for the whole chat by another control: why it cannot be switched off here. */
  lockedReason?: string | null;
};

export type PickerMessageActions = {
  items: readonly PickerMessageAction[];
  onToggle: (id: MessageActionChipId, active: boolean) => void;
};

/** Each action's colour, as `r g b`: only a chip that is on shows it. */
const MESSAGE_ACTION_TONES: Record<MessageActionChipId, string> = {
  ultrathink: "217 70 239",
  swarm: "56 189 248",
  boost: "251 146 60",
  teamwork: "45 212 191",
  workflow: "192 132 252",
  batch: "129 140 248",
  review: "163 230 53",
  goal: "52 211 153",
};

export const MESSAGE_ACTION_ICONS: Record<MessageActionChipId, Icon> = {
  ultrathink: Brain,
  swarm: UsersThree,
  boost: RocketLaunch,
  teamwork: Handshake,
  workflow: FlowArrow,
  batch: Stack,
  review: MagnifyingGlass,
  goal: Target,
};

/** An action's colour as text on this theme. */
export function messageActionTextColor(id: MessageActionChipId): string {
  return toneText(`rgb(${MESSAGE_ACTION_TONES[id]})`);
}

const MESSAGE_ACTIONS_HINT = "Changes how the agent works on this message.";

/** The chip a trigger names: the one that is on, apart from a chat-wide lock and Ultrathink (it colours the composer itself). */
export function namedMessageAction(actions: PickerMessageActions | null | undefined): PickerMessageAction | null {
  return actions?.items.find((item) => item.active && !item.lockedReason && item.id !== "ultrathink") ?? null;
}

/** How many of six columns chip `index` of `count` spans: rows of up to three, 2×2 for four, a short last row stretched. */
function chipSpan(index: number, count: number): number {
  const perRow = count <= 3 ? count : count === 4 ? 2 : 3;
  const lastRowStart = Math.floor((count - 1) / perRow) * perRow;
  const inRow = index >= lastRowStart ? count - lastRowStart : perRow;
  return 6 / inRow;
}

/** An "on" chip in its action's colour (Ultrathink draws its rainbow in CSS). */
function chipToneStyle(item: PickerMessageAction): React.CSSProperties | null {
  if (!item.active || item.id === "ultrathink") return null;
  const rgb = MESSAGE_ACTION_TONES[item.id];
  return {
    borderColor: `rgb(${rgb} / 0.42)`,
    backgroundColor: `rgb(${rgb} / 0.13)`,
    color: messageActionTextColor(item.id),
  };
}

/**
 * The agent's per-message actions as one grid of chips, with a single line
 * under them that explains the chip pointed at (or the one that is on). A
 * long list stays one compact block instead of a row per action.
 */
export function MessageActionChips({
  actions,
  disabled,
  bare = false,
}: {
  actions: PickerMessageActions;
  disabled: boolean;
  /** The whole box (a model with no levels): no divider above. */
  bare?: boolean;
}) {
  const [pointed, setPointed] = useState<MessageActionChipId | null>(null);
  const { items } = actions;
  const explain = (item: PickerMessageAction) => item.unavailableReason ?? item.lockedReason ?? item.description;
  const shown = items.find((item) => item.id === pointed) ?? items.find((item) => item.active) ?? null;
  return (
    <>
      {bare ? null : <div className="mx-0.5 mt-2.5 h-px bg-fg/[0.06]" />}
      <div className={cn("px-1 font-sans text-[10px] leading-none text-muted-fg/55", bare ? "mt-0.5" : "mt-2")}>For this message</div>
      <div className="mt-2 grid grid-cols-6 gap-1.5 px-0.5" data-reasoning-message-actions="true">
        {items.map((item, index) => {
          const ChipIcon = MESSAGE_ACTION_ICONS[item.id];
          const blocked = disabled || Boolean(item.unavailableReason) || Boolean(item.lockedReason);
          const isUltrathink = item.id === "ultrathink";
          return (
            <button
              key={item.id}
              type="button"
              role="switch"
              aria-checked={item.active}
              aria-disabled={blocked || undefined}
              aria-label={`${item.label}: ${explain(item)}`}
              data-message-action={item.id}
              data-on={item.active ? "true" : "false"}
              style={{ gridColumn: `span ${chipSpan(index, items.length)}`, ...(chipToneStyle(item) ?? {}) }}
              onClick={() => {
                if (!blocked) actions.onToggle(item.id, !item.active);
              }}
              onPointerEnter={() => setPointed(item.id)}
              onPointerLeave={() => setPointed((current) => (current === item.id ? null : current))}
              onFocus={() => setPointed(item.id)}
              onBlur={() => setPointed((current) => (current === item.id ? null : current))}
              className={cn(
                "ade-message-action-chip inline-flex h-7 pointer-coarse:h-9 min-w-0 items-center gap-1.5 rounded-lg border px-2 font-sans text-[11px] font-medium leading-none outline-none transition-colors duration-150",
                "focus-visible:ring-1 focus-visible:ring-fg/25",
                item.active
                  ? "text-fg"
                  : "border-fg/[0.07] bg-fg/[0.025] text-fg/70 hover:border-fg/[0.14] hover:bg-fg/[0.05] hover:text-fg/90",
                blocked && !item.active && "cursor-not-allowed opacity-45 hover:border-fg/[0.07] hover:bg-fg/[0.025] hover:text-fg/70",
                blocked && item.active && "cursor-default",
              )}
            >
              <ChipIcon size={12} weight={item.active ? "fill" : "regular"} aria-hidden className={cn("shrink-0", isUltrathink && item.active && "text-fuchsia-300")} />
              <span className={cn("truncate", isUltrathink && "ade-ultrathink-text")}>{item.label}</span>
            </button>
          );
        })}
      </div>
      <p className="mt-1.5 truncate px-1 font-sans text-[10px] leading-4 text-muted-fg/60" aria-live="polite">
        {shown ? explain(shown) : MESSAGE_ACTIONS_HINT}
      </p>
    </>
  );
}
