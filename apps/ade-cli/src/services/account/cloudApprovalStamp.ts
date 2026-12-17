/**
 * Canonical DAEX Cloud approval stamping shared by `adeRpcServer`
 * (`run_ade_action`) and `machineAccountActions` (`cloud.call`).
 *
 * One home so the verified DAEX MCP write-run check, caller-approval stripping,
 * and `{ by: "person" | "agent", chatSessionId, viaAdeMcp }` assembly never
 * drift apart across project and machine-scoped entry points.
 */
import { callerHasRoleAtLeast } from "../../../../desktop/src/main/services/adeActions/actionPolicy";
import { isSyntheticCallerId } from "../../../../desktop/src/shared/syntheticCallerId";
import { isRunningRemoteRun } from "../remoteMcp/remoteMcpRunner";
import type { AdeRuntimeRole } from "../../runtimeRoles";

function trimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export type AdeMcpWriteRunInput = {
  chatSessionId: string | null;
  role: AdeRuntimeRole | string | null | undefined;
  callerId: unknown;
  remoteMcpConnectionId: unknown;
};

/**
 * True when an outside AI app connected through DAEX MCP runs a write-capable
 * command from a process the remote MCP runner actually started.
 */
export function isVerifiedAdeMcpWriteRunCaller(input: AdeMcpWriteRunInput): boolean {
  const callerId = trimmedString(input.callerId);
  const callerPid = Number(/:(\d+)$/.exec(callerId ?? "")?.[1] ?? Number.NaN);
  const claimedConnection = trimmedString(input.remoteMcpConnectionId);
  return !input.chatSessionId
    && Boolean(claimedConnection)
    && callerHasRoleAtLeast(input.role as AdeRuntimeRole | null | undefined, "cto")
    && isSyntheticCallerId(callerId)
    && Number.isInteger(callerPid)
    && isRunningRemoteRun(callerPid, claimedConnection);
}

/**
 * True when an interactive/terminal CLI caller (not the desktop UI, not an
 * in-DAEX chat, not a DAEX MCP connection, and not an agent/remote-brain
 * identity) invokes a DAEX Cloud action with no chat.
 *
 * Fail-closed: read-only or spoofed MCP callers (which carry a
 * `remoteMcpConnectionId` without passing `isVerifiedAdeMcpWriteRunCaller`)
 * and agent-role shells (`userClient === false`) MUST NEVER be promoted to
 * `viaCli`.
 */
export function canStampViaCli(input: {
  callerIsPerson: boolean;
  chatSessionId: string | null;
  viaAdeMcp: boolean;
  userClient: boolean;
  remoteMcpConnectionId: unknown;
}): boolean {
  return !input.callerIsPerson
    && !input.chatSessionId
    && !input.viaAdeMcp
    && input.userClient
    && !trimmedString(input.remoteMcpConnectionId);
}

/**
 * Strip any caller-supplied `approval` and stamp the host-verified approval
 * record for a DAEX Cloud or Cloud iPhone action.
 */
export function stampCloudApprovalArgs(
  rawArgs: Record<string, unknown>,
  stamp: {
    callerIsPerson: boolean;
    chatSessionId: string | null;
    viaAdeMcp: boolean;
    viaCli?: boolean;
  },
): Record<string, unknown> {
  const { approval: _ignoredApproval, ...cloudArgs } = rawArgs;
  return {
    ...cloudArgs,
    approval: stamp.callerIsPerson
      ? { by: "person" }
      : {
          by: "agent",
          chatSessionId: stamp.chatSessionId,
          ...(stamp.viaAdeMcp ? { viaAdeMcp: true } : {}),
          ...(stamp.viaCli ? { viaCli: true } : {}),
        },
  };
}
