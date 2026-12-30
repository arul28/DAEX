/**
 * Antigravity's `/swarm`, read for DAEX's Team Board (`chat.getTeamBoard`).
 *
 * `agy acp` carries nothing of a swarm, but agy keeps the whole of it in the
 * coordinator's conversation folder, and its own Swarm UI (the `swarm_board`
 * sidecar) reads the same files (verified against agy 1.5.22 and 1.5.27):
 *
 *   <cliDir>/brain/<coordinatorConversationId>/.system_generated/swarm/
 *     board.jsonl   append-only, one `{seq, agent, text, time, channel?, control?}`
 *                   per line; `time` is local "YYYY-MM-DD HH:MM:SS"; an empty
 *                   or absent `channel` is main; `control` marks a channel change
 *     members.json  `{title, members: {name: {conversation_id, model, role,
 *                   wake_mode, wait_since, last_read_seq, killed, ...}}}`,
 *                   the coordinator included (role "coordinator")
 *     plan.json     optional `{goal: {title, line}, tasks: {name: text},
 *                   threads: [{id, title, goal, tasks: [name]}]}`
 *
 * A member's state is `antigravitySwarmWorkerState`, the same answer the chat's
 * cards and counts use.
 *
 * Every read is read-only and bounded. This module never touches the chat's
 * subagent cards (`antigravityChildWork.ts`).
 */

import path from "node:path";

import { antigravityCliDir } from "../../../ai/antigravityAuth";
import {
  isAgentConversationId,
  type TeamBoardGroup,
  type TeamBoardMember,
  type TeamBoardMemberState,
  type TeamBoardPost,
  type TeamBoardSnapshot,
  type TeamBoardTask,
} from "../../../../../shared/types/teamBoard";
import {
  encodeTeamBoardCursor,
  readJsonlDelta,
  createFileCache,
  boardMentionsOf,
  cursorFilesFor,
  readSmallJsonObjectCached,
  str,
  textField,
  type FilePosition,
  type TeamBoardCursor,
} from "../../teamBoard/teamBoardTail";
import {
  antigravityConversationFile,
  antigravityLogSignature,
  antigravitySwarmMemberRecord,
  antigravitySwarmWorkerState,
  readAntigravityRunState,
  type AntigravityRunState,
  type AntigravitySwarmMemberState,
} from "./antigravitySessionLog";

const BOARD_FILE = "board.jsonl";
/** The newest board bytes a first read returns. */
const BOARD_INITIAL_BYTES = 256 * 1024;
/** The most board bytes one later read returns; the rest comes on the next poll. */
const BOARD_MAX_BYTES = 512 * 1024;
const MEMBERS_MAX_BYTES = 1024 * 1024;
const PLAN_MAX_BYTES = 64 * 1024;
const POST_TEXT_LIMIT = 16_000;
const SHORT_TEXT_LIMIT = 400;
const MAX_MEMBERS = 200;

function antigravitySwarmDir(coordinatorId: string, cliDir: string): string | null {
  if (!isAgentConversationId(coordinatorId)) return null;
  return path.join(cliDir, "brain", coordinatorId, ".system_generated", "swarm");
}

type RawMember = Record<string, unknown>;

function rosterOf(members: Record<string, unknown> | null): Array<[string, RawMember]> {
  const raw = members?.members;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, RawMember] => Boolean(entry[0]) && Boolean(entry[1]) && typeof entry[1] === "object" && !Array.isArray(entry[1]))
    .slice(0, MAX_MEMBERS);
}

/** agy writes local wall-clock times with a space; null when unreadable. */
function antigravityBoardTimeIso(time: unknown): string | null {
  const text = str(time);
  if (!text) return null;
  const ms = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function controlLine(control: Record<string, unknown>): string {
  const op = str(control.op) || "change";
  const channel = str(control.channel);
  const members = Array.isArray(control.members) ? control.members.filter((m): m is string => typeof m === "string") : [];
  const topic = str(control.topic);
  const target = channel ? `#${channel}` : "a channel";
  switch (op) {
    case "create": return topic ? `Opened ${target}: ${topic}` : `Opened ${target}`;
    case "archive": return `Archived ${target}`;
    case "subscribe": return members.length ? `Added ${members.join(", ")} to ${target}` : `Changed who reads ${target}`;
    case "unsubscribe": return members.length ? `Removed ${members.join(", ")} from ${target}` : `Changed who reads ${target}`;
    default: return `${op} ${target}`;
  }
}

function boardPost(line: string, names: readonly string[]): TeamBoardPost | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const seq = Number(record.seq);
  if (!Number.isSafeInteger(seq)) return null;
  const channel = str(record.channel);
  const control = record.control && typeof record.control === "object" && !Array.isArray(record.control)
    ? record.control as Record<string, unknown>
    : null;
  const text = control ? controlLine(control) : textField(record.text, POST_TEXT_LIMIT);
  const mentions = control ? { mentions: [], all: false } : boardMentionsOf(text, names);
  return {
    id: `seq:${seq}`,
    seq,
    author: str(record.agent) || "unknown",
    mentions: mentions.mentions,
    all: mentions.all,
    channel: channel && channel !== "main" ? channel : null,
    summary: null,
    text,
    at: antigravityBoardTimeIso(record.time),
    system: Boolean(control),
  };
}

