import type { AgentChatEvent } from "./types";

/**
 * Update the set of work a turn still has open from one of its events. While
 * the set is non-empty the turn is waiting, not idle: a command running a long
 * build, a tool call, a foreground subagent, or an approval the user owes.
 *
 * Background tasks are not tracked — they often outlive the turn without a
 * result event, and holding the watch open for them would switch it off.
 *
 * ONE owner for this contract: the main-process turn watchdogs fold a turn's
 * events with it, and a second copy would drift into a false stall alarm or a
 * silent hang.
 */
export function trackTurnInFlight(inFlight: Set<string>, event: AgentChatEvent): void {
  switch (event.type) {
    case "tool_call":
      inFlight.add(`tool:${event.itemId}`);
      break;
    case "tool_result":
      if (event.status !== "running") inFlight.delete(`tool:${event.itemId}`);
      break;
    case "command":
      if (event.status === "running") inFlight.add(`command:${event.itemId}`);
      else inFlight.delete(`command:${event.itemId}`);
      break;
    case "subagent_started":
      if (event.background !== true && event.taskType !== "background") inFlight.add(`subagent:${event.taskId}`);
      break;
    case "subagent_result":
      inFlight.delete(`subagent:${event.taskId}`);
      break;
    case "approval_request":
      inFlight.add(`input:${event.itemId}`);
      break;
    case "pending_input_resolved":
      inFlight.delete(`input:${event.itemId}`);
      break;
    // Codex's sleep tool is a deliberate wait, the same as a long command.
    case "codex_sleep":
      if (event.status === "running") inFlight.add(`sleep:${event.itemId}`);
      else inFlight.delete(`sleep:${event.itemId}`);
      break;
    default:
      break;
  }
}
