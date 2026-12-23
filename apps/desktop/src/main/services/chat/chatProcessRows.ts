import { CHAT_STOP_REASON_RUNTIME_EXITED, type AgentChatEvent, type AgentChatEventEnvelope } from "../../../shared/types";
import type { BackgroundLossCause } from "../../../shared/chatAutoResume";
import type { OrphanStopAttribution } from "../../../shared/chatOrphanRunReconcile";

/**
 * The helper and background-command rows each chat's agent process has open,
 * and closing them when that process ends.
 *
 * Nothing in a provider's stream closes them then: every provider has to say so
 * itself, and most did not, so the rows read "running" until the next brain
 * start. This remembers what is open, read off the one path every provider's
 * events take, so the end of a process closes the same rows for all of them
 * without reading the transcript again.
 *
 * A spawned DAEX chat is not in here: it is a chat of its own, and the end of
 * its parent's process does not stop it. Nor is a helper of a cloud run, which
 * works on the provider's computers.
 */

/** Three events for each helper at most; a chat that ran more than this forgets its oldest ended rows. */
const MAX_REMEMBERED_EVENTS = 1_500;

type ChatRows = {
  /** Ids still open, by the id their start named. */
  open: Set<string>;
  /** The id a helper's start named, by the provider's own id for it: an end can name either. */
  startIdByAgentId: Map<string, string>;
  /** The first start and the newest progress and end of each row, oldest first. */
  events: Map<string, AgentChatEventEnvelope>;
};

export type ChatProcessRows<TChat> = {
  observe: (chat: TChat, event: AgentChatEvent) => void;
  /**
   * This chat's agent process is gone, and every helper and background command
   * it ran went with it: close their rows now, so no screen goes on saying they
   * run.
   */
  closeOpen: (chat: TChat) => void;
  /**
   * `closeOpen` for a provider that reports no loss of its own. A chat at rest
   * also says what it lost, and the agent is told on its next turn; nothing
   * starts by itself. A turn that was cut off says so already.
   */
  closeEnded: (chat: TChat, args: { cause: BackgroundLossCause; atRest: boolean }) => void;
};

export function createChatProcessRows<TChat extends { session: { id: string }; deleted?: boolean }>(deps: {
  /** Ends the rows these events leave open. */
  closeRows: (chat: TChat, attribution: OrphanStopAttribution, events: AgentChatEventEnvelope[]) => void;
  /** Says in the chat what it lost, from the same events. */
  reportLoss: (chat: TChat, events: AgentChatEventEnvelope[], cause: BackgroundLossCause) => void;
}): ChatProcessRows<TChat> {
  const chats = new WeakMap<TChat, ChatRows>();

  /**
   * A launch first shown under its own tool call, before the helper had an id
   * (Codex), is the same helper: its row goes when the real one starts.
   */
  const retirePlaceholder = (rows: ChatRows, id: string, launchId: string | null | undefined): void => {
    if (!launchId || launchId === id || !rows.open.has(launchId)) return;
    const placeholder = rows.events.get(`start:${launchId}`)?.event;
    if (placeholder?.type === "subagent_started" && placeholder.parentToolUseId === launchId) rows.open.delete(launchId);
  };

  const observe = (chat: TChat, event: AgentChatEvent): void => {
    if ("runtime" in event && event.runtime === "cloud") return;
    let id: string;
    let step: "start" | "progress" | "end";
    let rows = chats.get(chat);
    if (event.type === "subagent_started" || event.type === "subagent_progress" || event.type === "subagent_result") {
      id = event.taskId;
      step = event.type === "subagent_started" ? "start" : event.type === "subagent_progress" ? "progress" : "end";
      if (rows && !rows.open.has(id)) {
        // A new start of an agent is a row of its own, whatever the agent ran before.
        const byAgentId = step === "start" ? undefined : rows.startIdByAgentId.get(event.agentId ?? "");
        id = rows.startIdByAgentId.get(id) ?? byAgentId ?? id;
      }
      if (id.startsWith("chat:")) return;
    } else if (event.type === "scheduled_work_update" && event.kind === "background_task") {
      id = `work:${event.id}`;
      step = event.status !== "running" && event.status !== "scheduled"
        ? "end"
        : rows?.open.has(id) ? "progress" : "start";
    } else {
      return;
    }
    if (!rows) {
      rows = { open: new Set(), startIdByAgentId: new Map(), events: new Map() };
      chats.set(chat, rows);
    }
    if (step === "start") {
      rows.open.add(id);
      rows.events.delete(`end:${id}`);
      if (event.type === "subagent_started") retirePlaceholder(rows, id, event.parentToolUseId);
    } else if (!rows.open.has(id)) {
      return;
    } else if (step === "end") {
      rows.open.delete(id);
      if (rows.open.size === 0) {
        rows.events.clear();
        rows.startIdByAgentId.clear();
        return;
      }
    }
    if ((event.type === "subagent_started" || event.type === "subagent_progress") && event.agentId && event.agentId !== id) {
      rows.startIdByAgentId.set(event.agentId, id);
    }
    const key = `${step}:${id}`;
    if (step === "start" && rows.events.has(key)) return;
    // Back to the end of the list, where its time puts it.
    rows.events.delete(key);
    rows.events.set(key, { sessionId: chat.session.id, timestamp: new Date().toISOString(), event });
    for (const oldest of rows.events.keys()) {
      if (rows.events.size <= MAX_REMEMBERED_EVENTS) break;
      if (!rows.open.has(oldest.slice(oldest.indexOf(":") + 1))) rows.events.delete(oldest);
    }
  };

  /** Closes the open rows. Returns the events they were read from, ended rows' among them, which tell ids apart. */
  const close = (chat: TChat): AgentChatEventEnvelope[] => {
    const rows = chats.get(chat);
    if (chat.deleted || !rows || rows.open.size === 0) return [];
    const events = [...rows.events.values()];
    rows.open.clear();
    rows.events.clear();
    rows.startIdByAgentId.clear();
    deps.closeRows(chat, { stopSource: "system", stopReason: CHAT_STOP_REASON_RUNTIME_EXITED }, events);
    return events;
  };

  return {
    observe,
    closeOpen: (chat) => void close(chat),
    closeEnded: (chat, args) => {
      const events = close(chat);
      if (args.atRest && events.length) deps.reportLoss(chat, events, args.cause);
    },
  };
}
