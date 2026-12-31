import React, { useState } from "react";
import { ArrowClockwise, Check } from "@phosphor-icons/react";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { awakeSessionPin } from "../../state/cloudSavedChatsSync";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { chatApiPin, withChatPin } from "./chatMachinePin";

export function RefreshChatButton({ sessionId, active }: { sessionId: string; active: boolean }) {
  const { pin } = useChatRuntimeScope();
  const api = useAgentChatApi();
  const scope = useChatPaneScope();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string>();
  const [error, setError] = useState<string>();
  const call = api?.refreshIntegrations;
  if (!isAdeAvailable(call) || scope?.kind === "lane_share_guest") return null;

  const refresh = async () => {
    if (busy || active) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await withChatPin(chatApiPin(pin, !!scope), async (target) =>
        call({ sessionId }, scope ? target : await awakeSessionPin(target, sessionId)));
      setOutcome(result.refreshed ? "Chat refreshed. Tools load on your next message." : "No pending integration changes.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not refresh this chat.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 font-sans text-xs text-fg/70" data-thread-comment-ignore>
      {outcome ? (
        <span role="status" className="inline-flex items-center gap-1.5"><Check size={14} aria-hidden />{outcome}</span>
      ) : (
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border/50 bg-surface-raised px-3 py-1.5 font-medium text-fg transition-colors enabled:hover:bg-fg/10 focus-visible:ring-2 focus-visible:ring-fg/30 disabled:opacity-50"
          title={active ? "Wait for this turn to finish" : "Keep the conversation and reload integrations on your next message"}
          disabled={busy || active}
          onClick={refresh}
        >
          <ArrowClockwise size={14} className={busy ? "animate-spin" : undefined} aria-hidden />
          {busy ? "Refreshing…" : "Refresh chat"}
        </button>
      )}
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}
