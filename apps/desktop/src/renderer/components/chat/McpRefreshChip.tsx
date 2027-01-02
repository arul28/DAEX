import React from "react";
import { Key, Plugs } from "@phosphor-icons/react";

import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { MCP_SERVERS_SETTING_KEY, normalizeMcpRegistry, type McpRegistryServer } from "../../../shared/mcpRegistry";
import type { OpenProjectBinding } from "../../../shared/types";
import { showToast } from "../app/toast/toastStore";
import { captureError } from "../../../shared/sentry/capture";
import { useMcpSignIn } from "../settings/mcp/mcpSignIn";
import { StatusChip, useChipHideReset } from "../ui/notice/StatusChip";
import { chipHideKey, useBannerDismissals } from "../../lib/bannerDismiss";
import { withChatPin } from "./chatMachinePin";
import { isAdeAvailable } from "../../lib/adeAvailability";

/** The composer only needs to flag a missing sign-in or a CLI launch gap.
 * Ordinary chats apply integration changes before the next idle turn. */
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
  const [answer, setAnswer] = React.useState<{ sessionId: string; missing: string[]; needsSignIn: string[]; signInKeys: Record<string, string> } | null>(null);
  const status = answer?.sessionId === sessionId ? answer : null;
  const hidden = useBannerDismissals();
  const { signingIn, signIn } = useMcpSignIn({
    signedIn: cli ? "Signed in. Relaunch the CLI to load this connection." : "Signed in. This chat picks up the change on your next message.",
  });
  const [settingsTick, setSettingsTick] = React.useState(0);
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
          setAnswer({
            sessionId,
            missing: Array.isArray(next?.missing) ? next.missing : [],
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

  const missing = status?.missing ?? [];
  useChipHideReset("mcp-refresh", cli && status != null && !missing.length);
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
  if (!cli || !missing.length) return signInChip;
  return <>{signInChip}<StatusChip
    tone="accent"
    icon={<Plugs size={10} weight="bold" />}
    label={`MCP unavailable · ${missing.length}`}
    help={`This CLI could not load ${missing.join(", ")}. Check MCP servers in Settings and relaunch the CLI.`}
    actions={[]}
    hide={{ id: "mcp-refresh", content: JSON.stringify(missing) }}
  /></>;
}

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
