/**
 * Who owns a borrowed DAEX Cloud runner for one trusted requester: the
 * requester's lane when the brain resolves its chat into a lane, else that
 * chat alone. The resolver is trusted host wiring, never an action argument:
 * null is a confirmed personal/non-lane chat, and an unknown chat throws so
 * callers fail closed.
 */

export type CloudRunnerLaneResolver = (chatSessionId: string) => Promise<string | null>;

export type CloudRunnerOwner = {
  chatSessionId: string;
  /** null: confirmed personal/non-lane chat, so ownership stays per chat. */
  laneId: string | null;
};

export async function resolveCloudRunnerOwner(
  chatSessionId: string,
  resolveRunnerLaneId: CloudRunnerLaneResolver | null | undefined,
  onError?: (error: unknown) => void,
): Promise<CloudRunnerOwner> {
  if (!resolveRunnerLaneId) return { chatSessionId, laneId: null };
  let laneId: unknown;
  try {
    laneId = await resolveRunnerLaneId(chatSessionId);
  } catch (error) {
    onError?.(error);
    throw error;
  }
  if (laneId === null) return { chatSessionId, laneId: null };
  if (typeof laneId !== "string" || !laneId.trim()) {
    const error = new Error(`Couldn't confirm whether chat ${chatSessionId} belongs to a lane.`);
    onError?.(error);
    throw error;
  }
  return { chatSessionId, laneId: laneId.trim() };
}

/**
 * A machine is owned by a lane (`runnerLaneId`) or, for legacy rows, by one
 * chat (`runnerChatId`). A lane requester still sees its own chat's legacy
 * rows, but never another lane member's, and never lets a personal chat claim
 * a lane-owned runner.
 */
export function runnerOwnedBy(
  owner: CloudRunnerOwner,
  box: { runnerChatId?: string | null; runnerLaneId?: string | null },
): boolean {
  const laneId = typeof box.runnerLaneId === "string" && box.runnerLaneId.trim() ? box.runnerLaneId.trim() : null;
  if (owner.laneId && laneId === owner.laneId) return true;
  return laneId === null && box.runnerChatId === owner.chatSessionId;
}

/** Launch facts echo the same owner; legacy facts carry only the requesting chat. */
export function runnerFactsMatchOwner(
  owner: CloudRunnerOwner,
  facts: { chatSessionId?: string | null; runnerLaneId?: string | null } | null | undefined,
): boolean {
  if (!facts) return true;
  const laneId = typeof facts.runnerLaneId === "string" && facts.runnerLaneId.trim() ? facts.runnerLaneId.trim() : null;
  const chatId = typeof facts.chatSessionId === "string" ? facts.chatSessionId : null;
  if (owner.laneId) return laneId === owner.laneId || (laneId === null && chatId === owner.chatSessionId);
  return laneId === null && chatId === owner.chatSessionId;
}

/** Owner part of an in-flight runner key: all chats in one lane share a flight, personal chats do not. */
export function runnerFlightOwnerKey(owner: CloudRunnerOwner): string {
  return owner.laneId ? `lane:${owner.laneId}` : `chat:${owner.chatSessionId}`;
}
