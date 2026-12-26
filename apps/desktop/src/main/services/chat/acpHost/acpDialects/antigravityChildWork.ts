/**
 * Antigravity's subagents, read from agy's own session logs.
 *
 * `invoke_subagent` returns at once; the subagent runs in agy's process with
 * its own conversation log, and when it finishes it sends the parent a
 * message (a `101` step). What reaches ACP (verified 1.5.19): the turn stays
 * open until its non-daemon subagents and background tasks finish (1.5.15),
 * and what the agent does after a turn, when a daemon task or a subagent
 * wakes it, comes over ACP as it happens (1.5.10): replies, tool calls and
 * permission requests. A subagent's own steps do not; only its tool calls
 * that need approval do, on the parent's session, with a `<childId>:<callId>`
 * tool call id. So the logs are read for subagent cards only:
 *
 * - When a turn ends, ADE reads the steps the turn added: each launch (a
 *   tool step named `invoke_subagent`, whose result names the child's
 *   conversation id) becomes a subagent card; a message from a child already
 *   finished settles its card once the child's own log is done: it ends on
 *   a finished reply, or stays unchanged for a poll (30 s at most), since agy
 *   can write the child's closing reply just after its result. The child's
 *   transcript is read from that log (`antigravitySubagentTranscript.ts`).
 * - While a child is open, a poll (every 2 s, only then, skipped when neither
 *   log changed) reads the child's log for progress and the parent's for the
 *   child's result and any later launch. The agent's own replies are never
 *   read from the log: ACP already carried them.
 * - A chat with an open child counts as busy, so ADE does not close agy's
 *   process (which stops the child) for idling. A child that writes nothing
 *   for 30 minutes (3 hours inside a tool, which can be a long command) is
 *   let go. That time counts from the child's own last
 *   step: a log read for the first time is history and happened when its
 *   steps say, not when it was read. Time the machine slept does not count.
 * - A `/swarm` roster outlives agy's process, so every new process finds the
 *   old workers in it. They were announced before: they stay parked and
 *   unannounced until their log moves, and then open as `resumed`. Whether a
 *   worker works is `antigravitySwarmWorkerState`, never the roster's `phase`.
 * - A child agy stopped never reports back, so its log says so instead. A
 *   refused tool call (deny or cancel, on the parent's session) makes agy
 *   cancel the whole child at once (`CancelCascadeInvocation`, verified
 *   1.5.20): its log ends on that call, refused, and on any sibling calls,
 *   cancelled. That card settles as stopped right away. A log that ends on
 *   cancelled calls with no refusal (a cancel from elsewhere) settles once it
 *   stays unchanged for `STOPPED_QUIET_MS`.
 * - A tool still running when a turn ends is a daemon command (agy writes it
 *   as a `run_command` step left at RUNNING; it flips to DONE in place when
 *   the command ends, verified 1.5.19). It counts as busy too: closing the
 *   session would cancel it (`session/close` moves it to CANCELED) and its
 *   wake-up would never come. While one runs, the poll re-reads only that
 *   step's status, when the parent's log changed; its output and the reply
 *   it wakes come over ACP, so nothing else is read for it. A command still
 *   running after `SESSION_STALE_AFTER_MS` (3 h, the bar at which a chat
 *   counts as stale) is let go, so a dev server left up does not hold the
 *   process forever.
 *
 * Every read is read-only and bounded (`antigravitySessionLog.ts`).
 */

import fs from "node:fs";

import { deriveSubagentCardName } from "../../../../../shared/chatSubagents";
import { SESSION_STALE_AFTER_MS } from "../../../../../shared/sessionCanonicalState";
import { sleptBetweenTicks } from "../../../power/wakeSettle";
import type { AcpBackgroundEvent, AcpBackgroundWork } from "../acpHostTypes";
import {
  ANTIGRAVITY_RUN_STATE_STEPS,
  antigravityConversationFile,
  antigravityHelperSilenceLimitMs,
  antigravityLastStepIndex,
  antigravityLaunchedConversationIds,
  antigravityRunStateOf,
  antigravityStepAtMs,
  antigravitySwarmMembersFile,
  antigravitySwarmWorkerState,
  readAntigravityRetry,
  readAntigravityRunState,
  readAntigravitySteps,
  readAntigravityStepsBefore,
  readAntigravitySwarmRoster,
  readAntigravityTail,
  type AntigravityRunState,
  type AntigravityStep,
  type AntigravitySwarmMember,
} from "./antigravitySessionLog";
import { createAntigravityWorkflowTracker } from "./antigravityWorkflowWork";

const POLL_MS = 2_000;
/** A step dated this far ahead of the clock was written before the clock was set back. */
const CLOCK_TOLERANCE_MS = 5_000;
/** After the last child settles and the parent's log goes quiet, how long to keep watching for a launch. */
const REPLY_GRACE_MS = 90_000;
/** A child whose log ends on cancelled calls, with no refusal, is stopped once it stays unchanged this long. */
const STOPPED_QUIET_MS = 10_000;
/**
 * After a child reports back, its card stays open until its own log goes
 * quiet or ends on a closing reply: agy can write the child's last reply (and
 * settle its `send_message` step) just after the result reaches the parent,
 * and the card's end is when its transcript is read again. At most this long.
 */
