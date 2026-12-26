import { isSubagentPlaceholderSummary } from "./chatSubagents";
import type { AgentChatEvent, AgentChatEventEnvelope } from "./types/chat";

/**
 * Subagent progress is state, not history: each `subagent_progress` event
 * replaces the one before it. A workflow with 40 agents emits several a second
 * for hours. One real chat grew to 587 MB that way, and its last message sat
 * behind 41,000 rows, nearly all of them progress, which draws nothing.
 *
 * Readers build an agent's state by folding its events and keep an older
 * value for a field a newer event does not carry. So a run of progress can lose
 * a row only when a later row of the SAME SHAPE (the same fields) exists. What
 * stays is:
 *
 * - the first progress row of a run: it dates the agent when its start row is
 *   not in the window, and it keeps the oldest row of a page in the page, which
 *   is a client's cursor for the page before it;
 * - the newest row of each shape: for every field, the newest row that has it.
 *
 * A run ends at the agent's own start or result, so nothing moves across those.
 */
export type SubagentProgressRow =
  | { kind: "progress"; agentKey: string; shape: string }
  /** The agent started or ended: a new run of progress begins after it. */
  | { kind: "boundary"; agentKey: string };

/** Finds superseded progress in rows fed oldest first. */
export class SupersededProgressTracker<T> {
  private readonly newestByAgent = new Map<string, Map<string, T>>();

  /** The earlier row that `item` replaces, or null. */
  note(row: SubagentProgressRow | null, item: T): T | null {
    if (!row) return null;
    if (row.kind === "boundary") {
      this.newestByAgent.delete(row.agentKey);
      return null;
    }
    const newestByShape = this.newestByAgent.get(row.agentKey);
    if (!newestByShape) {
      this.newestByAgent.set(row.agentKey, new Map());
      return null;
    }
    const replaced = newestByShape.get(row.shape) ?? null;
    newestByShape.set(row.shape, item);
    return replaced;
  }

  /** Some agent reported progress and has not ended since. */
  get hasOpenRun(): boolean {
    return this.newestByAgent.size > 0;
  }
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The names of the fields that say something. */
function fieldNames(event: AgentChatEvent): string {
  return Object.entries(event)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name]) => name)
    .sort()
    .join(",");
}

/** What a chat event means to the fold; null for everything but a subagent's own events. */
export function subagentProgressRow(event: AgentChatEvent | null | undefined): SubagentProgressRow | null {
  switch (event?.type) {
    case "subagent_started":
    case "subagent_result": {
      const agentKey = text(event.agentId) ?? text(event.taskId);
      return agentKey ? { kind: "boundary", agentKey } : null;
    }
    case "subagent.started":
    case "subagent.completed": {
      const agentKey = text(event.agentId);
      return agentKey ? { kind: "boundary", agentKey } : null;
    }
    case "subagent_progress": {
      const agentKey = text(event.agentId) ?? text(event.taskId);
      if (!agentKey) return null;
      const usage = event.usage ? Object.keys(event.usage).join(",") : "";
      // A parked or blocked agent is a different state, not a newer copy, and
      // a filler ("Task updated") does not replace what the agent reported.
      const summary = !text(event.summary) ? "" : isSubagentPlaceholderSummary(event.summary) ? "p" : "s";
      const state = `${event.standby ?? ""}|${event.blockedReason ?? ""}|${summary}`;
      return { kind: "progress", agentKey, shape: `${fieldNames(event)}|${usage}|${state}` };
    }
    case "subagent.progress": {
      const agentKey = text(event.agentId);
      return agentKey ? { kind: "progress", agentKey, shape: `mirror|${fieldNames(event)}` } : null;
    }
    default:
      return null;
  }
}

/** `envelopes` (oldest first) without superseded progress; the same array when there is none. */
export function dropSupersededSubagentProgress(envelopes: AgentChatEventEnvelope[]): AgentChatEventEnvelope[] {
  const tracker = new SupersededProgressTracker<number>();
  const superseded = new Set<number>();
  for (let index = 0; index < envelopes.length; index += 1) {
    const replaced = tracker.note(subagentProgressRow(envelopes[index]!.event), index);
    if (replaced !== null) superseded.add(replaced);
  }
  return superseded.size ? envelopes.filter((_, index) => !superseded.has(index)) : envelopes;
}
