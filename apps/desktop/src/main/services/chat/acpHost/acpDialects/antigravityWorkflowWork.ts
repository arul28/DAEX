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

const CHILD_READ_BATCH = 200;
const PARENT_SCAN_BATCH = 100;
const WORKFLOW_STALE_MS = SESSION_STALE_AFTER_MS;
const REFUSAL = /\bdenied permission\b/i;

type ChildTrack = {
  conversationId: string;
  index: number;
  name: string;
  agentType?: string;
  phaseTitle?: string;
  file: string | null;
  signature: string;
  cursor: number;
  unsettledIdx: number | null;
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
  lastActivityAtMs: number;
  children: Map<string, ChildTrack>;
  emittedStarted: boolean;
  emittedProgressSignature: string;
};

// ── child conversation log polling ───────────────────────────────────────────

function pollChildLog(child: ChildTrack, nowMs: number): boolean {
  const sig = logSignature(child.file);
  if (!sig || sig === child.signature) return false;

  const fromIdx = child.unsettledIdx !== null ? child.unsettledIdx - 1 : child.cursor;
  type RawRow = { idx?: unknown; type?: unknown; status?: unknown; payload?: unknown; error?: unknown };
  const rows = withReadOnlyStepsDb(child.file, (db, errorCol) =>
    db
      .prepare(
        `SELECT idx, step_type AS type, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx > ? ORDER BY idx LIMIT ?`,
      )
      .all<RawRow>(MAX_CHILD_PAYLOAD_BYTES, fromIdx, CHILD_READ_BATCH),
  );
  if (!rows) return false;

  const caughtUp = rows.length < CHILD_READ_BATCH;
  if (caughtUp) child.signature = sig;
  child.unsettledIdx = null;

  let changed = false;
  for (const row of rows) {
    if (typeof row.idx !== "number" || typeof row.type !== "number") continue;
    const payload = row.payload instanceof Uint8Array ? row.payload : null;
    const state = stepStatus(row.status);
    child.cursor = Math.max(child.cursor, row.idx);
    changed = true;

    if (child.unsettledIdx === null && (state === "running" || state === "waiting")) {
      child.unsettledIdx = row.idx;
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
      if (row.idx > 0 && child.statusHint === "completed") child.statusHint = undefined;
      continue;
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
      continue;
    }

    if (row.type === STEP_TYPE_ERROR && payload) {
      const msg = cleanErrorText(payload);
      if (msg) child.errorText = msg;
      child.stoppedTail = null;
      continue;
    }

    if (payload) {
      const call = sub(payload, 5, 4);
      const toolName = textAt(call, 2).trim();
      if (!toolName) continue;
      if (toolName === "finish") {
        if (state === "done") {
          child.finishedViaFinish = true;
          child.stoppedTail = null;
          child.finishPreview = formatFinishValue(textAt(call, 3)) ?? child.finishPreview;
        } else if (state === "failed") {
          child.errorText = cleanErrorText(row.error instanceof Uint8Array ? row.error : null) || "finish failed";
        }
        continue;
      }
      child.toolCallSteps.add(row.idx);
      child.lastToolName = toolName;
      const refused = row.error instanceof Uint8Array && REFUSAL.test(decodeText(row.error, MAX_ERROR_BYTES));
      if (refused) {
        child.stoppedTail = { refusedTool: toolName };
      } else if (state === "cancelled") {
        child.stoppedTail ??= { refusedTool: null };
      } else {
        child.stoppedTail = null;
      }
    }
  }

  if (!caughtUp) child.unsettledIdx = null;
  return changed;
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
  return [
    agent.status,
    agent.summary,
    agent.lastToolName ?? "",
    agent.tokens ?? "",
    agent.toolCalls ?? "",
    agent.durationMs ?? "",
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
      status: agent.status,
      summary: agent.summary,
      phaseTitle: agent.phaseTitle,
      lastToolName: agent.lastToolName,
      tokens: agent.tokens,
      toolCalls: agent.toolCalls,
    })),
  });
}

