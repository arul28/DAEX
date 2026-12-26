/**
 * Antigravity dynamic workflows (`run_workflow`), read from agy's session logs
 * and projected onto DAEX's shared `local_workflow` / `AgentChatWorkflowProgress`
 * contract (`ChatWorkflowActiveCard.tsx`, `SubagentWorkflowRunView.tsx`).
 *
 * Kept in its own module so `antigravityChildWork.ts` only forwards
 * `run_workflow` tool steps, task-notification messages, and poll ticks here.
 * Protobuf/step decoding lives in `antigravityWorkflowParser.ts`.
 */

import { SESSION_STALE_AFTER_MS } from "../../../../../shared/sessionCanonicalState";
import type {
  AgentChatSubagentUsage,
  AgentChatWorkflowAgent,
  AgentChatWorkflowPhase,
  AgentChatWorkflowProgress,
} from "../../../../../shared/types/chat";
import type { AcpBackgroundEvent } from "../acpHostTypes";
import {
  antigravityConversationFile,
  antigravityLastStepIndex,
  type AntigravityStep,
} from "./antigravitySessionLog";
import {
  allBytes,
  cleanErrorText,
  clipSummary,
  clipWorkflowText,
  decodeText,
  formatFinishValue,
  logSignature,
  MAX_AGENTS,
  MAX_CHILD_PAYLOAD_BYTES,
  MAX_ERROR_BYTES,
  MAX_PHASES,
  MAX_WORKFLOW_PAYLOAD_BYTES,
  parseAntigravityWorkflowStep,
  parseWorkflowLogLines,
  readStepUsageTokens,
  STEP_TYPE_ERROR,
  STEP_TYPE_GENERIC,
  STEP_TYPE_REPLY,
  STEP_TYPE_USER,
  stepStatus,
  stepTimestampMs,
  sub,
  textAt,
  withReadOnlyStepsDb,
  type ParsedAntigravityWorkflowStep,
  type ParsedWorkflowAgentRef,
  type WorkflowStatus,
} from "./antigravityWorkflowParser";

export { parseAntigravityWorkflowStep, type ParsedAntigravityWorkflowStep } from "./antigravityWorkflowParser";

const CHILD_READ_BATCH = 16;
const CHILD_PAGES_PER_POLL = 16;
const CHILD_PAGES_ON_FINAL_DRAIN = 64;
const MAX_CHILD_POLL_BYTES = 4 * 1024 * 1024;
const PARENT_SCAN_BATCH = 100;
const WORKFLOW_STALE_MS = SESSION_STALE_AFTER_MS;
const FINAL_CHILD_DRAIN_GRACE_MS = 10_000;
const REFUSAL = /\bdenied permission\b/i;

type ChildTrack = {
  conversationId: string;
  index: number;
  name: string;
  agentType?: string;
  phaseTitle?: string;
  file: string | null;
  signature: string;
  caughtUp: boolean;
  cursor: number;
  pendingStepIds: Set<number>;
  startedAtMs: number | null;
  lastActivityAtMs: number | null;
  tokensByStep: Map<number, number>;
  toolCallSteps: Set<number>;
  lastToolName: string | null;
  finishedViaFinish: boolean;
  finishPreview: string | null;
  errorText: string | null;
  stoppedTail: { refusedTool: string | null } | null;
  statusHint?: WorkflowStatus;
  logResultPreview?: string;
  emittedStarted: boolean;
  emittedTerminal: boolean;
  needsResumeStart: boolean;
  emittedSignature: string;
};

type WorkflowRun = {
  stepIdx: number;
  workflowTaskId: string;
  callId: string;
  name: string;
  phases: string[];
  logs: string[];
  outputPreview?: string;
  errorText?: string;
  status: WorkflowStatus;
  startedAtMs: number;
  completedAtMs: number | null;
  terminalObservedAtMs: number | null;
  lastActivityAtMs: number;
  children: Map<string, ChildTrack>;
  emittedStarted: boolean;
  emittedProgressSignature: string;
};

// ── child conversation log polling ───────────────────────────────────────────

type ChildPollResult = {
  changed: boolean;
  caughtUp: boolean;
  readOk: boolean;
};

type RawChildRow = { idx?: unknown; type?: unknown; status?: unknown; payload?: unknown; error?: unknown };

