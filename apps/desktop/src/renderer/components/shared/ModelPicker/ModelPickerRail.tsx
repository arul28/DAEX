import { memo, useCallback, useRef } from "react";
import { Star, Clock, Key } from "@phosphor-icons/react";
import type { ProviderFamily } from "../../../../shared/modelRegistry";
import { ProviderLogo } from "../ProviderLogos";
import { providerLabel } from "./modelFacts";
import { CustomToolMark } from "../CustomToolMark";
import { cn } from "../../ui/cn";
import { railNavIndex } from "./railNav";

export type RailEntry =
  // Custom sits above Favorites: a saved setup is a whole launch configuration, so
  // it is the first thing to reach for when you have one, and the ADE mark is
  // what distinguishes "something you built" from the provider marks below.
  | { kind: "harnesses" }
  | { kind: "favorites" }
  | { kind: "recents" }
  // Every model you can use with no plan, account or key (`shared/freeModels.ts`).
  | { kind: "free" }
  | { kind: "apiKeys" }
  | { kind: "provider"; family: ProviderFamily; label: string };

export type AuthStatus = "ok" | "unauthed" | "limited";

export type RailSelection = Exclude<RailEntry["kind"], "provider"> | `provider:${ProviderFamily}`;

/** Programmatic rail target when another surface opens the Model Picker directly. */
export type ModelPickerOpenTarget =
  | { kind: "provider"; rail: ProviderFamily }
  | { kind: "free" }
  | { kind: "smart" }
  | { kind: "tag"; query?: string };

export type ModelPickerRailProps = {
  entries: readonly RailEntry[];
  selected: RailSelection;
  onSelect: (selection: RailSelection) => void;
  providerAuthStatus?: Partial<Record<ProviderFamily, AuthStatus>>;
};

type ProviderRailSelection = Extract<RailSelection, `provider:${string}`>;

function isProviderSelection(selection: RailSelection): selection is ProviderRailSelection {
  return selection.startsWith("provider:");
}

/** The provider a rail page shows, or null for the pages that mix providers. */
export function railSelectionFamily(selection: RailSelection): ProviderFamily | null {
  return isProviderSelection(selection) ? selection.slice("provider:".length) as ProviderFamily : null;
}

/** The names of the rail pages that are not a provider. */
const RAIL_FIXED_LABELS: Record<Exclude<RailSelection, ProviderRailSelection>, string> = {
  harnesses: "Custom",
  favorites: "Favorites",
  recents: "Recents",
  free: "Free models",
  apiKeys: "API keys",
};

/** A rail page's name: the provider's or the fixed page's. */
export function railSelectionLabel(selection: RailSelection): string {
  return isProviderSelection(selection)
    ? providerLabel(selection.slice("provider:".length))
    : RAIL_FIXED_LABELS[selection];
}

/** The provider whose catalog a rail page shows: the Free page shows OpenCode's. */
export function railSelectionCatalogFamily(selection: RailSelection): ProviderFamily | null {
  return selection === "free" || selection === "apiKeys" ? "opencode" : railSelectionFamily(selection);
}

function entryKey(entry: RailEntry): RailSelection {
  if (entry.kind !== "provider") return entry.kind;
  return `provider:${entry.family}`;
}

export const ModelPickerRail = memo(function ModelPickerRail({
  entries,
  selected,
  onSelect,
  providerAuthStatus,
}: ModelPickerRailProps) {
  const buttonRefs = useRef(new Map<RailSelection, HTMLButtonElement>());
  const handleRailKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!(event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End")) return;
    event.preventDefault();
    event.stopPropagation();
    const next = entries[railNavIndex(event.key, index, entries.length)];
    if (!next) return;
    const nextKey = entryKey(next);
    onSelect(nextKey);
    buttonRefs.current.get(nextKey)?.focus();
  }, [entries, onSelect]);

  return (
    <div
      role="tablist"
      aria-orientation="vertical"
      data-model-picker-rail="true"
      className="flex w-[52px] shrink-0 flex-col gap-1 overflow-y-auto p-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {entries.map((entry, index) => {
        const key = entryKey(entry);
        const isSelected = selected === key;
        const dot =
          entry.kind === "provider" ? providerAuthStatus?.[entry.family] ?? "ok" : "ok";
        const showDivider =
          index > 0 &&
          (entry.kind === "provider") &&
          entries[index - 1] &&
          entries[index - 1]!.kind !== "provider" && entries[index - 1]!.kind !== "apiKeys";
        return (
          <RailButton
            key={key}
            entry={entry}
            selectionKey={key}
            isSelected={isSelected}
            authStatus={dot}
            onSelect={onSelect}
            showDivider={showDivider}
            index={index}
            tabIndex={isSelected ? 0 : -1}
            onKeyDown={handleRailKeyDown}
            refCallback={(node) => {
              if (node) buttonRefs.current.set(key, node);
              else buttonRefs.current.delete(key);
            }}
          />
        );
      })}
    </div>
  );
});

