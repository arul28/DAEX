/**
 * A `@cloud:` tag the person typed is their yes to what it names, so that start
 * shows no card (`decide` in `cloudAgentActions.ts` reads it).
 *
 * - Only the person's own new writing counts: never an agent, an automation, a
 *   guest, an outside app, or what they quoted.
 * - It covers the account that was signed in, this chat, the helpers under it,
 *   and, for the computer a lane shares, that lane.
 * - Linux: up to the tagged size, or the account's default size when none is
 *   named. A Mac costs much more: one new Mac for each tag.
 * - A newer "no, only my computers" beats it.
 *
 * In memory: after a restart DAEX asks again.
 */
import { cloudShapeHolds, type CloudComputerOs, type CloudComputerShape } from "../../../../../account-directory/src/cloud/contract";
import { isNewWritingOfPerson } from "../../../shared/chatMessageAuthorship";
import { cloudTagsOf, type CloudTagAsk } from "../../../shared/cloudMentions";
import { cloudShapeOfSizeId } from "../../../shared/cloudTiers";
import { isPlainPromptMessage } from "../../../shared/messageAuthor";
import type { AgentChatEventMetadata } from "../../../shared/types/chat";
import { runnerScopeOfProjectRoot } from "./cloudRunnerLaneResolver";

export type CloudTagGrant = CloudTagAsk & {
  grantedAt: number;
  /** The signed-in account. Null: not known then. */
  account: string | null;
  /** The launch this Mac tag was used for. */
  newMac?: string;
};

/** What an agent wants to start, for the tag that may cover it. */
export type CloudTagTarget = {
  os: CloudComputerOs;
  /** Null: not known, so only a Mac tag can cover it. */
  shape: CloudComputerShape | null;
  /** The lane whose shared computer it is. */
  sharedLaneId?: string | null;
};

const GRANT_MS = 24 * 60 * 60_000;
const MAX_SCOPES = 512;
const MAX_GRANTS = 16;

/** By `chat:<id>` or `lane:<id>`, for every action bundle in this process. */
const grantsByScope = new Map<string, CloudTagGrant[]>();

/** Keeps the tags of one message the person sent. */
export function recordCloudMentionPreApprovals(input: {
  chatSessionId: string;
  laneId?: string | null;
  /** A chat outside a project (personal chats, bots) shares no lane computer. */
  projectRoot?: string | null;
  account?: string | null;
  text: string;
  metadata?: AgentChatEventMetadata | null;
  now?: number;
}): CloudTagGrant[] {
  const chatId = input.chatSessionId.trim();
  if (!chatId || isPlainPromptMessage(input.metadata) || !isNewWritingOfPerson(input.metadata)) return [];
  const now = input.now ?? Date.now();
  const grants = cloudTagsOf(input.text).map((tag): CloudTagGrant => ({ ...tag, grantedAt: now, account: input.account ?? null }));
  if (!grants.length) return [];
  const inProject = !input.projectRoot || runnerScopeOfProjectRoot(input.projectRoot) === "project";
  const laneId = inProject ? input.laneId?.trim() : null;
  for (const scope of [`chat:${chatId}`, ...(laneId ? [`lane:${laneId}`] : [])]) {
    const older = (grantsByScope.get(scope) ?? []).filter((old) => !grants.some((grant) => grant.token === old.token));
    grantsByScope.delete(scope);
    grantsByScope.set(scope, [...older, ...grants].slice(-MAX_GRANTS));
    if (grantsByScope.size > MAX_SCOPES) grantsByScope.delete(grantsByScope.keys().next().value!);
  }
  return grants;
}

/** The newest tag that covers this start. `newMac`: the launch of a new Mac, which uses its tag up. */
export function takeCloudTagGrant(input: {
  chatSessionIds: readonly string[];
  target: CloudTagTarget;
  account: string;
  defaultShape: CloudComputerShape | null;
  /** The account's last "no": only a tag after it counts. */
  after: number | null;
  newMac?: string | null;
  now?: number;
}): CloudTagGrant | null {
  const { target, account, after } = input;
  const since = Math.max((input.now ?? Date.now()) - GRANT_MS, (after ?? -1) + 1);
  const covers = (grant: CloudTagGrant): boolean => {
    if (grant.os !== target.os || grant.grantedAt < since) return false;
    if (grant.account !== null && grant.account !== account) return false;
    if (grant.os === "mac") return !input.newMac || !grant.newMac || grant.newMac === input.newMac;
    const limit = grant.size ? cloudShapeOfSizeId(grant.size) : input.defaultShape;
    return Boolean(limit && target.shape && cloudShapeHolds(limit, target.shape));
  };
  const scopes = [...input.chatSessionIds.map((id) => `chat:${id}`), ...(target.sharedLaneId ? [`lane:${target.sharedLaneId}`] : [])];
  const grant = scopes.flatMap((scope) => grantsByScope.get(scope) ?? []).filter(covers).sort((a, b) => b.grantedAt - a.grantedAt)[0] ?? null;
  if (grant && input.newMac) grant.newMac = input.newMac;
  return grant;
}

/** For tests. */
export function clearCloudRunnerMentionPreApprovals(): void {
  grantsByScope.clear();
}