function applyChildRow(child: ChildTrack, row: RawChildRow, nowMs: number): number {
  if (typeof row.idx !== "number" || typeof row.type !== "number") return 0;
  const payload = row.payload instanceof Uint8Array ? row.payload : null;
  const errorBytes = row.error instanceof Uint8Array ? row.error : null;
  const rowBytes = (payload?.byteLength ?? 0) + (errorBytes?.byteLength ?? 0);
  const state = stepStatus(row.status);
  child.cursor = Math.max(child.cursor, row.idx);

  if (state === "running" || state === "waiting") {
    child.pendingStepIds.add(row.idx);
  } else {
    child.pendingStepIds.delete(row.idx);
  }

  const atMs = payload ? stepTimestampMs(payload, 8, 6, 32, 1) : null;
  if (atMs !== null) {
    child.startedAtMs = child.startedAtMs === null ? atMs : Math.min(child.startedAtMs, atMs);
    child.lastActivityAtMs = child.lastActivityAtMs === null ? atMs : Math.max(child.lastActivityAtMs, atMs);
  } else if (child.lastActivityAtMs === null) {
    child.lastActivityAtMs = nowMs;
  }

  if (row.type === STEP_TYPE_USER) {
    // A multi-use workflow agent starting a follow-up turn is running again.
    child.finishedViaFinish = false;
    child.stoppedTail = null;
    if (row.idx > 0) {
      child.errorText = null;
      child.statusHint = undefined;
      if (child.emittedTerminal) {
        child.emittedTerminal = false;
        child.needsResumeStart = true;
      }
    }
    return rowBytes;
  }

  if (row.type === STEP_TYPE_REPLY && payload) {
    const tokens = readStepUsageTokens(payload);
    if (tokens > 0) child.tokensByStep.set(row.idx, tokens);
    const reply = sub(payload, 20);
    let hasToolCall = false;
    for (const call of allBytes(reply, 7)) {
      hasToolCall = true;
      const name = textAt(call, 2).trim();
      if (name && name !== "finish") child.lastToolName = name;
    }
    // A closing summary reply after `finish` (no tool calls) does not reopen
    // the turn; only a new user turn or a reply issuing tool calls does.
    if (hasToolCall) {
      child.finishedViaFinish = false;
      child.stoppedTail = null;
    } else if (state === "done" || state === "running") {
      child.stoppedTail = null;
    }
    return rowBytes;
  }

  if (row.type === STEP_TYPE_ERROR && payload) {
    const msg = cleanErrorText(payload);
    if (msg) child.errorText = msg;
    child.stoppedTail = null;
    return rowBytes;
  }

  if (payload) {
    const call = sub(payload, 5, 4);
    const toolName = textAt(call, 2).trim();
    if (!toolName) return rowBytes;
    if (toolName === "finish") {
      if (state === "done") {
        child.finishedViaFinish = true;
        child.stoppedTail = null;
        child.finishPreview = formatFinishValue(textAt(call, 3)) ?? child.finishPreview;
      } else if (state === "failed") {
        child.errorText = cleanErrorText(errorBytes) || "finish failed";
      }
      return rowBytes;
    }
    child.toolCallSteps.add(row.idx);
    child.lastToolName = toolName;
    const refused = errorBytes !== null && REFUSAL.test(decodeText(errorBytes, MAX_ERROR_BYTES));
    if (refused) {
      child.stoppedTail = { refusedTool: toolName };
    } else if (state === "cancelled") {
      child.stoppedTail ??= { refusedTool: null };
    } else {
      child.stoppedTail = null;
    }
  }
  return rowBytes;
}

function pollChildLog(child: ChildTrack, nowMs: number, maxPages: number): ChildPollResult {
  const sig = logSignature(child.file);
  // Missing file (`-|-` or null path): nothing to read or retry.
  if (!sig || sig === "-|-") return { changed: false, caughtUp: true, readOk: true };
  if (sig === child.signature && child.caughtUp) return { changed: false, caughtUp: true, readOk: true };

  // Stream page-by-page inside the read callback under a strict byte budget
  // (MAX_CHILD_POLL_BYTES) so a long child log never buffers hundreds of MiB
  // or stalls the host event loop; any unread remainder resumes next tick.
  const outcome = withReadOnlyStepsDb(child.file, (db, errorCol) => {
    let changed = false;
    let bytesRead = 0;
    const seen = new Set<number>();

    if (child.pendingStepIds.size > 0) {
      const ids = [...child.pendingStepIds];
      for (let offset = 0; offset < ids.length; offset += CHILD_READ_BATCH) {
        const chunk = ids.slice(offset, offset + CHILD_READ_BATCH);
        const placeholders = chunk.map(() => "?").join(", ");
        const pendingRows = db
          .prepare(
            `SELECT idx, step_type AS type, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx IN (${placeholders}) ORDER BY idx`,
          )
          .all<RawChildRow>(MAX_CHILD_PAYLOAD_BYTES, ...chunk);
        for (const row of pendingRows) {
          if (typeof row.idx === "number") seen.add(row.idx);
          bytesRead += applyChildRow(child, row, nowMs);
          changed = true;
        }
        if (bytesRead >= MAX_CHILD_POLL_BYTES) {
          return { changed, caughtUp: false };
        }
      }
    }

    const pageStmt = db.prepare(
      `SELECT idx, step_type AS type, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx > ? ORDER BY idx LIMIT ?`,
    );
    let caughtUp = false;
    for (let page = 0; page < maxPages; page += 1) {
      const pageRows = pageStmt.all<RawChildRow>(MAX_CHILD_PAYLOAD_BYTES, child.cursor, CHILD_READ_BATCH);
      for (const row of pageRows) {
        if (typeof row.idx === "number") {
          if (seen.has(row.idx)) {
            child.cursor = Math.max(child.cursor, row.idx);
            continue;
          }
          seen.add(row.idx);
        }
        bytesRead += applyChildRow(child, row, nowMs);
        changed = true;
      }
      if (pageRows.length < CHILD_READ_BATCH) {
        caughtUp = true;
        break;
      }
      if (bytesRead >= MAX_CHILD_POLL_BYTES) {
        break;
      }
    }

    return { changed, caughtUp };
  });
  if (!outcome) return { changed: false, caughtUp: false, readOk: false };

  child.caughtUp = outcome.caughtUp;
  if (outcome.caughtUp) child.signature = sig;
  return { changed: outcome.changed, caughtUp: outcome.caughtUp, readOk: true };
}

