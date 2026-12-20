import { BRAND } from "../../../../shared/brand";
import type { BotId } from "../../../../shared/types/bots";
import type { ScreenControlStatus } from "../../../../shared/types/cuaScreenControl";
import {
  SCREEN_CONTROL_MODES,
  screenControlSessionModeOf,
  screenControlIsOn,
  screenControlModesOfBuild,
  type LiveScreenState,
  type ScreenControlActiveMode,
  type ScreenControlEvent,
  type ScreenControlMode,
  type ScreenControlPhase,
  type ScreenControlState,
} from "../../../../shared/types/screenControl";
import { parseSessionInputOrigin, type SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import { noteSessionInputOrigin } from "../../chat/sessionInputOrigins";
import { ScreenControlError } from "./screenControlErrors";
import {
  startScreenControlNative,
  type ScreenControlNative,
  type ScreenControlNativeHandlers,
  type StartScreenControlNative,
} from "./screenControlNative";
import { createScreenControlService, type ScreenControlCall, type ScreenControlService, type ScreenControlServiceDeps } from "./screenControlService";

/**
 * The person's side of the co-pilot: which mode they chose for a Scout, and
 * what its session does now.
 *
 * The co-pilot service keeps every rule of a session (a Scout's own chat, this
 * computer, a turn in progress, a fresh message, the hand brake). This wraps
 * it, and adds the pick:
 * - `off` stops the session at once and refuses the Scout's own start.
 * - Another mode starts or switches the session at once during a turn. Between
 *   turns there is no session to have, so the next turn starts with it.
 * - The pick is the most that the Scout may take. It may use a quieter mode.
 * - No pick yet: the Scout starts by itself, as the person asks it to.
 */

/** The person's last message must be this recent for a start (the co-pilot's own rule). */
const FRESH_MESSAGE_MS = 10 * 60_000;
/** The border states of the stage that say what the session does. */
const PHASE_OF_BORDER: Record<string, ScreenControlPhase> = {
  watching: "watching", acting: "acting", review: "review", takeover: "takeover",
};

const listeners = new Set<(event: ScreenControlEvent) => void>();

/** Hears the screen control of every Scout of this brain. Returns the way to stop. */
export function onScreenControlChanged(listener: (event: ScreenControlEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type ScreenControlDeps = Omit<ScreenControlServiceDeps, "isScout"> & {
  /** The Scout whose own chat this is, or null. */
  scoutOf(chatSessionId: string): BotId | null;
  /** Keeps an `off` over a restart. Every other pick ends with the brain. `setOff` says if it was saved. */
  saved?: { isOff(botId: BotId): boolean; setOff(botId: BotId, off: boolean): boolean };
};

export type ScreenControl = ReturnType<typeof createScreenControl>;

export function createScreenControl(deps: ScreenControlDeps) {
  const platform = deps.platform ?? process.platform;
  const supported = !deps.cloud && (platform === "darwin" || platform === "win32");
  const modes = supported ? screenControlModesOfBuild() : [];
  const picks = new Map<BotId, ScreenControlMode>();
  const problems = new Map<string, string>();
  const turns = new Set<string>();
  /** A start in progress, ours or the Scout's, by chat. */
  const starts = new Map<string, Promise<void>>();
  /** What each Scout's windows heard last, so nothing is said twice. */
  const told = new Map<string, string>();
  const queued = new Map<BotId, string>();
  /** The Scouts' chats that had a turn or a pick here, to their Scout. */
  const chats = new Map<string, BotId>();
  /** Latest Live Screen state per Scout, merged into ScreenControlState.live. */
  const liveStates = new Map<BotId, LiveScreenState>();
  /** Chats currently owned by an active Live Screen session (survive Layer-3 turn endings). */
  const liveChats = new Map<string, BotId>();
  const takeoverListeners = new Set<(info: { cause: string; latencyUs?: number }) => void>();
  const forceOffListeners = new Set<(botId: BotId) => void>();
  let phase: ScreenControlPhase | null = null;
  let reviewLabel: string | null = null;
  let disposed = false;

  const normalizeLocalOrigin = (value: unknown): SessionInputOrigin => {
    const parsed = parseSessionInputOrigin(value);
    return { clientId: parsed?.clientId || "live-screen", local: true };
  };

  /** The native processes, and what their border says. The co-pilot service does not know that it is watched. */
  const startNative: StartScreenControlNative = async (handlers) => {
    const wrappedHandlers: ScreenControlNativeHandlers = {
      ...handlers,
      onEvent: (event) => {
        handlers.onEvent(event);
        if (event.type === "human_takeover") {
          const cause = typeof event.cause === "string" ? event.cause : "latch";
          const latencyUs = typeof event.latencyUs === "number" ? event.latencyUs : undefined;
          for (const listener of [...takeoverListeners]) {
            try {
              listener({ cause, ...(latencyUs != null ? { latencyUs } : {}) });
            } catch {
              // Listener failures must never disrupt the native brake path.
            }
          }
        }
      },
    };
    const native = await (deps.startNative ?? startScreenControlNative)(wrappedHandlers);
    phase = null;
    reviewLabel = null;
    return {
      folder: native.folder,
      brake: (command) => native.brake(command),
      stage: (command) => {
        native.stage(command);
        if (command.type === "countdown" && typeof command.label === "string") {
          reviewLabel = command.label;
          noteAll();
          return;
        }
        if (command.type !== "border") return;
        phase = PHASE_OF_BORDER[String(command.state)] ?? null;
        if (phase !== "review") reviewLabel = null;
        noteAll();
      },
      ask: (command, timeoutMs) => native.ask(command, timeoutMs),
      dispose: () => {
        native.dispose();
        phase = null;
        reviewLabel = null;
        noteAll();
      },
    } satisfies ScreenControlNative;
  };

  const inner = createScreenControlService({ ...deps, startNative, isScout: (chat) => deps.scoutOf(chat) != null });

  const pickOf = (botId: BotId): ScreenControlMode | null => {
    const pick = picks.get(botId);
    if (pick) return pick;
    if (!deps.saved?.isOff(botId)) return null;
    picks.set(botId, "off");
    return "off";
  };

  function state(botId: BotId, chat: string | null): ScreenControlState {
    const session = chat ? inner.status({ chatSessionId: chat }) : null;
    const running = session?.mine ? session.mode as ScreenControlActiveMode | null : null;
    const held = session?.heldByPerson === true;
    const activePhase: ScreenControlPhase | null = held
      ? "takeover"
      : running
        ? (phase === "takeover" ? "watching" : phase ?? "watching")
        : null;
    const live = liveStates.get(botId) ?? null;
    return {
      supported,
      choice: pickOf(botId),
      session: running,
      phase: activePhase,
      heldByPerson: held,
      reviewLabel: activePhase === "review" ? (session?.pendingReview?.label ?? reviewLabel) : null,
      problem: problems.get(botId) ?? null,
      modes,
      ...(live ? { live } : {}),
    };
  }

  // ── Telling the windows. Once per task, and only a change. ───────────────

  function tell(event: ScreenControlEvent): void {
    told.set(event.botId, JSON.stringify(event.state));
    for (const listener of [...listeners]) listener(event);
  }

  function note(chat: string): void {
    const botId = chats.get(chat);
    if (!botId || disposed) return;
    const first = queued.size === 0;
    queued.set(botId, chat);
    if (!first) return;
    queueMicrotask(() => {
      const due = [...queued];
      queued.clear();
      for (const [id, session] of due) {
        const next = state(id, session);
        // Between two modes there is no session for a moment, and a window must
        // not take that for a new start. The start says how it ended.
        if (!next.session && starts.has(session) && chats.has(session)) continue;
        if (told.get(id) !== JSON.stringify(next)) tell({ botId: id, state: next });
      }
    });
  }

  /** The session of this runtime changed, and it belongs to one of these. */
  function noteAll(): void {
    for (const chat of chats.keys()) note(chat);
  }

  // ── Starting ─────────────────────────────────────────────────────────────

  /** `run` is the chat's last start, until it ends. It never rejects. */
  function track(chat: string, run: Promise<void>): Promise<void> {
    const tracked = run.finally(() => {
      if (starts.get(chat) === tracked) starts.delete(chat);
      note(chat);
    });
    starts.set(chat, tracked);
    return tracked;
  }

  /** Brings the session to the pick. `asked`: the person chose just now, so a session of the Scout's own mode changes too. */
  function apply(botId: BotId, chat: string, asked: boolean): Promise<void> {
    const run = (starts.get(chat) ?? Promise.resolve()).then(async () => {
      const pick = pickOf(botId);
      if (disposed || !pick || pick === "off") return;
      const now = inner.status({ chatSessionId: chat });
      if (now.mine && (now.mode === pick || !asked)) return;
      if (!turns.has(chat)) {
        // The drawings of the last turn are in the old mode.
        if (now.mine) inner.stop({ chatSessionId: chat });
        return;
      }
      if (!deps.inputOrigin(chat, { maxAgeMs: FRESH_MESSAGE_MS })?.local) return;
      try {
        await inner.start({ chatSessionId: chat }, { mode: screenControlSessionModeOf(pick) });
        problems.delete(botId);
        if (pickOf(botId) === "off") inner.stop({ chatSessionId: chat });
      } catch (error) {
        const problem = problemForPerson(error);
        if (problem) problems.set(botId, problem);
        // A switch that failed leaves the old session: never louder than the pick.
        const left = inner.status({ chatSessionId: chat });
        if (left.mine && left.mode && rank(left.mode) > rank(pickOf(botId) ?? pick)) inner.stop({ chatSessionId: chat });
      }
    });
    return track(chat, run);
  }

  const refusedOff = () => new ScreenControlError("screen_control_cancelled",
    "The person turned screen control off. Do not start it again. If you need the screen, ask them to choose a mode in Screen control.");

  /**
   * Nothing acts louder than the pick, also in the moment between a session's
   * start and the correction that a pick during that start waits for.
   */
  function heldToPick(call: ScreenControlCall): void {
    const botId = call.chatSessionId ? deps.scoutOf(call.chatSessionId) : null;
    const pick = botId ? pickOf(botId) : null;
    const now = inner.status(call);
    if (!pick || !now.mine || !now.mode) return;
    if (pick === "off") throw refusedOff();
    if (rank(now.mode) > rank(pick)) throw new ScreenControlError("screen_control_cancelled", `The person set screen control to ${pick}. Do only what that mode allows.`);
  }

  const service: ScreenControlService = {
    ...inner,

    async input(call, args) {
      heldToPick(call);
      return inner.input(call, args);
    },

    async do(call, args, services) {
      heldToPick(call);
      return inner.do(call, args, services);
    },

    async start(call: ScreenControlCall, input): Promise<ScreenControlStatus> {
      const chat = call.chatSessionId;
      const botId = chat ? deps.scoutOf(chat) : null;
      if (!chat || !botId) return inner.start(call, input);
      const check = () => {
        const pick = pickOf(botId);
        if (pick === "off") throw refusedOff();
        if (pick && rank(input.mode) > rank(pick)) {
          throw new ScreenControlError("screen_control_cancelled", `The person set screen control to ${pick}. Start with --mode ${pick}, or ask them to change it.`);
        }
      };
      check();
      chats.set(chat, botId);
      const start = async () => {
        check();
        const started = await inner.start(call, input);
        try {
          // The person can choose while it starts: never louder than the pick.
          check();
        } catch (error) {
          inner.stop(call);
          throw error;
        }
        problems.delete(botId);
        return started;
      };
      // One start of this chat at a time: ours is not another Scout to the
      // co-pilot, and a pick during this one waits for it and then applies.
      const run = (starts.get(chat) ?? Promise.resolve()).then(start);
      track(chat, run.then(() => undefined, () => undefined));
      return run;
    },

    noteTurnStarted(chat: string): void {
      inner.noteTurnStarted(chat);
      const botId = deps.scoutOf(chat);
      if (!botId) return;
      turns.add(chat);
      chats.set(chat, botId);
      if (pickOf(botId)) void apply(botId, chat, false);
    },

    noteTurnEnded(chat: string): void {
      turns.delete(chat);
      // Do not tear down an active Live Screen session when a background Scout chat turn finishes.
      if (!liveChats.has(chat)) {
        inner.noteTurnEnded(chat);
      }
      note(chat);
    },

    noteChatClosed(chat: string): void {
      turns.delete(chat);
      liveChats.delete(chat);
      inner.noteChatClosed(chat);
      note(chat);
      chats.delete(chat);
    },

    dispose(): void {
      disposed = true;
      liveStates.clear();
      liveChats.clear();
      takeoverListeners.clear();
      forceOffListeners.clear();
      stopListening?.();
      inner.dispose();
    },
  };

  // After the co-pilot's own listener, which gives the screen back to the Scout.
  const stopListening = deps.onPersonMessage?.((chat, origin) => {
    const botId = chats.get(chat);
    if (!botId) return;
    note(chat);
    // The turn can start before its message says where it came from.
    if (origin?.local && turns.has(chat) && pickOf(botId)) void apply(botId, chat, false);
  });

  return {
    /** The co-pilot service that keeps to the person's pick. */
    service,
    state,

    /**
     * The person's pick, from the DAEX app of this computer. It says that the
     * person is here, as a message does, so it also gives a screen back that
     * their hand took.
     */
    async set(input: { botId: BotId; chatSessionId: string | null; mode: ScreenControlMode; inputOrigin: unknown }): Promise<ScreenControlState> {
      const { botId, chatSessionId: chat, mode } = input;
      if (!supported) throw new ScreenControlError("screen_control_unsupported_platform", `Screen control needs ${BRAND.NAME} on a Mac or on Windows.`);
      if (mode !== "off" && !modes.includes(mode)) throw new ScreenControlError("screen_control_invalid", "This version cannot do that mode yet.");
      const turnedOn = mode !== "off" && !screenControlIsOn(state(botId, chat));
      picks.set(botId, mode);
      problems.delete(botId);
      const saved = deps.saved?.setOff(botId, mode === "off") ?? true;
      if (!saved && mode === "off") problems.set(botId, `Off until ${BRAND.NAME} restarts. ${BRAND.NAME} could not save it, so choose Off again.`);
      tell({ botId, state: state(botId, chat), ...(turnedOn ? { turnedOn } : {}) });
      if (!chat) return state(botId, null);
      chats.set(chat, botId);
      if (mode === "off") {
        inner.stop({ chatSessionId: chat }, { person: true });
        for (const listener of [...forceOffListeners]) {
          try {
            listener(botId);
          } catch {
            // Ignore listener errors while turning screen control off.
          }
        }
      }
      else {
        noteSessionInputOrigin(chat, input.inputOrigin);
        // A switch waits for the step in progress. A quieter pick ends that
        // step too, also one that waits for its countdown.
        const now = inner.status({ chatSessionId: chat });
        if (now.mine && now.mode && rank(now.mode) > rank(mode)) inner.stop({ chatSessionId: chat });
        // The pill answers now; the session follows, and says so itself.
        void apply(botId, chat, true);
      }
      note(chat);
      return state(botId, chat);
    },

    /** Explicit Allow or Cancel from the Scout popout or bar during a pending review. */
    reviewDecision(input: { botId: BotId; chatSessionId: string | null; decision: "allow" | "cancel"; id?: string | null }): ScreenControlState {
      const { botId, chatSessionId: chat, decision, id } = input;
      if (!supported) throw new ScreenControlError("screen_control_unsupported_platform", `Screen control needs ${BRAND.NAME} on a Mac or on Windows.`);
      if (!chat) return state(botId, null);
      chats.set(chat, botId);
      inner.reviewDecision({ chatSessionId: chat }, { decision, id });
      note(chat);
      return state(botId, chat);
    },

    /** Updates Live Screen state for `botId` and emits via `onScreenControlChanged` immediately when changed. */
    setLiveState(botId: BotId, chatSessionId: string | null, liveState: LiveScreenState | null): ScreenControlState {
      if (liveState) {
        liveStates.set(botId, liveState);
        if (chatSessionId) {
          chats.set(chatSessionId, botId);
          if (liveState.active) liveChats.set(chatSessionId, botId);
          else liveChats.delete(chatSessionId);
        }
      } else {
        liveStates.delete(botId);
        if (chatSessionId) liveChats.delete(chatSessionId);
      }
      const next = state(botId, chatSessionId);
      if (!disposed && told.get(botId) !== JSON.stringify(next)) {
        tell({ botId, state: next });
      }
      return next;
    },

    /** Starts native screen control in `"drive"` mode for a local Live Screen session. */
    async beginLiveControl(input: { botId: BotId; chatSessionId: string; inputOrigin?: unknown }): Promise<ScreenControlStatus> {
      const { botId, chatSessionId } = input;
      if (!supported) throw new ScreenControlError("screen_control_unsupported_platform", `Screen control needs ${BRAND.NAME} on a Mac or on Windows.`);
      const currentPick = pickOf(botId);
      if (!currentPick || currentPick === "off" || rank(currentPick) < rank("drive")) {
        picks.set(botId, "drive");
        deps.saved?.setOff(botId, false);
      }
      chats.set(chatSessionId, botId);
      liveChats.set(chatSessionId, botId);
      noteSessionInputOrigin(chatSessionId, normalizeLocalOrigin(input.inputOrigin));
      inner.noteTurnStarted(chatSessionId);
      const started = await inner.start({ chatSessionId }, { mode: "drive" });
      problems.delete(botId);
      note(chatSessionId);
      return started;
    },

    /** Refreshes local user presence for an active Live Screen session (also releases any person hold). */
    refreshLiveInputOrigin(chatSessionId: string, inputOrigin?: unknown): void {
      noteSessionInputOrigin(chatSessionId, normalizeLocalOrigin(inputOrigin));
    },

    /** Ends native screen control owned by a Live Screen session. */
    endLiveControl(input: { botId: BotId; chatSessionId: string }): void {
      const { chatSessionId } = input;
      liveChats.delete(chatSessionId);
      inner.stop({ chatSessionId }, { person: true });
      if (!turns.has(chatSessionId)) {
        inner.noteTurnEnded(chatSessionId);
      }
      note(chatSessionId);
    },

    /** Subscribes to physical human takeover events from the native brake latch. */
    onTakeover(listener: (info: { cause: string; latencyUs?: number }) => void): () => void {
      takeoverListeners.add(listener);
      return () => {
        takeoverListeners.delete(listener);
      };
    },

    /** Subscribes to explicit `set(mode: "off")` calls so Live Screen stops in lockstep. */
    onForceOff(listener: (botId: BotId) => void): () => void {
      forceOffListeners.add(listener);
      return () => {
        forceOffListeners.delete(listener);
      };
    },
  };
}

/** How far a mode goes: the order of the menu. */
function rank(mode: string): number {
  return (SCREEN_CONTROL_MODES as readonly string[]).indexOf(mode);
}

/** The co-pilot's refusals are written for the Scout. Null: nothing the person must do. */
function problemForPerson(error: unknown): string | null {
  const code = error instanceof ScreenControlError ? error.code : "screen_control_native_failed";
  const text = error instanceof Error ? error.message : "";
  switch (code) {
    case "screen_control_permission_needed": {
      const pane = ["Input Monitoring", "Accessibility", "Screen & System Audio Recording"].find((name) => text.includes(name));
      return `Turn on ${BRAND.NAME} in System Settings › Privacy & Security${pane ? ` › ${pane}` : ""}, then choose the mode again.`;
    }
    case "screen_control_helper_missing":
      return `Update the ${BRAND.NAME} app on this computer to use screen control.`;
    case "screen_control_unsupported_platform":
      return "This computer is too old for screen control.";
    case "screen_control_busy":
      return `Another ${BRAND.BOT_NOUN} uses your screen now. Turn its screen control off first.`;
    case "screen_control_native_failed":
      return "Screen control did not start. Choose the mode again.";
    default:
      return null;
  }
}
