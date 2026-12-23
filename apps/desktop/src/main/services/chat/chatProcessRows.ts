import type { AgentChatEvent, AgentChatEventEnvelope } from "../../../shared/types";

/**
 * The helper and background-command rows each chat's agent process has open.
 *
 * Nothing in a provider's stream closes them when its process ends: every
 * provider has to say so itself, and most did not, so the rows read "running"
 * until the next brain start. This remembers what is open, read off the one
 * path every provider's events take, so the end of a process closes the same
 * rows for all of them without reading the transcript again.
 *
 * A spawned DAEX chat is not in here: it is a chat of its own, and the end of
 * its parent's process does not stop it.
 */

/** Three events for each helper at most; a chat that ran more than this forgets its oldest. */
const MAX_REMEMBERED_EVENTS = 1_500;
const MAX_ENDED_IDS = 1_000;

type ChatRows = {
  /** Ids still open, by the id their start named. */
  open: Set<string>;
  /** Helpers that ended here. A start for one of these is the same helper going back to work. */
  ended: Set<string>;
  /** The first start and the newest progress and end of each row, oldest first. */
  events: Map<string, AgentChatEventEnvelope>;
};

export type ChatProcessRows<TChat extends { session: { id: string } }> = {
  observe: (chat: TChat, event: AgentChatEvent) => void;
  /** This helper already reported its end in this chat. */
  hasEnded: (chat: TChat, helper: { taskId: string; agentId?: string | null }) => boolean;
  /** The open rows' own events, for the caller to close. They are forgotten here. */
  takeOpen: (chat: TChat) => AgentChatEventEnvelope[];
};

function trimOldest(collection: Set<string> | Map<string, unknown>, limit: number): void {
  for (const key of collection.keys()) {
    if (collection.size <= limit) return;
    collection.delete(key);
  }
}

export function createChatProcessRows<TChat extends { session: { id: string } }>(): ChatProcessRows<TChat> {
  const chats = new WeakMap<TChat, ChatRows>();

  const observe = (chat: TChat, event: AgentChatEvent): void => {
    let id: string;
    let alias: string | null = null;
    let step: "start" | "progress" | "end";
    if (event.type === "subagent_started" || event.type === "subagent_progress" || event.type === "subagent_result") {
      id = event.taskId;
      if (id.startsWith("chat:")) return;
      alias = event.agentId?.trim() || null;
      step = event.type === "subagent_started" ? "start" : event.type === "subagent_progress" ? "progress" : "end";
    } else if (event.type === "scheduled_work_update" && event.kind === "background_task") {
      id = `work:${event.id}`;
      step = event.status !== "running" && event.status !== "scheduled"
        ? "end"
        : chats.get(chat)?.open.has(id) ? "progress" : "start";
    } else {
      return;
    }
    let rows = chats.get(chat);
    if (!rows) {
      rows = { open: new Set(), ended: new Set(), events: new Map() };
      chats.set(chat, rows);
    }
    if (step === "end") {
      rows.open.delete(id);
      rows.ended.add(id);
      if (alias) rows.ended.add(alias);
      trimOldest(rows.ended, MAX_ENDED_IDS);
      if (rows.open.size === 0) {
        rows.events.clear();
        return;
      }
    } else if (step === "start") {
      rows.open.add(id);
      rows.ended.delete(id);
      if (alias) rows.ended.delete(alias);
      rows.events.delete(`end:${id}`);
    } else if (!rows.open.has(id)) {
      return;
    }
    const key = `${step}:${id}`;
    if (step === "start" && rows.events.has(key)) return;
    // Back to the end of the list, where its time puts it.
    rows.events.delete(key);
    rows.events.set(key, { sessionId: chat.session.id, timestamp: new Date().toISOString(), event });
    trimOldest(rows.events, MAX_REMEMBERED_EVENTS);
  };

  return {
    observe,
    hasEnded: (chat, helper) => {
      const ended = chats.get(chat)?.ended;
      return ended !== undefined && (ended.has(helper.taskId) || Boolean(helper.agentId && ended.has(helper.agentId)));
    },
    takeOpen: (chat) => {
      const rows = chats.get(chat);
      if (!rows || rows.open.size === 0) return [];
      const events = [...rows.events.values()];
      rows.open.clear();
      rows.events.clear();
      return events;
    },
  };
}
