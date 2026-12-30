import { APPLE_PLAN_CARD_METADATA_KEY, readApplePlanCard } from "../../../shared/applePlan";
import { readRecord } from "../../../shared/guards";
import type { PendingInputRequest } from "../../../shared/types";

// These waits can only be resolved on the child's own surface. A mirror
// navigates there, never synthesizes an approval or forwards a login code.
export function cliChildWaitRequest(childId: string, itemId: string, title: string): PendingInputRequest {
  return {
    requestId: itemId, itemId, title, description: title, source: "ade", kind: "structured_question",
    questions: [{ id: "open", header: "Needs you", question: title, allowsFreeform: false }],
    allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false,
    providerMetadata: { cliWaitSessionId: childId },
  };
}

/** Only routing information travels with a child card. The live PTY, its
 * output and the browser link stay between the computer and the person. */
export function claudeCloudSignInRequest(instanceId: string, {
  provider = "claude",
  launchId,
  accountId,
  machineKey,
  itemId = (provider === "codex" ? "codex_cloud_sign_in:" : "claude_cloud_sign_in:") + (launchId ?? instanceId),
}: { provider?: "claude" | "codex"; launchId?: string; accountId?: string | null; machineKey?: string | null; itemId?: string } = {}) {
  const label = provider === "codex" ? "Codex" : "Claude";
  const title = `Sign in to ${label}`;
  const question = launchId ? `${label} needs a sign-in on the new cloud computer.` : `${label} needs you to sign in again on this computer.`;
  return {
    requestId: itemId, itemId, source: "ade", kind: "structured_question", title, description: question,
    questions: [{ id: "login", header: title, question, allowsFreeform: false,
      options: [{ label: title, value: "verified" }] }],
    blocking: true, allowsFreeform: false, canProceedWithoutAnswer: false, turnId: null,
    providerMetadata: { claude_cloud_sign_in: { provider, instanceId, launchId, accountId, machineKey } },
  } satisfies PendingInputRequest;
}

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
  const name = childTitle.trim() || "Subagent";
  // A child on another computer does not know it is a helper, so its "Where
  // should it run?" card would read as this chat's own question.
  const where = readApplePlanCard(request)?.where;
  const plan = readRecord(request.providerMetadata?.[APPLE_PLAN_CARD_METADATA_KEY]);
  const asHelper = where && !where.helper
    ? { [APPLE_PLAN_CARD_METADATA_KEY]: { ...plan, where: { ...readRecord(plan?.where), helper: true, askerName: name } } }
    : null;
  return {
    ...request,
    ...(asHelper ? { providerMetadata: { ...request.providerMetadata, ...asHelper } } : {}),
    requestId: mirroredId,
    itemId: mirroredId,
    // Decoupled from the parent scout's own turn so a scout `done` event
    // never sweeps an unrelated child's still-open card.
    turnId: null,
    subagent: {
      key: childSessionId,
      name,
      background: true,
    },
  };
}

/** The same card one chat further up: a new id, still the words and the name of the chat that asks. */
export function passOnMirroredRequest(viaSessionId: string, request: PendingInputRequest): PendingInputRequest {
  const id = mirroredChildCardItemId(viaSessionId, request.itemId ?? request.requestId);
  return { ...request, requestId: id, itemId: id };
}

/** True for a card a chat passes on for one below it, not one of its own. */
export function isPassedOnCard(childItemId: string): boolean {
  return parseMirroredChildCardItemId(childItemId) !== null;
}

/** A chat's link to the one that started it. `stays`: nobody took it out (`staysWithSpawner`). */
export type ChildCardLink = { parentId: string; subagent: boolean; stays: boolean };

/**
 * Where a child's card shows: in `toId` here, or (`away`) with a parent this
 * service does not have, reached through the last chat of `path`. `path` starts
 * with the chat that asks (or that brought the card here). `fromPeer` (away
 * only): that last chat reports to nobody, so a scout there does not show it.
 */
export type ChildCardRoute = { toId: string; away: boolean; path: readonly string[]; fromPeer?: true };

/**
 * The nearest Lead above a chat, by the crew Work shows under it (`crewOf`): a
 * subagent or a peer nobody took out, at any depth. The chats between show no
 * copy. A scout has only the cards of its own subagents.
 */
export function routeChildCard(
  childId: string,
  link: ChildCardLink | null,
  deps: {
    linkOf(sessionId: string): ChildCardLink | null;
    placeOf(sessionId: string): "lead" | "scout" | "between" | "away" | "none";
  },
  passedOn = false,
): ChildCardRoute | null {
  const path = [childId];
  for (let at = link; at?.stays && !path.includes(at.parentId); at = deps.linkOf(at.parentId)) {
    const place = deps.placeOf(at.parentId);
    if (place === "none" || (place === "scout" && (passedOn || path.length > 1 || !at.subagent))) return null;
    if (place === "away") return { toId: at.parentId, away: true, path, ...(at.subagent ? {} : { fromPeer: true as const }) };
    if (place !== "between") return { toId: at.parentId, away: false, path };
    path.push(at.parentId);
  }
  return null;
}

export function sameChildCardRoute(a: ChildCardRoute, b: ChildCardRoute): boolean {
  // Between two chats here the way does not matter; one elsewhere knows the card by the chat that sent it.
  return a.toId === b.toId && a.away === b.away && (!a.away || a.path.at(-1) === b.path.at(-1));
}
