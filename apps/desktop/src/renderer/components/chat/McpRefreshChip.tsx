import React from "react";
import { Key, Plugs } from "@phosphor-icons/react";

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { MCP_SERVERS_SETTING_KEY, normalizeMcpRegistry, type McpRegistryServer } from "../../../shared/mcpRegistry";
import type { OpenProjectBinding } from "../../../shared/types";
import { showToast } from "../app/toast/toastStore";
import { captureError } from "../../../shared/sentry/capture";
import { restartAgentSession } from "../terminals/sessionLifecycleActions";
import { useMcpSignIn } from "../settings/mcp/mcpSignIn";
import { StatusChip, useChipHideReset } from "../ui/notice/StatusChip";
import { chipHideKey, useBannerDismissals } from "../../lib/bannerDismiss";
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
 *
 * Hiding the first is for this chat. Hiding the second is for the server, in
 * every chat, until it is signed in and needs a sign-in again (`signInKeys`).
 */
export function McpRefreshChip({
  sessionId,
  cli = false,
  runtimePin = null,
  turnActive,
  pendingInputItemId,
}: {
  sessionId: string;
  cli?: boolean;
  /** The chat's machine; null for the tab's own. */
  runtimePin?: OpenProjectBinding | null;
  turnActive: boolean;
  pendingInputItemId: string | null;
}) {
  // The last answer, and the chat it is about: null until that chat's machine answers.
  const [answer, setAnswer] = React.useState<{ sessionId: string; changes: ChatMcpChanges; needsSignIn: string[]; signInKeys: Record<string, string> } | null>(null);
  const status = answer?.sessionId === sessionId ? answer : null;
  const hidden = useBannerDismissals();
  const { signingIn, signIn } = useMcpSignIn({
    signedIn: cli ? "Signed in. Relaunch the CLI to load this connection." : "Sign-in saved for this connection. Check whether the chat needs a refresh.",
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
      setAnswer(null);
      return undefined;
    }
    // The chat's machine is not known yet: there is nothing to compare, and
    // the effect runs again when the pin arrives.
    const currentPin = pinRef.current;
    if (!currentPin) {
      setAnswer(null);
      return undefined;
    }
    let active = true;
    const fetchStatus = () => {
      void withChatPin(currentPin, (chatPin) => read({ chatSessionId: sessionId }, chatPin))
        .then((next) => {
          if (!active) return;
          const missing = Array.isArray(next?.missing) ? next.missing : [];
          const changed = Array.isArray(next?.changed) ? next.changed : [];
          setAnswer({
            sessionId,
            changes: {
              added: missing.filter((name) => !changed.includes(name)),
              changed,
              removed: Array.isArray(next?.removed) ? next.removed : [],
            },
            needsSignIn: Array.isArray(next?.needsSignIn) ? next.needsSignIn.filter((name) => typeof name === "string") : [],
            signInKeys: next?.signInKeys ?? {},
          });
        })
        .catch((error: unknown) => {
          // No chip is the safe fallback; report why the read failed.
          captureError(error, { fingerprint: ["mcp_refresh_chip", "chat_status_read"] });
          if (active) setAnswer(null);
        });
    };
    // Defer the MCP drift/sign-in chip probe on remote/web switches so it never
    // competes with `chat.openBundle` on the relay and cancels on quick switches.
    if (currentPin.kind === "remote") {
      const timer = window.setTimeout(fetchStatus, 350);
      return () => {
        active = false;
        window.clearTimeout(timer);
      };
    }
    fetchStatus();
    return () => { active = false; };
    // A rebuilt pin with the same key is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, runtimePin?.key, turnActive, pendingInputItemId, settingsTick]);

  const { added, changed, removed } = status?.changes ?? NO_CHANGES;
  useChipHideReset("mcp-refresh", status != null && !added.length && !changed.length && !removed.length);
  const signInHide = (name: string) => [chipHideKey("mcp-sign-in", name), status?.signInKeys[name] ?? ""] as const;
  const needsSignIn = (status?.needsSignIn ?? []).filter((name) => !hidden.isDismissed(...signInHide(name)));
  const signInChip = needsSignIn.length ? (
    <McpSignInChip
      names={needsSignIn}
      signingIn={signingIn}
      onHide={(name) => hidden.dismiss(...signInHide(name))}
      onSignIn={(name) => {
        void readRegistryServer(name).then(async (server) => {
          if (server) await signIn(server);
          setSettingsTick((tick) => tick + 1);
        });
      }}
    />
  ) : null;
  if (!added.length && !changed.length && !removed.length) return signInChip;
  if (cli) return <>{signInChip}<StatusChip
    tone="accent"
    icon={<Plugs size={10} weight="bold" />}
    label={`MCP unavailable · ${added.length}`}
    help={`This CLI could not load ${added.join(", ")}. Check MCP servers in Settings and relaunch the CLI.`}
    actions={[]}
    hide={{ id: "mcp-refresh", content: JSON.stringify(added) }}
  /></>;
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
      label={chipLabel({ added, changed, removed })}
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
      hide={{ id: "mcp-refresh", content: JSON.stringify([added, changed, removed]) }}
      testId="chat-mcp-refresh-chip"
    />
    </>
  );
}

/** "<server> needs sign-in · Sign in": one chip, for the first server that needs one. */
function McpSignInChip({ names, signingIn, onSignIn, onHide }: {
  names: string[];
  signingIn: string | null;
  onSignIn: (name: string) => void;
  onHide: (name: string) => void;
}) {
  const name = names[0]!;
  const canSignIn = isAdeAvailable(window.ade?.mcpRegistry?.signIn);
  const others = names.length > 1 ? ` (and ${names.length - 1} more)` : "";
  return (
    <StatusChip
      tone="warning"
      icon={<Key size={10} weight="bold" />}
      label={(
        <>
          {/* A long name is cut, so the X stays in the chip. */}
          <span className="inline-block max-w-[18ch] truncate align-bottom" title={name}>{name}</span>
          {` needs sign-in${others}`}
        </>
      )}
      actions={canSignIn ? [{
        label: signingIn === name ? "Cancel sign-in" : "Sign in",
        disabled: signingIn != null && signingIn !== name,
        testId: "chat-mcp-sign-in",
        onClick: () => {
          if (signingIn === name) void window.ade?.mcpRegistry?.cancelSignIn({ server: name });
          else onSignIn(name);
        },
      }] : []}
      help={canSignIn
        ? "Opens your browser to sign in to this connection. Project and computer access still apply."
        : "Sign in to it from Settings › Integrations in the desktop app."}
      onDismiss={() => onHide(name)}
      hideTooltip="Hide. Sign in later in Settings"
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

/** "Added" or "removed" only when that is all it is; otherwise a change. */
function chipLabel({ added, changed, removed }: ChatMcpChanges): string {
  const count = added.length + changed.length + removed.length;
  if (added.length === count) return count === 1 ? "New integration added" : "New integrations added";
  if (removed.length === count) return count === 1 ? "Integration removed" : "Integrations removed";
  return count === 1 ? "Integration changed" : "Integrations changed";
}

function nameList(names: readonly string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
