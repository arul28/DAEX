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
export const COPILOT_MODES = ["teach", "assist", "drive", "background"] as const;
export type CopilotMode = (typeof COPILOT_MODES)[number];

/** cyan: watching or teaching. emerald: acting. amber: a risky step. crimson: the person took over. */
export const COPILOT_TONES = ["cyan", "emerald", "amber", "crimson"] as const;
export type CopilotTone = (typeof COPILOT_TONES)[number];

export const COPILOT_ANNOTATION_KINDS = ["ring", "arrow", "ripple", "cursor", "strokes"] as const;
export type CopilotAnnotationKind = (typeof COPILOT_ANNOTATION_KINDS)[number];

export const COPILOT_INPUT_OPS = ["click", "hover", "type", "press", "scroll", "drag"] as const;
export type CopilotInputOp = (typeof COPILOT_INPUT_OPS)[number];

export const COPILOT_MODIFIERS = ["cmd", "shift", "option", "control"] as const;
export type CopilotModifier = (typeof COPILOT_MODIFIERS)[number];

/** What the person did to stop screen control. `latch`: the drawing process read the stop first. */
export const COPILOT_BRAKE_CAUSES = [
  "mouse_move", "click", "scroll", "key", "double_escape", "brake_lost", "latch",
] as const;
export type CopilotBrakeCause = (typeof COPILOT_BRAKE_CAUSES)[number];

/** Why a session ended. */
export const COPILOT_END_REASONS = [
  "stopped", "turn_ended", "person_ended", "idle", "native_lost", "chat_closed",
] as const;
export type CopilotEndReason = (typeof COPILOT_END_REASONS)[number];

/** The typed refusals. Every message starts with its code. */
export const COPILOT_ERROR_CODES = [
  // Who may use it
  "copilot_scout_only",
  "copilot_local_only",
  "copilot_cloud_refused",
  "copilot_unsupported_platform",
  "copilot_busy",
  // What the session allows
  "copilot_not_started",
  "copilot_teach_no_input",
  "copilot_look_first",
  "copilot_cancelled",
  "copilot_target_changed",
  "copilot_target_refused",
  "copilot_person_active",
  "copilot_app_ambiguous",
  "copilot_invalid",
  // The computer is not ready for it
  "copilot_helper_missing",
  "copilot_permission_needed",
  "copilot_native_failed",
] as const;
export type CopilotErrorCode = (typeof COPILOT_ERROR_CODES)[number];

