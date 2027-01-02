/**
 * A `@cloud:` tag the person typed is their yes to what it names, so that start
 * shows no card (`decide` in `cloudAgentActions.ts` reads it).
 *
 * - Only the person's own new writing counts: never an agent, an automation, a
 *   guest, an outside app, or what they quoted. A message with no marks is not
 *   enough, because an agent's shell can send one: the host says which text a
 *   person typed (`expectTypedCloudTags`), and each text counts once.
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
  /** The signed-in account. */
  account: string;
  messageId?: string;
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

/** Tags a person typed whose message hasn't reached its chat yet: when they typed each set, by chat. */
const typedByChat = new Map<string, Map<string, number>>();
/** The client ids of those messages: a repeated send is the same words. */
const typedSends = new Set<string>();
const tagsKey = (tags: readonly CloudTagAsk[]): string => tags.map((tag) => tag.token).sort().join(" ");

/** The host knows that a person typed this text, which is on its way into the chat. */
export function expectTypedCloudTags(input: { chatSessionId: string; text: string; sendId?: string | null; now?: number }): void {
  const tags = cloudTagsOf(input.text);
  if (!tags.length) return;
  const sendId = input.sendId ? `${input.chatSessionId}:${input.sendId}` : null;
  if (sendId && typedSends.has(sendId)) return;
  if (sendId) typedSends.add(sendId);
  if (typedSends.size > MAX_SCOPES) typedSends.delete(typedSends.values().next().value!);
  const typed = typedByChat.get(input.chatSessionId) ?? new Map<string, number>();
  typed.set(tagsKey(tags), input.now ?? Date.now());
  if (typed.size > MAX_GRANTS) typed.delete(typed.keys().next().value!);
  typedByChat.delete(input.chatSessionId);
  typedByChat.set(input.chatSessionId, typed);
  if (typedByChat.size > MAX_SCOPES) typedByChat.delete(typedByChat.keys().next().value!);
}

/** That message never reached its chat: it was cancelled or dropped. */
export function forgetTypedCloudTags(input: { chatSessionId: string; text: string }): void {
  typedByChat.get(input.chatSessionId)?.delete(tagsKey(cloudTagsOf(input.text)));
}

type CloudTagMessage = {
  chatSessionId: string;
  laneId?: string | null;
  /** A chat outside a project (personal chats, bots) shares no lane computer. */
  projectRoot?: string | null;
  account: string | null;
  text: string;
  metadata?: AgentChatEventMetadata | null;
  /** The same message again counts once. */
  messageId?: string | null;
  now?: number;
};

/** Keeps the tags of a message that reached its chat, when a person typed it. They count from when they typed it. */
export function recordTypedCloudTags(input: CloudTagMessage): CloudTagGrant[] {
  const typed = typedByChat.get(input.chatSessionId);
  const key = typed ? tagsKey(cloudTagsOf(input.text)) : "";
  const typedAt = typed?.get(key);
  if (typedAt === undefined || !isNewWritingOfPerson(input.metadata)) return [];
  typed!.delete(key);
  return recordCloudMentionPreApprovals({ ...input, now: typedAt });
}

/** Keeps the tags of one message that the host knows a person sent. */
export function recordCloudMentionPreApprovals(input: CloudTagMessage): CloudTagGrant[] {
  const chatId = input.chatSessionId.trim();
  const { account, messageId } = input;
  if (!chatId || !account || isPlainPromptMessage(input.metadata) || !isNewWritingOfPerson(input.metadata)) return [];
  if (messageId && grantsByScope.get(`chat:${chatId}`)?.some((old) => old.messageId === messageId)) return [];
  const now = input.now ?? Date.now();
  const grants = cloudTagsOf(input.text).map((tag): CloudTagGrant => ({ ...tag, grantedAt: now, account, ...(messageId ? { messageId } : {}) }));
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
    if (grant.account !== account) return false;
    if (grant.os === "mac") return !input.newMac || !grant.newMac || grant.newMac === input.newMac;
    const limit = grant.size ? cloudShapeOfSizeId(grant.size) : input.defaultShape;
    return Boolean(limit && target.shape && cloudShapeHolds(limit, target.shape));
  };
  const scopes = [...input.chatSessionIds.map((id) => `chat:${id}`), ...(target.sharedLaneId ? [`lane:${target.sharedLaneId}`] : [])];
  const grant = scopes.flatMap((scope) => grantsByScope.get(scope) ?? []).filter(covers).sort((a, b) => b.grantedAt - a.grantedAt)[0] ?? null;
  if (grant && input.newMac) grant.newMac = input.newMac;
  return grant;
}

/** That launch made no Mac: its tag can start another one. */
export function releaseCloudTagGrant(launchId: string): void {
  for (const grants of grantsByScope.values()) {
    for (const grant of grants) if (grant.newMac === launchId) delete grant.newMac;
  }
}

/** For tests. */
export function clearCloudRunnerMentionPreApprovals(): void {
  typedByChat.clear();
  typedSends.clear();
  grantsByScope.clear();
}
