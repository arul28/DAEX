/**
 * DAEX's browser sign-in for one registry server, from any surface: the
 * server's row, the Connect apps grid, a vendor's page, and the chat's
 * "<server> needs sign-in" chip. The sign-in runs on this computer; its token
 * goes to the account vault and so to every agent on every computer.
 */

import { useCallback, useState } from "react";

import { BRAND } from "../../../../shared/brand";
import type { McpRegistryServer } from "../../../../shared/mcpRegistry";
import { captureError } from "../../../../shared/sentry/capture";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { plainErrorText } from "../../../lib/plainError";
import { showToast } from "../../app/toast/toastStore";

export type McpSignInOutcome = { ok: true } | { ok: false; cancelled: boolean; message: string };

export async function signInToMcpServer(server: McpRegistryServer): Promise<McpSignInOutcome> {
  const registry = window.ade?.mcpRegistry;
  if (!isAdeAvailable(registry)) return { ok: false, cancelled: false, message: `${BRAND.NAME}'s MCP settings aren't available here.` };
  try {
    const result = await registry.signIn({ server });
    if (result.ok) return { ok: true };
    return { ok: false, cancelled: "cancelled" in result && result.cancelled === true, message: result.message };
  } catch (error) {
    captureError(error, { fingerprint: ["mcp_registry", "sign_in"] });
    return { ok: false, cancelled: false, message: plainErrorText(error, `${BRAND.NAME} couldn't sign in to ${server.name}.`) };
  }
}

const SIGNED_IN = "New chats can use its tools, with every provider, on every computer.";

/**
 * Which server waits on the browser, and the toast after. `signIn` defaults
 * to the plain sign-in; the settings page passes its own, which reloads the
 * page after.
 */
export function useMcpSignIn({
  signIn = signInToMcpServer,
  signedIn = SIGNED_IN,
}: {
  signIn?: (server: McpRegistryServer) => Promise<McpSignInOutcome>;
  /** The success toast's line. */
  signedIn?: string;
} = {}) {
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const run = useCallback(async (server: McpRegistryServer): Promise<boolean> => {
    const name = server.label || server.name;
    setSigningIn(server.name);
    const result = await signIn(server);
    setSigningIn((current) => (current === server.name ? null : current));
    if (result.ok) {
      showToast({ tone: "success", title: `Signed in to ${name}`, message: signedIn });
    } else if (!result.cancelled) {
      showToast({ tone: "error", title: `Could not sign in to ${name}`, message: result.message });
    }
    return result.ok;
  }, [signIn, signedIn]);
  return { signingIn, signIn: run };
}