const TRAILING_MAX_MS = 30_000;
/** A command still running after the turn is let go this long after it was seen. */
const COMMAND_MAX_MS = SESSION_STALE_AFTER_MS;
const DESCRIPTION_LIMIT = 400;
const SUMMARY_LIMIT = 8_000;
/** Steps per log read, and how many reads one pass may take (a turn of 5,000 steps). */
const READ_BATCH = 200;
const MAX_READ_BATCHES = 25;
/** Bounds nested subagent discovery (`/boost`, `/teamwork`) so runaway graphs stay cheap. */
const MAX_CHILD_DEPTH = 4;
const MAX_TRACKED_CHILDREN = 64;
/** Far more than fit in the longest silence that is waited out (3 hours awake). */
const MAX_REMEMBERED_SLEEPS = 1_000;

const SWARM_STANDBY_SUMMARY = "Standing by on swarm board";
/** The tool a worker parks in until the board has something for it. */
const SWARM_WAIT_TOOL = "swarm_wait";

type Launch = { role: string; named: boolean; prompt: string; typeName: string | null };

/** One native `/swarm` worker: its roster entry, and what its own log says. */
type SwarmWorker = {
  member: AntigravitySwarmMember;
  title: string | null;
  run: AntigravityRunState | null;
  state: "working" | "parked";
  /** Its card is open in the chat. False for a worker an earlier process left behind. */
  announced: boolean;
};

type Child = {
  taskId: string;
  /** Conversation id of the parent that launched this child (root session or an enclosing subagent). */
  parentId: string;
  depth: number;
  /** A native `/swarm` worker (`members.json`); `null` for classic `invoke_subagent` children. */
  swarm: SwarmWorker | null;
  file: string | null;
  cursor: number;
  /** Its log was read to the end once: a step found after that is happening now. */
  caughtUp: boolean;
  lastTool: string | null;
  /** When it last did something, by its steps' own times until `caughtUp`; 0 when nothing says. */
  lastActivityAt: number;
  /** When this process found it (0 for an earlier process's): the silence's start until its log is read to the end. */
  foundAt: number;
  /** This process runs it: launched here, or seen doing something here. Never by comparing clocks once its log was read. */
  ours: boolean;
  /** A swarm worker's newest steps, kept so that its state costs no second read. */
  tail: AntigravityStep[];
  signature: string;
  /** The child's newest step is a reply with text and no tool call: its run ended. */
  endedOnReply: boolean;
  /** The result the child sent its parent, once it did; the card settles after the trailing window. */
  result: { summary: string; at: number } | null;
  /**
   * The child's log ends on calls agy stopped: `refusedTool` names the call
   * refused at its permission check, if one was. Null once a later step shows
   * the child went on.
   */
  stoppedTail: { refusedTool: string | null } | null;
  /**
   * The first step read while still in progress (running, generating, or
   * waiting for approval), and `stoppedTail` as it stood before it. agy
   * settles a step in place, so the next read starts there again: a call
   * refused after its card waited is read as refused, not as pending forever.
   */
  unsettled: { idx: number; tool: boolean; tailBefore: Child["stoppedTail"]; mark: string } | null;
};

type FinishedParent = { file: string; cursor: number; signature: string };

type ToolStep = Extract<AntigravityStep, { kind: "tool" }>;
type MessageStep = Extract<AntigravityStep, { kind: "message" }>;

/** What a step in progress looks like now: approved, or with more output, it reads differently in place. */
function pendingMark(step: ToolStep | Extract<AntigravityStep, { kind: "reply" }>): string {
  return `${step.idx} ${step.status} ${step.text.length} ${step.kind === "reply" ? step.thinking.length : 0}`;
}

