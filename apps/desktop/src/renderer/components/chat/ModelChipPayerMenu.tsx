// Compact 2-level popover for the model chip's clickable/Tabbable payer segment.
// Mirrors `ConnectionSourceBar`: Source tabs on top (when >1 source exists for
// this model × harness, e.g. Subscription vs API key vs OpenRouter) and full
// account emails / key names below. Also supports re-binding a pasted
// cross-machine chip onto a local/Cloud connection.

import { useMemo } from "react";
import { Check, Desktop, Key, UserCircle } from "@phosphor-icons/react";
import { useStreamerMode } from "../../lib/streamerMode";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { cn } from "../ui/cn";
import { POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { Z_LAYERS } from "../ui/zLayers";

export type ModelChipPayerOption = {
  /** Canonical token modelId to write into the chip when selected. */
  modelId: string;
  /** Source tab key (e.g. "claude", "anthropic", "openrouter", "google"). */
  sourceId: string;
  /** Source tab label (e.g. "Claude", "Anthropic API", "OpenRouter"). */
  sourceLabel: string;
  sourceKind: "account" | "key" | "api" | "free" | "other";
  /** Full account email or API key name. */
  label: string;
  /** Optional plan or masked key tail (hidden in streamer mode). */
  detail?: string;
  /** Optional short billing/availability badge ("API", etc.). */
  badge?: string;
};

export type ModelChipPayerSourceGroup = {
  sourceId: string;
  sourceLabel: string;
  sourceKind: ModelChipPayerOption["sourceKind"];
  options: ModelChipPayerOption[];
};

export function groupPayerOptionsBySource(
  options: readonly ModelChipPayerOption[],
): ModelChipPayerSourceGroup[] {
  const bySource = new Map<string, ModelChipPayerSourceGroup>();
  for (const option of options) {
    let group = bySource.get(option.sourceId);
    if (!group) {
      group = {
        sourceId: option.sourceId,
        sourceLabel: option.sourceLabel,
        sourceKind: option.sourceKind,
        options: [],
      };
      bySource.set(option.sourceId, group);
    }
    group.options.push(option);
  }
  return [...bySource.values()];
}

export function ModelChipPayerMenu({
  anchor,
  notice,
  groups,
  activeSourceIndex,
  activeOptionIndex,
  currentModelId,
  crossMachineNote,
  onSelectSource,
  onPick,
  onClose,
}: {
  anchor: HTMLElement;
  notice?: HTMLElement | null;
  groups: readonly ModelChipPayerSourceGroup[];
  activeSourceIndex: number;
  activeOptionIndex: number;
  currentModelId: string;
  /** Shown when re-binding a cross-machine or pasted foreign-machine chip. */
  crossMachineNote?: string | null;
  onSelectSource: (sourceIndex: number) => void;
  onPick: (option: ModelChipPayerOption) => void;
  onClose: () => void;
}) {
  const privateMode = useStreamerMode();
  const narrow = typeof window !== "undefined" && window.innerWidth < 500;
  const strip = narrow && notice?.querySelector(".ade-psi-strip") ? notice : null;
  const anchorRef = useMemo(() => ({ current: strip ?? anchor }), [strip, anchor]);

  if (!groups.length) return null;
  const safeSourceIdx = Math.min(Math.max(0, activeSourceIndex), groups.length - 1);
  const activeGroup = groups[safeSourceIdx]!;
  const safeOptionIdx = Math.min(Math.max(0, activeOptionIndex), Math.max(0, activeGroup.options.length - 1));

  return (
    <AnchoredMenu
      open
      anchorRef={anchorRef}
      onClose={onClose}
      placement="top-start"
      offset={6}
      zIndex={Z_LAYERS.popover}
      remeasureKey={`payer:${groups.length}:${activeGroup.sourceId}:${activeGroup.options.length}`}
      role="listbox"
      aria-label="Connection source and account"
      className={cn(
        "w-[268px] max-w-[min(300px,calc(100vw-16px))] overflow-hidden rounded-xl p-1.5",
        POPOVER_SURFACE_CLASS,
      )}
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="flex items-center gap-1.5 px-1 pb-1.5 pt-0.5 font-sans text-[10px] leading-none text-muted-fg/60">
        <span>Connection</span>
        <span className="truncate font-semibold text-fg/80">{activeGroup.sourceLabel}</span>
        <span className="ml-auto shrink-0 text-muted-fg/40 max-[500px]:hidden [@media(pointer:coarse)]:hidden">
          {groups.length > 1 ? "←→ tab · " : ""}Tab · Esc
        </span>
      </div>

      {crossMachineNote ? (
        <div className="mb-1.5 flex items-center gap-1.5 rounded-md border border-sky-400/20 bg-sky-500/[0.08] px-2 py-1 text-[10px] text-sky-200/85">
          <Desktop size={11} weight="duotone" className="shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{crossMachineNote}</span>
        </div>
      ) : null}

      {/* Level 1: Source tabs (when >1 source exists, e.g. Subscription vs API key) */}
      {groups.length > 1 ? (
        <div
          role="tablist"
          aria-label="Connection sources"
          className="mb-1.5 flex gap-1 overflow-x-auto pb-0.5 [scrollbar-width:none]"
        >
          {groups.map((group, idx) => {
            const active = idx === safeSourceIdx;
            return (
              <button
                key={group.sourceId}
                type="button"
                role="tab"
                aria-selected={active}
                data-payer-source-tab={group.sourceId}
                onClick={() => onSelectSource(idx)}
                className={cn(
                  "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-[10px] font-medium leading-none transition-colors",
                  active
                    ? "border-violet-400/35 bg-violet-500/[0.14] text-violet-100"
                    : "border-fg/[0.08] bg-fg/[0.02] text-muted-fg/70 hover:border-fg/[0.14] hover:text-fg/85",
                )}
              >
                {group.sourceKind === "account" ? (
                  <UserCircle size={11} weight="duotone" aria-hidden />
                ) : (
                  <Key size={11} weight="duotone" aria-hidden />
                )}
                <span className="truncate">{group.sourceLabel}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Level 2: Account emails / API keys within the active source tab */}
      <div className="flex max-h-[200px] flex-col gap-0.5 overflow-y-auto rounded-lg bg-black/25 p-1 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]">
        {activeGroup.options.map((option, optIdx) => {
          const lit = optIdx === safeOptionIdx;
          const isCurrent = option.modelId === currentModelId;
          return (
            <div
              key={`${option.sourceId}:${option.modelId}`}
              role="option"
              aria-selected={lit}
              data-active={lit}
              data-payer-option={option.modelId}
              onClick={() => onPick(option)}
              className={cn(
                "flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 font-sans text-[11px] transition-colors",
                lit ? "bg-fg/[0.09] text-fg" : "text-fg/70 hover:bg-fg/[0.05] hover:text-fg/90",
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span
                  className="truncate font-medium"
                  title={option.label}
                >
                  {option.label}
                </span>
                {option.detail && !privateMode ? (
                  <span data-streamer-private="" className="shrink-0 truncate text-[10px] text-muted-fg/65">
                    · {option.detail}
                  </span>
                ) : null}
              </span>
              {option.badge ? (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-fg/[0.07] px-1 py-px text-[9px] font-medium text-fg/60">
                  {option.badge}
                </span>
              ) : null}
              {isCurrent ? (
                <Check size={11} weight="bold" className="shrink-0 text-violet-300" aria-hidden />
              ) : null}
            </div>
          );
        })}
      </div>
    </AnchoredMenu>
  );
}
