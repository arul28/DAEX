import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { captureProblem } from "../../../../shared/sentry/capture";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { ReflexResult, ReflexSurfaceDriver } from "../../../../shared/types/cuaReflex";
import type { LocalOcrResult, OcrBox } from "../../../../shared/types/cuaPerception";
import {
  SCREEN_CONTROL_BRAKE_CAUSES,
  type ScreenControlAnnotateArgs,
  type ScreenControlAnnotateResult,
  type ScreenControlBatchResult,
  type ScreenControlBatchStep,
  type ScreenControlBatchStepResult,
  type ScreenControlBrakeCause,
  type ScreenControlBrowserTab,
  type ScreenControlBrowserWindowTabs,
  type ScreenControlCapabilities,
  type ScreenControlDesktopWindow,
  type ScreenControlDisplayBounds,
  type ScreenControlEndReason,
  type ScreenControlInputArgs,
  type ScreenControlInputResult,
  type ScreenControlLook,
  type ScreenControlLookScope,
  type ScreenControlSessionMode,
  type ScreenControlModeCapability,
  type ScreenControlPoint,
  type ScreenControlRect,
  type ScreenControlReviewDecisionResult,
  type ScreenControlTargetContext,
  type ScreenControlWindowArgs,
  type ScreenControlWindowRegion,
  type ScreenControlWindowResult,
  type ScreenControlStatus,
  type ScreenControlTarget,
} from "../../../../shared/types/cuaScreenControl";
import type { ToolHold, ToolHoldEnded } from "../../../../shared/types/toolHolds";
import { runReflexGoal, type ReflexGoal } from "../reflex";
import { reflexPerception } from "../reflex/perception";
import { localPerceptionService } from "../perception";
import { authorizeLocalScoutScreenControl } from "./authorizeLocalScoutScreenControl";
import { ScreenControlError, personTookOver } from "./screenControlErrors";
import { startScreenControlNative, type ScreenControlNative, type ScreenControlNativeEvent, type StartScreenControlNative } from "./screenControlNative";
import { controls, inside, match, mergeLabels, plain, project, reflexElements, type Located, type Point, type Rect } from "./screenControlTargets";
import {
  hardRefusalForStep,
  hardRefusalForWindowOp,
  isDaexOwner,
  isTextBox,
  refusedOwner,
  riskOf,
  soundsRisky,
  type ScreenControlControl,
} from "./screenControlRisk";
import type { ScreenControlTelemetry } from "./screenControlTelemetry";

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
const LOOKS_ROOT_DIR_NAME = "daex-screen-control-looks";
/** How long session look PNGs survive after capture so `proof attach` still works after `screen-control stop`. */
const LOOK_RETENTION_MS = 30 * 60_000;
const LOOK_MAX_RETAINED_SESSIONS = 20;
const MAX_TEXTS = 200;
/** A text is looked up in a picture at most this old. */
const TEXT_LOOK_MAX_AGE_MS = 2_000;
/** While the person works too, the brake lets go of the mouse again when no step follows. */
const ASSIST_RELAX_MS = 2_500;
/** Drawings of a lesson stay this long after the turn, so the person can follow them. */
const LESSON_AFTER_TURN_MS = 10 * 60_000;

type Look = ScreenControlLook & {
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
  mode: ScreenControlSessionMode;
  native: ScreenControlNative;
  /** Surviving private folder for look PNGs so proof attach still works after `screen-control stop`. */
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
  targetContext: ScreenControlTargetContext | null;
  targetContextPinned: boolean;
  windowIds: number[];
  steps: number;
  arming: { epoch: number; settle: (event: ScreenControlNativeEvent | null) => void } | null;
  review: { id: string; label: string; settle: (choice: string | null) => void } | null;
  lesson: ReturnType<typeof setTimeout> | null;
  relax: ReturnType<typeof setTimeout> | null;
  /** One step at a time. */
  tail: Promise<unknown>;
  /** The runtime of the Scout's chat. */
  telemetry: ScreenControlTelemetry | null;
};

type Holds = {
  takeOver(input: { chatSessionId: string; kind: "screen"; laneId: null; quiet?: boolean }): ToolHold;
  handBack(input: { chatSessionId: string; kind: "screen"; holdId: string }): ToolHoldEnded | null;
  list(input: { chatSessionId: string }): ToolHold[];
};

export type ScreenControlServiceDeps = {
  holds: Holds;
  /** The brain's own answer to "is this a Scout's chat?". */
  isScout(sessionId: string): boolean;
  /** Which desktop sent the chat its last message. */
  inputOrigin(sessionId: string, options?: { maxAgeMs?: number }): SessionInputOrigin | null;
  /** Each message as it arrives; `null` when nobody knows its sender. Returns the way to stop. */
  onPersonMessage?(listener: (sessionId: string, origin: SessionInputOrigin | null) => void): () => void;
  cloud: boolean;
  telemetry?: ScreenControlTelemetry | null;
  platform?: NodeJS.Platform;
  startNative?: StartScreenControlNative;
  ocr?: (file: string) => Promise<LocalOcrResult>;
  /** Lab/prototype toggle: bypass amber countdown UI cards while ALWAYS keeping target-window binding, password, and brake guards. */
  skipReview?: boolean;
  /** Optional deterministic testing barrier hook (zero overhead when omitted). */
  onBarrier?: (phase: string, data?: Record<string, unknown>) => Promise<void> | void;
};

export type ScreenControlCall = { chatSessionId: string | null; /** The RPC server saw the call come from another computer. */ remote?: boolean };
export type ScreenControlGoalServices = Pick<ReflexGoal, "jev" | "modelFallback">;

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
 * Shared voice-to-screen-control invalidation hook: cancels any pending review and
 * interrupts queued/in-flight screen control steps for `chatSessionId` before
 * they can dispatch against stale spoken intent.
 */
