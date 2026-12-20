/**
 * Screen control: a Scout draws and acts on the screen the person
 * looks at, on the same computer, and the person's hand stops it at once.
 */

/**
 * `teach`: the Scout only draws; every input is refused.
 * `assist`: the person works too, so each action is shown before it happens.
 * `drive`: the Scout works at full speed. The brake stays armed.
 * `background`: only control-specific actions, without foreground input.
 */
export const SCREEN_CONTROL_SESSION_MODES = ["teach", "assist", "drive", "background"] as const;
export type ScreenControlSessionMode = (typeof SCREEN_CONTROL_SESSION_MODES)[number];

/** cyan: watching or teaching. emerald: acting. amber: a risky step. crimson: the person took over. */
export const SCREEN_CONTROL_TONES = ["cyan", "emerald", "amber", "crimson"] as const;
export type ScreenControlTone = (typeof SCREEN_CONTROL_TONES)[number];

export const SCREEN_CONTROL_ANNOTATION_KINDS = ["ring", "arrow", "ripple", "cursor", "strokes"] as const;
export type ScreenControlAnnotationKind = (typeof SCREEN_CONTROL_ANNOTATION_KINDS)[number];

export const SCREEN_CONTROL_INPUT_OPS = ["click", "hover", "type", "press", "scroll", "drag"] as const;
export type ScreenControlInputOp = (typeof SCREEN_CONTROL_INPUT_OPS)[number];

export const SCREEN_CONTROL_MODIFIERS = ["cmd", "shift", "option", "control"] as const;
export type ScreenControlModifier = (typeof SCREEN_CONTROL_MODIFIERS)[number];

/** What the person did to stop screen control. `latch`: the drawing process read the stop first. */
export const SCREEN_CONTROL_BRAKE_CAUSES = [
  "mouse_move", "click", "scroll", "key", "double_escape", "brake_lost", "latch",
] as const;
export type ScreenControlBrakeCause = (typeof SCREEN_CONTROL_BRAKE_CAUSES)[number];

/** Why a session ended. */
export const SCREEN_CONTROL_END_REASONS = [
  "stopped", "turn_ended", "person_ended", "idle", "native_lost", "chat_closed",
] as const;
export type ScreenControlEndReason = (typeof SCREEN_CONTROL_END_REASONS)[number];

/** The typed refusals. Every message starts with its code. */
export const SCREEN_CONTROL_ERROR_CODES = [
  // Who may use it
  "screen_control_scout_only",
  "screen_control_local_only",
  "screen_control_cloud_refused",
  "screen_control_unsupported_platform",
  "screen_control_busy",
  // What the session allows
  "screen_control_not_started",
  "screen_control_teach_no_input",
  "screen_control_look_first",
  "screen_control_cancelled",
  "screen_control_target_changed",
  "screen_control_target_refused",
  "screen_control_person_active",
  "screen_control_app_ambiguous",
  "screen_control_invalid",
  // The computer is not ready for it
  "screen_control_helper_missing",
  "screen_control_permission_needed",
  "screen_control_native_failed",
] as const;
export type ScreenControlErrorCode = (typeof SCREEN_CONTROL_ERROR_CODES)[number];

export const SCREEN_CONTROL_PLACEMENTS = [
  "left",
  "right",
  "top",
  "bottom",
  "full",
  "center",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
  "left-third",
  "center-third",
  "right-third",
  "left-two-thirds",
  "right-two-thirds",
] as const;
/** App window lifecycle ops. Each one is verified on screen before it reports success. */
export const SCREEN_CONTROL_WINDOW_OPS = ["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"] as const;
export type ScreenControlWindowOp = (typeof SCREEN_CONTROL_WINDOW_OPS)[number];
/**
 * `windowId` (from `look.windows`) targets one exact window, so two windows of one app never get confused.
 * `app` may be left out only when `windowId` is given; the helper then resolves and re-checks the owner.
 */
export type ScreenControlWindowArgs = { op: ScreenControlWindowOp; app?: string; placement?: typeof SCREEN_CONTROL_PLACEMENTS[number]; windowId?: number };

/** Where a window sits on its display. */
export type ScreenControlWindowRegion = "left" | "right" | "center" | "full";

/** One regular, visible window on the looked-at display, front to back. Coordinates are global screen points. */
export type ScreenControlDesktopWindow = {
  windowId: number;
  pid: number;
  /** Display name, such as "Safari". */
  app: string;
  /** Bundle id, such as "com.apple.Safari". */
  owner: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  region: ScreenControlWindowRegion;
  /** The window with the keyboard. */
  focused: boolean;
  fullScreen: boolean;
  displayId?: number;
};

