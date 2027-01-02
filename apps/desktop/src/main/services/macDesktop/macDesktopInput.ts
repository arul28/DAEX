/**
 * The observation and input half of the Mac Desktop service.
 *
 * Owns the one path a frame is captured on, how a target becomes a driver
 * payload, who a call claims to be for the lease check, and the eight acting
 * commands built on top of that — observe, click, type, press, scroll, drag,
 * move, wait and screenshot.
 *
 * Split out of `macDesktopService.ts` as pure code motion, with the same deps
 * shape `macDesktopStreaming.ts` uses: the service passes its registries and its
 * gates in, and keeps the API surface.
 */

import type { DemoTrackEventKind } from "../../../shared/demoVideo/demoContract";
import { demoTrackRegistry } from "../demoVideo/demoTrackRegistry";
import { demoTypedLabelForField } from "../demoVideo/demoTrackTargets";
import { demoTypingPace } from "../demoVideo/demoPacing";
import {
  macDesktopNextStep,
  macDesktopOffDisplayRefusalMessage,
  macDesktopRefusedNextStep,
  macDesktopWindowDragNextStep,
} from "./macDesktopNextStep";
import { macDesktopDemoKey } from "./macDesktopRecording";
import { MAC_DESKTOP_ANONYMOUS_HOLDER_ID } from "./macDesktopLeaseFlow";
import {
  MAC_DESKTOP_INPUT_LEASE_REQUIRED_CODE,
  MAC_DESKTOP_OBSERVATION_ELEMENT_LIMIT,
  MAC_DESKTOP_UNSUPPORTED_PLATFORM_CODE,
  MAC_DESKTOP_USER_HAS_CONTROL_CODE,
  isMacDesktopInputMode,
  WINDOWS_DESKTOP_MAX_TYPED_CHARS,
  desktopSeatKind,
  windowsDesktopTypeTimeoutMs,
  type DesktopSeatKind,
  type DesktopSeatProvider,
  type MacDesktopClickArgs,
  type MacDesktopDisplay,
  type MacDesktopDragArgs,
  type MacDesktopElement,
  type MacDesktopEventPayload,
  type MacDesktopInputMode,
  type MacDesktopInputResult,
  type MacDesktopMoveArgs,
  type MacDesktopPointerButtonArgs,
  type MacDesktopObservation,
  type MacDesktopObserveArgs,
  type MacDesktopRealInputCommand,
  type MacDesktopPressArgs,
  type MacDesktopReleaseInputArgs,
  type MacDesktopScreenshotArgs,
  type MacDesktopScreenshotResult,
  type MacDesktopScrollArgs,
  type MacDesktopTarget,
  type MacDesktopTypeArgs,
  type MacDesktopWaitArgs,
  type MacDesktopWaitResult,
  type MacDesktopWindow,
} from "../../../shared/types/macDesktop";
import {
  agentEffectElementKey,
  compareAgentEffectFingerprints,
  type AgentEffectFingerprint,
} from "../../../shared/agentObservation";
import type { ComputerUseActionEffect } from "../../../shared/types/agentObservation";
import {
  keyMayBuy,
  purchaseStepFor,
  takesPayment,
  type PurchaseCheck,
  type PurchaseStep,
} from "../../../shared/purchaseGuard";
import { sleep } from "../shared/utils";
import type { Logger } from "../logging/logger";
import {
  backgroundRefusal,
  postedAnyway,
  postedAnywayNextStep,
  reportBackgroundDelivery,
  type BackgroundDelivery,
} from "./macDesktopBackgroundInput";
import { MAC_DESKTOP_GESTURE_IN_FLIGHT_CODE } from "./macDesktopDriverClient";
import type { MacDesktopLeaseRegistry } from "./macDesktopLease";
import type { MacDesktopObservations } from "./macDesktopObservations";
import type { MacDesktopOwnershipRegistry } from "./macDesktopOwnership";
import { asNullableString, asNumber, asRecord, asWalkStop, asWindows } from "./macDesktopSeatProvider";

/** An observation asking for more than this is clamped. */
const MAX_OBSERVATION_LIMIT = MAC_DESKTOP_OBSERVATION_ELEMENT_LIMIT;

/** How long a refused `wait` sits out a real gesture before asking again. */
const GESTURE_RETRY_DELAY_MS = 250;

/**
 * The driver's "not while the mouse button is down" refusal for `wait`.
 *
 * Matched on the code rather than the message: it is the one driver failure
 * that is worth retrying instead of surfacing, because the gesture that caused
 * it ends on its own.
 */
const isGestureInFlight = (error: unknown): boolean =>
  asRecord(error).code === MAC_DESKTOP_GESTURE_IN_FLIGHT_CODE;

const DEFAULT_WAIT_TIMEOUT_MS = 10_000;

/** The driver client's "did not answer in time", as opposed to a refusal. */
const isDriverRequestTimeout = (error: unknown): boolean =>
  error instanceof Error && /did not answer .* in \d+ms/.test(error.message);
const MAX_WAIT_TIMEOUT_MS = 120_000;

/**
 * A DAEX Cloud Mac observes its shared primary display, where Xcode's own
 * "Welcome to Xcode" window sits in the background on a fresh computer. Its
 * elements were about a quarter of every observation's tokens, so an
 * observation leaves it out unless the lane opened it or asked for it.
 */
function isStrayCloudMacWindow(window: MacDesktopWindow): boolean {
  return window.bundleId === "com.apple.dt.Xcode" && /^welcome to xcode\b/i.test(window.title?.trim() ?? "");
}

/**
 * An observation without its stray windows (see `isStrayCloudMacWindow`) and
 * their elements. `isOwned` keeps a window a lane holds, or one of a process
 * a lane launched; each window left out gets a warning naming its id.
 */
function dropStrayCloudMacWindows(
  observed: { windows: MacDesktopWindow[]; elements: MacDesktopElement[]; elementCount: number },
  isOwned: (window: MacDesktopWindow) => boolean,
): { windows: MacDesktopWindow[]; elements: MacDesktopElement[]; elementCount: number; warnings: string[] } {
  const strays = observed.windows.filter((window) => isStrayCloudMacWindow(window) && !isOwned(window));
  if (!strays.length) return { ...observed, warnings: [] };
  const strayIds = new Set(strays.map((window) => window.id));
  const elements = observed.elements.filter((element) => element.windowId == null || !strayIds.has(element.windowId));
  return {
    windows: observed.windows.filter((window) => !strayIds.has(window.id)),
    elements,
    elementCount: Math.max(elements.length, observed.elementCount - (observed.elements.length - elements.length)),
    warnings: strays.map((stray) =>
      `Left out Xcode's Welcome window (#${stray.id}), which no lane opened; observe with --window ${stray.id} to see it.`),
  };
}

/** The active macOS out-of-process Open/Save panel window in an observation, if any. */
function findOpenSavePanelWindow(observation: MacDesktopObservation | null | undefined): MacDesktopWindow | null {
  if (!observation?.windows?.length) return null;
  for (let i = observation.windows.length - 1; i >= 0; i -= 1) {
    const win = observation.windows[i];
    if (!win || win.minimized) continue;
    if (win.bundleId?.startsWith("com.apple.appkit.xpc.openAndSavePanelService")) {
      return win;
    }
  }
  return null;
}

/**
 * An observation as an action-effect fingerprint: the parked windows, the
 * focused element, and every listed element's role, name, value and rounded
 * frame. Handles and indexes are left out — they are new in every observation.
 */
export function macDesktopEffectFingerprint(observation: MacDesktopObservation): AgentEffectFingerprint {
  const focused = observation.elements.find((element) => element.focused) ?? null;
  return {
    windows: observation.windows
      .map((window) => `${window.id}:${window.title ?? ""}:${window.minimized ? "min" : ""}`)
      .sort()
      .join("|"),
    focus: focused
      ? [focused.role, focused.title ?? "", focused.label ?? "", focused.identifier ?? "", focused.windowId ?? ""].join("|")
      : null,
    elementCount: observation.elementCount,
    elements: observation.elements.map((element) =>
      agentEffectElementKey({
        role: element.subrole ? `${element.role}/${element.subrole}` : element.role,
        label: element.title ?? element.label,
        value: element.value,
        text: element.identifier,
        disabled: !element.enabled,
        frame: element.frame,
      })),
    truncated: observation.truncated,
  };
}

/**
 * Did the action change the accessibility tree?
 *
 * The comparison is against the observation the target was resolved against,
 * which is the newest one this process holds for the lane. That is the right
 * "before" for an agent that observes, then acts. It is not a fresh read, so a
 * lane with no observation yet answers `not_checked` instead of guessing.
 */
export function macDesktopActionEffect(
  before: MacDesktopObservation | null,
  after: MacDesktopObservation,
): ComputerUseActionEffect {
  return compareAgentEffectFingerprints(
    before ? macDesktopEffectFingerprint(before) : null,
    macDesktopEffectFingerprint(after),
    { missingReason: "there was no earlier observation of this lane to compare with" },
  );
}

