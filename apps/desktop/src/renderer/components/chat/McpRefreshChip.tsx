import React from "react";
import { Key, Plugs } from "@phosphor-icons/react";

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { MCP_SERVERS_SETTING_KEY, normalizeMcpRegistry, type McpRegistryServer } from "../../../shared/mcpRegistry";
import type { OpenProjectBinding } from "../../../shared/types";
import { showToast } from "../app/toast/toastStore";
import { captureError } from "../../../shared/sentry/capture";
import { restartAgentSession } from "../terminals/sessionLifecycleActions";
import { useMcpSignIn } from "../settings/mcp/mcpSignIn";
import { StatusChip } from "../ui/notice/StatusChip";
import { withChatPin } from "./chatMachinePin";
import { isAdeAvailable } from "../../lib/adeAvailability";

/**
 * "New integration added · Refresh chat" (or removed, or changed), in the
 * composer's status row.
 *
 * A running chat keeps the MCP servers its agent started with. When the
 * registry has one on for this chat that the agent did not start with, or no
 * longer has one it did, the chat picks the change up with the next message it
 * gets while idle (`refreshIntegrationsBeforeTurn` on its machine). This offers
 * it now: the existing "Restart agent session", which keeps the conversation.
 * Nothing polls: the chat's machine answers when this chat opens, when a turn ends or a card closes
 * (an agent's own `mcp_registry.request` is one), and when the account's
 * settings change.
 *
 * Beside it, "<server> needs sign-in · Sign in" when a registry server was
 * held back from this chat for want of a sign-in, or its agent was turned
 * away by the server (a tool call that came back 401). The agent's own advice
 * would be `/mcp`, which signs in for one CLI only; this runs DAEX's sign-in
 * on this computer, for every agent, and the chat then picks the token up.
 */
