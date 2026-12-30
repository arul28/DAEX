import type { AuthTerminalCreateArgs, AuthTerminalProvider, PtyCreateArgs, PtyCreateResult } from "../../../shared/types";
import { claudeTerminalConfigHome, codexTerminalConfigHome } from "../providerAccounts/machineProviderLoginRunner";

function isAuthTerminalProvider(value: unknown): value is AuthTerminalProvider {
  return value === "claude" || value === "codex";
}

/** The same boundary for Electron, pinned runtimes and controller sync. */
export function createAuthTerminal(
  ptyService: { create(args: PtyCreateArgs, internal: { authOnly: true }): Promise<PtyCreateResult> },
  input: unknown,
): Promise<PtyCreateResult> {
  const request = input as AuthTerminalCreateArgs;
  if (request?.provider !== undefined && request?.authProvider !== undefined && request.provider !== request.authProvider) {
    throw new Error("Choose a Claude or Codex account on this computer.");
  }
  const provider = request?.authProvider ?? request?.provider;
  if (!isAuthTerminalProvider(provider) || (request.instanceId != null && (typeof request.instanceId !== "string" || !request.instanceId.trim()))) {
    throw new Error("Choose a Claude or Codex account on this computer.");
  }
  const instanceId = request.instanceId?.trim();
  const configHome = provider === "codex"
    ? codexTerminalConfigHome(instanceId)
    : claudeTerminalConfigHome(instanceId);
  const args: PtyCreateArgs = {
    laneId: "",
    title: provider === "codex" ? "Sign in to Codex" : "Sign in to Claude",
    authProvider: provider,
    cols: request.cols,
    rows: request.rows,
    tracked: false,
    ...(configHome
      ? { env: provider === "codex" ? { CODEX_HOME: configHome } : { CLAUDE_CONFIG_DIR: configHome } }
      : {}),
  };
  return ptyService.create(args, { authOnly: true });
}
