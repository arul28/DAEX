import type { OpenCodeEvent } from "@opencode/client";
import type { AgentChatEvent, PendingInputRequest } from "../../../shared/types/chat";
import {
  createOpenCodeTurnUsage,
  openCodeUsageTotals,
  recordOpenCodeStepFinish,
  type OpenCodeTurnUsage,
} from "./openCodeTurnUsage";

/**
 * Child sessions (subagents) of an OpenCode chat, and the asks they raise, as
 * ADE chat events.
 *
 * Pure bookkeeping over the state the chat runtime owns: every function takes
 * that state, updates it, and returns the events to emit. The runtime emits
 * them and owns everything with side effects (cards, persistence, replies).
 */

export type OpenCodeSubagent = {
  description: string;
  turnId?: string;
  /** We restored this session without seeing the current run's start. */
  awaitingFirstExecution?: boolean;
  model: string | null;
  settled: boolean;
  /** Which run of the child this is: it can be continued after its end. */
  run: number;
  usage: OpenCodeTurnUsage;
  /** Of the child's reported cost, what a parent turn's total already counts. */
  billedCostUsd: number;
  /** Closing text of the child's latest text part: its result summary. */
  lastText: string | null;
  /** The input of each tool call that has not ended, by call id. */
  toolInputs: Map<string, unknown>;
};

/** A `subagent` call the parent made whose child session has not appeared yet. */
export type OpenCodeSubagentCall = { callId: string; description: string };

export type OpenCodeChildSessions = {
  parentSessionId: string;
  /** Child sessions of the chat's session, including nested ones. */
  subagents: Map<string, OpenCodeSubagent>;
  pendingSubagentCalls: OpenCodeSubagentCall[];
  /** The parent's `subagent` tool call that launched a child, when the turn saw it. */
  callForChild(childId: string): string | null;
  /** The parent's currently active turn id, used to attribute resumed child runs. */
  activeTurnId?: string | null;
};

type SubagentStatus = "completed" | "failed" | "stopped";

export type OpenCodePermissionAsk = Extract<OpenCodeEvent, { type: "permission.asked" }>["data"];

function usageFields(child: OpenCodeSubagent): { usage?: { totalTokens: number; costUsd?: number } } {
  const { totalTokens, costUsd } = openCodeUsageTotals(child.usage);
  if (totalTokens <= 0) return {};
  return { usage: { totalTokens, ...(costUsd > 0 ? { costUsd } : {}) } };
}

/**
 * The cost children reported since the last call, marked as counted. A
 * parent turn's total adds it, so what subagents spend reaches the chat's
 * cost, and each dollar lands on exactly one turn: a background child that
 * keeps working after its turn ended bills the next one.
 */
export function takeUnbilledOpenCodeChildCost(state: Pick<OpenCodeChildSessions, "subagents">): number {
  let total = 0;
  for (const child of state.subagents.values()) {
    const { costUsd } = openCodeUsageTotals(child.usage);
    const unbilled = costUsd - child.billedCostUsd;
    if (unbilled > 0) {
      total += unbilled;
      child.billedCostUsd = costUsd;
    }
  }
  return total;
}

/** Remember a parent `subagent` call, so the child it launches carries its description. */
export function rememberOpenCodeSubagentCall(state: OpenCodeChildSessions, callId: string, input: unknown): void {
  const record = input && typeof input === "object" ? input as { description?: unknown; agent?: unknown; sessionID?: unknown } : {};
  // A follow-up to an existing child (`sessionID`) starts no new session, so
  // a call left waiting here would label and link the next new child.
  if (typeof record.sessionID === "string" && record.sessionID.trim()) return;
  const description = typeof record.description === "string" && record.description.trim()
    ? record.description.trim()
    : typeof record.agent === "string" ? `${record.agent} subagent` : "Subagent";
  state.pendingSubagentCalls.push({ callId, description });
}

/** Remove a pending `subagent` call that settled without creating a child session. */
export function forgetOpenCodeSubagentCall(state: OpenCodeChildSessions, callId: string): void {
  const index = state.pendingSubagentCalls.findIndex((entry) => entry.callId === callId);
  if (index >= 0) state.pendingSubagentCalls.splice(index, 1);
}

