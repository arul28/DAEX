/**
 * The contract of the computer-use muscle memory cache
 * (`main/services/cua/muscleMemory`): what a saved flow holds, and what its
 * calls answer. Nothing here can carry a typed value: a `fill` step says which
 * field, and the caller brings the text.
 */
import type { CuaSurface } from "./cuaTelemetry";

export const CUA_STEP_ACTIONS = ["click", "fill", "toggle", "press"] as const;
export type CuaStepAction = (typeof CUA_STEP_ACTIONS)[number];

export const CUA_STEP_EXPECTATIONS = ["appears", "gone", "changed"] as const;
export type CuaStepExpectation = (typeof CUA_STEP_EXPECTATIONS)[number];

/**
 * What identifies a step's target. Every signal present must agree with the
 * live element. There are no coordinates, so a target that only moved matches.
 */
export type CuaTargetFingerprint = {
  role?: string;
  /** The accessible name, lowercase with single spaces. */
  label?: string;
  /** The app's own id for the element (test id, AutomationId, resource id). */
  identifier?: string;
  /** The row or container that tells this target from its twins ("alice's row"). */
  context?: string;
  /** The names of the dialogs that were open; "" is a dialog without a name. */
  dialogs?: string[];
};

export type CuaFlowStep = {
  action: CuaStepAction;
  target: CuaTargetFingerprint;
  /** `press` only: a named key or a shortcut, never a typed character. */
  key?: string;
  /** What the caller should see after the step. */
  expect?: { kind: CuaStepExpectation; label?: string };
};

/** A step to save. `sensitive` marks a field the caller knows is secret; its flow is refused. */
export type CuaFlowStepInput = CuaFlowStep & { sensitive?: boolean };

export type CuaFlowKey = {
  surface: CuaSurface;
  /** What the flow belongs to: an app id, a site origin. Only its hash is stored. */
  scopeKey: string;
  /** What the flow does. Only its hash is stored. */
  goalKey: string;
};

export type CuaFlow = {
  /** Names this recording. A later `recordFlow` for the same goal makes it void. */
  flowId: string;
  surface: CuaSurface;
  steps: CuaFlowStep[];
};

/**
 * A live element of any surface. The browser, App Control, desktop, iOS and
 * Android element types all fit as they are; add `context` to tell rows apart.
 */
export type CuaLiveElement = {
  ref?: string | null;
  handle?: string | null;
  id?: string | null;
  role?: string | null;
  subrole?: string | null;
  elementType?: string | null;
  tagName?: string | null;
  title?: string | null;
  label?: string | null;
  ariaLabel?: string | null;
  text?: string | null;
  value?: string | null;
  placeholder?: string | null;
  identifier?: string | null;
  testId?: string | null;
  context?: string | null;
  enabled?: boolean | null;
  disabled?: boolean | null;
  password?: boolean | null;
  parentIndex?: number | null;
};

export type CuaMatchOptions = {
  /**
   * The names of the dialogs open now. Pass it when the surface knows better
   * than its element list: a web page's interactive elements leave the dialog
   * itself out. Without it, dialogs are found by role.
   */
  dialogs?: readonly string[];
};

export type CuaMatchRefusal = "unexpected_modal" | "missing_target" | "ambiguous_target";

export type CuaStepMatch<E extends CuaLiveElement = CuaLiveElement> =
  /** `element` is null only for a key press that names no target. */
  | { matched: true; element: E | null; ref: string | null }
  | { matched: false; reason: CuaMatchRefusal };

export type CuaRecordRefusal =
  | "invalid_flow"
  /** A secret field, or a secret in a label. */
  | "sensitive_input"
  /** Neither a label nor an identifier names the target. */
  | "unidentifiable_target"
  /** More than one live element fits the fingerprint. */
  | "ambiguous_target"
  /** The flow was dropped, or recorded again, since it was looked up. */
  | "flow_replaced"
  | "storage_failed";

export type CuaFingerprintResult =
  | { ok: true; fingerprint: CuaTargetFingerprint }
  | { ok: false; reason: CuaRecordRefusal };

export type CuaRecordResult =
  | { recorded: true; flowId: string }
  | { recorded: false; reason: CuaRecordRefusal };
