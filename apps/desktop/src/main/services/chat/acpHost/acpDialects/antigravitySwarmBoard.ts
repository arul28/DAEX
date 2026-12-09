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
 * A member's state follows the sidecar: killed is retired; otherwise its own
 * conversation log says whether its run stopped (a closing reply, or a turn
 * that ended in `swarm_wait`), else `wake_mode` (`mentions`/`anything` =
 * parked) when no log can be read.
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
  cursorOffsetsFor,
  readSmallJsonObjectCached,
  str,
  textField,
  type TeamBoardCursor,
} from "../../teamBoard/teamBoardTail";
import {
  antigravityConversationFile,
  antigravityLastStepIndex,
  antigravityLogSignature,
  readAntigravitySteps,
  type AntigravityStep,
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
/** The newest steps read to judge whether a member's run stopped. */
const STATE_STEPS = 6;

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

/** members.json `killed`, or a remote board's `desired_state`/`phase` (as the sidecar reads them). */
function isKilled(member: RawMember): boolean {
  const stopped = (value: unknown) => {
    const text = str(value).toUpperCase();
    return text === "KILLED" || text === "STOPPED";
  };
  return member.killed === true || stopped(member.desired_state) || stopped(member.phase);
}

/** agy writes local wall-clock times with a space; null when unreadable. */
function antigravityBoardTimeIso(time: unknown): string | null {
  const text = str(time);
  if (!text) return null;
  const ms = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Mentions mirror agy's board/mentions.go: "@" at a word start, then the name
// (or "<prefix>" for a "<prefix>-<N>" copy), then a non-name rune or the end.
const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

function namedToken(lowerText: string, lowerName: string): boolean {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop() ?? "";
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const after = i + 1 + lowerName.length;
    if (after >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(after) ?? 0))) return true;
  }
  return false;
}

function named(lowerText: string, lowerName: string): boolean {
  if (namedToken(lowerText, lowerName)) return true;
  const copy = lowerName.match(/^(.+)-\d+$/);
  return copy ? namedToken(lowerText, copy[1]!) : false;
}

function antigravityMentionsOf(text: string, names: readonly string[]): { mentions: string[]; all: boolean } {
  const lower = text.toLowerCase();
  return {
    mentions: names.filter((name) => named(lower, name.toLowerCase())),
    all: named(lower, "all"),
  };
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
  const mentions = control ? { mentions: [], all: false } : antigravityMentionsOf(text, names);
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

type RunState = { state: "working" | "waiting"; atMs: number | null };

/**
 * Each member's run state by log and WAL (`antigravityLogSignature`), so a
 * 2 s poll opens a member's log only after agy wrote to it.
 */
const runStateCache = createFileCache<RunState | null>({ limit: 256, signature: antigravityLogSignature });

function runState(conversationId: string, cliDir: string): Promise<RunState | null> {
  const file = antigravityConversationFile(conversationId, cliDir);
  if (!file) return Promise.resolve(null);
  return runStateCache(file, async () => readRunState(file), null);
}

/** Whether a member's run stopped, from the newest steps of its own log; null when the log cannot be read. */
function readRunState(file: string): RunState | null {
  const last = antigravityLastStepIndex(file);
  if (last === undefined || last < 0) return null;
  const steps = readAntigravitySteps(file, last - STATE_STEPS, STATE_STEPS);
  if (!steps?.length) return null;
  const atMs = steps.reduce<number | null>((newest, step) => {
    const at = "atMs" in step ? step.atMs : null;
    return at != null && (newest == null || at > newest) ? at : newest;
  }, null);
  const newest = steps.at(-1) as AntigravityStep;
  if (newest.kind === "reply") {
    const closed = newest.status === "done" && !newest.toolCalls.length && Boolean(newest.text.trim());
    return { state: closed ? "waiting" : "working", atMs };
  }
  if (newest.kind === "tool") {
    // The results of the turn's last tool batch: a turn that parked in
    // `swarm_wait` waits; a tool left running in the background does not hold it.
    const batch: AntigravityStep[] = [];
    for (let i = steps.length - 1; i >= 0 && steps[i]!.kind === "tool"; i--) batch.push(steps[i]!);
    const parked = batch.some((step) => step.kind === "tool" && step.toolCall.name === "swarm_wait" && step.status === "done");
    return { state: parked ? "waiting" : "working", atMs };
  }
  return { state: "working", atMs };
}

async function memberOf(name: string, raw: RawMember, coordinatorId: string, cliDir: string): Promise<TeamBoardMember> {
  const role = str(raw.role) || null;
  const conversationId = str(raw.conversation_id);
  const lead = role === "coordinator" || conversationId === coordinatorId;
  let state: TeamBoardMemberState;
  let atMs: number | null = null;
  if (isKilled(raw)) {
    state = "retired";
  } else {
    // `antigravityConversationFile` refuses an id that is not one.
    const run = conversationId ? await runState(conversationId, cliDir) : null;
    if (run) {
      state = run.state;
      atMs = run.atMs;
    } else {
      const wake = str(raw.wake_mode);
      state = wake === "mentions" || wake === "anything" ? "waiting" : "working";
    }
  }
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
const doneTrackers = new Map<string, { offset: number; authors: Set<string> }>();

async function doneAuthors(boardFile: string): Promise<Set<string>> {
  let tracker = doneTrackers.get(boardFile) ?? { offset: 0, authors: new Set<string>() };
  for (let read = 0; read < DONE_SCAN_READS_PER_POLL; read++) {
    const delta = await readJsonlDelta(boardFile, tracker.offset, { initialBytes: DONE_SCAN_BYTES, maxBytes: DONE_SCAN_BYTES });
    if (!delta) {
      doneTrackers.delete(boardFile);
      return new Set();
    }
    // A rewritten board is scanned again from its start.
    if (delta.reset) {
      tracker = { offset: 0, authors: new Set() };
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
    const caughtUp = delta.nextOffset === tracker.offset;
    tracker.offset = delta.nextOffset;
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
export async function antigravitySwarmMemberIds(coordinatorId: string): Promise<Set<string>> {
  const dir = antigravitySwarmDir(coordinatorId, antigravityCliDir());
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
  cliDir?: string;
}): Promise<TeamBoardSnapshot | null> {
  const cliDir = args.cliDir ?? antigravityCliDir();
  const dir = antigravitySwarmDir(args.coordinatorId, cliDir);
  if (!dir) return null;
  const [membersFile, planFile, board] = await Promise.all([
    readSmallJsonObjectCached(path.join(dir, "members.json"), MEMBERS_MAX_BYTES),
    readSmallJsonObjectCached(path.join(dir, "plan.json"), PLAN_MAX_BYTES),
    readJsonlDelta(path.join(dir, BOARD_FILE), cursorOffsetsFor(args.cursor, args.coordinatorId)?.[BOARD_FILE], {
      initialBytes: BOARD_INITIAL_BYTES,
      maxBytes: BOARD_MAX_BYTES,
    }),
  ]);
  const roster = rosterOf(membersFile);
  if (!roster.length && !board) return null;
  const members = (await Promise.all(roster.map(([name, raw]) => memberOf(name, raw, args.coordinatorId, cliDir))))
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
    cursor: encodeTeamBoardCursor(args.coordinatorId, { [BOARD_FILE]: board?.nextOffset ?? 0 }),
    truncatedBefore: board?.truncatedBefore ?? false,
    reset: board?.reset ?? false,
    cliConversationId: args.coordinatorId,
  };
}
