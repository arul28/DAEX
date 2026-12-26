/**
 * DAEX Upstream's routes: `/upstream` (the page), `/upstream/tasks` (every
 * open task), `/upstream/add` (a project joins),
 * `/upstream/:owner/:name/:number` (one issue, ready to launch), and `…/chat/:laneId[/:sessionId]` (a chat of the task on that issue).
 *
 * An Upstream task never opens a project tab: the repository is somebody
 * else's. Every click on such a chat, from a list, a notification or a link,
 * asks `upstreamChatRouteOf` first.
 */
import type { CloudAccountState } from "../../../account-directory/src/cloud/contract";

export const UPSTREAM_ROUTE = "/upstream";
export const UPSTREAM_TASKS_ROUTE = "/upstream/tasks";
export const UPSTREAM_ADD_ROUTE = "/upstream/add";

export type UpstreamIssueRef = { repo: string; number: number };
/** A chat of a task. The task's lane has the id of its first chat. */
export type UpstreamChatRef = UpstreamIssueRef & { laneId: string; sessionId: string };

/** An issue's name on GitHub, and its key in every list here. */
export function upstreamIssueKey({ repo, number }: UpstreamIssueRef): string {
  return `${repo}#${number}`;
}

export function isUpstreamRoute(pathname: string): boolean {
  return pathname === UPSTREAM_ROUTE || pathname.startsWith(`${UPSTREAM_ROUTE}/`);
}

export function upstreamIssueRoute({ repo, number }: UpstreamIssueRef): string {
  return `${UPSTREAM_ROUTE}/${repo}/${number}`;
}

export function upstreamIssueOfRoute(pathname: string): UpstreamIssueRef | null {
  const match = /^\/upstream\/([\w.-]+\/[\w.-]+)\/([1-9]\d{0,8})\/?$/.exec(pathname);
  return match ? { repo: match[1]!, number: Number(match[2]) } : null;
}

export function upstreamChatRoute(task: UpstreamIssueRef & { laneId: string }, sessionId?: string | null): string {
  const first = `${upstreamIssueRoute(task)}/chat/${encodeURIComponent(task.laneId)}`;
  return sessionId && sessionId !== task.laneId ? `${first}/${encodeURIComponent(sessionId)}` : first;
}

export function upstreamChatOfRoute(pathname: string): UpstreamChatRef | null {
  const match = /^\/upstream\/([\w.-]+\/[\w.-]+)\/([1-9]\d{0,8})\/chat\/([\w-]+)(?:\/([\w-]+))?\/?$/.exec(pathname);
  return match ? { repo: match[1]!, number: Number(match[2]), laneId: match[3]!, sessionId: match[4] ?? match[3]! } : null;
}

/** Where a chat opens when it belongs to one of the account's Upstream tasks, else null. */
export function upstreamChatRouteOf(
  upstream: CloudAccountState["upstream"],
  chat: { sessionId?: string | null; laneId?: string | null },
): string | null {
  const task = upstream?.chats.find((entry) => entry.laneId === chat.laneId || entry.laneId === chat.sessionId);
  return task ? upstreamChatRoute(task, chat.sessionId) : null;
}
