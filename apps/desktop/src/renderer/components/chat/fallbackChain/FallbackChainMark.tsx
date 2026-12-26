import { memo } from "react";
import { LinkSimple } from "@phosphor-icons/react";

import type { AgentChatFallbackChain, AgentChatFallbackChainState } from "../../../../shared/chatFallbackChain";
import { SmartTooltip } from "../../ui/SmartTooltip";
import { cn } from "../../ui/cn";
import { ChatActionsFooterRow } from "../ChatActionsDrawerPanel";
import { useChatActionsAvailabilityContext } from "../chatActionsCloudState";
import { fallbackChainMarkModel } from "./fallbackChainPresentation";

/**
 * The chain as a few linked dots: the chat's own model, then each backup. The
 * one the chat runs on now is filled; the ones it left are faint. Static.
 */
function ChainDots({ count, current }: { count: number; current: number }) {
  return (
    <span className="inline-flex items-center" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <span key={index} className="inline-flex items-center">
          {index > 0 ? (
            <span className={cn("h-px w-[3px]", index <= current ? "bg-fg/25" : "bg-fg/35")} />
          ) : null}
          <span
            className={cn(
              "h-[5px] w-[5px] rounded-full",
              index === current
                ? "bg-[var(--color-accent)]"
                : index < current
                  ? "border border-fg/25"
                  : "border border-fg/55",
            )}
          />
        </span>
      ))}
    </span>
  );
}

/**
 * The small chain mark beside the composer's model: the chat has backups. On a
 * backup it names the step ("2 of 3") and when it goes back. Click opens the
 * editor. Read from the session summary; no fetch, no timer, no motion.
 */
export const FallbackChainMark = memo(function FallbackChainMark({
  chain,
  state,
  onOpen,
}: {
  chain: AgentChatFallbackChain;
  state: AgentChatFallbackChainState | null | undefined;
  onOpen: () => void;
}) {
  const model = fallbackChainMarkModel(chain, state);
  const current = model.stepIndex == null ? 0 : model.stepIndex + 1;
  return (
    <SmartTooltip
      forceEnabled
      content={{ label: model.onBackup ? "On a backup model" : "Fallback chain", description: model.tooltip }}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={model.onBackup ? `Fallback chain, on backup ${model.label}` : `Fallback chain, ${chain.steps.length} backups`}
        data-testid="fallback-chain-mark"
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 font-sans text-[10.5px] font-medium transition-colors",
          model.onBackup
            ? "bg-[color:color-mix(in_srgb,var(--color-accent)_12%,transparent)] text-fg/85 hover:bg-[color:color-mix(in_srgb,var(--color-accent)_20%,transparent)]"
            : "text-muted-fg/75 hover:bg-fg/[0.06] hover:text-fg/85",
        )}
      >
        <ChainDots count={chain.steps.length + 1} current={current} />
        {model.label ? <span className="whitespace-nowrap">{model.label}</span> : null}
      </button>
    </SmartTooltip>
  );
});

/**
 * The chain's row in the chat actions drawer, beside the account row: the
 * way in for a chat that has no chain yet.
 */
export function FallbackChainRow({
  chain,
  state,
  onOpen,
}: {
  chain: AgentChatFallbackChain | null | undefined;
  state: AgentChatFallbackChainState | null | undefined;
  onOpen: () => void;
}) {
  const availability = useChatActionsAvailabilityContext();
  const count = chain?.steps.length ?? 0;
  const model = chain && count ? fallbackChainMarkModel(chain, state) : null;
  const baseSide = !model
    ? "Add a backup"
    : model.onBackup
      ? `On backup ${model.label}`
      : `${count} backup${count === 1 ? "" : "s"}`;
  const waking = availability.wakingRow === "fallback-chain";
  const blockedReason = availability.blockedReason;
  const side = waking
    ? availability.wakingLabel
    : blockedReason
      ? (model ? `${baseSide} · ${blockedReason}` : blockedReason)
      : baseSide;
  const title = blockedReason
    ? (model ? `${model.tooltip} ${availability.blockedTitle ?? ""}`.trim() : (availability.blockedTitle ?? blockedReason))
    : (model?.tooltip ?? "Backup models this chat moves to when it runs out of usage.");
  return (
    <ChatActionsFooterRow
      onClick={onOpen}
      disabled={waking || Boolean(blockedReason)}
      testId="fallback-chain-row"
      title={title}
      icon={<LinkSimple size={12} weight="bold" className="shrink-0 text-fg/55" aria-hidden />}
      label="Fallback chain"
      status={side}
    />
  );
}