// ── tracker ──────────────────────────────────────────────────────────────────

export type AntigravityWorkflowTracker = {
  /** Signal that ACP saw a `run_workflow` tool_call during an open turn. */
  watchInTurn(): void;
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
  const settledStepIndices = new Set<number>();
  let scanCursor = args.parentFile ? antigravityLastStepIndex(args.parentFile) ?? -1 : -1;
  let lastParentSignature = logSignature(args.parentFile);
  let watchingInTurn = false;

  const mergePhases = (run: WorkflowRun, nextPhases: readonly string[]): void => {
    const seen = new Set(run.phases);
    for (const phase of nextPhases) {
      if (!seen.has(phase) && run.phases.length < MAX_PHASES) {
        seen.add(phase);
        run.phases.push(phase);
      }
    }
  };

  const upsertChildTrack = (run: WorkflowRun, ref: ParsedWorkflowAgentRef, at: number): void => {
    const existing = run.children.get(ref.conversationId);
    if (existing) {
      if (ref.name && ref.name !== `Agent #${existing.index + 1}`) existing.name = ref.name;
      if (ref.agentType) existing.agentType = ref.agentType;
      if (ref.phaseTitle) existing.phaseTitle = ref.phaseTitle;
      if (ref.statusHint) existing.statusHint = ref.statusHint;
      if (ref.resultPreview) existing.logResultPreview = ref.resultPreview;
      return;
    }
    if (run.children.size >= MAX_AGENTS) return;
    run.children.set(ref.conversationId, {
      conversationId: ref.conversationId,
      index: run.children.size,
      name: ref.name,
      ...(ref.agentType ? { agentType: ref.agentType } : {}),
      ...(ref.phaseTitle ? { phaseTitle: ref.phaseTitle } : {}),
      file: antigravityConversationFile(ref.conversationId, args.cliDir),
      signature: "",
      cursor: -1,
      unsettledIdx: null,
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
      emittedSignature: "",
    });
    run.lastActivityAtMs = at;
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
    if (parsed.name && parsed.name !== "Dynamic workflow") run.name = parsed.name;
    mergePhases(run, parsed.phases);
    if (parsed.logs.length) run.logs = parsed.logs;
    if (parsed.outputPreview) run.outputPreview = parsed.outputPreview;
    if (parsed.errorText) run.errorText = parsed.errorText;
    run.status = parsed.status;
    if (parsed.startedAtMs !== null) run.startedAtMs = parsed.startedAtMs;
    if (parsed.completedAtMs !== null) run.completedAtMs = parsed.completedAtMs;
    for (const ref of parsed.agents) upsertChildTrack(run, ref, at);
  };

  const syncRun = (run: WorkflowRun, events: AcpBackgroundEvent[]): void => {
    const at = now();
    let anyChildChanged = false;
    for (const child of run.children.values()) {
      if (pollChildLog(child, at)) anyChildChanged = true;
    }
    if (anyChildChanged) run.lastActivityAtMs = at;

    const terminal = run.status !== "running";
    const progress = buildWorkflowProgress(run, at, terminal);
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
    } else if (!terminal && progressSig !== run.emittedProgressSignature) {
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

      if (!child.emittedStarted) {
        child.emittedStarted = true;
        child.emittedSignature = sig;
        // Omit `workflowName` on child rows: `SubagentActivityCards` treats a
        // row carrying `workflowName` as the parent workflow card and replaces
        // the card title with the workflow's name. Lineage (`::a<index>`) and
        // the parent's `workflowProgress` roster already group the children.
        events.push({
          kind: "subagent_started",
          taskId: childTaskId,
          agentId: child.conversationId,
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

    if (run.status !== "running") {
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
    if (settledStepIndices.has(stepIdx)) return true;
    const row = withReadOnlyStepsDb(args.parentFile, (db, errorCol) =>
      db
        .prepare(
          `SELECT idx, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx = ? LIMIT 1`,
        )
        .get<RawParentRow>(MAX_WORKFLOW_PAYLOAD_BYTES, stepIdx) ?? null,
    );
    if (row === undefined) return false;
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
   * Opens the parent DB once per changed tick to read both any newly spawned
   * `run_workflow` steps (while watching a live turn) and updates for already
   * active runs, without re-reading the same step twice in one tick.
   */
  const refreshParentRuns = (scanNew: boolean): { ok: boolean } => {
    const activeIds = [...activeRuns.keys()];
    if (!scanNew && !activeIds.length) return { ok: true };

    const result = withReadOnlyStepsDb(args.parentFile, (db, errorCol) => {
      const updates: RawParentRow[] = [];
      let caughtUp = true;
      const seenIdx = new Set<number>();

      if (activeIds.length) {
        const placeholders = activeIds.map(() => "?").join(", ");
        const activeRows = db
          .prepare(
            `SELECT idx, status, substr(step_payload, 1, ?) AS payload, ${errorCol} AS error FROM steps WHERE idx IN (${placeholders})`,
          )
          .all<RawParentRow>(MAX_WORKFLOW_PAYLOAD_BYTES, ...activeIds);
        for (const row of activeRows) {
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

    isWatching() {
      return watchingInTurn || activeRuns.size > 0;
    },

    observeStep(step, events) {
      if (step.toolCall.name !== "run_workflow") return;
      upsertFromStepIdx(step.idx, events);
    },

    observeMessage(step, events) {
      if (!step.senderId || !step.senderId.startsWith(taskPrefix)) return;
      const suffix = step.senderId.slice(taskPrefix.length);
      if (!/^\d+$/.test(suffix)) return;
      const stepIdx = Number(suffix);
      if (!Number.isSafeInteger(stepIdx) || settledStepIndices.has(stepIdx)) return;

      // Refresh from the parent step first so `StepRenderInfo` and final status land.
      upsertFromStepIdx(stepIdx, events);
      const run = activeRuns.get(stepIdx);
      if (!run) return;

      // If the parent step has not flipped in place yet, settle from the task notification.
      const at = now();
      const fromLogs = parseWorkflowLogLines(step.content);
      mergePhases(run, fromLogs.phases);
      for (const fromLog of fromLogs.agents.values()) upsertChildTrack(run, fromLog, at);
      if (/failed with result:/i.test(step.content)) {
        run.status = "failed";
        const errLine = step.content
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line && !/^Task id /i.test(line) && !/^Log:/i.test(line));
        if (errLine) run.errorText = errLine;
      } else if (/cancell?ed/i.test(step.content)) {
        run.status = "stopped";
      } else if (/finished with result:/i.test(step.content)) {
        run.status = "completed";
      }
      syncRun(run, events);
    },

    poll(events, { inTurn }) {
      if (!inTurn) watchingInTurn = false;
      const sig = logSignature(args.parentFile);
      if (sig && sig !== lastParentSignature) {
        const { ok } = refreshParentRuns(inTurn && watchingInTurn);
        if (ok) lastParentSignature = sig;
      }

      const at = now();
      for (const run of [...activeRuns.values()]) {
        if (run.status === "running" && at - run.lastActivityAtMs > WORKFLOW_STALE_MS) {
          run.status = "stopped";
          run.errorText = "No workflow update arrived before the stale window elapsed.";
        }
        syncRun(run, events);
      }
    },

    hasOpenWork: () => activeRuns.size > 0,

    runningCount: () => {
      let count = 0;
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
      for (const run of [...activeRuns.values()]) {
        run.status = "stopped";
        run.errorText = "The chat's Antigravity process closed before the workflow finished.";
        syncRun(run, events);
      }
      activeRuns.clear();
    },
  };
}
