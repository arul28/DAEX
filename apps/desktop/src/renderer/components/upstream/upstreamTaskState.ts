import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { CloudUpstreamHome, CloudUpstreamIssue, CloudUpstreamTask } from "../../../../../account-directory/src/cloud/contract";
import { activityBoardColumn } from "../../../shared/attention/activityBoardColumn";
import type { AttentionItem } from "../../../shared/types/attention";
import { useActivityStore } from "../../state/activityStore";
import { chatLaunchStore } from "../../state/chatLaunchStore";
import { activityCardPreview, activityItemFailed } from "../activity/activityPresentation";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { upstreamChatRoute, upstreamIssueKey, type UpstreamIssueRef } from "../../../shared/upstreamRoutes";

/** A task and its chat, as Activity knows it. The chat is null while its computer never reported one here. */
export type UpstreamTaskView = { task: CloudUpstreamTask; chat: AttentionItem | null; state: UpstreamTaskState };

export type UpstreamTaskState =
  /** Activity did not answer yet, so nothing says how the chat goes. */
  | "checking"
  /** Its computer is on its way: no agent works yet. */
  | "starting"
  /** The launch failed. The chat page has the reason, Retry and Cancel. */
  | "not_started"
  | "working"
  | "needs_you"
  /** The agent stopped with an error. */
  | "failed"
  /** The agent stopped, and there is no pull request. */
  | "ready"
  /** The chat is snoozed, or nothing reports it. */
  | "resting"
  | "draft"
  | "review"
  | "merged"
  | "closed";

export const UPSTREAM_TASK_STATE_TEXT: Record<UpstreamTaskState, string> = {
  checking: "Checking",
  starting: "Starting",
  not_started: "Couldn't start",
  working: "Working",
  needs_you: "Needs you",
  failed: "Failed",
  ready: "Ready to check",
  resting: "Resting",
  draft: "Draft",
  review: "In review",
  merged: "Merged",
  closed: "Closed",
};

const NO_ITEMS: AttentionItem[] = [];

/** A new chat reports itself to Activity well within this time. */
const FIRST_REPORT_MS = 10 * 60_000;

/**
 * `launch`: how this window sees the task's launch, which is newer than what the page read.
 * `answered`: Activity was read, or could not be: a chat that is missing is then really missing.
 */
function stateOf(task: CloudUpstreamTask, chat: AttentionItem | null, launch: CloudUpstreamTask["launch"], answered: boolean): UpstreamTaskState {
  if (task.pull?.state === "merged") return "merged";
  if (task.pull?.state === "closed") return "closed";
  const column = chat ? activityBoardColumn(chat) : null;
  if (column === "needs_you") return activityItemFailed(chat!) ? "failed" : "needs_you";
  if (column === "working") return "working";
  if (task.pull) return task.pull.state === "draft" ? "draft" : "review";
  if (column) return column === "done" ? "ready" : "resting";
  if (launch === "failed") return "not_started";
  if (launch === "starting") return "starting";
  if (!answered) return "checking";
  return Date.now() - task.startedAt < FIRST_REPORT_MS ? "starting" : "resting";
}

/** The chat says how the task goes while it moves; after that, the pull request does. */
export function upstreamTaskChatMoves({ chat, state }: UpstreamTaskView): boolean {
  return chat != null && isUpstreamTaskOpen(state) && state !== "review" && state !== "draft";
}

/** A task that still asks something of the person or the project. */
export function isUpstreamTaskOpen(state: UpstreamTaskState): boolean {
  return state !== "merged" && state !== "closed";
}

/** The agent is done and its pull request is open: the next word is the project's. A draft still waits for the person. */
export function upstreamTaskWaitsForMerge(state: UpstreamTaskState): boolean {
  return state === "review";
}

/** A task that waits for the person before anything else happens. */
const asksPerson = (state: UpstreamTaskState): boolean => state === "needs_you" || state === "failed" || state === "not_started";

/** The person's tasks with their chats: what needs them first, then the newest. */
export function useUpstreamTasks(tasks: readonly CloudUpstreamTask[]): UpstreamTaskView[] {
  const lanes = useMemo(() => new Set(tasks.map((task) => task.laneId)), [tasks]);
  // Only these tasks' rows: every other chat's activity leaves the page alone.
  const items = useActivityStore(useShallow((state) => (lanes.size
    ? Object.values(state.itemsById).filter((item) => laneOfTaskChat(item, lanes) != null)
    : NO_ITEMS)));
  const answered = useActivityStore((state) => state.generatedAt !== null || state.availability !== null);
  const phases = useStore(chatLaunchStore, useShallow((state) => tasks.map((task) => state.entries[task.laneId]?.snapshot.phase ?? null)));
  return useMemo(() => {
    const chats = new Map<string, AttentionItem>();
    for (const item of items) {
      const laneId = laneOfTaskChat(item, lanes)!;
      const known = chats.get(laneId);
      if (!known || item.updatedAt > known.updatedAt) chats.set(laneId, item);
    }
    return tasks
      .map((task, index) => {
        const chat = chats.get(task.laneId) ?? null;
        const phase = phases[index];
        const launch = phase === "failed" ? "failed" : phase === "running" || phase === "awaiting-client" ? "starting" : task.launch;
        return { task, chat, state: stateOf(task, chat, launch, answered) };
      })
      .sort((a, b) => Number(asksPerson(b.state)) - Number(asksPerson(a.state)) || b.task.startedAt - a.task.startedAt);
  }, [answered, items, lanes, phases, tasks]);
}