/**
 * Each member's run state by log and WAL (`antigravityLogSignature`), so a
 * 2 s poll opens a member's log only after agy wrote to it.
 */
const runStateCache = createFileCache<AntigravityRunState | null>({ limit: 256, signature: antigravityLogSignature });

function runState(conversationId: string, cliDir: string): Promise<AntigravityRunState | null> {
  const file = antigravityConversationFile(conversationId, cliDir);
  if (!file) return Promise.resolve(null);
  return runStateCache(file, async () => readAntigravityRunState(file), null);
}

/**
 * The running chat's own answer for a worker (`AcpBackgroundWork.swarmWorkerState`),
 * so the panel and the chat never disagree: it also knows how long the computer slept.
 */
type LiveWorkerState = (conversationId: string) => AntigravitySwarmMemberState | null;

async function memberOf(name: string, raw: RawMember, args: { coordinatorId: string; cliDir: string; activeSince: number; liveState?: LiveWorkerState }): Promise<TeamBoardMember> {
  const role = str(raw.role) || null;
  const conversationId = str(raw.conversation_id);
  const lead = role === "coordinator" || conversationId === args.coordinatorId;
  const record = antigravitySwarmMemberRecord(raw);
  // `antigravityConversationFile` refuses an id that is not one.
  const run = conversationId && !record.removed ? await runState(conversationId, args.cliDir) : null;
  const atMs = run?.atMs ?? null;
  const worker = record.removed
    ?? args.liveState?.(conversationId)
    ?? antigravitySwarmWorkerState(record, run, atMs !== null && atMs >= args.activeSince ? Date.now() - atMs : null);
  const state: TeamBoardMemberState = worker === "working" ? "working" : worker === "parked" ? "waiting" : "retired";
  const readable = Boolean(conversationId) && isAgentConversationId(conversationId) && !lead;
  return {
    name,
    role,
    model: str(raw.model) || str(raw.applied_model) || str(raw.desired_model) || null,
    state,
    lead,
    color: null,
    lastActivityAt: atMs != null ? new Date(atMs).toISOString() : null,
    transcriptId: readable ? conversationId : null,
    transcriptUnavailableReason: readable
      ? null
      : lead
        ? "The coordinator is this chat."
        : "agy recorded no conversation for this member.",
  };
}

const DONE_TAG = /\[done\]/i;
/** Board bytes the `[done]` scan reads per poll; the rest is read on the next. */
const DONE_SCAN_BYTES = 1024 * 1024;
const DONE_SCAN_READS_PER_POLL = 8;
const DONE_TRACKER_LIMIT = 64;

/**
 * Who has posted `[done]` on a board, kept per board file and read on from
 * where the last scan stopped. agy's workers post `[done]` when their piece
 * is finished and the plan file carries no status, so this is what marks a
 * task done, also when that post is older than the posts the view holds.
 */
const doneTrackers = new Map<string, { position: FilePosition; authors: Set<string> }>();

async function doneAuthors(boardFile: string): Promise<Set<string>> {
  let tracker = doneTrackers.get(boardFile) ?? { position: { offset: 0, head: null }, authors: new Set<string>() };
  for (let read = 0; read < DONE_SCAN_READS_PER_POLL; read++) {
    const delta = await readJsonlDelta(boardFile, tracker.position, { initialBytes: DONE_SCAN_BYTES, maxBytes: DONE_SCAN_BYTES });
    if (!delta) {
      doneTrackers.delete(boardFile);
      return new Set();
    }
    // A rewritten board is scanned again from its start.
    if (delta.reset) {
      tracker = { position: { offset: 0, head: null }, authors: new Set() };
      continue;
    }
    for (const line of delta.lines) {
      if (!DONE_TAG.test(line)) continue;
      try {
        const post = JSON.parse(line) as { agent?: unknown; text?: unknown; control?: unknown };
        if (!post.control && typeof post.text === "string" && DONE_TAG.test(post.text)) {
          const author = str(post.agent);
          if (author) tracker.authors.add(author);
        }
      } catch {
        // A malformed line, or the leftover piece of a skipped over-long line, is ignored.
      }
    }
    const caughtUp = delta.next.offset === tracker.position.offset;
    tracker.position = delta.next;
    if (caughtUp || !delta.lines.length) break;
  }
  doneTrackers.delete(boardFile);
  doneTrackers.set(boardFile, tracker);
  if (doneTrackers.size > DONE_TRACKER_LIMIT) doneTrackers.delete(doneTrackers.keys().next().value!);
  return tracker.authors;
}