/** A display's bounds in global screen points. */
export type ScreenControlDisplayBounds = ScreenControlRect;

/** What a window op ended on: the exact window and its verified frame. */
export type ScreenControlWindowResult = {
  submitted: true;
  op: ScreenControlWindowOp;
  app: string;
  placement?: typeof SCREEN_CONTROL_PLACEMENTS[number];
  windowId?: number;
  frame?: ScreenControlRect;
  region?: ScreenControlWindowRegion;
  /** `focus` on an app that keeps no window open. */
  windowCount?: number;
  targetContext: ScreenControlTargetContext | null;
  next: string;
};

export type ScreenControlPoint = { x: number; y: number };
export type ScreenControlRect = { x: number; y: number; width: number; height: number };

/** A point in the pixels of the newest look, an element `#ref` index, or text that is in it exactly once. */
export type ScreenControlTarget = ScreenControlPoint | { text: string } | { ref: number };

export type ScreenControlLookScope = "auto" | "window" | "display";

export type ScreenControlBatchStep =
  | { op: ScreenControlWindowOp; app?: string; placement?: typeof SCREEN_CONTROL_PLACEMENTS[number]; windowId?: number }
  | { op: "navigate"; url: string; app?: string; windowId?: number; newTab?: boolean; waitMs?: number }
  | { op: "switch_tab"; index: number; app?: string; windowId?: number }
  | {
    op: "click";
    target: ScreenControlTarget;
    button?: "left" | "right";
    count?: number;
    modifiers?: ScreenControlModifier[];
    intent?: string;
  }
  | { op: "hover"; target: ScreenControlTarget; intent?: string }
  | { op: "type"; text: string; intent?: string }
  | { op: "press"; key: string; modifiers?: ScreenControlModifier[]; intent?: string }
  | { op: "scroll"; target?: ScreenControlTarget; dx?: number; dy?: number; autoFocus?: boolean; intent?: string }
  | { op: "drag"; points: ReadonlyArray<ScreenControlPoint>; modifiers?: ScreenControlModifier[]; intent?: string }
  | { op: "ring" | "arrow" | "ripple"; target: ScreenControlTarget; width?: number; height?: number; label?: string; tone?: ScreenControlTone; id?: string }
  | { op: "say"; label: string }
  | { op: "clear"; id?: string }
  | { op: "wait"; ms: number }
  | { op: "settle"; timeoutMs?: number }
  | { op: "look"; scope?: ScreenControlLookScope; windowId?: number }
  | { op: "copy_screenshot"; region?: ScreenControlRect; saveToDesktop?: boolean; filename?: string; intent?: string };

export type ScreenControlBatchStepResult = {
  step: number;
  op: ScreenControlBatchStep["op"];
  ok: boolean;
  ms: number;
  reviewed?: boolean;
  changed?: boolean;
  detail?: string;
  error?: string;
  /** Window ops and navigate: the exact window the step ended on, and its verified frame. */
  windowId?: number;
  frame?: ScreenControlRect;
  /** Audited recipient window/owner that received pointer/keyboard input. */
  targetWindowId?: number;
  targetOwner?: string;
};

export type ScreenControlBatchResult = {
  ok: boolean;
  completedCount: number;
  totalMs: number;
  results: ScreenControlBatchStepResult[];
  look?: ScreenControlLook;
};

export type ScreenControlAnnotateArgs = {
  kind: ScreenControlAnnotationKind;
  /** Required for ring, arrow, ripple, cursor; omitted for freehand `strokes`. */
  target?: ScreenControlTarget;
  /** Polyline strokes in the newest look's pixels (for `kind: "strokes"`). */
  strokes?: ReadonlyArray<ReadonlyArray<ScreenControlPoint>>;
  /** Stroke width in points for `kind: "strokes"`. */
  strokeWidth?: number;
  /** The size of a ring around a point, in the look's pixels. A ring on text takes the text's size. */
  width?: number;
  height?: number;
  label?: string;
  tone?: ScreenControlTone;
  /** Draws over the annotation with this id. */
  id?: string;
};

export type ScreenControlAnnotateResult = {
  id: string | null;
  visible: boolean;
  clipped: boolean;
  rect: ScreenControlRect | null;
  state: "visible" | "clipped" | "off_screen" | "transient";
};