export function McpRefreshChip({
  sessionId,
  runtimePin = null,
  turnActive,
  pendingInputItemId,
}: {
  sessionId: string;
  /** The chat's machine; null for the tab's own. */
  runtimePin?: OpenProjectBinding | null;
  turnActive: boolean;
  pendingInputItemId: string | null;
}) {
  const [status, setStatus] = React.useState<ChatMcpChanges>(NO_CHANGES);
  const [needsSignIn, setNeedsSignIn] = React.useState<string[]>([]);
  const { signingIn, signIn } = useMcpSignIn({
    signedIn: "This chat picks it up with your next message. New chats get it too, with every provider.",
  });
  const [settingsTick, setSettingsTick] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const pinRef = React.useRef(runtimePin);
  pinRef.current = runtimePin;

  React.useEffect(() => {
    const onChanged = window.ade?.accountSettings?.onChanged;
    if (typeof onChanged !== "function") return undefined;
    return onChanged(() => setSettingsTick((tick) => tick + 1));
  }, []);

  React.useEffect(() => {
    const read = window.ade?.mcpRegistry?.chatStatus;
    if (typeof read !== "function" || !isAdeAvailable(read)) {
      setStatus(NO_CHANGES);
      setNeedsSignIn([]);
      return undefined;
    }
    // The chat's machine is not known yet: there is nothing to compare, and
    // the effect runs again when the pin arrives.
    if (!pinRef.current) {
      setStatus(NO_CHANGES);
      setNeedsSignIn([]);
      return undefined;
    }
    let active = true;
    void withChatPin(pinRef.current, (chatPin) => read({ chatSessionId: sessionId }, chatPin))
      .then((next) => {
        if (!active) return;
        const missing = Array.isArray(next?.missing) ? next.missing : [];
        const changed = Array.isArray(next?.changed) ? next.changed : [];
        setStatus({
          added: missing.filter((name) => !changed.includes(name)),
          changed,
          removed: Array.isArray(next?.removed) ? next.removed : [],
        });
        setNeedsSignIn(Array.isArray(next?.needsSignIn) ? next.needsSignIn.filter((name) => typeof name === "string") : []);
      })
      .catch((error: unknown) => {
        // No chip is the safe fallback; report why the read failed.
        captureError(error, { fingerprint: ["mcp_refresh_chip", "chat_status_read"] });
        if (active) {
          setStatus(NO_CHANGES);
          setNeedsSignIn([]);
        }
      });
    return () => { active = false; };
    // A rebuilt pin with the same key is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, runtimePin?.key, turnActive, pendingInputItemId, settingsTick]);

  const { added, changed, removed } = status;
  const signInChip = needsSignIn.length ? (
    <McpSignInChip
      names={needsSignIn}
      signingIn={signingIn}
      onSignIn={(name) => {
        void readRegistryServer(name).then(async (server) => {
          if (server) await signIn(server);
          setSettingsTick((tick) => tick + 1);
        });
      }}
    />
  ) : null;
  if (!added.length && !changed.length && !removed.length) return signInChip;
  const help = [
    added.length ? `New: ${nameList(added)}.` : "",
    changed.length ? `Changed: ${nameList(changed)}.` : "",
    removed.length ? `Removed or turned off: ${nameList(removed)}.` : "",
    "This chat picks it up by itself with your next message, once no turn or background job runs. Refresh does it now and keeps the conversation",
  ].filter(Boolean).join(" ");
  return (
    <>
    {signInChip}
    <StatusChip
      tone="accent"
      icon={<Plugs size={10} weight="bold" />}
      label={chipLabel(status)}
      actions={[{
        label: "Refresh chat",
        // A restart mid-turn would cut the agent off; it waits for the turn.
        disabled: busy || turnActive,
        testId: "chat-mcp-refresh",
        onClick: () => {
          if (busy || turnActive) return;
          setBusy(true);
          void restartAgentSession({ id: sessionId }, pinRef.current).finally(() => {
            setBusy(false);
            setSettingsTick((tick) => tick + 1);
          });
        },
      }]}
      help={`${help}${turnActive ? "; you can refresh when this turn ends" : ""}.`}
      testId="chat-mcp-refresh-chip"
    />
    </>
  );
}

/** "<server> needs sign-in · Sign in": one chip, for the first server that needs one. */
function McpSignInChip({ names, signingIn, onSignIn }: {
  names: string[];
  signingIn: string | null;
  onSignIn: (name: string) => void;
}) {
  const name = names[0]!;
  const canSignIn = isAdeAvailable(window.ade?.mcpRegistry?.signIn);
  const others = names.length > 1 ? ` (and ${names.length - 1} more)` : "";
  return (
    <StatusChip
      tone="warning"
      icon={<Key size={10} weight="bold" />}
      label={`${name} needs sign-in${others}`}
      actions={canSignIn ? [{
        label: signingIn === name ? "Waiting for browser…" : "Sign in",
        disabled: signingIn != null,
        testId: "chat-mcp-sign-in",
        onClick: () => onSignIn(name),
      }] : []}
      help={canSignIn
        ? "Signs in once in your browser, for every agent on every computer. This chat picks it up with your next message."
        : "Sign in to it from Settings › Integrations in the desktop app."}
      testId="chat-mcp-sign-in-chip"
      dataAttributes={{ "data-mcp-server": name }}
    />
  );
}

/** One registry server as the account's list has it now, or a toast saying it is gone. */
async function readRegistryServer(name: string): Promise<McpRegistryServer | null> {
  try {
    const row = await window.ade?.accountSettings?.get({ scope: ACCOUNT_SCOPE_ALL, key: MCP_SERVERS_SETTING_KEY });
    const server = row?.ok ? normalizeMcpRegistry(row.value).find((entry) => entry.name === name) : undefined;
    if (server) return server;
  } catch (error) {
    captureError(error, { fingerprint: ["mcp_refresh_chip", "read_servers"] });
  }
  showToast({ tone: "error", title: `Could not sign in to ${name}`, message: "It is no longer in your MCP servers." });
  return null;
}

/** How this chat's MCP servers differ from the list: new, edited, and removed or turned off. */
type ChatMcpChanges = { added: string[]; changed: string[]; removed: string[] };

const NO_CHANGES: ChatMcpChanges = { added: [], changed: [], removed: [] };

/** "Added" only when that is all it is; an edit or a server turned off is a change. */
function chipLabel({ added, changed, removed }: ChatMcpChanges): string {
  const count = added.length + changed.length + removed.length;
  if (added.length === count) return count === 1 ? "New integration added" : "New integrations added";
  return count === 1 ? "Integration changed" : "Integrations changed";
}

function nameList(names: readonly string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
