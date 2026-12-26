import { ClockCountdown } from "@phosphor-icons/react";

import {
  pendingSettingsAfterBackgroundLabel,
  pendingSettingsAfterBackgroundShortLabel,
  reasoningEffortChangeLabel,
  reasoningEffortChangeTooltip,
  settingsHeldBesideEffortChange,
} from "../../../shared/chatTurnStatus";
import type { AgentChatSessionSummary } from "../../../shared/types";
import { StatusChip, useChipHideReset } from "../ui/notice";

/**
 * A fast-mode change the host holds until the chat's background work ends
 * (applying it restarts the agent process, which would stop that work), and an
 * effort the running work has not taken yet ("High now · Medium next turn").
 * Both read off the session summary and clear when the change applies.
 */
export function PendingSettingsChips({ session }: { session: AgentChatSessionSummary }) {
  const effortChange = session.reasoningEffortChange ?? null;
  const held = settingsHeldBesideEffortChange(session.pendingSettingsAfterBackground, effortChange);
  const modelId = session.modelId ?? session.model ?? null;
  useChipHideReset("effort-change", !effortChange);
  useChipHideReset("pending-settings", held.length === 0);
  const effortLabel = effortChange ? reasoningEffortChangeLabel(effortChange, modelId) : null;
  const heldLabel = held.length ? pendingSettingsAfterBackgroundShortLabel(held) : null;
  return (
    <>
      {effortChange && effortLabel ? (
        <StatusChip
          tone="neutral"
          icon={<ClockCountdown size={10} weight="bold" />}
          label={effortLabel}
          tooltip={reasoningEffortChangeTooltip(effortChange, modelId)}
          hide={{ id: "effort-change", content: effortLabel }}
          testId="chat-effort-change-chip"
        />
      ) : null}
      {heldLabel ? (
        <StatusChip
          tone="neutral"
          icon={<ClockCountdown size={10} weight="bold" />}
          label={heldLabel}
          tooltip={`The ${pendingSettingsAfterBackgroundLabel(held)} finishes. Applying it now would restart the agent and stop that work.`}
          hide={{ id: "pending-settings", content: heldLabel }}
          testId="chat-pending-settings-chip"
        />
      ) : null}
    </>
  );
}
