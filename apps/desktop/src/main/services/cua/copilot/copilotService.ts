import { createHash } from "node:crypto";
import fs from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureProblem } from "../../../../shared/sentry/capture";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { ReflexResult, ReflexSurfaceDriver } from "../../../../shared/types/cuaReflex";
import type { LocalOcrResult, OcrBox } from "../../../../shared/types/cuaPerception";
import {
  COPILOT_BRAKE_CAUSES,
  type CopilotAnnotateArgs,
  type CopilotAnnotateResult,
  type CopilotBrakeCause,
  type CopilotCapabilities,
  type CopilotEndReason,
  type CopilotInputArgs,
  type CopilotInputResult,
  type CopilotLook,
  type CopilotMode,
  type CopilotModeCapability,
  type CopilotPoint,
  type CopilotReviewDecisionResult,
  type CopilotTargetContext,
  type CopilotWindowArgs,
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
import { controls, inside, match, mergeLabels, plain, project, reflexElements, type Located, type Point, type Rect } from "./copilotTargets";
import { isDaexOwner, isTextBox, refusedOwner, riskOf, soundsRisky, type CopilotControl } from "./copilotRisk";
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
/** Native helper cap for full-resolution OCR captures on high-res/ultrawide displays. */
const OCR_MAX_SIDE = 8_192;
/** Downscale ratio below which OCR runs against a native-resolution capture instead of the 1568 look PNG. */
const OCR_DOWNSCALE_THRESHOLD = 0.75;
const LOOKS_ROOT_DIR_NAME = "daex-copilot-looks";
/** How long session look PNGs survive after capture so `proof attach` still works after `copilot stop`. */
const LOOK_RETENTION_MS = 30 * 60_000;
const LOOK_MAX_RETAINED_SESSIONS = 20;
const MAX_TEXTS = 200;
/** A text is looked up in a picture at most this old. */
const TEXT_LOOK_MAX_AGE_MS = 2_000;
/** While the person works too, the brake lets go of the mouse again when no step follows. */
const ASSIST_RELAX_MS = 2_500;
/** Drawings of a lesson stay this long after the turn, so the person can follow them. */
const LESSON_AFTER_TURN_MS = 10 * 60_000;

type Look = CopilotLook & {
  owner?: string;
  boxes: OcrBox[];
  screen: Rect;
  at: number;
  /** The screen changed under it. */
  acted: boolean;
  /** Same-frame high-res capture written by the native helper for OCR; deleted once read. */
  ocrImage?: { path: string; width: number; height: number } | null;
};
type Armed = { epoch: number; idleMs: number; at: number };

type Session = {
  chat: string;
  mode: CopilotMode;
  native: CopilotNative;
  /** Surviving private folder for look PNGs so proof attach still works after `copilot stop`. */
  looksFolder: string;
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
  field?: { point: Point; pid: number; label: string };
  drawings: number;
  activeAnnotations: Set<string>;
  targetContext: CopilotTargetContext | null;
  windowIds: number[];
  steps: number;
  arming: { epoch: number; settle: (event: CopilotNativeEvent | null) => void } | null;
  review: { id: string; label: string; settle: (choice: string | null) => void } | null;
  lesson: ReturnType<typeof setTimeout> | null;
  relax: ReturnType<typeof setTimeout> | null;
  /** One step at a time. */
  tail: Promise<unknown>;
  /** The runtime of the Scout's chat. */
  telemetry: CopilotTelemetry | null;
};

type Holds = {
  takeOver(input: { chatSessionId: string; kind: "screen"; laneId: null; quiet?: boolean }): ToolHold;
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

function createSessionLooksFolder(): { root: string; folder: string } {
  const uid = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  const root = path.join(os.tmpdir(), `${LOOKS_ROOT_DIR_NAME}${uid}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const folder = fs.mkdtempSync(path.join(root, "session-"));
  return { root, folder };
}

async function pruneExpiredLookDirs(root: string, activeFolder: string): Promise<void> {
  const activeName = path.basename(activeFolder);
  const cutoff = Date.now() - LOOK_RETENTION_MS;
  const entries = await readdir(root).catch(() => [] as string[]);
  const dirs: Array<{ full: string; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.startsWith("session-") || name === activeName) continue;
    const full = path.join(root, name);
    const stat = await lstat(full).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (stat.mtimeMs < cutoff) {
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
    } else {
      dirs.push({ full, mtimeMs: stat.mtimeMs });
    }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const extra of dirs.slice(Math.max(0, LOOK_MAX_RETAINED_SESSIONS - 1))) {
    await rm(extra.full, { recursive: true, force: true }).catch(() => undefined);
  }
}

function needsNativeResolutionOcr(look: Pick<Look, "width" | "height" | "screen">): boolean {
  return look.screen.width > 0
    && look.screen.height > 0
    && look.width > 0
    && look.height > 0
    && (look.width / look.screen.width < OCR_DOWNSCALE_THRESHOLD
      || look.height / look.screen.height < OCR_DOWNSCALE_THRESHOLD);
}

function scaleOcrBoxes(boxes: readonly OcrBox[], fromW: number, fromH: number, toW: number, toH: number): OcrBox[] {
  if (fromW === toW && fromH === toH) return [...boxes];
  const scaleX = toW / fromW;
  const scaleY = toH / fromH;
  return boxes.map((box) => ({
    ...box,
    cx: Math.round(box.cx * scaleX),
    cy: Math.round(box.cy * scaleY),
    w: Math.max(1, Math.round(box.w * scaleX)),
    h: Math.max(1, Math.round(box.h * scaleY)),
  }));
}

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

/**
 * Shared voice-to-copilot invalidation hook: cancels any pending review and
 * interrupts queued/in-flight screen control steps for `chatSessionId` before
 * they can dispatch against stale spoken intent.
 */
export function invalidateActiveCopilotForChat(chatSessionId: string): boolean {
  const session = machine.session;
  if (!session || session.chat !== chatSessionId) return false;
  session.generation += 1;
  session.armed = null;
  session.stopped = session.epoch;
  session.look = null;
  session.field = undefined;
  session.native.stage({ type: "gate_close" });
  if (session.review) {
    const { id, settle } = session.review;
    session.review = null;
    session.native.stage({ type: "clear", id });
    settle("cancel");
  }
  session.arming?.settle(null);
  return true;
}

const MODE_CAPABILITIES: Record<CopilotMode, CopilotModeCapability> = {
  teach: {
    draw: true,
    foregroundInput: false,
    backgroundInput: false,
    windowControl: false,
    scrollAndKeys: false,
    drag: false,
    notes: "Draws rings, arrows, strokes, and notes only; all input and window operations are refused.",
  },
  background: {
    draw: true,
    foregroundInput: false,
    backgroundInput: true,
    windowControl: false,
    scrollAndKeys: false,
    drag: false,
    notes: "Control-specific AX/UIA press and text field/combo-box edits only; no keyboard shortcuts, scrolling, right-click, drag, or window management.",
  },
  assist: {
    draw: true,
    foregroundInput: true,
    backgroundInput: false,
    windowControl: true,
    scrollAndKeys: true,
    drag: true,
    notes: "Previews actions and shows review countdowns on risky steps while sharing the screen with the person.",
  },
  drive: {
    draw: true,
    foregroundInput: true,
    backgroundInput: false,
    windowControl: true,
    scrollAndKeys: true,
    drag: true,
    notes: "Full-speed foreground input and window control; destructive, send, payment, auth, and unverified non-editable typing remain guarded.",
  },
};

function capabilitiesOf(platform: NodeJS.Platform, mode: CopilotMode | null): CopilotCapabilities {
  return {
    platform,
    modes: MODE_CAPABILITIES,
    current: mode ? MODE_CAPABILITIES[mode] : null,
  };
}

/** Recognizes web URLs or site hosts so `open`/`do` redirects cleanly to `daex browser` instead of falling into Reflex. */
function extractUrlTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["“]|["”]$/g, "");
  if (!trimmed) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^localhost(?::\d+)?(?:\/\S*)?$/i.test(trimmed)) return `http://${trimmed}`;
  if (/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(trimmed)) return `https://${trimmed}`;
  // Domain with a web TLD (explicitly excluding `.app` which is a macOS application bundle).
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|dev|co|gov|edu|xyz|me|gg|tv|so|uk|de|fr|jp|ca)(?::\d+)?(?:\/\S*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

function clampRectToScreen(rect: Rect, screen: Rect | undefined, inset = 7, margin = 10): { rect: Rect; visible: boolean; clipped: boolean; state: "visible" | "clipped" | "off_screen" } {
  const expanded: Rect = { x: rect.x - inset, y: rect.y - inset, width: rect.width + inset * 2, height: rect.height + inset * 2 };
  if (!screen || screen.width <= margin * 2 || screen.height <= margin * 2) {
    return { rect: expanded, visible: true, clipped: false, state: "visible" };
  }
  const visible = expanded.x + expanded.width > screen.x
    && expanded.x < screen.x + screen.width
    && expanded.y + expanded.height > screen.y
    && expanded.y < screen.y + screen.height;
  const safeMinX = screen.x + margin;
  const safeMinY = screen.y + margin;
  const safeMaxX = screen.x + screen.width - margin;
  const safeMaxY = screen.y + screen.height - margin;
  const minSide = Math.min(12, safeMaxX - safeMinX, safeMaxY - safeMinY);
  let minX = Math.max(safeMinX, Math.min(expanded.x, safeMaxX - minSide));
  let minY = Math.max(safeMinY, Math.min(expanded.y, safeMaxY - minSide));
  let maxX = Math.min(safeMaxX, Math.max(expanded.x + expanded.width, minX + minSide));
  let maxY = Math.min(safeMaxY, Math.max(expanded.y + expanded.height, minY + minSide));
  if (maxX - minX < minSide) {
    minX = Math.max(safeMinX, safeMaxX - minSide);
    maxX = Math.min(safeMaxX, minX + minSide);
  }
  if (maxY - minY < minSide) {
    minY = Math.max(safeMinY, safeMaxY - minSide);
    maxY = Math.min(safeMaxY, minY + minSide);
  }
  const clamped: Rect = { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) };
  const clipped = Math.abs(clamped.x - expanded.x) > 0.5
    || Math.abs(clamped.y - expanded.y) > 0.5
    || Math.abs((clamped.x + clamped.width) - (expanded.x + expanded.width)) > 0.5
    || Math.abs((clamped.y + clamped.height) - (expanded.y + expanded.height)) > 0.5;
  return { rect: clamped, visible, clipped, state: !visible ? "off_screen" : clipped ? "clipped" : "visible" };
}

function mergeTargetContext(prev: CopilotTargetContext | null, patch?: CopilotTargetContext | null): CopilotTargetContext | null {
  if (!patch) return prev;
  const merged: CopilotTargetContext = { ...(prev ?? {}) };
  if (patch.app !== undefined) merged.app = patch.app;
  if (patch.owner !== undefined) merged.owner = patch.owner;
  if (patch.pid !== undefined) merged.pid = patch.pid;
  if (patch.windowId !== undefined) merged.windowId = patch.windowId;
  if (patch.profile !== undefined) merged.profile = patch.profile;
  if (patch.account !== undefined) merged.account = patch.account;
  return Object.keys(merged).length > 0 ? merged : null;
}

export type CopilotService = ReturnType<typeof createCopilotService>;

export function createCopilotService(deps: CopilotServiceDeps) {
  const platform = deps.platform ?? process.platform;
  const startNative = deps.startNative ?? startCopilotNative;
  const ocr = deps.ocr ?? ((file) => localPerceptionService.ocr(file));
  const own = new Set<Session>();
  const lookExpiryTimers = new Set<ReturnType<typeof setTimeout>>();

  function scheduleLooksExpiry(folder: string): void {
    const timer = setTimeout(() => {
      lookExpiryTimers.delete(timer);
      void rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }, LOOK_RETENTION_MS);
    timer.unref?.();
    lookExpiryTimers.add(timer);
  }
  function releaseHandedHold(chat: string): void {
    const handed = machine.handed.get(chat);
    if (!handed) return;
    machine.handed.delete(chat);
    deps.holds.handBack({ chatSessionId: chat, kind: "screen", holdId: handed.holdId });
  }

  // From this computer, the message gives the screen back to the Scout, also in the middle of a turn.
  // From anywhere else, nobody is known to sit here any more, so everything in progress stops.
  const stopListening = deps.onPersonMessage?.((chat, origin) => {
    const session = machine.session;
    if (!origin?.local) {
      if (session?.chat === chat && own.has(session)) end(session, "person_ended");
      return;
    }
    releaseHandedHold(chat);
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
    if (!machine.turns.has(chat)) throw new CopilotError("copilot_not_started", "Screen control works only during the Scout's turn.");
    return chat;
  }

  const heldByPerson = (chat: string) => deps.holds.list({ chatSessionId: chat }).some((hold) => hold.kind === "screen" && hold.chatSessionId === chat);

  function sessionOf(call: CopilotCall): Session {
    const chat = authorizeStep(call, false);
    const session = machine.session;
    if (session?.chat !== chat) throw new CopilotError("copilot_not_started", "Start it first: `daex copilot start --mode teach|assist|drive|background`.");
    return session;
  }

  /** Throws when the person took over, or the session ended, since `generation`. */
  function check(session: Session, generation: number): void {
    if (session.generation === generation && machine.session === session) return;
    if (heldByPerson(session.chat)) throw personTookOver();
    if (machine.session === session && session.mode === "teach") throw nativeProblem("target_changed");
    authorize({ chatSessionId: session.chat }, false);
    throw new CopilotError("copilot_not_started", "Screen control session ended.");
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
    session.field = undefined;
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
    session.activeAnnotations.clear();
    session.native.stage({ type: "clear" });
    session.native.stage({ type: "cursor" });
    session.native.stage({ type: "border", state: "takeover" });
    // `quiet: true` suppresses bogus "Open screen" handoff cards with `laneId: null` in Scout chat.
    const hold = deps.holds.takeOver({ chatSessionId: session.chat, kind: "screen", laneId: null, quiet: true });
    machine.handed.set(session.chat, { holdId: hold.holdId });
  }

  function clearStaleOverlaysOnMotion(session: Session, epoch: number): void {
    if (machine.session !== session) return;
    if (session.mode === "teach") {
      if (session.epoch !== epoch) return;
      session.generation += 1;
      session.look = null;
      session.activeAnnotations.clear();
      session.native.stage({ type: "clear" });
      return;
    }
    // In assist/drive/background, clear stale annotations and invalidate look instead of leaving marks frozen.
    if (session.activeAnnotations.size > 0) {
      session.activeAnnotations.clear();
      session.native.stage({ type: "clear" });
    }
    session.look = null;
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
      case "closed": {
        const closedId = typeof event.id === "string" ? event.id : null;
        if (closedId) {
          session.activeAnnotations.delete(closedId);
          if (session.review?.id === closedId) session.review.settle("cancel");
        }
        return;
      }
      case "lesson_motion": {
        const motionEpoch = typeof event.epoch === "number" ? event.epoch : session.epoch;
        if (session.mode === "teach" && session.epoch !== motionEpoch) return;
        const explicitDaex = event.inDaex === true
          || (typeof event.owner === "string" && isDaexOwner(event.owner))
          || (typeof event.windowId === "number" && session.windowIds.includes(event.windowId));
        if (explicitDaex) return;
        if (event.inDaex === false || typeof event.owner === "string") {
          clearStaleOverlaysOnMotion(session, motionEpoch);
          return;
        }
        // When the brake did not identify the window owner, check whether motion happened inside DAEX's own Scout/popout window.
        if (session.mode === "teach") {
          void session.native.ask({ type: "inspect" }, 200)
            .then((reply) => {
              if (reply.ok && typeof reply.owner === "string" && isDaexOwner(reply.owner)) return;
              clearStaleOverlaysOnMotion(session, motionEpoch);
            })
            .catch(() => clearStaleOverlaysOnMotion(session, motionEpoch));
        } else {
          clearStaleOverlaysOnMotion(session, motionEpoch);
        }
        return;
      }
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
      throw new CopilotError("copilot_native_failed", "The hand brake did not answer, so screen control stopped.");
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
    session.activeAnnotations.clear();
    session.native.dispose();
    scheduleLooksExpiry(session.looksFolder);
    // Release any 30-min person hold when screen control is explicitly stopped, turn ends, or chat closes.
    // Keep it on `person_ended` (a remote client ended the session; the local person still holds this screen).
    if (reason === "stopped" || reason === "turn_ended" || reason === "chat_closed") {
      releaseHandedHold(session.chat);
    }
    session.telemetry?.session({ mode: session.mode, reason, durationMs: Date.now() - session.startedAt, steps: session.steps });
  }

  async function start(call: CopilotCall, input: { mode: CopilotMode; targetContext?: CopilotTargetContext | null }): Promise<CopilotStatus> {
    const chat = authorizeStep(call, true);
    const current = machine.session;
    if (current && current.chat !== chat || machine.starting) {
      throw new CopilotError("copilot_busy", "Another Scout uses screen control on this computer now.");
    }
    if (current) {
      return inTurn(current, async (generation) => {
        current.mode = input.mode;
        current.field = undefined;
        current.targetContext = mergeTargetContext(current.targetContext, input.targetContext);
        current.native.stage({ type: "gate_close" });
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
          ? new CopilotError("copilot_not_started", "The turn ended while screen control started.")
          : new CopilotError("copilot_native_failed", "The screen control helper ended while it started.");
      }
      let looksRoot: string;
      let looksFolder: string;
      try {
        ({ root: looksRoot, folder: looksFolder } = createSessionLooksFolder());
      } catch (error) {
        native.dispose();
        throw error;
      }
      void pruneExpiredLookDirs(looksRoot, looksFolder);
      session = {
        chat, mode: input.mode, native, looksFolder, startedAt: Date.now(), generation: 0, epoch: 0, armed: null, stopped: 0, look: null, looks: 0, unreadReported: false,
        drawings: 0, activeAnnotations: new Set(), targetContext: mergeTargetContext(null, input.targetContext),
        windowIds: [], steps: 0, arming: null, review: null, lesson: null, relax: null, tail: Promise.resolve(),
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
    const activeMode = session?.mode ?? null;
    return {
      supported: !deps.cloud && (platform === "darwin" || platform === "win32"),
      active: session != null,
      mode: activeMode,
      mine,
      heldByPerson: call.chatSessionId != null && heldByPerson(call.chatSessionId),
      overlayWindowIds: session?.windowIds ?? [],
      startedAt: session ? new Date(session.startedAt).toISOString() : null,
      capabilities: capabilitiesOf(platform, mine ? activeMode : null),
      targetContext: mine ? session?.targetContext ?? null : null,
      pendingReview: mine && session?.review ? { id: session.review.id, label: session.review.label } : null,
    };
  }

  // ── Looking and pointing ─────────────────────────────────────────────────

  const NATIVE_PROBLEMS: Record<string, () => CopilotError> = {
    screen_recording_required: () => new CopilotError("copilot_permission_needed", "macOS does not let DAEX see the screen. Ask the person to turn on DAEX in System Settings > Privacy & Security > Screen & System Audio Recording, then start again."),
    accessibility_required: () => new CopilotError("copilot_permission_needed", "macOS does not let DAEX click or type. Ask the person to turn on DAEX in System Settings > Privacy & Security > Accessibility, then try again."),
    windows_update_required: () => new CopilotError("copilot_unsupported_platform", "Screen control needs Windows 10 version 2004 or later, because older versions show its drawings in screenshots."),
    app_refused: () => new CopilotError("copilot_target_refused", "DAEX, password managers and security prompts are reserved for the person."),
    app_missing: () => new CopilotError("copilot_invalid", "No matching application or window. Use the exact installed app name."),
    app_ambiguous: () => new CopilotError("copilot_app_ambiguous", "Multiple matching applications were found. Specify the exact application name or bundle ID."),
    focus_required: () => new CopilotError("copilot_target_refused", "This control requires foreground input. Ask the person before switching to assist or drive. Check the screen before trying again."),
    focus_mismatch: () => new CopilotError("copilot_target_changed", "The focused application or window changed before input was sent. Focus the target window and look again."),
    focus_not_editable: () => new CopilotError("copilot_target_refused", "The focused responder is not an editable text control. Click the target field first and look again."),
    target_changed: () => new CopilotError("copilot_target_changed", "The target changed. Look again before acting."),
    activation_denied: () => new CopilotError("copilot_target_refused", "Windows did not allow activation. Ask the person to bring the app forward."),
    window_failed: () => new CopilotError("copilot_native_failed", "The window operation did not finish. The app may have launched or the window may have partly moved. Look again before continuing."),
    secure_field: () => new CopilotError("copilot_target_refused", "This is a password field. Only the person uses it: ask them."),
    input_blocked: () => new CopilotError("copilot_target_refused", "Windows did not accept the input. The app probably runs as administrator: ask the person to do this step."),
    off_screen: () => new CopilotError("copilot_invalid", "That point is not on a screen."),
    unknown_key: () => new CopilotError("copilot_invalid", "Unknown key. Use a letter, a digit or a name such as return, tab, escape, up or f5."),
    no_display: () => new CopilotError("copilot_invalid", "There is no such display."),
  };

  function nativeProblem(code: string | undefined): CopilotError {
    return NATIVE_PROBLEMS[code ?? ""]?.() ?? new CopilotError("copilot_native_failed", `The screen control helper could not do it (${code ?? "unknown"}).`);
  }

  /** The Scout hears it from `textsRead`; DAEX hears it once a session. Never the picture or a text. */
  function reportUnreadTexts(session: Session, reason: string): void {
    if (session.unreadReported) return;
    session.unreadReported = true;
    captureProblem("cua.copilot: the texts of a look were not read", {
      level: "warning", fingerprint: ["cua", "copilot", "ocr", reason], tags: { reason },
    });
  }

  // Independent queue and deadline: a hung AX/UIA provider must never
  // delay capture, inspection or a takeover.
  async function tree(session: Session, displayId: number | null, generation: number) {
    const reply = await session.native.ask({ type: "tree", displayId }, 58);
    check(session, generation);
    const owner = String(reply.owner ?? "");
    return { owner, complete: reply.complete === true, nodes: reply.ok && !refusedOwner(owner) ? controls(reply.elements) : [] };
  }

  async function capture(
    session: Session,
    displayId: number | null,
    generation: number,
    snapshot?: Awaited<ReturnType<typeof tree>>,
    options: { withOcr?: boolean } = {},
  ): Promise<Look> {
    const withOcr = options.withOcr !== false;
    const lookIndex = (session.looks += 1);
    const file = path.join(session.looksFolder, `look-${lookIndex}.png`);
    const ocrPath = withOcr ? path.join(session.native.folder, `ocr-${lookIndex}.png`) : null;
    const [{ nodes, owner }, reply] = await Promise.all([
      snapshot ?? tree(session, displayId, generation),
      session.native.ask(
        { type: "look", maxSide: LOOK_MAX_SIDE, path: file, ...(ocrPath ? { ocrPath } : {}), ...(displayId != null ? { displayId } : {}) },
        15_000,
      ),
    ]);
    check(session, generation);
    if (!reply.ok) {
      if (ocrPath) void rm(ocrPath, { force: true }).catch(() => undefined);
      throw nativeProblem(reply.code);
    }
    // Keep the one before it: the Scout may still compare them.
    void rm(path.join(session.looksFolder, `look-${lookIndex - 2}.png`), { force: true }).catch(() => undefined);
    // Drop any unconsumed same-frame OCR file from a superseded look.
    if (session.look?.ocrImage) {
      void rm(session.look.ocrImage.path, { force: true }).catch(() => undefined);
      session.look.ocrImage = null;
    }
    const width = Number(reply.imageWidth), height = Number(reply.imageHeight);
    const screen = { x: Number(reply.x), y: Number(reply.y), width: Number(reply.width), height: Number(reply.height) };
    const ocrW = Number(reply.ocrImageWidth), ocrH = Number(reply.ocrImageHeight);
    const ocrImage = ocrPath && Number.isFinite(ocrW) && Number.isFinite(ocrH) && ocrW > 0 && ocrH > 0
      ? { path: ocrPath, width: ocrW, height: ocrH }
      : null;
    const elements = project(nodes, screen, width, height);
    const look: Look = {
      screenshotPath: file, width, height, screen, elements, owner, displayId: Number(reply.displayId),
      texts: [], boxes: [], textsRead: false, at: Date.now(), acted: false, ocrImage,
    };
    session.look = look;
    return look;
  }

  async function readLabels(session: Session, look: Look): Promise<void> {
    let read: LocalOcrResult | null = null;
    let expectedW = look.width;
    let expectedH = look.height;
    const sameFrameOcr = look.ocrImage ?? null;
    look.ocrImage = null;
    if (sameFrameOcr) {
      try {
        if (needsNativeResolutionOcr(look)) {
          const nativeRead = await ocr(sameFrameOcr.path).catch(() => null);
          if (session.look !== look) return;
          if (nativeRead?.ok && nativeRead.imgW === sameFrameOcr.width && nativeRead.imgH === sameFrameOcr.height) {
            read = nativeRead;
            expectedW = sameFrameOcr.width;
            expectedH = sameFrameOcr.height;
          }
        }
      } finally {
        await rm(sameFrameOcr.path, { force: true }).catch(() => undefined);
      }
    } else if (needsNativeResolutionOcr(look)) {
      // Fallback for older installed native helpers that ignore `ocrPath`: request a high-res frame once.
      const ocrFile = path.join(session.native.folder, `ocr-${session.looks}.png`);
      const nativeMaxSide = Math.min(OCR_MAX_SIDE, Math.max(look.screen.width, look.screen.height));
      try {
        const ocrReply = await session.native.ask(
          { type: "look", maxSide: nativeMaxSide, path: ocrFile, displayId: look.displayId },
          15_000,
        ).catch(() => null);
        if (session.look !== look) return;
        if (
          ocrReply?.ok
          && Number(ocrReply.x) === look.screen.x
          && Number(ocrReply.y) === look.screen.y
          && Number(ocrReply.width) === look.screen.width
          && Number(ocrReply.height) === look.screen.height
        ) {
          const ocrW = Number(ocrReply.imageWidth);
          const ocrH = Number(ocrReply.imageHeight);
          if (ocrW > 0 && ocrH > 0) {
            const nativeRead = await ocr(ocrFile).catch(() => null);
            if (session.look !== look) return;
            if (nativeRead?.ok && nativeRead.imgW === ocrW && nativeRead.imgH === ocrH) {
              read = nativeRead;
              expectedW = ocrW;
              expectedH = ocrH;
            }
          }
        }
      } finally {
        await rm(ocrFile, { force: true }).catch(() => undefined);
      }
    }
    if (!read) {
      read = await ocr(look.screenshotPath).catch(() => null);
      if (session.look !== look) return;
      expectedW = look.width;
      expectedH = look.height;
    }
    if (read?.ok && read.imgW === expectedW && read.imgH === expectedH) {
      look.textsRead = true;
      look.boxes = scaleOcrBoxes(read.boxes, read.imgW, read.imgH, look.width, look.height);
    } else {
      reportUnreadTexts(session, read?.ok ? "invalid_image" : read?.reason ?? "failed");
    }
    const texts = look.boxes.slice(0, MAX_TEXTS).map(({ text, cx, cy, w, h }) => ({ text, x: cx, y: cy, width: w, height: h }));
    look.texts = mergeLabels(look.elements, texts);
  }

  async function takeLook(session: Session, displayId: number | null, generation: number): Promise<Look> {
    const look = await capture(session, displayId, generation);
    await readLabels(session, look);
    check(session, generation);
    return look;
  }

  // An exact AX hit needs no PNG, disk read, OCR or model. Never turn
  // a synthetic tree-only result into the Scout's latest screenshot.
  async function resolve(session: Session, target: CopilotTarget, generation: number, exactOnly = false, displayId?: number | null): Promise<Located | null> {
    const seen = session.look;
    if ("text" in target && (!seen || seen.acted || Date.now() - seen.at >= TEXT_LOOK_MAX_AGE_MS || displayId != null && displayId !== seen.displayId)) {
      const display = displayId ?? seen?.displayId ?? null;
      const snapshot = await tree(session, display, generation);
      const { nodes, owner, complete } = snapshot;
      const hits = nodes.filter((node) => plain(node.label) === plain(target.text));
      if (hits.length > 1 && exactOnly) return null;
      if (hits.length > 1) throw new CopilotError("copilot_invalid", "Several controls have that name. Choose a position from a fresh look.");
      if (hits.length === 1 && complete) {
        const { x, y, width, height, enabled, label } = hits[0]!;
        const labels = nodes.filter((node) => inside(node, x, y)).map((node) => node.label);
        return { point: { x, y }, size: { width, height }, seen: labels.join(" "), label, enabled, owner, scale: 1, tree: { nodes, displayId: display } };
      }
      // A partial walk or multiple visible windows cannot establish uniqueness.
      const look = await capture(session, display, generation, snapshot);
      await readLabels(session, look);
      check(session, generation);
    }
    return locate(session, target, exactOnly);
  }

  function locate(session: Session, target: CopilotTarget, exactOnly: boolean): Located | null {
    const look = session.look;
    if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
      throw new CopilotError("copilot_look_first", "Run `daex copilot look` first. Positions are pixels of the newest screenshot, and it is good for one minute.");
    }
    const scale = look.screen.width / look.width;
    const onScreen = (x: number, y: number) => ({ x: look.screen.x + x * scale, y: look.screen.y + y * look.screen.height / look.height });
    if ("text" in target) {
      const item = match(look, target.text, exactOnly);
      if (!item) {
        if (exactOnly) return null;
        throw new CopilotError("copilot_invalid", look.textsRead ? "That text is not in the newest look. Look again, or use a position." : "The texts on the screen could not be read now. Use a position from the look.");
      }
      const { x, y } = item;
      const under = look.elements.filter((el) => inside(el, x, y));
      const enabled = !under.some((el) => !el.enabled);
      const owner = under.some((el) => plain(el.label) === plain(item.text)) ? look.owner : undefined;
      const seen = look.texts.filter((other) => inside(other, x, y)).map((other) => other.text).join(" ");
      return { point: onScreen(x, y), size: { width: item.width * scale, height: item.height * look.screen.height / look.height }, seen, label: item.text, owner, enabled, scale };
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
      const { owner: _owner, boxes: _boxes, screen: _screen, at: _at, acted: _acted, ...seen } = await takeLook(session, input.displayId ?? null, generation);
      return seen;
    });
  }

  function annotate(call: CopilotCall, input: CopilotAnnotateArgs): Promise<CopilotAnnotateResult> {
    const session = sessionOf(call);
    return inTurn(session, (generation) => draw(session, input, generation));
  }

  async function draw(session: Session, input: CopilotAnnotateArgs, generation: number): Promise<CopilotAnnotateResult> {
    if (input.kind === "strokes") {
      return paintStrokes(session, input);
    }
    if (!input.target) throw new CopilotError("copilot_invalid", `A ${input.kind} needs a position or a text.`);
    const located = await resolve(session, input.target, generation);
    check(session, generation);
    return paint(session, input, located!);
  }

  function paintStrokes(session: Session, input: CopilotAnnotateArgs): CopilotAnnotateResult {
    const look = session.look;
    if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
      throw new CopilotError("copilot_look_first", "Run `daex copilot look` first. Stroke points are pixels of the newest screenshot.");
    }
    const rawStrokes = input.strokes;
    if (!rawStrokes || rawStrokes.length === 0) {
      throw new CopilotError("copilot_invalid", "strokes requires at least one polyline with 2 or more points.");
    }
    const sx = look.screen.width / look.width;
    const sy = look.screen.height / look.height;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let clipped = false;
    const screenStrokes: CopilotPoint[][] = [];
    for (const stroke of rawStrokes) {
      if (stroke.length < 2) throw new CopilotError("copilot_invalid", "Each stroke needs at least 2 points.");
      const mapped: CopilotPoint[] = [];
      for (const pt of stroke) {
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) throw new CopilotError("copilot_invalid", "Stroke points must be finite numbers.");
        const rx = look.screen.x + pt.x * sx;
        const ry = look.screen.y + pt.y * sy;
        const cx = Math.min(Math.max(rx, look.screen.x + 4), look.screen.x + look.screen.width - 4);
        const cy = Math.min(Math.max(ry, look.screen.y + 4), look.screen.y + look.screen.height - 4);
        if (Math.abs(cx - rx) > 0.5 || Math.abs(cy - ry) > 0.5) clipped = true;
        minX = Math.min(minX, cx);
        minY = Math.min(minY, cy);
        maxX = Math.max(maxX, cx);
        maxY = Math.max(maxY, cy);
        mapped.push({ x: cx, y: cy });
      }
      screenStrokes.push(mapped);
    }
    const id = input.id ?? `a${(session.drawings += 1)}`;
    const tone = input.tone ?? "cyan";
    const label = input.label?.trim() || undefined;
    const width = input.strokeWidth ?? 3.5;
    session.native.stage({ type: "strokes", id, strokes: screenStrokes, width, label, tone });
    session.activeAnnotations.add(id);
    session.telemetry?.annotation(session.mode, "strokes");
    const rect: Rect = { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
    return { id, visible: true, clipped, rect, state: clipped ? "clipped" : "visible" };
  }

  function paint(session: Session, input: CopilotAnnotateArgs, { point, size, scale }: Located): CopilotAnnotateResult {
    const tone = input.tone ?? "cyan";
    const label = input.label?.trim() || undefined;
    // A drawn ring, arrow, or strokes stays, so it has an id. A ripple and the pointer do not.
    const id = input.kind === "ring" || input.kind === "arrow" ? input.id ?? `a${(session.drawings += 1)}` : null;
    const screen = session.look?.screen;
    let result: CopilotAnnotateResult = { id, visible: true, clipped: false, rect: null, state: "transient" };
    switch (input.kind) {
      case "ring": {
        // Pass exact control bounds; native drawing owns the single 7pt inset padding (no double padding).
        const width = input.width ? input.width * scale : (size?.width ?? 64);
        const height = input.height ? input.height * scale : (size?.height ?? 36);
        const rawRect: Rect = { x: point.x - width / 2, y: point.y - height / 2, width, height };
        const bounds = clampRectToScreen(rawRect, screen);
        session.native.stage({ type: "ring", id, x: rawRect.x, y: rawRect.y, width: rawRect.width, height: rawRect.height, label, tone });
        if (id) session.activeAnnotations.add(id);
        result = { id, visible: bounds.visible, clipped: bounds.clipped, rect: bounds.rect, state: bounds.state };
        break;
      }
      case "arrow": {
        const arrowRect: Rect = { x: point.x - 12, y: point.y - 12, width: 24, height: 24 };
        const bounds = clampRectToScreen(arrowRect, screen, 0, 8);
        session.native.stage({ type: "arrow", id, x: point.x, y: point.y, label, tone });
        if (id) session.activeAnnotations.add(id);
        result = { id, visible: bounds.visible, clipped: bounds.clipped, rect: bounds.rect, state: bounds.state };
        break;
      }
      case "ripple":
        session.native.stage({ type: "ripple", x: point.x, y: point.y, tone });
        result = { id: null, visible: true, clipped: false, rect: { x: point.x - 34, y: point.y - 34, width: 68, height: 68 }, state: "transient" };
        break;
      case "cursor":
        session.native.stage({ type: "cursor", x: point.x, y: point.y, ms: 350 });
        result = { id: null, visible: true, clipped: false, rect: { x: point.x, y: point.y, width: 16, height: 24 }, state: "transient" };
        break;
    }
    session.telemetry?.annotation(session.mode, input.kind);
    return result;
  }

  function say(call: CopilotCall, label: string): Promise<CopilotAnnotateResult & { submitted: true }> {
    const session = sessionOf(call);
    if (!label.trim() || label.length > 120 || /[\p{Cc}\p{Cf}]/u.test(label)) throw new CopilotError("copilot_invalid", "Use one line of up to 120 characters.");
    return inTurn(session, async () => {
      session.native.stage({ type: "say", label, displayId: session.look?.displayId });
      const screen = session.look?.screen;
      const rect: Rect | null = screen
        ? { x: screen.x + screen.width / 2 - 140, y: Math.max(screen.y + 8, screen.y + screen.height - 113), width: 280, height: 34 }
        : null;
      return { id: null, submitted: true, visible: true, clipped: false, rect, state: "transient" };
    });
  }

  function clear(call: CopilotCall, input: { id?: string | null }): { cleared: true } {
    authorize(call, false);
    const session = machine.session;
    if (session?.chat === call.chatSessionId) {
      if (input.id) session.activeAnnotations.delete(input.id);
      else session.activeAnnotations.clear();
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
    if (reply.refused) throw nativeProblem("app_refused");
    const text = (key: string) => (typeof reply[key] === "string" ? reply[key] : "");
    const control: CopilotControl = {
      owner: text("owner"), role: text("role"), subrole: text("subrole"), label: text("label"), defaultButton: text("defaultButton"),
      secureInput: reply.secureInput === true, pid: Number(reply.pid) || undefined,
      windowId: Number(reply.windowId) || undefined,
      editable: typeof reply.editable === "boolean" ? reply.editable : undefined,
      enabled: reply.enabled !== false,
    };
    const refusal = refusedOwner(control.owner);
    if (refusal) throw new CopilotError("copilot_target_refused", refusal);
    return control;
  }

  /** Verifies that `control` still matches any explicit target context pinned on the session. */
  function verifyTargetContext(session: Session, control: CopilotControl): void {
    const ctx = session.targetContext;
    if (!ctx) return;
    if (ctx.pid != null && control.pid != null && control.pid !== ctx.pid) {
      throw new CopilotError("copilot_target_changed", `Expected target process ${ctx.app ?? ctx.pid}, but another application is focused. Focus the target app and look again.`);
    }
    if (ctx.owner && control.owner && control.owner.toLowerCase() !== ctx.owner.toLowerCase()) {
      throw new CopilotError("copilot_target_changed", `Expected target application "${ctx.app ?? ctx.owner}", but "${control.owner}" is at the target. Focus the target app and look again.`);
    }
    if (ctx.windowId != null && control.windowId != null && control.windowId !== ctx.windowId) {
      throw new CopilotError("copilot_target_changed", "The target window changed before acting. Look again before continuing.");
    }
  }

  /** The amber countdown. Returns when the step may go; throws when the person said no. */
  async function review(session: Session, label: string, point: Point | null, needsAllow: boolean, generation: number): Promise<void> {
    session.native.stage({ type: "gate_close" });
    await arm(session, "review", generation);
    const id = `r${session.epoch}`;
    const at = point ?? middleOf(session.look?.screen);
    session.native.stage({ type: "border", state: "review" });
    const choice = await new Promise<string | null>((resolve) => {
      const seconds = needsAllow ? ALLOW_SECONDS : COUNTDOWN_SECONDS;
      // The stage answers by itself. No answer is a no.
      const timer = setTimeout(() => resolve("cancel"), seconds * 1_000 + 5_000);
      session.review = { id, label, settle: (value) => {
        clearTimeout(timer);
        resolve(value);
      } };
      session.native.stage({
        // A shortcut has no screen target. Keep the review card and its timer.
        type: "countdown", id, hideTarget: point === null, x: at.x - 60, y: at.y - 22, width: 120, height: 44,
        label, detail: needsAllow ? "Your Scout waits for your explicit Allow." : "Your Scout does this next.", seconds, requireAllow: needsAllow,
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

  function reviewDecision(call: CopilotCall, input: { decision: "allow" | "cancel"; id?: string | null }): CopilotReviewDecisionResult {
    authorize(call, false);
    const session = machine.session;
    if (!session || session.chat !== call.chatSessionId || !session.review) {
      return { decided: false, id: null, decision: input.decision };
    }
    if (input.id && session.review.id !== input.id) {
      return { decided: false, id: session.review.id, decision: input.decision };
    }
    const { id, settle } = session.review;
    session.native.stage({ type: "clear", id });
    settle(input.decision);
    return { decided: true, id, decision: input.decision };
  }

  async function perform(session: Session, input: CopilotInputArgs, generation: number, resolved?: Located): Promise<boolean> {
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
    const background = session.mode === "background";
    const field = background && input.op === "type" ? session.field : undefined;
    if (background && (input.op === "press" || input.op === "scroll" || input.op === "drag" || input.button === "right" || (input.count ?? 1) !== 1 || input.modifiers?.length)) {
      throw nativeProblem("focus_required");
    }
    let dragScreenPoints: CopilotPoint[] | undefined;
    let target = resolved ?? (input.target ? await resolve(session, input.target, generation) : null);
    if (input.op === "drag") {
      const look = session.look;
      if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
        throw new CopilotError("copilot_look_first", "Run `daex copilot look` first. Drag points are pixels of the newest screenshot.");
      }
      if (!input.points || input.points.length < 2) {
        throw new CopilotError("copilot_invalid", "A drag needs at least 2 points.");
      }
      const sx = look.screen.width / look.width;
      const sy = look.screen.height / look.height;
      dragScreenPoints = input.points.map((pt) => {
        if (!(pt.x >= 0 && pt.y >= 0 && pt.x < look.width && pt.y < look.height)) {
          throw new CopilotError("copilot_invalid", `Each drag point must be inside the newest screenshot (${look.width} x ${look.height}).`);
        }
        return { x: look.screen.x + pt.x * sx, y: look.screen.y + pt.y * sy };
      });
      target = locate(session, input.points[0]!, false);
    }
    check(session, generation);
    const point = target?.point ?? field?.point ?? null;
    const control = await inspect(session, point, generation);
    verifyTargetContext(session, control);
    if (control.enabled === false || target?.enabled === false) throw new CopilotError("copilot_target_refused", "That control is disabled.");
    if (field && (field.pid !== control.pid || field.label !== control.label)) throw nativeProblem("target_changed");
    if (background && !control.pid) throw nativeProblem("focus_required");
    if (/secure/i.test(control.subrole) || control.secureInput && (input.op === "type" || input.op === "press")) throw nativeProblem("secure_field");

    const risk = riskOf(input, control, target?.seen ?? "", session.mode === "drive");
    // A model or a tree lookup must not silently retarget a different button.
    if (target?.owner && (target.owner !== control.owner || !control.label || plain(target.label ?? "") !== plain(control.label))) {
      throw nativeProblem("target_changed");
    }
    const armingAt = Date.now();
    let armed = await arm(session, "acting", generation);
    const unchanged = async () => {
      const now = await inspect(session, point, generation);
      if (!now.enabled || now.secureInput !== control.secureInput || now.subrole !== control.subrole || now.pid !== control.pid
          || now.owner !== control.owner || now.role !== control.role || now.label !== control.label || now.defaultButton !== control.defaultButton) {
        throw nativeProblem("target_changed");
      }
    };
    if (risk) {
      const idleMs = armed.idleMs + Date.now() - armed.at;
      // Never silently auto-execute typing into an unverified non-editable target without explicit Allow.
      const needsExplicitAllow = idleMs > AWAY_MS || (input.op === "type" && !isTextBox(control));
      await review(session, risk, point, needsExplicitAllow, generation);
      armed = await arm(session, "acting", generation);
      await unchanged();
    } else if (Date.now() - armingAt > 60) {
      await unchanged();
    }
    session.native.stage({ type: "border", state: "acting", ...(session.look ? { displayId: session.look.displayId } : {}) });
    if (point && session.mode === "assist" && armed.idleMs + Date.now() - armed.at < WATCHING_IDLE_MS) {
      const size = target?.size ?? { width: 44, height: 28 };
      session.native.stage({ type: "cursor", x: point.x, y: point.y, ms: PREVIEW_MS });
      // Native drawing owns the single 7pt inset padding (no double padding).
      session.native.stage({
        type: "ring", id: "next", tone: "emerald",
        x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height,
      });
      await delay(PREVIEW_MS);
      check(session, generation);
      try { await unchanged(); } finally { session.native.stage({ type: "clear", id: "next" }); }
    }
    const { op, text, key, button, count, modifiers, dx, dy } = input;
    const action = {
      op,
      ...(point ?? {}),
      ...(dragScreenPoints ? { points: dragScreenPoints } : {}),
      text,
      key,
      button,
      count,
      modifiers,
      dx,
      dy,
      pid: control.pid,
      windowId: control.windowId ?? session.targetContext?.windowId,
      ...(op === "type" ? { requireEditable: isTextBox(control) } : {}),
    };
    await dispatch(session, background ? { ...action, op: "background", action: op, label: control.label } : action, armed.epoch, generation, text?.length);
    if (background && op === "click") {
      session.field = point && control.pid && /TextField|TextArea|ComboBox/i.test(control.role) ? { point, pid: control.pid, label: control.label } : undefined;
    }
    return risk != null;
  }

  async function dispatch(session: Session, command: Record<string, unknown>, epoch: number, generation: number, length = 0): Promise<Record<string, unknown> | null> {
    check(session, generation);
    session.native.stage({ type: "gate", epoch });
    const reply = await session.native.ask({ ...command, type: "act", epoch }, command.op === "background" ? 5_000 : ACT_TIMEOUT_MS + length * ACT_TIMEOUT_PER_CHARACTER_MS);
    if (session.look) session.look.acted = true;
    if (session.mode === "assist" && session.generation === generation && machine.session === session) relaxLater(session, epoch, generation);
    // The stage can read the stop before the brake's own line arrives.
    if (reply.code === "human_hold_active" && session.generation === generation && machine.session === session) onHumanTakeover(session, "latch", null);
    check(session, generation);
    if (reply.code === "timeout") {
      // The helper may still type. This epoch's gate never opens again, so a second try cannot mix with it.
      session.native.stage({ type: "gate_close" });
      session.armed = null;
      if (command.op === "background" || command.op === "window") end(session, "native_lost");
      throw new CopilotError("copilot_native_failed", "The step took too long, so DAEX stopped it. A part of it may be done: look before you try again.");
    }
    if (!reply.ok) {
      if (reply.code === "app_missing" && command.op === "window") return null;
      if (reply.code === "app_ambiguous") {
        const candidates = Array.isArray(reply.candidates)
          ? reply.candidates.map((item) => {
              if (typeof item === "string") return item;
              if (item && typeof item === "object") {
                const rec = item as Record<string, unknown>;
                const name = typeof rec.name === "string" ? rec.name : "";
                const bundleId = typeof rec.bundleId === "string" ? rec.bundleId : "";
                return bundleId ? `${name} (${bundleId})` : name;
              }
              return "";
            }).filter(Boolean)
          : [];
        const detail = candidates.length
          ? `Multiple matching applications found: ${candidates.join(", ")}. Specify the exact application name or bundle ID.`
          : "Multiple matching applications were found. Specify the exact application name or bundle ID.";
        throw new CopilotError("copilot_app_ambiguous", detail);
      }
      throw nativeProblem(reply.code);
    }
    session.steps += 1;
    return reply;
  }

  async function windowStep(session: Session, { op, app, placement }: CopilotWindowArgs, generation: number) {
    if (session.mode === "teach") throw new CopilotError("copilot_teach_no_input", "Teaching only draws.");
    if (session.mode === "background") throw nativeProblem("focus_required");
    if (session.relax) clearTimeout(session.relax);
    const name = app.trim().normalize("NFKC");
    const urlTarget = extractUrlTarget(name);
    if (urlTarget) {
      throw new CopilotError(
        "copilot_invalid",
        `"${name}" is a web URL or site, not a desktop application. Use \`daex browser open ${urlTarget}\` for websites, or open a browser app by name (such as "Safari" or "Google Chrome") first.`,
      );
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+&'()-]{0,79}$/u.test(name) || name.includes("..")) {
      throw new CopilotError("copilot_invalid", "Use an installed application name without a path or arguments.");
    }
    const refusal = refusedOwner(name);
    if (refusal) throw new CopilotError("copilot_target_refused", refusal);
    const armed = await arm(session, "acting", generation);
    if (session.mode === "assist") {
      session.native.stage({ type: "say", label: [op, name, placement].filter(Boolean).join(" "), displayId: session.look?.displayId });
      await delay(PREVIEW_MS);
      check(session, generation);
    }
    const reply = await dispatch(session, { op: "window", action: op, app: name, placement }, armed.epoch, generation);
    if (!reply) return null;
    const pid = typeof reply.pid === "number" && Number.isFinite(reply.pid) ? reply.pid : undefined;
    const owner = typeof reply.owner === "string" && reply.owner ? reply.owner : undefined;
    const windowId = typeof reply.windowId === "number" && Number.isFinite(reply.windowId) ? reply.windowId : undefined;
    const resolvedApp = typeof reply.app === "string" && reply.app ? reply.app : name;
    // Update target context when switching/opening apps, preserving any profile/account metadata.
    session.targetContext = mergeTargetContext(
      session.targetContext ? { profile: session.targetContext.profile, account: session.targetContext.account } : null,
      { app: resolvedApp, ...(owner ? { owner } : {}), ...(pid ? { pid } : {}), ...(windowId ? { windowId } : {}) },
    );
    return { submitted: true, op, app: resolvedApp, placement, targetContext: session.targetContext, next: "Check the window with a fresh look. The OS may still be applying the request." };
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

  // Verify a direct goal using the same evidence that located the target.
  // Never repeat an unconfirmed click or count a provider timeout as a change.
  async function directClick(session: Session, target: CopilotTarget, hit: Located, generation: number): Promise<ReflexResult & { detail?: string }> {
    const snapshot = hit.tree;
    const look = snapshot ? null : session.look;
    const before = look ? digest(await readFile(look.screenshotPath)) : JSON.stringify(snapshot?.nodes);
    await perform(session, { op: "click", target }, generation, hit);
    for (const waitMs of [20, 80, 250, 600]) {
      await delay(waitMs);
      check(session, generation);
      if (snapshot) {
        const after = await tree(session, snapshot.displayId, generation);
        if (!after.complete || !after.owner || refusedOwner(after.owner)) continue;
        if (after.owner === hit.owner && JSON.stringify(after.nodes) === before) continue;
      } else if (look) {
        const after = await capture(session, look.displayId, generation, undefined, { withOcr: false });
        // This verification frame has no OCR. Don't reuse it as a fresh look.
        after.acted = true;
        const bytes = await readFile(after.screenshotPath);
        check(session, generation);
        if (digest(bytes) === before) continue;
      } else break;
      return { status: "done", steps: 1, tier: "local" };
    }
    return { status: "escalate", reason: "unconfirmed", steps: 1, tier: "local",
      detail: "The click was sent once. No change was detected. Check the result before repeating it." };
  }

  /** Reflex picks each click from a local reading of the screen. Every click takes the same path as any other. */
  function runGoal(call: CopilotCall, args: { goal: string; maxSteps: number; displayId?: number | null }, services: CopilotGoalServices): Promise<ReflexResult & { detail?: string }> {
    const session = sessionOf(call);
    const goal = args.goal.trim();
    const direct = /^(?:please )?(click|tap|highlight|ring)\s+(.+)$/i.exec(goal);
    const drawOnly = direct && /^(highlight|ring)$/i.test(direct[1]!);
    if (!drawOnly && session.mode === "teach") throw new CopilotError("copilot_teach_no_input", "Teaching only draws. Start again with `--mode assist` or `--mode drive` to act.");
    return inTurn<ReflexResult & { detail?: string }>(session, async (generation) => {
      const app = /^(?:please )?(open|switch to|focus)\s+(.+)$/i.exec(goal);
      const unquote = (name: string) => name.replace(/^["“](.+)["”]$/, "$1");
      if (app) {
        const rawTarget = unquote(app[2]!.trim());
        const urlWithBrowser = /^(\S+)\s+in\s+(.+)$/i.exec(rawTarget);
        const directUrl = extractUrlTarget(urlWithBrowser ? urlWithBrowser[1]! : rawTarget);
        if (directUrl) {
          throw new CopilotError(
            "copilot_invalid",
            `"${urlWithBrowser ? urlWithBrowser[1] : rawTarget}" is a web URL or site, not a desktop application. Use \`daex browser open ${directUrl}\` for websites, or open the browser app by name first.`,
          );
        }
        if (!/\b(?:the|menu|tab|and|then|in|from)\b|->|→/i.test(app[2]!)) {
          const opened = await windowStep(session, { op: plain(app[1]!) === "open" ? "open" : "focus", app: rawTarget }, generation);
          // Only a definite miss may name an in-app control. Never retry an
          // attempted launch, refusal, takeover or an inconclusive activation.
          if (opened) return { status: "done", steps: 1, tier: "local" };
        }
      }
      let initial: Look | null = null;
      if (direct && !/->|→/.test(goal)) {
        const target = { text: unquote(direct[2]!) };
        const hit = await resolve(session, target, generation, true, args.displayId);
        check(session, generation);
        if (!hit && session.look && !session.look.acted && Date.now() - session.look.at < TEXT_LOOK_MAX_AGE_MS) initial = session.look;
        if (hit && drawOnly) {
          paint(session, { kind: "ring", target }, hit);
          return { status: "done", steps: 1, tier: "local" };
        }
        if (hit && hit.enabled === false) throw new CopilotError("copilot_target_refused", "That control is disabled.");
        if (hit && !soundsRisky(hit.seen)) {
          return directClick(session, target, hit, generation);
        }
      }
      if (drawOnly) return { status: "escalate", reason: "uncertain", steps: 0, detail: "No unique label to highlight. Look again and ring the position." };
      let frame = { look: null as Look | null, bytes: Buffer.alloc(0), labels: Promise.resolve() };
      /** The frame that proved the last click is also the next step's picture. */
      let current = false;
      let refusal: unknown;
      const see = async () => {
        try {
          const seen = initial ?? await capture(session, args.displayId ?? frame.look?.displayId ?? null, generation);
          // Jev can choose from the tree while OCR runs. The risk check
          // still waits for every overlapping label before dispatch.
          const labels = initial ? Promise.resolve() : readLabels(session, seen);
          initial = null;
          const bytes = await readFile(seen.screenshotPath);
          check(session, generation);
          return { look: seen, bytes, labels };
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
          return { revision: revision(), elements: reflexElements(frame.look!.elements) };
        },
        async captureFrame(wanted) {
          return frame.look && wanted === revision() ? { bytes: frame.bytes, width: frame.look.width, height: frame.look.height } : null;
        },
        async act(action, wanted) {
          await frame.labels;
          if (!frame.look || wanted !== revision() || frame.look !== session.look || frame.look.acted) return "blocked";
          const el = "ref" in action ? frame.look.elements[Number(action.ref)] : undefined;
          if ("ref" in action && !el?.enabled) return "blocked";
          const target = "point" in action ? action.point : { x: el!.x, y: el!.y };
          const before = digest(frame.bytes);
          try {
            const hit = locate(session, target, false)!;
            await perform(session, { op: "click", target }, generation, { ...hit, label: el?.label, owner: el ? frame.look.owner : undefined });
          } catch (error) {
            refusal = error;
            return "blocked";
          }
          // "Observed" means only that the picture changed. Reflex reads the new one before it goes on.
          for (const waitMs of [60, 250, 600, 800]) {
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
        surface: "own_screen", scopeKey: "own_screen", goal: args.goal, maxSteps: args.maxSteps, driver, ...services,
        perception: {
          ...reflexPerception,
          async ocr({ width, height }) {
            await frame.labels;
            return (frame.look?.boxes ?? []).map(({ text, confidence, cx, cy, w, h }) => ({
              text, confidence: confidence ?? 0, cx, cy,
              bounds: { x: (cx - w / 2) / width, y: (cy - h / 2) / height, width: w / width, height: h / height },
            }));
          },
        },
      });
      await frame.labels;
      check(session, generation);
      if (refusal) throw refusal;
      if (result.status === "blocked_safety") return { ...result, detail: "Screen control blocked this step for safety. Check the requested control with the person." };
      if (result.status !== "escalate") return result;
      const detail = {
        invalid_input: "Check the goal, path and step limit.",
        step_limit: "Reached the step limit. Look at the current screen before continuing.",
        driver_failed: "Could not read or act on the screen. Check screen permissions and look again.",
        unconfirmed: "The screen did not change after the click. Check the result before repeating it.",
        uncertain: "No confident next step from " + (frame.look?.elements.length ?? 0) + " controls and "
          + (frame.look?.textsRead ? frame.look.boxes.length + " OCR labels" : "unavailable OCR")
          + (!services.jev && !services.modelFallback ? ". No decision model is available" : "")
          + ". Look again and specify a unique label, or use focus to bring the app forward.",
      };
      return { ...result, detail: detail[result.reason] };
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
    say,
    window(call: CopilotCall, args: CopilotWindowArgs) {
      const session = sessionOf(call);
      return inTurn(session, async (generation) => {
        const result = await windowStep(session, args, generation);
        if (!result) throw nativeProblem("app_missing");
        return result;
      });
    },
    clear,
    input,
    reviewDecision,
    do: runGoal,

    stop(call: CopilotCall, options: { person?: boolean } = {}): CopilotStatus {
      const session = machine.session;
      if (session && (options.person || session.chat === call.chatSessionId)) end(session, "stopped");
      if (call.chatSessionId && (options.person || !session || session.chat === call.chatSessionId)) {
        releaseHandedHold(call.chatSessionId);
      }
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
      releaseHandedHold(chat);
      const session = machine.session;
      if (session?.chat !== chat) return;
      if (session.mode === "teach") keepLesson(session, true);
      else end(session, "turn_ended");
    },

    noteChatClosed(chat: string): void {
      releaseHandedHold(chat);
      machine.turns.delete(chat);
      if (machine.starting?.chat === chat) machine.starting.over = true;
      if (machine.session?.chat === chat) end(machine.session, "chat_closed");
    },

    dispose(): void {
      stopListening?.();
      for (const session of [...own]) end(session, "stopped");
      for (const timer of lookExpiryTimers) clearTimeout(timer);
      lookExpiryTimers.clear();
      for (const chat of [...machine.handed.keys()]) releaseHandedHold(chat);
    },
  };
}

function middleOf(screen: Rect | undefined): Point {
  return screen ? { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2 } : { x: 400, y: 300 };
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64");
}

