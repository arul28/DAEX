import { crossMachineMoveRelation } from "../../../../desktop/src/shared/crossMachineHandoff";
import { isRemoteWorkLaneId } from "../../../../desktop/src/shared/types/remoteWork";
import type { AdeRuntime } from "../../bootstrap";
import { isRecord } from "../../../../desktop/src/shared/agentObservationNormalizers";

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

/** The copy a call bound for another machine asks to delete (`laneId` null when it is no such id), or null for any other call. */
export function remoteWorkCopyDeleteRequest(
  method: string,
  params: Record<string, unknown>,
): { laneId: string | null; force: boolean } | null {
  if (method !== "ade/actions/call" || params.name !== DELETE_REMOTE_WORK_COPY_TOOL) return null;
  const args = isRecord(params.arguments) ? params.arguments : {};
  const laneId = typeof args.laneId === "string" ? args.laneId.trim() : "";
  return { laneId: isRemoteWorkLaneId(laneId) ? laneId : null, force: args.force === true };
}

/**
 * The parent of a chat or agent CLI, whichever of `runtimes` holds it: a chat
 * can start one in another project, or be started by a scout. A chat knows its
 * own parent; an agent CLI's is on its row.
 */
export function parentSessionLookup(runtimes: readonly AdeRuntime[]): (sessionId: string) => string | null {
  return (sessionId) => {
    for (const runtime of runtimes) {
      const parent = runtime.agentChatService?.getChatParentSessionId(sessionId)
        ?? runtime.sessionService.get(sessionId)?.orchestrationParentSessionId
        ?? null;
      if (parent) return parent;
    }
    return null;
  };
}

/** Who may delete a chat's copy: that chat, a chat above it (its parent, that one's parent, …), or the person. */
export function mayDeleteRemoteWorkCopy(args: {
  person: boolean;
  callerChatSessionId: string | null;
  /**
   * The chat on this machine nearest the copy's owner: the owner itself where
   * it runs, or the chat that started it where the copy is. Null when there is none.
   */
  nearestChatSessionId: string | null;
  parentSessionIdFor: (sessionId: string) => string | null;
}): boolean {
  if (args.person) return true;
  return crossMachineMoveRelation(args.callerChatSessionId, args.nearestChatSessionId, args.parentSessionIdFor) !== "other";
}

export const REMOTE_WORK_COPY_NOT_YOURS =
  "That code belongs to another chat. Only that chat, the chat that started it, or the person can delete it.";