export function invalidateActiveScreenControlForChat(chatSessionId: string): boolean {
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

const MODE_CAPABILITIES: Record<ScreenControlSessionMode, ScreenControlModeCapability> = {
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

function capabilitiesOf(platform: NodeJS.Platform, mode: ScreenControlSessionMode | null): ScreenControlCapabilities {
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

function mergeTargetContext(prev: ScreenControlTargetContext | null, patch?: ScreenControlTargetContext | null): ScreenControlTargetContext | null {
  if (!patch) return prev;
  const merged: ScreenControlTargetContext = { ...(prev ?? {}) };
  if (patch.app !== undefined) merged.app = patch.app;
  if (patch.owner !== undefined) merged.owner = patch.owner;
  if (patch.pid !== undefined) merged.pid = patch.pid;
  if (patch.windowId !== undefined) merged.windowId = patch.windowId;
  if (patch.profile !== undefined) merged.profile = patch.profile;
  if (patch.account !== undefined) merged.account = patch.account;
  return Object.keys(merged).length > 0 ? merged : null;
}

export type ScreenControlService = ReturnType<typeof createScreenControlService>;

export function createScreenControlService(deps: ScreenControlServiceDeps) {
  const platform = deps.platform ?? process.platform;
  const startNative = deps.startNative ?? startScreenControlNative;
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

  function authorize(call: ScreenControlCall, starting: boolean): string {
    const chat = call.chatSessionId;
    const origin = chat ? deps.inputOrigin(chat, starting ? { maxAgeMs: FRESH_MESSAGE_MS } : undefined) : null;
    authorizeLocalScoutScreenControl({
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
  function authorizeStep(call: ScreenControlCall, starting: boolean): string {
    const chat = authorize(call, starting);
    if (heldByPerson(chat)) throw personTookOver();
    if (!machine.turns.has(chat)) throw new ScreenControlError("screen_control_not_started", "Screen control works only during the Scout's turn.");
    return chat;
  }

  const heldByPerson = (chat: string) => deps.holds.list({ chatSessionId: chat }).some((hold) => hold.kind === "screen" && hold.chatSessionId === chat);

  function sessionOf(call: ScreenControlCall): Session {
    const chat = authorizeStep(call, false);
    const session = machine.session;
    if (session?.chat !== chat) throw new ScreenControlError("screen_control_not_started", "Start it first: `daex screen-control start --mode teach|assist|drive|background`.");
    return session;
  }

  /** Throws when the person took over, or the session ended, since `generation`. */
  function check(session: Session, generation: number): void {
    if (session.generation === generation && machine.session === session) return;
    if (heldByPerson(session.chat)) throw personTookOver();
    if (machine.session === session && session.mode === "teach") throw nativeProblem("target_changed");
    authorize({ chatSessionId: session.chat }, false);
    throw new ScreenControlError("screen_control_not_started", "Screen control session ended.");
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

  function onHumanTakeover(session: Session, cause: ScreenControlBrakeCause, latencyUs: number | null): void {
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

  function onNativeEvent(session: Session, event: ScreenControlNativeEvent): void {
    switch (event.type) {
      case "human_takeover": {
        // The brake and the stage both tell it, and the first one counts. A stop that
        // crosses the next `arm` on the pipe names the epoch before it, and is still a stop.
        if (typeof event.epoch !== "number" || event.epoch <= session.stopped) return;
        const cause = SCREEN_CONTROL_BRAKE_CAUSES.find((known) => known === event.cause) ?? "latch";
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
    const event = await new Promise<ScreenControlNativeEvent | null>((resolve) => {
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
        throw new ScreenControlError("screen_control_person_active", "The person is using the mouse or the keyboard, so nothing was done. Wait for them, or ask them to let go.");
      }
      end(session, "native_lost");
      throw new ScreenControlError("screen_control_native_failed", "The hand brake did not answer, so screen control stopped.");
    }
    const armed = { epoch, idleMs: typeof event.idleMs === "number" ? event.idleMs : 0, at: Date.now() };
    if (policy === "acting") session.armed = armed;
    return armed;
  }

  // ── Session ──────────────────────────────────────────────────────────────

  function end(session: Session, reason: ScreenControlEndReason): void {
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

  async function start(call: ScreenControlCall, input: { mode: ScreenControlSessionMode; targetContext?: ScreenControlTargetContext | null }): Promise<ScreenControlStatus> {
    const chat = authorizeStep(call, true);
    const current = machine.session;
    if (current && current.chat !== chat || machine.starting) {
      throw new ScreenControlError("screen_control_busy", "Another Scout uses screen control on this computer now.");
    }
    if (current) {
      return inTurn(current, async (generation) => {
        current.mode = input.mode;
        current.field = undefined;
        current.targetContext = mergeTargetContext(current.targetContext, input.targetContext);
        if (input.targetContext) current.targetContextPinned = true;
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
          ? new ScreenControlError("screen_control_not_started", "The turn ended while screen control started.")
          : new ScreenControlError("screen_control_native_failed", "The screen control helper ended while it started.");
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
        targetContextPinned: Boolean(input.targetContext),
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

  function status(call: ScreenControlCall): ScreenControlStatus {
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
      ...(session?.native.stagePath ? { helperPath: session.native.stagePath } : {}),
      ...(session?.native.stageSha256 ? { helperSha256: session.native.stageSha256 } : {}),
    };
  }

  // ── Looking and pointing ─────────────────────────────────────────────────

  const NATIVE_PROBLEMS: Record<string, () => ScreenControlError> = {
    screen_recording_required: () => new ScreenControlError("screen_control_permission_needed", "macOS does not let DAEX see the screen. Ask the person to turn on DAEX in System Settings > Privacy & Security > Screen & System Audio Recording, then start again."),
    accessibility_required: () => new ScreenControlError("screen_control_permission_needed", "macOS does not let DAEX click or type. Ask the person to turn on DAEX in System Settings > Privacy & Security > Accessibility, then try again."),
    windows_update_required: () => new ScreenControlError("screen_control_unsupported_platform", "Screen control needs Windows 10 version 2004 or later, because older versions show its drawings in screenshots."),
    app_refused: () => new ScreenControlError("screen_control_target_refused", "Password managers, security prompts, and screen-control overlays are reserved for the person."),
    app_missing: () => new ScreenControlError("screen_control_invalid", "No matching application or window. Use the exact installed app name."),
    app_ambiguous: () => new ScreenControlError("screen_control_app_ambiguous", "Multiple matching applications were found. Specify the exact application name or bundle ID."),
    focus_required: () => new ScreenControlError("screen_control_target_refused", "This control requires foreground input. Ask the person before switching to assist or drive. Check the screen before trying again."),
    focus_mismatch: () => new ScreenControlError("screen_control_target_changed", "The focused application or window changed before input was sent. Focus the target window and look again."),
    focus_not_editable: () => new ScreenControlError("screen_control_target_refused", "The focused responder is not an editable text control. Click the target field first and look again."),
    target_changed: () => new ScreenControlError("screen_control_target_changed", "The target changed. Look again before acting."),
    activation_denied: () => new ScreenControlError("screen_control_target_refused", "Windows did not allow activation. Ask the person to bring the app forward."),
    window_failed: () => new ScreenControlError("screen_control_native_failed", "The window operation did not finish. The app may have launched, the window may have partly moved, or a save dialog may be waiting. Look again before continuing."),
    window_missing: () => new ScreenControlError("screen_control_target_changed", "That window is not open any more (or belongs to another app). Look again and use a windowId from look.windows."),
    invalid_command: () => new ScreenControlError("screen_control_invalid", "The screen control helper refused that request as malformed."),
    secure_field: () => new ScreenControlError("screen_control_target_refused", "This is a password field. Only the person uses it: ask them."),
    input_blocked: () => new ScreenControlError("screen_control_target_refused", "Windows did not accept the input. The app probably runs as administrator: ask the person to do this step."),
    off_screen: () => new ScreenControlError("screen_control_invalid", "That point is not on a screen."),
    unknown_key: () => new ScreenControlError("screen_control_invalid", "Unknown key. Use a letter, a digit or a name such as return, tab, escape, up or f5."),
    no_display: () => new ScreenControlError("screen_control_invalid", "There is no such display."),
  };

  function nativeProblem(code: string | undefined, reply?: Record<string, unknown> | null): ScreenControlError {
    const base = NATIVE_PROBLEMS[code ?? ""]?.() ?? new ScreenControlError("screen_control_native_failed", `The screen control helper could not do it (${code ?? "unknown"}).`);
    if (!reply) return base;
    const diag: string[] = [];
    if (typeof reply.reason === "string" && reply.reason) diag.push(`reason=${reply.reason}`);
    if (typeof reply.frontApp === "string" && reply.frontApp) diag.push(`frontApp=${reply.frontApp}`);
    if (typeof reply.frontWid === "number") diag.push(`frontWid=${reply.frontWid}`);
    if (typeof reply.targetWid === "number") diag.push(`targetWid=${reply.targetWid}`);
    if (typeof reply.hitOwner === "string" && reply.hitOwner) diag.push(`hitOwner=${reply.hitOwner}`);
    if (typeof reply.hitWindowId === "number") diag.push(`hitWid=${reply.hitWindowId}`);
    if (diag.length === 0) return base;
    return new ScreenControlError(base.code, `${base.message} [${diag.join(" ")}]`);
  }

  /** The Scout hears it from `textsRead`; DAEX hears it once a session. Never the picture or a text. */
  function reportUnreadTexts(session: Session, reason: string): void {
    if (session.unreadReported) return;
    session.unreadReported = true;
    captureProblem("cua.screenControl: the texts of a look were not read", {
      level: "warning", fingerprint: ["cua", "screen_control", "ocr", reason], tags: { reason },
    });
  }

  // Independent queue and deadline: a hung AX/UIA provider must never
  // delay capture, inspection or a takeover. Runs in parallel with look capture.
  async function tree(
    session: Session,
    displayId: number | null,
    generation: number,
    options?: { deadlineMs?: number; pid?: number; windowId?: number },
  ) {
    const deadlineMs = options?.deadlineMs ?? 220;
    const t0 = Date.now();
    const reply = await session.native.ask({
      type: "tree",
      displayId,
      deadlineMs,
      ...(options?.pid ? { pid: options.pid } : {}),
      ...(options?.windowId ? { windowId: options.windowId } : {}),
    }, deadlineMs + 60);
    check(session, generation);
    const owner = String(reply.owner ?? "");
    return {
      owner,
      pid: typeof reply.pid === "number" ? reply.pid : undefined,
      windowId: typeof reply.windowId === "number" ? reply.windowId : undefined,
      complete: reply.complete === true,
      elapsedMs: Date.now() - t0,
      nodes: reply.ok && !refusedOwner(owner) ? controls(reply.elements) : [],
    };
  }

  async function capture(
    session: Session,
    displayId: number | null,
    generation: number,
    snapshot?: Awaited<ReturnType<typeof tree>>,
    scopeOrOptions: ScreenControlLookScope | { scope?: ScreenControlLookScope; windowId?: number; withOcr?: boolean } = "auto",
    windowIdArg?: number,
  ): Promise<Look> {
    const tTotal = Date.now();
    const scope: ScreenControlLookScope = typeof scopeOrOptions === "string" ? scopeOrOptions : (scopeOrOptions.scope ?? "auto");
    const windowId = typeof scopeOrOptions === "string" ? windowIdArg : (scopeOrOptions.windowId ?? windowIdArg);
    const withOcr = typeof scopeOrOptions === "string" ? true : (scopeOrOptions.withOcr !== false);
    const lookIndex = (session.looks += 1);
    const file = path.join(session.looksFolder, `look-${lookIndex}.png`);
    const ocrPath = withOcr ? path.join(session.native.folder, `ocr-${lookIndex}.png`) : null;
    // Only pin capture/tree to targetContext.pid in background mode (or when explicitly scoped);
    // in foreground drive/assist/teach, ALWAYS look at the actual frontmost visible window so newly opened apps/windows are immediately seen!
    const pid = session.mode === "background" ? session.targetContext?.pid : undefined;
    const tCap = Date.now();
    const [treeSnap, reply] = await Promise.all([
      snapshot ?? tree(session, displayId, generation, { deadlineMs: 220, pid, windowId }),
      session.native.ask({
        type: "look",
        maxSide: LOOK_MAX_SIDE,
        path: file,
        ...(ocrPath ? { ocrPath } : {}),
        // An exact window is captured on its own unless the caller asked for the whole display.
        scope: windowId && scope === "auto" ? "window" : scope,
        ...(displayId != null ? { displayId } : {}),
        ...(pid ? { pid } : {}),
        ...(windowId ? { windowId } : {}),
      }, 15_000),
    ]);
    const captureMs = Date.now() - tCap;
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
    const elements = project(treeSnap.nodes, screen, width, height);
    const owner = (typeof reply.owner === "string" && reply.owner) ? reply.owner : treeSnap.owner;
    const windows = desktopWindows(reply.windows);
    const display = rectOf(reply.display);
    const look: Look = {
      screenshotPath: file,
      width,
      height,
      screen,
      frameRect: screen,
      scope: reply.scope === "window" ? "window" : "display",
      ...(typeof reply.windowId === "number" ? { windowId: reply.windowId } : treeSnap.windowId ? { windowId: treeSnap.windowId } : {}),
      ...(typeof reply.pid === "number" && reply.pid > 0 ? { pid: reply.pid } : treeSnap.pid ? { pid: treeSnap.pid } : {}),
      ...(typeof reply.windowTitle === "string" && reply.windowTitle ? { windowTitle: reply.windowTitle } : {}),
      ...(display ? { display } : {}),
      ...(windows ? { windows } : {}),
      elements,
      owner,
      displayId: Number(reply.displayId),
      texts: [],
      boxes: [],
      textsRead: false,
      at: Date.now(),
      acted: false,
      ocrImage,
      timingMs: { captureMs, treeMs: treeSnap.elapsedMs ?? 0, ocrMs: 0, totalMs: Date.now() - tTotal },
    };
    session.look = look;
    // In foreground modes, reconcile non-pinned targetContext against live visible windows so a quit,
    // relaunched (new PID), or user-switched app never stays stuck on a stale dead PID across turns.
    if (session.mode !== "background" && !session.targetContextPinned && windows && windows.length > 0 && session.targetContext) {
      const ctx = session.targetContext;
      const keep = ctx.profile || ctx.account ? { profile: ctx.profile, account: ctx.account } : null;
      const frontWin = windows.find((w) => w.focused) ?? windows[0];
      const ctxAlive = windows.some((w) =>
        (ctx.pid == null || w.pid === ctx.pid)
        && (ctx.windowId == null || w.windowId === ctx.windowId)
        && (!ctx.owner || w.owner.toLowerCase() === ctx.owner.toLowerCase()),
      );
      if (look.scope === "display" && frontWin) {
        session.targetContext = mergeTargetContext(keep, {
          ...(frontWin.app ? { app: frontWin.app } : {}),
          ...(frontWin.owner ? { owner: frontWin.owner } : {}),
          ...(frontWin.pid > 0 ? { pid: frontWin.pid } : {}),
          ...(frontWin.windowId > 0 ? { windowId: frontWin.windowId } : {}),
        });
      } else if (!ctxAlive) {
        session.targetContext = keep ? mergeTargetContext(keep, {}) : null;
      }
    }
    return look;
  }

  async function readLabels(session: Session, look: Look): Promise<void> {
    const tOcr = Date.now();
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
    const ocrMs = Date.now() - tOcr;
    if (look.timingMs) {
      look.timingMs.ocrMs = ocrMs;
      look.timingMs.totalMs += ocrMs;
    }
    const texts = look.boxes.slice(0, MAX_TEXTS).map(({ text, cx, cy, w, h }) => ({ text, x: cx, y: cy, width: w, height: h }));
    look.texts = mergeLabels(look.elements, texts);
  }

  async function readBrowserTabs(session: Session, look: Look, generation: number): Promise<void> {
    if (platform !== "darwin" || !look.windows?.length) return;
    const hasSafari = look.windows.some((w) => /^safari$/i.test(w.app) || w.owner === "com.apple.Safari");
    const chromiumApps = [
      ...new Set(
        look.windows
          .map((w) => w.app)
          .filter((a) => /^(?:Google Chrome|Brave Browser|Microsoft Edge)$/i.test(a)),
      ),
    ];
    if (!hasSafari && chromiumApps.length === 0) return;

    const results: ScreenControlBrowserWindowTabs[] = [];
    const parseLines = (appName: string, raw: string) => {
      const byWin = new Map<number, ScreenControlBrowserTab[]>();
      for (const rec of raw.split("\u001e")) {
        if (!rec) continue;
        const parts = rec.split("\u001f");
        if (parts.length < 5) continue;
        const wid = Number(parts[0]);
        const idx = Number(parts[1]);
        const active = parts[2] === "1";
        const title = (parts[3] ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
        const url = (parts[4] ?? "").replace(/\s+/g, "").trim().slice(0, 200);
        if (!Number.isInteger(wid) || wid <= 0 || !Number.isInteger(idx) || idx <= 0) continue;
        let list = byWin.get(wid);
        if (!list) {
          list = [];
          byWin.set(wid, list);
        }
        if (list.length < 41) list.push({ index: idx, title, url, active });
      }
      const appWins = !/^safari$/i.test(appName)
        ? (look.windows ?? []).filter((w) => w.app.toLowerCase() === appName.toLowerCase())
        : [];
      const claimedWids = new Set<number>();
      for (const [rawWid, tabs] of byWin.entries()) {
        let resolvedWid = rawWid;
        if (appWins.length > 0 && !appWins.some((w) => w.windowId === rawWid)) {
          // Chromium AppleScript window IDs are internal SessionIDs, not macOS Quartz CGWindowIDs.
          // Map each Chromium window back to its real Quartz CGWindowID by active tab title or front-to-back order.
          const activeTitle = (tabs.find((t) => t.active)?.title ?? "").trim().toLowerCase();
          const byTitle = activeTitle
            ? appWins.find((w) => !claimedWids.has(w.windowId) && w.title.toLowerCase().includes(activeTitle.slice(0, 32)))
            : undefined;
          const fallback = byTitle ?? appWins.find((w) => !claimedWids.has(w.windowId));
          if (fallback) {
            resolvedWid = fallback.windowId;
            claimedWids.add(fallback.windowId);
          }
        }
        results.push({ app: appName, windowId: resolvedWid, tabs });
      }
    };

    const targetApps: string[] = [];
    if (hasSafari) targetApps.push("Safari");
    for (const appName of chromiumApps.slice(0, 2)) targetApps.push(appName);

    // Fast path (~20ms): warm in-process pre-compiled NSAppleScript inside ade-notch-helper (zero osascript spawn).
    let nativeHandled = false;
    try {
      const reply = await session.native.ask({ type: "browser_tabs", apps: targetApps }, 550);
      if (reply.ok && reply.raw && typeof reply.raw === "object") {
        for (const [appName, raw] of Object.entries(reply.raw as Record<string, unknown>)) {
          if (typeof raw === "string" && raw) parseLines(appName, raw);
        }
        nativeHandled = true;
      }
    } catch {
      // Fall back to batched osascript if older helper binary or timeout.
    }

    if (!nativeHandled) {
      const tasks: Promise<void>[] = [];
      if (hasSafari) {
        const safariScript = [
          "set rs to character id 30",
          "set sep to character id 31",
          'set out to ""',
          'if application "Safari" is running then',
          '  tell application "Safari"',
          "    set wIds to id of windows",
          "    set wCount to count of wIds",
          "    if wCount > 12 then set wCount to 12",
          "    repeat with wi from 1 to wCount",
          "      try",
          "        set w to window wi",
          "        set wid to item wi of wIds",
          "        set curIdx to 1",
          "        try",
          "          set curIdx to index of current tab of w",
          "        end try",
          "        set tNames to name of every tab of w",
          "        set tCount to count of tNames",
          "        set hasBatchUrls to false",
          "        set tUrls to {}",
          "        try",
          "          set tUrls to URL of every tab of w",
          "          if (count of tUrls) = tCount then set hasBatchUrls to true",
          "        end try",
          "        set maxT to tCount",
          "        if maxT > 40 then set maxT to 40",
          "        repeat with i from 1 to maxT",
          "          set tName to item i of tNames",
          '          if tName is missing value then set tName to ""',
          '          set tUrl to ""',
          "          if hasBatchUrls then",
          "            set uVal to item i of tUrls",
          "            if uVal is not missing value then set tUrl to uVal",
          "          else",
          "            try",
          "              set uVal to URL of tab i of w",
          "              if uVal is not missing value then set tUrl to uVal",
          "            end try",
          "          end if",
          '          set act to "0"',
          '          if i = curIdx then set act to "1"',
          "          set out to out & wid & sep & i & sep & act & sep & tName & sep & tUrl & rs",
          "        end repeat",
          "        if curIdx > maxT and curIdx <= tCount then",
          "          set tName to item curIdx of tNames",
          '          if tName is missing value then set tName to ""',
          '          set tUrl to ""',
          "          try",
          "            set uVal to URL of tab curIdx of w",
          "            if uVal is not missing value then set tUrl to uVal",
          "          end try",
          '          set out to out & wid & sep & curIdx & sep & "1" & sep & tName & sep & tUrl & rs',
          "        end if",
          "      end try",
          "    end repeat",
          "  end tell",
          "end if",
          "return out",
        ].join("\n");
        tasks.push(
          execCancellable(session, generation, "/usr/bin/osascript", ["-e", safariScript], 600)
            .then((out) => parseLines("Safari", out))
            .catch(() => undefined),
        );
      }

      for (const appName of chromiumApps.slice(0, 2)) {
        const quotedApp = JSON.stringify(appName);
        const chromeScript = [
          "set rs to character id 30",
          "set sep to character id 31",
          'set out to ""',
          `if application ${quotedApp} is running then`,
          `  tell application ${quotedApp}`,
          "    set wIds to id of windows",
          "    set wCount to count of wIds",
          "    if wCount > 12 then set wCount to 12",
          "    repeat with wi from 1 to wCount",
          "      try",
          "        set w to window wi",
          "        set wid to item wi of wIds",
          "        set curIdx to active tab index of w",
          "        set tNames to title of every tab of w",
          "        set tUrls to URL of every tab of w",
          "        set tCount to count of tNames",
          "        if tCount > 40 then set tCount to 40",
          "        repeat with i from 1 to tCount",
          "          set tName to item i of tNames",
          '          if tName is missing value then set tName to ""',
          "          set tUrl to item i of tUrls",
          '          if tUrl is missing value then set tUrl to ""',
          '          set act to "0"',
          '          if i = curIdx then set act to "1"',
          "          set out to out & wid & sep & i & sep & act & sep & tName & sep & tUrl & rs",
          "        end repeat",
          "      end try",
          "    end repeat",
          "  end tell",
          "end if",
          "return out",
        ].join("\n");
        tasks.push(
          execCancellable(session, generation, "/usr/bin/osascript", ["-e", chromeScript], 600)
            .then((out) => parseLines(appName, out))
            .catch(() => undefined),
        );
      }

      await Promise.all(tasks);
    }
    if (session.look === look && results.length > 0) {
      look.browserTabs = results;
    }
  }

  async function takeLook(session: Session, displayId: number | null, generation: number, scope: ScreenControlLookScope = "auto", windowId?: number): Promise<Look> {
    const look = await capture(session, displayId, generation, undefined, scope, windowIdOf(windowId));
    await Promise.all([
      readLabels(session, look),
      readBrowserTabs(session, look, generation),
    ]);
    check(session, generation);
    return look;
  }

  // An exact AX hit needs no PNG, disk read, OCR or model. Never turn
  // a synthetic tree-only result into the Scout's latest screenshot.
  async function resolve(session: Session, target: ScreenControlTarget, generation: number, exactOnly = false, displayId?: number | null): Promise<Located | null> {
    const seen = session.look;
    if ("text" in target && (!seen || seen.acted || Date.now() - seen.at >= TEXT_LOOK_MAX_AGE_MS || displayId != null && displayId !== seen.displayId)) {
      const display = displayId ?? seen?.displayId ?? null;
      const snapshot = await tree(session, display, generation);
      const { nodes, owner, complete } = snapshot;
      const hits = nodes.filter((node) => plain(node.label) === plain(target.text));
      if (hits.length > 1 && exactOnly) return null;
      if (hits.length > 1) throw new ScreenControlError("screen_control_invalid", "Several controls have that name. Choose a position from a fresh look.");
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

  function locate(session: Session, target: ScreenControlTarget, exactOnly: boolean, snapPointToControl = false): Located | null {
    const look = session.look;
    if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
      throw new ScreenControlError("screen_control_look_first", "Run `daex screen-control look` first. Positions are pixels of the newest screenshot, and it is good for one minute.");
    }
    const scale = look.screen.width / look.width;
    const scaleY = look.screen.height / look.height;
    const onScreen = (x: number, y: number) => ({ x: look.screen.x + x * scale, y: look.screen.y + y * scaleY });
    if ("ref" in target) {
      const idx = Math.floor(target.ref);
      const el = look.elements[idx];
      if (!el) throw new ScreenControlError("screen_control_invalid", `Element ref #${target.ref} is not in the newest look (${look.elements.length} elements).`);
      let clickX = el.x;
      let clickY = el.y;
      // Wide/tall web AXLinks (e.g. Google Search result cards spanning a 600px column) often have
      // empty whitespace at geometric center while the clickable title sits on the left. Snap to the
      // largest contained raw OCR text box (`look.boxes`) matching the element label when available.
      if (/link/i.test(el.role) && (el.width >= 200 || el.height >= 44) && look.boxes.length > 0) {
        const x0 = el.x - el.width / 2;
        const x1 = el.x + el.width / 2;
        const y0 = el.y - el.height / 2;
        const y1 = el.y + el.height / 2;
        const labelPlain = plain(el.label);
        const insideBoxes = look.boxes.filter((b) => {
          const bx0 = b.cx - b.w / 2;
          const bx1 = b.cx + b.w / 2;
          const by0 = b.cy - b.h / 2;
          const by1 = b.cy + b.h / 2;
          return bx0 >= x0 - 6 && bx1 <= x1 + 6 && by0 >= y0 - 6 && by1 <= y1 + 6 && b.text.trim().length >= 2;
        });
        if (insideBoxes.length > 0) {
          const matching = insideBoxes.filter((b) => {
            const bp = plain(b.text);
            return bp.length >= 2 && labelPlain.includes(bp);
          });
          const pool = matching.length > 0 ? matching : insideBoxes;
          pool.sort((a, b) => b.h - a.h || a.cy - b.cy || a.cx - b.cx);
          clickX = pool[0]!.cx;
          clickY = pool[0]!.cy;
        }
      }
      const seen = look.texts.filter((other) => inside(other, clickX, clickY)).map((other) => other.text).join(" ") || el.label;
      return {
        point: onScreen(clickX, clickY),
        size: { width: el.width * scale, height: el.height * scaleY },
        seen,
        label: el.label,
        owner: look.owner,
        enabled: el.enabled,
        scale,
      };
    }
    if ("text" in target) {
      const item = match(look, target.text, exactOnly);
      if (!item) {
        if (exactOnly) return null;
        throw new ScreenControlError("screen_control_invalid", look.textsRead ? "That text is not in the newest look. Look again, or use a position." : "The texts on the screen could not be read now. Use a position from the look.");
      }
      const { x, y } = item;
      const under = look.elements.filter((el) => inside(el, x, y));
      const enabled = !under.some((el) => !el.enabled);
      const owner = under.some((el) => plain(el.label) === plain(item.text)) ? look.owner : undefined;
      const seen = look.texts.filter((other) => inside(other, x, y)).map((other) => other.text).join(" ");
      return { point: onScreen(x, y), size: { width: item.width * scale, height: item.height * scaleY }, seen, label: item.text, owner, enabled, scale };
    }
    const { x, y } = target;
    if (!(x >= 0 && y >= 0 && x < look.width && y < look.height)) {
      throw new ScreenControlError("screen_control_invalid", `The position must be inside the newest screenshot (${look.width} x ${look.height}).`);
    }
    // Snap size to the smallest containing AX control (or OCR label) when present, so rings tightly fit controls!
    const containingEl = look.elements
      .filter((el) => inside(el, x, y))
      .sort((a, b) => a.width * a.height - b.width * b.height)[0];
    const containingText = !containingEl
      ? look.texts.filter((item) => inside(item, x, y)).sort((a, b) => a.width * a.height - b.width * b.height)[0]
      : undefined;
    const hitBox = containingEl ?? containingText;
    const size = hitBox ? { width: hitBox.width * scale, height: hitBox.height * scaleY } : null;
    const snappedPoint = snapPointToControl && hitBox ? onScreen(hitBox.x, hitBox.y) : onScreen(x, y);
    // After an action the old text may be another control's: an unknown control is the careful answer.
    const seen = look.acted ? "" : look.texts.filter((item) => inside(item, x, y)).map((item) => item.text).join(" ");
    return { point: snappedPoint, size, seen, scale };
  }

  function look(call: ScreenControlCall, input: { displayId?: number | null; scope?: ScreenControlLookScope; windowId?: number | null }): Promise<ScreenControlLook> {
    const session = sessionOf(call);
    return inTurn(session, async (generation) => {
      const { boxes: _boxes, screen: _screen, at: _at, acted: _acted, ...seen } = await takeLook(
        session,
        input.displayId ?? null,
        generation,
        input.scope ?? "auto",
        input.windowId ?? undefined,
      );
      return seen;
    });
  }

  function annotate(call: ScreenControlCall, input: ScreenControlAnnotateArgs): Promise<ScreenControlAnnotateResult> {
    const session = sessionOf(call);
    return inTurn(session, (generation) => draw(session, input, generation));
  }

  async function draw(session: Session, input: ScreenControlAnnotateArgs, generation: number): Promise<ScreenControlAnnotateResult> {
    if (input.kind === "strokes") {
      return paintStrokes(session, input);
    }
    if (!input.target) throw new ScreenControlError("screen_control_invalid", `A ${input.kind} needs a position or a text.`);
    const located = "x" in input.target && input.kind === "ring" && !input.width && !input.height
      ? locate(session, input.target, false, true)
      : await resolve(session, input.target, generation);
    check(session, generation);
    return paint(session, input, located!);
  }

  function paintStrokes(session: Session, input: ScreenControlAnnotateArgs): ScreenControlAnnotateResult {
    const look = session.look;
    if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
      throw new ScreenControlError("screen_control_look_first", "Run `daex screen-control look` first. Stroke points are pixels of the newest screenshot.");
    }
    const rawStrokes = input.strokes;
    if (!rawStrokes || rawStrokes.length === 0) {
      throw new ScreenControlError("screen_control_invalid", "strokes requires at least one polyline with 2 or more points.");
    }
    const sx = look.screen.width / look.width;
    const sy = look.screen.height / look.height;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let clipped = false;
    const screenStrokes: ScreenControlPoint[][] = [];
    for (const stroke of rawStrokes) {
      if (stroke.length < 2) throw new ScreenControlError("screen_control_invalid", "Each stroke needs at least 2 points.");
      const mapped: ScreenControlPoint[] = [];
      for (const pt of stroke) {
        if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) throw new ScreenControlError("screen_control_invalid", "Stroke points must be finite numbers.");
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

  function paint(session: Session, input: ScreenControlAnnotateArgs, { point, size, scale }: Located): ScreenControlAnnotateResult {
    const tone = input.tone ?? "cyan";
    const label = input.label?.trim() || undefined;
    // A drawn ring, arrow, or strokes stays, so it has an id. A ripple and the pointer do not.
    const id = input.kind === "ring" || input.kind === "arrow" ? input.id ?? `a${(session.drawings += 1)}` : null;
    const screen = session.look?.screen;
    let result: ScreenControlAnnotateResult = { id, visible: true, clipped: false, rect: null, state: "transient" };
    switch (input.kind) {
      case "ring": {
        // Pass exact control bounds; native drawing owns the single 7pt inset padding (no double padding).
        const scaleY = session.look ? session.look.screen.height / session.look.height : scale;
        const width = input.width ? input.width * scale : (size?.width ?? 64);
        const height = input.height ? input.height * scaleY : (size?.height ?? 36);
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

  function say(call: ScreenControlCall, label: string): Promise<ScreenControlAnnotateResult & { submitted: true }> {
    const session = sessionOf(call);
    if (!label.trim() || label.length > 120 || /[\p{Cc}\p{Cf}]/u.test(label)) throw new ScreenControlError("screen_control_invalid", "Use one line of up to 120 characters.");
    return inTurn(session, async () => {
      session.native.stage({ type: "say", label, displayId: session.look?.displayId });
      const screen = session.look?.screen;
      const rect: Rect | null = screen
        ? { x: screen.x + screen.width / 2 - 140, y: Math.max(screen.y + 8, screen.y + screen.height - 113), width: 280, height: 34 }
        : null;
      return { id: null, submitted: true, visible: true, clipped: false, rect, state: "transient" };
    });
  }

  function clear(call: ScreenControlCall, input: { id?: string | null }): { cleared: true } {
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

  async function inspect(session: Session, point: Point | null, generation: number): Promise<ScreenControlControl> {
    const reply = await session.native.ask({ type: "inspect", ...(point ?? {}) });
    check(session, generation);
    if (!reply.ok) throw nativeProblem(reply.code);
    if (reply.refused) throw nativeProblem("app_refused");
    const text = (key: string) => (typeof reply[key] === "string" ? reply[key] : "");
    const control: ScreenControlControl = {
      owner: text("owner"), role: text("role"), subrole: text("subrole"), label: text("label"), defaultButton: text("defaultButton"),
      secureInput: reply.secureInput === true, pid: Number(reply.pid) || undefined,
      windowId: Number(reply.windowId) || undefined,
      editable: typeof reply.editable === "boolean" ? reply.editable : undefined,
      enabled: reply.enabled !== false,
    };
    const refusal = refusedOwner(control.owner);
    if (refusal) throw new ScreenControlError("screen_control_target_refused", refusal);
    return control;
  }

  type BoundTarget = { app?: string; owner?: string; pid?: number; windowId?: number };

  /** Finds the frontmost visible window in `look.windows` covering global screen point `point`. */
  function windowAtScreenPoint(look: Look | null, point: Point | null): BoundTarget | null {
    if (!look?.windows?.length || !point) return null;
    for (const w of look.windows) {
      if (point.x >= w.x && point.x <= w.x + w.width && point.y >= w.y && point.y <= w.y + w.height) {
        return { app: w.app || undefined, owner: w.owner || undefined, pid: w.pid, windowId: w.windowId };
      }
    }
    return null;
  }

  /**
   * ALWAYS-ON target-window binding verification (enforced even when `skipReview` suppresses countdown UI).
   * Prevents keyboard/pointer input intended for one window (e.g. Safari) from ever leaking into a different
   * application (e.g. DAEX chat) or a different regular sibling window of the same app, while still allowing
   * same-PID sheets/popovers/menus that are not regular sibling windows in `look.windows`.
   */
  function verifyBoundTarget(
    session: Session,
    bound: BoundTarget | null | undefined,
    control: ScreenControlControl,
    op: ScreenControlInputArgs["op"],
  ): void {
    if (!bound) return;
    if (bound.pid != null && control.pid != null && control.pid !== bound.pid) {
      throw new ScreenControlError(
        "screen_control_target_changed",
        `Target binding mismatch before ${op}: expected process "${bound.app ?? bound.owner ?? bound.pid}" (pid=${bound.pid}), but "${control.owner || control.pid}" (pid=${control.pid}) holds the target. Focus the target window and look again.`,
      );
    }
    if (bound.owner && control.owner && control.owner.toLowerCase() !== bound.owner.toLowerCase()) {
      throw new ScreenControlError(
        "screen_control_target_changed",
        `Target binding mismatch before ${op}: expected "${bound.app ?? bound.owner}", but "${control.owner}" is at the target. Focus the target window and look again.`,
      );
    }
    if (bound.windowId != null && control.windowId != null && control.windowId !== bound.windowId) {
      const sameProcess =
        (bound.pid != null && control.pid != null && control.pid === bound.pid)
        || (!!bound.owner && !!control.owner && control.owner.toLowerCase() === bound.owner.toLowerCase());
      const isKnownSiblingWindow = !!session.look?.windows?.some((w) => w.windowId === control.windowId);
      // Same-process transient popovers/menus/sheets (e.g. Finder Go-to-Folder, NSSavePanel, in-app command palettes —
      // NOT listed as a pre-existing layer-0 sibling window) are allowed for clicks, typing, and shortcuts;
      // regular sibling windows OR cross-process windows remain strictly fail-closed!
      if (!sameProcess || isKnownSiblingWindow) {
        throw new ScreenControlError(
          "screen_control_target_changed",
          `Target window mismatch before ${op}: expected wid=${bound.windowId} (${bound.app ?? bound.owner ?? "target"}), but wid=${control.windowId} (${control.owner || "other"}) is active. Focus the intended window and look again.`,
        );
      }
    }
  }

  /** Verifies that `control` still matches any explicit target context pinned on the session. */
  function verifyTargetContext(session: Session, control: ScreenControlControl): void {
    const ctx = session.targetContext;
    if (!ctx) return;
    if (ctx.pid != null && control.pid != null && control.pid !== ctx.pid) {
      throw new ScreenControlError("screen_control_target_changed", `Expected target process ${ctx.app ?? ctx.pid}, but another application is focused. Focus the target app and look again.`);
    }
    if (ctx.owner && control.owner && control.owner.toLowerCase() !== ctx.owner.toLowerCase()) {
      throw new ScreenControlError("screen_control_target_changed", `Expected target application "${ctx.app ?? ctx.owner}", but "${control.owner}" is at the target. Focus the target app and look again.`);
    }
    if (ctx.windowId != null && control.windowId != null && control.windowId !== ctx.windowId) {
      const sameProcess =
        (ctx.pid != null && control.pid != null && control.pid === ctx.pid)
        || (!!ctx.owner && !!control.owner && control.owner.toLowerCase() === ctx.owner.toLowerCase());
      const isKnownSiblingWindow = !!session.look?.windows?.some((w) => w.windowId === control.windowId);
      if (!sameProcess || isKnownSiblingWindow) {
        throw new ScreenControlError("screen_control_target_changed", "The target window changed before acting. Look again before continuing.");
      }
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
    throw new ScreenControlError("screen_control_cancelled", "The person did not allow this step, so nothing was done. Do not try it again: ask them what they want.");
  }

  function reviewDecision(call: ScreenControlCall, input: { decision: "allow" | "cancel"; id?: string | null }): ScreenControlReviewDecisionResult {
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

  type PerformResult = { reviewed: boolean; targetWindowId?: number; targetOwner?: string; targetPid?: number };

  async function perform(
    session: Session,
    input: ScreenControlInputArgs,
    generation: number,
    resolved?: Located,
    boundTarget?: BoundTarget | null,
  ): Promise<PerformResult> {
    check(session, generation);
    if (session.relax) clearTimeout(session.relax);
    if (session.mode === "teach") {
      throw new ScreenControlError("screen_control_teach_no_input", "Teaching only draws. Show the person where to click, or start again with `--mode assist` when they ask you to do it.");
    }
    if ((input.op === "click" || input.op === "hover" || input.op === "scroll") && !input.target) throw new ScreenControlError("screen_control_invalid", `A ${input.op} needs a position or a text.`);
    // The owner is checked at the point, and the keys go to the focused window: they must be the same control.
    if ((input.op === "type" || input.op === "press") && input.target) {
      throw new ScreenControlError("screen_control_invalid", `A ${input.op} goes to the control that has the keyboard. Click that control first, then send the ${input.op} without a position.`);
    }
    const background = session.mode === "background";
    const field = background && input.op === "type" ? session.field : undefined;
    if (background && (input.op === "press" || input.op === "scroll" || input.op === "drag" || input.op === "hover" || input.button === "right" || (input.count ?? 1) !== 1 || input.modifiers?.length)) {
      throw nativeProblem("focus_required");
    }
    let dragScreenPoints: ScreenControlPoint[] | undefined;
    let target = resolved ?? (input.target ? await resolve(session, input.target, generation) : null);
    if (input.op === "drag") {
      const look = session.look;
      if (!look || Date.now() - look.at > LOOK_MAX_AGE_MS) {
        throw new ScreenControlError("screen_control_look_first", "Run `daex screen-control look` first. Drag points are pixels of the newest screenshot.");
      }
      if (!input.points || input.points.length < 2) {
        throw new ScreenControlError("screen_control_invalid", "A drag needs at least 2 points.");
      }
      const sx = look.screen.width / look.width;
      const sy = look.screen.height / look.height;
      dragScreenPoints = input.points.map((pt) => {
        if (!(pt.x >= 0 && pt.y >= 0 && pt.x < look.width && pt.y < look.height)) {
          throw new ScreenControlError("screen_control_invalid", `Each drag point must be inside the newest screenshot (${look.width} x ${look.height}).`);
        }
        return { x: look.screen.x + pt.x * sx, y: look.screen.y + pt.y * sy };
      });
      target = locate(session, input.points[0]!, false);
    }
    check(session, generation);
    const point = target?.point ?? field?.point ?? null;
    const isKeyboardOp = input.op === "type" || input.op === "press";
    // Compute the immutable intended target BEFORE inspecting live focus so we NEVER circularly adopt
    // whichever random app happens to own focus right now as the expected target!
    const displayPointTarget = !boundTarget && !isKeyboardOp && session.look?.scope === "display"
      ? windowAtScreenPoint(session.look, point)
      : null;
    const effectiveBound: BoundTarget | null = isKeyboardOp
      ? (boundTarget ?? (session.targetContext
          ? {
            app: session.targetContext.app,
            owner: session.targetContext.owner,
            pid: session.targetContext.pid,
            windowId: session.targetContext.windowId,
          }
          : null))
      : (boundTarget ?? displayPointTarget);

    const control = await inspect(session, point, generation);
    // An open NSMenu/MenuBar dropdown owned by the frontmost app floats at layer > 0 over background layer-0 windows;
    // never let a background window in `look.windows` masquerade as the target of a frontmost-app menu item click.
    const focusedLookWin = session.look?.windows?.find((w) => w.focused);
    const isFrontmostMenuOverlay =
      !boundTarget
      && displayPointTarget != null
      && focusedLookWin != null
      && displayPointTarget.windowId !== focusedLookWin.windowId
      && /^(?:AXMenuItem|AXMenu|AXMenuBarItem)$/.test(control.role)
      && ((control.pid != null && control.pid === focusedLookWin.pid)
        || (!!control.owner && !!focusedLookWin.owner && control.owner.toLowerCase() === focusedLookWin.owner.toLowerCase()));
    const verifiedBound = isFrontmostMenuOverlay ? null : effectiveBound;
    if (verifiedBound) {
      verifyBoundTarget(session, verifiedBound, control, input.op);
    } else if (!deps.skipReview) {
      verifyTargetContext(session, control);
    }
    if (input.op !== "scroll" && input.op !== "hover" && (control.enabled === false || target?.enabled === false)) {
      throw new ScreenControlError("screen_control_target_refused", "That control is disabled.");
    }
    if (field && (field.pid !== control.pid || field.label !== control.label)) throw nativeProblem("target_changed");
    if (background && !control.pid) throw nativeProblem("focus_required");
    if (/secure/i.test(control.subrole) || control.secureInput && (input.op === "type" || input.op === "press")) throw nativeProblem("secure_field");
    const hardBlock = hardRefusalForStep(input, control, target?.seen ?? "");
    if (hardBlock) throw new ScreenControlError("screen_control_target_refused", hardBlock);

    const risk = deps.skipReview ? null : riskOf(input, control, target?.seen ?? "", session.mode === "drive");
    // A model or a tree lookup must not silently retarget a different button.
    if (!deps.skipReview && target?.owner && (target.owner !== control.owner || !control.label || plain(target.label ?? "") !== plain(control.label))) {
      throw nativeProblem("target_changed");
    }
    const armingAt = Date.now();
    let armed = await arm(session, "acting", generation);
    const unchanged = async () => {
      const now = await inspect(session, point, generation);
      if (verifiedBound) verifyBoundTarget(session, verifiedBound, now, input.op);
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
    const expectedPid = verifiedBound?.pid ?? control.pid;
    // Pass expectedWindowId on BOTH foreground and background input so native `ScreenControlInput` enforces
    // exact window identity fail-closed before mouse-down, on every character of `type`, and on `press`!
    // `verifyBoundTarget` & `verifyTargetContext` already rejected cross-process and regular sibling-window
    // mismatches — so when `control.windowId` is an approved same-PID non-sibling sheet/popover
    // (e.g. Finder Go-to-Folder or NSSavePanel), pin native to `control.windowId` instead of the parent behind it!
    const expectedWindowId =
      control.windowId ?? verifiedBound?.windowId ?? (background ? session.targetContext?.windowId : undefined);
    if (deps.onBarrier) {
      await deps.onBarrier(`before.${op}`, {
        op,
        expectedPid,
        expectedWindowId,
        observedOwner: control.owner,
        observedWindowId: control.windowId,
        textLen: text?.length,
        key,
      });
      check(session, generation);
    }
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
      pid: expectedPid,
      ...(expectedWindowId != null ? { windowId: expectedWindowId } : {}),
      ...(op === "type" && !deps.skipReview ? { requireEditable: isTextBox(control) } : {}),
    };
    await dispatch(session, background ? { ...action, op: "background", action: op, label: control.label } : action, armed.epoch, generation, text?.length);
    if (
      op === "click"
      && displayPointTarget
      && !isFrontmostMenuOverlay
      && control.owner
      && session.targetContext?.owner
      && (session.targetContext.owner !== control.owner
        || (session.targetContext.pid != null && control.pid != null && session.targetContext.pid !== control.pid))
    ) {
      // Only update targetContext on an intentional display-overview click whose live control matched the screenshot window!
      const keep = { profile: session.targetContext.profile, account: session.targetContext.account };
      session.targetContext = mergeTargetContext(keep, {
        ...(displayPointTarget.app ? { app: displayPointTarget.app } : {}),
        owner: control.owner,
        ...(control.pid ? { pid: control.pid } : {}),
        ...(control.windowId != null ? { windowId: control.windowId } : {}),
      });
      session.targetContextPinned = false;
    }
    if (background && op === "click") {
      session.field = point && control.pid && /TextField|TextArea|ComboBox/i.test(control.role) ? { point, pid: control.pid, label: control.label } : undefined;
    }
    return {
      reviewed: risk != null,
      targetWindowId: control.windowId,
      targetOwner: control.owner || undefined,
      targetPid: control.pid,
    };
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
      throw new ScreenControlError("screen_control_native_failed", "The step took too long, so DAEX stopped it. A part of it may be done: look before you try again.");
    }
    if (!reply.ok) {
      if (reply.code === "app_missing" && command.op === "window") {
        return { appMissing: true, suggestions: Array.isArray(reply.suggestions) ? reply.suggestions : [] };
      }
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
        throw new ScreenControlError("screen_control_app_ambiguous", detail);
      }
      throw nativeProblem(reply.code, reply);
    }
    session.steps += 1;
    return reply;
  }

  async function windowStep(
    session: Session,
    { op, app, placement, windowId: rawWindowId }: ScreenControlWindowArgs,
    generation: number,
    throwOnMissing = false,
  ): Promise<ScreenControlWindowResult | null> {
    if (session.mode === "teach") throw new ScreenControlError("screen_control_teach_no_input", "Teaching only draws.");
    if (session.mode === "background") throw nativeProblem("focus_required");
    if (session.relax) clearTimeout(session.relax);
    const name = (app ?? "").trim().normalize("NFKC");
    const windowId = windowIdOf(rawWindowId);
    if (rawWindowId != null && windowId == null) {
      throw new ScreenControlError("screen_control_invalid", "A windowId is a positive whole number from look.windows.");
    }
    if (!name && windowId == null) {
      throw new ScreenControlError("screen_control_invalid", `${op} needs an app name, or a windowId from look.windows.`);
    }
    if (op === "tile" && !placement) throw new ScreenControlError("screen_control_invalid", "tile needs a placement such as left or right.");
    if (name) {
      const urlTarget = extractUrlTarget(name);
      if (urlTarget) {
        throw new ScreenControlError(
          "screen_control_invalid",
          `"${name}" is a web URL or site, not a desktop application. Use \`daex browser open ${urlTarget}\` for websites, or open a browser app by name (such as "Safari" or "Google Chrome") first.`,
        );
      }
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+&'()-]{0,79}$/u.test(name) || name.includes("..")) {
        throw new ScreenControlError("screen_control_invalid", "Use an installed application name without a path or arguments.");
      }
      const refusal = refusedOwner(name) ?? hardRefusalForWindowOp(op, name);
      if (refusal) throw new ScreenControlError("screen_control_target_refused", refusal);
    } else if (windowId != null) {
      const targetWin = session.look?.windows?.find((w) => w.windowId === windowId);
      const winRefusal = targetWin ? hardRefusalForWindowOp(op, targetWin.owner || targetWin.app) : null;
      if (winRefusal) throw new ScreenControlError("screen_control_target_refused", winRefusal);
    }
    const label = name || `window ${windowId}`;
    let armed = await arm(session, "acting", generation);
    if (session.mode === "assist") {
      // Closing a window or quitting an app can end someone's work: while the person watches, they get the countdown.
      if ((op === "quit" || op === "close") && !deps.skipReview) {
        await review(session, op === "quit" ? `Quit ${label}` : `Close ${label}`, null, false, generation);
        armed = await arm(session, "acting", generation);
      } else {
        session.native.stage({ type: "say", label: [op.replace("_", " "), label, placement].filter(Boolean).join(" "), displayId: session.look?.displayId });
        await delay(PREVIEW_MS);
        check(session, generation);
      }
    }
    const reply = await dispatch(session, {
      op: "window",
      action: op,
      ...(name ? { app: name } : {}),
      ...((op === "tile" || op === "open" || op === "focus" || op === "new_window") && placement ? { placement } : {}),
      ...(windowId != null ? { windowId } : {}),
    }, armed.epoch, generation);
    if (!reply || reply.appMissing === true) {
      if (!throwOnMissing) return null;
      if (!name) throw nativeProblem("window_missing");
      const suggestions = Array.isArray(reply?.suggestions)
        ? reply.suggestions.map((item) => {
          if (typeof item === "string") return item;
          if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
            return (item as { name: string }).name;
          }
          return "";
        }).filter(Boolean)
        : [];
      const detail = suggestions.length
        ? `No matching application "${name}". Closest installed apps: ${suggestions.join(", ")}.`
        : `No matching application "${name}" is installed or running.`;
      throw new ScreenControlError("screen_control_invalid", detail);
    }
    const pid = typeof reply.pid === "number" && Number.isFinite(reply.pid) ? reply.pid : undefined;
    const owner = typeof reply.owner === "string" && reply.owner ? reply.owner : undefined;
    const resultWindowId = windowIdOf(reply.windowId);
    const frame = rectOf(reply);
    const region = isRegion(reply.region) ? reply.region : undefined;
    const resolvedApp = typeof reply.app === "string" && reply.app ? reply.app : name;
    const keep = session.targetContext ? { profile: session.targetContext.profile, account: session.targetContext.account } : null;
    // Update target context when switching/opening apps, preserving any profile/account metadata.
    // A quit, closed, or minimized window is no longer an active target — clear stale app binding so
    // subsequent scrolls/actions in another window never accidentally reopen a 0-window app!
    // Intentionally omit `windowId` here so browser tab/sheet/navigation transitions never trigger false `screen_control_target_changed` loops.
    session.targetContext = op === "quit" || op === "close" || op === "minimize"
      ? (keep?.profile || keep?.account ? mergeTargetContext(keep, {}) : null)
      : mergeTargetContext(keep, {
        app: resolvedApp,
        ...(owner ? { owner } : {}),
        ...(pid ? { pid } : {}),
        ...(resultWindowId != null ? { windowId: resultWindowId } : {}),
      });
    session.targetContextPinned = false;
    if (deps.onBarrier && (op === "focus" || op === "open" || op === "tile" || op === "new_window")) {
      await deps.onBarrier("activation.confirmed", { op, app: resolvedApp, owner, pid, windowId: resultWindowId });
      check(session, generation);
    }
    return {
      submitted: true,
      op,
      app: resolvedApp,
      ...(placement && (op === "tile" || op === "open" || op === "new_window") ? { placement } : {}),
      ...(resultWindowId != null ? { windowId: resultWindowId } : {}),
      ...(frame ? { frame } : {}),
      ...(region ? { region } : {}),
      ...(typeof reply.windowCount === "number" ? { windowCount: reply.windowCount } : {}),
      targetContext: session.targetContext,
      next: op === "quit" || op === "close"
        ? "Done and verified. Look again before the next step."
        : "The window is verified on screen. Look again before you use a position.",
    };
  }

  /** Runs a helper process, killing it the moment the person takes over. Returns its stdout. */
  async function execCancellable(session: Session, generation: number, file: string, execArgs: string[], timeout = 3_500): Promise<string> {
    const ac = new AbortController();
    const watcher = setInterval(() => {
      if (session.generation !== generation || machine.session !== session) ac.abort();
    }, 30);
    try {
      const { stdout } = await execFileAsync(file, execArgs, { timeout, signal: ac.signal });
      return String(stdout);
    } finally {
      clearInterval(watcher);
      check(session, generation);
    }
  }

  /** Polls captures (of one exact window when given) until the picture differs from `beforeHash`, then lets it settle. */
  async function waitForPictureChange(
    session: Session,
    generation: number,
    beforeHash: string | null,
    view: { displayId: number | null; scope: ScreenControlLookScope; windowId?: number },
    maxWaitMs: number,
  ): Promise<boolean> {
    if (!beforeHash) {
      await delay(Math.min(maxWaitMs, 550));
      check(session, generation);
      return false;
    }
    const deadline = Date.now() + maxWaitMs;
    for (const wait of [220, 260, 320, 380, 450, 520, 600, 700]) {
      if (Date.now() + wait > deadline) break;
      await delay(wait);
      check(session, generation);
      const after = await capture(session, view.displayId, generation, undefined, view.scope, view.windowId).catch(() => null);
      if (!after) continue;
      after.acted = true;
      if (digest(await readFile(after.screenshotPath)) !== beforeHash) {
        await delay(300);
        check(session, generation);
        return true;
      }
    }
    return false;
  }

  /**
   * Opens a URL in a browser. With a `windowId`, that exact window is focused first, so the page lands in the window
   * the caller meant. Returns once the window shows the navigation (or the wait ran out), never on a blind delay.
   */
  async function navigateStep(
    session: Session,
    step: Extract<ScreenControlBatchStep, { op: "navigate" }>,
    generation: number,
    view: { displayId: number | null; scope: ScreenControlLookScope },
  ): Promise<{ changed: boolean; detail: string; windowId?: number; frame?: ScreenControlRect }> {
    if (session.mode === "teach") throw new ScreenControlError("screen_control_teach_no_input", "Teaching only draws.");
    if (session.mode === "background") throw nativeProblem("focus_required");
    const rawUrl = step.url.trim();
    if (!rawUrl) throw new ScreenControlError("screen_control_invalid", "navigate needs a URL.");
    const targetUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const wantedWindow = windowIdOf(step.windowId);
    if (step.windowId != null && wantedWindow == null) {
      throw new ScreenControlError("screen_control_invalid", "A windowId is a positive whole number from look.windows.");
    }
    // 1. The exact window comes to the front first: for Safari, "front window" below is then that window.
    let target: ScreenControlWindowResult | null = null;
    if (wantedWindow != null) {
      target = await windowStep(session, { op: "focus", ...(step.app ? { app: step.app } : {}), windowId: wantedWindow }, generation, true);
      await delay(120);
      check(session, generation);
    }
    const ctxBrowserApp =
      session.targetContext?.app &&
      /^(?:safari|google chrome|chrome|chromium|brave browser|brave|microsoft edge|arc|firefox|zen|orion|vivaldi|opera)$/i.test(
        session.targetContext.app,
      )
        ? session.targetContext.app
        : undefined;
    const openBrowserWin = session.look?.windows?.find((w) =>
      /^(?:safari|google chrome|chrome|chromium|brave browser|brave|microsoft edge|arc|firefox|zen|orion|vivaldi|opera)$/i.test(
        w.app || "",
      ),
    );
    const browserApp = target?.app ?? (step.app || ctxBrowserApp || openBrowserWin?.app || "Safari");
    const pinned = target?.windowId ?? wantedWindow;
    const openInNewTab = step.newTab === true;
    const result = (changed: boolean, url: string, r: ScreenControlWindowResult | null) => ({
      changed,
      detail: `${r?.app ?? browserApp}${openInNewTab ? " [newTab]" : ""} -> ${url}${r ? ` ${windowTag(r)}` : ""}`,
      ...(r?.windowId != null ? { windowId: r.windowId } : {}),
      ...(r?.frame ? { frame: r.frame } : {}),
    });

    // 2. Native macOS AppleScript browser adapter (Safari + Chromium family: Chrome, Brave, Edge, Arc).
    // Supports BOTH same-tab (`newTab: false`) and new-tab (`newTab: true`) navigation on exact or front windows,
    // waiting for URL + non-placeholder title reflection before returning.
    const AS_BROWSERS: Record<string, { app: string; dialect: "safari" | "chromium" }> = {
      safari: { app: "Safari", dialect: "safari" },
      "google chrome": { app: "Google Chrome", dialect: "chromium" },
      chrome: { app: "Google Chrome", dialect: "chromium" },
      "brave browser": { app: "Brave Browser", dialect: "chromium" },
      brave: { app: "Brave Browser", dialect: "chromium" },
      "microsoft edge": { app: "Microsoft Edge", dialect: "chromium" },
      edge: { app: "Microsoft Edge", dialect: "chromium" },
      arc: { app: "Arc", dialect: "chromium" },
    };
    const asBrowser = platform === "darwin" ? AS_BROWSERS[browserApp.trim().toLowerCase()] : undefined;
    if (asBrowser) {
      const quotedApp = JSON.stringify(asBrowser.app);
      const quotedUrl = JSON.stringify(targetUrl);
      const isSafari = asBrowser.dialect === "safari";
      const tabRef = isSafari ? "current tab" : "active tab";
      const titleProp = isSafari ? "name" : "title";
      const pickWinLines =
        pinned != null
          ? isSafari
            ? ["  try", `    set targetWin to first window whose id is ${pinned}`, "  on error", '    return "__WINDOW_MISSING__"', "  end try"]
            : ["  try", `    set targetWin to first window whose id is ${pinned}`, "  on error", "    set targetWin to front window", "  end try"]
          : ["  set targetWin to front window"];
      const emptyWinLines = isSafari
        ? [`    make new document with properties {URL:${quotedUrl}}`]
        : ["    set targetWin to make new window", `    set URL of active tab of targetWin to ${quotedUrl}`];
      const navLines = openInNewTab
        ? (isSafari
          ? ["  tell targetWin", `    set newTab to make new tab with properties {URL:${quotedUrl}}`, "    set current tab to newTab", "  end tell"]
          : [`  make new tab at end of tabs of targetWin with properties {URL:${quotedUrl}}`])
        : [`  set URL of ${tabRef} of targetWin to ${quotedUrl}`];
      const setScript = [
        `tell application ${quotedApp}`,
        ...(pinned == null ? ["  activate"] : []),
        "  if (count of windows) = 0 then",
        ...emptyWinLines,
        '    return "" & linefeed & ""',
        "  end if",
        ...pickWinLines,
        '  set beforeUrl to ""',
        '  set beforeName to ""',
        "  try",
        `    set u to URL of ${tabRef} of targetWin`,
        "    if u is not missing value then set beforeUrl to u",
        `    set n to ${titleProp} of ${tabRef} of targetWin`,
        "    if n is not missing value then set beforeName to n",
        "  end try",
        ...navLines,
        "  return beforeUrl & linefeed & beforeName",
        "end tell",
      ].join("\n");
      const readScript = [
        `tell application ${quotedApp}`,
        '  if (count of windows) = 0 then return ""',
        ...pickWinLines,
        '  set u to ""',
        '  set n to ""',
        "  try",
        `    set v to URL of ${tabRef} of targetWin`,
        "    if v is not missing value then set u to v",
        `    set m to ${titleProp} of ${tabRef} of targetWin`,
        "    if m is not missing value then set n to m",
        "  end try",
        "  return u & linefeed & n",
        "end tell",
      ].join("\n");
      const lines = (out: string) => {
        const [url = "", name = ""] = out.replace(/\r/g, "").replace(/\n$/, "").split("\n");
        return { url: url.trim(), name: name.trim() };
      };
      let before: { url: string; name: string } | null = null;
      let windowMissing = false;
      try {
        const rawOut = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", setScript]);
        if (rawOut.trim() === "__WINDOW_MISSING__") windowMissing = true;
        else before = lines(rawOut);
      } catch {
        check(session, generation);
        before = null; // Fall back to keyboard Cmd+T / Cmd+L below if Automation permission is denied or dialect differs.
      }
      if (windowMissing) throw nativeProblem("window_missing");
      if (before) {
        const deadline = Date.now() + Math.min(Math.max(step.waitMs ?? (isSafari ? 1_800 : 2_000), 300), 6_000);
        let reflectedAt: number | null = null;
        let current = before;
        while (Date.now() < deadline) {
          await delay(140);
          check(session, generation);
          const read = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", readScript], 1_500).catch(() => null);
          check(session, generation);
          if (read == null) continue;
          current = lines(read);
          if (reflectedAt == null && urlReflects(current.url, targetUrl, before.url)) reflectedAt = Date.now();
          if (reflectedAt != null) {
            const since = Date.now() - reflectedAt;
            const isBareHostTitle = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/i.test(current.name);
            const titled = !!current.name && !isBareHostTitle && current.name !== before.name && current.name !== current.url && !/^(untitled|loading|new tab)/i.test(current.name);
            if (since >= 350 && (titled || since >= 900)) break;
          }
        }
        if (reflectedAt != null && Date.now() - reflectedAt < 350) {
          await delay(350 - (Date.now() - reflectedAt));
          check(session, generation);
        }
        const r = target ?? await windowStep(session, { op: "focus", app: asBrowser.app }, generation).catch(() => null);
        return result(reflectedAt != null, current.url || targetUrl, r);
      }
    }

    // 4. Any browser, or an exact window: open a new tab (if requested) + address bar by keyboard, in the focused window.
    let r = target;
    if (!r) {
      r = await windowStep(session, { op: "open", app: browserApp }, generation);
      if (!r) throw nativeProblem("app_missing");
      await delay(140);
    }
    const pinnedNow = r.windowId ?? pinned;
    const navBound: BoundTarget = {
      app: r.app || browserApp,
      ...(r.targetContext?.owner ? { owner: r.targetContext.owner } : {}),
      ...(r.targetContext?.pid ? { pid: r.targetContext.pid } : {}),
      ...(pinnedNow != null ? { windowId: pinnedNow } : {}),
    };
    const navMod = platform === "darwin" ? "cmd" : "control";
    const beforeCap = await capture(session, view.displayId, generation, undefined, view.scope, pinnedNow).catch(() => null);
    const beforeHash = beforeCap ? digest(await readFile(beforeCap.screenshotPath)) : null;
    if (openInNewTab) {
      await perform(session, { op: "press", key: "t", modifiers: [navMod], intent: `open new tab in ${browserApp}` }, generation, undefined, navBound);
      await delay(150);
    }
    await perform(session, { op: "press", key: "l", modifiers: [navMod], intent: `focus address bar in ${browserApp}` }, generation, undefined, navBound);
    await delay(75);
    await perform(session, { op: "type", text: targetUrl, intent: `enter URL ${targetUrl}` }, generation, undefined, navBound);
    await delay(40);
    await perform(session, { op: "press", key: "return", intent: `navigate to ${targetUrl}` }, generation, undefined, navBound);
    const changed = await waitForPictureChange(session, generation, beforeHash, { ...view, windowId: pinnedNow }, Math.min(Math.max(step.waitMs ?? 2_200, 300), 6_000));
    return result(changed, targetUrl, r);
  }

  /**
   * Universal fire-all-then-wait-once pipeline for 2+ consecutive distinct-window `navigate` steps
   * across ANY browser (Safari, Chrome, Brave, Edge, Arc, Firefox, Dia, LabBrowser, Windows/Linux).
   * Fires all navigations back-to-back with zero inter-window blocking wait, then waits ONCE while
   * all N pages load concurrently over the network!
   */
  async function navigatePipelinedBatch(
    session: Session,
    navItems: ReadonlyArray<{
      stepIndex: number;
      step: Extract<ScreenControlBatchStep, { op: "navigate" }>;
      windowId: number;
      browserApp: string;
      targetUrl: string;
    }>,
    generation: number,
    view: { displayId: number | null; scope: ScreenControlLookScope },
  ): Promise<ScreenControlBatchStepResult[] | null> {
    if (navItems.length < 2) return null;
    const t0 = Date.now();
    const rs = "\u001e";
    const sep = "\u001f";
    const allSafari = platform === "darwin" && navItems.every((it) => /^safari$/i.test(it.browserApp));

    const parseSnapshot = (raw: string) => {
      const map = new Map<number, { ok: boolean; url: string; name: string }>();
      for (const rec of raw.split(rs)) {
        if (!rec) continue;
        const parts = rec.split(sep);
        if (parts.length < 4) continue;
        const wid = Number(parts[0]);
        if (!Number.isInteger(wid) || wid <= 0) continue;
        map.set(wid, {
          ok: parts[1] === "1",
          url: (parts[2] ?? "").replace(/\s+/g, "").trim(),
          name: (parts[3] ?? "").replace(/\s+/g, " ").trim(),
        });
      }
      return map;
    };

    // Fast native browser adapter when all targets expose Safari AppleScript tab APIs.
    if (allSafari) {
      const setLines = [
        "set rs to character id 30",
        "set sep to character id 31",
        'set out to ""',
        'tell application "Safari"',
      ];
      for (const item of navItems) {
        const quoted = JSON.stringify(item.targetUrl);
        setLines.push(
          "  try",
          `    set tw to first window whose id is ${item.windowId}`,
          '    set bUrl to ""',
          '    set bName to ""',
          "    try",
          "      set u to URL of current tab of tw",
          "      if u is not missing value then set bUrl to u",
          "      set n to name of current tab of tw",
          "      if n is not missing value then set bName to n",
          "    end try",
          ...(item.step.newTab === true
            ? [
              "    tell tw",
              `      set nt to make new tab with properties {URL:${quoted}}`,
              "      set current tab to nt",
              "    end tell",
            ]
            : [`    set URL of current tab of tw to ${quoted}`]),
          `    set out to out & ${item.windowId} & sep & "1" & sep & bUrl & sep & bName & rs`,
          "  on error",
          `    set out to out & ${item.windowId} & sep & "0" & sep & "" & sep & "" & rs`,
          "  end try",
        );
      }
      setLines.push("end tell", "return out");

      let beforeRaw: string | null = null;
      try {
        beforeRaw = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", setLines.join("\n")], 3_000);
      } catch {
        check(session, generation);
        beforeRaw = null;
      }
      const beforeMap = beforeRaw ? parseSnapshot(beforeRaw) : null;
      if (beforeMap && navItems.every((item) => beforeMap.get(item.windowId)?.ok)) {
        const readLines = [
          "set rs to character id 30",
          "set sep to character id 31",
          'set out to ""',
          'tell application "Safari"',
        ];
        for (const item of navItems) {
          readLines.push(
            "  try",
            `    set tw to first window whose id is ${item.windowId}`,
            '    set u to ""',
            '    set n to ""',
            "    try",
            "      set v to URL of current tab of tw",
            "      if v is not missing value then set u to v",
            "      set m to name of current tab of tw",
            "      if m is not missing value then set n to m",
            "    end try",
            `    set out to out & ${item.windowId} & sep & "1" & sep & u & sep & n & rs`,
            "  on error",
            `    set out to out & ${item.windowId} & sep & "0" & sep & "" & sep & "" & rs`,
            "  end try",
          );
        }
        readLines.push("end tell", "return out");
        const readScript = readLines.join("\n");

        const maxWait = Math.min(Math.max(...navItems.map((it) => it.step.waitMs ?? 2_200), 500), 6_000);
        const deadline = Date.now() + maxWait;
        const reflectedAt = new Map<number, number>();
        const currentMap = new Map(beforeMap);

        while (Date.now() < deadline) {
          await delay(140);
          check(session, generation);
          const raw = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", readScript], 1_800).catch(() => null);
          check(session, generation);
          if (raw == null) continue;
          const snap = parseSnapshot(raw);
          let allReady = true;
          for (const item of navItems) {
            const cur = snap.get(item.windowId);
            const prev = beforeMap.get(item.windowId)!;
            if (cur) currentMap.set(item.windowId, cur);
            const eff = cur ?? prev;
            if (!reflectedAt.has(item.windowId) && urlReflects(eff.url, item.targetUrl, prev.url)) {
              reflectedAt.set(item.windowId, Date.now());
            }
            const refTs = reflectedAt.get(item.windowId);
            if (refTs == null) {
              allReady = false;
            } else {
              const since = Date.now() - refTs;
              const titled = !!eff.name && eff.name !== prev.name && eff.name !== eff.url && !/^(untitled|loading)/i.test(eff.name);
              if (since < 350 || (!titled && since < 900)) allReady = false;
            }
          }
          if (allReady) break;
        }

        const minRef = reflectedAt.size === navItems.length ? Math.max(...reflectedAt.values()) : null;
        if (minRef != null && Date.now() - minRef < 350) {
          await delay(350 - (Date.now() - minRef));
          check(session, generation);
        }

        const totalMs = Date.now() - t0;
        const lookWins = session.look?.windows ?? [];
        return navItems.map((item) => {
          const cur = currentMap.get(item.windowId);
          const win = lookWins.find((w) => w.windowId === item.windowId);
          const frame = win ? { x: win.x, y: win.y, width: win.width, height: win.height } : undefined;
          return {
            step: item.stepIndex,
            op: "navigate" as const,
            ok: true,
            ms: totalMs,
            changed: reflectedAt.has(item.windowId),
            detail: `Safari${item.step.newTab ? " [newTab]" : ""} -> ${cur?.url || item.targetUrl} [wid=${item.windowId}${win ? ` @ ${win.region} ${Math.round(win.width)}x${Math.round(win.height)}` : ""}]`,
            windowId: item.windowId,
            ...(frame ? { frame } : {}),
          };
        });
      }
    }

    // Universal browser pipeline (Chrome, Brave, Edge, Arc, Firefox, Dia, Zen, LabBrowser, Windows/Linux):
    // Phase 1: fire ALL navigations back-to-back without per-window 2s waits.
    // Phase 2: ONE shared display settle wait while all pages load concurrently!
    const beforeCap = await capture(session, view.displayId, generation, undefined, "display").catch(() => null);
    const beforeHash = beforeCap ? digest(await readFile(beforeCap.screenshotPath)) : null;
    const navMod = platform === "darwin" ? "cmd" : "control";
    const targets: Array<ScreenControlWindowResult | null> = [];

    for (const item of navItems) {
      check(session, generation);
      let firedViaAdapter = false;
      const isChromium = platform === "darwin" && /^(?:google chrome|brave browser|microsoft edge)$/i.test(item.browserApp);
      if (isChromium) {
        const quotedApp = JSON.stringify(item.browserApp);
        const quotedUrl = JSON.stringify(item.targetUrl);
        const script = [
          `tell application ${quotedApp}`,
          `  set tw to first window whose id is ${item.windowId}`,
          ...(item.step.newTab === true
            ? [`  make new tab at end of tabs of tw with properties {URL:${quotedUrl}}`]
            : [`  set URL of active tab of tw to ${quotedUrl}`]),
          "end tell",
        ].join("\n");
        firedViaAdapter = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", script], 1_500)
          .then(() => true)
          .catch(() => false);
      }
      if (!firedViaAdapter) {
        const r = await windowStep(
          session,
          { op: "focus", ...(item.step.app ? { app: item.step.app } : {}), windowId: item.windowId },
          generation,
          true,
        );
        targets.push(r);
        await delay(90);
        const itemBound: BoundTarget = {
          app: r?.app || item.browserApp,
          ...(r?.targetContext?.owner ? { owner: r.targetContext.owner } : {}),
          ...(r?.targetContext?.pid ? { pid: r.targetContext.pid } : {}),
          windowId: r?.windowId ?? item.windowId,
        };
        if (item.step.newTab === true) {
          await perform(session, { op: "press", key: "t", modifiers: [navMod], intent: `open new tab in ${item.browserApp}` }, generation, undefined, itemBound);
          await delay(120);
        }
        await perform(session, { op: "press", key: "l", modifiers: [navMod], intent: `focus address bar in ${item.browserApp}` }, generation, undefined, itemBound);
        await delay(60);
        await perform(session, { op: "type", text: item.targetUrl, intent: `enter URL ${item.targetUrl}` }, generation, undefined, itemBound);
        await delay(30);
        await perform(session, { op: "press", key: "return", intent: `navigate to ${item.targetUrl}` }, generation, undefined, itemBound);
      } else {
        targets.push(null);
      }
    }

    const maxWait = Math.min(Math.max(...navItems.map((it) => it.step.waitMs ?? 2_000), 600), 5_000);
    const changed = await waitForPictureChange(session, generation, beforeHash, { displayId: view.displayId, scope: "display" }, maxWait);
    const totalMs = Date.now() - t0;
    const lookWins = session.look?.windows ?? [];
    return navItems.map((item, idx) => {
      const r = targets[idx] ?? null;
      const win = lookWins.find((w) => w.windowId === item.windowId);
      const frame = r?.frame ?? (win ? { x: win.x, y: win.y, width: win.width, height: win.height } : undefined);
      return {
        step: item.stepIndex,
        op: "navigate" as const,
        ok: true,
        ms: totalMs,
        changed,
        detail: `${r?.app ?? item.browserApp}${item.step.newTab ? " [newTab]" : ""} -> ${item.targetUrl} [wid=${item.windowId}${win ? ` @ ${win.region} ${Math.round(win.width)}x${Math.round(win.height)}` : ""}]`,
        windowId: item.windowId,
        ...(frame ? { frame } : {}),
      };
    });
  }

  /**
   * Switches to 1-based tab `index` inside a window: native AppleScript adapter for Safari/Chromium
   * on macOS (~25ms, zero tab-bar misclicks), universal Cmd+1..9 / Ctrl+1..9 fallback for every other tabbed app!
   */
  async function switchTabStep(
    session: Session,
    step: Extract<ScreenControlBatchStep, { op: "switch_tab" }>,
    generation: number,
  ): Promise<{ detail: string; windowId?: number }> {
    if (session.mode === "teach") throw new ScreenControlError("screen_control_teach_no_input", "Teaching only draws.");
    if (session.mode === "background") throw nativeProblem("focus_required");
    const idx = Math.max(1, Math.min(99, Math.floor(step.index)));
    const wantedWindow = windowIdOf(step.windowId);
    const lookWins = session.look?.windows ?? [];
    const matchedWin = wantedWindow != null ? lookWins.find((w) => w.windowId === wantedWindow) : undefined;
    const targetApp = step.app || matchedWin?.app || session.targetContext?.app || "";

    if (platform === "darwin" && /^safari$/i.test(targetApp)) {
      const pick = wantedWindow != null
        ? [`  try`, `    set tw to first window whose id is ${wantedWindow}`, `  on error`, `    return "__WINDOW_MISSING__"`, `  end try`]
        : [`  set tw to front window`];
      const script = [
        'tell application "Safari"',
        ...pick,
        `  set current tab of tw to tab ${idx} of tw`,
        '  return "ok"',
        "end tell",
      ].join("\n");
      const out = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", script], 1_500)
        .then((s) => s.trim())
        .catch(() => "");
      if (out === "__WINDOW_MISSING__") throw nativeProblem("window_missing");
      if (out === "ok") {
        return { detail: `Safari tab #${idx}${wantedWindow != null ? ` [wid=${wantedWindow}]` : ""}`, ...(wantedWindow != null ? { windowId: wantedWindow } : {}) };
      }
    } else if (platform === "darwin" && /^(?:google chrome|brave browser|microsoft edge)$/i.test(targetApp)) {
      const quotedApp = JSON.stringify(targetApp);
      // Chromium AppleScript window IDs are internal SessionIDs, not Quartz CGWindowIDs:
      // if targeting a specific Quartz window that isn't already focused, focus it first so `front window` is exact.
      if (wantedWindow != null && matchedWin && !matchedWin.focused) {
        await windowStep(session, { op: "focus", app: targetApp, windowId: wantedWindow }, generation, false).catch(() => undefined);
        await delay(90);
      }
      const pick = wantedWindow != null
        ? ["  try", `    set tw to first window whose id is ${wantedWindow}`, "  on error", "    set tw to front window", "  end try"]
        : ["  set tw to front window"];
      const script = [
        `tell application ${quotedApp}`,
        ...pick,
        `  set active tab index of tw to ${idx}`,
        '  return "ok"',
        "end tell",
      ].join("\n");
      const out = await execCancellable(session, generation, "/usr/bin/osascript", ["-e", script], 1_500)
        .then((s) => s.trim())
        .catch(() => "");
      if (out === "ok") {
        return { detail: `${targetApp} tab #${idx}${wantedWindow != null ? ` [wid=${wantedWindow}]` : ""}`, ...(wantedWindow != null ? { windowId: wantedWindow } : {}) };
      }
    }

    // Universal fallback for every tabbed app (Firefox, Arc, Dia, Finder, Terminal, VS Code, Windows/Linux):
    let focusedWin: ScreenControlWindowResult | null = null;
    if (wantedWindow != null || targetApp) {
      focusedWin = await windowStep(session, { op: "focus", ...(targetApp ? { app: targetApp } : {}), ...(wantedWindow != null ? { windowId: wantedWindow } : {}) }, generation, true);
      await delay(90);
    }
    const tabBound: BoundTarget | null = focusedWin || wantedWindow != null
      ? {
        app: focusedWin?.app || targetApp || undefined,
        owner: focusedWin?.targetContext?.owner,
        pid: focusedWin?.targetContext?.pid,
        windowId: focusedWin?.windowId ?? wantedWindow,
      }
      : null;
    const navMod = platform === "darwin" ? "cmd" : "control";
    await perform(session, { op: "press", key: String(Math.min(idx, 9)), modifiers: [navMod], intent: `switch to tab ${idx}` }, generation, undefined, tabBound);
    await delay(80);
    return {
      detail: `${targetApp || "window"} tab #${idx}${wantedWindow != null ? ` [wid=${wantedWindow}]` : ""}`,
      ...(wantedWindow != null ? { windowId: wantedWindow } : {}),
    };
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

  function input(call: ScreenControlCall, args: ScreenControlInputArgs): Promise<ScreenControlInputResult> {
    const session = sessionOf(call);
    return inTurn(session, async (generation) => ({
      done: true as const, op: args.op, reviewed: (await perform(session, args, generation)).reviewed,
      next: "Look again before you use another position: the screen may have changed.",
    }));
  }

  /**
   * Executes multiple screen-control steps in one in-process turn without extra LLM round-trips.
   * Every step still flows through `copilotRisk`, atomic shared-memory `gate`, and voice/human takeover checks.
   */
  function batch(
    call: ScreenControlCall,
    args: {
      steps: ReadonlyArray<ScreenControlBatchStep>;
      stopOnError?: boolean;
      finalLook?: boolean;
      scope?: ScreenControlLookScope;
      displayId?: number | null;
      /** Pins `look` steps and the final look to one exact window. */
      windowId?: number;
    },
  ): Promise<ScreenControlBatchResult> {
    const session = sessionOf(call);
    const steps = Array.isArray(args.steps) ? args.steps.slice(0, 48) : [];
    const stopOnError = args.stopOnError !== false;
    return inTurn(session, async (generation) => {
      const tStart = Date.now();
      const results: ScreenControlBatchStepResult[] = [];
      // Durable target binding for this batch: initialized from explicit `args.windowId` or a `scope === "window"`
      // capture (so pointer/keyboard actions calculated from a specific window can NEVER spill into another app!).
      const resolveWindowMeta = (wid: number | undefined): BoundTarget | null => {
        if (wid == null) return null;
        const w = session.look?.windows?.find((win) => win.windowId === wid);
        return w
          ? { app: w.app || undefined, owner: w.owner || undefined, pid: w.pid, windowId: w.windowId }
          : { windowId: wid };
      };
      // Durable target binding for this batch: when acting on coordinates from a `scope === "window"` capture,
      // bind to THAT captured window (not `args.windowId`, which pins the *post-batch* finalLook window!).
      let batchBound: BoundTarget | null =
        session.look?.scope === "window" && (session.look.windowId != null || session.look.owner || session.look.pid != null)
          ? {
            owner: session.look.owner,
            pid: session.look.pid,
            windowId: session.look.windowId,
          }
          : (args.windowId != null ? resolveWindowMeta(args.windowId) : null);

      for (let i = 0; i < steps.length; i++) {
        check(session, generation);
        const step = steps[i]!;
        const tStep = Date.now();
        try {
          if (isWindowOp(step.op)) {
            const windowArgs = step as Extract<ScreenControlBatchStep, { op: ScreenControlWindowArgs["op"] }>;
            let r = await windowStep(session, { op: windowArgs.op, app: windowArgs.app, placement: windowArgs.placement, windowId: windowArgs.windowId }, generation, true);
            if (!r) throw nativeProblem("app_missing");
            // Windows/Linux parity: if `open` or `new_window` carried `placement`, follow with `tile` on non-darwin.
            if (platform !== "darwin" && (windowArgs.op === "open" || windowArgs.op === "new_window") && windowArgs.placement && r.windowId != null) {
              const tiled = await windowStep(session, { op: "tile", app: r.app, placement: windowArgs.placement, windowId: r.windowId }, generation, false).catch(() => null);
              if (tiled) r = tiled;
            }
            // Update durable batch target binding on explicit window transitions!
            if (r.op === "quit" || r.op === "close" || r.op === "minimize") {
              batchBound = null;
            } else {
              batchBound = {
                app: r.app,
                owner: r.targetContext?.owner,
                pid: r.targetContext?.pid,
                windowId: r.windowId,
              };
            }
            // Brief settle (native helper already verified the window appeared/moved on screen).
            if (r.op !== "quit" && r.op !== "close") await delay(r.op === "open" || r.op === "new_window" ? 80 : 35);
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, detail: windowDetail(r.app, r),
              ...(r.windowId != null ? { windowId: r.windowId } : {}), ...(r.frame ? { frame: r.frame } : {}),
            });
          } else if (step.op === "navigate") {
            // Coalesce consecutive navigate steps targeting distinct windowIds into a universal fire-all-then-wait-once pipeline!
            const lookWins = session.look?.windows ?? [];
            const seenWids = new Set<number>();
            const parallelRun: Array<{
              stepIndex: number;
              step: Extract<ScreenControlBatchStep, { op: "navigate" }>;
              windowId: number;
              browserApp: string;
              targetUrl: string;
            }> = [];
            for (let j = i; j < steps.length; j++) {
              const cand = steps[j]!;
              if (cand.op !== "navigate") break;
              const wid = windowIdOf(cand.windowId);
              const rawUrl = cand.url.trim();
              if (wid == null || !rawUrl || seenWids.has(wid)) break;
              const browserApp = cand.app || lookWins.find((w) => w.windowId === wid)?.app || session.targetContext?.app || "Safari";
              seenWids.add(wid);
              parallelRun.push({
                stepIndex: j,
                step: cand,
                windowId: wid,
                browserApp,
                targetUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`,
              });
            }
            if (parallelRun.length >= 2) {
              const parRes = await navigatePipelinedBatch(session, parallelRun, generation, {
                displayId: args.displayId ?? null,
                scope: args.scope ?? "auto",
              });
              if (parRes) {
                results.push(...parRes);
                const lastNav = parRes[parRes.length - 1];
                if (lastNav?.windowId != null) batchBound = resolveWindowMeta(lastNav.windowId);
                i += parallelRun.length - 1;
                continue;
              }
            }
            const nav = await navigateStep(session, step, generation, { displayId: args.displayId ?? null, scope: args.scope ?? "auto" });
            if (nav.windowId != null) {
              batchBound = resolveWindowMeta(nav.windowId) ?? { windowId: nav.windowId, app: step.app };
            }
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, changed: nav.changed, detail: nav.detail,
              ...(nav.windowId != null ? { windowId: nav.windowId } : {}), ...(nav.frame ? { frame: nav.frame } : {}),
            });
          } else if (step.op === "switch_tab") {
            const sw = await switchTabStep(session, step, generation);
            if (sw.windowId != null) {
              batchBound = resolveWindowMeta(sw.windowId) ?? batchBound;
              // Safari/Chrome AppleScript tab switching runs in the background without raising the window;
              // if a subsequent step in this batch clicks/drags/types into it, focus it first so an overlapping
              // window (like CanaryChat or DAEX) can never intercept the input!
              const hasFollowupInput = steps.slice(i + 1).some((n) => n.op === "click" || n.op === "drag" || n.op === "type" || n.op === "press");
              if (hasFollowupInput) {
                await windowStep(session, { op: "focus", ...(step.app ? { app: step.app } : {}), windowId: sw.windowId }, generation, true);
                await delay(60);
              }
            }
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, detail: sw.detail,
              ...(sw.windowId != null ? { windowId: sw.windowId } : {}),
            });
          } else if (step.op === "click") {
            const res = await perform(session, {
              op: "click",
              target: step.target,
              button: step.button,
              count: step.count,
              modifiers: step.modifiers,
              intent: step.intent,
            }, generation, undefined, batchBound);
            // Lock subsequent type/press in this batch to the verified clicked window!
            if (res.targetWindowId != null || res.targetPid != null) {
              batchBound = {
                ...(batchBound ?? {}),
                ...(res.targetOwner ? { owner: res.targetOwner } : {}),
                ...(res.targetPid != null ? { pid: res.targetPid } : {}),
                ...(res.targetWindowId != null ? { windowId: res.targetWindowId } : {}),
              };
            }
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "hover") {
            const res = await perform(session, {
              op: "hover",
              target: step.target,
              intent: step.intent,
            }, generation, undefined, batchBound);
            await delay(120);
            check(session, generation);
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "type") {
            const res = await perform(session, { op: "type", text: step.text, intent: step.intent }, generation, undefined, batchBound);
            // When another step immediately follows `type` in the same batch (e.g. click next field or Tab),
            // let macOS IMK/WebKit finish flushing queued Unicode keystrokes so trailing chars never spill!
            if (i + 1 < steps.length) {
              await delay(140);
              check(session, generation);
            }
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed,
              detail: `len=${step.text.length}${res.targetWindowId != null ? ` wid=${res.targetWindowId}` : ""}${res.targetOwner ? ` owner=${res.targetOwner}` : ""}`,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "press") {
            const res = await perform(session, { op: "press", key: step.key, modifiers: step.modifiers, intent: step.intent }, generation, undefined, batchBound);
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed,
              detail: `key=${step.modifiers?.length ? `${step.modifiers.join("+")}+` : ""}${step.key}${res.targetWindowId != null ? ` wid=${res.targetWindowId}` : ""}${res.targetOwner ? ` owner=${res.targetOwner}` : ""}`,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "scroll") {
            const curLook = session.look ?? await takeLook(session, args.displayId ?? null, generation, args.scope ?? "auto");
            // Auto-focus ONLY the exact currently-captured window when it is visibly unfocused (never a stale
            // closed `session.targetContext.app`, which on macOS would reopen a 0-window app like Safari!).
            if (step.autoFocus !== false && curLook.windowId != null) {
              const curWin = curLook.windows?.find((w) => w.windowId === curLook.windowId);
              if (curWin && !curWin.focused) {
                await windowStep(session, { op: "focus", windowId: curLook.windowId }, generation).catch(() => undefined);
                await delay(80);
              }
            }
            const beforeHash = digest(await readFile(curLook.screenshotPath));
            const target: ScreenControlTarget = step.target ?? { x: Math.round(curLook.width / 2), y: Math.round(curLook.height / 2) };
            const res = await perform(session, {
              op: "scroll",
              target,
              dx: step.dx ?? 0,
              dy: step.dy ?? 8,
              intent: step.intent,
            }, generation, undefined, batchBound);
            await delay(140);
            const afterCap = await capture(session, curLook.displayId, generation, undefined, args.scope ?? "auto").catch(() => null);
            const changed = afterCap ? digest(await readFile(afterCap.screenshotPath)) !== beforeHash : undefined;
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed, changed,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "drag") {
            const res = await perform(session, { op: "drag", points: step.points, modifiers: step.modifiers, intent: step.intent }, generation, undefined, batchBound);
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep, reviewed: res.reviewed,
              ...(res.targetWindowId != null ? { targetWindowId: res.targetWindowId } : {}),
              ...(res.targetOwner ? { targetOwner: res.targetOwner } : {}),
            });
          } else if (step.op === "ring" || step.op === "arrow" || step.op === "ripple") {
            const ann = await draw(session, {
              kind: step.op,
              target: step.target,
              width: step.width,
              height: step.height,
              label: step.label,
              tone: step.tone,
              id: step.id,
            }, generation);
            results.push({ step: i, op: step.op, ok: ann.visible, ms: Date.now() - tStep, detail: ann.id ?? ann.state });
          } else if (step.op === "say") {
            session.native.stage({ type: "say", label: step.label, displayId: session.look?.displayId });
            results.push({ step: i, op: step.op, ok: true, ms: Date.now() - tStep, detail: step.label });
          } else if (step.op === "clear") {
            session.native.stage(step.id ? { type: "clear", id: step.id } : { type: "clear" });
            results.push({ step: i, op: step.op, ok: true, ms: Date.now() - tStep });
          } else if (step.op === "wait") {
            await delay(Math.min(Math.max(step.ms, 20), 5_000));
            results.push({ step: i, op: step.op, ok: true, ms: Date.now() - tStep });
          } else if (step.op === "settle") {
            const maxMs = Math.min(Math.max(step.timeoutMs ?? 1500, 150), 5_000);
            const deadline = Date.now() + maxMs;
            let prevHash: string | null = null;
            let changed = false;
            while (Date.now() < deadline) {
              await delay(220);
              check(session, generation);
              const snap = await capture(session, args.displayId ?? session.look?.displayId ?? null, generation, undefined, args.scope ?? "auto").catch(() => null);
              if (!snap) break;
              const h = digest(await readFile(snap.screenshotPath));
              if (prevHash && h === prevHash) break;
              if (prevHash && h !== prevHash) changed = true;
              prevHash = h;
            }
            results.push({ step: i, op: step.op, ok: true, ms: Date.now() - tStep, changed });
          } else if (step.op === "look") {
            const fresh = await takeLook(session, args.displayId ?? null, generation, step.scope ?? args.scope ?? "auto", step.windowId ?? args.windowId);
            results.push({
              step: i, op: step.op, ok: true, ms: Date.now() - tStep,
              detail: `${fresh.width}x${fresh.height} el=${fresh.elements.length} txt=${fresh.texts.length} win=${fresh.windows?.length ?? 0}`,
              ...(fresh.windowId != null ? { windowId: fresh.windowId } : {}),
            });
          } else if (step.op === "copy_screenshot") {
            const prevLook = session.look;
            const priorBatchMutated = results.some(
              (r) =>
                r.ok &&
                r.op !== "look" &&
                r.op !== "wait" &&
                r.op !== "settle" &&
                r.op !== "ring" &&
                r.op !== "arrow" &&
                r.op !== "ripple" &&
                r.op !== "say" &&
                r.op !== "clear" &&
                r.op !== "copy_screenshot",
            );
            // If an earlier step mutated the screen (e.g. `[scroll/open/click, copy_screenshot]`),
            // capture a fresh screenshot so we never silently crop the stale pre-action frame!
            const curLook =
              !prevLook || prevLook.acted || priorBatchMutated
                ? await capture(
                    session,
                    args.displayId ?? prevLook?.displayId ?? null,
                    generation,
                    undefined,
                    args.scope ?? "auto",
                    batchBound?.windowId ?? args.windowId,
                  )
                : prevLook;
            if (!curLook.screenshotPath) throw new ScreenControlError("screen_control_look_first", "Run look first before copying a screenshot.");
            let savePath: string | undefined;
            if (step.saveToDesktop) {
              const rawName = (step.filename ?? `Screenshot-${Date.now()}`).replace(/[^a-zA-Z0-9._ -]/g, "_").replace(/^\.+/, "").trim() || `Screenshot-${Date.now()}`;
              const safeName = rawName.toLowerCase().endsWith(".png") ? rawName : `${rawName}.png`;
              savePath = path.join(os.homedir(), "Desktop", safeName);
            }
            let r = step.region;
            if (r && prevLook && prevLook !== curLook && prevLook.width > 0 && prevLook.height > 0 && (prevLook.width !== curLook.width || prevLook.height !== curLook.height)) {
              const sx = curLook.width / prevLook.width;
              const sy = curLook.height / prevLook.height;
              r = { x: r.x * sx, y: r.y * sy, width: r.width * sx, height: r.height * sy };
            }
            const reply = await session.native.ask({
              type: "copy_screenshot",
              path: curLook.screenshotPath,
              ...(r ? { x: Math.max(0, Math.round(r.x)), y: Math.max(0, Math.round(r.y)), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) } : {}),
              ...(savePath ? { savePath } : {}),
            }, 10_000);
            if (!reply.ok) throw nativeProblem(reply.code);
            const w = Number(reply.width || curLook.width);
            const h = Number(reply.height || curLook.height);
            results.push({
              step: i,
              op: step.op,
              ok: true,
              ms: Date.now() - tStep,
              detail: `Copied ${w}x${h} PNG screenshot to clipboard${savePath ? ` and saved to ${savePath}` : ""}`,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({ step: i, op: step.op, ok: false, ms: Date.now() - tStep, error: msg });
          if (stopOnError) break;
        }
      }

      let finalLook: ScreenControlLook | undefined;
      if (args.finalLook !== false) {
        const lastOk = results[results.length - 1];
        // Brief settle after click/type/press so UI transitions (Like icon fill, chat send, menu open) render before finalLook!
        if (lastOk?.ok && (lastOk.op === "click" || lastOk.op === "press" || lastOk.op === "type")) {
          await delay(140);
          check(session, generation);
        }
        let fresh = await takeLook(session, args.displayId ?? session.look?.displayId ?? null, generation, args.scope ?? "auto", args.windowId);
        // When a batch's click/press opened a same-PID modal sheet/dialog (e.g. Cmd+S -> NSSavePanel) that took focus
        // from the pinned `args.windowId`, follow focus to that new same-PID window so the next turn sees & binds it!
        if (args.windowId != null && fresh.scope === "window" && fresh.windows?.length && results.some((r) => r.ok && (r.op === "click" || r.op === "press"))) {
          const samePidFocused = fresh.windows.find(
            (w) => w.focused && w.windowId !== args.windowId && ((fresh.pid != null && w.pid === fresh.pid) || (!!fresh.owner && w.owner.toLowerCase() === fresh.owner.toLowerCase())),
          );
          if (samePidFocused) {
            fresh = await takeLook(session, args.displayId ?? fresh.displayId ?? null, generation, "window", samePidFocused.windowId).catch(() => fresh);
          }
        }
        // When a batch navigated a browser tab and the initial capture caught an unhydrated SPA shell
        // (e.g. X/Twitter, Notion, Linear splash screen with sparse AX/OCR), wait once for hydration.
        if (results.some((r) => r.ok && r.op === "navigate") && fresh.elements.length < 18 && fresh.texts.length < 22) {
          await delay(550);
          check(session, generation);
          fresh = await takeLook(session, args.displayId ?? fresh.displayId ?? null, generation, args.scope ?? "auto", args.windowId ?? fresh.windowId).catch(() => fresh);
        }
        const { boxes: _boxes, screen: _screen, at: _at, acted: _acted, ...seen } = fresh;
        finalLook = seen;
      }

      return {
        ok: results.every((r) => r.ok),
        completedCount: results.filter((r) => r.ok).length,
        totalMs: Date.now() - tStart,
        results,
        ...(finalLook ? { look: finalLook } : {}),
      };
    });
  }

  // Verify a direct goal using the same evidence that located the target.
  // Never repeat an unconfirmed click or count a provider timeout as a change.
  async function directClick(session: Session, target: ScreenControlTarget, hit: Located, generation: number): Promise<ReflexResult & { detail?: string }> {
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
  function runGoal(call: ScreenControlCall, args: { goal: string; maxSteps: number; displayId?: number | null }, services: ScreenControlGoalServices): Promise<ReflexResult & { detail?: string }> {
    const session = sessionOf(call);
    const goal = args.goal.trim();
    const direct = /^(?:please )?(click|tap|highlight|ring)\s+(.+)$/i.exec(goal);
    const drawOnly = direct && /^(highlight|ring)$/i.test(direct[1]!);
    if (!drawOnly && session.mode === "teach") throw new ScreenControlError("screen_control_teach_no_input", "Teaching only draws. Start again with `--mode assist` or `--mode drive` to act.");
    return inTurn<ReflexResult & { detail?: string }>(session, async (generation) => {
      const app = /^(?:please )?(open|switch to|focus)\s+(.+)$/i.exec(goal);
      const unquote = (name: string) => name.replace(/^["“](.+)["”]$/, "$1");
      if (app) {
        const rawTarget = unquote(app[2]!.trim());
        const urlWithBrowser = /^(\S+)\s+in\s+(.+)$/i.exec(rawTarget);
        const directUrl = extractUrlTarget(urlWithBrowser ? urlWithBrowser[1]! : rawTarget);
        if (directUrl) {
          throw new ScreenControlError(
            "screen_control_invalid",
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
        if (hit && hit.enabled === false) throw new ScreenControlError("screen_control_target_refused", "That control is disabled.");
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
    window(call: ScreenControlCall, args: ScreenControlWindowArgs) {
      const session = sessionOf(call);
      return inTurn(session, async (generation) => {
        const result = await windowStep(session, args, generation, true);
        if (!result) throw nativeProblem("app_missing");
        return result;
      });
    },
    clear,
    input,
    batch,
    reviewDecision,
    do: runGoal,

    setTheme(call: ScreenControlCall, theme: { accentHex?: string | null; scoutName?: string | null }): void {
      const session = machine.session;
      if (!session || (call.chatSessionId && session.chat !== call.chatSessionId)) return;
      session.native.stage({
        type: "theme",
        ...(theme.accentHex ? { accentHex: theme.accentHex } : {}),
        ...(theme.scoutName ? { scoutName: theme.scoutName } : {}),
      });
    },

    stop(call: ScreenControlCall, options: { person?: boolean } = {}): ScreenControlStatus {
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

const WINDOW_OPS = new Set<string>(["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"]);

function isWindowOp(op: string): op is ScreenControlWindowArgs["op"] {
  return WINDOW_OPS.has(op);
}

function isRegion(value: unknown): value is ScreenControlWindowRegion {
  return value === "left" || value === "right" || value === "center" || value === "full";
}

/** A Quartz window number: a positive 32-bit whole number. */
function windowIdOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xFFFF_FFFF ? value : undefined;
}

function rectOf(raw: unknown): ScreenControlDisplayBounds | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { x, y, width, height } = raw as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  if ((width as number) <= 0 || (height as number) <= 0) return undefined;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/** The helper's window map, read defensively: a malformed entry is dropped, never guessed. */
function desktopWindows(raw: unknown): ScreenControlDesktopWindow[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ScreenControlDesktopWindow[] = [];
  for (const item of raw.slice(0, 24)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const windowId = windowIdOf(rec.windowId);
    const frame = rectOf(rec);
    if (windowId == null || !frame || typeof rec.pid !== "number") continue;
    out.push({
      windowId,
      pid: rec.pid,
      app: typeof rec.app === "string" ? rec.app : "",
      owner: typeof rec.owner === "string" ? rec.owner : "",
      title: typeof rec.title === "string" ? rec.title : "",
      ...frame,
      region: isRegion(rec.region) ? rec.region : "center",
      focused: rec.focused === true,
      fullScreen: rec.fullScreen === true,
      ...(typeof rec.displayId === "number" ? { displayId: rec.displayId } : {}),
    });
  }
  return out;
}

/** `[wid=12345 @ left 1280x1415]`, so a batch's caller sees which exact window a step ended on. */
function windowTag(r: { windowId?: number; region?: string; frame?: ScreenControlDisplayBounds; windowCount?: number }): string {
  if (r.windowId == null) return r.windowCount === 0 ? "[no window]" : "";
  const size = r.frame ? ` ${Math.round(r.frame.width)}x${Math.round(r.frame.height)}` : "";
  return `[wid=${r.windowId}${r.region || size ? ` @${r.region ? ` ${r.region}` : ""}${size}` : ""}]`;
}

function windowDetail(app: string, r: Parameters<typeof windowTag>[0]): string {
  const tag = windowTag(r);
  return tag ? `${app} ${tag}` : app;
}

/** The browser's URL shows the navigation: the same site, matching requested query params/path, and a new address unless it already was that page. */
function urlReflects(current: string, target: string, before: string): boolean {
  const parse = (url: string) => {
    try {
      const u = new URL(url);
      return {
        host: u.hostname.replace(/^www\./i, "").toLowerCase(),
        path: u.pathname.replace(/\/+$/, ""),
        params: u.searchParams,
      };
    } catch {
      return null;
    }
  };
  const now = parse(current);
  const want = parse(target);
  if (!now || !want) return false;
  const sameSite = now.host === want.host || now.host.endsWith(`.${want.host}`) || want.host.endsWith(`.${now.host}`);
  if (!sameSite) return false;
  // If the requested target URL specifies query parameters (e.g. google.com/search?q=foo), require those
  // query keys/values to appear so a bare homepage (google.com/) never falsely satisfies a search navigation!
  for (const [k, v] of want.params.entries()) {
    const curVal = now.params.get(k);
    if (curVal == null) return false;
    if (v && curVal.toLowerCase() !== v.toLowerCase()) return false;
  }
  const was = parse(before);
  const alreadyThere =
    !!was
    && was.host === want.host
    && was.path === want.path
    && Array.from(want.params.entries()).every(([k, v]) => (was.params.get(k) ?? "").toLowerCase() === v.toLowerCase());
  return current !== before || alreadyThere;
}

function middleOf(screen: Rect | undefined): Point {
  return screen ? { x: screen.x + screen.width / 2, y: screen.y + screen.height / 2 } : { x: 400, y: 300 };
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64");
}