/**
 * The Free models page's mark: a promo seal reading FREE, drawn like the icons
 * around it (one color, outlined, filled when selected). Larger than their
 * 16-18px so the word reads. The button's own label already says it.
 */
function FreeSeal({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 30 30" width={30} height={30} aria-hidden className="text-sky-300">
      <path
        d="M15.0 1.8L17.9 4.1L21.6 3.6L23.0 7.0L26.4 8.4L25.9 12.1L28.2 15.0L25.9 17.9L26.4 21.6L23.0 23.0L21.6 26.4L17.9 25.9L15.0 28.2L12.1 25.9L8.4 26.4L7.0 23.0L3.6 21.6L4.1 17.9L1.8 15.0L4.1 12.1L3.6 8.4L7.0 7.0L8.4 3.6L12.1 4.1Z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={1.3}
        strokeLinejoin="round"
      />
      <text
        x={15}
        y={17.8}
        textAnchor="middle"
        textLength={17}
        lengthAdjust="spacingAndGlyphs"
        fill={filled ? "var(--work-popover-bg)" : "currentColor"}
        fontSize={7.8}
        fontWeight={700}
      >
        FREE
      </text>
    </svg>
  );
}

const RailButton = memo(function RailButton({
  entry,
  selectionKey,
  isSelected,
  authStatus,
  onSelect,
  showDivider,
  index,
  tabIndex,
  onKeyDown,
  refCallback,
}: {
  entry: RailEntry;
  selectionKey: RailSelection;
  isSelected: boolean;
  authStatus: AuthStatus;
  onSelect: (selection: RailSelection) => void;
  showDivider: boolean;
  index: number;
  tabIndex: 0 | -1;
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => void;
  refCallback: (node: HTMLButtonElement | null) => void;
}) {
  const handleClick = useCallback(() => onSelect(selectionKey), [onSelect, selectionKey]);

  const label = entry.kind === "provider" ? entry.label : RAIL_FIXED_LABELS[entry.kind];

  const icon =
    // The one rail entry that is yours rather than a vendor's gets its own
    // mark, at the same 18px the provider logos beside it use — the tiny ADE
    // glyph that used to sit here read as the app's own badge, not as a tab.
    entry.kind === "harnesses" ? (
      <CustomToolMark size={18} />
    ) : entry.kind === "favorites" ? (
      <Star size={16} weight={isSelected ? "fill" : "regular"} className="text-amber-400" />
    ) : entry.kind === "recents" ? (
      <Clock size={16} weight={isSelected ? "fill" : "regular"} className="text-fg/80" />
    ) : entry.kind === "free" ? (
      <FreeSeal filled={isSelected} />
    ) : entry.kind === "apiKeys" ? (
      <Key size={20} weight={isSelected ? "fill" : "bold"} className="text-amber-400" />
    ) : (
      <ProviderLogo family={entry.family === "xai" ? "grok" : entry.family} size={18} />
    );

  const dotColor =
    authStatus === "unauthed"
      ? "bg-red-500"
      : authStatus === "limited"
        ? "bg-amber-400"
        : null;

  return (
    <>
      {showDivider ? <div className="mx-1.5 my-0.5 h-px shrink-0 bg-fg/[0.06]" aria-hidden /> : null}
      <button
        ref={refCallback}
        type="button"
        role="tab"
        aria-selected={isSelected}
        aria-controls="model-picker-model-list"
        tabIndex={tabIndex}
        aria-label={label}
        title={label}
        data-rail-selection={selectionKey}
        onClick={handleClick}
        onKeyDown={(event) => onKeyDown(event, index)}
        className={cn(
          "relative inline-flex aspect-square w-full shrink-0 items-center justify-center rounded-xl transition-[background-color,color,box-shadow] duration-150",
          isSelected
            ? "bg-(color:--work-popover-bg) text-fg shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07),0_1px_2px_rgba(0,0,0,0.25)]"
            : "text-fg/70 hover:bg-fg/[0.05] hover:text-fg",
        )}
      >
        {icon}
        {dotColor ? (
          <span
            aria-hidden
            className={cn(
              "absolute right-1 top-1 inline-block h-1.5 w-1.5 rounded-full ring-1 ring-black/40",
              dotColor,
            )}
          />
        ) : null}
      </button>
    </>
  );
});
