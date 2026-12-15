import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureProblem } from "../../../../shared/sentry/capture";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { ReflexResult, ReflexSurfaceDriver } from "../../../../shared/types/cuaReflex";
import type { LocalOcrResult } from "../../../../shared/types/cuaPerception";
import {
  COPILOT_BRAKE_CAUSES,
  type CopilotAnnotateArgs,
  type CopilotBrakeCause,
  type CopilotEndReason,
  type CopilotInputArgs,
  type CopilotInputResult,
  type CopilotLook,
  type CopilotMode,
  type CopilotScreenText,
  type CopilotStatus,
  type CopilotTarget,
} from "../../../../shared/types/cuaCopilot";
import type { ToolHold, ToolHoldEnded } from "../../../../shared/types/toolHolds";
import { runReflexGoal, type ReflexGoal } from "../reflex";
import { reflexPerception } from "../reflex/perception";
import { localPerceptionService } from "../perception";
import { authorizeLocalScoutCopilot } from "./authorizeLocalScoutCopilot";
import { CopilotError, personTookOver } from "./copilotErrors";
import { startCopilotNative, type CopilotNative, type CopilotNativeEvent, type StartCopilotNative } from "./copilotNative";
import { refusedOwner, riskOf, type CopilotControl } from "./copilotRisk";
import type { CopilotTelemetry } from "./copilotTelemetry";

/** The person's last message must be this recent for a session to start. */
const FRESH_MESSAGE_MS = 10 * 60_000;
/** Hands off for this long before the brake is armed for input. */
const QUIET_MS = 400;
const WAIT_FOR_QUIET_MS = 15_000;
/** The person watches: show each step before it happens. */
const WATCHING_IDLE_MS = 5_000;
const PREVIEW_MS = 180;
const COUNTDOWN_SECONDS = 3;
/** Nobody touched the computer for this long: silence is not a yes. */
const AWAY_MS = 5 * 60_000;
const ALLOW_SECONDS = 60;
/** Longer than any step takes. A new line takes the helpers 60 ms, and other characters less. */
const ACT_TIMEOUT_MS = 60_000;
const ACT_TIMEOUT_PER_CHARACTER_MS = 100;
const LOOK_MAX_AGE_MS = 60_000;
const LOOK_MAX_SIDE = 1_568;
const MAX_TEXTS = 200;
/** A text is looked up in a picture at most this old. */
const TEXT_LOOK_MAX_AGE_MS = 2_000;
/** While the person works too, the brake lets go of the mouse again when no step follows. */
const ASSIST_RELAX_MS = 2_500;
/** Drawings of a lesson stay this long after the turn, so the person can follow them. */
const LESSON_AFTER_TURN_MS = 10 * 60_000;

type Point = { x: number; y: number };
type Rect = Point & { width: number; height: number };
type Look = CopilotLook & { screen: Rect; at: number; /** The screen changed under it. */ acted: boolean };
type Armed = { epoch: number; idleMs: number; at: number };

type Session = {
  chat: string;
  mode: CopilotMode;
  native: CopilotNative;
  startedAt: number;
  /** A takeover or the end raises it, and every step in progress stops at its next line. */
  generation: number;
  epoch: number;
  /** The gate may open for this epoch. */
  armed: Armed | null;
  /** Every epoch up to this one is stopped already. */
  stopped: number;
  look: Look | null;
  looks: number;
  unreadReported: boolean;
  lastPoint: Point | null;
  drawings: number;
  windowIds: number[];
  steps: number;
  arming: { epoch: number; settle: (event: CopilotNativeEvent | null) => void } | null;
  review: { id: string; settle: (choice: string | null) => void } | null;
  lesson: ReturnType<typeof setTimeout> | null;
  relax: ReturnType<typeof setTimeout> | null;
  /** One step at a time. */
  tail: Promise<unknown>;
  /** The runtime of the Scout's chat. */
  telemetry: CopilotTelemetry | null;
};

type Holds = {
  takeOver(input: { chatSessionId: string; kind: "screen"; laneId: null }): ToolHold;
  handBack(input: { chatSessionId: string; kind: "screen"; holdId: string }): ToolHoldEnded | null;
  list(input: { chatSessionId: string }): ToolHold[];
};