function planOf(plan: Record<string, unknown> | null, members: readonly TeamBoardMember[], done: ReadonlySet<string>): {
  goal: TeamBoardSnapshot["goal"];
  tasks: TeamBoardTask[];
  groups: TeamBoardGroup[];
} {
  const goalRaw = plan?.goal && typeof plan.goal === "object" && !Array.isArray(plan.goal) ? plan.goal as Record<string, unknown> : null;
  const goalTitle = textField(goalRaw?.title, SHORT_TEXT_LIMIT);
  const goal = goalTitle ? { title: goalTitle, line: textField(goalRaw?.line, SHORT_TEXT_LIMIT) || null } : null;
  const byName = new Map(members.map((member) => [member.name, member]));
  const tasksRaw = plan?.tasks && typeof plan.tasks === "object" && !Array.isArray(plan.tasks) ? plan.tasks as Record<string, unknown> : {};
  const tasks: TeamBoardTask[] = Object.entries(tasksRaw)
    .filter(([, title]) => typeof title === "string" && title.trim())
    .slice(0, MAX_MEMBERS)
    .map(([owner, title]) => {
      const state = byName.get(owner)?.state;
      return {
        id: owner,
        title: textField(title, SHORT_TEXT_LIMIT),
        // The board, not the plan, carries status: the owner's `[done]` post,
        // else its run. A retired owner did not necessarily finish.
        status: done.has(owner) ? "completed" : state === "working" ? "in_progress" : "other",
        owner,
      };
    });
  const groups: TeamBoardGroup[] = (Array.isArray(plan?.threads) ? plan.threads : [])
    .filter((thread): thread is Record<string, unknown> => Boolean(thread) && typeof thread === "object" && !Array.isArray(thread))
    .slice(0, 12)
    .map((thread, index) => ({
      id: str(thread.id) || `group-${index}`,
      title: textField(thread.title, SHORT_TEXT_LIMIT) || "Untitled",
      goal: textField(thread.goal, SHORT_TEXT_LIMIT) || null,
      taskIds: Array.isArray(thread.tasks) ? thread.tasks.filter((t): t is string => typeof t === "string").slice(0, MAX_MEMBERS) : [],
    }));
  return { goal, tasks, groups };
}

/** The conversation ids on this swarm's roster (for transcript reads); empty when there is no swarm. */
export async function antigravitySwarmMemberIds(coordinatorId: string, cliDir = antigravityCliDir()): Promise<Set<string>> {
  const dir = antigravitySwarmDir(coordinatorId, cliDir);
  const ids = new Set<string>();
  if (!dir) return ids;
  for (const [, raw] of rosterOf(await readSmallJsonObjectCached(path.join(dir, "members.json"), MEMBERS_MAX_BYTES))) {
    const id = str(raw.conversation_id);
    if (id && id !== coordinatorId && isAgentConversationId(id)) ids.add(id);
  }
  return ids;
}

/**
 * The swarm this Antigravity conversation coordinates; null when it has none.
 * `cursor` is the decoded cursor of an earlier read.
 */
export async function readAntigravitySwarmBoard(args: {
  coordinatorId: string;
  cursor: TeamBoardCursor | null;
  /**
   * When the process that runs these workers opened. A worker with no step
   * since then is not working, whatever its log ends on.
   */
  activeSince: number;
  liveState?: LiveWorkerState;
  cliDir?: string;
}): Promise<TeamBoardSnapshot | null> {
  const cliDir = args.cliDir ?? antigravityCliDir();
  const dir = antigravitySwarmDir(args.coordinatorId, cliDir);
  if (!dir) return null;
  const [membersFile, planFile, board] = await Promise.all([
    readSmallJsonObjectCached(path.join(dir, "members.json"), MEMBERS_MAX_BYTES),
    readSmallJsonObjectCached(path.join(dir, "plan.json"), PLAN_MAX_BYTES),
    readJsonlDelta(path.join(dir, BOARD_FILE), cursorFilesFor(args.cursor, args.coordinatorId)?.[BOARD_FILE], {
      initialBytes: BOARD_INITIAL_BYTES,
      maxBytes: BOARD_MAX_BYTES,
    }),
  ]);
  const roster = rosterOf(membersFile);
  if (!roster.length && !board) return null;
  const members = (await Promise.all(roster.map(([name, raw]) => memberOf(name, raw, { coordinatorId: args.coordinatorId, cliDir, activeSince: args.activeSince, liveState: args.liveState }))))
    .sort((a, b) => Number(b.lead) - Number(a.lead));
  const names = members.map((member) => member.name);
  const posts = (board?.lines ?? [])
    .map((line) => boardPost(line, names))
    .filter((post): post is TeamBoardPost => post !== null);
  const plan = planOf(planFile, members, await doneAuthors(path.join(dir, BOARD_FILE)));
  return {
    provider: "antigravity",
    teamId: args.coordinatorId,
    title: textField(membersFile?.title, SHORT_TEXT_LIMIT) || null,
    goal: plan.goal,
    members,
    posts,
    tasks: plan.tasks,
    groups: plan.groups,
    cursor: encodeTeamBoardCursor(args.coordinatorId, { [BOARD_FILE]: board?.next ?? { offset: 0, head: null } }),
    truncatedBefore: board?.truncatedBefore ?? false,
    reset: board?.reset ?? false,
    cliConversationId: args.coordinatorId,
  };
}