export type ScreenControlInputArgs = {
  op: ScreenControlInputOp;
  /** Required for a click and a scroll. Typing and keys go to the control that has the keyboard. */
  target?: ScreenControlTarget;
  /** Polyline path in the newest look's pixels (for `op: "drag"`). */
  points?: ReadonlyArray<ScreenControlPoint>;
  button?: "left" | "right";
  count?: number;
  modifiers?: ScreenControlModifier[];
  text?: string;
  key?: string;
  dx?: number;
  dy?: number;
  /** What the Scout believes the control is. It can only make the step more careful. */
  intent?: string;
};

export type ScreenControlScreenText = { text: string; x: number; y: number; width: number; height: number };

export type ScreenControlElement = Omit<ScreenControlScreenText, "text"> & { label: string; role: string; enabled: boolean };

/** One browser tab inside a visible browser window. */
export type ScreenControlBrowserTab = { index: number; title: string; url: string; active: boolean };

/** Read-only snapshot of open tabs for a visible browser window (populated on macOS when accessible). */
export type ScreenControlBrowserWindowTabs = { app: string; windowId: number; tabs: ScreenControlBrowserTab[] };

export type ScreenControlLook = {
  screenshotPath: string;
  width: number;
  height: number;
  displayId: number;
  /** Whether this frame captured the focused window at native res or the whole display. */
  scope?: "window" | "display";
  windowId?: number;
  pid?: number;
  windowTitle?: string;
  owner?: string;
  /** Global screen bounds of the captured frame (window or display). */
  frameRect?: ScreenControlRect;
  /** Bounds of the looked-at display, in global screen points. */
  display?: ScreenControlDisplayBounds;
  /** Every targetable window on that display, front to back (DAEX, password managers and ghost stubs left out). */
  windows?: ScreenControlDesktopWindow[];
  /** Open tabs per visible browser window when accessible (Safari/Chromium on macOS). */
  browserTabs?: ScreenControlBrowserWindowTabs[];
  /** Read on this computer. Positions are centers, in the screenshot's pixels. */
  elements: ScreenControlElement[];
  /** Distinct visible labels, with Accessibility bounds preferred over overlapping OCR. */
  texts: ScreenControlScreenText[];
  /** False when the local text reader failed, so no texts does not mean an empty screen. */
  textsRead: boolean;
  /** Timing breakdown in milliseconds (for perf telemetry). */
  timingMs?: { captureMs: number; treeMs: number; ocrMs: number; totalMs: number };
};

export type ScreenControlInputResult = {
  done: true;
  op: ScreenControlInputOp;
  /** The step was shown with a countdown first. */
  reviewed: boolean;
  next: string;
};

export type ScreenControlModeCapability = {
  draw: boolean;
  foregroundInput: boolean;
  backgroundInput: boolean;
  windowControl: boolean;
  scrollAndKeys: boolean;
  drag: boolean;
  notes: string;
};

export type ScreenControlCapabilities = {
  platform: string;
  modes: Record<ScreenControlSessionMode, ScreenControlModeCapability>;
  current: ScreenControlModeCapability | null;
};

export type ScreenControlTargetContext = {
  app?: string;
  owner?: string;
  pid?: number;
  windowId?: number;
  profile?: string;
  account?: string;
};

export type ScreenControlReviewDecisionResult = {
  decided: boolean;
  id: string | null;
  decision: "allow" | "cancel";
};

export type ScreenControlStatus = {
  supported: boolean;
  active: boolean;
  mode: ScreenControlSessionMode | null;
  /** This chat holds the session. */
  mine: boolean;
  /** The person's hand stopped screen control and they still have the screen. */
  heldByPerson: boolean;
  /** DAEX's own overlay windows, which every capture leaves out. */
  overlayWindowIds: number[];
  startedAt: string | null;
  /** Explicit manifest of what each screen control mode can and cannot do. */
  capabilities?: ScreenControlCapabilities;
  /** Preserved target context across actions and mode escalations. */
  targetContext?: ScreenControlTargetContext | null;
  /** Pending review card awaiting the person's Allow/Cancel decision, if any. */
  pendingReview?: { id: string; label: string } | null;
  /** Native stage helper build provenance (path + truncated SHA-256). */
  helperPath?: string;
  helperSha256?: string;
};

/** The actions that read or drive the person's screen, so a person's hold refuses them. */
const SCREEN_CONTROL_HELD_ACTIONS = new Set(["start", "look", "annotate", "input", "do"]);

export function screenControlActionWaitsForHold(action: string): boolean {
  return SCREEN_CONTROL_HELD_ACTIONS.has(action);
}
