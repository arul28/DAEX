/**
 * The contract of the computer-use muscle memory cache
 * (`main/services/cua/muscleMemory`): what a saved flow holds, and what its
 * calls answer. Nothing here can carry a typed value: a `fill` step says which
 * field, and the caller brings the text.
 */
import type { CuaSurface } from "./cuaTelemetry";

export const CUA_STEP_ACTIONS = ["click", "fill", "select", "toggle", "press"] as const;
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
  /** The name of each dialog that was open; "" is a dialog without a name. */
  dialogs?: string[];
};

export type CuaFlowStep = {
  /** Reflex will not replay a legacy step with no validated risk score. */
  risky?: number;
  target: CuaTargetFingerprint;
  /** What the caller should see after the step. `label` is dropped once text was typed: it may repeat it. */
  expect?: { kind: CuaStepExpectation; label?: string; stateHash?: string };
} & (
  | { action: "click" | "fill" | "select" }
  /** On or off after the step: a blind second toggle undoes the first. */
  | { action: "toggle"; to: boolean }
  /** A named key or a shortcut, never a typed character. */
  | { action: "press"; key: string }
);

/** A step to save. `sensitive` marks a field the caller knows is secret; its flow is refused. */
export type CuaFlowStepInput = CuaFlowStep & { sensitive?: boolean };

/**
 * The text typed during the run. Only compared, never stored: a step whose
 * label repeats it (the search result that was clicked) refuses the flow. When
 * a step is a `fill`, pass it to `fingerprintElement` and `recordFlow`, or such
 * a label is saved.
 */
export type CuaTypedText = { typed?: readonly string[] };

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

type CuaLiveFrame = { x: number; y: number; width: number; height: number };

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
  checked?: boolean | null;
  /** The field hides its text. */
  password?: boolean | null;
  /** The user can type into it. Guessed from the role when absent. */
  editable?: boolean | null;
  /** Where the parent is in the same list, so pass the list whole. */
  parentIndex?: number | null;
  frame?: CuaLiveFrame | null;
  bounds?: CuaLiveFrame | null;
  metadata?: Record<string, unknown> | null;
};

export type CuaMatchOptions = {
  surface: CuaSurface;
  /**
   * The name of each dialog open now. Only the macOS and Windows desktop lists
   * show dialogs on their own; every other surface must pass this, `[]` for none.
   */
  dialogs?: readonly string[];
  /** Live document `performance.timeOrigin` for web/CDP surfaces. */
  timeOrigin?: number | null;
  /** Expected document `performance.timeOrigin` bound earlier in the same flow/session. */
  expectedTimeOrigin?: number | null;
  /** True when the live tree walk hit a cap/timeout/stall: absence must mean unknown, never missing_target. */
  incompleteTree?: boolean;
};

export type CuaMatchRefusal =
  | "unexpected_modal"
  | "missing_target"
  | "incomplete_tree"
  | "ambiguous_target"
  /** A control with the same role/label/identifier exists, but its row/container context changed (recycled row). */
  | "context_changed"
  /** The document `timeOrigin` changed since the step/flow was bound. */
  | "document_reloaded"
  /** This surface's element list does not show dialogs, and the caller passed none. */
  | "dialogs_unknown";

export type CuaStepMatch<E extends CuaLiveElement = CuaLiveElement> =
  | {
      matched: true;
      /** Null only for a key press that names no target. */
      element: E | null;
      ref: string | null;
      /** `toggle` only. `already_set`: do not act. `unknown`: the surface does not say; look first. */
      toggle?: "needed" | "already_set" | "unknown";
    }
  | { matched: false; reason: CuaMatchRefusal };

export type CuaRecordRefusal =
  | "invalid_flow"
  /** A secret field, or a secret in a label. */
  | "sensitive_input"
  /** Neither a label nor an identifier names the target. */
  | "unidentifiable_target"
  /** More than one live element fits the fingerprint. */
  | "ambiguous_target"
  | "dialogs_unknown"
  /** The flow was dropped, or recorded again, since it was looked up. */
  | "flow_replaced"
  | "storage_failed";

