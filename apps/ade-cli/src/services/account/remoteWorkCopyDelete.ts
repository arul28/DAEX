import { crossMachineMoveRelation } from "../../../../desktop/src/shared/crossMachineHandoff";
import { isRemoteWorkLaneId } from "../../../../desktop/src/shared/types/remoteWork";

/**
 * Deleting one chat's work copy by its id (`daex shell clean remote-work-…`).
 *
 * The id is the same on every machine the chat worked on, so it names the
 * chat, and the machine is said apart. With `--machine` the brain the command
 * reached finds that chat among its own, checks who asks, and sends the delete
 * as the chat itself; without it, the machine that holds the copy decides
 * (`delete_remote_work_copy` in `adeRpcServer.ts`).
 */
export const DELETE_REMOTE_WORK_COPY_TOOL = "delete_remote_work_copy";

/** The copy a call bound for another machine asks to delete, or null for any other call. */
export function remoteWorkCopyDeleteRequest(
  method: string,
  params: Record<string, unknown>,
): { laneId: string; force: boolean } | null {
  if (method !== "ade/actions/call" || params.name !== DELETE_REMOTE_WORK_COPY_TOOL) return null;
  const args = params.arguments && typeof params.arguments === "object" ? params.arguments as Record<string, unknown> : {};
  const laneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
  return { laneId: isRemoteWorkLaneId(laneId) ? laneId : "", force: args.force === true };
}

/** Who may delete a chat's copy: that chat, a chat above it (its parent, that one's parent, …), or the person. */
export function mayDeleteRemoteWorkCopy(args: {
  person: boolean;
  callerChatSessionId: string | null;
  /** The chat that owns the copy, as this machine knows it; null when it has no chat here. */
  ownerChatSessionId: string | null;
  parentSessionIdFor: (sessionId: string) => string | null;
}): boolean {
  if (args.person) return true;
  return crossMachineMoveRelation(args.callerChatSessionId, args.ownerChatSessionId, args.parentSessionIdFor) !== "other";
}

export const REMOTE_WORK_COPY_NOT_YOURS =
  "That code belongs to another chat. Only that chat, the chat that started it, or the person can delete it.";
