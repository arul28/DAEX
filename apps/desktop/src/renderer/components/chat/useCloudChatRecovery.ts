import { isInvalidProviderKey } from "../../../shared/types/apiCredentials";
import { isCloudSubscriptionRefusal } from "../../../shared/cloudSignIns";
import { useEffect, useMemo, useState } from "react";
import type { AgentChatEventEnvelope, AgentChatSessionSummary } from "../../../shared/types/chat";
import { isProviderInstanceProvider } from "../../../shared/types/providerInstances";
import { readCloudKeys, type CloudKeyStatus } from "../../lib/readCloudKeys";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import type { CloudChatRecoveryReason } from "./CloudChatRecovery";

// Older hosts could report an invalid key, ask for OAuth, then refuse the
// retry as CLI-only. Remember the key still needs attention in that case.
// Never inspect assistant text, tool output or another provider's turn.
export function lastFailure(events: readonly AgentChatEventEnvelope[], sessionId: string) {
  let policy: { reason: "cli-only"; timestamp: string; reviewKey: boolean } | null = null;
  for (let i = events.length - 1; i >= Math.max(0, events.length - 80); i--) {
    if (events[i]!.sessionId !== sessionId) continue;
    const { event, timestamp } = events[i]!;
    if (event.type === "error") {
      const text = [event.message, event.detail].join(" ");
      if ((typeof event.errorInfo === "object" && event.errorInfo?.credentialFailure) || isInvalidProviderKey(text)) {
        return policy ? { ...policy, reviewKey: true } : { reason: "rejected", timestamp, reviewKey: true } as const;
      }
      if (isCloudSubscriptionRefusal(text)) {
        policy ??= { reason: "cli-only", timestamp, reviewKey: false };
        continue;
      }
      break;
    }
    if (event.type === "model_handoff" || event.type === "text"
      || (!policy && (event.type === "user_message" || (event.type === "status" && event.turnStatus === "started")))
      || (event.type === "done" && event.status !== "failed")) break;
  }
  return policy;
}

/** Asking a connected computer that doesn't answer can take minutes. Until it does, the keys are "unknown". */
const KEYS_UNKNOWN_AFTER_MS = 15_000;
/** A new chat waits for the keys: 3, 6, 12, 24 and 48 seconds after a read that did not settle them. */
const KEYS_RETRY_MS = 3_000;
const KEYS_RETRIES = 5;

export function useCloudKeyStatus(scope: string | null, retryUnknown = false) {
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
    let retries = 0;
    let retry: number | undefined;
    const refresh = () => {
      const id = ++request;
      window.clearTimeout(retry);
      const stamp = accountReadStamp();
      void readCloudKeys().catch(() => null).then((rows) => {
        if (id !== request) return;
        // The account was read again meanwhile: without a new read the status stays "loading".
        if (!isAccountReadCurrent(stamp)) return refresh();
        setKeys({ scope: readKey, saved: rows });
        if (retryUnknown && retries < KEYS_RETRIES && (!rows || rows.claude === "unknown" || rows.codex === "unknown")) {
          retry = window.setTimeout(refresh, KEYS_RETRY_MS * 2 ** retries++);
        }
      });
    };
    refresh();
    const slow = window.setTimeout(() => {
      setKeys((current) => current?.scope === readKey ? current : { scope: readKey, saved: null });
    }, KEYS_UNKNOWN_AFTER_MS);
    window.addEventListener("focus", refresh);
    const off = window.ade.cloud?.onCloudSignInChanged?.(refresh);
    const logins = window.ade.providerLogins?.onChanged?.(refresh);
    return () => {
      logins?.();
      window.clearTimeout(slow);
      window.clearTimeout(retry);
      request++;
      off?.();
      window.removeEventListener("focus", refresh);
    };
  }, [readKey, retryUnknown]);
  const status = (id: "codex" | "claude" | "antigravity" | "grok"): CloudKeyStatus => !readKey ? "unknown"
    : keys?.scope !== readKey ? "loading" : keys.saved?.[id] ?? "unknown";
  return { versions: keys?.scope === readKey ? keys.saved?.versions : undefined, codex: status("codex"), claude: status("claude"), antigravity: status("antigravity"), grok: status("grok"), refresh: () => setTick(n => n + 1), readKey };
}