export type CuaFingerprintResult =
  | { ok: true; fingerprint: CuaTargetFingerprint }
  | { ok: false; reason: CuaRecordRefusal };

export type CuaRecordResult =
  | { recorded: true; flowId: string }
  | { recorded: false; reason: CuaRecordRefusal };

/**
 * A step inside a parameterized template. Never carries a literal typed value:
 * a `fill` step references a `{slotN}` placeholder (e.g. `"slot0"`) extracted
 * from the live goal at replay time.
 */
export type CuaParameterizedStep = CuaFlowStep & {
  slotRef?: string;
};

export type CuaParameterizedStepInput = CuaFlowStepInput & {
  slotRef?: string;
};

export type CuaParameterizedRefusal =
  | CuaRecordRefusal
  | "destructive_goal"
  | "typed_text_not_parameterizable"
  | "pattern_too_broad";

export type CuaParameterizedMatchRefusal =
  | CuaMatchRefusal
  | "sensitive_target"
  | "missing_slot_value";

export type CuaParameterizedMatchOptions = CuaMatchOptions & {
  /** Extracted `{slotN}` values from `lookupParameterizedFlow` for replaying `fill` steps. */
  slots?: Readonly<Record<string, string>>;
};

export type CuaParameterizedStepMatch<E extends CuaLiveElement = CuaLiveElement> =
  | {
      matched: true;
      /** Null only for a key press that names no target. */
      element: E | null;
      ref: string | null;
      /** `toggle` only. `already_set`: do not act. `unknown`: the surface does not say; look first. */
      toggle?: "needed" | "already_set" | "unknown";
      /** Resolved slot text for `fill` steps; validated non-empty and non-secret. */
      fillValue?: string;
    }
  | { matched: false; reason: CuaParameterizedMatchRefusal };

export type CuaGoalTemplateResult =
  | {
      ok: true;
      /** Normalized goal pattern containing only `{slotN}` placeholders, never typed values. */
      pattern: string;
      /** Stable 16-hex hash key of `pattern` used to deduplicate within a scope. */
      patternKey: string;
      /** Case-insensitive matcher capturing `(?<slot0>...)`, `(?<slot1>...)`, etc. */
      regex: RegExp;
      /** Number of unique `{slotN}` placeholders in `pattern`. */
      slotCount: number;
      /** Slot reference assigned to each typed value in order (e.g. `["slot0"]`). */
      slotRefs: string[];
    }
  | { ok: false; reason: CuaParameterizedRefusal };

export type CuaRecordParameterizedInput = {
  surface: CuaSurface;
  /** App id, site origin, or scope tuple. Only its SHA-256 hash is stored. */
  scopeKey: string;
  /** Spoken or written goal used to generalize placeholders. Never stored raw. */
  goal: string;
  /** Literal values typed during the run; generalized to `{slotN}` and never persisted. */
  typed?: readonly string[];
  steps: readonly CuaParameterizedStepInput[];
};

export type CuaRecordParameterizedResult =
  | { recorded: true; templateId: string; pattern: string; slotCount: number }
  | { recorded: false; reason: CuaParameterizedRefusal };

export type CuaParameterizedLookupKey = {
  surface: CuaSurface;
  scopeKey: string;
  goal: string;
};

export type CuaParameterizedFlowMatch = {
  templateId: string;
  surface: CuaSurface;
  pattern: string;
  slotCount: number;
  slots: Record<string, string>;
  steps: CuaParameterizedStep[];
};

export type CuaParameterizedTemplateSummary = {
  templateId: string;
  surface: CuaSurface;
  pattern: string;
  slotCount: number;
  steps: CuaParameterizedStep[];
  hits: number;
  misses: number;
  lastUsedAt: number;
};

export type CuaParameterizedOutcomeResult = {
  pruned: boolean;
  misses: number;
};