// ── progress projection ──────────────────────────────────────────────────────

function childTokens(child: ChildTrack): number | undefined {
  if (!child.tokensByStep.size) return undefined;
  let total = 0;
  for (const tokens of child.tokensByStep.values()) total += tokens;
  return total > 0 ? total : undefined;
}

function childDurationMs(child: ChildTrack, nowMs: number, status: AgentChatWorkflowAgent["status"]): number | undefined {
  if (child.startedAtMs === null) return undefined;
  const endMs = status === "running" ? Math.max(nowMs, child.lastActivityAtMs ?? nowMs) : (child.lastActivityAtMs ?? nowMs);
  return Math.max(0, endMs - child.startedAtMs);
}

function resolveChildStatus(
  child: ChildTrack,
  workflowTerminal: boolean,
): AgentChatWorkflowAgent["status"] {
  if (child.statusHint === "failed") return "failed";
  if (child.statusHint === "stopped") return "stopped";
  if (child.statusHint === "completed") return "completed";
  if (child.finishedViaFinish) return "completed";
  if (child.errorText) return "failed";
  if (child.stoppedTail) return "stopped";
  if (workflowTerminal) return "stopped";
  return "running";
}

function resolveChildSummary(child: ChildTrack, status: AgentChatWorkflowAgent["status"]): string {
  const detail = status === "failed"
    ? (child.logResultPreview || child.errorText || "failed")
    : status === "stopped"
      ? (child.stoppedTail?.refusedTool
        ? `Stopped when ${child.stoppedTail.refusedTool} was refused.`
        : child.logResultPreview || "Workflow ended before this agent finished.")
      : status === "completed"
        ? (child.logResultPreview || child.finishPreview || "done")
        : (child.lastToolName ? `Running ${child.lastToolName}` : "Running");
  return clipWorkflowText(detail) ?? "Running";
}