export type MacDesktopInputDeps = {
  now: () => number;
  logger?: Logger | null;
  /**
   * The seat's host. A Windows private seat is a separate session with its own
   * pointer and keyboard, so real input there needs no lease; a local Mac
   * display and a Windows shared seat share the one real pointer with the user.
   */
  platform?: NodeJS.Platform;
  /** True on a DAEX Cloud Mac: the lane owns the whole Mac, so real input needs no user card. */
  isCloudMac?: boolean;
  /**
   * DAEX Cloud Mac: grants real input to the acting caller and pushes the lease
   * to the Mac driver without asking the user, while still respecting human takeover.
   */
  takeCloudMacLease: (laneId: string, holderId: string) => Promise<void>;
  /**
   * Windows shared seat: the user's consent to the shared seat covers real
   * input for this lane, so the acting chat takes the lane's lease here rather
   * than asking again. Refuses while another lane's shared seat is driving the
   * same main desktop. Called only for a Windows shared seat.
   */
  takeSharedSeatLease: (laneId: string, holderId: string) => Promise<void>;
  emit: (payload: MacDesktopEventPayload) => void;
  /** Starts the backend if needed. Throws the same errors the service does. */
  ensureProvider: () => Promise<DesktopSeatProvider>;
  activeProvider?: () => DesktopSeatProvider | null;
  /** Throws `MAC_DESKTOP_NO_DISPLAY`; the display is what sizes a fallback. */
  requireDisplay: (laneId: string) => MacDesktopDisplay;
  assertPermission: (which: "screenRecording" | "accessibility") => void;
  observations: MacDesktopObservations;
  ownership: MacDesktopOwnershipRegistry;
  leases: MacDesktopLeaseRegistry;
  /** `streamServer.noteActivity`: a driven display is a watched display. */
  noteStreamActivity: (laneId: string) => void;
  /** Maps a driver/ownership/observation error onto the service's error type. */
  toServiceError: (error: unknown) => Error;
  /** Mints the service's own error, so this module owns no error class. */
  serviceError: (code: string, message: string) => Error;
  /**
   * An acting command succeeded for a caller that is not a human takeover.
   * No id: the service's analytics emitter is the only consumer.
   */
  onAgentActed?: (() => void) | null;
  /** Age in ms of the newest frame-ring sample for a lane, or null. */
  frameAgeMs?: ((laneId: string) => number | null) | null;
};

