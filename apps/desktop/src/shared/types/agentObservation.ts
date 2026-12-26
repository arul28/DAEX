/**
 * One wire shape for the agent-observation contract.
 *
 * The built-in browser and App Control drive the *same* in-page collector
 * (`AGENT_DOM_COLLECTOR_FUNCTION` in `shared/agentObservation.ts`), so the
 * element/DOM snapshots they produce are one shape with two historical names.
 * Declaring it once here — next to the collector that produces it — keeps the
 * two surfaces from drifting field by field, and lets shared readers (trace
 * renderers, normalizers) be written against the base type instead of being
 * accidentally locked to one surface.
 *
 * The surface-specific aliases live in `./appControl` and `./builtInBrowser`
 * so every existing import keeps working.
 */

export type AgentFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type AgentElementSnapshot = {
  index: number;
  handle?: string | null;
  framePath?: number[];
  shadowPath?: string[];
  tagName: string | null;
  role: string | null;
  label: string | null;
  text: string | null;
  /** Compact normalized text of the nearest row, list item, dialog, or section container. */
  context?: string | null;
  value: string | null;
  placeholder: string | null;
  selector: string | null;
  testId: string | null;
  href: string | null;
  disabled: boolean | null;
  /** True when hit-testing the element's center lands on another occluding element. */
  covered?: boolean;
  /** Short description of the element occluding this control's center. */
  coveredBy?: string | null;
  /**
   * Only in a whole-page list: whether the element is outside the window until
   * something scrolls to it. Its presence says `index` counts the whole page.
   */
  offscreen?: boolean;
  /** True when the element (or its ancestor) is actively fading out. */
  fadingOut?: boolean;
  /** CDP frameId when collected from a same-site sandboxed (e.g. srcdoc) child frame. */
  cdpFrameId?: string | null;
  /** Where that frame's content box was when the element was listed. */
  cdpFrameOrigin?: { x: number; y: number };
  /** CDP backendNodeId when collected from a closed shadow root. */
  cdpBackendNodeId?: number | null;
  checked?: boolean | null;
  mixed?: boolean;
  /** True when the control accepts typed/filled text (input, textarea, contenteditable). */
  editable?: boolean;
  /** Bounded non-disabled options for `<select>` elements (at most 24 entries). */
  options?: Array<{ value: string; label: string }>;
  frame: AgentFrame;
  center: { x: number; y: number };
};

export type AgentDomSnapshot = {
  url: string | null;
  title: string | null;
  capturedAt: string;
  viewport: AgentFrame;
  scroll: { x: number; y: number };
  elementCount: number;
  elements: AgentElementSnapshot[];
  /**
   * A short key for the element that had keyboard focus when the snapshot was
   * taken (tag, role, id, name, label), or null when nothing did. Absent from
   * a snapshot an older collector wrote. Read only by the action-effect check.
   */
  focusKey?: string | null;
  /** A hash of the page's visible text; the action-effect check compares it. */
  textKey?: string;
  /** `performance.timeOrigin` of the captured document, used to reject handles across reloads. */
  timeOrigin?: number | null;
};

/**
 * Did an acting command visibly change anything?
 *
 * Every computer-use surface (browser, App Control, Mac Desktop, Apple
 * device) answers with this, so an agent learns the same two facts from every
 * action: which element it hit, and whether the screen changed after it.
 */
export type ComputerUseActionEffect = {
  /** "observed": the screen/DOM visibly changed after the action. "unconfirmed": the input was sent, but nothing ADE can see changed. "not_checked": this action/surface did not compare (say why in `reason`). "waiting_for_approval": the action started a navigation that is held until the user allows this agent to use the ADE browser. */
  status: "observed" | "unconfirmed" | "not_checked" | "waiting_for_approval";
  /** One short plain-English sentence, e.g. "the focused element changed", "the URL changed", "3 elements changed", "nothing on screen changed". */
  reason: string;
  /**
   * What to try next when the effect is not `observed`, so an agent climbs to
   * the right input method instead of repeating the one that did nothing.
   * Absent when the surface has no advice.
   */
  next?: ComputerUseActionNextStep | null;
};

/**
 * One recommended next step after an action ADE could not confirm.
 *
 * - `observe`: look again (or `wait` for a label); do not change method. The
 *   action probably applied, or something else must happen first.
 * - `background_input`: retry as a pointer event delivered to the app alone
 *   (a Mac Desktop point click with no `--real`). It moves no pointer and
 *   needs no approval.
 * - `real_input`: retry with real pointer/keyboard events (`--real`).
 * - `lease`: real input is the fix, but this chat must ask the user for it.
 * - `browser`: the target is a web page; drive it in the ADE browser.
 */
export type ComputerUseActionNextStep = {
  method: "observe" | "background_input" | "real_input" | "lease" | "browser";
  /** One short sentence: why this method. */
  reason: string;
  /** A command the agent can run as is, when ADE can build one. */
  command?: string | null;
};

/**
 * Common half of an action-trace entry. Each surface adds its own target
 * identity — a tab id for the browser, a CDP target id for App Control — and
 * nothing else.
 */
export type AgentActionTraceEntry = {
  id: string;
  sessionId: string | null;
  action: string;
  status: "ok" | "error";
  startedAt: string;
  endedAt: string;
  durationMs: number;
  before: { url: string | null; title: string | null };
  after: { url: string | null; title: string | null };
  target: Record<string, unknown> | null;
  observationId: string | null;
  error: string | null;
};