function buildWorkflowProgress(run: WorkflowRun, nowMs: number, workflowTerminal: boolean): AgentChatWorkflowProgress {
  const phases: AgentChatWorkflowPhase[] = run.phases
    .slice(0, MAX_PHASES)
    .map((title, index) => ({ index, title: clipWorkflowText(title) ?? `Phase ${index + 1}` }));

  const agents: AgentChatWorkflowAgent[] = [];
  let runningCount = 0;
  let doneCount = 0;
  let failedCount = 0;

  const sortedChildren = [...run.children.values()].sort((left, right) => left.index - right.index);
  for (const child of sortedChildren.slice(0, MAX_AGENTS)) {
    const status = resolveChildStatus(child, workflowTerminal);
    if (status === "running") runningCount += 1;
    else if (status === "completed") doneCount += 1;
    else if (status === "failed") failedCount += 1;

    const tokens = childTokens(child);
    const toolCalls = child.toolCallSteps.size > 0 ? child.toolCallSteps.size : undefined;
    const durationMs = childDurationMs(child, nowMs, status);
    const lastActivityAt = child.lastActivityAtMs !== null
      ? new Date(child.lastActivityAtMs).toISOString()
      : undefined;

    agents.push({
      key: clipWorkflowText(child.conversationId) ?? `${run.workflowTaskId}::a${child.index}`,
      index: child.index,
      name: clipWorkflowText(child.name) ?? `Agent #${child.index + 1}`,
      status,
      summary: resolveChildSummary(child, status),
      agentId: clipWorkflowText(child.conversationId),
      ...(child.agentType ? { agentType: clipWorkflowText(child.agentType) } : {}),
      ...(child.phaseTitle ? { phaseTitle: clipWorkflowText(child.phaseTitle) } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(child.lastToolName ? { lastToolName: clipWorkflowText(child.lastToolName) } : {}),
      ...(lastActivityAt ? { lastActivityAt } : {}),
    });
  }

  return {
    phases,
    agents,
    queuedCount: 0,
    runningCount,
    doneCount,
    failedCount,
  };
}

function summarizeWorkflowRun(run: WorkflowRun, progress: AgentChatWorkflowProgress): string {
  if (run.status === "failed" && run.errorText) return clipSummary(run.errorText);
  if (run.status === "stopped") return run.errorText ? clipSummary(run.errorText) : "Workflow stopped.";
  const currentPhase = [...progress.agents]
    .reverse()
    .find((agent) => agent.status === "running" && agent.phaseTitle !== undefined)?.phaseTitle
    ?? progress.phases.at(-1)?.title;
  const counts: string[] = [];
  if (progress.runningCount > 0) counts.push(`${progress.runningCount} running`);
  if (progress.doneCount > 0) counts.push(`${progress.doneCount} done`);
  if (progress.failedCount > 0) counts.push(`${progress.failedCount} failed`);
  const parts: string[] = [];
  if (currentPhase) parts.push(currentPhase);
  if (counts.length) parts.push(counts.join(" · "));
  else if (run.status === "completed" && run.outputPreview) parts.push(run.outputPreview);
  else if (run.logs.length) parts.push(run.logs.at(-1)!);
  const joined = parts.join(" — ");
  if (joined) return clipWorkflowText(joined) ?? joined;
  return run.status === "completed" ? "Workflow completed." : "Running workflow";
}

function childUsage(agent: AgentChatWorkflowAgent): AgentChatSubagentUsage | undefined {
  if (agent.tokens === undefined && agent.toolCalls === undefined && agent.durationMs === undefined) {
    return undefined;
  }
  return {
    ...(agent.tokens !== undefined ? { totalTokens: agent.tokens } : {}),
    ...(agent.toolCalls !== undefined ? { toolUses: agent.toolCalls } : {}),
    ...(agent.durationMs !== undefined ? { durationMs: agent.durationMs } : {}),
  };
}

function childEmitSignature(agent: AgentChatWorkflowAgent): string {
  // Omit `durationMs`: for running agents it advances every tick and would
  // persist redundant `subagent_progress` rows; the UI renders live elapsed time.
  return [
    agent.name,
    agent.status,
    agent.summary,
    agent.lastToolName ?? "",
    agent.tokens ?? "",
    agent.toolCalls ?? "",
    agent.phaseTitle ?? "",
  ].join("|");
}

function workflowEmitSignature(run: WorkflowRun, progress: AgentChatWorkflowProgress, summary: string): string {
  return JSON.stringify({
    status: run.status,
    summary,
    phases: progress.phases,
    agents: progress.agents.map((agent) => ({
      key: agent.key,
      name: agent.name,
      status: agent.status,
      summary: agent.summary,
      phaseTitle: agent.phaseTitle,
      lastToolName: agent.lastToolName,
      tokens: agent.tokens,
      toolCalls: agent.toolCalls,
    })),
  });
}

function parseTaskNotificationHeader(content: string): {
  status: WorkflowStatus | null;
  errorLine?: string;
} {
  const lines = content.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) => line.trim().length > 0);
  if (headerIdx === -1) return { status: null };
  const headerLine = lines[headerIdx]!.trim();

  if (/\bfailed with result:/i.test(headerLine)) {
    let errorLine: string | undefined;
    for (let i = headerIdx + 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      if (/^(?:Logs?|Output):/i.test(trimmed)) break;
      if (trimmed.startsWith("- ")) continue;
      errorLine = trimmed;
      break;
    }
    return { status: "failed", ...(errorLine ? { errorLine } : {}) };
  }
  if (/\bfinished with result:/i.test(headerLine)) {
    return { status: "completed" };
  }
  if (/\b(?:cancell?ed|stopped)\b/i.test(headerLine)) {
    return { status: "stopped" };
  }
  return { status: null };
}

// ── tracker ──────────────────────────────────────────────────────────────────

export type AntigravityWorkflowTracker = {
  /** Signal that ACP saw a `run_workflow` tool_call during an open turn. */
  watchInTurn(): void;
  /** The machine slept this long: that time is no workflow's silence. */
  discountSleep(sleptMs: number): void;
  /** True while watching a live turn for `run_workflow` steps or tracking an open workflow. */
  isWatching(): boolean;
  /** Observe a `run_workflow` tool step seen by `antigravityChildWork.readParent`. */
  observeStep(step: Extract<AntigravityStep, { kind: "tool" }>, events: AcpBackgroundEvent[]): void;
  /** Observe a `101` message step (background workflow completion notification). */
  observeMessage(step: Extract<AntigravityStep, { kind: "message" }>, events: AcpBackgroundEvent[]): void;
  /** Poll active workflows and their child conversation DBs. */
  poll(events: AcpBackgroundEvent[], opts: { inTurn: boolean }): void;
  /** True while any workflow is still running (keeps the chat from idling out). */
  hasOpenWork(): boolean;
  /** Running workflow count (or running child agents within them) for Work-row counts. */
  runningCount(): number;
  /** Settle all active workflows as stopped when the Antigravity process closes. */
  dispose(events: AcpBackgroundEvent[]): void;
};

