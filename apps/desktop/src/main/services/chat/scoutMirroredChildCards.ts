import type { PendingInputRequest } from "../../../shared/types";

const MIRRORED_CHILD_CARD_PREFIX = "child_card:";

/**
 * Stable itemId for a blocking pending-input card mirrored from a scout's
 * child subagent chat into the parent scout's composer queue.
 */
export function mirroredChildCardItemId(childSessionId: string, childItemId: string): string {
  return `${MIRRORED_CHILD_CARD_PREFIX}${encodeURIComponent(childSessionId)}:${childItemId}`;
}

/** Parses a mirrored child card itemId back into its owning child session and item id. */
export function parseMirroredChildCardItemId(
  itemId: string,
): { childSessionId: string; childItemId: string } | null {
  if (!itemId.startsWith(MIRRORED_CHILD_CARD_PREFIX)) return null;
  const rest = itemId.slice(MIRRORED_CHILD_CARD_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  try {
    const childSessionId = decodeURIComponent(rest.slice(0, sep)).trim();
    const childItemId = rest.slice(sep + 1).trim();
    return childSessionId && childItemId ? { childSessionId, childItemId } : null;
  } catch {
    return null;
  }
}

/** Decorates a child's pending-input request with the mirrored itemId and subagent attribution. */
export function buildMirroredChildPendingRequest(
  childSessionId: string,
  childTitle: string,
  request: PendingInputRequest,
): PendingInputRequest {
  const rawItemId = (request.itemId ?? request.requestId).trim();
  const mirroredId = mirroredChildCardItemId(childSessionId, rawItemId);
  return {
    ...request,
    requestId: mirroredId,
    itemId: mirroredId,
    // Decoupled from the parent scout's own turn so a scout `done` event
    // never sweeps an unrelated child's still-open card.
    turnId: null,
    subagent: {
      key: childSessionId,
      name: childTitle.trim() || "Subagent",
      background: true,
    },
  };
}