export const COPILOT_PLACEMENTS = [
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
export const COPILOT_WINDOW_OPS = ["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"] as const;
export type CopilotWindowOp = (typeof COPILOT_WINDOW_OPS)[number];
/**
 * `windowId` (from `look.windows`) targets one exact window, so two windows of one app never get confused.
 * `app` may be left out only when `windowId` is given; the helper then resolves and re-checks the owner.
 */
export type CopilotWindowArgs = { op: CopilotWindowOp; app?: string; placement?: typeof COPILOT_PLACEMENTS[number]; windowId?: number };

/** Where a window sits on its display. */
export type CopilotWindowRegion = "left" | "right" | "center" | "full";

/** One regular, visible window on the looked-at display, front to back. Coordinates are global screen points. */
export type CopilotDesktopWindow = {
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
  region: CopilotWindowRegion;
  /** The window with the keyboard. */
  focused: boolean;
  fullScreen: boolean;
  displayId?: number;
};

/** A display's bounds in global screen points. */
export type CopilotDisplayBounds = CopilotRect;

/** What a window op ended on: the exact window and its verified frame. */
export type CopilotWindowResult = {
  submitted: true;
  op: CopilotWindowOp;
  app: string;
  placement?: typeof COPILOT_PLACEMENTS[number];
  windowId?: number;
  frame?: CopilotRect;
  region?: CopilotWindowRegion;
  /** `focus` on an app that keeps no window open. */
  windowCount?: number;
  targetContext: CopilotTargetContext | null;
  next: string;
};

export type CopilotPoint = { x: number; y: number };
export type CopilotRect = { x: number; y: number; width: number; height: number };

/** A point in the pixels of the newest look, an element `#ref` index, or text that is in it exactly once. */
export type CopilotTarget = CopilotPoint | { text: string } | { ref: number };

export type CopilotLookScope = "auto" | "window" | "display";

export type CopilotBatchStep =
  | { op: CopilotWindowOp; app?: string; placement?: typeof COPILOT_PLACEMENTS[number]; windowId?: number }
  | { op: "navigate"; url: string; app?: string; windowId?: number; newTab?: boolean; waitMs?: number }
  | { op: "switch_tab"; index: number; app?: string; windowId?: number }
  | {
    op: "click";
    target: CopilotTarget;
    button?: "left" | "right";
    count?: number;
    modifiers?: CopilotModifier[];
    intent?: string;
  }
  | { op: "hover"; target: CopilotTarget; intent?: string }
  | { op: "type"; text: string; intent?: string }
  | { op: "press"; key: string; modifiers?: CopilotModifier[]; intent?: string }
  | { op: "scroll"; target?: CopilotTarget; dx?: number; dy?: number; autoFocus?: boolean; intent?: string }
  | { op: "drag"; points: ReadonlyArray<CopilotPoint>; modifiers?: CopilotModifier[]; intent?: string }
  | { op: "ring" | "arrow" | "ripple"; target: CopilotTarget; width?: number; height?: number; label?: string; tone?: CopilotTone; id?: string }
  | { op: "say"; label: string }
  | { op: "clear"; id?: string }
  | { op: "wait"; ms: number }
  | { op: "settle"; timeoutMs?: number }
  | { op: "look"; scope?: CopilotLookScope; windowId?: number }
  | { op: "copy_screenshot"; region?: CopilotRect; saveToDesktop?: boolean; filename?: string; intent?: string };

export type CopilotBatchStepResult = {
  step: number;
  op: CopilotBatchStep["op"];
  ok: boolean;
  ms: number;
  reviewed?: boolean;
  changed?: boolean;
  detail?: string;
  error?: string;
  /** Window ops and navigate: the exact window the step ended on, and its verified frame. */
  windowId?: number;
  frame?: CopilotRect;
  /** Audited recipient window/owner that received pointer/keyboard input. */
  targetWindowId?: number;
  targetOwner?: string;
};

export type CopilotBatchResult = {
  ok: boolean;
  completedCount: number;
  totalMs: number;
  results: CopilotBatchStepResult[];
  look?: CopilotLook;
};

export type CopilotAnnotateArgs = {
  kind: CopilotAnnotationKind;
  /** Required for ring, arrow, ripple, cursor; omitted for freehand `strokes`. */
  target?: CopilotTarget;
  /** Polyline strokes in the newest look's pixels (for `kind: "strokes"`). */
  strokes?: ReadonlyArray<ReadonlyArray<CopilotPoint>>;
  /** Stroke width in points for `kind: "strokes"`. */
  strokeWidth?: number;
  /** The size of a ring around a point, in the look's pixels. A ring on text takes the text's size. */
  width?: number;
  height?: number;
  label?: string;
  tone?: CopilotTone;
  /** Draws over the annotation with this id. */
  id?: string;
};

export type CopilotAnnotateResult = {
  id: string | null;
  visible: boolean;
  clipped: boolean;
  rect: CopilotRect | null;
  state: "visible" | "clipped" | "off_screen" | "transient";
};

export type CopilotInputArgs = {
  op: CopilotInputOp;
  /** Required for a click and a scroll. Typing and keys go to the control that has the keyboard. */
  target?: CopilotTarget;
  /** Polyline path in the newest look's pixels (for `op: "drag"`). */
  points?: ReadonlyArray<CopilotPoint>;
  button?: "left" | "right";
  count?: number;
  modifiers?: CopilotModifier[];
  text?: string;
  key?: string;
  dx?: number;
  dy?: number;
  /** What the Scout believes the control is. It can only make the step more careful. */
  intent?: string;
};

export type CopilotScreenText = { text: string; x: number; y: number; width: number; height: number };

export type CopilotElement = Omit<CopilotScreenText, "text"> & { label: string; role: string; enabled: boolean };

/** One browser tab inside a visible browser window. */
export type CopilotBrowserTab = { index: number; title: string; url: string; active: boolean };

/** Read-only snapshot of open tabs for a visible browser window (populated on macOS when accessible). */
export type CopilotBrowserWindowTabs = { app: string; windowId: number; tabs: CopilotBrowserTab[] };

export type CopilotLook = {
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
  frameRect?: CopilotRect;
  /** Bounds of the looked-at display, in global screen points. */
  display?: CopilotDisplayBounds;
  /** Every targetable window on that display, front to back (DAEX, password managers and ghost stubs left out). */
  windows?: CopilotDesktopWindow[];
  /** Open tabs per visible browser window when accessible (Safari/Chromium on macOS). */
  browserTabs?: CopilotBrowserWindowTabs[];
  /** Read on this computer. Positions are centers, in the screenshot's pixels. */
  elements: CopilotElement[];
  /** Distinct visible labels, with Accessibility bounds preferred over overlapping OCR. */
  texts: CopilotScreenText[];
  /** False when the local text reader failed, so no texts does not mean an empty screen. */
  textsRead: boolean;
  /** Timing breakdown in milliseconds (for perf telemetry). */
  timingMs?: { captureMs: number; treeMs: number; ocrMs: number; totalMs: number };
};

export type CopilotInputResult = {
  done: true;
  op: CopilotInputOp;
  /** The step was shown with a countdown first. */
  reviewed: boolean;
  next: string;
};

export type CopilotModeCapability = {
  draw: boolean;
  foregroundInput: boolean;
  backgroundInput: boolean;
  windowControl: boolean;
  scrollAndKeys: boolean;
  drag: boolean;
  notes: string;
};

export type CopilotCapabilities = {
  platform: string;
  modes: Record<CopilotMode, CopilotModeCapability>;
  current: CopilotModeCapability | null;
};

export type CopilotTargetContext = {
  app?: string;
  owner?: string;
  pid?: number;
  windowId?: number;
  profile?: string;
  account?: string;
};

export type CopilotReviewDecisionResult = {
  decided: boolean;
  id: string | null;
  decision: "allow" | "cancel";
};

export type CopilotStatus = {
  supported: boolean;
  active: boolean;
  mode: CopilotMode | null;
  /** This chat holds the session. */
  mine: boolean;
  /** The person's hand stopped screen control and they still have the screen. */
  heldByPerson: boolean;
  /** DAEX's own overlay windows, which every capture leaves out. */
  overlayWindowIds: number[];
  startedAt: string | null;
  /** Explicit manifest of what each screen control mode can and cannot do. */
  capabilities?: CopilotCapabilities;
  /** Preserved target context across actions and mode escalations. */
  targetContext?: CopilotTargetContext | null;
  /** Pending review card awaiting the person's Allow/Cancel decision, if any. */
  pendingReview?: { id: string; label: string } | null;
  /** Native stage helper build provenance (path + truncated SHA-256). */
  helperPath?: string;
  helperSha256?: string;
};

/** The actions that read or drive the person's screen, so a person's hold refuses them. */
const COPILOT_HELD_ACTIONS = new Set(["start", "look", "annotate", "input", "do"]);

export function copilotActionWaitsForHold(action: string): boolean {
  return COPILOT_HELD_ACTIONS.has(action);
}
