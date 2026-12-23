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
 *   for 30 minutes is let go. Those minutes count from the child's own last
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

import { SESSION_STALE_AFTER_MS } from "../../../../../shared/sessionCanonicalState";
import type { AcpBackgroundEvent, AcpBackgroundWork } from "../acpHostTypes";
import {
  ANTIGRAVITY_HELPER_SILENCE_MS,
  antigravityConversationFile,
  antigravityLastStepIndex,
  antigravityLaunchedConversationIds,
  antigravityStepAtMs,
  antigravitySwarmMembersFile,
  antigravitySwarmWorkerState,
  readAntigravityRetry,
  readAntigravityRunState,
  readAntigravitySteps,
  readAntigravitySwarmRoster,
  type AntigravityRunState,
  type AntigravityStep,
  type AntigravitySwarmMember,
} from "./antigravitySessionLog";
import { createAntigravityWorkflowTracker } from "./antigravityWorkflowWork";

const POLL_MS = 2_000;
/** After the last child settles and the parent's log goes quiet, how long to keep watching for a launch. */
const REPLY_GRACE_MS = 90_000;
/** A child with no new step this long is let go. */
const SILENCE_MS = ANTIGRAVITY_HELPER_SILENCE_MS;
/** A poll this late was not running: the machine slept (the quiet watch's bar, `SUSPENDED_LATENESS_MS`). */
const SLEPT_LATENESS_MS = 60_000;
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
  unsettled: { idx: number; tailBefore: Child["stoppedTail"] } | null;
};

type FinishedParent = { file: string; cursor: number; signature: string };