export function createMacDesktopInput(deps: MacDesktopInputDeps) {
  const { observations, ownership, leases } = deps;
  const now = deps.now;

  async function observeInternal(
    args: Omit<MacDesktopObserveArgs, "includeScreenshot"> & {
      includeScreenshot?: boolean;
      caption?: string | null;
      /**
       * A watch probe's read: not retained for element handles, not counted
       * as use of the lane and not emitted, so a watch can never expire the
       * handles an agent is about to click.
       */
      background?: boolean;
    },
    maxLimit = MAX_OBSERVATION_LIMIT,
  ): Promise<MacDesktopObservation> {
    const observeStartedMs = now();
    const laneId = args.laneId.trim();
    const display = deps.requireDisplay(laneId);
    const seat = await deps.ensureProvider();
    const capture = Boolean(args.map || args.includeScreenshot);
    if (capture) deps.assertPermission("screenRecording");
    const limit = Math.max(1, Math.min(maxLimit, Math.round(args.limit ?? maxLimit)));
    // Frames go to the one root `workToolsStateService.readObservationPreview`
    // will serve from, per lane, with the sidecar that binds the frame to its
    // lane — a frame written anywhere else is a frame the phone cannot show.
    const stem = `${now()}-${Math.random().toString(36).slice(2, 8)}`;
    const screenshotPath = capture ? observations.observationPath(laneId, stem, "png") : null;
    const mapPath = args.map ? observations.observationPath(laneId, `${stem}-map`, "png") : null;
    const reply = await seat.observe({
      laneId,
      windowId: args.windowId ?? null,
      limit,
      map: Boolean(args.map),
      screenshotPath,
      ...(mapPath ? { mapPath } : {}),
      ...(args.caption ? { caption: args.caption } : {}),
    });
    const elements = Array.isArray(reply.elements) ? reply.elements as MacDesktopElement[] : [];
    // The Linux helper's durations and frame path (`shm`, `get_image`,
    // `unchanged`, `same_pixels`): numbers and a word, never screen content.
    const timings = asRecord(reply.timings);
    if (typeof timings.totalMs === "number") {
      deps.logger?.debug("mac_desktop.observe_timings", {
        platform: deps.platform ?? null,
        walkMs: asNumber(timings.walkMs, 0),
        captureMs: typeof timings.captureMs === "number" ? timings.captureMs : null,
        totalMs: timings.totalMs,
        frame: asNullableString(timings.frame),
        elements: elements.length,
      });
    }
    // An older driver sends no origin; the display record has it, and moves
    // with every `display-moved`.
    const replyDisplay = asRecord(reply.display);
    const replyOrigin = asRecord(replyDisplay.origin);
    const replyBounds = asRecord(replyDisplay.bounds);
    const origin = {
      x: asNumber(replyOrigin.x, display.origin?.x ?? 0),
      y: asNumber(replyOrigin.y, display.origin?.y ?? 0),
    };
    // Cloud Mac: leave out background windows no lane opened, unless the
    // agent named one (`--window`).
    const observed = { windows: asWindows(reply.windows), elements, elementCount: asNumber(reply.elementCount, elements.length) };
    const { windows, elements: observedElements, elementCount, warnings: strayWarnings } = deps.isCloudMac && args.windowId == null
      ? dropStrayCloudMacWindows(observed, (window) =>
        ownership.laneForWindow(window.id) != null || ownership.laneForProcess(window.pid) != null)
      : { ...observed, warnings: [] };
    if (strayWarnings.length) {
      deps.logger?.debug("mac_desktop.observe_stray_windows_dropped", {
        windows: strayWarnings.length,
        elements: elements.length - observedElements.length,
      });
    }
    const replyWarnings = Array.isArray(reply.warnings)
      ? reply.warnings.filter((line): line is string => typeof line === "string" && line.length > 0)
      : [];
    const warnings = [...replyWarnings, ...strayWarnings];
    const observation: MacDesktopObservation = {
      ...(reply.guardedPress === true ? { guardedPress: true } : {}),
      ...(typeof reply.frameHash === "string" ? { frameHash: reply.frameHash } : {}),
      id: asNullableString(reply.id) ?? `obs-${Math.random().toString(36).slice(2, 10)}`,
      laneId,
      capturedAt: asNullableString(reply.capturedAt) ?? new Date(now()).toISOString(),
      screenshotPath: capture && !reply.captureError ? asNullableString(reply.screenshotPath) ?? screenshotPath : null,
      mapPath: asNullableString(reply.mapPath),
      display: {
        width: asNumber(replyDisplay.width, display.width),
        height: asNumber(replyDisplay.height, display.height),
        scale: asNumber(replyDisplay.scale, display.scale),
        origin,
        bounds: {
          x: asNumber(replyBounds.x, origin.x),
          y: asNumber(replyBounds.y, origin.y),
          width: asNumber(replyBounds.width, display.width),
          height: asNumber(replyBounds.height, display.height),
        },
      },
      windows,
      elements: observedElements,
      elementCount,
      truncated: reply.truncated === true || elementCount > observedElements.length,
      truncatedReason: asWalkStop(reply.truncatedReason),
      stalledApps: Array.isArray(reply.stalledApps)
        ? reply.stalledApps.filter((app): app is string => typeof app === "string" && app.length > 0)
        : [],
      ...(warnings.length ? { warnings } : {}),
      caption: asNullableString(reply.caption) ?? args.caption?.trim() ?? null,
      ...(deps.platform ? { platform: deps.platform } : {}),
      ...(display.seatMode ? { seatMode: display.seatMode } : {}),
    };
    const { bounds, width, height } = observation.display;
    const replyWindowBounds = asRecord(reply.windowBounds);
    const parsedReplyWindowBounds = typeof replyWindowBounds.width === "number"
      && replyWindowBounds.width > 0
      && typeof replyWindowBounds.height === "number"
      && replyWindowBounds.height > 0
      ? {
        x: asNumber(replyWindowBounds.x, 0),
        y: asNumber(replyWindowBounds.y, 0),
        width: replyWindowBounds.width,
        height: replyWindowBounds.height,
      }
      : null;
    // Prefer the driver's exact capture rectangle (`reply.windowBounds`) over the
    // logical window frame so clipped Linux crops and Windows GetWindowRect
    // captures map window-local image points back to desktop coordinates cleanly.
    const windowFrame = parsedReplyWindowBounds
      ?? (args.windowId != null ? (windows.find((window) => window.id === args.windowId)?.frame ?? null) : null);
    const captureWidth = capture && windowFrame ? windowFrame.width : bounds?.width;
    const replyScale = typeof reply.screenshotScale === "number" && Number.isFinite(reply.screenshotScale) && reply.screenshotScale > 0
      ? reply.screenshotScale
      : null;
    const observeMs = Math.max(0, now() - observeStartedMs);
    const frameAgeMs = deps.frameAgeMs ? deps.frameAgeMs(laneId) : null;
    Object.assign(observation, {
      displayBounds: bounds,
      ...(windowFrame ? { windowBounds: windowFrame } : {}),
      screenshotSize: { width, height },
      screenshotScale: replyScale ?? (captureWidth && captureWidth > 0 ? width / captureWidth : display.scale),
      coordinateSpace: windowFrame && capture
        ? `window-local image, add (${windowFrame.x},${windowFrame.y}) for global input`
        : deps.platform === "darwin" ? "global points" : "desktop pixels",
      observeMs,
      frameAgeMs,
    });
    if (observation.screenshotPath) observations.writeObservationSidecar({
      imagePath: observation.screenshotPath,
      laneId,
      capturedAt: observation.capturedAt,
      caption: observation.caption,
    });
    if (observation.mapPath) {
      observations.writeObservationSidecar({
        imagePath: observation.mapPath,
        laneId,
        capturedAt: observation.capturedAt,
        caption: observation.caption,
      });
    }
    if (!args.background) publishObservation(observation, args.windowId);
    return observation;
  }

  function publishObservation(observation: MacDesktopObservation, windowId?: number | null) {
    const { laneId } = observation;
    observations.remember(observation);
    ownership.touchDisplay(laneId);
    // Only a full display read can tell us which *other* windows closed.
    if (windowId == null) ownership.reconcileWindows(laneId, observation.windows);
    deps.emit({ type: "observation", laneId, observation });
  }

  /** Only consult the full window list before a would-be success. The scoped
   * observation intentionally omits peer windows and their contents. */
  async function windowWaitUncertainty(
    observation: MacDesktopObservation,
    target: MacDesktopWindow,
    scope: Set<number>,
    hit: MacDesktopElement | null,
  ): Promise<string | null> {
    const linux = deps.platform === "linux";
    if (!linux && (deps.platform !== "darwin" || hit)) return null;
    const windows = await (await deps.ensureProvider()).listWindows({ laneId: observation.laneId });
    const current = windows.find((win) => win.id === target.id && win.pid === target.pid);
    if (!current || current.minimized) return "The selected window is no longer visible.";
    if (!linux) {
      // An Open/Save service can run in a different process. Its presence
      // is not proof that its controls belong to the requested window.
      const missing = windows.some((w) => !w.minimized && !scope.has(w.id) && (
        (w.sheetOf != null && scope.has(w.sheetOf)) || (w.pid === target.pid && w.layer === 8)
        || w.bundleId?.startsWith("com.apple.appkit.xpc.openAndSavePanelService")));
      return missing ? "A dialog is outside this read. Wait on its window ID directly." : null;
    }
    // Linux maps AT-SPI elements by centre point and process. Two windows
    // of the same process can therefore claim the same label.
    const f = target.frame;
    if (current.frame.x !== f.x || current.frame.y !== f.y
      || current.frame.width !== f.width || current.frame.height !== f.height) {
      return "The selected window moved during the read.";
    }
    // display.width/height can describe just the window crop.
    const bounds = observation.display.bounds;
    if (!hit && (!bounds || f.x < bounds.x || f.y < bounds.y || f.x + f.width > bounds.x + bounds.width
      || f.y + f.height > bounds.y + bounds.height)) {
      return "Move the selected window fully onto the display before checking absence.";
    }
    if (hit && hit.pid && target.pid && hit.pid !== target.pid) return "The label belongs to another process.";
    const ambiguous = windows.some((w) => {
      if (w.id === target.id || w.minimized || (w.pid && target.pid && w.pid !== target.pid && (!hit || hit.pid))) return false;
      const b = w.frame;
      if (hit) return hit.center.x >= b.x && hit.center.x < b.x + b.width
        && hit.center.y >= b.y && hit.center.y < b.y + b.height;
      return f.x < b.x + b.width && b.x < f.x + f.width && f.y < b.y + b.height && b.y < f.y + f.height;
    });
    return ambiguous ? "Overlapping windows make the label ambiguous. Separate them before waiting." : null;
  }

  const globalPoint = (laneId: string, x: number, y: number, local = false) => {
    const display = deps.requireDisplay(laneId);
    const { x: left, y: top } = display.origin ?? { x: 0, y: 0 };
    const global = local ? { x: left + x, y: top + y } : { x, y };
    const inside = (dx: number, dy: number) => dx >= 0 && dy >= 0 && dx < display.width && dy < display.height;
    if (!inside(global.x - left, global.y - top)) {
      const hint = !local && inside(x, y) ? " Use --local for display-local input." : "";
      throw deps.serviceError("MAC_DESKTOP_INVALID_ARGUMENT",
        `Point (${x}, ${y}) is outside the lane display (global origin ${left},${top}, ${display.width}x${display.height}).${hint} Divide screenshot pixels by screenshotScale before using --local.`);
    }
    return global;
  };

  /**
   * Turns a target into a driver payload.
   *
   * `handle` resolves locally, because only this process knows which
   * observation a handle belongs to and a stale one must be refused before the
   * driver is asked to click anything.
   */
  const resolveTarget = (laneId: string, target: MacDesktopTarget): {
    payload: Record<string, unknown>;
    element: MacDesktopElement | null;
    needsPointer: boolean;
  } => {
    const handle = target.handle?.trim();
    if (handle) {
      const { element } = observations.resolveHandle(laneId, handle);
      if (target.windowId != null && target.windowId !== element.windowId) {
        throw new Error("The handle does not belong to the requested window.");
      }
      return {
        payload: { handle, index: element.index, windowId: element.windowId, pid: element.pid },
        element,
        needsPointer: false,
      };
    }
    const text = target.text?.trim();
    if (text) {
      return {
        payload: { text, ...(target.windowId != null ? { windowId: target.windowId } : {}) },
        element: null,
        needsPointer: false,
      };
    }
    if (typeof target.x === "number" && typeof target.y === "number") {
      // The driver takes global points. A display-local point (`--local`, read
      // off the screenshot) is moved by the display's origin here.
      return {
        payload: {
          ...globalPoint(laneId, target.x, target.y, target.local === true),
          ...(target.windowId != null ? { windowId: target.windowId } : {}),
        },
        element: null,
        // A bare point has no element to act on, so it is delivered as a
        // pointer event: background on a Mac, real on a Windows seat.
        needsPointer: true,
      };
    }
    if (target.windowId != null) {
      return { payload: { windowId: target.windowId }, element: null, needsPointer: false };
    }
    return { payload: {}, element: null, needsPointer: false };
  };

  /** A bare `{x, y}` in a driver payload (a drag's `from`), global points. */
  const pointOf = (payload: Record<string, unknown>): { x: number; y: number } | null => {
    const source = (payload.from && typeof payload.from === "object" ? payload.from : payload) as Record<string, unknown>;
    return typeof source.x === "number" && typeof source.y === "number" ? { x: source.x, y: source.y } : null;
  };

  /**
   * A click's button and count, or a scroll's direction and amount, so the
   * next-step advice reproduces the action. Empty for every other action,
   * whose payload carries none of these fields.
   */
  const actionShape = (
    payload: Record<string, unknown>,
  ): { button?: string; count?: number; direction?: string; amount?: number } => ({
    ...(typeof payload.button === "string" ? { button: payload.button } : {}),
    ...(typeof payload.count === "number" ? { count: payload.count } : {}),
    ...(typeof payload.direction === "string" ? { direction: payload.direction } : {}),
    ...(typeof payload.amount === "number" ? { amount: payload.amount } : {}),
  });

  /**
   * Notes one action on the lane's running recording, in the display's own
   * frame: element frames and points are global screen points, the recording
   * is the lane's display. A lane that is not recording notes nothing.
   */
  const noteDemoAction = (laneId: string, action: {
    kind: DemoTrackEventKind;
    label: string | null;
    element: MacDesktopElement | null;
    point: { x: number; y: number } | null;
    to?: { x: number; y: number } | null;
    seconds?: number;
    /** When the input began; an action that takes time is noted after it ends. */
    atMs?: number;
    by: "agent" | "user";
  }): void => {
    const key = macDesktopDemoKey(laneId);
    if (!demoTrackRegistry.isRecording(key)) return;
    let display: MacDesktopDisplay;
    try {
      display = deps.requireDisplay(laneId);
    } catch {
      return;
    }
    if (display.width <= 0 || display.height <= 0) return;
    const nx = (x: number) => (x - display.origin.x) / display.width;
    const ny = (y: number) => (y - display.origin.y) / display.height;
    const frame = action.element?.frame ?? null;
    const center = action.element?.center ?? action.point;
    demoTrackRegistry.note(key, {
      kind: action.kind,
      by: action.by,
      ...(center ? { x: nx(center.x), y: ny(center.y) } : {}),
      ...(frame ? { rect: [nx(frame.x), ny(frame.y), frame.width / display.width, frame.height / display.height] } : {}),
      ...(action.to ? { to: [nx(action.to.x), ny(action.to.y)] as [number, number] } : {}),
      ...(action.seconds ? { seconds: action.seconds } : {}),
      ...(action.atMs !== undefined ? { atMs: action.atMs } : {}),
      // A type event's label is the typed text itself (already filtered), never
      // the field's name: the caption reads `Type "<label>"`.
      label: action.kind === "type"
        ? action.label ?? undefined
        : action.label ?? action.element?.title ?? action.element?.label ?? undefined,
    });
  };

  /**
   * Who this call claims to be, for the lease check.
   *
   * A human takeover holds the lease under the controller id the viewing client
   * minted (`ade-window:<uuid>`), never under a chat session id — so a panel
   * that sent only its `chatSessionId` was refused with
   * `MAC_DESKTOP_USER_HAS_CONTROL` for the very input the user had taken
   * control to perform. `controllerId` authorizes nothing by itself: an id that
   * does not hold the lease is refused exactly as before, and the RPC scope
   * strips the field entirely from an agent's call so a holder id it read out of
   * `getStatus` is not a holder id it can wear.
   *
   * After the chat comes `holderId`: the one stable holder a trusted caller
   * with no chat acts as (`MacDesktopTrustedHolderArgs`), which the RPC scope
   * also strips from every agent. With none of the three, the caller is the
   * anonymous holder, which no consent covers.
   */
  const inputHolderId = (args: { controllerId?: string | null; chatSessionId?: string | null; holderId?: string | null }): string =>
    args.controllerId?.trim() || args.chatSessionId?.trim() || args.holderId?.trim() || MAC_DESKTOP_ANONYMOUS_HOLDER_ID;

  /**
   * May this call skip its own observation?
   *
   * Only a human takeover may. `silent` is not honoured on its own, because it
   * arrives from the same argument object an agent controls: it takes
   * `mode: "real"` AND a `controllerId`, and a `controllerId` that does not hold
   * the lease is refused a line later by {@link assertRealInputAllowed}. So the
   * only caller that can be silent is the one holding the user's lease under a
   * controller id — which is what a takeover is and what an agent never has.
   */
  const isSilent = (
    args: { silent?: boolean | null; controllerId?: string | null },
    mode: MacDesktopInputMode,
  ): boolean => args.silent === true && mode === "real" && Boolean(args.controllerId?.trim());

  const assertRealInputAllowed = (laneId: string, holderId: string): void => {
    const decision = leases.checkRealInput({ laneId, holderId });
    if (decision.ok) return;
    throw deps.serviceError(decision.code, decision.message);
  };

  /** The lane's seat kind, or null when it has no screen. */
  const seatOf = (laneId: string, display?: MacDesktopDisplay): DesktopSeatKind | null => {
    let current = display ?? null;
    if (!current) {
      try {
        current = deps.requireDisplay(laneId);
      } catch {
        return null;
      }
    }
    return desktopSeatKind({ platform: deps.platform, display: current });
  };

  /**
   * The lease rule, per seat.
   *
   * - Mac: the lease, always. Real input moves the user's one pointer.
   * - Windows private: no lease. The seat is a separate Windows session with
   *   its own pointer and keyboard, so nothing of the user's moves. A person
   *   who took control from the pane, or another chat holding the lease, still
   *   wins: those refusals stand.
   * - Linux: no lease, for the same reason as Windows private: the lane's X
   *   display has its own pointer and keyboard.
   * - Windows shared: the lease, taken for the acting chat on the strength of
   *   the user's shared-seat consent (only a consented lane has a shared seat).
   */
  const authorizeRealInput = async (
    laneId: string,
    display: MacDesktopDisplay,
    holderId: string,
    controllerId: string | null | undefined,
  ): Promise<void> => {
    const seat = seatOf(laneId, display);
    // A Linux lane screen is its own X display: no human pointer is on it,
    // so its real input is the private-seat case.
    if (seat === "windows-private" || seat === "linux") {
      const decision = leases.checkRealInput({ laneId, holderId });
      if (decision.ok || decision.code === MAC_DESKTOP_INPUT_LEASE_REQUIRED_CODE) return;
      throw deps.serviceError(decision.code, decision.message);
    }
    if (seat === "windows-shared" && !controllerId?.trim()) {
      await deps.takeSharedSeatLease(laneId, holderId);
    }
    if (seat === "mac" && deps.isCloudMac && !controllerId?.trim()) {
      await deps.takeCloudMacLease(laneId, holderId);
    }
    assertRealInputAllowed(laneId, holderId);
  };

  /**
   * Windows shared seat: an Accessibility (UIA) action takes the user's
   * foreground as surely as real input does, so it goes through the same
   * per-host lease. Two shared lanes then cannot fight over the one pointer
   * and foreground: the second is refused with MAC_DESKTOP_LEASE_HELD_BY_OTHER
   * naming the lane that holds it. A person who took control keeps it. No-op
   * on the Mac and on a private seat (its own session, its own foreground).
   */
  const claimSharedSeatForeground = async (
    laneId: string,
    args: { chatSessionId?: string | null; controllerId?: string | null; holderId?: string | null },
  ): Promise<void> => {
    if (args.controllerId?.trim() || seatOf(laneId) !== "windows-shared") return;
    const holderId = inputHolderId(args);
    await deps.takeSharedSeatLease(laneId, holderId);
    assertRealInputAllowed(laneId, holderId);
  };

  const isSharedSeat = (laneId: string): boolean => seatOf(laneId) === "windows-shared";

  /**
   * Keys and text on the Windows main desktop go in the background first,
   * and are sent again as real input when the driver refuses them
   * (`macDesktopBackgroundInput.ts`). Only for an accessibility send the
   * caller did not ask for by name: an explicit mode is kept as asked.
   */
  const offersRealFallback = (
    laneId: string,
    requested: MacDesktopInputMode | null | undefined,
    mode: MacDesktopInputMode,
  ): boolean => mode === "accessibility" && requested !== "accessibility" && isSharedSeat(laneId);

  const runAction = async (args: {
    laneId: string;
    windowId?: number | null;
    action: string;
    command: string;
    mode: MacDesktopInputMode;
    payload: Record<string, unknown>;
    resolved: MacDesktopElement | null;
    chatSessionId?: string | null;
    controllerId?: string | null;
    holderId?: string | null;
    caption: string;
    target: Record<string, unknown> | null;
    /** A human takeover: act, and do not look. */
    silent?: boolean;
    /** The first step of two: the second one observes, so this one does not. */
    skipObservation?: boolean;
    /** What a running recording's demo track notes about this action. */
    demo?: {
      kind: DemoTrackEventKind;
      label?: string | null;
      /** A drag's end, global screen points. */
      to?: { x: number; y: number } | null;
      seconds?: number;
    } | null;
    /** The driver budget, when this action takes longer than a usual request. */
    timeoutMs?: number;
    /** The error to throw instead when the attempt's budget runs out (the driver default when absent). */
    timeoutError?: (budgetMs: number | undefined) => Error;
    /**
     * Send the action again as real input when the driver refuses it with
     * WINDOWS_DESKTOP_BACKGROUND_UNAVAILABLE (see `offersRealFallback`).
     * Without it, the shared seat posts the action even to an app the table
     * lists, and the reply names the row.
     */
    realFallback?: boolean;
    /** The driver budget for the real attempt. */
    realTimeoutMs?: number;
  }): Promise<MacDesktopInputResult> => {
    const laneId = args.laneId;
    const display = deps.requireDisplay(laneId);
    // An initial guarded observation already checked driver health. Require
    // that live provider and retain the permission and takeover checks below.
    const seat = args.payload.guardedPress ? deps.activeProvider?.() : await deps.ensureProvider();
    if (!seat) throw new Error("The observed desktop driver stopped.");
    // Both modes drive the accessibility API: `real` posts a `CGEvent` at a
    // point this process resolved through that same tree.
    deps.assertPermission("accessibility");
    const holderId = inputHolderId(args);
    const onMacSeat = seatOf(laneId, display) === "mac";
    const realInputNeedsNoCard = !onMacSeat || Boolean(deps.isCloudMac);
    if (args.mode === "real") {
      await authorizeRealInput(laneId, display, holderId, args.controllerId);
      // A synthetic event posted without Accessibility is dropped by macOS
      // with no error, which is how a takeover looked like a dead screen. Say
      // so instead, with the grant named.
      deps.assertPermission("accessibility");
    } else {
      // A person who took control of the screen is driving it, so anyone
      // else's accessibility or background input would land in the app under
      // their hands: every action meets the takeover check, whatever its mode.
      // The person holding control passes, because their controller id is the
      // lease holder; a controller id alone authorizes nothing.
      const decision = leases.checkRealInput({ laneId, holderId });
      if (!decision.ok && decision.code === MAC_DESKTOP_USER_HAS_CONTROL_CODE) {
        throw deps.serviceError(decision.code, decision.message);
      }
      await claimSharedSeatForeground(laneId, args);
    }
    const startedAt = new Date(now()).toISOString();
    const startedMs = now();
    // The driver resolves a text target against its newest observation, which
    // is this one. The index it answers with belongs to this tree, never to the
    // observation taken after the action: once a click closes a panel, that
    // index is gone from the new tree, or names a different element in it.
    const resolvedAgainst = observations.latest(laneId);
    let resolvedIndex: number | null = null;
    let pressedButton: string | null = null;
    let driverOpenSavePanel = false;
    // The path the driver actually took. An accessibility click on an element
    // with no press action, or a right or double click, is delivered as
    // background input at the element's centre and says so.
    let deliveredMode: MacDesktopInputMode = args.mode;
    let background: BackgroundDelivery | null = null;
    let attemptTimeoutMs = args.timeoutMs;
    let failure: Error | null = null;
    let dispatchMs = 0;
    try {
      // A silent takeover posts `CGEvent`s at virtual-display coordinates,
      // which teleports the one system cursor off ADE. The helper restores
      // it after the post so Electron keeps receiving pointer events. Agent
      // real-input leaves this off so the pointer stays where the action put
      // it. Gated on `controllerId` as well as `silent`: `move` is silent by
      // construction even for a caller that is not a takeover.
      const restoreCursor = Boolean(args.silent && args.controllerId?.trim());
      const payload = {
        ...args.payload,
        ...(restoreCursor ? { restoreCursor: true } : {}),
        ...(isSharedSeat(laneId) && !args.realFallback ? { forceBackground: true } : {}),
      };
      const send = (mode: MacDesktopInputMode, timeoutMs: number | undefined) => seat.input({
        laneId,
        command: args.command,
        mode,
        payload,
        // The helper keeps its own lease and refuses a `CGEvent` post rather
        // than trusting its caller. Telling it which holder this process just
        // authorized is what lets the two agree instead of racing.
        ...(mode === "real" ? { lease: { holderId } } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      });
      let reply: Awaited<ReturnType<typeof send>>;
      try {
        reply = await send(args.mode, args.timeoutMs);
      } catch (error) {
        const refused = args.realFallback ? backgroundRefusal(error) : undefined;
        if (refused === undefined) throw error;
        // A Shift key is refused with no row; only table rows are reported.
        if (refused) background = { ...refused, fallback: "real" };
        await authorizeRealInput(laneId, display, holderId, args.controllerId);
        attemptTimeoutMs = args.realTimeoutMs;
        reply = await send("real", args.realTimeoutMs);
        deliveredMode = "real";
      }
      const posted = postedAnyway(reply);
      if (posted) background = { ...posted, fallback: "posted" };
      resolvedIndex = typeof reply.resolvedIndex === "number" ? reply.resolvedIndex : null;
      pressedButton = typeof reply.pressedButton === "string" && reply.pressedButton ? reply.pressedButton : null;
      driverOpenSavePanel = reply.openSavePanel === true;
      if (isMacDesktopInputMode(reply.deliveredMode)) deliveredMode = reply.deliveredMode;
    } catch (error) {
      failure = args.timeoutError && isDriverRequestTimeout(error)
        ? args.timeoutError(attemptTimeoutMs)
        : deps.toServiceError(error);
    } finally {
      dispatchMs = Math.max(0, now() - startedMs);
    }
    deps.noteStreamActivity(laneId);
    ownership.touchDisplay(laneId);
    if (failure && background) reportBackgroundDelivery(deps.logger, args.action, background, "failed");
    if (failure) {
      // A point off the lane's display: say where the display is, in the
      // global points the call takes, even before the driver says so itself.
      const offDisplay = macDesktopOffDisplayRefusalMessage(failure.message.replace(/^[A-Za-z_]+: /, ""), {
        x: display.origin?.x ?? 0,
        y: display.origin?.y ?? 0,
        width: display.width,
        height: display.height,
      });
      if (offDisplay) {
        const code = (failure as { code?: unknown }).code;
        throw typeof code === "string" ? deps.serviceError(code, offDisplay) : new Error(offDisplay);
      }
      const refused = macDesktopRefusedNextStep({
        action: args.action,
        mode: args.mode,
        message: failure.message,
        resolved: args.resolved,
        before: resolvedAgainst,
        ...actionShape(args.payload),
        lease: leases.checkRealInput({ laneId, holderId }),
        realInputNeedsNoCard,
      });
      if (!refused) throw failure;
      const code = (failure as { code?: unknown }).code;
      const message = `${failure.message.replace(/^[A-Za-z_]+: /, "")} Next: ${refused.reason}${refused.command ? ` — run: ${refused.command}` : ""}`;
      throw typeof code === "string" ? deps.serviceError(code, message) : new Error(message);
    }
    if (args.demo) {
      const element = args.resolved
        ?? (resolvedIndex != null ? resolvedAgainst?.elements.find((entry) => entry.index === resolvedIndex) ?? null : null);
      noteDemoAction(laneId, {
        kind: args.demo.kind,
        label: args.demo.label ?? null,
        element,
        point: pointOf(args.payload),
        to: args.demo.to ?? null,
        seconds: args.demo.seconds,
        // Paced typing and drags are noted once the driver is done; their
        // normal-speed window has to start where the input did.
        ...(args.demo.seconds ? { atMs: startedMs } : {}),
        by: args.controllerId?.trim() ? "user" : "agent",
      });
    }
    // A human takeover always carries a controller id; the action bus strips
    // that field from every agent-shaped caller. The fast path never reaches
    // here, so a person's pointer does not count as an agent driving.
    if (!args.controllerId?.trim()) deps.onAgentActed?.();
    // The one early return. Everything above it — the lease check, the driver
    // call, the activity notes — is identical; what a silent call skips is the
    // capture, the AX walk, the `observation` event and the caption that would
    // have narrated the user's own keystroke back at them.
    if (args.silent || args.skipObservation) {
      if (background) reportBackgroundDelivery(deps.logger, args.action, background, "not_observed");
      return { ok: true, action: args.action, mode: deliveredMode, silent: true, resolved: null, observation: null, trace: null, dispatchMs };
    }
    const observation = await observeInternal({
      laneId,
      chatSessionId: args.chatSessionId ?? null,
      caption: args.caption,
      windowId: args.windowId ?? null,
    });
    const endedAt = new Date(now()).toISOString();
    const resolved = args.resolved
      ?? (resolvedIndex != null
        ? resolvedAgainst?.elements.find((element) => element.index === resolvedIndex) ?? null
        : null);
    const compared = macDesktopActionEffect(resolvedAgainst, observation);
    if (background) reportBackgroundDelivery(deps.logger, args.action, background, compared.status);
    // Input posted to an app the table lists, and nothing changed: say why
    // before the generic ladder does.
    const ignoredHint = background?.fallback === "posted" && compared.status === "unconfirmed"
      ? postedAnywayNextStep(background)
      : null;
    const openSavePanel = driverOpenSavePanel
      || Boolean(findOpenSavePanelWindow(observation));
    const next = ignoredHint ?? macDesktopNextStep({
      action: args.action,
      mode: deliveredMode,
      effect: compared,
      resolved,
      before: resolvedAgainst,
      ...actionShape(args.payload),
      lease: leases.checkRealInput({ laneId, holderId }),
      realInputNeedsNoCard,
      hoverSupported: seatOf(laneId, display) !== "windows-shared",
      backgroundAvailable: onMacSeat,
      openSavePanel,
    }) ?? (args.action === "drag"
      ? macDesktopWindowDragNextStep({
        mode: deliveredMode,
        from: pointOf(args.payload) ?? args.resolved?.center ?? null,
        before: resolvedAgainst,
        after: observation,
      })
      : null);
    return {
      ok: true,
      action: args.action,
      mode: deliveredMode,
      resolved,
      observation,
      effect: next ? { ...compared, next } : compared,
      ...(pressedButton ? { pressedButton } : {}),
      dispatchMs,
      observeMs: observation.observeMs,
      frameAgeMs: observation.frameAgeMs ?? (deps.frameAgeMs ? deps.frameAgeMs(laneId) : null),
      trace: {
        id: `${observation.id}:${args.action}`,
        sessionId: args.chatSessionId?.trim() || null,
        action: args.action,
        status: "ok",
        startedAt,
        endedAt,
        durationMs: Math.max(0, now() - startedMs),
        before: { url: null, title: null },
        after: { url: null, title: null },
        target: args.target,
        observationId: observation.id,
        error: null,
      },
    };
  };

  /**
   * The mode a pointer-shaped action (click, scroll, drag) takes.
   *
   * An explicit `real` always wins. A point target, or a `background`
   * request, takes the pointer path: a Mac seat delivers pointer events to the
   * app alone (`background`), which moves nobody's pointer; a Windows seat has
   * no such path in its driver and keeps `real` — the private seat has its own
   * pointer anyway, and the shared seat takes the lease it always took.
   * Everything else stays on accessibility.
   */
  const resolveMode = (
    laneId: string,
    requested: MacDesktopInputMode | null | undefined,
    needsPointer: boolean,
  ): MacDesktopInputMode => {
    if (requested === "real") return "real";
    if (requested === "background" || needsPointer) return seatOf(laneId) === "mac" ? "background" : "real";
    return requested ?? "accessibility";
  };

  /**
   * The mode a key action (type, press) takes. A key needs no pointer, so
   * there is no separate background path for one: `background` means "no
   * preference", the same as no mode at all, and gets `fallback`. (On the
   * Windows main desktop an `accessibility` key is itself posted in the
   * background; see `offersRealFallback`.)
   */
  const keyMode = (
    requested: MacDesktopInputMode | null | undefined,
    fallback: MacDesktopInputMode,
  ): MacDesktopInputMode => (requested === "real" || requested === "accessibility" ? requested : fallback);

  /**
   * The fast path for a human takeover.
   *
   * The ordinary path is renderer → IPC → main → brain RPC → this service →
   * driver stdin, which costs a full RPC round trip per pointer event and at
   * sixty moves a second never drains, so clicks queue behind moves. This is
   * the same call with the same gates — lease, Accessibility, display — but
   * reached over the stream server's loopback endpoint the panel already holds
   * a token for, so an event is one local HTTP request straight into the
   * driver. Silent by definition: nobody narrates their own mouse.
   */
  const postRealInput = async (args: {
    laneId: string;
    controllerId: string;
    chatSessionId?: string | null;
    // `mouseDown`/`mouseUp` reach the driver only through `pointerButton`,
    // never through the loopback fast path's command list.
    command: MacDesktopRealInputCommand | "mouseDown" | "mouseUp";
    payload: Record<string, unknown>;
  }): Promise<void> => {
    const laneId = args.laneId.trim();
    deps.requireDisplay(laneId);
    const seat = await deps.ensureProvider();
    deps.assertPermission("accessibility");
    const holderId = inputHolderId(args);
    assertRealInputAllowed(laneId, holderId);
    try {
      await seat.input({
        laneId,
        command: args.command,
        mode: "real",
        // The takeover decides what happens to the system cursor, not this
        // line: a viewer driving with a locked pointer sends `holdCursor` and
        // the driver keeps the cursor on the lane's display until the
        // `releaseCursor` that ends the session. Forcing a warp home after
        // every event here is what made a wheel turn arrive seconds late.
        // On the Windows main desktop a person's click is posted even to an
        // app the background table lists: they see the screen and judge it.
        payload: isSharedSeat(laneId) ? { ...args.payload, forceBackground: true } : args.payload,
        lease: { holderId },
      });
    } catch (error) {
      throw deps.toServiceError(error);
    }
    deps.noteStreamActivity(laneId);
    ownership.touchDisplay(laneId);
    // A person's own clicks on the live view count for the demo too; their
    // pointer moves do not (sixty a second, and the drawn pointer follows
    // actions, not motion).
    if (args.command === "click") {
      noteDemoAction(laneId, { kind: "click", label: null, element: null, point: pointOf(args.payload), by: "user" });
    }
  };

  // ── A scout asks before it buys (`shared/purchaseGuard.ts`) ──────────────

  const CHECKOUT_CONTEXT_RE = /\b(?:check[\s-]?out|purchase|shopping\s*cart|your\s*cart|cart|billing|payment|pay\s+now|place\s+(?:your\s+)?order|order\s+(?:summary|review|confirmation|total)|buy\s+now|subscribe|subscription\s+checkout|checkout\.stripe\.com)\b|\/(?:checkout|cart|billing|payment)(?:[/?#]|$)/iu;

  const windowAtPoint = (
    windows: readonly MacDesktopWindow[],
    point: { x: number; y: number } | null,
    explicitWindowId?: number | null,
  ): MacDesktopWindow | null => {
    if (explicitWindowId != null) {
      const exact = windows.find((window) => window.id === explicitWindowId);
      if (exact) return exact;
    }
    if (!point) return null;
    const containing = windows.filter(
      (window) => !window.minimized
        && point.x >= window.frame.x
        && point.y >= window.frame.y
        && point.x < window.frame.x + window.frame.width
        && point.y < window.frame.y + window.frame.height,
    );
    if (!containing.length) return null;
    // Prefer higher layer (modals/sheets) and otherwise the frontmost match in observation order.
    return containing.sort((a, b) => (b.layer ?? 0) - (a.layer ?? 0))[0] ?? null;
  };

  const namesOf = (element: MacDesktopElement): string[] =>
    [element.title, element.label, element.value, element.help].filter((name): name is string => Boolean(name?.trim()));
  const pressable = (element: MacDesktopElement): boolean =>
    /button|link|menuitem|hyperlink/i.test(element.role) || element.actions.some((action) => /press|click|invoke|jump|activate/i.test(action));

  /** What the newest observation says is on the window, as one text, and the window's title. */
  const windowText = (laneId: string, windowId: number | null) => {
    const seen = observations.latest(laneId);
    const elements = (seen?.elements ?? []).filter((element) => windowId == null || element.windowId == null || element.windowId === windowId);
    return {
      elements,
      text: elements.flatMap(namesOf).join(" "),
      where: seen?.windows.find((window) => window.id === windowId)?.title ?? null,
    };
  };

  /**
   * What a click would buy, by the names the screen last showed: the element
   * itself, every pressable one a text target names, or the smallest ones
   * under a point.
   */
  const purchaseOfClick = (
    laneId: string,
    target: { payload: Record<string, unknown>; element: MacDesktopElement | null },
    text: string | null | undefined,
    explicitWindowId?: number | null,
  ): PurchaseStep | null => {
    const seen = observations.latest(laneId);
    const all = seen?.elements ?? [];
    const point = pointOf(target.payload);
    const wanted = text?.trim().toLowerCase();
    const hits = target.element
      ? [target.element]
      : wanted
        ? all.filter((element) => pressable(element) && namesOf(element).some((name) => name.toLowerCase().includes(wanted)))
        : point
          ? all
            .filter(({ frame }) => point.x >= frame.x && point.y >= frame.y && point.x < frame.x + frame.width && point.y < frame.y + frame.height)
            .sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height)
            .slice(0, 4)
          : [];
    const targetWindow = (hits[0]?.windowId != null
      ? seen?.windows.find((window) => window.id === hits[0]!.windowId) ?? null
      : null) ?? windowAtPoint(seen?.windows ?? [], point, explicitWindowId);
    const page = windowText(laneId, targetWindow?.id ?? hits[0]?.windowId ?? explicitWindowId ?? null);
    const hitLabels = hits.flatMap(namesOf);
    const directContext = [targetWindow?.title, page.where, page.text].filter(Boolean).join(" ");
    const directPaymentContext = takesPayment(directContext) || CHECKOUT_CONTEXT_RE.test(directContext);
    const direct = purchaseStepFor({
      labels: [...hitLabels, text],
      where: page.where ?? targetWindow?.title ?? null,
      text: page.text,
      ...(directPaymentContext ? { paymentFields: true } : {}),
    });
    if (direct) return direct;
    // Fail closed for coordinate clicks (browsers, Electron apps, or native
    // checkout windows with no AX tree or only coarse container AX nodes like
    // AXWebArea/AXGroup at the clicked point) when the window title, URL, or
    // observed page text signals a checkout/purchase/cart/billing context.
    // Check BOTH the geometric window at `point` and any caller-supplied
    // `explicitWindowId` so a spoofed non-checkout `windowId` cannot bypass
    // the guard.
    if (!target.element && !wanted && point) {
      const windows = seen?.windows ?? [];
      const pointWindow = windowAtPoint(windows, point, null);
      const explicitWindow = explicitWindowId != null
        ? windows.find((window) => window.id === explicitWindowId) ?? null
        : null;
      const seenWindowIds = new Set<number>();
      for (const candidateWindow of [pointWindow, targetWindow, explicitWindow]) {
        if (!candidateWindow || seenWindowIds.has(candidateWindow.id)) continue;
        seenWindowIds.add(candidateWindow.id);
        const candidatePage = candidateWindow.id === targetWindow?.id ? page : windowText(laneId, candidateWindow.id);
        const contextText = [candidateWindow.title, candidatePage.where, candidatePage.text].filter(Boolean).join(" ");
        const isCheckoutContext = takesPayment(contextText) || CHECKOUT_CONTEXT_RE.test(contextText);
        if (!isCheckoutContext) continue;
        const windowHits = hits.filter((element) => element.windowId == null || element.windowId === candidateWindow.id);
        const namedPressables = windowHits.filter((element) => pressable(element) && namesOf(element).length > 0);
        if (namedPressables.length > 0) {
          const namedCheck = purchaseStepFor({
            labels: namedPressables.flatMap(namesOf),
            where: candidateWindow.title ?? candidatePage.where ?? candidateWindow.appName ?? null,
            text: contextText,
            paymentFields: true,
          });
          if (namedCheck) return namedCheck;
          continue;
        }
        return purchaseStepFor({
          labels: [`Purchase click (${Math.round(point.x)}, ${Math.round(point.y)})`],
          where: candidateWindow.title ?? candidatePage.where ?? candidateWindow.appName ?? null,
          text: contextText,
          paymentFields: true,
        });
      }
    }
    return null;
  };

  /**
   * What Return or Space would buy: the focused button, or, with the keyboard
   * in a field of a window that takes a payment, that window's own buy button.
   */
  const purchaseOfKey = (laneId: string, key: string, field: MacDesktopElement | null): PurchaseStep | null => {
    const focused = field ?? observations.latest(laneId)?.elements.find((element) => element.focused) ?? null;
    const page = windowText(laneId, focused?.windowId ?? null);
    if (focused && pressable(focused) && !/text|search|combo/i.test(focused.role)) {
      return purchaseStepFor({ labels: namesOf(focused), where: page.where, text: page.text });
    }
    if (/space|^ $/i.test(key) || !takesPayment(page.text) || /search/i.test(`${focused?.role ?? ""} ${focused?.subrole ?? ""}`)) return null;
    return purchaseStepFor({ labels: page.elements.filter(pressable).flatMap(namesOf), where: page.where, text: page.text });
  };

  return {
    postRealInput,
    claimSharedSeatForeground,
    /** The one capture path. The service's `observe` is this plus the gate. */
    observe: observeInternal,

    async click(args: MacDesktopClickArgs, checkPurchase: PurchaseCheck): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const target = resolveTarget(laneId, args);
      await checkPurchase(() => purchaseOfClick(laneId, target, args.text, args.windowId ?? null));
      const mode = resolveMode(laneId, args.mode, target.needsPointer);
      if (args.guardedPress && (!target.element || mode !== "accessibility" || !observations.latest(laneId)?.guardedPress
          || args.button || args.count)) throw new Error("Guarded press requires an observed Mac button.");
      const label = target.element?.title ?? target.element?.label ?? args.text ?? "point";
      return await runAction({
        laneId,
        action: "click",
        windowId: args.windowId,
        command: "click",
        mode,
        skipObservation: args.guardedPress,
        payload: {
          ...(args.guardedPress ? { guardedPress: true } : {}),
          ...target.payload,
          button: args.button ?? "left",
          count: Math.max(1, Math.min(3, Math.round(args.count ?? 1))),
        },
        resolved: target.element,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent: isSilent(args, mode),
        caption: `click · ${label}`,
        demo: { kind: "click", label: label === "point" ? null : label },
        target: { ...target.payload },
      });
    },

    async type(args: MacDesktopTypeArgs, checkPurchase: PurchaseCheck): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const target = args.target ? resolveTarget(laneId, args.target) : { payload: {}, element: null, needsPointer: false };
      // Return sends the form the words go into. Asked before the words are typed: a run after a yes types them once.
      if (args.submit === true || /[\r\n]$/.test(args.text)) await checkPurchase(() => purchaseOfKey(laneId, "return", target.element));
      // Typing has no pointer form: keys already go to the app alone, so a
      // point target is real input on every seat. `--clear` on the Windows
      // main desktop is a real Ctrl+A.
      const mode: MacDesktopInputMode = target.needsPointer
        ? "real"
        : keyMode(args.mode, args.clear === true && isSharedSeat(laneId) ? "real" : "accessibility");
      // Windows sends keystrokes one character at a time with a pause after
      // each (real input, and every type on the private seat, which is its own
      // session), so that typing gets a budget that grows with the text and a
      // cap the driver refuses past. Accessibility typing on the shared seat
      // sets the value or posts the text at once.
      const perCharacter = deps.platform === "win32" && (mode === "real" || seatOf(laneId) === "windows-private");
      if (perCharacter && args.text.length > WINDOWS_DESKTOP_MAX_TYPED_CHARS) {
        throw new Error(
          `Windows Desktop types at most ${WINDOWS_DESKTOP_MAX_TYPED_CHARS} characters of real input in one call; this text has ${args.text.length}. Split it into several type calls.`,
        );
      }
      // Background typing on the main desktop falls back to real keystrokes,
      // which carry the same per-character budget and cap.
      const realFallback = offersRealFallback(laneId, args.mode, mode) && args.text.length <= WINDOWS_DESKTOP_MAX_TYPED_CHARS;
      const typeBudgetMs = perCharacter || realFallback ? windowsDesktopTypeTimeoutMs(args.text.length) : undefined;
      const silent = isSilent(args, mode);
      const submit = args.submit === true;
      const caption = `type · ${args.text.slice(0, 40)}`;
      // While the lane records, the driver types a character at a time (an
      // accessibility value grows by one) so the video shows typing, not a paste.
      // A Windows pause lasts at least one timer tick (about 15.6 ms), and
      // the Linux driver leaves at least 2 ms between keys, so the recorded
      // time counts that floor.
      const minKeyGapMs = deps.platform === "win32" ? 16 : deps.platform === "linux" ? 2 : 0;
      const pace = demoTrackRegistry.isRecording(macDesktopDemoKey(laneId)) ? demoTypingPace(args.text, minKeyGapMs) : null;
      const typed = await runAction({
        laneId,
        action: "type",
        windowId: args.target?.windowId,
        command: "type",
        mode,
        // The words ride `typeText`, so a text target's label in `text` is not
        // overwritten by them. The driver reads `text` as the words only when
        // `typeText` is absent (an older service), and then never as a label.
        payload: { ...target.payload, typeText: args.text, clear: args.clear === true, ...(pace ? { typePaceMs: pace.paceMs } : {}) },
        ...(perCharacter ? { timeoutMs: typeBudgetMs } : {}),
        ...(realFallback ? { realFallback: true, realTimeoutMs: typeBudgetMs } : {}),
        ...(typeBudgetMs ? {
          timeoutError: (budgetMs: number | undefined) => deps.serviceError(
            "MAC_DESKTOP_DRIVER_UNAVAILABLE",
            `Windows Desktop did not finish typing ${args.text.length} characters${budgetMs ? ` within ${Math.round(budgetMs / 1000)} s` : " in time"}. It may still be typing: observe the screen before typing again.`,
          ),
        } : {}),
        resolved: target.element,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent,
        skipObservation: submit,
        caption,
        // Only for a named field that is not a secure (password) field: a demo
        // goes to a pull request, and text typed into whatever had focus may
        // be a password.
        demo: {
          kind: "type",
          label: target.element && target.element.subrole !== "AXSecureTextField" && target.element.role !== "AXSecureTextField"
            ? demoTypedLabelForField(args.text, [target.element.title, target.element.label, target.element.identifier, target.element.help])
            : null,
          ...(pace ? { seconds: pace.seconds } : {}),
        },
        target: { ...target.payload },
      });
      if (!submit) return typed;
      // `submit` presses Return after the words, as `apple type --submit`
      // does: a newline is hard to write in a shell argument. The key goes to
      // the element that took the words — the named target, or else the
      // focused element of the newest observation, which is the one the
      // driver types into when no target is named.
      const focusedHandle = args.target
        ? null
        : observations.latest(laneId)?.elements.find((element) => element.focused)?.handle ?? null;
      return await runAction({
        laneId,
        action: "type",
        command: "press",
        mode,
        payload: {
          ...(args.target ? target.payload : focusedHandle ? { handle: focusedHandle } : {}),
          key: "return",
          modifiers: [],
        },
        resolved: target.element,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent,
        caption: `${caption} · return`,
        target: { ...target.payload, key: "return" },
        realFallback: offersRealFallback(laneId, args.mode, mode),
      });
    },

    async press(args: MacDesktopPressArgs, checkPurchase: PurchaseCheck): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      if (deps.platform !== "win32" && deps.platform !== "linux" && (args.modifiers ?? []).includes("win")) {
        throw new Error("A Mac has no Windows key. Use --cmd, --ctrl, --alt or --shift.");
      }
      if (keyMayBuy(args.key)) await checkPurchase(() => purchaseOfKey(laneId, args.key, null));
      // On the Windows main desktop a key is posted in the background first,
      // and sent as real input when the app needs it. A chord cannot be
      // posted (the app reads modifiers from the keyboard state), so with no
      // mode named it goes as real input at once.
      const chord = (args.modifiers ?? []).length > 0;
      const mode = keyMode(args.mode, chord && isSharedSeat(laneId) ? "real" : "accessibility");
      const openSavePanel = deps.platform === "darwin" || deps.platform == null
        ? findOpenSavePanelWindow(observations.latest(laneId))
        : null;
      return await runAction({
        laneId,
        action: "press",
        command: "press",
        mode,
        payload: {
          key: args.key,
          modifiers: args.modifiers ?? [],
          ...(openSavePanel ? { windowId: openSavePanel.id, pid: openSavePanel.pid } : {}),
        },
        resolved: null,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent: isSilent(args, mode),
        caption: `press · ${[...(args.modifiers ?? []), args.key].join("+")}`,
        realFallback: offersRealFallback(laneId, args.mode, mode),
        demo: { kind: "key", label: [...(args.modifiers ?? []), args.key].join("+") },
        target: { key: args.key, modifiers: args.modifiers ?? [] },
      });
    },

    async scroll(args: MacDesktopScrollArgs): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const target = resolveTarget(laneId, args);
      const mode = resolveMode(laneId, args.mode, target.needsPointer);
      return await runAction({
        laneId,
        action: "scroll",
        command: "scroll",
        mode,
        payload: {
          ...target.payload,
          direction: args.direction,
          amount: Math.max(1, Math.min(50, Math.round(args.amount ?? 3))),
        },
        resolved: target.element,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent: isSilent(args, mode),
        caption: `scroll · ${args.direction}`,
        demo: { kind: "scroll", label: null },
        target: { ...target.payload, direction: args.direction },
      });
    },

    async drag(args: MacDesktopDragArgs): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const mode = resolveMode(laneId, args.mode, true);
      const durationMs = Math.max(0, Math.min(10_000, Math.round(args.durationMs ?? 500)));
      const timeoutMs = Math.max(20_000, durationMs + 10_000);
      if (Array.isArray(args.path) && args.path.length > 0) {
        if (args.path.length < 2 || args.path.length > 128) {
          throw deps.serviceError("MAC_DESKTOP_INVALID_ARGUMENT", "drag path requires between 2 and 128 points.");
        }
        const resolvedPath = args.path.map((pt, index) => {
          if (!pt || typeof pt.x !== "number" || !Number.isFinite(pt.x) || typeof pt.y !== "number" || !Number.isFinite(pt.y)) {
            throw deps.serviceError("MAC_DESKTOP_INVALID_ARGUMENT", `drag path point #${index} requires numeric x and y.`);
          }
          const isLocal = pt.local != null ? pt.local === true : args.local === true;
          return globalPoint(laneId, pt.x, pt.y, isLocal);
        });
        const first = resolvedPath[0]!;
        const last = resolvedPath[resolvedPath.length - 1]!;
        return await runAction({
          laneId,
          action: "drag",
          command: "drag",
          mode,
          payload: {
            from: first,
            to: last,
            path: resolvedPath,
            durationMs,
          },
          timeoutMs,
          resolved: null,
          chatSessionId: args.chatSessionId ?? null,
          controllerId: args.controllerId ?? null,
          holderId: args.holderId ?? null,
          silent: isSilent(args, mode),
          caption: "drag",
          demo: { kind: "drag", label: null, to: last, seconds: durationMs / 1000 },
          target: { from: first, to: last, path: resolvedPath },
        });
      }
      if (!args.from || !args.to) {
        throw deps.serviceError("MAC_DESKTOP_INVALID_ARGUMENT", "drag requires either path (2..128 points) or both from and to.");
      }
      const from = resolveTarget(laneId, args.from);
      const to = resolveTarget(laneId, args.to);
      // A drag has no accessibility action anywhere in AppKit, so it is a
      // pointer sequence: background on a Mac (it stays inside the window it
      // starts in), real when asked for — a drop onto another app or the Dock
      // needs the window server — and real on a Windows seat.
      return await runAction({
        laneId,
        action: "drag",
        command: "drag",
        mode,
        payload: {
          from: from.payload,
          to: to.payload,
          durationMs,
        },
        timeoutMs,
        resolved: from.element,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent: isSilent(args, mode),
        caption: "drag",
        demo: { kind: "drag", label: null, to: to.element?.center ?? pointOf(to.payload), seconds: durationMs / 1000 },
        target: { from: from.payload, to: to.payload },
      });
    },

    /**
     * The pointer, moved and nothing else.
     *
     * Real by construction and silent by construction: the only caller is a
     * human dragging their mouse across the live view, at up to sixty events a
     * second, and neither an accessibility "move" nor sixty observations exist.
     * The lease check is the same one every other real event goes through, so a
     * move with no lease is refused exactly like a click with no lease.
     */
    async move(args: MacDesktopMoveArgs): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      if (!args.controllerId?.trim() && seatOf(laneId) === "windows-shared") {
        throw deps.serviceError(
          MAC_DESKTOP_UNSUPPORTED_PLATFORM_CODE,
          "Pointer hover/move is not supported on the Windows shared desktop (it never moves the user's shared pointer). Use a private Windows seat (`daex screen start`) or click/type instead.",
        );
      }
      const point = globalPoint(laneId, args.x, args.y, args.local === true);
      return await runAction({
        laneId,
        action: "move",
        command: "move",
        mode: "real",
        payload: { to: point },
        resolved: null,
        chatSessionId: args.chatSessionId ?? null,
        controllerId: args.controllerId ?? null,
        holderId: args.holderId ?? null,
        silent: args.silent !== false,
        caption: "move",
        target: point,
      });
    },

    /**
     * A held press. See {@link MacDesktopPointerButtonArgs}.
     *
     * Not `runAction`, for `releaseInput`'s reason: a person's drag sends a
     * down and an up around sixty moves, and none of them is a thing to
     * observe or file. The lease and display checks are `postRealInput`'s.
     * Only seats whose driver tracks a held button take it: the Windows
     * drivers do not, so a held button there could outlive the person.
     */
    async pointerButton(args: MacDesktopPointerButtonArgs): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const display = deps.requireDisplay(laneId);
      const seat = seatOf(laneId, display);
      const modifiers = (args.modifiers ?? []).filter((modifier) => modifier !== "win");
      if (seat !== "mac" && seat !== "linux") {
        throw deps.serviceError(MAC_DESKTOP_UNSUPPORTED_PLATFORM_CODE, "This screen cannot hold a mouse button. Send one drag instead.");
      }
      if (seat === "linux" && modifiers.length && args.state === "down") {
        throw deps.serviceError(MAC_DESKTOP_UNSUPPORTED_PLATFORM_CODE, "This screen cannot hold keys with a mouse button.");
      }
      const { x: left, y: top } = display.origin ?? { x: 0, y: 0 };
      // The caller's point is checked against the display first (an edge is
      // inclusive there); the last pixel row and column are where it lands.
      const x = args.local === true ? left + args.x : args.x;
      const y = args.local === true ? top + args.y : args.y;
      const at = globalPoint(laneId, Math.min(x, left + display.width - 1), Math.min(y, top + display.height - 1));
      const command = args.state === "up" ? "mouseUp" : "mouseDown";
      await postRealInput({
        laneId,
        command,
        payload: {
          at,
          button: args.button === "right" ? "right" : "left",
          ...(modifiers.length && seat === "mac" ? { modifiers } : {}),
        },
        controllerId: (args.controllerId ?? "").trim(),
        chatSessionId: args.chatSessionId ?? null,
      });
      return {
        ok: true,
        action: command,
        mode: "real",
        silent: true,
        resolved: null,
        observation: null,
        trace: null,
      };
    },

    /**
     * The panic release behind Escape. See {@link MacDesktopReleaseInputArgs}.
     *
     * Deliberately not `runAction`: that path re-observes the screen and files
     * the result, and this call exists for the moment when the viewer's
     * transport is already misbehaving. It posts one command and returns.
     *
     * `home` is passed straight through without the display check every other
     * command gets. It is the only coordinate in this file that points AWAY
     * from the lane on purpose — it is the person's own pointer, on their own
     * screen, and clamping it to the lane's display would strand the cursor
     * exactly where Escape is trying to rescue it from.
     */
    async releaseInput(args: MacDesktopReleaseInputArgs): Promise<MacDesktopInputResult> {
      const laneId = args.laneId.trim();
      const button = args.button === "right" ? "right" : args.button === "left" ? "left" : null;
      const home = args.homeX == null || args.homeY == null
        ? null
        : { x: args.homeX, y: args.homeY };
      await postRealInput({
        laneId,
        command: "releaseInput",
        payload: {
          ...(button ? { button } : {}),
          ...(home ? { home } : {}),
        },
        // Required, not optional: the release is real input and is checked
        // against the lease like any other. A caller with no controller id
        // holds nothing, so it has nothing to release.
        controllerId: (args.controllerId ?? "").trim(),
        chatSessionId: args.chatSessionId ?? null,
      });
      return {
        ok: true,
        action: "releaseInput",
        mode: "real",
        silent: true,
        resolved: null,
        observation: null,
        trace: null,
      };
    },

    async wait(args: MacDesktopWaitArgs): Promise<MacDesktopWaitResult> {
      const laneId = args.laneId.trim();
      deps.requireDisplay(laneId);
      const timeoutMs = Math.max(0, Math.min(MAX_WAIT_TIMEOUT_MS, Math.round(args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)));
      const startedMs = now();
      const deadlineMs = startedMs + timeoutMs;
      // Native wait searches the whole display. Use the driver's scoped
      // observation for both standalone and batched window waits.
      if (args.windowId != null) {
        const { windowId } = args;
        if (!Number.isSafeInteger(windowId) || windowId <= 0) throw new Error("Expected a positive window ID.");
        const text = args.text?.trim();
        const gone = args.gone?.trim();
        const needle = (text || gone)?.toLowerCase();
        const title = args.windowTitle?.trim().toLowerCase();
        if ([text, gone, title].filter(Boolean).length !== 1) {
          throw new Error("A window wait requires exactly one of text, gone or windowTitle.");
        }
        while (true) {
          // Use the helpers' full walk limit for a condition. An ordinary
          // observe still has its smaller, agent-facing output budget.
          const observation = await observeInternal({
            laneId, windowId, chatSessionId: args.chatSessionId, caption: "wait", background: true,
          }, 2_000);
          const target = observation.windows.find((win) => win.id === windowId);
          // Mac sheets and app-modal panels are separate windows, but block
          // their parent and belong to its scoped accessibility read.
          const scope = new Set(observation.windows.filter((win) => win.id === windowId
            || win.sheetOf === windowId || (win.layer === 8 && target?.pid != null && win.pid === target.pid))
            .map((win) => win.id));
          const elements = observation.elements.filter((el) => el.windowId != null && scope.has(el.windowId));
          const hit = needle ? elements.find((el) =>
            [el.title, el.label, el.value, el.identifier].some((name) => name?.toLowerCase().includes(needle))) : null;
          // Missing or incomplete accessibility data cannot establish absence.
          const complete = !observation.truncated && !observation.truncatedReason
            && !observation.stalledApps?.length && !observation.warnings?.length
            && new Set(elements.map((el) => el.windowId)).size === scope.size;
          const met = title ? target?.title?.toLowerCase().includes(title) : text ? !!hit : complete && !hit;
          const uncertain = target && met && !title
            ? await windowWaitUncertainty(observation, target, scope, hit ?? null) : null;
          const ok = !!target && !!met && !uncertain;
          const remainingMs = deadlineMs - now();
          if (ok || remainingMs <= 0) {
            publishObservation(observation, windowId);
            const reason = !target ? "The selected window was not observed."
              : uncertain ? uncertain
              : gone && !complete ? "An incomplete or empty accessibility read cannot confirm absence."
              : "The condition was not met in the selected window before timeout.";
            return { ok, waitedMs: Math.max(0, now() - startedMs), matched: ok ? hit ?? null : null, observation,
              ...(ok ? {} : { reason }) };
          }
          await sleep(Math.min(250, remainingMs));
        }
      }
      const seat = await deps.ensureProvider();
      // The driver refuses a `wait` outright while a real gesture holds the
      // mouse button: the request would be handled on the main thread nested
      // inside the drag's own run-loop pump, so polling there would keep the
      // button down for the whole timeout. A gesture is a bounded, human-scale
      // thing, so the right answer is to come back — but only until this wait's
      // own deadline, which is the one clock the caller agreed to.
      let reply: Awaited<ReturnType<typeof seat.input>> = { ok: false };
      while (true) {
        const remainingMs = Math.max(0, deadlineMs - now());
        try {
          reply = await seat.input({
            laneId,
            command: "wait",
            mode: "accessibility",
            payload: {
              text: args.text ?? null,
              gone: args.gone ?? null,
              windowTitle: args.windowTitle ?? null,
              timeoutMs: remainingMs,
            },
            timeoutMs: remainingMs + 5_000,
          });
          break;
        } catch (error) {
          if (!isGestureInFlight(error)) throw error;
          const untilDeadlineMs = deadlineMs - now();
          if (untilDeadlineMs <= 0) {
            // Out of time while the gesture was still running. This is the same
            // answer an unmatched poll gives, because it is the same fact: the
            // condition did not become true inside the window the caller asked
            // for.
            reply = { ok: false };
            break;
          }
          await sleep(Math.min(GESTURE_RETRY_DELAY_MS, untilDeadlineMs));
        }
      }
      const observation = await observeInternal({
        laneId,
        chatSessionId: args.chatSessionId ?? null,
        caption: "wait",
      });
      const matchedIndex = typeof reply.resolvedIndex === "number" ? reply.resolvedIndex : null;
      // Older native helpers may return success after a partial display walk.
      const incomplete = !args.text?.trim() && !args.windowTitle?.trim() && !!args.gone?.trim()
        && (reply.truncated === true || !!reply.truncatedReason
          || (Array.isArray(reply.stalledApps) && reply.stalledApps.length > 0));
      return {
        // The driver answers `ok` itself: a `gone` or `windowTitle` wait
        // succeeds with no element, so an index is evidence of a match rather
        // than the definition of success.
        ok: reply.ok === true && !incomplete,
        ...(incomplete ? { reason: "A partial display read cannot confirm absence. Narrow the wait with --window." } : {}),
        waitedMs: Math.max(0, now() - startedMs),
        matched: matchedIndex != null
          ? observation.elements.find((element) => element.index === matchedIndex) ?? null
          : null,
        observation,
      };
    },

    async screenshot(args: MacDesktopScreenshotArgs): Promise<MacDesktopScreenshotResult> {
      const laneId = args.laneId.trim();
      const display = deps.requireDisplay(laneId);
      const seat = await deps.ensureProvider();
      deps.assertPermission("screenRecording");
      const filePath = args.out
        ? await observations.resolveOutPath({ laneId, out: args.out })
        : observations.scratchPath(`mac-desktop-${laneId}`, "png");
      const reply = await seat.screenshot({
        laneId,
        windowId: args.windowId ?? null,
        path: filePath,
      });
      ownership.touchDisplay(laneId);
      const width = asNumber(reply.width, display.width);
      const height = asNumber(reply.height, display.height);
      const replyWindowBounds = asRecord(reply.windowBounds);
      const cachedWindowBounds = args.windowId != null
        ? (observations.latest(laneId)?.windows.find((w) => w.id === args.windowId)?.frame ?? null)
        : null;
      const windowBounds = typeof replyWindowBounds.width === "number" && typeof replyWindowBounds.height === "number"
        ? {
          x: asNumber(replyWindowBounds.x, 0),
          y: asNumber(replyWindowBounds.y, 0),
          width: replyWindowBounds.width,
          height: replyWindowBounds.height,
        }
        : cachedWindowBounds;
      const windowWidth = asNumber(reply.windowWidth, windowBounds?.width ?? 0);
      const windowCapture = args.windowId != null || windowWidth > 0 || windowBounds != null;
      const geometry = {
        displayBounds: { ...display.origin, width: display.width, height: display.height },
        ...(windowBounds ? { windowBounds } : {}),
        screenshotSize: { width, height },
        screenshotScale: windowWidth > 0 ? width / windowWidth : windowCapture ? 1 : width / display.width,
        coordinateSpace: windowBounds
          ? `window-local image, add (${windowBounds.x},${windowBounds.y}) for global input`
          : windowCapture
            ? "window-local image, add window origin for global input"
            : deps.platform === "darwin" ? "global points" : "desktop pixels",
      };
      return {
        ...geometry,
        laneId,
        filePath: asNullableString(reply.filePath) ?? filePath,
        width, height,
        capturedAt: asNullableString(reply.capturedAt) ?? new Date(now()).toISOString(),
      };
    },
  };
}

export type MacDesktopInput = ReturnType<typeof createMacDesktopInput>;
