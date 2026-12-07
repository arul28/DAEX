import type { McpRegistryServer } from "../../../../shared/mcpRegistry";
import { missingMcpSecrets, type McpRegistryApi } from "./useMcpRegistry";

/**
 * One registry server's state on this computer, as every surface shows it
 * (the server's row, the Connect apps grid, a vendor's page).
 *
 * "Connected" is earned: only a real handshake with the server (`initialize`
 * then `tools/list`, with the headers and sign-in an agent gets) gives it. A
 * command server is not started just to look, so it is "On", never
 * "Connected".
 */
export type McpServerStatus =
  | { kind: "off" }
  | { kind: "checking" }
  | { kind: "connected"; toolCount: number; signInOffered: boolean }
  | { kind: "needs-sign-in" }
  | { kind: "sign-in-expired" }
  | { kind: "failed"; reason: string }
  | { kind: "missing-key"; names: string[] }
  | { kind: "command-missing" }
  /** A command server that is on and can start here. Not tested. */
  | { kind: "on" };

export function mcpServerStatus(
  server: McpRegistryServer,
  registry: Pick<McpRegistryApi, "check" | "connections" | "checking">,
): McpServerStatus {
  if (!server.enabled) return { kind: "off" };
  const check = registry.check;
  const missing = check ? missingMcpSecrets(server, check.heldSecretKeys).map((entry) => entry.name) : [];
  if (server.transport === "stdio") {
    if (check?.missingCommands.has(server.name)) return { kind: "command-missing" };
    if (missing.length) return { kind: "missing-key", names: missing };
    return { kind: "on" };
  }
  const signIn = check?.signIns.get(server.name) ?? null;
  // An ended sign-in holds the server back from agents, whatever it answers.
  if (signIn?.state === "expired") return { kind: "sign-in-expired" };
  const connection = registry.checking.has(server.name) ? null : registry.connections.get(server.name) ?? null;
  if (connection?.state === "connected") {
    return { kind: "connected", toolCount: connection.toolCount, signInOffered: connection.signInOffered && signIn?.state !== "valid" };
  }
  if (connection?.state === "needs-sign-in") return { kind: "needs-sign-in" };
  if (missing.length) return { kind: "missing-key", names: missing };
  if (connection?.state === "failed") return { kind: "failed", reason: connection.message };
  // Not checked yet: the sign-in check, which is quicker, may already know.
  if (signIn?.state === "needed") return { kind: "needs-sign-in" };
  return { kind: "checking" };
}

/** The short label for a status: a tag, or the grid's right-hand text. */
export function mcpServerStatusLabel(status: McpServerStatus, isWeb = false): string {
  switch (status.kind) {
    case "off": return "Turned off";
    case "checking": return "Checking…";
    case "connected": return isWeb ? "On your computers" : "Connected";
    case "needs-sign-in": return "Needs sign-in";
    case "sign-in-expired": return "Sign-in ran out";
    case "failed": return "Can't connect";
    case "missing-key": return "Missing key";
    case "command-missing": return "Command not found";
    case "on": return "On";
  }
}

/** True when the person can fix it with the Sign in button. */
export function mcpStatusWantsSignIn(status: McpServerStatus): boolean {
  return status.kind === "needs-sign-in" || status.kind === "sign-in-expired"
    || (status.kind === "connected" && status.signInOffered);
}
