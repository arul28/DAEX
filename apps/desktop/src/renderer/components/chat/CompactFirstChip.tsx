import { ArrowsInLineVertical } from "@phosphor-icons/react";
import type { CompactFirstOffer } from "../../../shared/compactFirst";
import { StatusChip } from "../ui/notice";
import { formatContextTokens } from "./usage/contextUsageModel";

/**
 * Toggle compaction for the next send, or dismiss the offer until a new turn.
 * The provider reports a cache hit only after the next request.
 */
export function CompactFirstChip({ offer, enabled, onToggle, onDismiss }: {
  offer: CompactFirstOffer;
  enabled: boolean;
  onToggle: () => void;
  onDismiss: () => void;
}) {
  const full = formatContextTokens(offer.contextTokens);
  const compacted = formatContextTokens(offer.estimatedPostTokens);
  const idle = offer.idleMs < 3_600_000 ? `${Math.round(offer.idleMs / 60_000)} minutes` : "an hour";
  return (
    <StatusChip
      tone={enabled ? "accent" : "warning"}
      icon={<ArrowsInLineVertical size={10} weight="bold" />}
      label={enabled ? "Compacts on next send" : "Cache may have expired"}
      detail={full}
      tooltip={enabled
        ? `Your next message compacts this chat first — about ${compacted} tokens instead of ${full}.`
        : `After ${idle}, the provider may need to read all ${full} tokens again. Compacting uses a request and could reduce the context to about ${compacted}.`}
      actions={[{
        label: enabled ? "Cancel" : "Compact first",
        title: enabled ? "Send the full chat instead" : undefined,
        onClick: onToggle,
        testId: "chat-compact-first-toggle",
      }]}
      onDismiss={onDismiss}
      testId="chat-compact-first-chip"
    />
  );
}
