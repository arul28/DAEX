import { useEffect, useMemo, useState } from "react";
import type { AgentChatEventEnvelope, AgentChatSessionSummary } from "../../../shared/types/chat";
import { isProviderInstanceProvider } from "../../../shared/types/providerInstances";
import { readCloudKeys } from "../../lib/readCloudKeys";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import type { CloudChatRecoveryReason } from "./CloudChatRecovery";

type KeyAvailability = "loading" | "saved" | "absent" | "unknown";

// Only a provider error from the current turn counts. Never interpret an
// assistant quoting an error, a tool's output or an earlier provider's 401.
function lastFailure(events: readonly AgentChatEventEnvelope[], sessionId: string) {
  for (let i = events.length - 1; i >= Math.max(0, events.length - 80); i--) {
    if (events[i]!.sessionId !== sessionId) continue;
    const { event, timestamp } = events[i]!;
    if (event.type === "error") {
      const text = [event.message, event.detail].join(" ");
      if (/\binvalid_api_key\b|\bincorrect api key provided\b|\binvalid x-api-key\b/i.test(text)) {
        return { reason: "rejected", timestamp } as const;
      }
      if (/subscriptions on .+ can only run in a CLI session/i.test(text)) {
        return { reason: "cli-only", timestamp } as const;
      }
      break;
    }
    if (event.type === "user_message" || event.type === "model_handoff" || event.type === "text"
      || (event.type === "status" && event.turnStatus === "started")
      || (event.type === "done" && event.status !== "failed")) break;
  }
  return null;
}

/** Opening a saved chat must never wake its host to look up a key. */
export function useCloudChatRecovery({
  session, provider, events, active, nativePick, authFailure, visible,
}: {
  session: AgentChatSessionSummary | null;
  provider: string | null;
  events: readonly AgentChatEventEnvelope[];
  active: boolean;
  nativePick: boolean;
  authFailure?: string;
  visible: boolean;
}) {
  const account = useAccountScope();
  const readKey = session && visible && account !== undefined ? JSON.stringify([account, session.sessionId]) : null;
  const [keys, setKeys] = useState<{ scope: string; saved: Set<string> | null } | null>(null);
  useEffect(() => {
    if (!readKey) {
      setKeys(null);
      return;
    }
    let request = 0;
    const refresh = () => {
      const id = ++request;
      const stamp = accountReadStamp();
      void readCloudKeys().catch(() => null).then((rows) => {
        if (id !== request || !isAccountReadCurrent(stamp)) return;
        setKeys({ scope: readKey, saved: rows ? new Set(rows.filter(row => row.saved).map(row => row.id)) : null });
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    const off = window.ade.cloud?.onCloudSignInChanged?.(refresh);
    return () => {
      request++;
      off?.();
      window.removeEventListener("focus", refresh);
    };
  }, [readKey]);
  const status = (id: string): KeyAvailability => !readKey ? "unknown"
    : keys?.scope !== readKey ? "loading" : !keys.saved ? "unknown"
    : keys.saved.has(id) ? "saved" : "absent";
  const target = session && isProviderInstanceProvider(provider) ? provider : null;
  const current = target && target === session?.provider;
  const sessionId = session?.sessionId;
  const failure = useMemo(() => current && sessionId && !active ? lastFailure(events, sessionId) : null, [current, active, events, sessionId]);
  const limit = current ? session?.usageLimitResume : null;
  const needsKey = target && nativePick && !current;
  const availability = target ? status(target) : "unknown";
  const reason: CloudChatRecoveryReason | null = active || !target ? null
    : needsKey && availability === "absent" ? "cli-only"
    : !current ? null
    : failure?.reason ?? (limit && limit.state !== "resuming" ? "limit" : authFailure ? "sign-in" : null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const identity = JSON.stringify([readKey, target, reason, failure?.timestamp, authFailure, limit?.updatedAt]);
  const blocked = needsKey && availability === "loading" ? "Checking saved API keys…"
    : needsKey && reason === "cli-only" ? "Choose how to continue this chat." : null;
  const codex = status("codex");
  const claude = status("claude");
  return useMemo(() => ({
    provider: target,
    reason: !blocked && dismissed === identity ? null : reason,
    blocked,
    dismiss: blocked ? undefined : () => setDismissed(identity),
    codex,
    claude,
  }), [blocked, claude, codex, dismissed, identity, reason, target]);
}