export type CopilotServiceDeps = {
  holds: Holds;
  /** The brain's own answer to "is this a Scout's chat?". */
  isScout(sessionId: string): boolean;
  /** Which desktop sent the chat its last message. */
  inputOrigin(sessionId: string, options?: { maxAgeMs?: number }): SessionInputOrigin | null;
  /** Each message as it arrives; `null` when nobody knows its sender. Returns the way to stop. */
  onPersonMessage?(listener: (sessionId: string, origin: SessionInputOrigin | null) => void): () => void;
  cloud: boolean;
  telemetry?: CopilotTelemetry | null;
  platform?: NodeJS.Platform;
  startNative?: StartCopilotNative;
  ocr?: (file: string) => Promise<LocalOcrResult>;
};

export type CopilotCall = { chatSessionId: string | null; /** The RPC server saw the call come from another computer. */ remote?: boolean };
export type CopilotGoalServices = Pick<ReflexGoal, "jev" | "modelFallback">;

/** This computer. A caller is either here or not known to be. */
const HERE = "this-computer";

/**
 * One screen, one hand: every runtime of the brain shares this seat. `handed`
 * keeps the holds that the person's hand made, so their next message ends them.
 */
const machine: {
  session: Session | null;
  starting: { chat: string; over: boolean } | null;
  handed: Map<string, { holdId: string }>;
  /** Chats with a turn in progress. A command that a turn left running may not look or act later. */
  turns: Set<string>;
} = { session: null, starting: null, handed: new Map(), turns: new Set() };

export type CopilotService = ReturnType<typeof createCopilotService>;