/** A previous run is already billed. Restore its identity without emitting
 * a start or consuming the next new child's pending tool call. */
export function hydrateOpenCodeChild(
  state: OpenCodeChildSessions,
  child: { id: string; parentID?: string; title?: string; agent?: string; model?: { providerID: string; id: string } },
): void {
  if (!child.parentID || (child.parentID !== state.parentSessionId && !state.subagents.has(child.parentID))) return;
  if (!child.id || child.id === state.parentSessionId || state.subagents.has(child.id)) return;
  state.subagents.set(child.id, {
    description: child.title?.trim() || (child.agent ? `${child.agent} subagent` : "Subagent"),
    awaitingFirstExecution: true,
    model: child.model ? `${child.model.providerID}/${child.model.id}` : null,
    settled: true,
    run: 1,
    usage: createOpenCodeTurnUsage(),
    billedCostUsd: 0,
    toolInputs: new Map(),
    lastText: null,
  });
}

/** Track a new child session. Null when it is already tracked. */
export function openCodeChildStarted(
  state: OpenCodeChildSessions,
  child: { sessionID: string; parentID?: string | null; agent?: string; model?: { providerID?: string; id?: string } | null },
  turnId?: string,
): Extract<AgentChatEvent, { type: "subagent_started" }> | null {
  if (state.subagents.has(child.sessionID)) return null;
  const knownCallId = state.callForChild(child.sessionID);
  let call: OpenCodeSubagentCall | undefined;
  if (child.parentID === state.parentSessionId) {
    if (knownCallId) {
      const matchIndex = state.pendingSubagentCalls.findIndex((entry) => entry.callId === knownCallId);
      if (matchIndex >= 0) {
        call = state.pendingSubagentCalls.splice(matchIndex, 1)[0];
      }
    }
    if (!call && !knownCallId) {
      call = state.pendingSubagentCalls.shift();
    }
  }
  const model = child.model?.providerID && child.model.id ? `${child.model.providerID}/${child.model.id}` : null;
  const description = call?.description ?? (child.agent ? `${child.agent} subagent` : "Subagent");
  state.subagents.set(child.sessionID, {
    description,
    turnId,
    model,
    settled: false,
    run: 1,
    usage: createOpenCodeTurnUsage(),
    billedCostUsd: 0,
    toolInputs: new Map(),
    lastText: null,
  });
  return {
    type: "subagent_started",
    taskId: child.sessionID,
    parentToolUseId: knownCallId ?? call?.callId ?? null,
    description,
    turnId,
    ...(model ? { model } : {}),
  };
}

/** Resume a tracked settled child (on `session.execution.started` or reconcile). */
export function openCodeChildResumed(
  state: OpenCodeChildSessions,
  childId: string,
): Extract<AgentChatEvent, { type: "subagent_started" }> | null {
  const child = state.subagents.get(childId);
  if (!child || !child.settled) return null;
  child.settled = false;
  child.run += 1;
  child.lastText = null;
  child.awaitingFirstExecution = false;
  child.turnId = state.activeTurnId ?? undefined;
  return {
    type: "subagent_started",
    resumed: true,
    taskId: childId,
    parentToolUseId: state.callForChild(childId),
    description: child.description,
    turnId: child.turnId,
    ...(child.model ? { model: child.model } : {}),
  };
}

/** Settle a child once. Null when it is unknown or already settled. */
export function openCodeChildSettled(
  state: OpenCodeChildSessions,
  childId: string,
  status: SubagentStatus,
  summary: string,
): AgentChatEvent | null {
  const child = state.subagents.get(childId);
  if (!child || child.settled) return null;
  child.settled = true;
  return {
    type: "subagent_result",
    taskId: childId,
    parentToolUseId: state.callForChild(childId),
    status,
    summary,
    finalSummary: summary,
    ...usageFields(child),
    turnId: child.turnId,
  };
}