/** Opening a saved chat must never wake its host to look up a key. */
export function useCloudChatRecovery({
  session, provider, events, active, nativePick, authFailure, visible, explicit, machineRoute,
}: {
  session: AgentChatSessionSummary | null;
  provider: string | null;
  events: readonly AgentChatEventEnvelope[];
  active: boolean;
  nativePick: boolean;
  /** Only a configured custom route on this chat's own host can run an
   * unbound native Cloud chat. A login or legacy API key file can't. */
  machineRoute: boolean;
  /** Key revision the person just picked, scoped to this chat and provider. */
  explicit: string | null;
  authFailure?: string;
  visible: boolean;
}) {
  const target = session && isProviderInstanceProvider(provider) ? provider : null;
  const current = target && target === session?.provider;
  const sessionId = session?.sessionId;
  const failure = useMemo(() => sessionId && !active ? lastFailure(events, sessionId) : null, [active, events, sessionId]);
  const keys = useCloudKeyStatus(sessionId && visible ? JSON.stringify([sessionId, failure?.timestamp, authFailure]) : null);
  const availability = target ? keys[target] : "unknown";
  const onKey = Boolean(current && session?.credentialId === "default" && !session.presetId);
  const missing = onKey && (availability === "absent" || availability === "elsewhere");
  const ready = availability === "saved" || availability === "manual";
  const [repair, setRepair] = useState<{ failureId: string; version: string } | null>(null);
  const failureId = JSON.stringify([sessionId, session?.provider, failure?.timestamp, authFailure]);
  // A failure on a named credential or a preset says nothing about the
  // account's default key. Never make its owner repair another route.
  const geminiKey = session?.provider === "antigravity" && !session.presetId && session.credentialId === "default";
  const grokKey = session?.provider === "grok" && !session.presetId && session.credentialId === "default";
  const source = geminiKey ? "antigravity"
    : grokKey ? "grok"
    : isProviderInstanceProvider(session?.provider) && !session.presetId
      && (!session.credentialId || session.credentialId === "default") ? session.provider : null;
  const repaired = source && repair?.failureId === failureId && repair.version === keys.versions?.[source];
  const reviewProvider = failure?.reviewKey && !repaired ? source : null;
  // In old chats there may be no credentialId. The computer installed an API
  // key as its default login, then called a 401 a missing ChatGPT sign-in.
  // A successful OAuth login still cannot run that subscription in Cloud Chat.
  const chosen = Boolean(target && target !== reviewProvider && explicit && ready && keys.versions?.[target] === explicit);
  const failed = source && nativePick && current && !active && !repaired ? failure?.reason : null;
  const loginBlocked = nativePick && current && !session?.credentialId && (!machineRoute || Boolean(authFailure));
  const needsKey = nativePick && (!current || session?.presetId || loginBlocked || failed);
  const rejected = availability === "rejected" && (needsKey || onKey || explicit);
  const waiting = availability === "loading";
  // Google sign-in and Grok Build sign-in are valid Chat routes. Only a chat
  // bound to the default Gemini or xAI key needs key repair. A switch to
  // another model or sign-in must still work.
  const geminiBlock = active || !geminiKey || provider !== "antigravity" ? null
    : reviewProvider === "antigravity" || keys.antigravity === "rejected" ? "Google rejected the Gemini API key."
    : keys.antigravity === "absent" || keys.antigravity === "elsewhere" ? "This Gemini API key is unavailable on Cloud."
    : null;
  const grokBlock = active || !grokKey || provider !== "grok" ? null
    : reviewProvider === "grok" || keys.grok === "rejected" ? "xAI rejected the saved API key."
    : keys.grok === "absent" || keys.grok === "elsewhere" ? "This xAI API key is unavailable on Cloud."
    : null;
  const blocked = geminiBlock ?? grokBlock ?? (active || !target || chosen ? null
    : failed === "rejected" || rejected ? "Test or replace the rejected API key, or choose another way to continue."
    : failed === "cli-only" || loginBlocked ? "Use a CLI session, an API key, or another model."
    : needsKey || missing || explicit ? (waiting ? "Checking saved API keys…" : "Choose how to continue this chat.")
    : null);
  const reason: CloudChatRecoveryReason | null = active || !target || chosen ? null
    : failed === "rejected" || rejected ? "rejected"
    : missing ? "sign-in"
    : failed === "cli-only" || loginBlocked ? "cli-only"
    : blocked ? waiting ? null : "cli-only"
    : !current || explicit || !nativePick ? null
    // UsageLimitChip owns account limits, including automatic retry and reset.
    : session?.usageLimitResume || repaired ? null
    : authFailure ? "sign-in" : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const identity = JSON.stringify([failureId, reason]);
  return {
    ...keys, provider: target, availability, ready, onKey, rejectedTurn: current && failure?.reason === "rejected",
    reviewProvider, reviewKey: Boolean(target && reviewProvider === target),
    reason: !blocked && dismissed === identity ? null : reason,
    blocked, geminiBlock, grokBlock,
    dismiss: blocked ? undefined : () => setDismissed(identity),
    acknowledgeRepair: (version: string) => setRepair({ failureId, version }),
  };
}
