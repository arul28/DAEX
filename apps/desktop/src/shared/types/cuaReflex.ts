import type { CuaExecutionTier, CuaSurface } from "./cuaTelemetry";

export type ReflexPoint = { x: number; y: number };
export type ReflexRect = ReflexPoint & { width: number; height: number };
export type ReflexElement = {
  ref: string;
  label: string;
  role?: string;
  tagName?: string;
  context?: string;
  placeholder?: string;
  editable?: boolean;
  options?: readonly { value: string; label: string }[];
  bounds?: ReflexRect;
  disabled?: boolean;
  checked?: boolean;
};

export type ReflexObservation = {
  /** Opaque guard for this snapshot. A changed screen invalidates it. */
  revision: string;
  /** An unexpected modal or changed app precludes even model selection. */
  blocked?: boolean;
  /** True when the accessibility tree was truncated or stalled; OCR/vision may ground missing controls. */
  incompleteTree?: boolean;
  elements: readonly ReflexElement[];
  /** Optional visible state, e.g. a calculator display. Never logged. */
  context?: string;
  /** `performance.timeOrigin` of the captured document (web/CDP surfaces), for recycled/reloaded document safety. */
  timeOrigin?: number;
};

export type ReflexFrame = { bytes: Uint8Array; width: number; height: number };
export type ReflexAction =
  | { kind: "click"; ref: string }
  | { kind: "click"; point: ReflexPoint }
  | { kind: "fill"; ref: string; value: string }
  | { kind: "select"; ref: string; option: string; optionValue?: string };
export type ReflexEffect = "observed" | "done" | "unconfirmed" | "blocked" | "stale";

/**
 * Bound to one surface and scope. All points/bounds are full-frame pixels,
 * top-left origin. The driver converts to logical device coordinates and must
 * enforce the live revision, lease and approval checks at dispatch. Return
 * "done" only for verified completion. An ambiguous action is never retried.
 */
export interface ReflexSurfaceDriver {
  observe(): Promise<ReflexObservation>;
  act(action: ReflexAction, revision: string, consecutiveReplay?: boolean): Promise<ReflexEffect>;
  /** Optional supplemental visible text, fetched only for model decisions. */
  readContext?(): Promise<string>;
  /** Omit on a tree-only surface. Null means capture is unavailable. */
  captureFrame?(revision: string): Promise<ReflexFrame | null>;
  batchAct?(actions: readonly ReflexAction[], revision: string): Promise<readonly ReflexEffect[]>;
}

export type ReflexStep = {
  surface: CuaSurface;
  scopeKey: string;
  goal: string;
  step: number;
  observation: ReflexObservation;
};

export interface ReflexMuscleMemoryAdapter {
  /** Only return hits revalidated against this observation. Carry the recorded risk head. */
  match(step: ReflexStep): { status: "miss" | "mismatch" | "incomplete" | "blocked" | "skip" | "done"; reason?: string } | {
    status: "hit";
    ref: string;
    label: string;
    risky: number;
    action?: "click" | "fill" | "select";
    context?: string;
    finalToggle?: boolean;
  };
  /** Buffer confirmed actions until completion of the entire goal. */
  recordStep?(step: ReflexStep, action: ReflexAction, risky: number): void;
  recordHealedStep(step: ReflexStep, action: ReflexAction, label: string, risky: number): void | Promise<void>;
}

export type ReflexOcrHit = {
  text: string;
  cx: number;
  cy: number;
  confidence: number;
  bounds?: ReflexRect;
};

export interface ReflexPerceptionAdapter {
  /** Local only. Centers are in source pixels, bounds normalized to 0..1. */
  ocr(frame: ReflexFrame, mode: "fast"): Promise<readonly ReflexOcrHit[]>;
  /** Return exactly this source region, scaled without padding. */
  cropZoomRegion?(frame: ReflexFrame, region: ReflexRect): Promise<ReflexFrame | null>;
}

export type ReflexResult = {
  steps: number;
  tier?: CuaExecutionTier;
  detail?: string;
  cause?: string;
} & (
  | { status: "done" }
  | { status: "blocked_safety"; reason: "risky" | "destructive_mismatch" | "driver_blocked"; candidateLabel: string }
  | { status: "escalate"; reason: "invalid_input" | "uncertain" | "unconfirmed" | "driver_failed" | "step_limit" }
);
