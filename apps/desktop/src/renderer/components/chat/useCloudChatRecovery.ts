import { isInvalidProviderKey } from "../../../shared/types/apiCredentials";
import { cliOnlySubscriptionSentence } from "../../../shared/cloudSignIns";
import { useEffect, useMemo, useState } from "react";
import type { AgentChatEventEnvelope, AgentChatSessionSummary } from "../../../shared/types/chat";
import { isProviderInstanceProvider } from "../../../shared/types/providerInstances";
import { readCloudKeys, type CloudKeyStatus } from "../../lib/readCloudKeys";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import type { CloudChatRecoveryReason } from "./CloudChatRecovery";

// Only a provider error from the current turn counts. Never interpret an
// assistant quoting an error, a tool's output or an earlier provider's 401.
function lastFailure(events: readonly AgentChatEventEnvelope[], sessionId: string) {
  for (let i = events.length - 1; i >= Math.max(0, events.length - 80); i--) {
    if (events[i]!.sessionId !== sessionId) continue;
    const { event, timestamp } = events[i]!;
    if (event.type === "error") {
      const text = [event.message, event.detail].join(" ");
      if ((typeof event.errorInfo === "object" && event.errorInfo?.credentialFailure) || isInvalidProviderKey(text)) {
        return { reason: "rejected", timestamp } as const;
      }
      if (text.includes(cliOnlySubscriptionSentence("claude")) || text.includes(cliOnlySubscriptionSentence("codex"))
        || /subscriptions on .+ can only run in a CLI session/i.test(text)) {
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

export function useCloudKeyStatus(scope: string | null) {
  const account = useAccountScope();
  const [tick, setTick] = useState(0);
  const readKey = scope && account !== undefined ? JSON.stringify([account, scope, tick]) : null;
  const [keys, setKeys] = useState<{ scope: string; saved: Awaited<ReturnType<typeof readCloudKeys>> | null } | null>(null);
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
        setKeys({ scope: readKey, saved: rows });
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    const off = window.ade.cloud?.onCloudSignInChanged?.(refresh);
    const logins = window.ade.providerLogins?.onChanged?.(refresh);
    return () => {
      logins?.();
      request++;
      off?.();
      window.removeEventListener("focus", refresh);
    };
  }, [readKey]);
  const status = (id: "codex" | "claude" | "antigravity"): CloudKeyStatus => !readKey ? "unknown"
    : keys?.scope !== readKey ? "loading" : keys.saved?.[id] ?? "unknown";
  return { versions: keys?.scope === readKey ? keys.saved?.versions : undefined, codex: status("codex"), claude: status("claude"), antigravity: status("antigravity"), refresh: () => setTick(n => n + 1), readKey };
}

/** Opening a saved chat must never wake its host to look up a key. */
export function useCloudChatRecovery({
  session, provider, events, active, nativePick, authFailure, visible, explicit,
}: {
  session: AgentChatSessionSummary | null;
  provider: string | null;
  events: readonly AgentChatEventEnvelope[];
  active: boolean;
  nativePick: boolean;
  explicit: boolean;
  authFailure?: string;
  visible: boolean;
}) {
  const target = session && isProviderInstanceProvider(provider) ? provider : null;
  const current = target && target === session?.provider;
  const sessionId = session?.sessionId;
  const failure = useMemo(() => current && sessionId && !active ? lastFailure(events, sessionId) : null, [current, active, events, sessionId]);
  const keys = useCloudKeyStatus(sessionId && visible ? JSON.stringify([sessionId, failure?.timestamp, authFailure]) : null);
  const availability = target ? keys[target] : "unknown";
  const needsKey = target && nativePick && (!current || session?.presetId);
  const onKey = current && session?.credentialId === "default" && !session.presetId;
  const missing = onKey && (availability === "absent" || availability === "elsewhere");
  const rejected = availability === "rejected" && (needsKey || onKey || explicit);
  const ready = availability === "saved" || availability === "manual";
  const blocked = !active && (needsKey || explicit || rejected || missing)
    ? availability === "loading" ? "Checking saved API keys…"
      : rejected || !explicit || !ready ? "Choose how to continue this chat." : null
    : null;
  const reason: CloudChatRecoveryReason | null = active || !target ? null
    : missing ? "sign-in"
    : rejected ? "rejected"
    : blocked ? availability === "loading" ? null : "cli-only"
    : !current || explicit ? null
    // UsageLimitChip owns account limits, including automatic retry and reset.
    : session?.usageLimitResume ? null
    : failure?.reason ?? (authFailure ? "sign-in" : null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const identity = JSON.stringify([sessionId, target, reason, failure?.timestamp, authFailure]);
  return {
    ...keys, provider: target, availability, ready, onKey, rejectedTurn: failure?.reason === "rejected",
    reason: !blocked && dismissed === identity ? null : reason,
    blocked,
    dismiss: blocked ? undefined : () => setDismissed(identity),
    acknowledgeRepair: () => setDismissed(identity),
  };
}