/** A computer tells the server about its new pull request a moment after the chat stops. */
const MOVED_READ_MS = 6_000;

/** While a pull request is open, the page looks for its merge this often. The server asks GitHub at most every 30 seconds. */
const PULL_READ_MS = 35_000;

/** An agent stopped, or asked something: the pull requests are read again, once. While one is open, or a launch is on its way, now and then. */
export function useReadWhenTasksMove(tasks: readonly UpstreamTaskView[], read: () => void): void {
  const visible = useDocumentVisible();
  const watched = visible && tasks.some(({ task, state }) => isUpstreamTaskOpen(state) && (task.pull != null || state === "starting"));
  useEffect(() => {
    if (!watched) return undefined;
    const timer = window.setInterval(read, PULL_READ_MS);
    return () => window.clearInterval(timer);
  }, [read, watched]);

  const states = tasks.map((view) => `${view.task.laneId}:${view.chat ? activityBoardColumn(view.chat) : ""}`).join(" ");
  const seen = useRef(states);
  useEffect(() => {
    if (seen.current === states) return undefined;
    seen.current = states;
    const timer = window.setTimeout(read, MOVED_READ_MS);
    return () => window.clearTimeout(timer);
  }, [read, states]);
}

/**
 * The task's lane when the item is a chat of it. The first chat has the id of
 * its lane (the launch's id), and an item of a chat at rest can come without its lane.
 */
function laneOfTaskChat(item: AttentionItem, lanes: ReadonlySet<string>): string | null {
  // A terminal the person opened beside the chat can come as an item of its own.
  if (item.kind !== "agent" || item.provider?.toLowerCase() === "shell") return null;
  if (item.laneId != null && lanes.has(item.laneId)) return item.laneId;
  return item.destination.kind === "session" && lanes.has(item.destination.sessionId) ? item.destination.sessionId : null;
}

/**
 * What the agent said last, while the chat says how the task goes. Before it says
 * something, Activity gives the chat's own name, which says nothing beside the task.
 */
export function upstreamTaskNote(view: UpstreamTaskView): string | null {
  const note = view.chat && upstreamTaskChatMoves(view) ? activityCardPreview(view.chat, false) : null;
  return note && !note.includes(view.chat!.title) ? note : null;
}

/** The task's chat, in this tab: the newest one Activity knows, else the first. */
export function upstreamTaskRoute({ task, chat }: UpstreamTaskView): string {
  return upstreamChatRoute(task, chat?.destination.kind === "session" ? chat.destination.sessionId : null);
}

/** The issues a person can start now. */
export function startableUpstreamIssues(home: CloudUpstreamHome): CloudUpstreamIssue[] {
  const mine = new Set(home.tasks.filter((task) => task.pull?.state !== "closed").map(upstreamIssueKey));
  return home.issues.filter((issue) => issue.taken === null && !mine.has(upstreamIssueKey(issue)));
}

/** One of these at random, never the one already in front while there is another. */
export function randomUpstreamIssue(issues: readonly CloudUpstreamIssue[], except?: UpstreamIssueRef | null): CloudUpstreamIssue | null {
  const others = except ? issues.filter((issue) => issue.repo !== except.repo || issue.number !== except.number) : issues;
  const pool = others.length ? others : issues;
  return pool[Math.floor(Math.random() * pool.length)] ?? null;
}

/**
 * A few issues to pick up, from as many projects as there are. Drawn, so not
 * everyone gets the same ones; one `seed` keeps the draw while the page is read again.
 */
export function suggestedUpstreamIssues(issues: readonly CloudUpstreamIssue[], count: number, seed: number): CloudUpstreamIssue[] {
  const turns = new Map<string, number>();
  return issues
    .map((issue) => ({ issue, place: placeOf(`${seed} ${upstreamIssueKey(issue)}`) }))
    .sort((a, b) => a.place - b.place)
    .map((entry) => {
      const turn = turns.get(entry.issue.repo) ?? 0;
      turns.set(entry.issue.repo, turn + 1);
      return { ...entry, turn };
    })
    .sort((a, b) => a.turn - b.turn || a.place - b.place)
    .slice(0, count)
    .map((entry) => entry.issue);
}

/** An even spread of numbers from texts (FNV-1a). */
function placeOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}