export function createCopilotService(deps: CopilotServiceDeps) {
  const platform = deps.platform ?? process.platform;
  const startNative = deps.startNative ?? startCopilotNative;
  const ocr = deps.ocr ?? ((file) => localPerceptionService.ocr(file));
  const own = new Set<Session>();
  // From this computer, the message gives the screen back to the Scout, also in the middle of a turn.
  // From anywhere else, nobody is known to sit here any more, so everything in progress stops.
  const stopListening = deps.onPersonMessage?.((chat, origin) => {
    const session = machine.session;
    if (!origin?.local) {
      if (session?.chat === chat && own.has(session)) end(session, "person_ended");
      return;
    }
    const handed = machine.handed.get(chat);
    if (!handed) return;
    machine.handed.delete(chat);
    deps.holds.handBack({ chatSessionId: chat, kind: "screen", holdId: handed.holdId });
  });

  function authorize(call: CopilotCall, starting: boolean): string {
    const chat = call.chatSessionId;
    const origin = chat ? deps.inputOrigin(chat, starting ? { maxAgeMs: FRESH_MESSAGE_MS } : undefined) : null;
    authorizeLocalScoutCopilot({
      sessionId: chat,
      isScout: chat != null && deps.isScout(chat),
      // A client's own id is its word, so it never names a computer here.
      callerMachineId: !call.remote && origin?.local ? HERE : null,
      hostMachineId: HERE,
      cloud: deps.cloud,
      platform,
    });
    return chat!;
  }

  /** For the steps that see or use the screen. Stopping and clearing always work. */
  function authorizeStep(call: CopilotCall, starting: boolean): string {
    const chat = authorize(call, starting);
    if (heldByPerson(chat)) throw personTookOver();
    if (!machine.turns.has(chat)) throw new CopilotError("copilot_not_started", "The co-pilot works only during the Scout's turn.");
    return chat;
  }

  const heldByPerson = (chat: string) => deps.holds.list({ chatSessionId: chat }).some((hold) => hold.kind === "screen" && hold.chatSessionId === chat);

  function sessionOf(call: CopilotCall): Session {
    const chat = authorizeStep(call, false);
    const session = machine.session;
    if (session?.chat !== chat) throw new CopilotError("copilot_not_started", "Start it first: `daex copilot start --mode teach|assist|drive`.");
    return session;
  }

  /** Throws when the person took over, or the session ended, since `generation`. */
  function check(session: Session, generation: number): void {
    if (session.generation === generation && machine.session === session) return;
    if (heldByPerson(session.chat)) throw personTookOver();
    authorize({ chatSessionId: session.chat }, false);
    throw new CopilotError("copilot_not_started", "The co-pilot session ended.");
  }

  /** One step at a time. A takeover also ends the steps that still wait here. */
  function inTurn<T>(session: Session, step: (generation: number) => Promise<T>): Promise<T> {
    const { generation } = session;
    const result = session.tail.then(() => {
      check(session, generation);
      return step(generation);
    });
    session.tail = result.catch(() => undefined);
    return result;
  }

  // ── The brake ────────────────────────────────────────────────────────────

  /** Stops everything in progress. Synchronous: no step runs another line first. */
  function interrupt(session: Session): void {
    session.generation += 1;
    session.armed = null;
    session.stopped = session.epoch;
    session.look = null;
    session.native.stage({ type: "gate_close" });
    session.arming?.settle(null);
    session.review?.settle(null);
  }

  function onHumanTakeover(session: Session, cause: CopilotBrakeCause, latencyUs: number | null): void {
    session.telemetry?.brake({ mode: session.mode, cause, latencyUs });
    if (session.mode === "teach") return end(session, cause === "brake_lost" ? "native_lost" : "person_ended");
    // Also for a lost brake: on Windows that is how a finger on the screen looks.
    interrupt(session);
    // The stage does the same when it reads the latch first.
    session.native.stage({ type: "clear" });
    session.native.stage({ type: "cursor" });
    session.native.stage({ type: "border", state: "takeover" });
    const hold = deps.holds.takeOver({ chatSessionId: session.chat, kind: "screen", laneId: null });
    machine.handed.set(session.chat, { holdId: hold.holdId });
  }

  function onNativeEvent(session: Session, event: CopilotNativeEvent): void {
    switch (event.type) {
      case "human_takeover": {
        // The brake and the stage both tell it, and the first one counts. A stop that
        // crosses the next `arm` on the pipe names the epoch before it, and is still a stop.
        if (typeof event.epoch !== "number" || event.epoch <= session.stopped) return;
        const cause = COPILOT_BRAKE_CAUSES.find((known) => known === event.cause) ?? "latch";
        return onHumanTakeover(session, cause, typeof event.latencyUs === "number" ? event.latencyUs : null);
      }
      case "armed":
      case "arm_failed":
        if (session.arming?.epoch === event.epoch) session.arming?.settle(event);
        return;
      case "decision":
        if (session.review?.id === event.id) session.review?.settle(String(event.choice));
        return;
      case "windows":
        if (Array.isArray(event.windowIds)) session.windowIds = event.windowIds.filter((id): id is number => Number.isSafeInteger(id));
    }
  }

  /**
   * Arms the brake. `teach` hears only a double Escape, `review` also lets the
   * person move and click (to answer), `acting` stops at any touch.
   */
  async function arm(session: Session, policy: "teach" | "review" | "acting", generation: number): Promise<Armed> {
    check(session, generation);
    // Nobody touched anything since, or this epoch would be stopped.
    if (policy === "acting" && session.armed) return session.armed;
    const epoch = (session.epoch += 1);
    session.armed = null;
    const event = await new Promise<CopilotNativeEvent | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), WAIT_FOR_QUIET_MS + 5_000);
      session.arming = { epoch, settle: (value) => {
        clearTimeout(timer);
        resolve(value);
      } };
      session.native.brake({ type: "arm", epoch, policy, quietMs: policy === "acting" ? QUIET_MS : 0, timeoutMs: WAIT_FOR_QUIET_MS });
    });
    session.arming = null;
    check(session, generation);
    if (event?.type !== "armed") {
      if (event?.reason === "person_active") {
        await arm(session, "teach", generation);
        throw new CopilotError("copilot_person_active", "The person is using the mouse or the keyboard, so nothing was done. Wait for them, or ask them to let go.");
      }
      end(session, "native_lost");
      throw new CopilotError("copilot_native_failed", "The hand brake did not answer, so the co-pilot stopped.");
    }
    const armed = { epoch, idleMs: typeof event.idleMs === "number" ? event.idleMs : 0, at: Date.now() };
    if (policy === "acting") session.armed = armed;
    return armed;
  }

  // ── Session ──────────────────────────────────────────────────────────────

  function end(session: Session, reason: CopilotEndReason): void {
    if (machine.session !== session) return;
    interrupt(session);
    machine.session = null;
    own.delete(session);
    if (session.lesson) clearTimeout(session.lesson);
    if (session.relax) clearTimeout(session.relax);
    session.native.dispose();
    session.telemetry?.session({ mode: session.mode, reason, durationMs: Date.now() - session.startedAt, steps: session.steps });
  }

  async function start(call: CopilotCall, input: { mode: CopilotMode }): Promise<CopilotStatus> {
    const chat = authorizeStep(call, true);
    const current = machine.session;
    if (current && current.chat !== chat || machine.starting) {
      throw new CopilotError("copilot_busy", "Another Scout uses the co-pilot on this computer now.");
    }
    if (current) {
      return inTurn(current, async (generation) => {
        current.mode = input.mode;
        await arm(current, "teach", generation);
        current.native.stage({ type: "border", state: "watching" });
        keepLesson(current, false);
        return status(call);
      });
    }
    const starting = { chat, over: false };
    machine.starting = starting;
    try {
      let session: Session | null = null;
      let lost = false;
      const native = await startNative({
        onEvent: (event) => {
          if (session) onNativeEvent(session, event);
        },
        onLost: () => {
          lost = true;
          if (session) end(session, "native_lost");
        },
      });
      if (lost || starting.over) {
        native.dispose();
        throw starting.over
          ? new CopilotError("copilot_not_started", "The turn ended while the co-pilot started.")
          : new CopilotError("copilot_native_failed", "The co-pilot's helper ended while it started.");
      }
      session = {
        chat, mode: input.mode, native, startedAt: Date.now(), generation: 0, epoch: 0, armed: null, stopped: 0, look: null, looks: 0, unreadReported: false,
        lastPoint: null, drawings: 0, windowIds: [], steps: 0, arming: null, review: null, lesson: null, relax: null, tail: Promise.resolve(),
        telemetry: deps.telemetry ?? null,
      };
      machine.session = session;
      own.add(session);
      await arm(session, "teach", 0);
      native.stage({ type: "border", state: "watching" });
      return status(call);
    } finally {
      machine.starting = null;
    }
  }

  function status(call: CopilotCall): CopilotStatus {
    const session = machine.session;
    const mine = session != null && session.chat === call.chatSessionId;
    return {
      supported: !deps.cloud && (platform === "darwin" || platform === "win32"),
      active: session != null,
      mode: session?.mode ?? null,
      mine,
      heldByPerson: call.chatSessionId != null && heldByPerson(call.chatSessionId),
      overlayWindowIds: session?.windowIds ?? [],
      startedAt: session ? new Date(session.startedAt).toISOString() : null,
    };
  }

  // ── Looking and pointing ─────────────────────────────────────────────────

  const NATIVE_PROBLEMS: Record<string, () => CopilotError> = {
    screen_recording_required: () => new CopilotError("copilot_permission_needed", "macOS does not let DAEX see the screen. Ask the person to turn on DAEX in System Settings > Privacy & Security > Screen & System Audio Recording, then start again."),
    accessibility_required: () => new CopilotError("copilot_permission_needed", "macOS does not let DAEX click or type. Ask the person to turn on DAEX in System Settings > Privacy & Security > Accessibility, then try again."),
    windows_update_required: () => new CopilotError("copilot_unsupported_platform", "The co-pilot needs Windows 10 version 2004 or later, because older versions show its drawings in screenshots."),
    secure_field: () => new CopilotError("copilot_target_refused", "This is a password field. Only the person uses it: ask them."),
    input_blocked: () => new CopilotError("copilot_target_refused", "Windows did not accept the input. The app probably runs as administrator: ask the person to do this step."),
    off_screen: () => new CopilotError("copilot_invalid", "That point is not on a screen."),
    unknown_key: () => new CopilotError("copilot_invalid", "Unknown key. Use a letter, a digit or a name such as return, tab, escape, up or f5."),
    no_display: () => new CopilotError("copilot_invalid", "There is no such display."),
  };

  function nativeProblem(code: string | undefined): CopilotError {
    return NATIVE_PROBLEMS[code ?? ""]?.() ?? new CopilotError("copilot_native_failed", `The co-pilot's helper could not do it (${code ?? "unknown"}).`);
  }

  /** The Scout hears it from `textsRead`; DAEX hears it once a session. Never the picture or a text. */
  function reportUnreadTexts(session: Session, reason: string): void {
    if (session.unreadReported) return;
    session.unreadReported = true;
    captureProblem("cua.copilot: the texts of a look were not read", {
      level: "warning", fingerprint: ["cua", "copilot", "ocr", reason], tags: { reason },
    });
  }

  async function takeLook(session: Session, displayId: number | null, generation: number): Promise<Look> {
    const file = path.join(session.native.folder, `look-${(session.looks += 1)}.png`);
    const reply = await session.native.ask({ type: "look", maxSide: LOOK_MAX_SIDE, path: file, ...(displayId != null ? { displayId } : {}) }, 15_000);
    check(session, generation);
    if (!reply.ok) throw nativeProblem(reply.code);
    // Keep the one before it: the Scout may still compare them.
    void rm(path.join(session.native.folder, `look-${session.looks - 2}.png`), { force: true }).catch(() => undefined);
    const read = await ocr(file).catch(() => null);
    if (!read?.ok) reportUnreadTexts(session, read?.reason ?? "failed");
    check(session, generation);
    const look: Look = {
      screenshotPath: file,
      width: Number(reply.imageWidth),
      height: Number(reply.imageHeight),
      displayId: Number(reply.displayId),
      texts: read?.ok
        ? read.boxes.slice(0, MAX_TEXTS).map((box) => ({ text: box.text, x: Math.round(box.cx), y: Math.round(box.cy), width: Math.round(box.w), height: Math.round(box.h) }))
        : [],
      textsRead: read?.ok === true,
      screen: { x: Number(reply.x), y: Number(reply.y), width: Number(reply.width), height: Number(reply.height) },
      at: Date.now(),
      acted: false,
    };
    session.look = look;
    return look;
  }

  /** A text target is found in a picture of now, so a Scout can say "click Save" without a look of its own. */
  async function freshen(session: Session, target: CopilotTarget | undefined, generation: number): Promise<void> {
    const seen = session.look;
    if (!target || !("text" in target) || seen && !seen.acted && Date.now() - seen.at < TEXT_LOOK_MAX_AGE_MS) return;
    await takeLook(session, seen?.displayId ?? null, generation);
  }

  /** A target in the newest look, as a point of the screen, with the text DAEX read there. */
  function locate(session: Session, target: CopilotTarget): { point: Point; size: { width: number; height: number } | null; seen: string; scale: number } {
    const look = session.look;
    if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
      throw new CopilotError("copilot_look_first", "Run `daex copilot look` first. Positions are pixels of the newest screenshot, and it is good for one minute.");
    }
    const scale = look.screen.width / look.width;
    const onScreen = (x: number, y: number) => ({ x: look.screen.x + x * scale, y: look.screen.y + y * look.screen.height / look.height });
    if ("text" in target) {
      const wanted = plain(target.text);
      const exact = look.texts.filter((item) => plain(item.text) === wanted);
      const found = exact.length ? exact : look.texts.filter((item) => wanted && plain(item.text).includes(wanted));
      if (found.length !== 1) {
        throw new CopilotError("copilot_invalid", found.length
          ? `That text is on the screen ${found.length} times. Use a position from the look.`
          : look.textsRead ? "That text is not in the newest look. Look again, or use a position." : "The texts on the screen could not be read now. Use a position from the look.");
      }
      const item = found[0]!;
      return { point: onScreen(item.x, item.y), size: { width: item.width * scale, height: item.height * scale }, seen: item.text, scale };
    }
    const { x, y } = target;
    if (!(x >= 0 && y >= 0 && x < look.width && y < look.height)) {
      throw new CopilotError("copilot_invalid", `The position must be inside the newest screenshot (${look.width} x ${look.height}).`);
    }
    // After an action the old text may be another control's: an unknown control is the careful answer.
    const seen = look.acted ? "" : look.texts.filter((item) => inside(item, x, y)).map((item) => item.text).join(" ");
    return { point: onScreen(x, y), size: null, seen, scale };
  }

  function look(call: CopilotCall, input: { displayId?: number | null }): Promise<CopilotLook> {
    const session = sessionOf(call);
    return inTurn(session, async (generation) => {
      const { screen: _screen, at: _at, acted: _acted, ...seen } = await takeLook(session, input.displayId ?? null, generation);
      return seen;
    });
  }

  function annotate(call: CopilotCall, input: CopilotAnnotateArgs): Promise<{ id: string | null }> {
    const session = sessionOf(call);
    return inTurn(session, (generation) => draw(session, input, generation));
  }

  async function draw(session: Session, input: CopilotAnnotateArgs, generation: number): Promise<{ id: string | null }> {
    await freshen(session, input.target, generation);
    const { point, size, scale } = locate(session, input.target);
    const tone = input.tone ?? "cyan";
    const label = input.label?.trim() || undefined;
    // A drawn ring stays, so it has an id. A ripple and the pointer do not.
    const id = input.kind === "ring" || input.kind === "arrow" ? input.id ?? `a${(session.drawings += 1)}` : null;
    switch (input.kind) {
      case "ring": {
        const width = input.width ? input.width * scale : (size?.width ?? 64) + 16;
        const height = input.height ? input.height * scale : (size?.height ?? 36) + 12;
        session.native.stage({ type: "ring", id, x: point.x - width / 2, y: point.y - height / 2, width, height, label, tone });
        break;
      }
      case "arrow":
        session.native.stage({ type: "arrow", id, x: point.x, y: point.y, label, tone });
        break;
      case "ripple":
        session.native.stage({ type: "ripple", x: point.x, y: point.y, tone });
        break;
      case "cursor":
        session.native.stage({ type: "cursor", x: point.x, y: point.y, ms: 350 });
    }
    session.telemetry?.annotation(session.mode, input.kind);
    return { id };
  }

  function clear(call: CopilotCall, input: { id?: string | null }): { cleared: true } {
    authorize(call, false);
    const session = machine.session;
    if (session?.chat === call.chatSessionId) {
      session.native.stage(input.id ? { type: "clear", id: input.id } : { type: "clear" });
      if (!input.id) session.native.stage({ type: "cursor" });
    }
    return { cleared: true };
  }

  // ── Acting ───────────────────────────────────────────────────────────────

  async function inspect(session: Session, point: Point | null, generation: number): Promise<CopilotControl> {
    const reply = await session.native.ask({ type: "inspect", ...(point ?? {}) });
    check(session, generation);
    if (!reply.ok) throw nativeProblem(reply.code);
    const text = (key: string) => (typeof reply[key] === "string" ? reply[key] : "");
    const control: CopilotControl = {
      owner: text("owner"), role: text("role"), subrole: text("subrole"), label: text("label"), defaultButton: text("defaultButton"),
      secureInput: reply.secureInput === true,
    };
    const refusal = refusedOwner(control.owner);
    if (refusal) throw new CopilotError("copilot_target_refused", refusal);
    return control;
  }

  /** The amber countdown. Returns when the step may go; throws when the person said no. */
  async function review(session: Session, label: string, point: Point | null, needsAllow: boolean, generation: number): Promise<void> {
    session.native.stage({ type: "gate_close" });
    await arm(session, "review", generation);
    const id = `r${session.epoch}`;
    const at = point ?? session.lastPoint ?? middleOf(session.look?.screen);
    session.native.stage({ type: "border", state: "review" });
    const choice = await new Promise<string | null>((resolve) => {
      const seconds = needsAllow ? ALLOW_SECONDS : COUNTDOWN_SECONDS;
      // The stage answers by itself. No answer is a no.
      const timer = setTimeout(() => resolve("cancel"), seconds * 1_000 + 5_000);
      session.review = { id, settle: (value) => {
        clearTimeout(timer);
        resolve(value);
      } };
      session.native.stage({
        type: "countdown", id, x: at.x - 60, y: at.y - 22, width: 120, height: 44,
        label, detail: needsAllow ? "Nobody is here, so your Scout waits for you." : "Your Scout does this next.", seconds, requireAllow: needsAllow,
      });
    });
    session.review = null;
    check(session, generation);
    const allowed = choice === "allow" || choice === "expired" && !needsAllow;
    session.native.stage({ type: "border", state: allowed ? "acting" : "watching" });
    session.telemetry?.review(session.mode, allowed);
    if (allowed) return;
    session.native.stage({ type: "clear", id });
    await arm(session, "teach", generation);
    throw new CopilotError("copilot_cancelled", "The person did not allow this step, so nothing was done. Do not try it again: ask them what they want.");
  }

  async function perform(session: Session, input: CopilotInputArgs, generation: number): Promise<boolean> {
    check(session, generation);
    if (session.relax) clearTimeout(session.relax);
    if (session.mode === "teach") {
      throw new CopilotError("copilot_teach_no_input", "Teaching only draws. Show the person where to click, or start again with `--mode assist` when they ask you to do it.");
    }
    if ((input.op === "click" || input.op === "scroll") && !input.target) throw new CopilotError("copilot_invalid", `A ${input.op} needs a position or a text.`);
    // The owner is checked at the point, and the keys go to the focused window: they must be the same control.
    if ((input.op === "type" || input.op === "press") && input.target) {
      throw new CopilotError("copilot_invalid", `A ${input.op} goes to the control that has the keyboard. Click that control first, then send the ${input.op} without a position.`);
    }
    await freshen(session, input.target, generation);
    const target = input.target ? locate(session, input.target) : null;
    const point = target?.point ?? null;
    const control = await inspect(session, point, generation);
    if (/secure/i.test(control.subrole) || control.secureInput && (input.op === "type" || input.op === "press")) throw nativeProblem("secure_field");

    const risk = riskOf(input, control, target?.seen ?? "");
    let armed = await arm(session, "acting", generation);
    if (risk) {
      const idleMs = armed.idleMs + Date.now() - armed.at;
      await review(session, risk, point, idleMs > AWAY_MS, generation);
      armed = await arm(session, "acting", generation);
      const now = await inspect(session, point, generation);
      if (now.owner !== control.owner || now.role !== control.role || now.label !== control.label || now.defaultButton !== control.defaultButton) {
        throw new CopilotError("copilot_target_changed", "The screen changed during the countdown, so nothing was done. Look again.");
      }
    }
    session.native.stage({ type: "border", state: "acting", ...(session.look ? { displayId: session.look.displayId } : {}) });
    if (point && session.mode === "assist" && armed.idleMs + Date.now() - armed.at < WATCHING_IDLE_MS) {
      const size = target?.size ?? { width: 44, height: 28 };
      session.native.stage({ type: "cursor", x: point.x, y: point.y, ms: PREVIEW_MS });
      session.native.stage({
        type: "ring", id: "next", tone: "emerald",
        x: point.x - size.width / 2 - 8, y: point.y - size.height / 2 - 6, width: size.width + 16, height: size.height + 12,
      });
      await delay(PREVIEW_MS);
      check(session, generation);
    }
    const { op, text, key, button, count, modifiers, dx, dy } = input;
    session.native.stage({ type: "gate", epoch: armed.epoch });
    const reply = await session.native.ask({ type: "act", epoch: armed.epoch, op, ...(point ?? {}), text, key, button, count, modifiers, dx, dy }, ACT_TIMEOUT_MS + (text?.length ?? 0) * ACT_TIMEOUT_PER_CHARACTER_MS);
    session.native.stage({ type: "clear", id: "next" });
    if (session.look) session.look.acted = true;
    // The stage can read the stop before the brake's own line arrives.
    if (reply.code === "human_hold_active" && session.generation === generation && machine.session === session) onHumanTakeover(session, "latch", null);
    check(session, generation);
    if (reply.code === "timeout") {
      // The helper may still type. This epoch's gate never opens again, so a second try cannot mix with it.
      session.native.stage({ type: "gate_close" });
      session.armed = null;
      throw new CopilotError("copilot_native_failed", "The step took too long, so DAEX stopped it. A part of it may be done: look before you try again.");
    }
    if (!reply.ok) throw nativeProblem(reply.code);
    session.steps += 1;
    if (point) session.lastPoint = point;
    if (session.mode === "assist") relaxLater(session, armed.epoch, generation);
    return risk != null;
  }

  /** Assist: between steps the person may use the mouse again. The gate is shut first, and the next step arms it anew. */
  function relaxLater(session: Session, epoch: number, generation: number): void {
    if (session.relax) clearTimeout(session.relax);
    session.relax = setTimeout(() => {
      void inTurn(session, async () => {
        if (session.generation !== generation || session.armed?.epoch !== epoch) return;
        session.native.stage({ type: "gate_close" });
        await arm(session, "teach", generation);
        session.native.stage({ type: "cursor" });
        session.native.stage({ type: "border", state: "watching" });
      }).catch(() => undefined);
    }, ASSIST_RELAX_MS);
    session.relax.unref?.();
  }

  function input(call: CopilotCall, args: CopilotInputArgs): Promise<CopilotInputResult> {
    const session = sessionOf(call);
    return inTurn(session, async (generation) => ({
      done: true as const, op: args.op, reviewed: await perform(session, args, generation),
      next: "Look again before you use another position: the screen may have changed.",
    }));
  }

  /** Reflex picks each click from a local reading of the screen. Every click takes the same path as any other. */
  function runGoal(call: CopilotCall, args: { goal: string; maxSteps: number; displayId?: number | null }, services: CopilotGoalServices): Promise<ReflexResult> {
    const session = sessionOf(call);
    if (session.mode === "teach") throw new CopilotError("copilot_teach_no_input", "Teaching only draws. Start again with `--mode assist` or `--mode drive` to act.");
    return inTurn(session, async (generation) => {
      let frame = { look: null as Look | null, bytes: Buffer.alloc(0) };
      /** The frame that proved the last click is also the next step's picture. */
      let current = false;
      let refusal: unknown;
      const see = async () => {
        try {
          const seen = await takeLook(session, args.displayId ?? frame.look?.displayId ?? null, generation);
          return { look: seen, bytes: await readFile(seen.screenshotPath) };
        } catch (error) {
          refusal = error;
          throw error;
        }
      };
      const revision = () => frame.look?.screenshotPath ?? "";
      const driver: ReflexSurfaceDriver = {
        async observe() {
          if (!current) frame = await see();
          current = false;
          return { revision: revision(), elements: [] };
        },
        async captureFrame(wanted) {
          return frame.look && wanted === revision() ? { bytes: frame.bytes, width: frame.look.width, height: frame.look.height } : null;
        },
        async act(action, wanted) {
          if (!("point" in action) || wanted !== revision()) return "blocked";
          const before = digest(frame.bytes);
          try {
            await perform(session, { op: "click", target: action.point }, generation);
          } catch (error) {
            refusal = error;
            return "blocked";
          }
          // "Observed" means only that the picture changed. Reflex reads the new one before it goes on.
          for (const waitMs of [250, 500, 900]) {
            await delay(waitMs);
            check(session, generation);
            frame = await see();
            if (digest(frame.bytes) !== before) {
              current = true;
              return "observed";
            }
          }
          return "unconfirmed";
        },
      };
      const result = await runReflexGoal({
        surface: "own_screen", scopeKey: "own_screen", goal: args.goal, maxSteps: args.maxSteps, driver, perception: reflexPerception, ...services,
      });
      check(session, generation);
      if (refusal) throw refusal;
      return result;
    });
  }

  // ── The chat's turns ─────────────────────────────────────────────────────

  function keepLesson(session: Session, after: boolean): void {
    if (session.lesson) clearTimeout(session.lesson);
    session.lesson = null;
    if (!after) return;
    session.native.stage({ type: "border", state: "off" });
    session.lesson = setTimeout(() => end(session, "idle"), LESSON_AFTER_TURN_MS);
    session.lesson.unref?.();
  }

  return {
    status,
    start,
    look,
    annotate,
    clear,
    input,
    do: runGoal,

    stop(call: CopilotCall, options: { person?: boolean } = {}): CopilotStatus {
      const session = machine.session;
      if (session && (options.person || session.chat === call.chatSessionId)) end(session, "stopped");
      return status(call);
    },

    noteTurnStarted(chat: string): void {
      if (deps.isScout(chat)) machine.turns.add(chat);
      if (machine.session?.chat === chat) keepLesson(machine.session, false);
    },

    /** Nothing acts after the turn. A lesson's drawings stay for a while. */
    noteTurnEnded(chat: string): void {
      machine.turns.delete(chat);
      if (machine.starting?.chat === chat) machine.starting.over = true;
      const session = machine.session;
      if (session?.chat !== chat) return;
      if (session.mode === "teach") keepLesson(session, true);
      else end(session, "turn_ended");
    },

    noteChatClosed(chat: string): void {
      machine.handed.delete(chat);
      machine.turns.delete(chat);
      if (machine.starting?.chat === chat) machine.starting.over = true;
      if (machine.session?.chat === chat) end(machine.session, "chat_closed");
    },

    dispose(): void {
      stopListening?.();
      for (const session of [...own]) end(session, "stopped");
    },
  };
}

function plain(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function inside(item: CopilotScreenText, x: number, y: number): boolean {
  return Math.abs(x - item.x) <= item.width / 2 + 2 && Math.abs(y - item.y) <= item.height / 2 + 2;
}

function middleOf(screen: Rect | undefined): Point {
  return screen ? { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2 } : { x: 400, y: 300 };
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64");
}

