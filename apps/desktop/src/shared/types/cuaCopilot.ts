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

export const COPILOT_INPUT_OPS = ["click", "type", "press", "scroll", "drag"] as const;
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

export const COPILOT_PLACEMENTS = ["left", "right", "full", "top-left", "top-right", "bottom-left", "bottom-right"] as const;
export type CopilotWindowArgs = { op: "open" | "focus" | "tile"; app: string; placement?: typeof COPILOT_PLACEMENTS[number] };

export type CopilotPoint = { x: number; y: number };
export type CopilotRect = { x: number; y: number; width: number; height: number };

/** A point in the pixels of the newest look, or text that is in it exactly once. */
export type CopilotTarget = CopilotPoint | { text: string };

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

export type CopilotLook = {
  screenshotPath: string;
  width: number;
  height: number;
  displayId: number;
  /** Read on this computer. Positions are centers, in the screenshot's pixels. */
  elements: CopilotElement[];
  /** Distinct visible labels, with Accessibility bounds preferred over overlapping OCR. */
  texts: CopilotScreenText[];
  /** False when the local text reader failed, so no texts does not mean an empty screen. */
  textsRead: boolean;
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
};

/** The actions that read or drive the person's screen, so a person's hold refuses them. */
const COPILOT_HELD_ACTIONS = new Set(["start", "look", "annotate", "input", "do"]);

export function copilotActionWaitsForHold(action: string): boolean {
  return COPILOT_HELD_ACTIONS.has(action);
}