/** Mark a child blocked on an ask, or clear it (`reason` null). */
export function openCodeChildBlocked(
  state: OpenCodeChildSessions,
  childId: string,
  reason: string | null,
): AgentChatEvent | null {
  const child = state.subagents.get(childId);
  if (!child) return null;
  return {
    type: "subagent_progress",
    taskId: childId,
    parentToolUseId: state.callForChild(childId),
    description: child.description,
    summary: reason ? `Waiting for approval — ${reason}` : child.description,
    blockedReason: reason,
    turnId: child.turnId,
  };
}

/**
 * A tracked child's own stream: progress, usage, and its end. Asks and forms
 * are not handled here; the runtime routes them for parent and child alike.
 */
export function mapOpenCodeChildEvent(
  state: OpenCodeChildSessions,
  childId: string,
  child: OpenCodeSubagent,
  event: OpenCodeEvent,
): AgentChatEvent[] {
  const settle = (status: SubagentStatus, summary: string): AgentChatEvent[] => {
    // A live end can beat the initial active() snapshot. Consume it once,
    // invalidate a stale running snapshot and never replay a historical delete.
    if (child.awaitingFirstExecution && event.type !== "session.deleted") {
      child.awaitingFirstExecution = false;
      child.run += 1;
      child.settled = false;
    }
    const settled = openCodeChildSettled(state, childId, status, summary);
    return settled ? [settled] : [];
  };
  switch (event.type) {
    case "session.tool.called":
      child.toolInputs.set(event.data.id, event.data.input);
      return [];
    case "session.tool.success":
    case "session.tool.failed":
      child.toolInputs.delete(event.data.id);
      return [];
    case "session.text.ended":
      child.lastText = event.data.text;
      return [];
    case "session.step.ended":
      recordOpenCodeStepFinish(child.usage, `step:${event.data.assistantMessageID}`, event.data, { describesContext: true });
      return [{
        type: "subagent_progress",
        taskId: childId,
        parentToolUseId: state.callForChild(childId),
        description: child.description,
        summary: child.description,
        ...usageFields(child),
        turnId: child.turnId,
      }];
    case "session.execution.started": {
      // A finished child continued by id is running again.
      const resumed = openCodeChildResumed(state, childId);
      return resumed ? [resumed] : [];
    }
    case "session.execution.succeeded":
      return settle("completed", child.lastText?.trim() || child.description);
    case "session.execution.failed":
      return settle("failed", event.data.error?.message || "Subagent failed");
    case "session.execution.interrupted":
      return settle("stopped", "Subagent stopped");
    case "session.deleted": {
      const out = settle("stopped", "Subagent session deleted");
      state.subagents.delete(childId);
      return out;
    }
    default:
      return [];
  }
}

/**
 * An OpenCode permission ask as ADE's approval card. A child's ask is
 * attributed to its subagent, so the card and status read "Subagent X is
 * waiting", not an anonymous parent ask.
 */
export function buildOpenCodePermissionRequest(
  ask: OpenCodePermissionAsk,
  context: { child: OpenCodeSubagent | undefined; turnId: string | null },
): { itemId: string; category: "bash" | "write"; description: string; request: PendingInputRequest } {
  const action = ask.action.trim().toLowerCase();
  const resources = ask.resources ?? [];
  const plain = ask.message?.trim()
    || (resources.length ? `${action}: ${resources.join(", ")}` : action || "Approval required");
  const description = context.child ? `${context.child.description} · ${plain}` : plain;
  const itemId = ask.source?.id ?? ask.id;
  return {
    itemId,
    category: action === "shell" ? "bash" : "write",
    description,
    request: {
      requestId: ask.id,
      itemId,
      source: "opencode",
      kind: "approval",
      description,
      questions: [],
      allowsFreeform: false,
      blocking: true,
      canProceedWithoutAnswer: false,
      providerMetadata: {
        type: action,
        resources,
        // Managed policy can require a fresh decision or disable saved approvals.
        persistenceSupported: ask.metadata?.required !== true && Boolean(ask.save?.length),
        metadata: ask.metadata ?? {},
        callId: ask.source?.id ?? null,
        childSessionId: context.child ? ask.sessionID : null,
      },
      turnId: context.turnId ?? undefined,
    },
  };
}
