import type { McpRegistryServer, McpRegistryState } from "../../../../shared/mcpRegistry";
import { matchMcpCatalogue } from "../../../../shared/mcpCatalogue";
import { missingMcpSecrets, type McpRegistryApi } from "./useMcpRegistry";

/**
 * One registry server's state on this computer, as every surface shows it
 * (the server's row, the Connect apps grid, a vendor's page).
 *
 * "Connected" is earned: only a real handshake with the server (`initialize`
 * then `tools/list`, with the headers and sign-in an agent gets) gives it,
 * and only when nothing says its tools still want a sign-in. A server that
 * lets anyone list its tools but offers OAuth (Product Hunt) answers tool
 * calls with "connect your account" until someone signs in, so it reads
 * "Sign in to use its tools", not "Connected". A command server is not
 * started just to look, so it is "On", never "Connected".
 */
export type McpServerStatus =
  | { kind: "off" }
  | { kind: "checking" }
  | { kind: "connected"; toolCount: number }
  /** Reachable, but it offers a sign-in nobody has done. `openTools`: how many work without it, when the server says. */
  | { kind: "sign-in-to-use"; toolCount: number; openTools: number | null }
  /**
   * `heldBack`: it refuses agents without a sign-in, so DAEX does not pass it.
   * Otherwise an agent's tool call on this computer was turned away.
   */
  | { kind: "needs-sign-in"; heldBack: boolean }
  | { kind: "sign-in-expired" }
  | { kind: "failed"; reason: string }
  | { kind: "missing-key" }
  | { kind: "command-missing" }
  /** A command server that is on and can start here. Not tested. */
  | { kind: "on" };

export function mcpServerStatus(
  server: McpRegistryServer,
  registry: Pick<McpRegistryApi, "phase" | "check" | "connections" | "checking">,
): McpServerStatus {
  if (!server.enabled) return { kind: "off" };
  const check = registry.check;
  const missing = check ? missingMcpSecrets(server, check.heldSecretKeys).length > 0 : false;
  if (server.transport === "stdio") {
    if (check?.missingCommands.has(server.name)) return { kind: "command-missing" };
    if (missing) return { kind: "missing-key" };
    return { kind: "on" };
  }
  const signIn = check?.signIns.get(server.name) ?? null;
  // An ended sign-in holds the server back from agents, whatever it answers.
  if (signIn?.state === "expired") return { kind: "sign-in-expired" };
  // A previous successful handshake cannot make an incomplete account ready.
  if (missing) return { kind: "missing-key" };
  const connection = registry.checking.has(server.name) ? null : registry.connections.get(server.name) ?? null;
  if (connection?.state === "connected") {
    if (signIn?.state === "valid") return { kind: "connected", toolCount: connection.toolCount };
    if (connection.turnedAway) return { kind: "needs-sign-in", heldBack: false };
    // A server that says per tool that none needs the sign-in it publishes is
    // usable as it is.
    const needing = connection.toolsNeedingSignIn;
    if (connection.signInOffered && needing !== 0) {
      return { kind: "sign-in-to-use", toolCount: connection.toolCount, openTools: needing == null ? null : connection.toolCount - needing };
    }
    return { kind: "connected", toolCount: connection.toolCount };
  }
  if (connection?.state === "needs-sign-in") return { kind: "needs-sign-in", heldBack: true };
  if (connection?.state === "failed") return { kind: "failed", reason: connection.message };
  // Not checked yet: the sign-in check, which is quicker, may already know.
  if (signIn?.state === "needed") return { kind: "needs-sign-in", heldBack: true };
  // With no brain to ask, nothing will be checked: say only that it is on.
  return registry.phase === "ready" ? { kind: "checking" } : { kind: "on" };
}

/** What a surface shows for a status: its label, its tone, and for a failure the reason. */
export function mcpServerStatusView(status: McpServerStatus): { label: string; tone: "ok" | "warn" | "neutral"; detail?: string } {
  switch (status.kind) {
    case "off": return { label: "Turned off", tone: "neutral" };
    case "checking": return { label: "Checking…", tone: "neutral" };
    case "on": return { label: "On", tone: "ok" };
    case "connected": return { label: `Connected · ${status.toolCount} ${status.toolCount === 1 ? "tool" : "tools"}`, tone: "ok" };
    case "sign-in-to-use": return { label: "Sign in to use its tools", tone: "warn" };
    case "needs-sign-in": return { label: "Needs sign-in", tone: "warn" };
    case "sign-in-expired": return { label: "Sign-in ran out", tone: "warn" };
    case "failed": return { label: "Can't connect", tone: "warn", detail: status.reason };
    case "missing-key": return { label: "Missing key", tone: "warn" };
    case "command-missing": return { label: "Command not found", tone: "warn" };
  }
}

/** A status the person can fix with the Sign in button. */
/** A web viewer can only see the account policy. Local readiness is
 * meaningful on the computer that actually checked the connection. */
export function mcpAccountStatus(
  state: McpRegistryState, status: McpServerStatus | null, signingIn: boolean, web: boolean, projectName?: string,
): { tone: "ok" | "checking" | "warn" | "neutral"; text: string } {
  if (state === "off-account") return { tone: "warn", text: "Turned off" };
  if (state === "off-project") return { tone: "neutral", text: projectName ? `Off in ${projectName}` : "Limited to selected projects" };
  if (web) return { tone: "neutral", text: "On your computers" };
  if (state === "off-machine") return { tone: "neutral", text: "Off on this computer" };
  if (signingIn) return { tone: "checking", text: "Waiting for sign-in…" };
  if (!status) return { tone: "neutral", text: "On" };
  const view = mcpServerStatusView(status);
  return { tone: status.kind === "checking" ? "checking" : view.tone, text: view.detail ? `${view.label}: ${view.detail}` : view.label };
}

export type McpSignInStatus = Extract<McpServerStatus, { kind: "needs-sign-in" | "sign-in-expired" | "sign-in-to-use" }>;

export function mcpStatusWantsSignIn(status: McpServerStatus): status is McpSignInStatus {
  return status.kind === "needs-sign-in" || status.kind === "sign-in-expired" || status.kind === "sign-in-to-use";
}

/** Worst first: the state a group of servers (a vendor's) shows. */
export const MCP_STATUS_RANK: Record<McpServerStatus["kind"], number> = {
  "sign-in-expired": 0,
  "needs-sign-in": 1,
  "sign-in-to-use": 2,
  "missing-key": 3,
  "command-missing": 4,
  failed: 5,
  checking: 6,
  on: 7,
  connected: 8,
  off: 9,
};

/**
 * Display line for an MCP server's endpoint or command (`compact: true` drops
 * the scheme for list rows and cards).
 */
export function mcpServerTargetLine(
  server: Pick<McpRegistryServer, "transport" | "url" | "command" | "args">,
  options?: { compact?: boolean },
): string {
  if (server.transport === "stdio") {
    return [server.command ?? "", ...(server.args ?? [])].filter(Boolean).join(" ");
  }
  const url = server.url ?? "";
  if (!options?.compact) return url;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

/** Integrations detail page id for a registry server (`vendor-<id>` or `custom-<name>`). */
export function mcpServerPageId(
  server: Pick<McpRegistryServer, "name" | "transport" | "url" | "command" | "args" | "catalogueId">,
): `vendor-${string}` | `custom-${string}` {
  const vendor = matchMcpCatalogue(server);
  return vendor ? `vendor-${vendor.id}` : `custom-${server.name}`;
}
