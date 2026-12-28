import type { AuthTerminalCreateArgs, PtyCreateArgs, PtyCreateResult } from "../../../shared/types";
import { claudeTerminalConfigHome } from "../providerAccounts/machineProviderLoginRunner";

/** The same boundary for Electron, pinned runtimes and controller sync. */
export function createAuthTerminal(
  ptyService: { create(args: PtyCreateArgs, internal: { authOnly: true }): Promise<PtyCreateResult> },
  input: unknown,
): Promise<PtyCreateResult> {
  const request = input as AuthTerminalCreateArgs;
  if (request?.provider !== "claude" || (request.instanceId != null && (typeof request.instanceId !== "string" || !request.instanceId.trim()))) {
    throw new Error("Choose a Claude account on this computer.");
  }
  const configHome = claudeTerminalConfigHome(request.instanceId?.trim());
  const args: PtyCreateArgs = {
    laneId: "",
    title: "Sign in to Claude",
    cols: request.cols,
    rows: request.rows,
    tracked: false,
    ...(configHome ? { env: { CLAUDE_CONFIG_DIR: configHome } } : {}),
  };
  return ptyService.create(args, { authOnly: true });
}
