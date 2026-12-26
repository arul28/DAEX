import { randomUUID } from "node:crypto";

import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AdeCardPayload } from "../../../../desktop/src/shared/adeCard";
import type { AgentChatSteerArgs } from "../../../../desktop/src/shared/types/chat";
import {
  DEFAULT_AGENT_TOOL_HANDOFF_MS,
  DEFAULT_PERSON_TOOL_HOLD_MS,
  MAX_TOOL_HOLD_MS,
  TOOL_HANDOFF_CARD_VARIANT,
  TOOL_HOLD_CHANGED_EVENT,
  TOOL_HOLD_NOTE_MAX_CHARS,
  TOOL_HOLD_KINDS,
  blockingToolHold,
  holdAppliesToChat,
  isToolHoldKind,
  normalizeToolHoldMs,
  toolHoldNoun,
  toolHoldTitleNoun,
  type ToolHold,
  type ToolHoldChangedEvent,
  type ToolHoldEnded,
  type ToolHoldEndedBy,
  type ToolHoldHandoffResult,
  type ToolHoldKind,
  type ToolHoldListResult,
  type ToolHoldWaitResult,
} from "../../../../desktop/src/shared/types/toolHolds";

/**
 * Take over and hand back, in the brain.
 *
 * Every agent command reaches a tool through this brain's `run_ade_action`,
 * whatever runs the agent (Claude, Codex, Cursor, OpenCode, or a queue-only
 * provider that cannot be told anything mid-turn). So a hold here is a real
 * stop, not a polite note: the RPC server asks {@link ToolHolds.blocking}
 * before dispatch and refuses the call with `human_hold_active`.
 *
 * Nothing here polls. A hold is a map entry with one timer (its expiry); an
 * agent waiting on one is a promise; the chat hears about it through
 * {@link createToolHoldChatEffects}, which joins a turn that is already
 * running, and otherwise leaves the note for the chat's next turn. The chat
 * service starts that turn itself for a scout the person hands a tool back to
 * (`noteHandBack`); no other end, and no other chat, starts one.
 */

type Waiter = (ended: ToolHoldEnded | null) => void;

type HoldEntry = {
  hold: ToolHold;
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Set<Waiter>;
};

/** How long a finished hold's note stays readable by a `daex ui wait` that came just too late. */
const RECENT_END_MS = 10 * 60_000;
/** A wait with no hold to measure gives up after this long. */
const DEFAULT_WAIT_MS = 9 * 60_000;

/**
 * Why a hold was released rather than handed back: its chat ended (nothing
 * of the chat is touched again: no card, no note) or its tool went away.
 */
export type ToolHoldReleaseCause = "chat-gone" | "tool-gone";

/** `chatStillAsks`: another of the chat's hand-offs still waits for the person, so its hand stays up. */
export type ToolHoldChange =
  | { type: "started"; hold: ToolHold }
  | { type: "taken"; hold: ToolHold; chatStillAsks: boolean }
  | {
    type: "ended";
    ended: ToolHoldEnded;
    deliveredToWaiter: boolean;
    chatStillAsks: boolean;
    cause: ToolHoldReleaseCause | null;
  };

export type ToolHolds = ReturnType<typeof createToolHolds>;