function parseArgs(args: string): Record<string, unknown> {
  try {
    const value = JSON.parse(args) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseLaunch(args: string): Launch {
  const value = parseArgs(args);
  const str = (key: string) => (typeof value[key] === "string" ? (value[key] as string).trim() : "");
  const role = str("Role");
  return { role: role || "Subagent", named: Boolean(role), prompt: str("Prompt"), typeName: str("TypeName") || null };
}

/** How one of a launch's `count` subagents is named: its label, and the description its card is titled from. */
function launchWords(info: Launch, index: number, count: number): { label: string; description: string } {
  const label = count > 1 ? `${info.role} ${index + 1}` : info.role;
  return { label, description: bounded(info.named ? label : info.prompt || label, DESCRIPTION_LIMIT) };
}

function bounded(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** Size and mtime of one file, or `null` when missing/unreadable. */
function fileSignature(target: string): string | null {
  try {
    const stat = fs.statSync(target);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/** Size and mtime of a SQLite log and its WAL: a cheap "did anything change" key. */
function logSignature(file: string | null): string {
  if (!file) return "";
  return `${fileSignature(file) ?? "-"}|${fileSignature(`${file}-wal`) ?? "-"}`;
}

/** `read`, once for each write to the log: the quiet watch asks again every few seconds while its card is up. */
function oncePerWrite<T>(read: (file: string) => T | null): (file: string) => T | null {
  const known = new Map<string, { signature: string; value: T }>();
  return (file) => {
    const signature = logSignature(file);
    const last = known.get(file);
    if (last?.signature === signature) return last.value;
    const value = read(file);
    // Null can be a log that was locked just now: ask again.
    if (value !== null) known.set(file, { signature, value });
    return value;
  };
}

export function createAntigravityBackgroundWork(args: {
  sessionId: string;
  emit: (events: AcpBackgroundEvent[]) => void;
  cliDir?: string;
  now?: () => number;
}): AcpBackgroundWork {
  const now = args.now ?? Date.now;
  const parentFile = antigravityConversationFile(args.sessionId, args.cliDir);
  const swarmFile = antigravitySwarmMembersFile(args.sessionId, args.cliDir);
  const workflows = createAntigravityWorkflowTracker({
    sessionId: args.sessionId,
    parentFile,
    cliDir: args.cliDir,
    now,
  });
  const readRunState = oncePerWrite(readAntigravityRunState);
  const readRetry = oncePerWrite(readAntigravityRetry);
  // History before this runtime opened is not news. Undefined until the log
  // could be read once: read from its start, it would announce every old helper.
  let cursor = parentFile ? antigravityLastStepIndex(parentFile) : -1;
  let parentSignature = logSignature(parentFile);
  let swarmSignature: string | null | undefined = undefined;
  /** The roster on disk is still the one an earlier process left. */
  let rosterIsHistory = true;
  /** When this process opened: a swarm worker's older steps are history. */
  const openedAt = now();
  const launches = new Map<string, Launch>();
  const children = new Map<string, Child>();
  /** Every classic child id launched (plus root sessionId) so an `unsettled` rewind or cycle cannot re-launch. */
  const seenChildIds = new Set<string>([args.sessionId]);
  /** Settled nested parents still polled for `101` completion messages while any direct grandchild remains open. */
  const finishedParents = new Map<string, FinishedParent>();
  /** Every swarm worker ever on the roster: one that comes back goes on, it does not start anew. */
  const seenSwarmIds = new Set<string>();
  /** Swarm workers cancelled via a refused tool call so a still-stale roster never re-adds them. */
  const refusedSwarmIds = new Set<string>();
  /** Most recent coordinator `swarm` (`action: "add"`) tool call id, for card lineage. */
  let lastSwarmAddCallId: string | null = null;
  /** Tool steps still running after their turn, by step index: when each was first seen. */
  const commands = new Map<number, number>();
  /** The open turn's launches, read off the parent's log without moving its own cursor. */
  const turnLaunches = { cursor: -1, signature: "", ids: new Set<string>() };
  /** What each launched subagent is called, also while its turn is open and it has no card yet. */
  const names = new Map<string, string>();
  /** The parent log's signature when the commands' statuses were last read. */
  let commandSignature = "";
  let inTurn = false;
  /** The parent's log was read to its end as this turn began: a failed try past the cursor is this turn's. */
  let turnBoundaryKnown = false;
  /** The last time a child settled or the parent's log changed outside a turn. */
  let lastSettledAt = 0;
  let timer: NodeJS.Timeout | null = null;
  let lastTickAt = 0;
  /** The computer's sleeps while this watched. */
  const sleeps: Array<{ endedAt: number; ms: number }> = [];
  let disposed = false;

  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const startTimer = () => {
    if (timer || disposed) return;
    lastTickAt = now();
    timer = setInterval(tick, POLL_MS);
    timer.unref?.();
  };

  const createChild = (taskId: string, parentId: string, depth: number, lastActivityAt: number): Child => ({
    taskId,
    parentId,
    depth,
    swarm: null,
    file: antigravityConversationFile(taskId, args.cliDir),
    cursor: -1,
    caughtUp: false,
    lastTool: null,
    lastActivityAt,
    foundAt: now(),
    ours: true,
    tail: [],
    signature: "",
    endedOnReply: false,
    result: null,
    stoppedTail: null,
    unsettled: null,
  });

  const announceSwarmWorker = (child: Child, worker: SwarmWorker, resumed: boolean, events: AcpBackgroundEvent[]) => {
    worker.announced = true;
    const { name, role } = worker.member;
    const label = `@${name}${role && role.toLowerCase() !== "worker" ? ` (${role})` : ""}`;
    events.push({
      kind: "subagent_started",
      taskId: child.taskId,
      ...(resumed ? { resumed: true } : {}),
      label,
      description: bounded(worker.title ? `${label} · ${worker.title}` : label, DESCRIPTION_LIMIT),
      agentType: "swarm",
      parentToolUseId: resumed ? null : lastSwarmAddCallId,
    });
  };

  /** Notes a sleep that ended just now. Nothing writes steps in one, so it is nobody's silence. */
  const noteSleep = (): void => {
    if (!timer) return;
    const at = now();
    const ms = sleptBetweenTicks(lastTickAt, at, POLL_MS);
    lastTickAt = at;
    if (!ms) return;
    sleeps.push({ endedAt: at, ms });
    if (sleeps.length > MAX_REMEMBERED_SLEEPS) sleeps.shift();
    workflows.discountSleep(ms);
  };

  /** Time since `since` with the computer awake. */
  const awakeSince = (since: number): number =>
    sleeps.reduce((ms, sleep) => (sleep.endedAt > since ? ms - sleep.ms : ms), now() - since);

  const silentMs = (child: Child): number =>
    awakeSince(child.caughtUp ? child.lastActivityAt : Math.max(child.lastActivityAt, child.foundAt));

  /** Brings a worker's state up to date, and tells the chat when it changed. */
  const updateSwarmState = (child: Child, worker: SwarmWorker, events: AcpBackgroundEvent[]) => {
    const state = antigravitySwarmWorkerState(worker.member.record, worker.run, child.ours ? silentMs(child) : null) === "working"
      ? "working"
      : "parked";
    if (state === worker.state) return;
    worker.state = state;
    if (state === "parked") {
      lastSettledAt = now();
      if (worker.announced) {
        events.push({ kind: "subagent_progress", taskId: child.taskId, summary: SWARM_STANDBY_SUMMARY, standby: true, lastToolName: null });
      }
      return;
    }
    if (!worker.announced) announceSwarmWorker(child, worker, true, events);
    events.push({
      kind: "subagent_progress",
      taskId: child.taskId,
      summary: child.lastTool && child.lastTool !== SWARM_WAIT_TOOL ? `Running ${child.lastTool}` : "Working again",
      standby: false,
      lastToolName: child.lastTool === SWARM_WAIT_TOOL ? null : child.lastTool,
    });
  };

  /** Count of children currently running work (excludes swarm workers parked/asleep on the board). */
  const activeChildCount = (): number => {
    let count = 0;
    for (const child of children.values()) {
      if (child.swarm?.state === "parked") continue;
      count += 1;
    }
    return count;
  };

  const hasOpenChildrenOf = (parentId: string): boolean => {
    for (const child of children.values()) {
      if (child.parentId === parentId) return true;
    }
    return false;
  };

  const settle = (childId: string, status: "completed" | "stopped", summary: string, events: AcpBackgroundEvent[]) => {
    const child = children.get(childId);
    if (!child) return;
    children.delete(childId);
    // Keep polling a finished parent's log while any of its nested children are still open.
    if (child.file && hasOpenChildrenOf(childId)) {
      finishedParents.set(childId, { file: child.file, cursor: child.cursor, signature: child.signature });
    }
    if (child.parentId !== args.sessionId && !hasOpenChildrenOf(child.parentId)) {
      finishedParents.delete(child.parentId);
    }
    lastSettledAt = now();
    // A worker this process never announced has no open card to close.
    if (child.swarm?.announced === false) return;
    events.push({ kind: "subagent_result", taskId: child.taskId, status, summary: bounded(summary, SUMMARY_LIMIT) });
  };

  const deliverChildResult = (step: MessageStep, receiverId: string, events: AcpBackgroundEvent[]) => {
    if (!step.senderId) return;
    const child = children.get(step.senderId);
    // Swarm workers post board notices into the coordinator inbox while still
    // active; live roster state in `members.json` owns their lifecycle.
    if (!child || child.swarm !== null || child.parentId !== receiverId || child.result) return;
    child.result = { summary: step.content || step.title, at: now() };
    // Settles now when the child's log already ends on its closing reply.
    readChild(child, events);
  };

  const launch = (step: ToolStep, events: AcpBackgroundEvent[], parentId: string, depth: number) => {
    if (depth > MAX_CHILD_DEPTH) return;
    const info = launches.get(step.toolCall.id) ?? parseLaunch(step.toolCall.args);
    const ids = antigravityLaunchedConversationIds(step.text);
    ids.forEach((childId, index) => {
      if (seenChildIds.has(childId) || children.has(childId) || children.size >= MAX_TRACKED_CHILDREN) return;
      seenChildIds.add(childId);
      children.set(childId, createChild(childId, parentId, depth, step.atMs ?? now()));
      const { label, description } = launchWords(info, index, ids.length);
      names.set(childId, deriveSubagentCardName({ description, label, agentType: info.typeName }));
      events.push({
        kind: "subagent_started",
        taskId: childId,
        label,
        // A card is titled from its description (`deriveSubagentCardName`), so
        // the name the model gave (`Role`) goes there; the prompt stays on the
        // parent's `invoke_subagent` tool row. With no name, the prompt titles it.
        description,
        agentType: info.typeName,
        parentToolUseId: step.toolCall.id || null,
      });
    });
  };

  /**
   * Sync native `/swarm` workers from
   * `<cliDir>/brain/<sessionId>/.system_generated/swarm/members.json`: who is
   * on the swarm, and who was taken off. Whether a worker works comes from its
   * own log (`readChild`), and a worker's board notices in the coordinator's
   * inbox settle nothing.
   *
   * The first roster read is history when the file was there as this process
   * opened: its workers belong to an earlier process and are only watched (see
   * the file header). False when the file is there and could not be read.
   */
  const readSwarmRoster = (events: AcpBackgroundEvent[]): boolean => {
    if (!swarmFile) return true;
    const signature = fileSignature(swarmFile);
    if (signature === swarmSignature) return true;
    if (signature === null) {
      swarmSignature = null;
      rosterIsHistory = false;
      return true;
    }
    const roster = readAntigravitySwarmRoster(args.sessionId, args.cliDir);
    // Half written: read again on the next pass, still as history if it was.
    if (!roster) return false;
    swarmSignature = signature;
    const history = rosterIsHistory;
    rosterIsHistory = false;
    const seenInRoster = new Set<string>();
    for (const member of roster.members) {
      const childId = member.conversationId;
      seenInRoster.add(childId);
      const existing = children.get(childId);
      const returning = seenSwarmIds.has(childId);
      seenSwarmIds.add(childId);
      if (!existing) {
        if (refusedSwarmIds.has(childId) || member.record.removed || children.size >= MAX_TRACKED_CHILDREN) continue;
        const child = createChild(childId, args.sessionId, 0, 0);
        const worker: SwarmWorker = { member, title: roster.title, run: null, state: history ? "parked" : "working", announced: false };
        child.swarm = worker;
        children.set(childId, child);
        if (history) {
          child.foundAt = 0;
          child.ours = false;
          const signature = logSignature(child.file);
          const tail = child.file ? readAntigravityTail(child.file) : undefined;
          // A log that cannot be read now is read from its start later, by its steps' own times.
          if (tail) {
            child.signature = signature;
            child.cursor = tail.at(-1)?.idx ?? -1;
            child.tail = tail;
            child.caughtUp = true;
            // Read late, the roster can hold a worker of this process: its own steps say so.
            worker.run = antigravityRunStateOf(tail);
            child.lastActivityAt = worker.run?.atMs ?? 0;
            child.ours = child.lastActivityAt >= openedAt;
            updateSwarmState(child, worker, events);
          }
          continue;
        }
        announceSwarmWorker(child, worker, returning, events);
        readChild(child, events);
        continue;
      }
      if (existing.swarm === null) continue;
      existing.swarm.member = member;
      existing.swarm.title = roster.title;
      if (member.record.removed === "killed") {
        settle(childId, "stopped", "Removed from swarm.", events);
      } else if (member.record.removed === "stopped") {
        if (existing.swarm.state === "parked") settle(childId, "completed", "Swarm worker standing by.", events);
        else settle(childId, "stopped", "Swarm worker stopped.", events);
      }
    }
    // Settle any swarm worker removed from `members.json` without a `killed` flag.
    for (const [childId, child] of [...children]) {
      if (child.swarm !== null && !seenInRoster.has(childId)) {
        settle(childId, "stopped", "Removed from swarm.", events);
      }
    }
    return true;
  };

  /**
   * Poll settled nested parents solely for `101` completion messages from their
   * still-open grandchildren, so a child that finishes before its daemon
   * subagent does not orphan the grandchild's result.
   */
  const readFinishedParents = (events: AcpBackgroundEvent[]): void => {
    for (const [parentId, tracked] of [...finishedParents]) {
      if (!hasOpenChildrenOf(parentId)) {
        finishedParents.delete(parentId);
        continue;
      }
      const signature = logSignature(tracked.file);
      if (signature === tracked.signature) continue;
      const steps = readAntigravitySteps(tracked.file, tracked.cursor, READ_BATCH);
      if (!steps) continue;
      if (steps.length < READ_BATCH) tracked.signature = signature;
      for (const step of steps) {
        tracked.cursor = Math.max(tracked.cursor, step.idx);
        if (step.kind === "message") deliverChildResult(step, parentId, events);
      }
      if (!hasOpenChildrenOf(parentId)) finishedParents.delete(parentId);
    }
  };

  /**
   * Every parent step after `after`, a batch at a time: a long turn can add
   * more than one batch, and a launch past the first must not be missed. Not
   * `ok` when a read failed or more is left: the caller reads on next time.
   */
  const readParentSteps = (after: number): { steps: AntigravityStep[]; ok: boolean } => {
    const steps: AntigravityStep[] = [];
    if (!parentFile) return { steps, ok: true };
    for (let batch = 0; batch < MAX_READ_BATCHES; batch++) {
      const read = readAntigravitySteps(parentFile, steps.at(-1)?.idx ?? after, READ_BATCH);
      if (!read) return { steps, ok: false };
      steps.push(...read);
      if (read.length < READ_BATCH) return { steps, ok: true };
    }
    return { steps, ok: false };
  };

  /** For a log first read some time after the open: its last step from before that, undefined while unreadable. */
  const historyEnd = (file: string): number | undefined => {
    let newest = -1;
    let firstNew: number | null = null;
    let before: number | null = null;
    // Back from the end to the first step that says it is older, however long
    // this process has worked: stopping short would call its launches history.
    for (;;) {
      const read = readAntigravityStepsBefore(file, before, READ_BATCH);
      if (!read) return undefined;
      for (const { step } of read.rows) {
        newest = Math.max(newest, step.idx);
        before = step.idx;
        const at = antigravityStepAtMs(step);
        if (at === null) continue;
        // Whole seconds: one from the second this opened in counts as new. A false start is better than a missed one.
        if (at + 999 < openedAt) return firstNew === null ? newest : firstNew - 1;
        firstNew = step.idx;
      }
      // A batch of unreadable rows says nothing about where the next one starts.
      if (!read.more || !read.rows.length) break;
    }
    return firstNew === null ? newest : firstNew - 1;
  };

  /**
   * New parent steps: launches and the results of open children. False when
   * a read failed (a locked log): the caller keeps the old signature so the
   * next tick reads again from the cursor.
   */
  const readParent = (events: AcpBackgroundEvent[], options: { trackCommands?: boolean } = {}): boolean => {
    if (!parentFile) return true;
    if (cursor === undefined) {
      cursor = historyEnd(parentFile);
      if (cursor === undefined) return false;
    }
    const trackCommands = options.trackCommands ?? true;
    const { steps, ok } = readParentSteps(cursor);
    for (const step of steps) {
      cursor = Math.max(cursor, step.idx);
      if (step.kind === "reply") {
        for (const call of step.toolCalls) {
          if (call.name === "invoke_subagent" && call.id) launches.set(call.id, parseLaunch(call.args));
          if (call.name === "swarm" && call.id && parseArgs(call.args).action === "add") lastSwarmAddCallId = call.id;
        }
        continue;
      }
      if (step.kind === "tool") {
        if (step.toolCall.name === "invoke_subagent") launch(step, events, args.sessionId, 0);
        else if (step.toolCall.name === "run_workflow") workflows.observeStep(step, events);
        else if (step.toolCall.name === "swarm" && parseArgs(step.toolCall.args).action === "add" && step.toolCall.id) {
          lastSwarmAddCallId = step.toolCall.id;
        }
        // Only `run_command` can outlive a turn as a daemon command (agy 1.5.19).
        // Ignore other tool steps (e.g. `view_file`, `edit_file`) so an orphaned
        // non-command step can never pin `hasOpenWork()` for 3 hours.
        else if (
          trackCommands
          && step.toolCall.name === "run_command"
          && step.status === "running"
          && !commands.has(step.idx)
        ) {
          commands.set(step.idx, now());
        }
        continue;
      }
      if (step.kind === "message" && step.senderId) workflows.observeMessage(step, events);
      if (step.kind === "message") deliverChildResult(step, args.sessionId, events);
    }
    return ok;
  };

  /**
   * New steps in one child's log: progress while it runs, and the card's end
   * once it reported back and its log is done (`TRAILING_MAX_MS`).
   */
  const readChild = (child: Child, events: AcpBackgroundEvent[]) => {
    const signature = logSignature(child.file);
    const changed = signature !== child.signature;
    const from = child.unsettled ? child.unsettled.idx - 1 : child.cursor;
    const steps = changed && child.file ? readAntigravitySteps(child.file, from, READ_BATCH) : undefined;
    // A failed read keeps the old signature, so the next tick tries again; so
    // does a full batch, so the next tick reads on to the log's end.
    if (steps) {
      const caughtUp = steps.length < READ_BATCH;
      if (caughtUp) child.signature = signature;
      const cursorBefore = child.cursor;
      const pendingBefore = child.unsettled?.mark;
      // An earlier process's worker, its log readable only now: its old launches are history too.
      const historyBefore = child.foundAt === 0 && !child.caughtUp ? openedAt : 0;
      let lastTool = child.lastTool;
      if (child.unsettled) child.stoppedTail = child.unsettled.tailBefore;
      child.unsettled = null;
      for (const step of steps) {
        if (!child.unsettled && (step.kind === "tool" || step.kind === "reply") && (step.status === "running" || step.status === "waiting")) {
          child.unsettled = { idx: step.idx, tool: step.kind === "tool", tailBefore: child.stoppedTail, mark: pendingMark(step) };
        }
        child.cursor = Math.max(child.cursor, step.idx);
        if (!child.caughtUp) child.lastActivityAt = Math.max(child.lastActivityAt, antigravityStepAtMs(step) ?? 0);
        child.endedOnReply = step.kind === "reply"
          && step.status === "done"
          && !step.toolCalls.length
          && Boolean(step.text.trim());
        if (step.kind === "reply") {
          for (const call of step.toolCalls) {
            if (call.name === "invoke_subagent" && call.id) launches.set(call.id, parseLaunch(call.args));
          }
          const call = step.toolCalls.at(-1);
          if (call) lastTool = call.name;
        }
        // Nested subagents (`/boost`, `/teamwork`): a child can spawn its own
        // children and receive their completion messages in its log.
        if (step.kind === "tool" && step.toolCall.name === "invoke_subagent") {
          if ((step.atMs ?? 0) >= historyBefore) launch(step, events, child.taskId, child.depth + 1);
          else for (const id of antigravityLaunchedConversationIds(step.text)) seenChildIds.add(id);
        }
        if (step.kind === "message") deliverChildResult(step, child.taskId, events);
        if (step.kind === "tool" && step.refused) {
          child.stoppedTail = { refusedTool: step.toolCall.name };
        } else if (step.kind === "tool" && step.status === "cancelled") {
          // Siblings of a refused call come after it, cancelled with the child.
          child.stoppedTail ??= { refusedTool: null };
        } else {
          child.stoppedTail = null;
        }
      }
      // New to a log already read to its end: it happened now. A write that
      // changed no step (agy folding its WAL) is not activity.
      if (child.caughtUp && (child.cursor > cursorBefore || child.unsettled?.mark !== pendingBefore)) {
        child.lastActivityAt = now();
        child.ours = true;
      }
      if (caughtUp && !child.caughtUp) {
        child.caughtUp = true;
        child.ours ||= child.lastActivityAt >= openedAt;
        child.lastActivityAt ||= child.foundAt;
      }
      // A reply partway through the log is not its end. A batch that did not
      // reach the end reads on, from its step in progress when that still moves
      // it forward: a log can end on that step right where the batch did.
      if (!caughtUp) {
        child.endedOnReply = false;
        if (child.unsettled?.idx === steps[0]!.idx) child.unsettled = null;
      }
      const toolChanged = lastTool !== null && lastTool !== child.lastTool;
      if (child.swarm) {
        const stateBefore = child.swarm.state;
        child.lastTool = lastTool;
        if (steps.length) {
          child.tail = [...child.tail.filter((step) => step.idx < steps[0]!.idx), ...steps].slice(-ANTIGRAVITY_RUN_STATE_STEPS);
        }
        child.swarm.run = caughtUp ? antigravityRunStateOf(child.tail) : readRunState(child.file!);
        updateSwarmState(child, child.swarm, events);
        // A change of state already said what it does.
        if (toolChanged && stateBefore === "working" && child.swarm.state === "working" && lastTool !== SWARM_WAIT_TOOL) {
          events.push({ kind: "subagent_progress", taskId: child.taskId, summary: `Running ${lastTool}`, lastToolName: lastTool });
        }
      } else if (toolChanged && !child.result) {
        child.lastTool = lastTool;
        events.push({ kind: "subagent_progress", taskId: child.taskId, summary: `Running ${lastTool}`, lastToolName: lastTool });
      }
    }
    if (child.swarm !== null) {
      // `members.json` says when a worker is off the swarm; a refused call
      // cancels it too.
      const stopped = child.signature === signature ? child.stoppedTail : null;
      if (stopped?.refusedTool) {
        refusedSwarmIds.add(child.taskId);
        settle(child.taskId, "stopped", `Antigravity stopped this swarm worker when its ${stopped.refusedTool} call was refused.`, events);
        return;
      }
      // Also with nothing new in the log: silence parks it, and so does the roster.
      updateSwarmState(child, child.swarm, events);
      return;
    }
    if (child.result) {
      const at = now();
      const quiet = !changed && at - child.result.at >= POLL_MS;
      if (child.endedOnReply || quiet || at - child.result.at >= TRAILING_MAX_MS) {
        settle(child.taskId, "completed", child.result.summary, events);
      }
      return;
    }
    // Only a log read to its end says how the child stopped.
    const stopped = child.signature === signature ? child.stoppedTail : null;
    if (stopped?.refusedTool) {
      settle(child.taskId, "stopped", `Antigravity stopped this subagent when its ${stopped.refusedTool} call was refused.`, events);
      return;
    }
    if (stopped && !changed && awakeSince(child.lastActivityAt) >= STOPPED_QUIET_MS) {
      settle(child.taskId, "stopped", "Antigravity stopped this subagent.", events);
      return;
    }
    if (silentMs(child) > antigravityHelperSilenceLimitMs(child.unsettled?.tool === true && !child.endedOnReply)) {
      settle(child.taskId, "stopped", "No result came back from the subagent.", events);
    }
  };

  const readChildren = (events: AcpBackgroundEvent[]) => {
    for (const child of [...children.values()]) readChild(child, events);
  };

  /** Drops the commands that ended. False when a read failed: they are read again next tick. */
  const readCommands = (): boolean => {
    let ok = true;
    for (const idx of [...commands.keys()]) {
      const read = parentFile ? readAntigravitySteps(parentFile, idx - 1, 1) : [];
      if (!read) {
        ok = false;
        continue;
      }
      const step = read[0];
      if (
        !step
        || step.idx !== idx
        || step.kind !== "tool"
        || step.toolCall.name !== "run_command"
        || step.status !== "running"
      ) {
        commands.delete(idx);
      }
    }
    return ok;
  };

  const pruneStaleCommands = (): void => {
    for (const [idx, since] of commands) {
      if (awakeSince(since) > COMMAND_MAX_MS) commands.delete(idx);
    }
  };

  function tick(): void {
    if (disposed) return;
    noteSleep();
    // A turn with nothing to watch yet: only the computer's sleep is noted.
    if (inTurn && !children.size && !commands.size && !workflows.isWatching()) return;
    const events: AcpBackgroundEvent[] = [];
    readSwarmRoster(events);
    readFinishedParents(events);
    readChildren(events);
    workflows.poll(events, { inTurn });
    const signature = logSignature(parentFile);
    if (commands.size) {
      // A command's step changes status in place, so it is re-read, not found past the cursor.
      if (signature !== commandSignature && readCommands()) commandSignature = signature;
      pruneStaleCommands();
    }
    if (!inTurn) {
      if (signature !== parentSignature) {
        // The parent is still working: keep watching.
        lastSettledAt = now();
        // Only a full read moves the signature; a locked log is read again next tick.
        if (readParent(events)) parentSignature = signature;
      }
    }
    if (events.length) args.emit(events);
    // Keep polling while any child (including parked swarm workers) or workflow
    // watcher stays open so a worker woken by a board mention or a live
    // workflow flips `hasOpenWork()` back to true before idle cleanup closes
    // the session (`dispose()` stops the timer).
    if (!inTurn && !children.size && !commands.size && !workflows.isWatching() && awakeSince(lastSettledAt) > REPLY_GRACE_MS) stopTimer();
  }

  /** Conversations this turn launched that `readParent` has not reached: it reads them when the turn ends. */
  const launchedThisTurn = (): Iterable<string> => {
    if (cursor === undefined && parentFile) cursor = historyEnd(parentFile);
    if (cursor === undefined) return [];
    if (turnLaunches.cursor < cursor) {
      turnLaunches.cursor = cursor;
      turnLaunches.signature = "";
      turnLaunches.ids.clear();
    }
    const signature = logSignature(parentFile);
    if (signature === turnLaunches.signature) return turnLaunches.ids;
    const { steps, ok } = readParentSteps(turnLaunches.cursor);
    if (ok) turnLaunches.signature = signature;
    // A launch names its helper once it is done: read on from the first open one next time.
    let open = false;
    for (const step of steps) {
      if (step.kind === "reply") {
        for (const call of step.toolCalls) {
          if (call.name === "invoke_subagent" && call.id) launches.set(call.id, parseLaunch(call.args));
        }
      } else if (step.kind === "tool" && step.toolCall.name === "invoke_subagent") {
        if (step.status === "running" || step.status === "waiting") open = true;
        const info = launches.get(step.toolCall.id) ?? parseLaunch(step.toolCall.args);
        const ids = antigravityLaunchedConversationIds(step.text);
        ids.forEach((id, index) => {
          turnLaunches.ids.add(id);
          names.set(id, deriveSubagentCardName({ ...launchWords(info, index, ids.length), agentType: info.typeName }));
        });
      }
      if (!open) turnLaunches.cursor = step.idx;
    }
    return turnLaunches.ids;
  };

  // The workers already on the roster are an earlier process's.
  readSwarmRoster([]);

  return {
    openedAt,
    turnStarting() {
      if (disposed) return;
      // A launch or result written while idle is reported before the turn's own stream.
      // Track in-flight commands here too so a command started while idle is never
      // skipped past the cursor; `turnEnded()` re-checks and clears completed ones.
      const events: AcpBackgroundEvent[] = [];
      // A new chat has no log yet: what this process adds to it is this turn's.
      const newLog = parentFile !== null && fileSignature(parentFile) === null;
      turnBoundaryKnown = readParent(events, { trackCommands: true }) || newLog;
      readSwarmRoster(events);
      if (events.length) args.emit(events);
      inTurn = true;
      // A worker can go back to work during the turn, and the computer can sleep.
      startTimer();
    },
    turnEnded() {
      if (disposed) return;
      noteSleep();
      inTurn = false;
      const events: AcpBackgroundEvent[] = [];
      const settledBefore = lastSettledAt;
      const signature = logSignature(parentFile);
      const read = readParent(events, { trackCommands: true });
      // Re-verify any previously tracked commands right when the turn ends so
      // a command that settled during the turn clears immediately instead of
      // keeping `hasOpenWork()` pinned until a later poll.
      if (commands.size) {
        if (readCommands()) commandSignature = signature;
        pruneStaleCommands();
      }
      const rosterRead = readSwarmRoster(events);
      // The timer reads the roster again, and gives up after its grace period.
      if (!rosterRead) lastSettledAt = now();
      workflows.poll(events, { inTurn: false });
      // A failed read leaves the signature stale, so the timer's tick reads again.
      if (read) parentSignature = signature;
      if (events.length) args.emit(events);
      if (children.size || commands.size || workflows.hasOpenWork() || lastSettledAt !== settledBefore || !read) startTimer();
    },
    onToolCall(toolName) {
      if (disposed || toolName !== "run_workflow") return;
      workflows.watchInTurn();
      startTimer();
    },
    hasOpenWork: () => !disposed && (activeChildCount() + commands.size > 0 || workflows.hasOpenWork()),
    runningCount: () => (disposed ? 0 : activeChildCount() + commands.size + workflows.runningCount()),
    swarmWorkerState: (conversationId) =>
      children.get(conversationId)?.swarm?.state ?? (refusedSwarmIds.has(conversationId) ? "stopped" : null),
    subagentName(conversationId) {
      if (disposed) return null;
      const worker = children.get(conversationId)?.swarm?.member;
      if (worker) return `@${worker.name}`;
      if (!names.has(conversationId)) launchedThisTurn();
      return names.get(conversationId) ?? null;
    },
    quietEvidence(sinceMs) {
      if (disposed) return { helperActiveAt: null, helperStopped: false, retry: null };
      noteSleep();
      /** Each helper's log, and whether this process is known to run it. */
      const files = new Map<string, boolean>();
      const watch = (id: string, ours: boolean) => {
        const file = id === args.sessionId ? null : antigravityConversationFile(id, args.cliDir);
        if (file) files.set(file, ours || files.get(file) === true);
      };
      for (const [id, child] of children) watch(id, child.ours);
      for (const id of launchedThisTurn()) watch(id, true);
      for (const member of readAntigravitySwarmRoster(args.sessionId, args.cliDir)?.members ?? []) {
        if (!member.record.removed) watch(member.conversationId, false);
      }
      let working = 0;
      let stopped = 0;
      const at = now();
      for (const [file, ours] of files) {
        const run = readRunState(file);
        // A step "later than now" was written before the clock was set back.
        if (!run?.atMs || !run.workedAtMs || run.atMs > at + CLOCK_TOLERANCE_MS) continue;
        // A long tool writes nothing until it ends: its helper is at work now.
        const inTool = run.toolRunning && (ours || run.atMs >= openedAt) && awakeSince(run.atMs) <= antigravityHelperSilenceLimitMs(true);
        if (run.state === "waiting") stopped = Math.max(stopped, run.workedAtMs);
        else working = Math.max(working, inTool ? at : run.workedAtMs);
      }
      const newest = Math.max(working, stopped);
      // The parent's cursor stands where this turn began: an older failed try is an earlier turn's.
      const failed = parentFile && cursor !== undefined && turnBoundaryKnown ? readRetry(parentFile) : null;
      return {
        helperActiveAt: newest > sinceMs ? newest : null,
        // Only when no other helper worked since: one that ended is not all of them.
        helperStopped: stopped > sinceMs && working <= sinceMs,
        retry: failed && failed.idx > cursor! ? failed.retry : null,
      };
    },
    dispose() {
      if (disposed) return;
      // agy's process is going away, and its subagents, workflows and commands with it.
      const events: AcpBackgroundEvent[] = [];
      for (const [childId, child] of [...children]) {
        if (child.swarm !== null) {
          if (child.swarm.state === "parked") settle(childId, "completed", "Swarm worker standing by.", events);
          else settle(childId, "stopped", "The chat's Antigravity process closed before the swarm worker finished.", events);
        } else if (child.result) settle(childId, "completed", child.result.summary, events);
        else settle(childId, "stopped", "The chat's Antigravity process closed before the subagent reported back.", events);
      }
      finishedParents.clear();
      workflows.dispose(events);
      commands.clear();
      disposed = true;
      stopTimer();
      if (events.length) args.emit(events);
    },
  };
}
