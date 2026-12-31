import React, { useState } from "react";
import { ArrowClockwise, Check } from "@phosphor-icons/react";
import { captureProblem } from "../../../shared/sentry/capture";
import { plainError } from "../../lib/plainError";
import { isConnectionTroubleText } from "../../lib/format";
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
    if (busy || active || outcome) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await withChatPin(chatApiPin(pin, !!scope), async (target) =>
        call({ sessionId }, scope ? target : await awakeSessionPin(target, sessionId)));
      setOutcome(result.refreshed ? "Chat refreshed. Tools load on your next message." : "No pending integration changes.");
    } catch (cause) {
      const { text, next } = plainError(cause, { fallback: "Could not refresh this chat." });
      if (next !== "update" && !isConnectionTroubleText(text)
        && !text.includes("Wait for this chat to finish its work")
        && !text.includes("Cursor Cloud keeps the integrations it started with")) {
        captureProblem("Chat integration refresh failed", {
          fingerprint: ["chat", "refresh_integrations"],
          level: "warning",
          tags: { errorType: cause instanceof Error ? cause.name : typeof cause },
        });
      }
      setError(text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 font-sans text-xs text-fg/70" data-thread-comment-ignore>
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-lg border border-border/50 bg-surface-raised px-3 py-1.5 font-medium text-fg transition-colors focus-visible:ring-2 focus-visible:ring-fg/30 aria-disabled:opacity-70 [@media(pointer:coarse)]:min-h-11"
        title={active ? "Wait for this turn to finish" : "Keep the conversation and reload integrations on your next message"}
        aria-label={active ? "Refresh chat after this turn finishes" : undefined}
        aria-disabled={busy || active || !!outcome}
        onClick={refresh}
      >
        {outcome ? <Check size={14} aria-hidden /> : <ArrowClockwise size={14} className={busy ? "animate-spin" : undefined} aria-hidden />}
        {busy ? "Refreshing…" : outcome ? "Up to date" : "Refresh chat"}
      </button>
      <span role="status">{outcome}</span>
      {error ? <span role="alert">{error}</span> : null}
    </div>
  );
}