type ToolStep = Extract<AntigravityStep, { kind: "tool" }>;
type MessageStep = Extract<AntigravityStep, { kind: "message" }>;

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
  // History before this runtime opened is not news.
  let cursor = parentFile ? antigravityLastStepIndex(parentFile) ?? -1 : -1;
  let parentSignature = logSignature(parentFile);
  let swarmSignature: string | null | undefined = undefined;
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
  /** The parent log's signature when the commands' statuses were last read. */
  let commandSignature = "";
  let inTurn = false;
  /** The last time a child settled or the parent's log changed outside a turn. */
  let lastSettledAt = 0;
  let timer: NodeJS.Timeout | null = null;
  let lastTickAt = 0;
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

  /** Brings a worker's state up to date, and tells the chat when it changed. */
  const updateSwarmState = (child: Child, worker: SwarmWorker, events: AcpBackgroundEvent[]) => {
    const state = antigravitySwarmWorkerState(worker.member.record, worker.run, {
      at: child.lastActivityAt || null,
      since: openedAt,
      now: now(),
    }) === "working" ? "working" : "parked";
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
      const label = ids.length > 1 ? `${info.role} ${index + 1}` : info.role;
      events.push({
        kind: "subagent_started",
        taskId: childId,
        label,
        // A card is titled from its description (`deriveSubagentCardName`), so
        // the name the model gave (`Role`) goes there; the prompt stays on the
        // parent's `invoke_subagent` tool row. With no name, the prompt titles it.
        description: bounded(info.named ? label : info.prompt || label, DESCRIPTION_LIMIT),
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
   * `history`: the roster as this process found it. Its workers belong to an
   * earlier process and are only watched (see the file header).
   */
  const readSwarmRoster = (events: AcpBackgroundEvent[], history = false): void => {
    if (!swarmFile) return;
    const signature = fileSignature(swarmFile);
    if (signature === swarmSignature) return;
    if (signature === null) {
      swarmSignature = null;
      return;
    }
    const roster = readAntigravitySwarmRoster(args.sessionId, args.cliDir);
    if (!roster) return;
    swarmSignature = signature;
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
          child.signature = logSignature(child.file);
          child.cursor = child.file ? antigravityLastStepIndex(child.file) ?? -1 : -1;
          child.caughtUp = true;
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
   * New parent steps: launches and the results of open children. False when
   * a read failed (a locked log): the caller keeps the old signature so the
   * next tick reads again from the cursor.
   */
  const readParent = (events: AcpBackgroundEvent[], options: { trackCommands?: boolean } = {}): boolean => {
    if (!parentFile) return true;
    const trackCommands = options.trackCommands ?? true;
    let ok = true;
    // Every unread step, a batch at a time: a long turn can add more than
    // one batch, and a launch past the first must not be missed.
    const steps: AntigravityStep[] = [];
    for (let batch = 0; batch < MAX_READ_BATCHES; batch++) {
      const read = readAntigravitySteps(parentFile, steps.at(-1)?.idx ?? cursor, READ_BATCH);
      if (!read) {
        ok = false;
        break;
      }
      steps.push(...read);
      if (read.length < READ_BATCH) break;
    }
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
      const unsettledBefore = child.unsettled?.idx ?? null;
      let lastTool = child.lastTool;
      if (child.unsettled) child.stoppedTail = child.unsettled.tailBefore;
      child.unsettled = null;
      for (const step of steps) {
        if (!child.unsettled && (step.kind === "tool" || step.kind === "reply") && (step.status === "running" || step.status === "waiting")) {
          child.unsettled = { idx: step.idx, tailBefore: child.stoppedTail };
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
          launch(step, events, child.taskId, child.depth + 1);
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
      // moved no step (agy folding its WAL) is not activity.
      if (child.caughtUp && (child.cursor > cursorBefore || (child.unsettled?.idx ?? null) !== unsettledBefore)) {
        child.lastActivityAt = now();
      }
      if (caughtUp && !child.caughtUp) {
        child.caughtUp = true;
        if (!child.lastActivityAt) child.lastActivityAt = now();
      }
      // A reply partway through the log is not its end. A batch that did not
      // reach the end reads on from the cursor, never back from a step.
      if (!caughtUp) {
        child.endedOnReply = false;
        child.unsettled = null;
      }
      const toolChanged = lastTool !== null && lastTool !== child.lastTool;
      if (child.swarm) {
        const stateBefore = child.swarm.state;
        child.lastTool = lastTool;
        if (caughtUp && child.file) child.swarm.run = readAntigravityRunState(child.file);
        updateSwarmState(child, child.swarm, events);
        // A change of state already said what it does.
        if (toolChanged && stateBefore === "working" && child.swarm.state === "working" && lastTool !== SWARM_WAIT_TOOL) {
          events.push({ kind: "subagent_progress", taskId: child.taskId, summary: `Running ${lastTool}`, lastToolName: lastTool });
        }
      } else if (toolChanged && !child.result) {
        child.lastTool = lastTool;
        events.push({ kind: "subagent_progress", taskId: child.taskId, summary: `Running ${lastTool}`, lastToolName: lastTool });
      }
    } else if (!child.caughtUp && !child.lastActivityAt) {
      // No log to read yet: it only just joined.
      child.lastActivityAt = now();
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
    if (stopped && !changed && now() - child.lastActivityAt >= STOPPED_QUIET_MS) {
      settle(child.taskId, "stopped", "Antigravity stopped this subagent.", events);
      return;
    }
    if (now() - child.lastActivityAt > SILENCE_MS) {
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
    const at = now();
    for (const [idx, since] of commands) {
      if (at - since > COMMAND_MAX_MS) commands.delete(idx);
    }
  };

  /** A machine that slept wrote no steps: its sleep is nobody's silence. */
  const discountSleep = (): void => {
    const at = now();
    const slept = at - lastTickAt - POLL_MS;
    lastTickAt = at;
    if (slept < SLEPT_LATENESS_MS) return;
    for (const child of children.values()) if (child.lastActivityAt) child.lastActivityAt += slept;
    for (const [idx, since] of commands) commands.set(idx, since + slept);
    if (lastSettledAt) lastSettledAt += slept;
    workflows.discountSleep(slept);
  };

  function tick(): void {
    if (disposed) return;
    discountSleep();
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
    if (!children.size && !commands.size && !workflows.isWatching() && now() - lastSettledAt > REPLY_GRACE_MS) stopTimer();
  }

  /** Conversations this turn launched that `readParent` has not reached: it reads them when the turn ends. */
  const launchedThisTurn = (): string[] => {
    const steps = parentFile ? readAntigravitySteps(parentFile, cursor, READ_BATCH) ?? [] : [];
    return steps.flatMap((step) =>
      step.kind === "tool" && step.toolCall.name === "invoke_subagent" ? antigravityLaunchedConversationIds(step.text) : []);
  };

  // The workers already on the roster are an earlier process's.
  readSwarmRoster([], true);

  return {
    openedAt,
    turnStarting() {
      if (disposed) return;
      // A launch or result written while idle is reported before the turn's own stream.
      // Track in-flight commands here too so a command started while idle is never
      // skipped past the cursor; `turnEnded()` re-checks and clears completed ones.
      const events: AcpBackgroundEvent[] = [];
      readParent(events, { trackCommands: true });
      readSwarmRoster(events);
      if (events.length) args.emit(events);
      inTurn = true;
      // A worker can go back to work during the turn.
      if (children.size) startTimer();
    },
    turnEnded() {
      if (disposed) return;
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
      readSwarmRoster(events);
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
    quietEvidence(sinceMs) {
      if (disposed) return { helperActiveAt: null, retry: null };
      const files = new Set<string>();
      const watch = (id: string) => {
        const file = id === args.sessionId ? null : antigravityConversationFile(id, args.cliDir);
        if (file) files.add(file);
      };
      for (const id of children.keys()) watch(id);
      for (const id of launchedThisTurn()) watch(id);
      for (const member of readAntigravitySwarmRoster(args.sessionId, args.cliDir)?.members ?? []) {
        if (!member.record.removed) watch(member.conversationId);
      }
      let newest = 0;
      for (const file of files) newest = Math.max(newest, readAntigravityRunState(file)?.atMs ?? 0);
      return { helperActiveAt: newest > sinceMs ? newest : null, retry: parentFile ? readAntigravityRetry(parentFile) : null };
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