function keyOf(chatSessionId: string, kind: ToolHoldKind): string {
  return `${chatSessionId}\u0000${kind}`;
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanNote(value: unknown): string | null {
  const text = trimmed(value);
  if (!text) return null;
  const line = text.replace(/\s+/g, " ");
  return line.length > TOOL_HOLD_NOTE_MAX_CHARS ? `${line.slice(0, TOOL_HOLD_NOTE_MAX_CHARS - 1)}…` : line;
}

function requireKind(value: unknown, what: string): ToolHoldKind {
  if (!isToolHoldKind(value)) {
    throw new Error(`${what} needs a tool: browser, screen, ios or android.`);
  }
  return value;
}

function requireChat(value: unknown, what: string): string {
  const id = trimmed(value);
  if (!id) throw new Error(`${what} needs the chat whose tool it is.`);
  return id;
}

export function createToolHolds(deps: {
  now?: () => number;
  /** Every start, take and end, already applied. */
  onChange?: (change: ToolHoldChange) => void;
  logger?: Logger | null;
} = {}) {
  const now = deps.now ?? Date.now;
  const entries = new Map<string, HoldEntry>();
  const recentEnds = new Map<string, { ended: ToolHoldEnded; atMs: number }>();
  let disposed = false;

  const notify = (change: ToolHoldChange): void => {
    try {
      deps.onChange?.(change);
    } catch (error) {
      deps.logger?.warn("tool_holds.listener_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const iso = (ms: number) => new Date(ms).toISOString();

  /** An agent's hand-off of this chat still waits for the person. */
  const chatStillAsks = (chatSessionId: string): boolean => {
    for (const entry of entries.values()) {
      if (entry.hold.chatSessionId === chatSessionId && entry.hold.origin === "agent" && entry.hold.phase === "waiting") return true;
    }
    return false;
  };

  const armExpiry = (key: string, entry: HoldEntry): void => {
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.max(0, Date.parse(entry.hold.expiresAt) - now());
    entry.timer = setTimeout(() => {
      if (entries.get(key) === entry) end(key, "timeout", null);
    }, delay);
    entry.timer.unref?.();
  };

  const pruneRecent = (): void => {
    const cutoff = now() - RECENT_END_MS;
    for (const [key, recent] of recentEnds) if (recent.atMs < cutoff) recentEnds.delete(key);
  };

  const end = (
    key: string,
    endedBy: ToolHoldEndedBy,
    note: string | null,
    cause: ToolHoldReleaseCause | null = null,
  ): ToolHoldEnded | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    const endedAtMs = now();
    const ended: ToolHoldEnded = {
      hold: entry.hold,
      endedBy,
      note,
      durationMs: Math.max(0, endedAtMs - entry.startedAtMs),
      endedAt: iso(endedAtMs),
    };
    pruneRecent();
    recentEnds.set(key, { ended, atMs: endedAtMs });
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) waiter(ended);
    notify({
      type: "ended",
      ended,
      deliveredToWaiter: waiters.length > 0,
      chatStillAsks: chatStillAsks(entry.hold.chatSessionId),
      cause,
    });
    deps.logger?.info("tool_holds.ended", {
      chatSessionId: entry.hold.chatSessionId,
      kind: entry.hold.kind,
      origin: entry.hold.origin,
      endedBy,
      durationMs: ended.durationMs,
    });
    return ended;
  };

  const start = (input: {
    chatSessionId: string;
    kind: ToolHoldKind;
    laneId: string | null;
    origin: ToolHold["origin"];
    reason: string | null;
    timeoutMs: number;
    quiet?: boolean;
    acquisitionId?: string;
  }): ToolHold => {
    const startedAtMs = now();
    const hold: ToolHold = {
      holdId: randomUUID(),
      ...(input.acquisitionId ? { acquisitionId: input.acquisitionId } : {}),
      kind: input.kind,
      chatSessionId: input.chatSessionId,
      laneId: input.laneId,
      origin: input.origin,
      phase: input.origin === "person" ? "held" : "waiting",
      reason: input.reason,
      startedAt: iso(startedAtMs),
      takenAt: input.origin === "person" ? iso(startedAtMs) : null,
      expiresAt: iso(startedAtMs + input.timeoutMs),
      ...(input.quiet ? { quiet: true } : {}),
    };
    const key = keyOf(input.chatSessionId, input.kind);
    const entry: HoldEntry = { hold, startedAtMs, timer: null, waiters: new Set() };
    entries.set(key, entry);
    recentEnds.delete(key);
    armExpiry(key, entry);
    notify({ type: "started", hold });
    deps.logger?.info("tool_holds.started", {
      chatSessionId: hold.chatSessionId,
      kind: hold.kind,
      origin: hold.origin,
      laneId: hold.laneId,
    });
    return hold;
  };

  /** Holds that stop this chat: its own, and a lane-mate's on a screen or device of the lane. */
  const holdsBlocking = (chatSessionId: string, laneId: string | null, kind: ToolHoldKind | null): HoldEntry[] =>
    [...entries.values()].filter((entry) => (!kind || entry.hold.kind === kind) && holdAppliesToChat(entry.hold, chatSessionId, laneId));

  return {
    list(input: { chatSessionId?: string | null; laneId?: string | null } = {}): ToolHold[] {
      const chat = trimmed(input.chatSessionId);
      const lane = trimmed(input.laneId);
      return [...entries.values()]
        .map((entry) => entry.hold)
        .filter((hold) => (chat ? holdAppliesToChat(hold, chat, lane) : !lane || hold.laneId === lane));
    },

    /** The hold an agent action runs into, or null. Read before every agent dispatch on a tool domain. */
    blocking(input: { domain: string; action: string; chatSessionId: string | null; laneId: string | null }): ToolHold | null {
      if (!entries.size) return null;
      return blockingToolHold([...entries.values()].map((entry) => entry.hold), input);
    },

    /**
     * The person takes the tool. Idempotent: taking a tool the agent handed
     * over moves its hold from waiting to held (the agent's own window is
     * kept, at least a person's whole default from now); taking one already
     * held is that hold.
     */
    takeOver(input: { acquisitionId?: unknown; chatSessionId?: unknown; kind?: unknown; laneId?: unknown; timeoutMs?: unknown; quiet?: unknown }): ToolHold {
      if (disposed) throw new Error("Take over is not available: this brain is stopping.");
      const chatSessionId = requireChat(input.chatSessionId, "Take over");
      const kind = requireKind(input.kind, "Take over");
      const attempt = trimmed(input.acquisitionId);
      const acquisitionId = attempt && attempt.length <= 128 ? attempt : undefined;
      const key = keyOf(chatSessionId, kind);
      const existing = entries.get(key);
      if (existing) {
        if (existing.hold.phase === "held") return existing.hold;
        const at = now();
        const expiresAtMs = Math.max(Date.parse(existing.hold.expiresAt), at + DEFAULT_PERSON_TOOL_HOLD_MS);
        existing.hold = {
          ...existing.hold,
          ...(acquisitionId ? { acquisitionId } : {}),
          phase: "held",
          takenAt: iso(at),
          expiresAt: iso(Math.min(expiresAtMs, existing.startedAtMs + MAX_TOOL_HOLD_MS)),
        };
        armExpiry(key, existing);
        notify({ type: "taken", hold: existing.hold, chatStillAsks: chatStillAsks(chatSessionId) });
        return existing.hold;
      }
      return start({
        chatSessionId,
        kind,
        laneId: trimmed(input.laneId),
        origin: "person",
        acquisitionId,
        reason: null,
        timeoutMs: normalizeToolHoldMs(input.timeoutMs, DEFAULT_PERSON_TOOL_HOLD_MS),
        quiet: input.quiet === true,
      });
    },

    /** The agent hands the tool to the person. A second ask for the same tool is the same hold. */
    handoff(input: { chatSessionId?: unknown; kind?: unknown; laneId?: unknown; reason?: unknown; timeoutMs?: unknown }): ToolHold {
      if (disposed) throw new Error("Hand-off is not available: this brain is stopping.");
      const chatSessionId = requireChat(input.chatSessionId, "A hand-off");
      const kind = requireKind(input.kind, "A hand-off");
      const reason = cleanNote(input.reason);
      if (!reason) throw new Error("A hand-off needs a reason, so the person knows what to do (\"sign in to App Store Connect\").");
      const existing = entries.get(keyOf(chatSessionId, kind));
      if (existing) return existing.hold;
      return start({
        chatSessionId,
        kind,
        laneId: trimmed(input.laneId),
        origin: "agent",
        reason,
        timeoutMs: normalizeToolHoldMs(input.timeoutMs, DEFAULT_AGENT_TOOL_HANDOFF_MS),
      });
    },

    /**
     * The person is done. Null when nothing was held (a second press, another
     * device got there first), or when `holdId` names a hold that is no longer
     * the open one: a window letting go of its own take-over never ends a newer one.
     */
    handBack(input: { chatSessionId?: unknown; kind?: unknown; note?: unknown; released?: unknown; holdId?: unknown }): ToolHoldEnded | null {
      const chatSessionId = requireChat(input.chatSessionId, "Hand back");
      const kind = requireKind(input.kind, "Hand back");
      const key = keyOf(chatSessionId, kind);
      const holdId = trimmed(input.holdId);
      if (holdId && entries.get(key)?.hold.holdId !== holdId) return null;
      // `released`: the window that took it closed the tool or left the chat, nobody pressed Done.
      return end(key, input.released === true ? "released" : "hand-back", cleanNote(input.note));
    },

    /** The tool or the chat went away (`cause`), or the agent withdrew its own hand-off. */
    release(input: { chatSessionId: string; kind?: ToolHoldKind | null; cause?: ToolHoldReleaseCause | null }): ToolHoldEnded[] {
      const ended: ToolHoldEnded[] = [];
      for (const kind of input.kind ? [input.kind] : TOOL_HOLD_KINDS) {
        const result = end(keyOf(input.chatSessionId, kind), "released", null, input.cause ?? null);
        if (result) ended.push(result);
      }
      return ended;
    },

    /**
     * Block until nothing holds this chat's tool. No hold now: answers at once,
     * with a hold that ended in the last minutes (and its note) when there was
     * one, so an agent that was refused and then waited a moment too late still
     * hears what the person said.
     */
    async wait(input: {
      chatSessionId?: unknown;
      laneId?: unknown;
      kind?: unknown;
      timeoutMs?: unknown;
      signal?: AbortSignal | null;
    }): Promise<ToolHoldWaitResult> {
      const chatSessionId = requireChat(input.chatSessionId, "daex ui wait");
      const kind = input.kind == null ? null : requireKind(input.kind, "daex ui wait");
      const laneId = trimmed(input.laneId);
      const open = holdsBlocking(chatSessionId, laneId, kind);
      if (!open.length) {
        pruneRecent();
        // Matched as open holds are: a lane-mate's hold on the lane's screen or device counts too.
        const recent = [...recentEnds.values()]
          .filter((value) => (!kind || value.ended.hold.kind === kind) && holdAppliesToChat(value.ended.hold, chatSessionId, laneId))
          .sort((a, b) => b.atMs - a.atMs)[0]?.ended ?? null;
        return waitResult(recent, null);
      }
      // One wait, for the hold that ends last: a tool the agent waits on is free only when every hold on it is.
      const entry = open.sort((a, b) => Date.parse(b.hold.expiresAt) - Date.parse(a.hold.expiresAt))[0]!;
      const remaining = Math.max(1_000, Date.parse(entry.hold.expiresAt) - now()) + 5_000;
      const asked = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : Math.min(remaining, DEFAULT_WAIT_MS);
      const waitMs = Math.min(asked, remaining, MAX_TOOL_HOLD_MS);
      const ended = await new Promise<ToolHoldEnded | null>((resolve) => {
        let settled = false;
        const finish = (value: ToolHoldEnded | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.waiters.delete(waiter);
          input.signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const waiter: Waiter = (value) => finish(value);
        const onAbort = () => finish(null);
        const timer = setTimeout(() => finish(null), waitMs);
        timer.unref?.();
        entry.waiters.add(waiter);
        if (input.signal?.aborted) finish(null);
        else input.signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (ended) {
        // Another hold on the same tool may still be open (a lane-mate's): say so rather than "go ahead".
        const still = holdsBlocking(chatSessionId, laneId, kind)[0]?.hold ?? null;
        return waitResult(ended, still);
      }
      return waitResult(null, entries.get(keyOf(entry.hold.chatSessionId, entry.hold.kind))?.hold ?? null);
    },

    dispose(): void {
      disposed = true;
      for (const key of [...entries.keys()]) end(key, "released", null);
      recentEnds.clear();
    },
  };
}

function waitResult(ended: ToolHoldEnded | null, stillHeld: ToolHold | null): ToolHoldWaitResult {
  if (stillHeld) {
    const noun = toolHoldNoun(stillHeld.kind);
    return {
      ended: false,
      endedBy: ended?.endedBy ?? null,
      note: ended?.note ?? null,
      durationMs: ended?.durationMs ?? null,
      hold: stillHeld,
      next: `The person still has the ${noun}. Run \`daex ui wait\` again, or carry on with work that does not need the ${noun}.`,
    };
  }
  if (!ended) {
    return {
      ended: true,
      endedBy: null,
      note: null,
      durationMs: null,
      hold: null,
      next: "Nothing is held: the tool is yours.",
    };
  }
  const noun = toolHoldNoun(ended.hold.kind);
  const next = ended.endedBy === "timeout"
    ? `Nobody handed the ${noun} back in time; it is yours again. Look at it before you act, and ask the person if you still need them.`
    : `The ${noun} is yours again. Look at it before you act: the person may have changed it.`;
  return {
    ended: true,
    endedBy: ended.endedBy,
    note: ended.note,
    durationMs: ended.durationMs,
    hold: null,
    next,
  };
}

/* ── The actions the runtime serves (`workTools.*`) ── */

/**
 * Whether the chat has the tool it hands over open (the lane's screen or
 * device, or a screen it drives). False refuses the hand-off: the person would
 * get a card for a tool there is nothing of. Null: can't tell, so it goes.
 */
export type ToolOpenForHandoff = (input: { kind: ToolHoldKind; chatSessionId: string; laneId: string | null }) => Promise<boolean | null>;

/** The refusal of a hand-off with nothing to hand: what to open first. */
const START_COMMAND: Readonly<Record<Exclude<ToolHoldKind, "browser">, string>> = {
  screen: "`daex screen start`",
  ios: "`daex apple start`",
  android: "`daex android start`",
};

function handoffNothingOpenMessage(kind: Exclude<ToolHoldKind, "browser">): string {
  return `You have no ${toolHoldNoun(kind)} open, so there is nothing to hand the person. `
    + `Open it first (${START_COMMAND[kind]}) and get to the step they must do, then hand it over. `
    + "If they must act somewhere else, ask them in the chat instead.";
}

function argsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The caller's connection, stamped by the RPC server: a killed `daex ui wait` stops waiting. */
function connectionSignalOf(record: Record<string, unknown>): AbortSignal | null {
  const signal = record.connectionSignal;
  return signal instanceof AbortSignal ? signal : null;
}

export type ToolHoldActions = ReturnType<typeof createToolHoldActions>;

/**
 * Take over and hand back as the runtime's `workTools` actions, over the machine's hold table.
 *
 * `seatOwnerOfChat` is the bots scope's: every scout's chat has the scope's one
 * lane, so a hold there goes by the scout, whatever lane the call names. By the
 * shared lane, taking one scout's screen would stop every scout on the computer.
 */
export function createToolHoldActions(
  holds: ToolHolds,
  toolOpenForHandoff: ToolOpenForHandoff | null,
  logger?: Logger | null,
  seatOwnerOfChat?: ((chatSessionId: string) => string | null) | null,
) {
  const bySeat = (input: unknown): Record<string, unknown> => {
    const record = argsRecord(input);
    const chatSessionId = seatOwnerOfChat ? trimmed(record.chatSessionId) : null;
    return chatSessionId ? { ...record, laneId: seatOwnerOfChat!(chatSessionId) } : record;
  };
  return {
    /** The holds on a chat's tools (its own, and its lane's screen and devices). */
    listHolds(input: unknown): ToolHoldListResult {
      const record = bySeat(input);
      return {
        holds: holds.list({
          chatSessionId: typeof record.chatSessionId === "string" ? record.chatSessionId : null,
          laneId: typeof record.laneId === "string" ? record.laneId : null,
        }),
        checkedAt: new Date().toISOString(),
      };
    },

    /** A person takes a chat's tool. User clients only (adeRpcServer). */
    takeOver(input: unknown): { hold: ToolHold } {
      return { hold: holds.takeOver(bySeat(input)) };
    },

    /** A person hands it back, with an optional one-line note. User clients only. */
    handBack(input: unknown): { ended: ToolHoldEnded | null } {
      return { ended: holds.handBack(argsRecord(input)) };
    },

    /** The agent hands its tool to the person, and by default waits for the hand back. */
    async handoff(input: unknown): Promise<ToolHoldHandoffResult> {
      const record = bySeat(input);
      const chatSessionId = trimmed(record.chatSessionId);
      if (isToolHoldKind(record.kind) && record.kind !== "browser" && chatSessionId && toolOpenForHandoff) {
        const laneId = trimmed(record.laneId);
        // Unreadable: the hand-off goes ahead rather than refusing a tool that may well be open.
        const open = await toolOpenForHandoff({ kind: record.kind, chatSessionId, laneId }).catch((error: unknown) => {
          logger?.warn("tool_holds.open_check_failed", {
            kind: record.kind,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        });
        if (open === false) throw new Error(handoffNothingOpenMessage(record.kind));
      }
      const started = holds.handoff(record);
      if (record.wait === false) {
        return {
          started,
          ended: false,
          endedBy: null,
          note: null,
          durationMs: null,
          hold: started,
          next: "Handed over. Run `daex ui wait` before you use the tool again.",
        };
      }
      const result = await holds.wait({
        chatSessionId: started.chatSessionId,
        laneId: started.laneId,
        kind: started.kind,
        timeoutMs: record.waitMs,
        signal: connectionSignalOf(record),
      });
      return { started, ...result };
    },

    /** The agent waits until nothing holds its tool. */
    waitForHandBack(input: unknown): Promise<ToolHoldWaitResult> {
      const record = bySeat(input);
      return holds.wait({
        chatSessionId: record.chatSessionId,
        laneId: record.laneId,
        kind: record.kind ?? null,
        timeoutMs: record.timeoutMs,
        signal: connectionSignalOf(record),
      });
    },

    /** The agent withdraws its own hand-off (it found another way). A person's take-over is theirs to end. */
    cancelHandoff(input: unknown): { ended: ToolHoldEnded[] } {
      const record = argsRecord(input);
      const chatSessionId = trimmed(record.chatSessionId);
      if (!chatSessionId) return { ended: [] };
      const own = holds.list({ chatSessionId })
        // Still waiting for the person: once they took it, it is theirs to hand back.
        .filter((hold) => hold.chatSessionId === chatSessionId && hold.origin === "agent" && hold.phase === "waiting")
        .filter((hold) => !record.kind || hold.kind === record.kind);
      return { ended: own.flatMap((hold) => holds.release({ chatSessionId, kind: hold.kind })) };
    },

    /** The hold an agent action runs into, or null. Not an action: the RPC server asks it before dispatch. */
    blockingToolHold(input: { domain: string; action: string; chatSessionId: string | null; laneId: string | null }): ToolHold | null {
      return holds.blocking(input);
    },
  };
}

/* ── The chat side: card, hand-raise, and a note only into a running turn ── */

export type ToolHoldChatServices = {
  /** The chat's agent service; null on a runtime that runs no chats. */
  agentChat: {
    emitAdeCard(args: { sessionId: string; card: AdeCardPayload }): Promise<void>;
    getSessionSummary(sessionId: string): Promise<{ provider: string; status: string } | null>;
    getTurnId(sessionId: string): string | null;
    steer(args: Pick<AgentChatSteerArgs, "sessionId" | "text" | "dispatchMode" | "expectedTurnId" | "metadata">): Promise<unknown>;
    queueAgentNote(args: { sessionId: string; note: string }): void;
    /** The person pressed Hand back and no running turn heard it: a scout goes on at once. */
    noteHandBack(args: { sessionId: string; note: string }): void;
  } | null;
  /** Raise the chat's hand (the Work row's "Needs you", and the phone push). */
  requestAttention(args: { sessionId: string; message: string; alertTitle: string; alertBody: string }): void;
  clearAttention(sessionId: string): void;
  /** Whether a provider takes a note into its running turn (`steer.inline`). */
  takesNotesMidTurn(provider: string): boolean;
  publish(event: ToolHoldChangedEvent): void;
  /** The product fact for one change (`toolHoldUsageFact`); one runtime records it for the machine. */
  recordUsage?(fact: ToolHoldUsageFact): void;
};

function toolHoldCardId(hold: Pick<ToolHold, "holdId">): string {
  return `tool-hold:${hold.holdId}`;
}

function buildToolHoldCard(input: { hold: ToolHold; ended?: ToolHoldEnded | null }): AdeCardPayload {
  const { hold } = input;
  const ended = input.ended ?? null;
  const noun = toolHoldNoun(hold.kind);
  const Noun = toolHoldTitleNoun(hold.kind);
  let title: string;
  let subtitle: string | null;
  let tone: "accent" | "success" | "warning" | "neutral" = "accent";
  if (ended) {
    if (ended.endedBy === "hand-back") {
      title = `Handed the ${noun} back to the agent`;
      tone = "success";
    } else if (ended.endedBy === "timeout") {
      title = hold.phase === "waiting"
        ? `Nobody took the ${noun}; the agent has it again`
        : `Your hold on the ${noun} ran out; the agent has it again`;
      tone = "warning";
    } else {
      title = `The ${noun} is the agent's again`;
      tone = "neutral";
    }
    subtitle = hold.reason;
  } else if (hold.phase === "waiting") {
    title = hold.reason ? `Your turn: ${hold.reason}` : `The agent handed you the ${noun}`;
    subtitle = `${Noun} is waiting for you. The agent pauses until you hand it back.`;
  } else {
    title = `You have the ${noun}`;
    subtitle = hold.reason
      ? `${hold.reason}. The agent waits until you hand it back.`
      : "The agent can't use it until you hand it back.";
  }
  const rows = ended?.note ? [{ key: "note", icon: "info" as const, text: `“${ended.note}”` }] : undefined;
  const actions = ended
    ? undefined
    : hold.phase === "waiting"
      ? [{ id: "take-over", label: "Take over", kind: "primary" as const }]
      : [
        { id: "open", label: `Open ${noun}`, kind: "default" as const },
        { id: "hand-back", label: "Done — hand back", kind: "primary" as const },
      ];
  const fallbackText = ended
    ? `${title}${ended.note ? `: “${ended.note}”` : "."}`
    : `${title}. ${subtitle ?? ""}`.trim();
  return {
    cardId: toolHoldCardId(hold),
    variant: TOOL_HANDOFF_CARD_VARIANT,
    state: ended ? "terminal" : "live",
    title,
    subtitle,
    metrics: [{ label: "tool", value: Noun, tone }],
    ...(rows ? { rows } : {}),
    ...(actions ? { actions } : {}),
    ...(ended ? { durationMs: ended.durationMs } : {}),
    toolHold: {
      holdId: hold.holdId,
      kind: hold.kind,
      origin: hold.origin,
      phase: ended ? "ended" : hold.phase,
      reason: hold.reason,
      laneId: hold.laneId,
      startedAt: hold.startedAt,
      takenAt: hold.takenAt,
      expiresAt: hold.expiresAt,
      endedBy: ended?.endedBy ?? null,
      note: ended?.note ?? null,
    },
    fallbackText,
  };
}

/**
 * What the chat sees of a hold. Fired after the registry changed.
 *
 * - The card: one row per hold (`cardId` per hold), live while it is open,
 *   the hand back and its note once it ends.
 * - The hand: an agent's hand-off raises the chat's hand ("Needs you", the
 *   phone push); taking it or ending it lowers it once no other hand-off of
 *   the chat still waits.
 * - The agent: a person's take-over is told to a turn that is running and
 *   takes notes mid-turn, never anyone else (the refusal tells the rest). A
 *   hand back goes to the agent's `daex ui wait` when one waits; else into the
 *   running turn when it takes notes; else it is left for the chat's next turn,
 *   which starts at once for a scout (`noteHandBack`). The inline note names
 *   the turn it may join, so it never starts one.
 */
export function createToolHoldChatEffects(
  services: () => ToolHoldChatServices,
  logger?: Logger | null,
): (change: ToolHoldChange) => void {
  return createRoutedToolHoldEffects({
    ownerOf: async () => services(),
    publish: (event) => services().publish(event),
    logger,
  });
}

/**
 * The same effects when several runtimes share one table: the event goes to
 * every runtime's stream, and the card, the hand and the note to the runtime
 * whose chat service knows the chat (`ownerOf`).
 */
function createRoutedToolHoldEffects(args: {
  ownerOf: (sessionId: string) => Promise<ToolHoldChatServices | null>;
  publish: (event: ToolHoldChangedEvent) => void;
  logger?: Logger | null;
}): (change: ToolHoldChange) => void {
  const { logger } = args;
  const warn = (what: string, error: unknown, sessionId: string) => {
    logger?.warn(`tool_holds.${what}`, {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  const emitCard = (svc: ToolHoldChatServices, hold: ToolHold, ended: ToolHoldEnded | null) => {
    void svc.agentChat?.emitAdeCard({ sessionId: hold.chatSessionId, card: buildToolHoldCard({ hold, ended }) })
      .catch((error: unknown) => warn("card_failed", error, hold.chatSessionId));
  };

  /** True when the note joined the running turn. Never starts one. */
  const tellRunningTurn = async (svc: ToolHoldChatServices, sessionId: string, text: string): Promise<boolean> => {
    const chat = svc.agentChat;
    if (!chat) return false;
    try {
      const summary = await chat.getSessionSummary(sessionId);
      if (!summary || summary.status !== "active" || !svc.takesNotesMidTurn(summary.provider)) return false;
      const turnId = chat.getTurnId(sessionId);
      if (!turnId) return false;
      // Named: a turn that ended since the read refuses the note instead of starting a new one.
      await chat.steer({
        sessionId,
        text,
        dispatchMode: "inline",
        expectedTurnId: turnId,
        // DAEX's words, not the person's: never their bubble, and never a message to answer.
        metadata: { hostContinuation: { reason: "tool_hold" } },
      });
      return true;
    } catch {
      return false;
    }
  };

  return (change: ToolHoldChange): void => {
    const hold = change.type === "ended" ? change.ended.hold : change.hold;
    const sessionId = hold.chatSessionId;
    try {
      args.publish({
        type: TOOL_HOLD_CHANGED_EVENT,
        chatSessionId: sessionId,
        laneId: hold.laneId,
        kind: hold.kind,
        hold: change.type === "ended" ? null : change.hold,
        ended: change.type === "ended" ? change.ended : null,
      });
    } catch (error) {
      warn("publish_failed", error, sessionId);
    }
    // The chat is over: even finding its owner could bring it back to life. Surfaces heard the event.
    if (change.type === "ended" && change.cause === "chat-gone") return;
    void args.ownerOf(sessionId)
      .then((svc) => {
        if (svc) applyToChat(svc, change);
        else logger?.warn("tool_holds.no_chat", { sessionId });
      })
      .catch((error: unknown) => warn("owner_failed", error, sessionId));
  };

  function applyToChat(svc: ToolHoldChatServices, change: ToolHoldChange): void {
    const hold = change.type === "ended" ? change.ended.hold : change.hold;
    const sessionId = hold.chatSessionId;
    const noun = toolHoldNoun(hold.kind);
    // A touch on the tool's picture: the agent hears nothing of it, start or end
    // (a `daex ui wait` still gets its answer through the waiter).
    if (hold.quiet) return;
    if (change.type === "started") {
      emitCard(svc, hold, null);
      if (hold.origin === "agent") {
        try {
          svc.requestAttention({
            sessionId,
            message: `Your turn: ${hold.reason ?? `the ${noun}`}`,
            alertTitle: `Take over the ${noun}`,
            alertBody: hold.reason ?? `The agent handed you the ${noun}.`,
          });
        } catch (error) {
          warn("attention_failed", error, sessionId);
        }
        return;
      }
      void tellRunningTurn(
        svc,
        sessionId,
        `The person took over the ${noun}. Your ${noun} commands are refused (human_hold_active) until they hand it back. `
          + "Carry on with other work, or run `daex ui wait` to wait for them.",
      );
      return;
    }
    const lowerHand = () => {
      try {
        svc.clearAttention(sessionId);
      } catch (error) {
        warn("attention_clear_failed", error, sessionId);
      }
    };
    if (change.type === "taken") {
      emitCard(svc, hold, null);
      // The person answered the agent's ask: the chat no longer needs them, unless it asks for another tool too.
      if (hold.origin === "agent" && !change.chatStillAsks) lowerHand();
      return;
    }
    const { ended } = change;
    emitCard(svc, hold, ended);
    if (hold.origin === "agent" && !change.chatStillAsks) lowerHand();
    if (change.deliveredToWaiter) return;
    const said = ended.note ? ` They said: “${ended.note}”.` : "";
    const text = ended.endedBy === "timeout"
      ? `Nobody handed the ${noun} back in time; it is yours again. Look at it before you act.`
      : change.cause === "tool-gone"
        ? `The ${noun} closed while the person had it; it is yours again. Open it again before you act.`
        : ended.endedBy === "released"
          ? `The person closed the ${noun}; it is yours again. Look at it before you act: it may have changed.`
          : `The person handed the ${noun} back.${said} Look at it before you act: it may have changed.`;
    void tellRunningTurn(svc, sessionId, text).then((joined) => {
      if (joined) return;
      // Idle, or a provider that only takes notes between turns: the note
      // rides along with the chat's next turn. A scout's starts at once.
      try {
        if (ended.endedBy === "hand-back") svc.agentChat?.noteHandBack({ sessionId, note: text });
        else svc.agentChat?.queueAgentNote({ sessionId, note: text });
      } catch (error) {
        warn("note_failed", error, sessionId);
      }
    });
  }
}

/**
 * One brain process runs several runtimes (each open project, the personal
 * chats, a scout's home), and a person's Take over reaches whichever one the
 * window is bound to while the agent's call reaches the one its working
 * directory names. So the table is the machine's: every runtime joins the
 * same one, and the agent is refused whichever runtime it calls.
 */
const machineHolds: {
  holds: ToolHolds | null;
  runtimes: Set<() => ToolHoldChatServices>;
} = { holds: null, runtimes: new Set() };

/**
 * What a hold change says about use, for product analytics: never the tool,
 * chat, reason, note or machine. An agent asking is `started` (automatic); a
 * person taking a tool on their own is `opened`, an agent's hand-off `approved`;
 * the end is `completed` (handed back), `timeout`, or `cancelled` (let go: the
 * tool, the chat or the window went away, or the agent withdrew it).
 */
export type ToolHoldUsageFact = {
  outcome: "started" | "opened" | "approved" | "completed" | "timeout" | "cancelled";
  mode: "manual" | "automatic";
};

export function toolHoldUsageFact(change: ToolHoldChange): ToolHoldUsageFact {
  if (change.type === "started") {
    return change.hold.origin === "agent" ? { outcome: "started", mode: "automatic" } : { outcome: "opened", mode: "manual" };
  }
  if (change.type === "taken") return { outcome: "approved", mode: "manual" };
  const endedBy = change.ended.endedBy;
  if (endedBy === "hand-back") return { outcome: "completed", mode: "manual" };
  return { outcome: endedBy === "timeout" ? "timeout" : "cancelled", mode: "automatic" };
}

export function joinMachineToolHolds(
  services: () => ToolHoldChatServices,
  logger?: Logger | null,
): { holds: ToolHolds; leave: () => void } {
  machineHolds.runtimes.add(services);
  if (!machineHolds.holds) {
    const effects = createRoutedToolHoldEffects({
      logger,
      publish: (event) => {
        for (const runtime of machineHolds.runtimes) {
          try {
            runtime().publish(event);
          } catch (error) {
            // One runtime's stream closing does not stop the others'.
            logger?.warn("tool_holds.publish_failed", { error: error instanceof Error ? error.message : String(error) });
          }
        }
      },
      ownerOf: async (sessionId) => {
        for (const runtime of [...machineHolds.runtimes]) {
          const svc = runtime();
          try {
            if (await svc.agentChat?.getSessionSummary(sessionId)) return svc;
          } catch {
            // Not this runtime's chat.
          }
        }
        return null;
      },
    });
    machineHolds.holds = createToolHolds({
      logger,
      onChange: (change) => {
        effects(change);
        // One fact per change for the machine, not one per project runtime.
        const first = machineHolds.runtimes.values().next().value;
        try {
          first?.().recordUsage?.(toolHoldUsageFact(change));
        } catch (error) {
          logger?.warn("tool_holds.usage_failed", { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });
  }
  const holds = machineHolds.holds;
  let left = false;
  return {
    holds,
    leave: () => {
      if (left) return;
      left = true;
      machineHolds.runtimes.delete(services);
      if (machineHolds.runtimes.size === 0 && machineHolds.holds === holds) {
        holds.dispose();
        machineHolds.holds = null;
      }
    },
  };
}

/**
 * The hold an agent's call to another machine (`--machine`) runs into. The
 * call leaves through this brain, whose one table holds every chat's holds:
 * a tool the person holds is refused there as it is here.
 */
export function machineToolHoldBlocking(input: { domain: string; action: string; chatSessionId: string; laneId: string | null }): ToolHold | null {
  return machineHolds.holds?.blocking(input) ?? null;
}
