import { subagentProgressRow } from "../../../shared/chatSubagentProgressFold";
import type { AgentChatEvent, AgentChatEventEnvelope } from "../../../shared/types/chat";

/**
 * How much of a chat's subagent progress is saved.
 *
 * Every progress event goes out live. In the transcript only the newest state
 * matters, so a chat saves about `SAVED_BYTES_PER_SECOND` of it for all its
 * agents together: a large row (a workflow's whole agent tree) waits longer
 * than a small one, and many agents wait longer than one. Before this, a
 * workflow with 40 agents saved about 1 MB a minute.
 *
 * What is always saved: the first progress of an agent, a change of state
 * (blocked, standing by), a new set of fields, and the newest progress before
 * the agent or the turn ends.
 */
const SAVED_BYTES_PER_SECOND = 512;
const MIN_SAVE_INTERVAL_MS = 10_000;
const MAX_SAVE_INTERVAL_MS = 120_000;

/**
 * Progress that was only sent live still used sequence numbers. At most this
 * many follow the last saved row, so a chat that loads after a crash skips
 * this many and never gives a client a number it has seen.
 */
export const MAX_UNSAVED_PROGRESS_EVENTS = 500;

type Slot = { ids: string[]; dueAtMs: number; held: AgentChatEvent | null };

type ChatState = {
  /** By agent and shape (`subagentProgressRow`). */
  slots: Map<string, Slot>;
  /** Each agent's saved blocked and standby state. */
  savedStates: Map<string, string>;
  lastSavedSequence: number;
  timer: ReturnType<typeof setTimeout> | null;
};

function agentIds(event: AgentChatEvent): string[] {
  const { agentId, taskId } = event as { agentId?: unknown; taskId?: unknown };
  return [agentId, taskId].filter((id): id is string => typeof id === "string" && id.trim().length > 0);
}

function agentState(event: AgentChatEvent): string {
  return event.type === "subagent_progress" ? `${event.standby === true}|${event.blockedReason ?? ""}` : "";
}

export function createSubagentProgressSaveLimiter<TChat extends object>(args: {
  /** Saves a held event as a row of its own, or nothing when the chat no longer runs here. */
  save: (chat: TChat, event: AgentChatEvent) => void;
}) {
  const chats = new WeakMap<TChat, ChatState>();

  const saveHeld = (chat: TChat, state: ChatState, matches: (slot: Slot) => boolean): void => {
    for (const slot of state.slots.values()) {
      if (!slot.held || !matches(slot)) continue;
      const event = slot.held;
      slot.held = null;
      args.save(chat, event);
    }
    schedule(chat, state);
  };

  const schedule = (chat: TChat, state: ChatState): void => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    let dueAtMs = Number.POSITIVE_INFINITY;
    for (const slot of state.slots.values()) if (slot.held) dueAtMs = Math.min(dueAtMs, slot.dueAtMs);
    if (!Number.isFinite(dueAtMs)) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      const now = Date.now();
      saveHeld(chat, state, (slot) => slot.dueAtMs <= now);
    }, Math.max(0, dueAtMs - Date.now()));
    state.timer.unref?.();
  };

  const flush = (chat: TChat): void => {
    const state = chats.get(chat);
    if (state) saveHeld(chat, state, () => true);
  };

  return {
    /** Before `event` takes its sequence number: saves what must come before it. */
    beforeCommit(chat: TChat, event: AgentChatEvent): void {
      const state = chats.get(chat);
      if (!state) return;
      if (event.type === "done") {
        flush(chat);
        return;
      }
      if (subagentProgressRow(event)?.kind !== "boundary") return;
      // Saved after the agent's result, held progress would set it running again.
      const ids = agentIds(event);
      const ofAgent = (slot: Slot): boolean => slot.ids.some((id) => ids.includes(id));
      saveHeld(chat, state, ofAgent);
      for (const [key, slot] of state.slots) if (ofAgent(slot)) state.slots.delete(key);
      for (const id of ids) state.savedStates.delete(id);
    },

    /** Whether to save this event now. A refused one is held, and the newest held one is saved later. */
    admit(chat: TChat, event: AgentChatEvent, sequence: number): boolean {
      const row = subagentProgressRow(event);
      if (row?.kind !== "progress") return true;
      const state = chats.get(chat);
      const slot = state?.slots.get(`${row.agentKey}\0${row.shape}`);
      if (
        !state
        || !slot
        || Date.now() >= slot.dueAtMs
        || state.savedStates.get(row.agentKey) !== agentState(event)
        || sequence - state.lastSavedSequence >= MAX_UNSAVED_PROGRESS_EVENTS
      ) return true;
      const firstHeld = !slot.held;
      slot.held = event;
      if (firstHeld) schedule(chat, state);
      return false;
    },

    /** Every saved row of the chat, progress or not. */
    noteSaved(chat: TChat, envelope: AgentChatEventEnvelope, bytes: number): void {
      const row = subagentProgressRow(envelope.event);
      let state = chats.get(chat);
      if (!state) {
        if (row?.kind !== "progress") return;
        state = { slots: new Map(), savedStates: new Map(), lastSavedSequence: 0, timer: null };
        chats.set(chat, state);
      }
      if (typeof envelope.sequence === "number") {
        state.lastSavedSequence = Math.max(state.lastSavedSequence, envelope.sequence);
      }
      if (row?.kind !== "progress") return;
      const key = `${row.agentKey}\0${row.shape}`;
      const slot = state.slots.get(key) ?? { ids: agentIds(envelope.event), dueAtMs: 0, held: null };
      state.slots.set(key, slot);
      const intervalMs = (bytes * state.slots.size * 1_000) / SAVED_BYTES_PER_SECOND;
      slot.dueAtMs = Date.now() + Math.min(MAX_SAVE_INTERVAL_MS, Math.max(MIN_SAVE_INTERVAL_MS, intervalMs));
      // The saved row is newer than what was held.
      slot.held = null;
      state.savedStates.set(row.agentKey, agentState(envelope.event));
    },

    /** Saves everything held, before another reader looks at the file or the chat unloads. */
    flush,

    /** The transcript was emptied: nothing held belongs to it any more. */
    forget(chat: TChat): void {
      const timer = chats.get(chat)?.timer;
      if (timer) clearTimeout(timer);
      chats.delete(chat);
    },
  };
}