export function createAntigravityWorkflowTracker(args: {
  sessionId: string;
  parentFile: string | null;
  cliDir?: string;
  now?: () => number;
}): AntigravityWorkflowTracker {
  const now = args.now ?? Date.now;
  const activeRuns = new Map<number, WorkflowRun>();
  const pendingStepIndices = new Map<number, number>();
  const settledStepIndices = new Set<number>();
  let scanCursor = args.parentFile ? antigravityLastStepIndex(args.parentFile) ?? -1 : -1;
  let lastParentSignature = logSignature(args.parentFile);
  let watchingInTurn = false;

  const mergePhases = (run: WorkflowRun, nextPhases: readonly string[], at: number): boolean => {
    const seen = new Set(run.phases);
    let added = false;
    for (const phase of nextPhases) {
      if (!seen.has(phase) && run.phases.length < MAX_PHASES) {
        seen.add(phase);
        run.phases.push(phase);
        added = true;
      }
    }
    if (added) run.lastActivityAtMs = at;
    return added;
  };

  const upsertChildTrack = (run: WorkflowRun, ref: ParsedWorkflowAgentRef, at: number): boolean => {
    const existing = run.children.get(ref.conversationId);
    if (existing) {
      let updated = false;
      if (ref.name && ref.name !== `Agent #${existing.index + 1}` && ref.name !== existing.name) {
        existing.name = ref.name;
        updated = true;
      }
      if (ref.agentType && ref.agentType !== existing.agentType) {
        existing.agentType = ref.agentType;
        updated = true;
      }
      if (ref.phaseTitle && ref.phaseTitle !== existing.phaseTitle) {
        existing.phaseTitle = ref.phaseTitle;
        updated = true;
      }
      if (ref.statusHint && ref.statusHint !== existing.statusHint) {
        existing.statusHint = ref.statusHint;
        updated = true;
      }
      if (ref.resultPreview && ref.resultPreview !== existing.logResultPreview) {
        existing.logResultPreview = ref.resultPreview;
        updated = true;
      }
      if (updated) run.lastActivityAtMs = at;
      return updated;
    }
    if (run.children.size >= MAX_AGENTS) return false;
    run.children.set(ref.conversationId, {
      conversationId: ref.conversationId,
      index: run.children.size,
      name: ref.name,
      ...(ref.agentType ? { agentType: ref.agentType } : {}),
      ...(ref.phaseTitle ? { phaseTitle: ref.phaseTitle } : {}),
      file: antigravityConversationFile(ref.conversationId, args.cliDir),
      signature: "",
      caughtUp: true,
      cursor: -1,
      pendingStepIds: new Set(),
      startedAtMs: null,
      lastActivityAtMs: null,
      tokensByStep: new Map(),
      toolCallSteps: new Set(),
      lastToolName: null,
      finishedViaFinish: false,
      finishPreview: null,
      errorText: null,
      stoppedTail: null,
      ...(ref.statusHint ? { statusHint: ref.statusHint } : {}),
      ...(ref.resultPreview ? { logResultPreview: ref.resultPreview } : {}),
      emittedStarted: false,
      emittedTerminal: false,
      needsResumeStart: false,
      emittedSignature: "",
    });
    run.lastActivityAtMs = at;
    return true;
  };

  const getOrCreateRun = (stepIdx: number, parsed: ParsedAntigravityWorkflowStep): WorkflowRun => {
    const existing = activeRuns.get(stepIdx);
    if (existing) return existing;
    const at = now();
    const run: WorkflowRun = {
      stepIdx,
      workflowTaskId: `wf:${parsed.callId || `step-${stepIdx}`}`,
      callId: parsed.callId,
      name: parsed.name,
      phases: [],
      logs: [],
      status: parsed.status,
      startedAtMs: parsed.startedAtMs ?? at,
      completedAtMs: parsed.completedAtMs,
      terminalObservedAtMs: parsed.status === "running" ? null : at,
      lastActivityAtMs: at,
      children: new Map(),
      emittedStarted: false,
      emittedProgressSignature: "",
    };
    activeRuns.set(stepIdx, run);
    return run;
  };

  const mergeParsedIntoRun = (run: WorkflowRun, parsed: ParsedAntigravityWorkflowStep): void => {
    const at = now();
    let changed = false;
    if (parsed.name && parsed.name !== "Dynamic workflow" && parsed.name !== run.name) {
      run.name = parsed.name;
      changed = true;
    }
    if (mergePhases(run, parsed.phases, at)) changed = true;
    if (
      parsed.logs.length
      && (parsed.logs.length !== run.logs.length || parsed.logs.some((line, index) => line !== run.logs[index]))
    ) {
      run.logs = parsed.logs;
      changed = true;
    }
    if (parsed.outputPreview && parsed.outputPreview !== run.outputPreview) {
      run.outputPreview = parsed.outputPreview;
      changed = true;
    }
    if (parsed.errorText && parsed.errorText !== run.errorText) {
      run.errorText = parsed.errorText;
      changed = true;
    }
    if (parsed.status !== run.status) {
      run.status = parsed.status;
      changed = true;
    }
    if (parsed.status !== "running" && run.terminalObservedAtMs === null) {
      run.terminalObservedAtMs = at;
    }
    if (parsed.startedAtMs !== null) run.startedAtMs = parsed.startedAtMs;
    if (parsed.completedAtMs !== null) run.completedAtMs = parsed.completedAtMs;
    for (const ref of parsed.agents) {
      if (upsertChildTrack(run, ref, at)) changed = true;
    }
    if (changed) run.lastActivityAtMs = at;
  };

  const syncRun = (
    run: WorkflowRun,
    events: AcpBackgroundEvent[],
    opts: { allowStaleCheck?: boolean; forceSettle?: boolean } = {},
  ): void => {
    const at = now();
    const maxPages = run.status === "running" ? CHILD_PAGES_PER_POLL : CHILD_PAGES_ON_FINAL_DRAIN;
    let anyChildChanged = false;
    let allChildrenDrained = true;
    for (const child of run.children.values()) {
      const polled = pollChildLog(child, at, maxPages);
      if (polled.changed) anyChildChanged = true;
      if (!polled.caughtUp || !polled.readOk) allChildrenDrained = false;
    }
    if (anyChildChanged) run.lastActivityAtMs = at;

    if (opts.allowStaleCheck && run.status === "running" && at - run.lastActivityAtMs > WORKFLOW_STALE_MS) {
      run.status = "stopped";
      run.errorText = "No workflow update arrived before the stale window elapsed.";
    }
    if (run.status !== "running" && run.terminalObservedAtMs === null) {
      run.terminalObservedAtMs = at;
    }

    const drainTimedOut = run.terminalObservedAtMs !== null
      && at - run.terminalObservedAtMs >= FINAL_CHILD_DRAIN_GRACE_MS;
    const readyToSettle = run.status !== "running"
      && (opts.forceSettle === true || allChildrenDrained || drainTimedOut);

    const progress = buildWorkflowProgress(run, at, readyToSettle);
    const workflowSummary = summarizeWorkflowRun(run, progress);
    const workflowName = clipWorkflowText(run.name) ?? "Dynamic workflow";
    const progressSig = workflowEmitSignature(run, progress, workflowSummary);

    // Emit parent start or progress BEFORE child events so `SubagentWorkflowRunView`
    // and `ChatWorkflowActiveCard` always see the parent workflow snapshot first.
    if (!run.emittedStarted) {
      run.emittedStarted = true;
      run.emittedProgressSignature = progressSig;
      events.push({
        kind: "subagent_started",
        taskId: run.workflowTaskId,
        label: workflowName,
        description: workflowName,
        agentType: "workflow",
        parentToolUseId: run.callId || null,
        taskType: "local_workflow",
        workflowName,
        workflowProgress: progress,
      });
    } else if (!readyToSettle && progressSig !== run.emittedProgressSignature) {
      run.emittedProgressSignature = progressSig;
      events.push({
        kind: "subagent_progress",
        taskId: run.workflowTaskId,
        label: workflowName,
        description: workflowName,
        agentType: "workflow",
        summary: workflowSummary,
        lastToolName: null,
        taskType: "local_workflow",
        workflowName,
        workflowProgress: progress,
      });
    }

    // Emit child lifecycle transitions using `<workflowTaskId>::a<index>` for
    // workflow grouping and `agentId = childConversationId` for transcript lookup.
    for (const agent of progress.agents) {
      const child = agent.agentId ? run.children.get(agent.agentId) : undefined;
      if (!child) continue;
      const childTaskId = `${run.workflowTaskId}::a${agent.index}`;
      const usage = childUsage(agent);
      const sig = childEmitSignature(agent);

      if (!child.emittedStarted || child.needsResumeStart) {
        const resumed = child.emittedStarted && child.needsResumeStart;
        child.emittedStarted = true;
        child.needsResumeStart = false;
        child.emittedSignature = sig;
        // Omit `workflowName` on child rows: `SubagentActivityCards` treats a
        // row carrying `workflowName` as the parent workflow card and replaces
        // the card title with the workflow's name. Lineage (`::a<index>`) and
        // the parent's `workflowProgress` roster already group the children.
        events.push({
          kind: "subagent_started",
          taskId: childTaskId,
          agentId: child.conversationId,
          ...(resumed ? { resumed: true } : {}),
          label: agent.name,
          description: agent.name,
          agentType: agent.agentType ?? "self",
          parentToolUseId: null,
          taskType: "subagent",
        });
        if (agent.status !== "running") {
          child.emittedTerminal = true;
          events.push({
            kind: "subagent_result",
            taskId: childTaskId,
            agentId: child.conversationId,
            label: agent.name,
            agentType: agent.agentType ?? "self",
            status: agent.status,
            summary: agent.summary,
            ...(usage ? { usage } : {}),
            taskType: "subagent",
          });
        }
        continue;
      }

      if (child.emittedTerminal) continue;

      if (agent.status !== "running") {
        child.emittedTerminal = true;
        child.emittedSignature = sig;
        events.push({
          kind: "subagent_result",
          taskId: childTaskId,
          agentId: child.conversationId,
          label: agent.name,
          agentType: agent.agentType ?? "self",
          status: agent.status,
          summary: agent.summary,
          ...(usage ? { usage } : {}),
          taskType: "subagent",
        });
        continue;
      }

      if (sig !== child.emittedSignature) {
        child.emittedSignature = sig;
        events.push({
          kind: "subagent_progress",
          taskId: childTaskId,
          agentId: child.conversationId,
          label: agent.name,
          description: agent.name,
          agentType: agent.agentType ?? "self",
          summary: agent.summary,
          lastToolName: agent.lastToolName ?? null,
          ...(usage ? { usage } : {}),
          taskType: "subagent",
        });
      }
    }

    if (readyToSettle && run.status !== "running") {
      activeRuns.delete(run.stepIdx);
      settledStepIndices.add(run.stepIdx);
      const totalTokens = progress.agents.reduce((sum, agent) => sum + (agent.tokens ?? 0), 0);
      const totalTools = progress.agents.reduce((sum, agent) => sum + (agent.toolCalls ?? 0), 0);
      const durationMs = Math.max(0, (run.completedAtMs ?? at) - run.startedAtMs);
      const parentUsage: AgentChatSubagentUsage = {
        durationMs,
        ...(totalTokens > 0 ? { totalTokens } : {}),
        ...(totalTools > 0 ? { toolUses: totalTools } : {}),
      };
      events.push({
        kind: "subagent_result",
        taskId: run.workflowTaskId,
        label: workflowName,
        agentType: "workflow",
        status: run.status,
        summary: workflowSummary,
        usage: parentUsage,
        taskType: "local_workflow",
        workflowName,
        workflowProgress: progress,
      });
    }
  };

  type RawParentRow = { idx?: unknown; status?: unknown; payload?: unknown; error?: unknown };

  const parseParentRow = (row: RawParentRow): ParsedAntigravityWorkflowStep | null => {
    if (typeof row.idx !== "number") return null;
    return parseAntigravityWorkflowStep(
      row.idx,
      row.payload instanceof Uint8Array ? row.payload : null,
      row.status,
      row.error instanceof Uint8Array ? row.error : null,
    );
  };

  const upsertFromStepIdx = (stepIdx: number, events: AcpBackgroundEvent[]): boolean => {
    if (settledStepIndices.has(stepIdx)) {
      pendingStepIndices.delete(stepIdx);
      return true;
    }
    const row = withReadOnlyStepsDb(args.parentFile, (db, errorCol) =>
      db
        .prepare(
          `SELECT idx, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx = ? LIMIT 1`,
        )
        .get<RawParentRow>(MAX_WORKFLOW_PAYLOAD_BYTES, stepIdx) ?? null,
    );
    if (row === undefined) return false;
    pendingStepIndices.delete(stepIdx);
    if (!row) return true;
    const parsed = parseParentRow(row);
    if (!parsed) return true;
    scanCursor = Math.max(scanCursor, stepIdx);
    const run = getOrCreateRun(stepIdx, parsed);
    mergeParsedIntoRun(run, parsed);
    syncRun(run, events);
    return true;
  };

  /**
   * Opens the parent DB once per tick to read active runs, any failed point
   * lookups waiting for retry, and (while watching a live turn) newly spawned
   * `run_workflow` steps.
   */
  const refreshParentRuns = (scanNew: boolean, includeActive: boolean): { ok: boolean } => {
    const queryIds = new Set<number>(pendingStepIndices.keys());
    if (includeActive) {
      for (const stepIdx of activeRuns.keys()) queryIds.add(stepIdx);
    }
    if (!scanNew && !queryIds.size) return { ok: true };

    const idsToQuery = [...queryIds];
    const result = withReadOnlyStepsDb(args.parentFile, (db, errorCol) => {
      const updates: RawParentRow[] = [];
      let caughtUp = true;
      const seenIdx = new Set<number>();

      if (idsToQuery.length) {
        const placeholders = idsToQuery.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT idx, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx IN (${placeholders})`,
          )
          .all<RawParentRow>(MAX_WORKFLOW_PAYLOAD_BYTES, ...idsToQuery);
        for (const row of rows) {
          if (typeof row.idx === "number") seenIdx.add(row.idx);
          updates.push(row);
        }
      }

      if (scanNew) {
        const newRows = db
          .prepare(
            `SELECT idx, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx LIMIT ?`,
          )
          .all<RawParentRow>(MAX_WORKFLOW_PAYLOAD_BYTES, scanCursor, STEP_TYPE_GENERIC, PARENT_SCAN_BATCH);
        caughtUp = newRows.length < PARENT_SCAN_BATCH;
        for (const row of newRows) {
          if (typeof row.idx === "number") {
            scanCursor = Math.max(scanCursor, row.idx);
            if (seenIdx.has(row.idx)) continue;
            seenIdx.add(row.idx);
          }
          updates.push(row);
        }
      }

      return { updates, caughtUp };
    });

    if (!result) return { ok: false };
    // Every pending step index was either returned or confirmed absent.
    for (const stepIdx of idsToQuery) pendingStepIndices.delete(stepIdx);
    for (const row of result.updates) {
      if (typeof row.idx !== "number" || settledStepIndices.has(row.idx)) continue;
      const parsed = parseParentRow(row);
      if (!parsed) continue;
      scanCursor = Math.max(scanCursor, row.idx);
      const run = getOrCreateRun(row.idx, parsed);
      mergeParsedIntoRun(run, parsed);
    }
    return { ok: result.caughtUp };
  };

  const taskPrefix = `${args.sessionId}/task-`;

  return {
    watchInTurn() {
      watchingInTurn = true;
    },

    discountSleep(sleptMs) {
      for (const run of activeRuns.values()) run.lastActivityAtMs += sleptMs;
      for (const [stepIdx, queuedAt] of pendingStepIndices) pendingStepIndices.set(stepIdx, queuedAt + sleptMs);
    },

    isWatching() {
      return watchingInTurn || activeRuns.size > 0 || pendingStepIndices.size > 0;
    },

    observeStep(step, events) {
      if (step.toolCall.name !== "run_workflow") return;
      if (!upsertFromStepIdx(step.idx, events) && !pendingStepIndices.has(step.idx)) {
        pendingStepIndices.set(step.idx, now());
      }
    },

    observeMessage(step, events) {
      if (!step.senderId || !step.senderId.startsWith(taskPrefix)) return;
      const suffix = step.senderId.slice(taskPrefix.length);
      if (!/^\d+$/.test(suffix)) return;
      const stepIdx = Number(suffix);
      if (!Number.isSafeInteger(stepIdx) || settledStepIndices.has(stepIdx)) return;

      // Refresh from the parent step first so `StepRenderInfo` and final status land.
      if (!upsertFromStepIdx(stepIdx, events) && !pendingStepIndices.has(stepIdx)) {
        pendingStepIndices.set(stepIdx, now());
      }
      const run = activeRuns.get(stepIdx);
      if (!run) return;

      // If the parent step has not flipped in place yet, settle from the task notification header.
      const at = now();
      const fromLogs = parseWorkflowLogLines(step.content);
      mergePhases(run, fromLogs.phases, at);
      for (const fromLog of fromLogs.agents.values()) upsertChildTrack(run, fromLog, at);
      const header = parseTaskNotificationHeader(step.content);
      if (header.status) {
        run.status = header.status;
        if (header.errorLine) run.errorText = header.errorLine;
      }
      syncRun(run, events);
    },

    poll(events, { inTurn }) {
      if (!inTurn) watchingInTurn = false;
      const at = now();
      for (const [stepIdx, queuedAt] of [...pendingStepIndices]) {
        if (at - queuedAt > WORKFLOW_STALE_MS) pendingStepIndices.delete(stepIdx);
      }

      const sig = logSignature(args.parentFile);
      const parentChanged = Boolean(sig && sig !== lastParentSignature);
      if (parentChanged || pendingStepIndices.size > 0) {
        const { ok } = refreshParentRuns(parentChanged && inTurn && watchingInTurn, parentChanged);
        if (parentChanged && ok) lastParentSignature = sig;
      }

      for (const run of [...activeRuns.values()]) {
        syncRun(run, events, { allowStaleCheck: true });
      }
    },

    hasOpenWork: () => activeRuns.size > 0 || pendingStepIndices.size > 0,

    runningCount: () => {
      let count = pendingStepIndices.size;
      for (const run of activeRuns.values()) {
        let runningAgents = 0;
        for (const child of run.children.values()) {
          if (resolveChildStatus(child, false) === "running") runningAgents += 1;
        }
        count += Math.max(1, runningAgents);
      }
      return count;
    },

    dispose(events) {
      watchingInTurn = false;
      pendingStepIndices.clear();
      for (const run of [...activeRuns.values()]) {
        run.status = "stopped";
        run.errorText = "The chat's Antigravity process closed before the workflow finished.";
        syncRun(run, events, { forceSettle: true });
      }
      activeRuns.clear();
    },
  };
}
